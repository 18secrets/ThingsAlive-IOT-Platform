import { promises as dns } from 'dns';

/**
 * D65's GridDB client: one TimeSeries container per series per month, holding every raw
 * reading. `GriddbTelemetryStore` decides which copy of a reading stands and when a
 * reading is revised; this writes the value it is given over whatever is there.
 *
 * `griddb-node-api` is a native addon for x86_64 Linux only and is not in package.json:
 * the images install it (see the Dockerfiles). So it is required here, lazily, the first
 * time a store is opened — a test run or a developer's ARM laptop never loads it and
 * never fails for lack of it.
 */

/** The slice of griddb-node-api this file uses. The package ships no types. */
interface GsContainer {
  setAutoCommit(on: boolean): void;
  multiPut(rows: unknown[][]): Promise<unknown>;
  query(tql: string): { fetch(): Promise<{ hasNext(): boolean; next(): unknown[] }> };
  remove(key: unknown): Promise<boolean>;
  commit(): Promise<void>;
  abort(): Promise<void>;
}
interface GsStore {
  getContainer(name: string): Promise<GsContainer | null>;
  putContainer(info: unknown, modifiable?: boolean): Promise<GsContainer>;
  dropContainer(name: string): Promise<void>;
}
interface GsModule {
  StoreFactory: { getInstance(): { getStore(props: Record<string, string>): GsStore } };
  ContainerInfo: new (o: Record<string, unknown>) => unknown;
  ContainerType: { TIME_SERIES: unknown };
  Type: { TIMESTAMP: unknown; DOUBLE: unknown; STRING: unknown; LONG: unknown };
}

/** The Nest token for the GridDB client, or null when GRIDDB_* is not set. */
export const GRIDDB_WRITE_STORE = Symbol('GRIDDB_WRITE_STORE');

export interface MirrorReading {
  tenantId: string;
  imei: string;
  signal: string;
  value: number;
  unit: string | null;
  sourceTimestamp: Date;
  receivedAt: Date;
  source: string;
}

/** What a writer needs from GridDB. The tests give it an in-memory one; production, GridDB. */
export interface TelemetryWriteStore {
  /** Throws if GridDB cannot be reached. Cheap: no container is created. */
  ping(): Promise<void>;
  /**
   * Writes each reading over whatever its container holds at that timestamp, and returns
   * how many it wrote. Within one call, the last reading for a timestamp is the one kept.
   * The caller serialises writers per container (see `GriddbTelemetryStore.put`).
   */
  write(readings: MirrorReading[]): Promise<number>;
}

export interface GridDbConfig {
  host: string;
  port: number;
  clusterName: string;
  username: string;
  password: string;
}

/** Null unless every variable is set: half a configuration must not half-connect. */
export function gridDbConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GridDbConfig | null {
  const host = env.GRIDDB_HOST?.trim();
  const clusterName = env.GRIDDB_CLUSTER_NAME?.trim();
  const username = env.GRIDDB_USERNAME?.trim();
  const password = env.GRIDDB_PASSWORD ?? '';
  if (!host || !clusterName || !username || !password) return null;
  return { host, port: Number(env.GRIDDB_PORT ?? 10001), clusterName, username, password };
}

const DAY_MS = 86_400_000;

/**
 * A series stored a reading a second (D66). The suffix is the whole rule, so the writer,
 * the readers and the trim can never disagree about which layout a series has.
 */
export const RAW_SECONDS_SUFFIX = '_1s';
export const isDailySeries = (signal: string): boolean => signal.endsWith(RAW_SECONDS_SUFFIX);

/** Midnight UTC at or before `t`. */
export const utcDay = (t: Date): Date => new Date(Math.floor(t.getTime() / DAY_MS) * DAY_MS);

/**
 * `tr_<tenant>_<imei>_<signal>_<yyyy_mm>`, or `..._<yyyy_mm_dd>` for a per-second series
 * (D66). GridDB removes rows one call at a time, so strict retention is only affordable
 * where it can drop a whole container: a day of a per-second series is 86,400 rows, a day
 * of a minute series 1,440. GridDB container names allow letters, digits and underscore,
 * so anything else is refused rather than replaced: two series that sanitise to one name
 * would silently share a container, and nothing would ever notice.
 */
