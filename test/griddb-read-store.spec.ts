import { DataSource, EntityManager } from 'typeorm';
import { MailService } from '../src/mail/mail.service';
import { runTenantSpanning, withTenantId } from '../src/scope/tenant-session';
import { GriddbMirrorService } from '../src/telemetry/griddb/griddb-mirror.service';
import { containerName, MirrorReading, SeriesBackend, SeriesKey, SeriesRow, TelemetryWriteStore } from '../src/telemetry/griddb/griddb-store';
import { canonical, ComparingTelemetryStore, firstDifference } from '../src/telemetry/store/comparing-telemetry-store';
import { GRIDDB_READ_METHODS, GriddbTelemetryStore } from '../src/telemetry/store/griddb-telemetry-store';
import { PostgresTelemetryStore } from '../src/telemetry/store/postgres-telemetry-store';
import { setTelemetryStoreForTests, telemetry, telemetryReadMode } from '../src/telemetry/store/telemetry-store.factory';
import { TelemetrySegment } from '../src/telemetry/store/telemetry-store';
import { createAppDataSource, createTestDataSource, describeDb, ensureFixtureMonths, undoMigrationNamed } from './db';

/**
 * GridDB as the mirror leaves it: every row Postgres holds, in one container per series
 * per month. Filled from `telemetry_reading` itself, so a difference between the two
 * stores below is the read store's arithmetic, never a copy that drifted.
 */
class MemoryGridDb implements SeriesBackend {
  containers = new Map<string, SeriesRow[]>();
  reads = 0;
  load(rows: { tenant_id: string; imei: string; signal: string; value: number; unit: string | null; source_timestamp: Date; received_at: Date; source: string }[]) {
    this.containers.clear();
    for (const r of rows) {
      const name = containerName({ tenantId: r.tenant_id, imei: r.imei, signal: r.signal, sourceTimestamp: new Date(r.source_timestamp) });
      const list = this.containers.get(name) ?? [];
      list.push({ at: new Date(r.source_timestamp), value: Number(r.value), unit: r.unit, receivedAt: new Date(r.received_at), source: r.source });
      this.containers.set(name, list.sort((a, b) => a.at.getTime() - b.at.getTime()));
    }
  }
  private rows(key: SeriesKey, month: Date) {
    this.reads++;
    return this.containers.get(containerName({ ...key, sourceTimestamp: month })) ?? [];
  }
  async window(key: SeriesKey, month: Date, from: Date, to: Date) {
    return this.rows(key, month).filter((r) => r.at >= from && r.at <= to);
  }
  async newest(key: SeriesKey, month: Date, notBefore: Date, notAfter: Date) {
    return this.rows(key, month).filter((r) => r.at >= notBefore && r.at <= notAfter).pop() ?? null;
  }
}

/**
 * The GridDB read store against the Postgres store it replaces (D65, task QGDB3-read).
 *
 * Every method the GridDB store answers is asked the same question of both stores, over
 * the same readings, through the same tenant session, and the answers must be equal.
 * The readings are laid out to catch the edges the SQL draws: a window bound landing
 * exactly on a reading, a window crossing a month (two containers), a segment ending
 * exactly on a reading (exclusive), two segments overlapping (the join counts a reading
 * twice), and a bucket edge.
 */
