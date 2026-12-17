import { ParquetReader } from '@dsnp/parquetjs';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { DataSource } from 'typeorm';
import { runTenantSpanning, withTenantId } from '../src/scope/tenant-session';
import { ArchiveStorage } from '../src/telemetry/archive/archive-storage';
import { GriddbExpiryService } from '../src/telemetry/griddb/griddb-expiry.service';
import { containerName, ExpiryStore, utcDay } from '../src/telemetry/griddb/griddb-store';
import { NewReading } from '../src/telemetry/store/telemetry-store';
import { telemetry } from '../src/telemetry/store/telemetry-store.factory';
import { installMemoryGridDb, MemoryGridDb } from './support/memory-griddb';
import { createAppDataSource, createTestDataSource, describeDb, ensureFixtureMonths, undoMigrationNamed } from './db';

const DAY = 86_400_000;

/** The shared in-memory GridDB, with the expiry's count, drop and trim over the same containers. */
const trimStore = (gd: MemoryGridDb): ExpiryStore => ({
  ping: () => gd.ping(),
  write: (readings) => gd.write(readings),
  window: (key, month, from, to) => gd.window(key, month, from, to),
  newest: (key, month, a, b) => gd.newest(key, month, a, b),
  // `at < before`; GridDB's windows are inclusive, readings millisecond-precise.
  count: async (key, month, before) => (await gd.window(key, month, new Date(0), new Date(before.getTime() - 1))).length,
  drop: (key, month) => gd.drop(key, month),
  trim: (key, month, before) => gd.trim(key, month, before),
});

/** A bucket on disk that can be told to keep a damaged copy, as verify-then-remove exists for. */
class DiskStorage implements ArchiveStorage {
  readonly configured = true;
  readonly root = mkdtempSync(join(tmpdir(), 'ta-trim-bucket-'));
  damage = false;
  async put(key: string, local: string) {
    const target = join(this.root, key);
    mkdirSync(dirname(target), { recursive: true });
    if (this.damage) writeFileSync(target, readFileSync(local).subarray(0, 200));
    else copyFileSync(local, target);
  }
  async get(key: string, local: string) { copyFileSync(join(this.root, key), local); }
  has(key: string) { return existsSync(join(this.root, key)); }
}

/**
 * D66's strict hot window: GridDB keeps 90 days, trimmed back to the start of the day the
 * window begins on every pass, not a whole month at a time. A per-second series lives in a
 * container per day, so its old days leave as whole containers; a minute series' month is
 * trimmed row by row. Either way the readings are archived and verified first, and
 * `griddb_trim_month` refuses a removal the archives do not account for.
 */
