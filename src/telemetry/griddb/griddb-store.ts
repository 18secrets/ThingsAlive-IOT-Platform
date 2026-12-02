import { promises as dns } from 'dns';

/**
 * The write side of D65's GridDB store: one TimeSeries container per series per month,
 * first copy of a reading wins.
 *
 * `griddb-node-api` is a native addon for x86_64 Linux only and is not in package.json:
 * the scheduler image installs it (see the Dockerfile), and nothing else may need it. So
 * it is required here, lazily, the first time a store is opened — an api process, a test
 * run or a developer's ARM laptop never loads it and never fails for lack of it.
 */

/** The slice of griddb-node-api this file uses. The package ships no types. */
interface GsContainer {
  setAutoCommit(on: boolean): void;
  multiPut(rows: unknown[][]): Promise<unknown>;
  query(tql: string): { fetch(forUpdate?: boolean): Promise<{ hasNext(): boolean; next(): unknown[] }> };
  commit(): Promise<void>;
  abort(): Promise<void>;
}
interface GsStore {
  getContainer(name: string): Promise<GsContainer | null>;
  putContainer(info: unknown, modifiable?: boolean): Promise<GsContainer>;
}
interface GsModule {
  StoreFactory: { getInstance(): { getStore(props: Record<string, string>): GsStore } };
  ContainerInfo: new (o: Record<string, unknown>) => unknown;
  ContainerType: { TIME_SERIES: unknown };
  Type: { TIMESTAMP: unknown; DOUBLE: unknown; STRING: unknown };
}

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

/** What the mirror needs from a store. The tests give it a fake; production, GridDB. */
export interface TelemetryWriteStore {
  /** Throws if GridDB cannot be reached. Cheap: no container is created. */
  ping(): Promise<void>;
  /**
   * Writes the readings, keeping any copy already stored. Returns how many were new.
   * `lock` is called with each container's name, in sorted order, before that container
   * is read; the caller makes it a mutex that outlives the write (see `GriddbMirrorService`).
   */
  writeFirstWins(readings: MirrorReading[], lock?: (container: string) => Promise<void>): Promise<number>;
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

export class GridDbTelemetryStore implements TelemetryWriteStore {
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

  async writeFirstWins(readings: MirrorReading[], lock?: (container: string) => Promise<void>): Promise<number> {
    const byContainer = new Map<string, MirrorReading[]>();
    for (const r of readings) {
      const name = containerName(r);
      const list = byContainer.get(name) ?? [];
      list.push(r);
      byContainer.set(name, list);
    }
    let written = 0;
    // Sorted, so two writers needing the same containers take their locks in one order
    // and cannot deadlock each other.
    for (const name of [...byContainer.keys()].sort()) {
      await lock?.(name);
      written += await this.writeContainer(name, byContainer.get(name)!);
    }
    return written;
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
      const ms = rows.map((r) => r.sourceTimestamp.getTime());
      const rs = await c.query(
        // TQL selects whole rows or aggregates, never a single column.
        `select * where source_timestamp >= TO_TIMESTAMP_MS(${Math.min(...ms)})`
        + ` and source_timestamp <= TO_TIMESTAMP_MS(${Math.max(...ms)})`,
      ).fetch(false);
      const present = new Set<number>();
      while (rs.hasNext()) present.add((rs.next()[0] as Date).getTime());
      const fresh = new Map<number, MirrorReading>();
      for (const r of rows) {
        const k = r.sourceTimestamp.getTime();
        // First wins within the batch too: queue order is insert order.
        if (!present.has(k) && !fresh.has(k)) fresh.set(k, r);
      }
      if (fresh.size) {
        await c.multiPut([...fresh.values()].map((r) => [r.sourceTimestamp, r.value, r.unit, r.receivedAt, r.source]));
      }
      await c.commit();
      return fresh.size;
    } catch (err) {
      await c.abort().catch(() => undefined);
      throw err;
    }
  }
}