describeDb('griddb read store', () => {
  let owner: DataSource;
  let app: DataSource;
  const ACME = 'acme';
  const GLOBEX = 'globex';
  const pg = new PostgresTelemetryStore();
  const gd = new MemoryGridDb();
  const griddb = new GriddbTelemetryStore(gd, pg);

  // The first of this month, so the readings straddle last month and this one.
  const MONTH = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const at = (minutes: number) => new Date(MONTH.getTime() + minutes * 60_000);

  const insert = (rows: { tenant: string; imei: string; signal: string; value: number; at: Date; unit?: string }[]) =>
    runTenantSpanning(app, 'test ingest', async (m) => {
      for (const r of rows) {
        await m.query(
          `INSERT INTO telemetry_reading (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
           VALUES ($1, $2, $3, $4, $5, $6, $6, 'live') ON CONFLICT DO NOTHING`,
          [r.tenant, r.imei, r.signal, r.value, r.unit ?? null, r.at],
        );
      }
    });
  const asTenant = <R>(tenant: string, fn: (m: EntityManager) => Promise<R>) => withTenantId(app, tenant, fn);
  const both = async <R>(tenant: string, call: (store: PostgresTelemetryStore | GriddbTelemetryStore, m: EntityManager) => Promise<R>) =>
    asTenant(tenant, async (m) => [await call(pg, m), await call(griddb, m)] as const);
  const expectSame = (want: unknown, got: unknown) => expect(firstDifference(canonical(want), canonical(got))).toBeNull();

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await ensureFixtureMonths(owner, at(-24 * 60 * 3), at(24 * 60 * 3));
    for (const t of [ACME, GLOBEX]) await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [t]);
    app = await createAppDataSource();

    const rows: Parameters<typeof insert>[0] = [];
    // Two loggers, three signals, a reading every 7 minutes from 3 h before the month
    // to 3 h after it, values that are not round so sums are not exact. IMEI-B reports
    // 3 minutes after IMEI-A: two devices' readings of one signal at one instant come
    // back from Postgres in no promised order, so a bucket's first or last between them
    // is not a fact either store could be held to.
    for (const [d, imei] of ['IMEI-A', 'IMEI-B'].entries()) {
      for (const [i, signal] of ['vib_x', 'temp', 'current'].entries()) {
        for (let t = -180; t <= 180; t += 7) {
          rows.push({ tenant: ACME, imei, signal, value: Math.sin(t + i) * 10 + i / 3 + d / 10, at: at(t + 3 * d), unit: 'u' });
        }
      }
    }
    // Another account's logger: same signal names, never visible to ACME.
    for (let t = -180; t <= 180; t += 7) rows.push({ tenant: GLOBEX, imei: 'IMEI-G', signal: 'vib_x', value: 999, at: at(t) });
    await insert(rows);
    gd.load(await runTenantSpanning(app, 'test copy', (m) => m.query(`SELECT * FROM telemetry_reading`)));
    // GridDB now holds everything Postgres does, so the repair that lists it is exact.
    await owner.query(`SELECT telemetry_series_rebuild()`);
  }, 60_000);

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  const IMEIS = ['IMEI-A', 'IMEI-B'];
  const SIGNALS = ['vib_x', 'temp', 'current', 'never_sent'];
  // Readings are at t = -180 + 7k minutes: -173 and 170 are reading times.
  const windows: [string, Date, Date][] = [
    ['inside last month', at(-170), at(-20)],
    ['across the month boundary', at(-60), at(60)],
    ['bounds landing exactly on readings', at(-173), at(170)],
    ['a single instant', at(-5), at(-5)],
    ['nothing inside', at(500), at(600)],
  ];

  describe.each(windows)('a window %s', (_, from, to) => {
    it('read: the same readings, signal by signal', async () => {
      const [want, got] = await both(ACME, (s, m) => s.read(m, ACME, IMEIS, SIGNALS, from, to));
      expectSame(want, got);
    });

    it.each([60, 300, 3600])('readBucketed by %i s: the same buckets and all seven aggregates', async (bucket) => {
      const [want, got] = await both(ACME, (s, m) => s.readBucketed(m, ACME, IMEIS, SIGNALS, bucket, from, to));
      expectSame(want, got);
    });
  });

  const segments: TelemetrySegment[] = [
    // Closed, ending exactly on the reading at t = 2: exclusive there, so that reading is out.
    { signal: 'vib_x', imei: 'IMEI-A', from: at(-180), to: at(2) },
    // The same signal moved to another logger, still bound.
    { signal: 'vib_x', imei: 'IMEI-B', from: at(2), to: null },
    // Overlapping its own earlier tenure: the SQL join counts these readings twice.
    { signal: 'temp', imei: 'IMEI-A', from: at(-100), to: at(50) },
    { signal: 'temp', imei: 'IMEI-A', from: at(-30), to: null },
    // A segment over a series that never reported.
    { signal: 'never_sent', imei: 'IMEI-A', from: at(-180), to: null },
  ];

  describe.each(windows)('segments, a window %s', (_, from, to) => {
    it('readSegments', async () => {
      const [want, got] = await both(ACME, (s, m) => s.readSegments(m, ACME, segments, from, to));
      expectSame(want, got);
    });
    it('readBucketedSegments', async () => {
      const [want, got] = await both(ACME, (s, m) => s.readBucketedSegments(m, ACME, segments, 300, from, to));
      expectSame(want, got);
    });
    it('readSegmentRows', async () => {
      const [want, got] = await both(ACME, (s, m) => s.readSegmentRows(m, ACME, segments, from, to));
      expectSame(want, got);
    });
  });

  it.each([at(-200), at(-100), at(1), at(2), at(3), at(500)])('latestPerSignalInSegments at %s', async (moment) => {
    const [want, got] = await both(ACME, (s, m) => s.latestPerSignalInSegments(m, ACME, segments, moment));
    expectSame(want, got);
  });

  it('latestPerSignal: the newest reading per signal, however far back', async () => {
    const [want, got] = await both(ACME, (s, m) => s.latestPerSignal(m, ACME, IMEIS, SIGNALS));
    expectSame(want, got);
    expect((want as Map<string, Date>).size).toBe(3);
  });

  it("another account's session gets nothing for ACME's loggers, though GridDB holds them", async () => {
    // GridDB has no row policy: the catalog, read through GLOBEX's session, is what refuses.
    const got = await asTenant(GLOBEX, (m) => griddb.read(m, ACME, IMEIS, SIGNALS, at(-60), at(60)));
    expect(got.size).toBe(0);
    const latest = await asTenant(GLOBEX, (m) => griddb.latestPerSignal(m, ACME, IMEIS, SIGNALS));
    expect(latest.size).toBe(0);
    // And GLOBEX's own logger is visible to GLOBEX.
    const own = await asTenant(GLOBEX, (m) => griddb.read(m, GLOBEX, ['IMEI-G'], ['vib_x'], at(-60), at(60)));
    expect(own.get('vib_x')?.length).toBeGreaterThan(0);
  });

  it('reads only the containers the catalog names: a window inside one month opens one per series', async () => {
    const before = gd.reads;
    await asTenant(ACME, (m) => griddb.read(m, ACME, ['IMEI-A'], ['vib_x'], at(10), at(60)));
    expect(gd.reads - before).toBe(1);
  });

  describe('the series catalog', () => {
    const catalog = () => runTenantSpanning(app, 'test catalog', (m) => m.query(
      `SELECT tenant_id, imei, signal, month, first_at, last_at, last_received_at FROM telemetry_series_month ORDER BY 1, 2, 3, 4`));
    class Sink implements TelemetryWriteStore {
      async ping() {}
      async write(r: MirrorReading[]) { return r.length; }
    }
    const mirror = () => new GriddbMirrorService(app, { send: async () => true } as unknown as MailService, new Sink());

    it('holds one row per series per month, with its first and last reading', async () => {
      const rows = await catalog();
      // 2 loggers x 3 signals x 2 months, plus GLOBEX's one series x 2 months.
      expect(rows).toHaveLength(14);
      const a = rows.find((r: { imei: string; signal: string; last_at: Date }) => r.imei === 'IMEI-A' && r.signal === 'vib_x'
        && new Date(r.last_at) >= MONTH);
      expect(new Date(a.first_at).getTime()).toBe(at(2).getTime());
      expect(new Date(a.last_at).getTime()).toBe(at(177).getTime());
    });

    it('is written by the mirror as it writes GridDB, revisions included', async () => {
      await owner.query(`UPDATE griddb_mirror_state SET heartbeat_at = now() WHERE id = 1`);
      const first = at(300);
      const revised = new Date(first.getTime() + 3_600_000);
      const write = (value: number, receivedAt: Date) => runTenantSpanning(app, 'test motor', (m) => m.query(
        `INSERT INTO telemetry_reading (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
         VALUES ($1, 'IMEI-M', 'motor_starts', $2, 'starts', $3, $4, 'live')
         ON CONFLICT (imei, signal, source_timestamp) DO UPDATE SET value = EXCLUDED.value, received_at = EXCLUDED.received_at`,
        [ACME, value, first, receivedAt]));
      await write(1, first);
      await mirror().pass();
      let row = (await catalog()).find((r: { imei: string }) => r.imei === 'IMEI-M');
      expect(new Date(row.last_received_at).getTime()).toBe(first.getTime());
      await write(2, revised);
      await mirror().pass();
      row = (await catalog()).find((r: { imei: string }) => r.imei === 'IMEI-M');
      expect(new Date(row.last_received_at).getTime()).toBe(revised.getTime());
    });

    it('two mirror passes fired together both settle, and the rows cover both', async () => {
      await owner.query(`UPDATE griddb_mirror_state SET heartbeat_at = now() WHERE id = 1`);
      await insert([
        { tenant: ACME, imei: 'IMEI-C', signal: 'vib_x', value: 1, at: at(-1) }, { tenant: ACME, imei: 'IMEI-C', signal: 'temp', value: 1, at: at(-1) },
        { tenant: ACME, imei: 'IMEI-C', signal: 'temp', value: 2, at: at(5) }, { tenant: ACME, imei: 'IMEI-C', signal: 'vib_x', value: 2, at: at(5) },
      ]);
      const results = await Promise.allSettled([mirror().pass(new Date(), 2), mirror().pass(new Date(), 2)]);
      expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
      // -1 is last month, 5 is this month: two months per signal.
      expect((await catalog()).filter((r: { imei: string }) => r.imei === 'IMEI-C')).toHaveLength(4);
    });

    it('refuses a write from a tenant session, and the rebuild from the application role', async () => {
      await expect(asTenant(ACME, (m) => m.query(
        `INSERT INTO telemetry_series_month (tenant_id, imei, signal, month, first_at, last_at, last_received_at)
         VALUES ($1, 'FAKE', 'vib_x', $2::date, $3, $3, $3)`, [ACME, MONTH, MONTH]))).rejects.toThrow(/row-level security/);
      await expect(runTenantSpanning(app, 'test rebuild', (m) => m.query(`SELECT telemetry_series_rebuild()`)))
        .rejects.toThrow(/permission denied/);
    });

    it('telemetry_series_rebuild restores what the mirror kept', async () => {
      const kept = await catalog();
      await owner.query(`TRUNCATE telemetry_series_month`);
      const [{ n }] = await owner.query(`SELECT telemetry_series_rebuild() AS n`);
      expect(Number(n)).toBe(kept.length);
      expect(await catalog()).toEqual(kept);
    });
  });

  describe('compare mode', () => {
    /** A clock well after every fixture reading, so every window is settled. */
    const LATER = () => at(10_000);
    class WrongBy extends MemoryGridDb {
      constructor(private readonly by: number, src: MemoryGridDb) { super(); this.containers = src.containers; }
      async window(key: SeriesKey, month: Date, from: Date, to: Date) {
        return (await super.window(key, month, from, to)).map((r) => ({ ...r, value: r.value + this.by }));
      }
    }

    it("returns Postgres's answer and counts GridDB's agreement", async () => {
      const cmp = new ComparingTelemetryStore(pg, griddb, GRIDDB_READ_METHODS, LATER);
      const store = cmp.asStore();
      const [want, got] = await asTenant(ACME, async (m) => [
        await pg.read(m, ACME, IMEIS, SIGNALS, at(-60), at(60)), await store.read(m, ACME, IMEIS, SIGNALS, at(-60), at(60)),
      ]);
      expect(got).toEqual(want);
      expect(cmp.tally.get('read')).toEqual({ same: 1, differ: 0, failed: 0, unsettled: 0 });
    });

    it('counts a GridDB that answers differently, and still returns Postgres', async () => {
      const cmp = new ComparingTelemetryStore(pg, new GriddbTelemetryStore(new WrongBy(0.5, gd), pg), GRIDDB_READ_METHODS, LATER);
      const store = cmp.asStore();
      const [want, got] = await asTenant(ACME, async (m) => [
        await pg.read(m, ACME, IMEIS, SIGNALS, at(-60), at(60)), await store.read(m, ACME, IMEIS, SIGNALS, at(-60), at(60)),
      ]);
      expect(got).toEqual(want);
      expect(cmp.tally.get('read')).toEqual({ same: 0, differ: 1, failed: 0, unsettled: 0 });
    });

    it('counts a GridDB that is down, and still returns Postgres', async () => {
      const down: SeriesBackend = { window: async () => { throw new Error('connection refused'); }, newest: async () => null };
      const cmp = new ComparingTelemetryStore(pg, new GriddbTelemetryStore(down, pg), GRIDDB_READ_METHODS, LATER);
      const got = await asTenant(ACME, (m) => cmp.asStore().read(m, ACME, IMEIS, SIGNALS, at(-60), at(60)));
      expect(got.size).toBe(3);
      expect(cmp.tally.get('read')).toEqual({ same: 0, differ: 0, failed: 1, unsettled: 0 });
    });

    it('compares a live window over its settled part only, and skips one wholly inside the last two minutes', async () => {
      // The clock stands 60 minutes into the month: [-60, 60] reaches into the unsettled two minutes.
      const cmp = new ComparingTelemetryStore(pg, griddb, GRIDDB_READ_METHODS, () => at(60));
      await asTenant(ACME, (m) => cmp.asStore().read(m, ACME, IMEIS, SIGNALS, at(-60), at(60)));
      await asTenant(ACME, (m) => cmp.asStore().read(m, ACME, IMEIS, SIGNALS, at(59), at(60)));
      expect(cmp.tally.get('read')).toEqual({ same: 1, differ: 0, failed: 0, unsettled: 1 });
    });

    it('does not compare a method GridDB passes to Postgres', async () => {
      // Every read is GridDB's now (QGDB3-read, second half); the writes are what passes.
      const cmp = new ComparingTelemetryStore(pg, griddb, GRIDDB_READ_METHODS, LATER);
      await runTenantSpanning(app, 'test twin write', (m) => cmp.asStore().insertTwinReading(m, ACME, 'IMEI-W', 'vib_x', 1, null, at(10_000)));
      expect(cmp.tally.size).toBe(0);
    });
  });

  describe('choosing the store', () => {
    afterEach(() => setTelemetryStoreForTests({}, null));

    it('reads Postgres by default, and on anything it does not recognise', () => {
      setTelemetryStoreForTests({}, null);
      expect(telemetryReadMode()).toBe('postgres');
      setTelemetryStoreForTests({ TELEMETRY_STORE_READ: 'gridb' }, null);
      expect(telemetryReadMode()).toBe('postgres');
    });

    it('reads Postgres when a GridDB mode is asked for without the connection', () => {
      setTelemetryStoreForTests({ TELEMETRY_STORE_READ: 'griddb' }, null);
      expect(telemetryReadMode()).toBe('postgres');
    });

    it('serves from GridDB in griddb mode, through the handle every reader holds', async () => {
      const wrong = new (class extends MemoryGridDb {
        async window(key: SeriesKey, month: Date, from: Date, to: Date) {
          return (await super.window(key, month, from, to)).map((r) => ({ ...r, value: -1 }));
        }
      })();
      wrong.containers = gd.containers;
      setTelemetryStoreForTests({ TELEMETRY_STORE_READ: 'griddb' }, wrong);
      expect(telemetryReadMode()).toBe('griddb');
      const got = await asTenant(ACME, (m) => telemetry.read(m, ACME, ['IMEI-A'], ['vib_x'], at(10), at(60)));
      expect(got.get('vib_x')!.every((r) => r.value === -1)).toBe(true);
    });
  });

  it('down path: TelemetrySeriesCatalog1767000000000 removes the catalog and its triggers, and ingest still works', async () => {
    await undoMigrationNamed(owner, 'TelemetrySeriesCatalog1767000000000');
    await expect(owner.query(`SELECT 1 FROM telemetry_series_month`)).rejects.toThrow(/does not exist/);
    await insert([{ tenant: ACME, imei: 'IMEI-Z', signal: 'vib_x', value: 1, at: at(30) }]);
    await owner.runMigrations({ transaction: 'all' });
  });
});
