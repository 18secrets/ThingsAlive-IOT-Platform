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

/**
 * `tr_<tenant>_<imei>_<signal>_<yyyy_mm>`. GridDB container names allow letters, digits
 * and underscore, so anything else is refused rather than replaced: two series that
 * sanitise to one name would silently share a container, and nothing would ever notice.
 */
export function containerName(r: Pick<MirrorReading, 'tenantId' | 'imei' | 'signal' | 'sourceTimestamp'>): string {
  const t = r.sourceTimestamp;
  const month = `${t.getUTCFullYear()}_${String(t.getUTCMonth() + 1).padStart(2, '0')}`;
  const parts = [r.tenantId, r.imei, r.signal];
  for (const p of parts) {
    if (!/^[A-Za-z0-9_-]+$/.test(p)) throw new Error(`"${p}" cannot be part of a GridDB container name`);
  }
  // A hyphen is the one character real tenants and IMEIs carry that GridDB refuses; it
  // maps to a doubled underscore, which no part contains, so the name still round-trips.
  return ['tr', ...parts.map((p) => p.replace(/-/g, '__')), month].join('_');
}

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
  /** Removes that month's container of the series; nothing when there is none. */
  drop(key: SeriesKey, month: Date): Promise<void>;
}

export class GridDbTelemetryStore implements ExpiryStore {
  private store: GsStore | null = null;
  private gs: GsModule | null = null;

  constructor(private readonly cfg: GridDbConfig) {}

  private async open(): Promise<{ gs: GsModule; store: GsStore }> {
    if (this.gs && this.store) return { gs: this.gs, store: this.store };
    let gs: GsModule;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      gs = require('griddb-node-api') as GsModule;
    } catch (err) {
      throw new Error(`griddb-node-api is not installed in this image (${(err as Error).message})`);
    }
    // IPv4 on purpose. Railway's private DNS answers with both families, GridDB binds only
    // the IPv4 address it advertises, and the C client may pick IPv6 first and be refused.
    const { address } = await dns.lookup(this.cfg.host, { family: 4 });
    this.store = gs.StoreFactory.getInstance().getStore({
      notificationMember: `${address}:${this.cfg.port}`,
      clusterName: this.cfg.clusterName,
      username: this.cfg.username,
      password: this.cfg.password,
    });
    this.gs = gs;
    return { gs, store: this.store };
  }

  /** Dropped after a failure, so the next pass re-resolves an address that may have moved. */
  reset(): void {
    this.store = null;
  }

  async ping(): Promise<void> {
    const { store } = await this.open();
    await store.getContainer('tr_mirror_probe');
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
      + ` and source_timestamp <= TO_TIMESTAMP_MS(${to.getTime()}) order by source_timestamp asc`);
  }

  async newest(key: SeriesKey, month: Date, notBefore: Date, notAfter: Date): Promise<SeriesRow | null> {
    const [row] = await this.select(key, month,
      `select * where source_timestamp >= TO_TIMESTAMP_MS(${notBefore.getTime()})`
      + ` and source_timestamp <= TO_TIMESTAMP_MS(${notAfter.getTime()}) order by source_timestamp desc limit 1`);
    return row ?? null;
  }

  async arrivals(key: SeriesKey, month: Date, after: Date, upTo: Date): Promise<SeriesRow[]> {
    return this.select(key, month,
      `select * where received_at > TO_TIMESTAMP_MS(${after.getTime()})`
      + ` and received_at <= TO_TIMESTAMP_MS(${upTo.getTime()}) order by source_timestamp asc`);
  }

  async count(key: SeriesKey, month: Date, before: Date): Promise<number> {
    const { gs, store } = await this.open();
    const c = await store.getContainer(containerName({ ...key, sourceTimestamp: month }));
    if (!c) return 0;
    const rs = await c.query(`select count(*) where source_timestamp < TO_TIMESTAMP_MS(${before.getTime()})`).fetch();
    // An aggregate comes back as an object answering get(type), not as a row array
    // (checked against GridDB 5.6 with griddb-node-api 0.8.6).
    const agg = rs.next() as unknown as { get(t: unknown): number | bigint };
    return Number(agg.get(gs.Type.LONG));
  }

  async drop(key: SeriesKey, month: Date): Promise<void> {
    const { store } = await this.open();
    const name = containerName({ ...key, sourceTimestamp: month });
    if (await store.getContainer(name)) await store.dropContainer(name);
  }

  private async select(key: SeriesKey, month: Date, tql: string): Promise<SeriesRow[]> {
    const { store } = await this.open();
    // Only numbers reach the TQL above, and the name is built by containerName, which
    // refuses anything outside [A-Za-z0-9_-]: there is nothing a caller can inject.
    const c = await store.getContainer(containerName({ ...key, sourceTimestamp: month }));
    if (!c) return [];
    const rs = await c.query(tql).fetch();
    const rows: SeriesRow[] = [];
    while (rs.hasNext()) {
      const [at, value, unit, receivedAt, source] = rs.next() as [Date, number, string | null, Date, string];
      rows.push({ at: new Date(at), value: Number(value), unit: unit ?? null, receivedAt: new Date(receivedAt), source });
    }
    return rows;
  }

  private async writeContainer(name: string, rows: MirrorReading[]): Promise<number> {
    const { gs, store } = await this.open();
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
