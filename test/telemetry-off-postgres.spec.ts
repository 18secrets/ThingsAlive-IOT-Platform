import { DataSource } from 'typeorm';
import { createTestDataSource, describeDb, undoMigrationNamed } from './db';

/**
 * `TelemetryOffPostgres1767500000000`: Postgres stops holding raw readings (D65, amended
 * 8 Dec).
 *
 * The migration is the one step of D65 that cannot be taken back with the data: what it
 * drops held readings. So its refusal matters more than its drop. A reading still in the
 * mirror's queue is one GridDB was never given, and once the queue is gone nothing could
 * give it; the migration must refuse, and refusing must leave everything standing, not
 * half of it.
 */
describeDb('TelemetryOffPostgres1767500000000', () => {
  let ds: DataSource;

  const TABLES = ['telemetry_reading', 'griddb_mirror_queue', 'griddb_backfill'];
  const FUNCTIONS = [
    'ensure_telemetry_partition', 'drop_archived_telemetry_partition', 'telemetry_series_rebuild',
    'griddb_mirror_requeue', 'griddb_backfill_request', 'griddb_mirror_enqueue',
  ];
  // What the migration keeps, because GridDB cannot hold any of it.
  const KEPT = ['telemetry_series_month', 'griddb_mirror_state', 'telemetry_archive', 'telemetry_partition_drop'];

  const tables = async (names: string[]): Promise<string[]> =>
    (await ds.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1) ORDER BY tablename`, [names],
    )).map((r: { tablename: string }) => r.tablename);
  const functions = async (): Promise<string[]> =>
    (await ds.query(
      `SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY($1) ORDER BY proname`, [FUNCTIONS],
    )).map((r: { proname: string }) => r.proname);
  const partitions = async (): Promise<number> =>
    (await ds.query(`SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = to_regclass('public.telemetry_reading')`))[0].n;

  beforeAll(async () => {
    ds = await createTestDataSource();
    await ds.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await ds.runMigrations({ transaction: 'all' });
  }, 60_000);

  afterAll(async () => { await ds?.destroy(); });

  it('drops the readings table, the mirror queue, the back-fill and their functions on the way up', async () => {
    expect(await tables(TABLES)).toEqual([]);
    expect(await functions()).toEqual([]);
    expect(await tables(KEPT)).toEqual([...KEPT].sort());
  });

  it('restores the empty structures on the way down, partitions and mirror trigger included', async () => {
    // Named, not "the last one": a later migration would make undoLastMigration() undo that instead.
    await undoMigrationNamed(ds, 'TelemetryOffPostgres1767500000000');

    expect(await tables(TABLES)).toEqual([...TABLES].sort());
    expect(await functions()).toEqual([...FUNCTIONS].sort());
    // Two months back and twelve ahead, as TelemetryPartitioning built them.
    expect(await partitions()).toBe(15);
    const triggers = await ds.query(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.telemetry_reading'::regclass AND NOT tgisinternal ORDER BY tgname`,
    );
    expect(triggers.map((t: { tgname: string }) => t.tgname))
      .toEqual(['tr_telemetry_reading_griddb_mirror', 'tr_telemetry_reading_griddb_mirror_update']);
    const guarded = await ds.query(
      `SELECT relname FROM pg_class WHERE relname = ANY($1) AND relrowsecurity AND relforcerowsecurity ORDER BY relname`,
      [['griddb_mirror_queue', 'telemetry_reading']],
    );
    expect(guarded.map((r: { relname: string }) => r.relname)).toEqual(['griddb_mirror_queue', 'telemetry_reading']);
  }, 60_000);

  it('refuses to go up while the mirror queue holds a reading, and drops nothing', async () => {
    // The owner bypasses the queue's policy: this is the reading the trigger would have queued.
    await ds.query(
      `INSERT INTO griddb_mirror_queue (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
       VALUES ('acme', '358000000000001', 'temperature', 41.5, 'C', '2026-12-07T10:00:00Z', '2026-12-07T10:00:05Z', 'live')`,
    );

    await expect(ds.runMigrations({ transaction: 'all' })).rejects.toThrow(/griddb_mirror_queue still holds 1 reading/);

    expect(await tables(TABLES)).toEqual([...TABLES].sort());
    expect(await functions()).toEqual([...FUNCTIONS].sort());
    expect((await ds.query(`SELECT count(*)::int AS n FROM griddb_mirror_queue`))[0].n).toBe(1);
    const [applied] = await ds.query(`SELECT count(*)::int AS n FROM migrations WHERE name = 'TelemetryOffPostgres1767500000000'`);
    expect(applied.n).toBe(0);
  }, 60_000);

  it('goes up once the queue is empty', async () => {
    await ds.query(`DELETE FROM griddb_mirror_queue`);
    await ds.runMigrations({ transaction: 'all' });

    expect(await tables(TABLES)).toEqual([]);
    expect(await functions()).toEqual([]);
    expect(await tables(KEPT)).toEqual([...KEPT].sort());
  }, 60_000);
});