describeDb('griddb day trim', () => {
  let owner: DataSource;
  let app: DataSource;
  let gd: MemoryGridDb;
  let bucket: DiskStorage;
  const ACME = 'acme';
  const GLOBEX = 'globex';
  const NOW = new Date();
  // The edge: everything before the start of the day 90 days back goes.
  const EDGE = utcDay(new Date(NOW.getTime() - 90 * DAY));
  const OLD_DAY = new Date(EDGE.getTime() - 10 * DAY);
  const KEPT_DAY = new Date(EDGE.getTime() + 10 * DAY);
  const RAW = 'vibration_velocity_1s';
  const reading = (tenantId: string, imei: string, signal: string, when: Date, value = 1): NewReading =>
    ({ tenantId, imei, signal, value, unit: 'mm/s', at: when, receivedAt: when, source: 'live' });
  const write = (rows: NewReading[]) => runTenantSpanning(app, 'test write', (m) => telemetry.insertReadings(m, rows));
  const service = () => new GriddbExpiryService(app, bucket, trimStore(gd));
  const before = (t: Date) => gd.all().filter((r) => r.at < t).length;
  const monthOf = (t: Date) => new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1)).toISOString().slice(0, 10);
  const archives = () => owner.query(
    `SELECT tenant_id, part, row_count::int AS rows, verified_at, verify_error, object_key, trimmed_before
       FROM telemetry_archive ORDER BY tenant_id, month, part`);
  const rowsPer = async () => {
    const out: Record<string, number> = {};
    for (const a of await archives()) out[a.tenant_id] = (out[a.tenant_id] ?? 0) + a.rows;
    return out;
  };

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await ensureFixtureMonths(owner, OLD_DAY, NOW);
    for (const t of [ACME, GLOBEX]) await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [t]);
    app = await createAppDataSource();
  }, 60_000);

  beforeEach(async () => {
    gd = installMemoryGridDb();
    bucket = new DiskStorage();
    await owner.query(`TRUNCATE telemetry_series_month, telemetry_archive, griddb_trim, griddb_month_drop`);
    await write([
      // A minute series past the edge, and one reading a second before it.
      ...Array.from({ length: 10 }, (_, i) => reading(ACME, 'IMEI-A', 'vib_x', new Date(OLD_DAY.getTime() + i * 60_000), i)),
      reading(ACME, 'IMEI-A', 'vib_x', new Date(EDGE.getTime() - 1000)),
      // The same machine's per-second series: a day of it past the edge.
      ...Array.from({ length: 20 }, (_, i) => reading(ACME, 'IMEI-A', RAW, new Date(OLD_DAY.getTime() + i * 1000), i)),
      ...Array.from({ length: 4 }, (_, i) => reading(GLOBEX, 'IMEI-G', 'vib_x', new Date(OLD_DAY.getTime() + i * 60_000))),
      // Inside the window: never touched. The edge itself is the first instant kept.
      reading(ACME, 'IMEI-A', 'vib_x', EDGE),
      ...Array.from({ length: 5 }, (_, i) => reading(ACME, 'IMEI-A', 'vib_x', new Date(KEPT_DAY.getTime() + i * 60_000))),
      ...Array.from({ length: 3 }, (_, i) => reading(ACME, 'IMEI-A', RAW, new Date(KEPT_DAY.getTime() + i * 1000))),
    ]);
  });

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  it('archives each account, verifies it, then removes every reading before the edge; the window stays whole', async () => {
    expect(before(EDGE)).toBe(35);
    const result = await service().trim(NOW);
    expect(result.before).toBe(EDGE.toISOString());
    expect(result.months.every((m) => !m.error)).toBe(true);
    expect(before(EDGE)).toBe(0);
    expect(gd.count()).toBe(9);
    // The per-second series' old day went as a container, not row by row.
    expect(gd.containers.has(containerName({ tenantId: ACME, imei: 'IMEI-A', signal: RAW, sourceTimestamp: OLD_DAY }))).toBe(false);
    expect(gd.containers.has(containerName({ tenantId: ACME, imei: 'IMEI-A', signal: RAW, sourceTimestamp: KEPT_DAY }))).toBe(true);
    expect(await rowsPer()).toEqual({ [ACME]: 31, [GLOBEX]: 4 });
    const a = await archives();
    expect(a.every((r: { verified_at: Date | null; trimmed_before: Date }) =>
      r.verified_at && new Date(r.trimmed_before).getTime() === EDGE.getTime())).toBe(true);
    // The archive holds the per-second readings too, under the account's own prefix.
    const acme = a.find((r: { tenant_id: string; object_key: string }) => r.tenant_id === ACME && r.object_key.includes(monthOf(OLD_DAY).slice(0, 7)));
    expect(acme.object_key).toMatch(new RegExp(`^tenants/${ACME}/telemetry/.*/griddb-trim-${EDGE.toISOString().slice(0, 10)}-part-1\\.parquet$`));
    const local = join(mkdtempSync(join(tmpdir(), 'ta-read-')), 'p.parquet');
    await bucket.get(acme.object_key, local);
    const reader = await ParquetReader.openFile(local);
    const cursor = reader.getCursor();
    const signals: string[] = [];
    for (let r = await cursor.next(); r; r = await cursor.next()) signals.push((r as { signal: string }).signal);
    await reader.close();
    expect(signals.filter((s) => s === RAW)).toHaveLength(20);
    // The catalog moved with the readings: what is left starts at the edge.
    const [cat] = await owner.query(
      `SELECT min(first_at) AS first FROM telemetry_series_month WHERE tenant_id = $1`, [ACME]);
    expect(new Date(cat.first).getTime()).toBe(EDGE.getTime());
    const [{ n }] = await owner.query(`SELECT count(*)::int AS n FROM telemetry_series_month WHERE tenant_id = $1`, [GLOBEX]);
    expect(n).toBe(0);
  });

  it('a second pass with nothing before the edge archives and removes nothing', async () => {
    await service().trim(NOW);
    const again = await service().trim(NOW);
    expect(again.months).toEqual([]);
    expect((await archives()).length).toBe(2 + (monthOf(OLD_DAY) === monthOf(EDGE) ? 0 : 1));
  });

  it('refuses the removal when the archive read back does not match, and the readings stay readable', async () => {
    bucket.damage = true;
    const result = await service().trim(NOW);
    expect(result.months.length).toBeGreaterThan(0);
    expect(result.months.every((m) => /could not be read back|differs|holds/.test(m.error ?? ''))).toBe(true);
    expect(before(EDGE)).toBe(35);
    // Attempted directly with nothing verified, the database refuses it.
    const month = new Date(`${monthOf(OLD_DAY)}T00:00:00Z`);
    await expect(service().trimMonth(month, EDGE)).rejects.toThrow(/no verified archive of exactly that many/);
    expect(before(EDGE)).toBe(35);
    const back = await withTenantId(app, ACME, (m) => telemetry.read(m, ACME, ['IMEI-A'], [RAW], OLD_DAY, EDGE));
    expect(back.get(RAW)).toHaveLength(20);
  });

  it('refuses when a reading arrived after the archive, and the next pass archives it and removes it', async () => {
    const s = service();
    const month = new Date(`${monthOf(OLD_DAY)}T00:00:00Z`);
    await s.archiveTrim(month, EDGE, NOW);
    await write([reading(ACME, 'IMEI-A', RAW, new Date(OLD_DAY.getTime() + 3_600_000))]);
    await expect(s.trimMonth(month, EDGE)).rejects.toThrow(/for account acme .* no verified archive of exactly that many/);
    const again = await s.trim(NOW);
    expect(again.months.every((m) => !m.error)).toBe(true);
    expect(before(EDGE)).toBe(0);
  });

  describe('griddb_trim_month refuses what it must not remove', () => {
    const month = () => monthOf(OLD_DAY);
    const trim = (edge: Date, counts: unknown = [], series = '[]') => runTenantSpanning(app, 'test trim', (q) =>
      q.query(`SELECT griddb_trim_month($1::date, $2::timestamptz, $3::jsonb, $4::jsonb)`, [month(), edge, JSON.stringify(counts), series]));

    it('an edge that is not the start of a day', async () => {
      await expect(trim(new Date(EDGE.getTime() - 3_600_000))).rejects.toThrow(/not the start of a UTC day/);
    });
    it('an edge inside the 31-day floor, whatever the archives say', async () => {
      await expect(trim(utcDay(new Date(NOW.getTime() - 10 * DAY)))).rejects.toThrow(/less than 31 days ago/);
    });
    it('a series the caller left out', async () => {
      await expect(trim(EDGE)).rejects.toThrow(/did not count/);
      expect(before(EDGE)).toBe(35);
    });
    it('a tenant session, even with the right counts', async () => {
      await expect(withTenantId(app, ACME, (q) => q.query(
        `SELECT griddb_trim_month($1::date, $2::timestamptz, '[]'::jsonb, '[]'::jsonb)`, [month(), EDGE])))
        .rejects.toThrow(/only a tenant-spanning session/);
    });
    it('a direct call to the inner function, which is granted to nobody', async () => {
      await expect(runTenantSpanning(app, 'test inner', (q) => q.query(
        `SELECT griddb_trim_month_write($1::date, $2::timestamptz, '[]'::jsonb, '[]'::jsonb)`, [month(), EDGE])))
        .rejects.toThrow(/permission denied/);
    });
    it('a whole-month expiry does not take a trim archive as its proof', async () => {
      await service().archiveTrim(new Date(`${month()}T00:00:00Z`), EDGE, NOW);
      // Counts that match the trim's archive exactly: as a whole-month proof it is still refused.
      const series = (await owner.query(
        `SELECT tenant_id AS "tenantId", imei, signal FROM telemetry_series_month WHERE month = $1::date`, [month()]));
      const counts = Object.entries(await rowsPer()).map(([tenantId, rows]) => ({ tenantId, rows }));
      const expire = runTenantSpanning(app, 'test expire', (q) => q.query(
        `SELECT griddb_expire_month($1::date, $2::jsonb, $3::jsonb)`, [month(), JSON.stringify(counts), JSON.stringify(series)]));
      await expect(expire).rejects.toThrow(/griddb_expire_month: GridDB holds .* no verified archive of exactly that many/);
    });
  });

  it('two passes fired together both settle, and each reading is removed once', async () => {
    const results = await Promise.allSettled([service().trim(NOW), service().trim(NOW)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(before(EDGE)).toBe(0);
    const [{ removed }] = await owner.query(`SELECT coalesce(sum(rows_removed), 0)::int AS removed FROM griddb_trim`);
    expect(removed).toBe(35);
  });

  it('does nothing without a bucket', async () => {
    const off = new GriddbExpiryService(app, { configured: false } as ArchiveStorage, trimStore(gd));
    expect((await off.trim(NOW)).status).toBe('not_configured');
    expect(before(EDGE)).toBe(35);
  });

  it('refuses to start with a store that cannot remove readings', async () => {
    const noTrim = trimStore(gd);
    delete noTrim.trim;
    await expect(new GriddbExpiryService(app, bucket, noTrim).trim(NOW)).rejects.toThrow(/cannot remove readings/);
    expect(before(EDGE)).toBe(35);
  });

  it('down path: GriddbDayTrim1767600000000 removes the trim and puts the month expiry back', async () => {
    await undoMigrationNamed(owner, 'GriddbDayTrim1767600000000');
    await expect(owner.query(`SELECT 1 FROM griddb_trim`)).rejects.toThrow(/does not exist/);
    await expect(owner.query(`SELECT trimmed_before FROM telemetry_archive`)).rejects.toThrow(/does not exist/);
    const [{ src }] = await owner.query(`SELECT prosrc AS src FROM pg_proc WHERE proname = 'griddb_expire_month_write'`);
    expect(src).not.toMatch(/trimmed_before/);
    await owner.runMigrations({ transaction: 'all' });
  });
});
