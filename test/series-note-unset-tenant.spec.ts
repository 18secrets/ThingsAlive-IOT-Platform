import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { runTenantSpanning, withTenantId } from '../src/scope/tenant-session';
import { createAppDataSource, createTestDataSource, describeDb, undoMigrationNamed } from './db';

/**
 * `telemetry_series_note` refuses a session that has no account set (migration
 * `1767400000000`). Before it, a NULL comparison let such a session write any account's
 * series into the catalog. Each case attempts the write and expects the database to
 * refuse it, or to accept it.
 */
describeDb('telemetry_series_note with no account in the session', () => {
  let owner: DataSource;
  let app: DataSource;
  const NOTE = `SELECT telemetry_series_note($1, ARRAY['IMEI-1'], ARRAY['current'], ARRAY[now()], ARRAY[now()])`;
  // A connection that has never set an account. Once one has run a tenant transaction,
  // `ta.tenant_id` reads '' rather than NULL and even the old check refused it; the hole
  // was in fresh connections, which every pool hands out first. So each attempt gets one.
  const fresh = async <R>(fn: (ds: DataSource) => Promise<R>): Promise<R> => {
    const ds = await createAppDataSource();
    try { return await fn(ds); } finally { await ds.destroy(); }
  };
  const listed = async () => Number((await owner.query(`SELECT count(*) AS n FROM telemetry_series_month`))[0].n);

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ('acme', 'acme')`);
    app = await createAppDataSource();
  }, 60_000);

  beforeEach(async () => { await owner.query(`TRUNCATE telemetry_series_month`); });

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  it("refuses the app's bare pool, which has no account set, and lists nothing", async () => {
    await expect(fresh((ds) => ds.query(NOTE, ['acme']))).rejects.toThrow(/cannot be recorded from this session/);
    expect(await listed()).toBe(0);
  });

  it('refuses the owner too: the check reads the session, not the role', async () => {
    await expect(owner.query(NOTE, ['acme'])).rejects.toThrow(/cannot be recorded from this session/);
    expect(await listed()).toBe(0);
  });

  it("accepts the account's own session, and a tenant-spanning one", async () => {
    await withTenantId(app, 'acme', (m) => m.query(NOTE, ['acme']));
    await runTenantSpanning(app, 'test note', (m) => m.query(NOTE, ['acme']));
    expect(await listed()).toBe(1);
  });

  it('down path: SeriesNoteUnsetTenant1767400000000 puts back the check it replaced', async () => {
    await undoMigrationNamed(owner, 'SeriesNoteUnsetTenant1767400000000');
    await fresh((ds) => ds.query(NOTE, ['acme']));
    expect(await listed()).toBe(1);
    await owner.runMigrations({ transaction: 'all' });
    await owner.query(`TRUNCATE telemetry_series_month`);
    await expect(fresh((ds) => ds.query(NOTE, ['acme']))).rejects.toThrow(/cannot be recorded from this session/);
  });
});
