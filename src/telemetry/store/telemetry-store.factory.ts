import { Logger } from '@nestjs/common';
import { GridDbTelemetryStore, gridDbConfigFromEnv, SeriesBackend } from '../griddb/griddb-store';
import { ComparingTelemetryStore } from './comparing-telemetry-store';
import { GRIDDB_READ_METHODS, GriddbTelemetryStore } from './griddb-telemetry-store';
import { PostgresTelemetryStore } from './postgres-telemetry-store';
import { TelemetryStore } from './telemetry-store';

export type ReadMode = 'postgres' | 'compare' | 'griddb';

const logger = new Logger('TelemetryStore');
let current: { store: TelemetryStore; mode: ReadMode; comparison: ComparingTelemetryStore | null } | null = null;

/**
 * The store every reader asks, chosen once per process by TELEMETRY_STORE_READ (D65):
 *
 * - `postgres` (the default): today's SQL, nothing else.
 * - `compare`: Postgres answers; GridDB is asked the same and differences are logged.
 * - `griddb`: GridDB answers the methods it has; Postgres the rest.
 *
 * Anything else, or a GridDB mode without the GRIDDB_* connection, falls back to
 * `postgres` and says so loudly: a typo must not become a store nobody chose.
 */
export function telemetryStore(): TelemetryStore {
  return (current ??= build(process.env, null)).store;
}

/** The comparison's running tally, for the scheduler's periodic summary. Null unless comparing. */
export function telemetryComparison(): ComparingTelemetryStore | null {
  telemetryStore();
  return current!.comparison;
}

export function telemetryReadMode(): ReadMode {
  telemetryStore();
  return current!.mode;
}

/** Tests choose the mode and the GridDB stand-in; production never calls this. */
export function setTelemetryStoreForTests(env: NodeJS.ProcessEnv, backend: SeriesBackend | null): TelemetryStore {
  current = build(env, backend);
  return current.store;
}

function build(env: NodeJS.ProcessEnv, backend: SeriesBackend | null) {
  const pg = new PostgresTelemetryStore();
  const asked = `${env.TELEMETRY_STORE_READ ?? 'postgres'}`.trim().toLowerCase();
  if (asked === 'postgres' || asked === '') return { store: pg as TelemetryStore, mode: 'postgres' as ReadMode, comparison: null };
  if (asked !== 'compare' && asked !== 'griddb') {
    logger.error(`TELEMETRY_STORE_READ="${asked}" is not postgres, compare or griddb; reading from Postgres.`);
    return { store: pg, mode: 'postgres' as ReadMode, comparison: null };
  }
  const cfg = backend ? null : gridDbConfigFromEnv(env);
  const gd = backend ?? (cfg ? new GridDbTelemetryStore(cfg) : null);
  if (!gd) {
    logger.error(`TELEMETRY_STORE_READ=${asked} but GRIDDB_HOST/CLUSTER_NAME/USERNAME/PASSWORD are not all set; reading from Postgres.`);
    return { store: pg, mode: 'postgres' as ReadMode, comparison: null };
  }
  const griddb = new GriddbTelemetryStore(gd, pg);
  if (asked === 'griddb') {
    logger.log('Reading raw telemetry from GridDB.');
    return { store: griddb as TelemetryStore, mode: 'griddb' as ReadMode, comparison: null };
  }
  const comparison = new ComparingTelemetryStore(pg, griddb, GRIDDB_READ_METHODS);
  // The verdict D65 waits for is in these lines: one shift of them with nothing differing.
  if (!backend) setInterval(() => logger.log(`Comparison so far: ${comparison.summary()}`), 5 * 60_000).unref();
  logger.log(`Comparing GridDB with Postgres on ${GRIDDB_READ_METHODS.length} read methods; Postgres answers.`);
  return { store: comparison.asStore(), mode: 'compare' as ReadMode, comparison };
}

/**
 * The store, resolved at each call rather than at import: a module-level `const` taken
 * when a file loads would pin whatever mode existed then, and a test that chooses the
 * mode afterwards would be testing Postgres without knowing it.
 */
export const telemetry: TelemetryStore = new Proxy({} as TelemetryStore, {
  get: (_, prop) => {
    const store = telemetryStore() as unknown as Record<PropertyKey, unknown>;
    const value = store[prop];
    return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(store) : value;
  },
});
