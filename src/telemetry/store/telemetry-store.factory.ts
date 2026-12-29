import { ExpiryStore, SeriesBackend, TelemetryWriteStore } from '../griddb/griddb-store';
import { gridDbStoreFromEnv, wantsWebApi } from '../griddb/griddb-webapi-store';
import { GriddbTelemetryStore } from './griddb-telemetry-store';
import { TelemetryStore } from './telemetry-store';

/**
 * What the store needs from GridDB: windows to read, a put to write, and a month to drop
 * (only `removeAccount` asks for that, so a stand-in that only reads and writes still serves).
 */
export type TelemetryBackend = SeriesBackend & TelemetryWriteStore & Partial<Pick<ExpiryStore, 'drop'>>;

let current: TelemetryStore | null = null;

/**
 * The store every reader and writer asks (D65). GridDB holds every raw reading; Postgres
 * holds none, only the catalog of which series have which months.
 *
 * Without the GRIDDB_* connection the process still starts — most of the api never
 * touches a reading — but the first telemetry call fails and says why. A silent fallback
 * is what the old `postgres` mode was, and it would now be a store with nothing in it.
 */
export function telemetryStore(): TelemetryStore {
  return (current ??= build(process.env));
}

/**
 * Tests hand in the backend: an in-memory GridDB (CI has none, and the client is
 * x86_64-only), or null to put back whatever the environment says. Production never
 * calls this.
 */
export function setTelemetryStoreForTests(backend: TelemetryBackend | null): TelemetryStore {
  current = backend ? new GriddbTelemetryStore(backend, backend) : null;
  return telemetryStore();
}

function build(env: NodeJS.ProcessEnv): TelemetryStore {
  const gd = gridDbStoreFromEnv(env);
  if (!gd) return unconfigured(wantsWebApi(env) ? 'CLOUD_URL/CLOUD_CLUSTER_NAME/CLOUD_DATABASE/CLOUD_USERNAME/CLOUD_PASSWORD' : 'HOST/CLUSTER_NAME/USERNAME/PASSWORD');
  return new GriddbTelemetryStore(gd, gd);
}

/** Every method refuses, naming what is missing, rather than answering "no readings". */
function unconfigured(variables: string): TelemetryStore {
  return new Proxy({} as TelemetryStore, {
    get: (_, prop) => {
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      return () => Promise.reject(new Error(
        `Raw telemetry lives in GridDB, and GRIDDB_${variables} are not all set (${prop}).`));
    },
  });
}

/**
 * The store, resolved at each call rather than at import: a module-level `const` taken
 * when a file loads would pin whatever existed then, and a test that chooses its backend
 * afterwards would be testing nothing it chose.
 */
export const telemetry: TelemetryStore = new Proxy({} as TelemetryStore, {
  get: (_, prop) => {
    const store = telemetryStore() as unknown as Record<PropertyKey, unknown>;
    const value = store[prop];
    return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(store) : value;
  },
});
