import { DataSource } from 'typeorm';
import { MailService } from '../src/mail/mail.service';
import { runTenantSpanning } from '../src/scope/tenant-session';
import { GriddbBackfillService } from '../src/telemetry/griddb/griddb-backfill.service';
import { GriddbMirrorService } from '../src/telemetry/griddb/griddb-mirror.service';
import { BackfillStore, containerName, MirrorReading, SeriesKey } from '../src/telemetry/griddb/griddb-store';
import { createAppDataSource, createTestDataSource, describeDb, ensureFixtureMonths, undoMigrationNamed } from './db';

/** GridDB's write contract (a put replaces) plus its count, and a switch to lose rows. */
class FakeStore implements BackfillStore {
  held = new Map<string, MirrorReading>();
  writes = 0;
  /** Containers whose writes are silently dropped: a GridDB that lost data. */
  losing = new Set<string>();
  async ping() {}
  async write(readings: MirrorReading[]) {
    for (const r of readings) {
      this.writes++;
      const c = containerName(r);
      if (!this.losing.has(c)) this.held.set(`${c}@${r.sourceTimestamp.getTime()}`, r);
    }
    return readings.length;
  }
  async count(key: SeriesKey, month: Date, before: Date) {
    const c = containerName({ ...key, sourceTimestamp: month });
    return [...this.held.entries()].filter(([k, r]) => k.startsWith(`${c}@`) && r.sourceTimestamp < before).length;
  }
}

/**
 * Copying history into GridDB (D65; migration GriddbBackfill1767100000000).
 *
 * Proved against Postgres through the ta_app connection the scheduler uses, with GridDB
 * faked: the cursor, the locks, the verification and the refusals are all Postgres's.
 */
