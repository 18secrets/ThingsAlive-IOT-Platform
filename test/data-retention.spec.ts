import { DataSource } from 'typeorm';
import { MotorRecordRetentionScheduler, motorRetentionDays } from '../src/motor-ingest/motor-record-retention.scheduler';
import { ArchiveStorage } from '../src/telemetry/archive/archive-storage';
import { HOT_DAYS, hotDays } from '../src/telemetry/archive/telemetry-archive.service';
import { GriddbExpiryService } from '../src/telemetry/griddb/griddb-expiry.service';
import { ExpiryStore } from '../src/telemetry/griddb/griddb-store';
import { clearReadings, memoryGridDb, seedReadings } from './support/memory-griddb';
import { createAppDataSource, createTestDataSource, describeDb, undoMigrationNamed } from './db';

const MIGRATION = 'MotorRecordRetention1766600000000';
const DAY = 86_400_000;

/** Never reached: these tests stop before anything is exported. */
const NO_BUCKET: ArchiveStorage = {
  configured: true,
  put: () => Promise.reject(new Error('nothing should be exported here')),
  get: () => Promise.reject(new Error('nothing should be read back here')),
};

/** Never reached either: a refused window stops the pass before GridDB is counted or dropped. */
const NO_GRIDDB: ExpiryStore = {
  ping: () => Promise.resolve(),
  write: () => Promise.reject(new Error('nothing should be written here')),
  window: () => Promise.reject(new Error('nothing should be read here')),
  newest: () => Promise.reject(new Error('nothing should be read here')),
  count: () => Promise.reject(new Error('nothing should be counted here')),
  drop: () => Promise.reject(new Error('nothing should be dropped here')),
};

/**
 * Dev keeps two months, not D14's ninety days (D64): the telemetry window is a setting
 * with D14's value as its default, and raw motor logger readings get a window of their
 * own. Every refusal here is attempted, not asserted to exist.
 */