export function containerName(r: Pick<MirrorReading, 'tenantId' | 'imei' | 'signal' | 'sourceTimestamp'>): string {
  const t = r.sourceTimestamp;
  const month = `${t.getUTCFullYear()}_${String(t.getUTCMonth() + 1).padStart(2, '0')}`
    + (isDailySeries(r.signal) ? `_${String(t.getUTCDate()).padStart(2, '0')}` : '');
  const parts = [r.tenantId, r.imei, r.signal];
  for (const p of parts) {
    if (!/^[A-Za-z0-9_-]+$/.test(p)) throw new Error(`"${p}" cannot be part of a GridDB container name`);
  }
  // A hyphen is the one character real tenants and IMEIs carry that GridDB refuses; it
  // maps to a doubled underscore, which no part contains, so the name still round-trips.
  return ['tr', ...parts.map((p) => p.replace(/-/g, '__')), month].join('_');
}

/**
 * The containers that hold one month of a series, oldest first, each with the instant it
 * starts: the month's one container, or one per day of it for a per-second series. With a
 * window, only the days that overlap `[from, to]`.
 */
export function monthContainers(key: SeriesKey, month: Date, from?: Date, to?: Date): { name: string; start: Date }[] {
  if (!isDailySeries(key.signal)) return [{ name: containerName({ ...key, sourceTimestamp: month }), start: month }];
  const end = Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1);
  const out: { name: string; start: Date }[] = [];
  for (let t = month.getTime(); t < end; t += DAY_MS) {
    if ((to && t > to.getTime()) || (from && t + DAY_MS <= from.getTime())) continue;
    out.push({ name: containerName({ ...key, sourceTimestamp: new Date(t) }), start: new Date(t) });
  }
  return out;
}

/**
 * Where a trim to `before` may cut a series: anywhere in a month container, only at a day's
 * start in a per-second one, since its rows leave with their day's container.
 */
export const trimEdge = (signal: string, before: Date): Date => (isDailySeries(signal) ? utcDay(before) : before);

/** One stored reading, as a series' container holds it. */
export interface SeriesRow {
  at: Date;
  value: number;
  unit: string | null;
  receivedAt: Date;
  source: string;
}

export interface SeriesKey {
  tenantId: string;
  imei: string;
  signal: string;
}

/**
 * What the GridDB read store needs from GridDB: one month of one series at a time. The
 * caller names the month (from `telemetry_series_month`), so no container is guessed at
 * or probed. The tests give the read store an in-memory one; production, this file.
 */
export interface SeriesBackend {
  /**
   * True when reads started together are answered together, so the read store should not
   * wait for one series before asking for the next. The native client leaves it unset: it
   * answers one call at a time, and each would spend its timeout queuing behind the rest.
   */
  readonly concurrent?: boolean;
  /** Rows with `from <= at <= to` in that month's container, oldest first. */
  window(key: SeriesKey, month: Date, from: Date, to: Date): Promise<SeriesRow[]>;
  /** The newest row with `notBefore <= at <= notAfter` in that month's container, or null. */
  newest(key: SeriesKey, month: Date, notBefore: Date, notAfter: Date): Promise<SeriesRow | null>;
  /**
   * Rows with `after < receivedAt <= upTo` in that month's container, oldest first. G06's
   * late arrivals are found by when a reading reached 2.0, not when it was taken.
   * Optional: without it the read store reads the month and filters, which is correct
   * and slower, so a stand-in that only knows windows still answers.
   */
  arrivals?(key: SeriesKey, month: Date, after: Date, upTo: Date): Promise<SeriesRow[]>;
}

/** A write store that can also count what a month holds: the expiry's proof. */
export interface BackfillStore extends TelemetryWriteStore {
  /** Readings in that month's container with `at < before`; 0 when there is no container. */
  count(key: SeriesKey, month: Date, before: Date): Promise<number>;
}

/**
 * D14's expiry in GridDB: reads a month to archive it, counts it to prove the archive, and
 * drops it. Only `GriddbExpiryService` calls `drop`, after `griddb_expire_month` accepted
 * the proof, holding the month's container locks.
 */