describeDb('griddb history back-fill', () => {
  let owner: DataSource;
  let app: DataSource;
  const ACME = 'acme';
  const GLOBEX = 'globex';
  // Last month, wholly in the past: a month nothing new arrives in during the test.
  const MONTH = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1));
  const at = (minutes: number) => new Date(MONTH.getTime() + minutes * 60_000);
  const NOW = new Date();

  const insert = (rows: { tenant: string; imei: string; signal: string; value: number; at: Date }[]) =>
    runTenantSpanning(app, 'test ingest', async (m) => {
      for (const r of rows) {
        await m.query(
          `INSERT INTO telemetry_reading (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
           VALUES ($1, $2, $3, $4, 'u', $5, $5, 'live') ON CONFLICT DO NOTHING`,
          [r.tenant, r.imei, r.signal, r.value, r.at],
        );
      }
    });
  const job = async () => (await owner.query(`SELECT * FROM griddb_backfill WHERE month = $1`, [MONTH]))[0];
  const runToEnd = async (svc: GriddbBackfillService, chunk: number, per: number) => {
    for (let i = 0; i < 1000; i++) if (!(await svc.step(NOW, chunk, per))) return i;
    throw new Error('the back-fill never finished');
  };

  /** 3 series of ACME's over the month, 1 of GLOBEX's sharing a signal name: 4 x 30 readings. */
  const fixture = () => {
    const rows: Parameters<typeof insert>[0] = [];
    for (let i = 0; i < 30; i++) {
      rows.push({ tenant: ACME, imei: 'IMEI-A', signal: 'vib_x', value: i, at: at(i * 997) });
      rows.push({ tenant: ACME, imei: 'IMEI-A', signal: 'temp', value: i + 0.5, at: at(i * 997) });
      rows.push({ tenant: ACME, imei: 'IMEI-B', signal: 'vib_x', value: -i, at: at(i * 997 + 1) });
      rows.push({ tenant: GLOBEX, imei: 'IMEI-G', signal: 'vib_x', value: 100 + i, at: at(i * 997 + 2) });
    }
    return rows;
  };

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await ensureFixtureMonths(owner, MONTH, new Date());
    for (const t of [ACME, GLOBEX]) await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [t]);
    app = await createAppDataSource();
  }, 60_000);

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE telemetry_reading, griddb_mirror_queue, telemetry_series_month, griddb_backfill`);
    // No heartbeat: the mirror's trigger queues nothing, so only the back-fill copies.
    await owner.query(`UPDATE griddb_mirror_state SET heartbeat_at = NULL WHERE id = 1`);
    await insert(fixture());
    await owner.query(`SELECT griddb_backfill_request($1, $1)`, [MONTH]);
  });

  it('copies a month in chunks, resuming from its cursor, and proves it by counting both stores', async () => {
    const store = new FakeStore();
    const svc = new GriddbBackfillService(app, store);
    // A chunk of 7 over 120 readings: 18 copying steps, the last short.
    expect(await svc.step(NOW, 7, 2)).toMatchObject({ status: 'copying', copied: 7 });
    expect(await job()).toMatchObject({ status: 'copying', cursor_imei: 'IMEI-A', cursor_signal: 'temp' });
    await runToEnd(svc, 7, 2);
    const done = await job();
    expect(done).toMatchObject({ status: 'done', copied: '120', postgres_rows: '120', griddb_rows: '120', mismatched: null });
    expect(done.finished_at).not.toBeNull();
    // Every reading written exactly once, with its value.
    expect(store.writes).toBe(120);
    expect(store.held.size).toBe(120);
    const g = [...store.held.values()].find((r) => r.imei === 'IMEI-G' && r.value === 129);
    expect(g?.tenantId).toBe(GLOBEX);
    // And the catalog says GridDB holds the month for all four series.
    const [{ n }] = await owner.query(`SELECT count(*)::int AS n FROM telemetry_series_month WHERE month = $1`, [MONTH]);
    expect(n).toBe(4);
  });

  it('writes the revision when one lands while the month is copying', async () => {
    const store = new FakeStore();
    const svc = new GriddbBackfillService(app, store);
    await svc.step(NOW, 7, 2);
    // Motor ingest revises a reading the cursor has already passed, and the mirror is live.
    await owner.query(`UPDATE griddb_mirror_state SET heartbeat_at = now() WHERE id = 1`);
    await runTenantSpanning(app, 'test revise', (m) => m.query(
      `UPDATE telemetry_reading SET value = 4242, received_at = now() WHERE imei = 'IMEI-A' AND signal = 'temp' AND source_timestamp = $1`,
      [at(0)]));
    await runToEnd(svc, 7, 2);
    await new GriddbMirrorService(app, { send: async () => true } as unknown as MailService, store).pass();
    const held = [...store.held.values()].find((r) => r.imei === 'IMEI-A' && r.signal === 'temp' && r.sourceTimestamp.getTime() === at(0).getTime());
    expect(held?.value).toBe(4242);
  });

  it('marks the month mismatched, naming the series, when GridDB holds fewer than Postgres', async () => {
    const store = new FakeStore();
    store.losing.add(containerName({ tenantId: ACME, imei: 'IMEI-B', signal: 'vib_x', sourceTimestamp: MONTH }));
    await runToEnd(new GriddbBackfillService(app, store), 50, 2);
    const j = await job();
    expect(j.status).toBe('mismatch');
    expect(j.mismatched).toMatch(/acme\/IMEI-B\/vib_x: Postgres 30, GridDB 0/);
  });

  it('marks the month mismatched when Postgres holds a series the catalog never listed', async () => {
    const store = new FakeStore();
    await runToEnd(new GriddbBackfillService(app, store), 50, 2);
    expect((await job()).status).toBe('done');
    // Re-verify after a series has gone missing from the list.
    await owner.query(`DELETE FROM telemetry_series_month WHERE imei = 'IMEI-G'`);
    await owner.query(`UPDATE griddb_backfill SET status = 'verifying', cursor_imei = '', cursor_signal = '', cursor_at = $2,
      postgres_rows = 0, griddb_rows = 0, mismatched = NULL, finished_at = NULL WHERE month = $1`, [MONTH, NOW]);
    await runToEnd(new GriddbBackfillService(app, store), 50, 2);
    const j = await job();
    expect(j.status).toBe('mismatch');
    expect(j.mismatched).toMatch(/a series was never copied/);
  });

  it('two steps fired together both settle, and no reading is copied twice', async () => {
    // The first step is held inside its GridDB write, the month's row still locked, until
    // the second has had its turn. Fired bare, the first could commit before the second
    // began (it did on CI), and the test would prove nothing about the lock.
    const store = new FakeStore();
    let entered!: () => void;
    const inWrite = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const write = store.write.bind(store);
    store.write = async (readings) => { entered(); await gate; return write(readings); };
    const svc = () => new GriddbBackfillService(app, store);

    const first = svc().step(NOW, 200, 2);
    await inWrite;
    const second = svc().step(NOW, 200, 2);
    // SKIP LOCKED answers at once. A step that waited on the lock instead would still be
    // waiting here, and would verify the month once released, so it would not be null.
    await Promise.race([second, new Promise((r) => setTimeout(r, 1_000))]);
    release();
    const results = await Promise.allSettled([first, second]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value?.status ?? null : 'failed'))).toEqual(['verifying', null]);
    expect(store.writes).toBe(120);
  });

  it('is requested by the owner only, and the scheduler cannot add or remove a month', async () => {
    await expect(runTenantSpanning(app, 'test request', (m) => m.query(`SELECT griddb_backfill_request($1, $1)`, [MONTH])))
      .rejects.toThrow(/permission denied/);
    await expect(runTenantSpanning(app, 'test insert', (m) => m.query(`INSERT INTO griddb_backfill (month) VALUES ($1)`, [at(-60 * 24 * 40)])))
      .rejects.toThrow(/permission denied/);
    await expect(runTenantSpanning(app, 'test delete', (m) => m.query(`DELETE FROM griddb_backfill`)))
      .rejects.toThrow(/permission denied/);
    // Asking again for a month already asked for adds nothing.
    const [{ n }] = await owner.query(`SELECT griddb_backfill_request($1, $1) AS n`, [MONTH]);
    expect(n).toBe(0);
  });

  it('refuses half a cursor', async () => {
    await expect(owner.query(`UPDATE griddb_backfill SET cursor_imei = 'X' WHERE month = $1`, [MONTH])).rejects.toThrow(/ck_griddb_backfill_cursor/);
  });

  it('down path: GriddbBackfill1767100000000 removes the table and the request function', async () => {
    await undoMigrationNamed(owner, 'GriddbBackfill1767100000000');
    await expect(owner.query(`SELECT 1 FROM griddb_backfill`)).rejects.toThrow(/does not exist/);
    await expect(owner.query(`SELECT griddb_backfill_request(now()::date, now()::date)`)).rejects.toThrow(/does not exist/);
    await owner.runMigrations({ transaction: 'all' });
  });
});