describeDb('data retention: a shorter hot window, and raw motor readings pruned', () => {
  let owner: DataSource;
  let ds: DataSource;
  const saved = { ...process.env };

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    ds = await createAppDataSource();
  }, 60_000);

  afterAll(async () => { await ds?.destroy(); await owner?.destroy(); });

  afterEach(() => {
    delete process.env.TELEMETRY_HOT_DAYS;
    delete process.env.MOTOR_RECORDS_RETENTION_DAYS;
    Object.assign(process.env, saved);
  });

  describe('telemetry hot window', () => {
    const NOW = new Date('2026-11-30T09:00:00.000Z');
    let expiry: GriddbExpiryService;

    // A reading in each month, so each is a month GridDB holds: the expiry's candidates
    // come from the catalog, where the Postgres pass's came from its partitions.
    beforeEach(async () => {
      await clearReadings(owner);
      await seedReadings(owner, ['2026-08-15', '2026-09-15', '2026-10-15', '2026-11-15'].map((d) => ({
        tenantId: 'acme', imei: 'IMEI-R', signal: 'current', value: 1, at: new Date(`${d}T00:00:00Z`),
      })));
      expiry = new GriddbExpiryService(ds, NO_BUCKET, NO_GRIDDB);
    });

    const eligible = async () => (await expiry.eligibleMonths(NOW)).map((d) => d.toISOString().slice(0, 7));

    it('unset, it is D14\'s 90 days: August goes, September stays', async () => {
      expect(hotDays()).toBe(HOT_DAYS);
      expect(await eligible()).toContain('2026-08');
      expect(await eligible()).not.toContain('2026-09');
    });

    it('at 60 days the last two months stay and September goes', async () => {
      process.env.TELEMETRY_HOT_DAYS = '60';
      const months = await eligible();
      expect(months).toEqual(expect.arrayContaining(['2026-08', '2026-09']));
      expect(months).not.toContain('2026-10');
      expect(months).not.toContain('2026-11');
    });

    it('a window under 31 days is refused, and the pass archives nothing', async () => {
      process.env.TELEMETRY_HOT_DAYS = '6';
      await expect(expiry.run(NOW)).rejects.toThrow(/TELEMETRY_HOT_DAYS="6"/);
      expect(memoryGridDb().count()).toBe(4);
      expect(await owner.query(`SELECT count(*)::int AS n FROM telemetry_archive`)).toEqual([{ n: 0 }]);
    });

    it('a value that is not a whole number is refused rather than read as something else', () => {
      expect(() => hotDays({ TELEMETRY_HOT_DAYS: '60d' })).toThrow(/not a whole number/);
      expect(() => hotDays({ TELEMETRY_HOT_DAYS: '45.5' })).toThrow(/not a whole number/);
    });
  });

  describe('raw motor logger readings', () => {
    // The database's floor is measured from its own clock, so these are relative to now.
    const ago = (days: number) => new Date(Date.now() - days * DAY);
    let seq = 0;

    const reading = (readingAt: Date | null, receivedAt: Date) => owner.query(
      `INSERT INTO motor_sensor_records (device_id, seq, device_ts, voltage_v, current_a, power_factor, temperature_c, rpm, batch_id, received_at, reading_at, time_basis)
       VALUES ('MOTOR_R', $1, $1, 230, 4.2, 0.9, 41, 1450, 'b', $2, $3, CASE WHEN $3::timestamptz IS NULL THEN NULL ELSE 'approximate' END)`,
      [++seq, receivedAt, readingAt],
    );
    const left = async () => (await owner.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE reading_at IS NULL)::int AS pending FROM motor_sensor_records`,
    ))[0] as { n: number; pending: number };

    beforeEach(async () => {
      await owner.query(`TRUNCATE "motor_sensor_records", "motor_upload_log" CASCADE`);
      for (let i = 0; i < 5; i += 1) await reading(ago(90 + i), ago(90 + i));
      for (let i = 0; i < 3; i += 1) await reading(ago(10 + i), ago(10 + i));
      // Received 90 days ago and never placed: the motor job's queue, not yet telemetry.
      await reading(null, ago(90));
    });

    it('deletes placed readings older than the window, and keeps newer ones and the job\'s queue', async () => {
      const [row] = await ds.query(`SELECT prune_motor_sensor_records($1::timestamptz, 1000) AS n`, [ago(60)]);
      expect(Number(row.n)).toBe(5);
      expect(await left()).toEqual({ n: 4, pending: 1 });
    });

    it('the database refuses a cutoff less than 31 days back, whoever asks', async () => {
      await expect(ds.query(`SELECT prune_motor_sensor_records($1::timestamptz, 1000)`, [ago(6)]))
        .rejects.toThrow(/less than 31 days back/);
      expect((await left()).n).toBe(9);
    });

    it('the application role cannot delete a reading any other way', async () => {
      await expect(ds.query(`DELETE FROM motor_sensor_records`)).rejects.toThrow(/permission denied/);
      expect((await left()).n).toBe(9);
    });

    it('two prunes at once both settle, and each old reading is deleted once', async () => {
      const calls = await Promise.allSettled([1, 2].map(() =>
        ds.query(`SELECT prune_motor_sensor_records($1::timestamptz, 1000) AS n`, [ago(60)])));
      expect(calls.map((c) => c.status)).toEqual(['fulfilled', 'fulfilled']);
      const deleted = calls.reduce((sum, c) => sum + Number((c as PromiseFulfilledResult<{ n: string }[]>).value[0].n), 0);
      expect(deleted).toBe(5);
      expect(await left()).toEqual({ n: 4, pending: 1 });
    });

    it('the daily pass prunes in batches to the window MOTOR_RECORDS_RETENTION_DAYS sets', async () => {
      process.env.MOTOR_RECORDS_RETENTION_DAYS = '60';
      await new MotorRecordRetentionScheduler(ds).tick();
      expect(await left()).toEqual({ n: 4, pending: 1 });
    });

    it('unset, nothing is pruned; under 31 days, the setting is refused', async () => {
      expect(motorRetentionDays({})).toBeNull();
      await new MotorRecordRetentionScheduler(ds).tick();
      expect((await left()).n).toBe(9);
      expect(() => motorRetentionDays({ MOTOR_RECORDS_RETENTION_DAYS: '6' })).toThrow(/at least 31/);
    });
  });

  it(`${MIGRATION} comes off cleanly: the function and its index go, and the readings stay`, async () => {
    const before = (await owner.query(`SELECT count(*)::int AS n FROM motor_sensor_records`))[0].n;
    await undoMigrationNamed(owner, MIGRATION);
    const [fn] = await owner.query(`SELECT to_regprocedure('prune_motor_sensor_records(timestamptz, integer)') AS f`);
    const [ix] = await owner.query(`SELECT to_regclass('ix_motor_sensor_records_placed_at') AS i`);
    expect(fn.f).toBeNull();
    expect(ix.i).toBeNull();
    expect((await owner.query(`SELECT count(*)::int AS n FROM motor_sensor_records`))[0].n).toBe(before);
    await owner.runMigrations({ transaction: 'all' });
  });
});