export interface ExpiryStore extends BackfillStore, SeriesBackend {
  /** Removes that month's container(s) of the series; nothing when there is none. */
  drop(key: SeriesKey, month: Date): Promise<void>;
  /**
   * Removes the month's readings with `at < before` and returns how many it removed. For a
   * per-second series `before` must be a day's start (`trimEdge`), and whole days' containers
   * go. Only `GriddbExpiryService.trim` calls this, after `griddb_trim_month` accepted the
   * archive, holding the containers' locks. Optional, as `drop` is to the read store: a
   * stand-in without it cannot trim, and the trim refuses rather than half-does it.
   */
  trim?(key: SeriesKey, month: Date, before: Date): Promise<number>;
}

/**
 * How long one GridDB call may take before the store stops waiting for it.
 *
 * griddb-node-api takes no timeout of its own, and a connection to a GridDB that has been
 * redeployed onto a new address is not refused: the old peer is simply gone, and a call on
 * it waits for as long as the kernel keeps retransmitting. On 16 Dec 2026 that was every
 * call, each holding its caller's Postgres transaction, until the API stopped answering
 * anything at all. Fifteen seconds is far longer than any read the platform makes and
 * still inside the 30 the Railway edge gives a request.
 */
export const CALL_TIMEOUT_MS = 15_000;

/**
 * How many calls may be left hanging before the store refuses new ones outright.
 *
 * The client runs each call on libuv's thread pool, four threads unless the process says
 * otherwise, and that pool is also where Postgres password authentication and DNS lookups
 * run. A call that has timed out on our side is still occupying its thread. Letting a
 * third and fourth join it is how a GridDB outage became a Postgres one: new database
 * connections could not finish logging in (16 Dec 2026, "canceling authentication due to
 * timeout"). Two leaves half the pool to everything else.
 */
export const MAX_HANGING_CALLS = 2;

/** Seams for the spec: the client and the address lookup, and the two limits above. */
export interface GridDbClientOptions {
  callTimeoutMs?: number;
  maxHangingCalls?: number;
  loadClient?: () => GsModule;
  lookupIpv4?: (host: string) => Promise<string>;
}

function loadGriddbNodeApi(): GsModule {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('griddb-node-api') as GsModule;
  } catch (err) {
    throw new Error(`griddb-node-api is not installed in this image (${(err as Error).message})`);
  }
}

// IPv4 on purpose. Railway's private DNS answers with both families, GridDB binds only
// the IPv4 address it advertises, and the C client may pick IPv6 first and be refused.
const lookupIpv4 = async (host: string): Promise<string> => (await dns.lookup(host, { family: 4 })).address;

export class GridDbTelemetryStore implements ExpiryStore {
  private store: GsStore | null = null;
  private gs: GsModule | null = null;
  /**
   * Which connection is current. A failure only drops the connection it happened on: a
   * call that hung on the old address and fails minutes later must not throw away the
   * good connection opened since.
   */
  private generation = 0;
  private hanging = 0;
  private readonly callTimeoutMs: number;
  private readonly maxHangingCalls: number;
  private readonly loadClient: () => GsModule;
  private readonly lookupIpv4: (host: string) => Promise<string>;

  constructor(private readonly cfg: GridDbConfig, options: GridDbClientOptions = {}) {
    this.callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
    this.maxHangingCalls = options.maxHangingCalls ?? MAX_HANGING_CALLS;
    this.loadClient = options.loadClient ?? loadGriddbNodeApi;
    this.lookupIpv4 = options.lookupIpv4 ?? lookupIpv4;
  }

  private async open(): Promise<{ gs: GsModule; store: GsStore }> {
    if (this.gs && this.store) return { gs: this.gs, store: this.store };
    const gs = this.loadClient();
    // Looked up again on every reconnect, never kept: the address is exactly what a
    // GridDB redeploy changes.
    const address = await this.lookupIpv4(this.cfg.host);
    this.store = gs.StoreFactory.getInstance().getStore({
      notificationMember: `${address}:${this.cfg.port}`,
      clusterName: this.cfg.clusterName,
      username: this.cfg.username,
      password: this.cfg.password,
    });
    this.gs = gs;
    return { gs, store: this.store };
  }

  /** Dropped after a failure, so the next call re-resolves an address that may have moved. */
  reset(): void {
    this.store = null;
    this.generation++;
  }

