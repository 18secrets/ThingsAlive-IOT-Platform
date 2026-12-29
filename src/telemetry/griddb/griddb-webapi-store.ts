import {
  CALL_TIMEOUT_MS, containerName, ExpiryStore, GridDbTelemetryStore, gridDbConfigFromEnv, isDailySeries, MirrorReading,
  monthContainers, SeriesKey, SeriesRow, utcDay,
} from './griddb-store';

/**
 * D65's containers reached over GridDB Cloud's Web API instead of the native client.
 *
 * Measured on 29 Dec 2026 against the Cloud instance (`feature/griddb-cloud-probe`):
 * the native Node client needs a patched build and the Enterprise library to reach Cloud
 * at all, takes a round trip or more per container whatever `multiPut` is given, and holds
 * Node's one thread while it waits. Over a private network that is a millisecond; to
 * another continent it is every request the API is serving. One HTTP request writes or
 * queries many containers and leaves Node free.
 *
 * Off unless `GRIDDB_CLIENT=webapi`. The containers, their names and the rules above them
 * (`GriddbTelemetryStore`) are the same either way.
 */
export interface GridDbWebApiConfig {
  /** `https://<host>/griddb/v2` */
  url: string;
  clusterName: string;
  database: string;
  username: string;
  password: string;
}

/** Whether this process is to use the Web API. A value nobody defined is refused, not guessed at. */
export function wantsWebApi(env: NodeJS.ProcessEnv = process.env): boolean {
  const client = env.GRIDDB_CLIENT?.trim().toLowerCase() || 'native';
  if (client !== 'native' && client !== 'webapi') throw new Error(`GRIDDB_CLIENT is "${client}"; it is native or webapi`);
  return client === 'webapi';
}

/**
 * Null unless every variable is set, as `gridDbConfigFromEnv`: half a configuration must
 * not half-connect. Cloud's variables are its own, beside the native client's and never in
 * their place, so going to Cloud and coming back is `GRIDDB_CLIENT` and nothing else, and
 * `griddb-copy` can hold both open at once.
 */
export function webApiConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GridDbWebApiConfig | null {
  const url = env.GRIDDB_CLOUD_URL?.trim().replace(/\/+$/, '');
  const clusterName = env.GRIDDB_CLOUD_CLUSTER_NAME?.trim();
  const database = env.GRIDDB_CLOUD_DATABASE?.trim();
  const username = env.GRIDDB_CLOUD_USERNAME?.trim();
  const password = env.GRIDDB_CLOUD_PASSWORD ?? '';
  if (!url || !clusterName || !database || !username || !password) return null;
  // The password travels in every request's header, so only a test's own machine may skip TLS.
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:' && hostname !== '127.0.0.1') throw new Error('GRIDDB_CLOUD_URL must be https');
  return { url, clusterName, database, username, password };
}

/** The GridDB client the environment asks for, or null when it is not fully configured. */
export function gridDbStoreFromEnv(env: NodeJS.ProcessEnv = process.env): ExpiryStore | null {
  if (wantsWebApi(env)) {
    const web = webApiConfigFromEnv(env);
    return web ? new GridDbWebApiStore(web) : null;
  }
  const cfg = gridDbConfigFromEnv(env);
  return cfg ? new GridDbTelemetryStore(cfg) : null;
}

/** Queries sent in one request: Cloud's own limit (an eleventh is HTTP 400, "Exceed maximum of TQLs"). */
export const QUERIES_PER_REQUEST = 10;
/** Containers written in one request: the most tried against Cloud, which took them in a second. */
export const CONTAINERS_PER_REQUEST = 200;
/** Rows sent in one request; 20,160 took 1.9 s from India to Singapore. */
export const ROWS_PER_REQUEST = 10_000;
/** Rows removed in one request; 1,000 took 1.3 s. */
export const REMOVALS_PER_REQUEST = 1_000;
/** Requests in flight at once, so one page cannot spend the instance's request allowance in a burst. */
export const MAX_REQUESTS = 8;

const COLUMNS = [
  { name: 'source_timestamp', type: 'TIMESTAMP' },
  { name: 'value', type: 'DOUBLE' },
  { name: 'unit', type: 'STRING' },
  { name: 'received_at', type: 'TIMESTAMP' },
  { name: 'source', type: 'STRING' },
];

