import { containerName, GridDbTelemetryStore, gridDbConfigFromEnv, MirrorReading } from '../src/telemetry/griddb/griddb-store';
import { DataSource } from 'typeorm';
import { withTenantId } from '../src/scope/tenant-session';
import { GriddbTelemetryStore } from '../src/telemetry/store/griddb-telemetry-store';
import { NewReading } from '../src/telemetry/store/telemetry-store';
import { createAppDataSource, createTestDataSource } from './db';
import { MemoryGridDb } from './support/memory-griddb';

/**
 * The GridDB client's own contract: how a series is named, and what a real GridDB does
 * with a put. Every other spec writes through the in-memory GridDB, which holds a put the
 * way this block proves the real one does; if the two ever disagree, this is where it
 * shows.
 */
describe('griddb container names', () => {
  it('are per series per month, and refuse a name that would not round-trip', () => {
    const at = new Date('2026-12-02T10:00:00Z');
    expect(containerName({ tenantId: 'acme-co', imei: '8603', signal: 'vib_x', sourceTimestamp: at }))
      .toBe('tr_acme__co_8603_vib_x_2026_12');
    expect(() => containerName({ tenantId: 'acme', imei: '86 03', signal: 'vib_x', sourceTimestamp: at })).toThrow();
  });
});

/**
 * The real store against a real GridDB. Skipped without GRIDDB_HOST/GRIDDB_CLUSTER_NAME/
 * GRIDDB_USERNAME/GRIDDB_PASSWORD and griddb-node-api on an x86_64 host; CI's "Real GridDB"
 * job provides both.
 */
const describeGridDb: jest.Describe = gridDbConfigFromEnv() ? describe : describe.skip;
describeGridDb('griddb store (real GridDB)', () => {
  const at = new Date(Date.UTC(2026, 11, 2, 10));
  const reading = (value: number, offsetS = 0, receivedAt = at): MirrorReading => ({
    tenantId: `t${Date.now()}`, imei: 'IMEI1', signal: 'vib_x', value, unit: 'mm/s',
    sourceTimestamp: new Date(at.getTime() + offsetS * 1000), receivedAt, source: 'live',
  });

  it('holds the last value it was given for a timestamp: a revision replaces the first copy', async () => {
    const store = new GridDbTelemetryStore(gridDbConfigFromEnv()!);
    const first = reading(1);
    expect(await store.write([first])).toBe(1);
    const revised = { ...first, value: 2, receivedAt: new Date(at.getTime() + 3_600_000) };
    expect(await store.write([revised])).toBe(1);
    expect(await store.write([first, revised])).toBe(1);
  });
});

/**
 * Two writers on one series, through the path every real write takes. The raw writer
 * holds no lock (QGDB3): two puts into one container at once wait on each other until
 * GridDB's transaction timeout, which this spec once asserted otherwise and the first
 * run against a real GridDB (8 Dec) showed. What production relies on is the store's
 * Postgres container lock in front of it, so that is what is fired twice here.
 */
const describeGridDbAndPg: jest.Describe = gridDbConfigFromEnv() && process.env.DB_HOST ? describe : describe.skip;
describeGridDbAndPg('griddb store behind its container locks (real GridDB, real Postgres)', () => {
  // A fresh account per run: GridDB keeps its containers between runs, Postgres does not.
  const tenantId = `locks${Date.now()}`;
  const at = new Date(Date.UTC(2026, 11, 2, 10));
  let owner: DataSource;
  let app: DataSource;
  let real: GridDbTelemetryStore;
  let store: GriddbTelemetryStore;

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [tenantId]);
    app = await createAppDataSource();
    real = new GridDbTelemetryStore(gridDbConfigFromEnv()!);
    store = new GriddbTelemetryStore(real, real);
  }, 120_000);

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  it('two overlapping batches fired together both settle and each timestamp is stored once', async () => {
    const batch = (value: number): NewReading[] => Array.from({ length: 50 }, (_, i) => ({
      tenantId, imei: 'IMEI1', signal: 'vib_x', value, unit: 'mm/s',
      at: new Date(at.getTime() + i * 30_000), receivedAt: at, source: 'live',
    }));
    const results = await Promise.allSettled([1, 2].map((v) =>
      withTenantId(app, tenantId, (m) => store.insertReadings(m, batch(v)))));
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    // The first writer's batch is stored; the second finds every timestamp held and adds nothing.
    expect(results.reduce((n, r) => n + (r.status === 'fulfilled' ? r.value : 0), 0)).toBe(50);
    const month = new Date(Date.UTC(2026, 11, 1));
    const held = await real.window({ tenantId, imei: 'IMEI1', signal: 'vib_x' }, month, at, new Date(at.getTime() + 49 * 30_000));
    expect(held).toHaveLength(50);
    expect(new Set(held.map((r) => r.value)).size).toBe(1);
  }, 120_000);
});