  /**
   * Every GridDB call goes through here. A call that fails, or does not answer within the
   * timeout, drops the connection it was made on; the next call opens a new one. A call
   * that timed out may still finish later, a write included, so its caller is told it
   * failed while GridDB may hold the rows: the same window `put` already documents for a
   * transaction that rolls back after GridDB committed.
   */
  private run<T>(what: string, op: (client: { gs: GsModule; store: GsStore }) => Promise<T>): Promise<T> {
    if (this.hanging >= this.maxHangingCalls) {
      return Promise.reject(new Error(
        `GridDB is not answering: ${this.hanging} earlier calls are still waiting, so ${what} is refused rather than queued behind them`));
    }
    const generation = this.generation;
    const dropIfCurrent = () => { if (this.generation === generation) this.reset(); };
    return new Promise<T>((resolve, reject) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        this.hanging++;
        dropIfCurrent();
        reject(new Error(`GridDB did not answer ${what} within ${this.callTimeoutMs} ms`));
      }, this.callTimeoutMs);
      const settle = (fn: () => void) => {
        clearTimeout(timer);
        // Its caller has already been told; all that is left is to give the slot back.
        if (timedOut) this.hanging--;
        else fn();
      };
      this.open().then(op).then(
        (value) => settle(() => resolve(value)),
        (err) => settle(() => { dropIfCurrent(); reject(err); }),
      );
    });
  }

  async ping(): Promise<void> {
    await this.run('a ping', ({ store }) => store.getContainer('tr_mirror_probe'));
  }

  async write(readings: MirrorReading[]): Promise<number> {
    const byContainer = new Map<string, Map<number, MirrorReading>>();
    for (const r of readings) {
      const name = containerName(r);
      const rows = byContainer.get(name) ?? new Map<number, MirrorReading>();
      rows.set(r.sourceTimestamp.getTime(), r);
      byContainer.set(name, rows);
    }
    let written = 0;
    for (const name of [...byContainer.keys()].sort()) {
      written += await this.writeContainer(name, [...byContainer.get(name)!.values()]);
    }
    return written;
  }

  async window(key: SeriesKey, month: Date, from: Date, to: Date): Promise<SeriesRow[]> {
    return this.select(key, month,
      `select * where source_timestamp >= TO_TIMESTAMP_MS(${from.getTime()})`
      + ` and source_timestamp <= TO_TIMESTAMP_MS(${to.getTime()}) order by source_timestamp asc`, from, to);
  }

  async newest(key: SeriesKey, month: Date, notBefore: Date, notAfter: Date): Promise<SeriesRow | null> {
    const tql = `select * where source_timestamp >= TO_TIMESTAMP_MS(${notBefore.getTime()})`
      + ` and source_timestamp <= TO_TIMESTAMP_MS(${notAfter.getTime()}) order by source_timestamp desc limit 1`;
    // Newest day first: the first day that has one has the newest.
    for (const c of monthContainers(key, month, notBefore, notAfter).reverse()) {
      const [row] = await this.selectIn(c.name, tql);
      if (row) return row;
    }
    return null;
  }

  async arrivals(key: SeriesKey, month: Date, after: Date, upTo: Date): Promise<SeriesRow[]> {
    return this.select(key, month,
      `select * where received_at > TO_TIMESTAMP_MS(${after.getTime()})`
      + ` and received_at <= TO_TIMESTAMP_MS(${upTo.getTime()}) order by source_timestamp asc`);
  }

  async count(key: SeriesKey, month: Date, before: Date): Promise<number> {
    let total = 0;
    for (const { name } of monthContainers(key, month, undefined, new Date(before.getTime() - 1))) {
      total += await this.countIn(name, before);
    }
    return total;
  }

  private countIn(name: string, before: Date): Promise<number> {
    return this.run(`a count of ${name}`, async ({ gs, store }) => {
      const c = await store.getContainer(name);
      if (!c) return 0;
      const rs = await c.query(`select count(*) where source_timestamp < TO_TIMESTAMP_MS(${before.getTime()})`).fetch();
      // An aggregate comes back as an object answering get(type), not as a row array
      // (checked against GridDB 5.6 with griddb-node-api 0.8.6).
      const agg = rs.next() as unknown as { get(t: unknown): number | bigint };
      return Number(agg.get(gs.Type.LONG));
    });
  }

  async drop(key: SeriesKey, month: Date): Promise<void> {
    for (const { name } of monthContainers(key, month)) {
      await this.run(`a drop of ${name}`, async ({ store }) => {
        if (await store.getContainer(name)) await store.dropContainer(name);
      });
    }
  }

  async trim(key: SeriesKey, month: Date, before: Date): Promise<number> {
    if (isDailySeries(key.signal) && utcDay(before).getTime() !== before.getTime()) {
      throw new Error(`a per-second series is trimmed at a day's start, not at ${before.toISOString()}`);
    }
    const nextMonth = Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1);
    let removed = 0;
    for (const c of monthContainers(key, month, undefined, new Date(before.getTime() - 1))) {
      const end = isDailySeries(key.signal) ? c.start.getTime() + DAY_MS : nextMonth;
      const held = await this.countIn(c.name, before);
      if (!held) continue;
      // A container wholly before the edge goes in one call; only a month container the
      // edge falls inside is trimmed row by row (a day of a minute series: 1,440 calls).
      if (end <= before.getTime()) {
        await this.run(`a drop of ${c.name}`, ({ store }) => store.dropContainer(c.name));
        removed += held;
        continue;
      }
      const con = await this.run(`a lookup of ${c.name}`, ({ store }) => store.getContainer(c.name));
      if (!con) continue;
      const rows = await this.selectIn(c.name,
        `select * where source_timestamp < TO_TIMESTAMP_MS(${before.getTime()}) order by source_timestamp asc`);
      con.setAutoCommit(false);
      try {
        // Each call timed on its own: a day of a minute series is 1,440 of them, and the
        // timeout is for a call that never answers, not for a long loop of quick ones.
        for (const r of rows) await this.run(`a removal from ${c.name}`, () => con.remove(r.at));
        await this.run(`a commit of ${c.name}`, () => con.commit());
      } catch (err) {
        await con.abort().catch(() => undefined);
        throw err;
      }
      // Counted again, not taken from remove(): griddb-node-api 0.8.6 answers false for a
      // row it did remove (checked against GridDB 5.6), so its answer proves nothing.
      const left = await this.countIn(c.name, before);
      if (left) throw new Error(`${c.name}: ${left} reading(s) before ${before.toISOString()} still there after the trim`);
      removed += held;
    }
    return removed;
  }

  private async select(key: SeriesKey, month: Date, tql: string, from?: Date, to?: Date): Promise<SeriesRow[]> {
    const rows: SeriesRow[] = [];
    for (const { name } of monthContainers(key, month, from, to)) rows.push(...await this.selectIn(name, tql));
    return rows;
  }

  private selectIn(name: string, tql: string): Promise<SeriesRow[]> {
    // Only numbers reach the TQL above, and the name is built by containerName, which
    // refuses anything outside [A-Za-z0-9_-]: there is nothing a caller can inject.
    return this.run(`a read of ${name}`, async ({ store }) => {
      const c = await store.getContainer(name);
      if (!c) return [];
      const rs = await c.query(tql).fetch();
      const rows: SeriesRow[] = [];
      while (rs.hasNext()) {
        const [at, value, unit, receivedAt, source] = rs.next() as [Date, number, string | null, Date, string];
        rows.push({ at: new Date(at), value: Number(value), unit: unit ?? null, receivedAt: new Date(receivedAt), source });
      }
      return rows;
    });
  }

  private writeContainer(name: string, rows: MirrorReading[]): Promise<number> {
    return this.run(`a write to ${name}`, (client) => this.writeRows(client, name, rows));
  }

  private async writeRows({ gs, store }: { gs: GsModule; store: GsStore }, name: string, rows: MirrorReading[]): Promise<number> {
    const info = new gs.ContainerInfo({
      name,
      columnInfoList: [
        ['source_timestamp', gs.Type.TIMESTAMP],
        ['value', gs.Type.DOUBLE],
        ['unit', gs.Type.STRING],
        ['received_at', gs.Type.TIMESTAMP],
        ['source', gs.Type.STRING],
      ],
      type: gs.ContainerType.TIME_SERIES,
      rowKey: true,
    });
    // putContainer with modifiable=false returns the existing container unchanged, or
    // creates it; two writers racing to create it both get the same one.
    const c = (await store.getContainer(name)) ?? (await store.putContainer(info, false));
    c.setAutoCommit(false);
    try {
      // A row key put replaces the row: what QGDB1 measured as GridDB's own resend rule.
      await c.multiPut(rows.map((r) => [r.sourceTimestamp, r.value, r.unit, r.receivedAt, r.source]));
      await c.commit();
      return rows.length;
    } catch (err) {
      await c.abort().catch(() => undefined);
      throw err;
    }
  }
}