type Row = [string, number, string | null, string, string];
interface QueryResult { results: unknown[][]; total?: number }
interface PendingQuery { name: string; stmt: string; resolve: (r: QueryResult | null) => void; reject: (e: Error) => void }

/** What the Web API answered when it was not what was asked for. */
export class GridDbWebApiError extends Error {
  constructor(readonly status: number, what: string, detail: string) {
    super(`GridDB Web API refused ${what}: HTTP ${status} ${detail}`.trim());
  }
}

export class GridDbWebApiStore implements ExpiryStore {
  /** Asks the read store to start its reads together; see `ask` for what that buys. */
  readonly concurrent = true;
  private readonly base: string;
  private readonly authorization: string;
  private queue: PendingQuery[] = [];
  private inFlight = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(cfg: GridDbWebApiConfig, private readonly callTimeoutMs = CALL_TIMEOUT_MS) {
    this.base = `${cfg.url}/${encodeURIComponent(cfg.clusterName)}/dbs/${encodeURIComponent(cfg.database)}`;
    this.authorization = `Basic ${Buffer.from(`${cfg.username}:${cfg.password}`).toString('base64')}`;
  }

  async ping(): Promise<void> {
    await this.request('GET', '/checkConnection', undefined, 'a ping');
  }

  // ------------------------------------------------- reads

  async window(key: SeriesKey, month: Date, from: Date, to: Date): Promise<SeriesRow[]> {
    return this.select(monthContainers(key, month, from, to).map((c) => c.name),
      `select * where source_timestamp >= TO_TIMESTAMP_MS(${from.getTime()})`
      + ` and source_timestamp <= TO_TIMESTAMP_MS(${to.getTime()}) order by source_timestamp asc`);
  }

  async newest(key: SeriesKey, month: Date, notBefore: Date, notAfter: Date): Promise<SeriesRow | null> {
    const stmt = `select * where source_timestamp >= TO_TIMESTAMP_MS(${notBefore.getTime()})`
      + ` and source_timestamp <= TO_TIMESTAMP_MS(${notAfter.getTime()}) order by source_timestamp desc limit 1`;
    // Newest day first: the first day that has one has the newest.
    for (const c of monthContainers(key, month, notBefore, notAfter).reverse()) {
      const [row] = await this.select([c.name], stmt);
      if (row) return row;
    }
    return null;
  }

  async arrivals(key: SeriesKey, month: Date, after: Date, upTo: Date): Promise<SeriesRow[]> {
    return this.select(monthContainers(key, month).map((c) => c.name),
      `select * where received_at > TO_TIMESTAMP_MS(${after.getTime()})`
      + ` and received_at <= TO_TIMESTAMP_MS(${upTo.getTime()}) order by source_timestamp asc`);
  }

  async count(key: SeriesKey, month: Date, before: Date): Promise<number> {
    const names = monthContainers(key, month, undefined, new Date(before.getTime() - 1)).map((c) => c.name);
    return (await Promise.all(names.map((n) => this.countIn(n, before)))).reduce((a, n) => a + n, 0);
  }

  private async countIn(name: string, before: Date): Promise<number> {
    const r = await this.ask(name, `select count(*) where source_timestamp < TO_TIMESTAMP_MS(${before.getTime()})`);
    if (!r) return 0;
    const n = Number(r.results[0]?.[0]);
    // The expiry deletes on this number, so an answer that is not one is an error, never a zero.
    if (!Number.isInteger(n)) throw new Error(`GridDB Web API gave no count for ${name}`);
    return n;
  }

  /** The rows of these containers, in the order the containers are named. */
  private async select(names: string[], stmt: string): Promise<SeriesRow[]> {
    const out: SeriesRow[] = [];
    for (const r of await Promise.all(names.map((n) => this.ask(n, stmt)))) {
      for (const [at, value, unit, receivedAt, source] of (r?.results ?? []) as Row[]) {
        out.push({ at: new Date(at), value: Number(value), unit: unit ?? null, receivedAt: new Date(receivedAt), source });
      }
    }
    return out;
  }