/**
 * The contract every other spec leans on: the in-memory GridDB answers the store's reads
 * exactly as the real one does. Same writes to both, then every read the store uses —
 * window edges, newest, late arrivals, the expiry's count and drop — compared field by
 * field. CI runs this against a GridDB container (the "Real GridDB" job); if the stand-in
 * drifts from GridDB, the specs that use it stop proving anything, and this says so.
 */
describeGridDb('the in-memory GridDB answers as the real one does', () => {
  // A fresh account per run: the container survives the run, and a rerun must not read it.
  const tenantId = `contract${Date.now()}`;
  const key = { tenantId, imei: 'IMEI-C', signal: 'vib_x' };
  const dec = new Date(Date.UTC(2026, 11, 1));
  const nov = new Date(Date.UTC(2026, 10, 1));
  const t = (minutes: number) => new Date(dec.getTime() + minutes * 60_000);
  const arrived = (minutes: number) => new Date(dec.getTime() + 600 * 60_000 + minutes * 60_000);
  const row = (at: Date, value: number, arrivedAt: Date, unit: string | null = 'mm/s', source = 'live'): MirrorReading => ({
    ...key, value, unit, sourceTimestamp: at, receivedAt: arrivedAt, source,
  });
  const writes: MirrorReading[][] = [
    [row(t(0), 1, arrived(0)), row(t(1), 2, arrived(1)), row(t(2), 3, arrived(2), null), row(t(10), 4, arrived(3), 'mm/s', 'replayed')],
    // A revision of t(1), and a reading in the month before, in another container.
    [row(t(1), 20, arrived(9)), row(new Date(nov.getTime() + 5 * 60_000), 7, arrived(4))],
  ];
  const shape = (r: { at: Date; value: number; unit: string | null; receivedAt: Date; source: string } | null | undefined) =>
    r ? { at: r.at.toISOString(), value: r.value, unit: r.unit, receivedAt: r.receivedAt.toISOString(), source: r.source } : null;

  let real: GridDbTelemetryStore;
  let memory: MemoryGridDb;

  beforeAll(async () => {
    real = new GridDbTelemetryStore(gridDbConfigFromEnv()!);
    memory = new MemoryGridDb();
    for (const batch of writes) {
      await real.write(batch);
      await memory.write(batch);
    }
  }, 60_000);

  it.each([
    ['the whole month', t(-60), t(60 * 24)],
    ['both edges inclusive', t(1), t(2)],
    ['an empty window', t(3), t(9)],
  ])('window: %s', async (_name, from, to) => {
    const [a, b] = await Promise.all([real.window(key, dec, from, to), memory.window(key, dec, from, to)]);
    expect(a.map(shape)).toEqual(b.map(shape));
  });

  it('window: the revision replaced the first copy, value and arrival both', async () => {
    const [a] = await real.window(key, dec, t(1), t(1));
    expect(shape(a)).toEqual(shape({ at: t(1), value: 20, unit: 'mm/s', receivedAt: arrived(9), source: 'live' }));
  });

  it.each([
    ['inside', t(0), t(5)],
    ['nothing before the floor', t(11), t(20)],
    ['the ceiling is inclusive', t(0), t(10)],
  ])('newest: %s', async (_name, lo, hi) => {
    const [a, b] = await Promise.all([real.newest(key, dec, lo, hi), memory.newest(key, dec, lo, hi)]);
    expect(shape(a)).toEqual(shape(b));
  });

  it('arrivals: by when a reading reached 2.0, the lower edge exclusive', async () => {
    const a = await real.arrivals(key, dec, arrived(1), arrived(9));
    const expected = (await memory.window(key, dec, t(-60), t(60 * 24)))
      .filter((r) => r.receivedAt > arrived(1) && r.receivedAt <= arrived(9));
    expect(a.map(shape)).toEqual(expected.map(shape));
    expect(a.length).toBe(3);
  });

  it('count: what the expiry proves an archive against, the upper edge exclusive', async () => {
    expect(await real.count(key, dec, t(10))).toBe(3);
    expect(await real.count(key, dec, t(11))).toBe(4);
    expect(await real.count(key, nov, dec)).toBe(1);
    expect(await real.count({ ...key, signal: 'never_written' }, dec, t(11))).toBe(0);
  });

  it('drop: removes that month only, and a second drop is nothing', async () => {
    await real.drop(key, nov);
    await real.drop(key, nov);
    expect(await real.count(key, nov, dec)).toBe(0);
    expect(await real.count(key, dec, t(11))).toBe(4);
    expect(await real.window(key, nov, nov, dec)).toEqual([]);
  });
});
