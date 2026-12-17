import { DataSource } from 'typeorm';
import { RequestScope } from '../src/auth/types/request-scope';
import { withTenantId } from '../src/scope/tenant-session';
import { scopedTelemetry, scopedTelemetryFor } from '../src/telemetry/store/scoped-telemetry';
import { setTelemetryStoreForTests, telemetry, TelemetryBackend } from '../src/telemetry/store/telemetry-store.factory';
import { createAppDataSource, createTestDataSource, describeDb } from './db';
import { memoryGridDb, seedReadings } from './support/memory-griddb';

/**
 * D67: a telemetry read waits on GridDB without holding a database connection, and the
 * tenant's row-level policy still decides what it may read.
 *
 * On 17 Dec 2026 GridDB stopped answering, and every read that was waiting on it held its
 * caller's transaction open, idle, until the pool had nothing left for a login. The first
 * two tests hold GridDB still and look at Postgres while it waits: the old way through a
 * caller's transaction leaves a session idle in transaction, and the D67 reader leaves
 * none. The first is what makes the second mean something.
 */
describeDb('scoped telemetry reader (D67)', () => {
  let owner: DataSource;
  let app: DataSource;
  const AT = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 2, 10));
  const FROM = new Date(AT.getTime() - 3_600_000);
  const TO = new Date(AT.getTime() + 3_600_000);
  const acme: RequestScope = { tenantId: 'acme', userId: 'u-acme', roles: ['operator'], isPlatformRole: false };

  /** The in-memory GridDB, with a gate that can hold every window read until it is let go. */
  let gate: { reached: Promise<void>; release: () => void } | null = null;
  let arrive: () => void = () => undefined;
  const hold = () => {
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    const reached = new Promise<void>((r) => { arrive = r; });
    gate = { reached, release };
    return released;
  };
  let released: Promise<void> = Promise.resolve();

  const idleInTransaction = async (): Promise<number> => (await owner.query(
    `SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND state = 'idle in transaction'`,
  ))[0].n;

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    app = await createAppDataSource();

    const gd = memoryGridDb();
    const gated = new Proxy(gd, {
      get(target, prop, receiver) {
        if (prop === 'window') {
          return async (...args: Parameters<typeof gd.window>) => {
            if (gate) { arrive(); await released; }
            return target.window(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as TelemetryBackend;
    setTelemetryStoreForTests(gated);

    await seedReadings(app, [
      { tenantId: 'acme', imei: 'IMEI-A', signal: 'temp', value: 71, at: AT },
      { tenantId: 'globex', imei: 'IMEI-G', signal: 'temp', value: 42, at: AT },
    ]);
  }, 30_000);

  afterEach(() => {
    gate?.release();
    gate = null;
  });

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  it('the old way: a read through a caller\'s transaction holds it open, idle, while GridDB has not answered', async () => {
    released = hold();
    const reading = withTenantId(app, 'acme', (m) => telemetry.read(m, 'acme', ['IMEI-A'], ['temp'], FROM, TO));
    await gate!.reached;
    expect(await idleInTransaction()).toBe(1);
    gate!.release();
    expect((await reading).get('temp')?.map((r) => r.value)).toEqual([71]);
  });

  it('the D67 reader holds nothing open while GridDB has not answered', async () => {
    released = hold();
    const reading = scopedTelemetry(app, acme).read(['IMEI-A'], ['temp'], FROM, TO);
    await gate!.reached;
    expect(await idleInTransaction()).toBe(0);
    gate!.release();
    expect((await reading).get('temp')?.map((r) => r.value)).toEqual([71]);
  });

  it('reads nothing of another tenant\'s, even naming its device outright', async () => {
    // Each tenant asks for the other's IMEI. The catalog read runs under the asker's
    // session, so the policy hides the series before GridDB is asked anything.
    expect((await scopedTelemetryFor(app, 'globex').read(['IMEI-A'], ['temp'], FROM, TO)).get('temp') ?? []).toEqual([]);
    expect((await scopedTelemetry(app, acme).read(['IMEI-G'], ['temp'], FROM, TO)).get('temp') ?? []).toEqual([]);
    expect(await scopedTelemetryFor(app, 'globex').latestPerSignal(['IMEI-A'], ['temp'])).toEqual(new Map());
  });

  it('answers exactly what the old way answers', async () => {
    const segments = [{ signal: 'temp', imei: 'IMEI-A', from: FROM, to: null }];
    const old = await withTenantId(app, 'acme', async (m) => ({
      read: await telemetry.read(m, 'acme', ['IMEI-A'], ['temp'], FROM, TO),
      latest: await telemetry.latestPerSignal(m, 'acme', ['IMEI-A'], ['temp']),
      segments: await telemetry.readSegments(m, 'acme', segments, FROM, TO),
      bucketed: await telemetry.readBucketedSegments(m, 'acme', segments, 600, FROM, TO),
    }));
    const reader = scopedTelemetry(app, acme);
    expect(await reader.read(['IMEI-A'], ['temp'], FROM, TO)).toEqual(old.read);
    expect(await reader.latestPerSignal(['IMEI-A'], ['temp'])).toEqual(old.latest);
    expect(await reader.readSegments(segments, FROM, TO)).toEqual(old.segments);
    expect(await reader.readBucketedSegments(segments, 600, FROM, TO)).toEqual(old.bucketed);
    expect(old.read.get('temp')?.length).toBe(1);
  });
});