  /**
   * One query of one container; null when there is no such container. Queries asked for in
   * the same turn of the event loop leave as one request, which is what makes a page of
   * forty series four requests side by side instead of forty in turn.
   */
  private ask(name: string, stmt: string): Promise<QueryResult | null> {
    return new Promise((resolve, reject) => {
      if (!this.queue.length) setImmediate(() => this.flush());
      this.queue.push({ name, stmt, resolve, reject });
    });
  }

  private flush(): void {
    const all = this.queue;
    this.queue = [];
    for (let i = 0; i < all.length; i += QUERIES_PER_REQUEST) void this.send(all.slice(i, i + QUERIES_PER_REQUEST));
  }

  private async send(batch: PendingQuery[]): Promise<void> {
    try {
      const answers = await this.request('POST', '/tql', batch.map(({ name, stmt }) => ({ name, stmt })),
        batch.length === 1 ? `a read of ${batch[0].name}` : `a read of ${batch.length} containers`) as QueryResult[];
      if (!Array.isArray(answers) || answers.length !== batch.length) {
        throw new Error(`GridDB Web API answered ${Array.isArray(answers) ? answers.length : 'no'} of ${batch.length} queries`);
      }
      batch.forEach((q, i) => {
        const { results, total } = answers[i];
        // The API caps an answer and says so only in `total`. Part of a window must not pass
        // for all of it. `total` is counted before a query's own LIMIT, so those are let by.
        const short = total !== undefined && total > (results?.length ?? 0) && !/ limit \d+$/.test(q.stmt);
        if (!Array.isArray(results) || short) {
          q.reject(new Error(`GridDB Web API returned ${results?.length ?? 'no'} of ${total} rows of ${q.name}`));
        } else q.resolve(answers[i]);
      });
    } catch (err) {
      const missing = err instanceof GridDbWebApiError && err.status === 404;
      if (batch.length > 1 && missing) {
        // One container that does not exist fails the whole request without saying which.
        // Normal for a per-second series (a day with no readings has no container), so
        // each is asked on its own.
        await Promise.all(batch.map((q) => this.send([q])));
      } else if (missing) batch[0].resolve(null);
      else for (const q of batch) q.reject(err as Error);
    }
  }

  // ------------------------------------------------- writes

  async write(readings: MirrorReading[]): Promise<number> {
    const byContainer = new Map<string, Map<number, Row>>();
    for (const r of readings) {
      // JSON has no NaN or Infinity: they would be stored as null, silently.
      if (!Number.isFinite(r.value)) throw new Error(`${r.imei} ${r.signal}: ${r.value} is not a number GridDB can hold`);
      const name = containerName(r);
      const rows = byContainer.get(name) ?? new Map<number, Row>();
      rows.set(r.sourceTimestamp.getTime(), [r.sourceTimestamp.toISOString(), r.value, r.unit, r.receivedAt.toISOString(), r.source]);
      byContainer.set(name, rows);
    }
    let written = 0;
    let batch: { containerName: string; rows: Row[] }[] = [];
    let size = 0;
    const send = async () => {
      if (size) await this.put(batch);
      written += size;
      batch = [];
      size = 0;
    };
    for (const name of [...byContainer.keys()].sort()) {
      const rows = [...byContainer.get(name)!.values()];
      for (let i = 0; i < rows.length;) {
        const part = rows.slice(i, i + ROWS_PER_REQUEST - size);
        batch.push({ containerName: name, rows: part });
        size += part.length;
        i += part.length;
        if (size >= ROWS_PER_REQUEST || batch.length >= CONTAINERS_PER_REQUEST) await send();
      }
    }
    await send();
    return written;
  }

  /** A row key put replaces the row, as the native put does. */
  private async put(batch: { containerName: string; rows: Row[] }[]): Promise<void> {
    const what = `a write to ${batch.length} container(s)`;
    try {
      await this.request('PUT', '/containers/rows', batch, what);
    } catch (err) {
      if (!(err instanceof GridDbWebApiError) || err.status !== 404) throw err;
      // A series' first reading of the month: one of these has no container yet, and the
      // API does not say which. Creating is a no-op where there is one, so all are created.
      await Promise.all(batch.map((b) => this.create(b.containerName)));
      await this.request('PUT', '/containers/rows', batch, what);
    }
  }

  private async create(name: string): Promise<void> {
    try {
      await this.request('POST', '/containers', {
        container_name: name, container_type: 'TIME_SERIES', rowkey: true, columns: COLUMNS,
      }, `the creation of ${name}`);
    } catch (err) {
      // 409: it is there already, perhaps since a moment ago by another writer.
      if (!(err instanceof GridDbWebApiError) || err.status !== 409) throw err;
    }
  }

  // ------------------------------------------------- removals

  async drop(key: SeriesKey, month: Date): Promise<void> {
    await this.dropContainers(monthContainers(key, month).map((c) => c.name));
  }

  /** Containers that do not exist are passed over by the API itself. */
  private async dropContainers(names: string[]): Promise<void> {
    if (names.length) await this.request('DELETE', '/containers', names, `a drop of ${names.length} container(s)`);
  }

  async trim(key: SeriesKey, month: Date, before: Date): Promise<number> {
    const daily = isDailySeries(key.signal);
    if (daily && utcDay(before).getTime() !== before.getTime()) {
      throw new Error(`a per-second series is trimmed at a day's start, not at ${before.toISOString()}`);
    }
    const nextMonth = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
    const names = monthContainers(key, month, undefined, new Date(before.getTime() - 1)).map((c) => c.name);
    const held = await Promise.all(names.map((n) => this.countIn(n, before)));
    const removed = held.reduce((a, n) => a + n, 0);
    if (!removed) return 0;
    // Whole containers go at once: every listed day of a per-second series ends by `before`.
    if (daily || nextMonth <= before) {
      await this.dropContainers(names.filter((_, i) => held[i]));
      return removed;
    }
    const [name] = names;
    const rows = await this.select([name],
      `select * where source_timestamp < TO_TIMESTAMP_MS(${before.getTime()}) order by source_timestamp asc`);
    for (let i = 0; i < rows.length; i += REMOVALS_PER_REQUEST) {
      await this.request('DELETE', `/containers/${name}/rows`,
        rows.slice(i, i + REMOVALS_PER_REQUEST).map((r) => r.at.toISOString()), `a removal from ${name}`);
    }
    const left = await this.countIn(name, before);
    if (left) throw new Error(`${name}: ${left} reading(s) before ${before.toISOString()} still there after the trim`);
    return removed;
  }

  // ------------------------------------------------- the request

  /**
   * Every call goes through here. A call that timed out may still finish at the other end,
   * a write included, so its caller is told it failed while GridDB may hold the rows: the
   * same window the native client documents, and a resend is a duplicate.
   */
  private async request(method: string, path: string, body: unknown, what: string): Promise<unknown> {
    if (this.inFlight >= MAX_REQUESTS) await new Promise<void>((go) => this.waiting.push(go));
    else this.inFlight++;
    try {
      const res = await fetch(this.base + path, {
        method,
        headers: { authorization: this.authorization, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        // The password is in the header: it goes to the configured host or nowhere.
        redirect: 'error',
        signal: AbortSignal.timeout(this.callTimeoutMs),
      });
      const text = await res.text();
      if (!res.ok) throw new GridDbWebApiError(res.status, what, messageIn(text));
      return text ? JSON.parse(text) : undefined;
    } catch (err) {
      if (err instanceof GridDbWebApiError) throw err;
      const e = err as Error & { cause?: { code?: string; message?: string } };
      if (e.name === 'TimeoutError') throw new Error(`GridDB did not answer ${what} within ${this.callTimeoutMs} ms`);
      // fetch says only "fetch failed"; what went wrong is in the cause.
      throw new Error(`GridDB Web API failed on ${what}: ${e.cause?.code ?? e.cause?.message ?? e.message}`);
    } finally {
      // The slot passes straight to the next in line, so a newcomer cannot take it first.
      const next = this.waiting.shift();
      if (next) next();
      else this.inFlight--;
    }
  }
}

function messageIn(text: string): string {
  try {
    return String((JSON.parse(text) as { errorMessage?: string }).errorMessage ?? '').slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}
