import { ParquetReader } from '@dsnp/parquetjs';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { DataSource } from 'typeorm';
import { runTenantSpanning, withTenantId } from '../src/scope/tenant-session';
import { ArchiveStorage } from '../src/telemetry/archive/archive-storage';
import { GriddbExpiryService } from '../src/telemetry/griddb/griddb-expiry.service';
import { containerName, ExpiryStore, MirrorReading, SeriesKey, SeriesRow } from '../src/telemetry/griddb/griddb-store';
import { NewReading } from '../src/telemetry/store/telemetry-store';
import { setTelemetryStoreForTests, telemetry } from '../src/telemetry/store/telemetry-store.factory';
import { createAppDataSource, createTestDataSource, describeDb, ensureFixtureMonths, undoMigrationNamed } from './db';

/** GridDB as the expiry sees it: containers to read, count and drop. */
class MemoryGridDb implements ExpiryStore {
  containers = new Map<string, Map<number, SeriesRow>>();
  async ping() {}
  async write(readings: MirrorReading[]) {
    for (const r of readings) {
      const name = containerName(r);
      const rows = this.containers.get(name) ?? new Map<number, SeriesRow>();
      rows.set(r.sourceTimestamp.getTime(), { at: r.sourceTimestamp, value: r.value, unit: r.unit, receivedAt: r.receivedAt, source: r.source });
      this.containers.set(name, rows);
    }
    return readings.length;
  }
  private rows(key: SeriesKey, month: Date) {
    return [...(this.containers.get(containerName({ ...key, sourceTimestamp: month }))?.values() ?? [])]
      .sort((a, b) => a.at.getTime() - b.at.getTime());
  }
  async window(key: SeriesKey, month: Date, from: Date, to: Date) { return this.rows(key, month).filter((r) => r.at >= from && r.at <= to); }
  async newest(key: SeriesKey, month: Date, a: Date, b: Date) { return this.rows(key, month).filter((r) => r.at >= a && r.at <= b).pop() ?? null; }
  async count(key: SeriesKey, month: Date, before: Date) { return this.rows(key, month).filter((r) => r.at < before).length; }
  async drop(key: SeriesKey, month: Date) { this.containers.delete(containerName({ ...key, sourceTimestamp: month })); }
  inMonth(month: Date): number {
    const tag = `_${month.getUTCFullYear()}_${String(month.getUTCMonth() + 1).padStart(2, '0')}`;
    return [...this.containers.entries()].filter(([n]) => n.endsWith(tag)).reduce((a, [, c]) => a + c.size, 0);
  }
}

/** A bucket on disk that can be told to keep a damaged copy, as verify-then-drop exists for. */
class DiskStorage implements ArchiveStorage {
  readonly configured = true;
  readonly root = mkdtempSync(join(tmpdir(), 'ta-griddb-bucket-'));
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
 * D14's expiry for GridDB months (D65, QGDB4): export per account, verify by reading the
 * object back, and only then drop the month's containers, with `griddb_expire_month`
 * refusing any drop the archives do not account for. GridDB is the in-memory stand-in
 * (CI has none); what is proved is the order, the refusals and the database's rule.
 */
describeDb('griddb expiry', () => {
  let owner: DataSource;
  let app: DataSource;
  let gd: MemoryGridDb;
  let bucket: DiskStorage;
  const ACME = 'acme';
  const GLOBEX = 'globex';
  const NOW = new Date();
  // Five months back: well past the 90-day hot window.
  const OLD = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() - 5, 1));
  const RECENT = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), 1));
  const at = (month: Date, minutes: number) => new Date(month.getTime() + minutes * 60_000);
  const reading = (tenantId: string, imei: string, signal: string, when: Date, value = 1): NewReading =>
    ({ tenantId, imei, signal, value, unit: 'A', at: when, receivedAt: when, source: 'live' });
  const write = (rows: NewReading[]) => runTenantSpanning(app, 'test write', (m) => telemetry.insertReadings(m, rows));
  const service = () => new GriddbExpiryService(app, bucket, gd);
  const catalog = async (month: Date) => Number((await owner.query(
    `SELECT count(*) AS n FROM telemetry_series_month WHERE month = $1::date`, [month.toISOString().slice(0, 10)]))[0].n);
  const drops = () => owner.query(`SELECT month::text, rows_dropped::int AS rows, containers FROM griddb_month_drop ORDER BY 1`);
  const archives = () => owner.query(`SELECT tenant_id, part, row_count::int AS rows, store, verified_at, verify_error, object_key
                                        FROM telemetry_archive ORDER BY tenant_id, part`);

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await ensureFixtureMonths(owner, OLD, NOW);
    for (const t of [ACME, GLOBEX]) await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [t]);
    app = await createAppDataSource();
    // ACME's vibration logger was bound to M1 from the start of OLD: the archive names it.
    await owner.query(
      `INSERT INTO equipment_profile (tenant_id, source_system, external_id, tier, readiness, updated_by)
         VALUES ($1, 'legacy', 'M1', 'standard', '{}'::jsonb, 'u')`, [ACME]);
    await owner.query(
      `INSERT INTO signal_binding_version (tenant_id, source_system, external_id, signal_key, measurement_role, component_id,
         origin, imei, channel, canonical_unit, valid_from, is_primary, status, discovered_by, approved_by, approved_at)
       VALUES ($1, 'legacy', 'M1', 'vib_x', 'vibration', '', 'physical', 'IMEI-A', 'vib_x', 'mm/s', $2, true, 'active', 'manual', 'u', $2)`,
      [ACME, OLD]);
  }, 60_000);

  beforeEach(async () => {
    gd = new MemoryGridDb();
    bucket = new DiskStorage();
    setTelemetryStoreForTests({ TELEMETRY_STORE_READ: 'griddb', TELEMETRY_STORE_WRITE: 'griddb' }, gd);
    await owner.query(`TRUNCATE telemetry_series_month, telemetry_archive, griddb_month_drop`);
    await write([
      ...Array.from({ length: 30 }, (_, i) => reading(ACME, 'IMEI-A', 'vib_x', at(OLD, i * 60), i)),
      ...Array.from({ length: 10 }, (_, i) => reading(ACME, 'IMEI-A', 'temp', at(OLD, i * 60))),
      ...Array.from({ length: 5 }, (_, i) => reading(GLOBEX, 'IMEI-G', 'vib_x', at(OLD, i * 60))),
      // This month: hot, never touched.
      reading(ACME, 'IMEI-A', 'vib_x', at(RECENT, 1)),
    ]);
  });

  afterAll(async () => {
    setTelemetryStoreForTests({}, null);
    await app?.destroy();
    await owner?.destroy();
  });

  it('archives each account, verifies it, and only then drops the month; the hot month stays', async () => {
    const result = await service().run(NOW);
    expect(result.months.map((m) => [m.month, m.error ?? null])).toEqual([[OLD.toISOString().slice(0, 7), null]]);
    expect(result.months[0].expired).toBe(45);
    expect(gd.inMonth(OLD)).toBe(0);
    expect(gd.inMonth(RECENT)).toBe(1);
    expect(await catalog(OLD)).toBe(0);
    expect(await drops()).toEqual([{ month: OLD.toISOString().slice(0, 10), rows: 45, containers: 3 }]);
    const a = await archives();
    expect(a.map((r: { tenant_id: string; rows: number; store: string }) => [r.tenant_id, r.rows, r.store]))
      .toEqual([[ACME, 40, 'griddb'], [GLOBEX, 5, 'griddb']]);
    expect(a.every((r: { verified_at: Date | null }) => r.verified_at)).toBe(true);
    // The file is the Postgres archiver's format, under the account's own prefix, with the binding.
    const acme = a.find((r: { tenant_id: string }) => r.tenant_id === ACME);
    expect(acme.object_key).toMatch(new RegExp(`^tenants/${ACME}/telemetry/`));
    const local = join(mkdtempSync(join(tmpdir(), 'ta-read-')), 'p.parquet');
    await bucket.get(acme.object_key, local);
    const reader = await ParquetReader.openFile(local);
    const cursor = reader.getCursor();
    const rows: Record<string, unknown>[] = [];
    for (let r = await cursor.next(); r; r = await cursor.next()) rows.push(r as Record<string, unknown>);
    await reader.close();
    expect(rows).toHaveLength(40);
    const vib = rows.find((r) => r.signal === 'vib_x')!;
    expect([vib.equipment_external_id, vib.measurement_role, vib.id]).toEqual(['M1', 'vibration', `IMEI-A|vib_x|${OLD.getTime()}`]);
    expect(rows.find((r) => r.signal === 'temp')!.equipment_external_id ?? null).toBeNull();
  });

  it('refuses the drop when the archive read back does not match, and the readings stay readable', async () => {
    bucket.damage = true;
    const result = await service().run(NOW);
    expect(result.months[0].error).toMatch(/could not be read back|differs|holds/);
    expect(gd.inMonth(OLD)).toBe(45);
    // The drop itself, attempted directly with nothing verified, is refused by the database.
    await expect(service().expireMonth(OLD)).rejects.toThrow(/no verified archive of exactly that many/);
    expect(gd.inMonth(OLD)).toBe(45);
    expect(await catalog(OLD)).toBe(3);
    const back = await withTenantId(app, ACME, (m) => telemetry.read(m, ACME, ['IMEI-A'], ['vib_x'], OLD, at(OLD, 60 * 40)));
    expect(back.get('vib_x')).toHaveLength(30);
    expect(await drops()).toEqual([]);
  });

  it('refuses the drop when a reading arrived after the archive, and the next pass archives it and drops', async () => {
    const s = service();
    await s.archiveMonth(OLD, NOW);
    await write([reading(ACME, 'IMEI-A', 'vib_x', at(OLD, 5))]);
    await expect(s.expireMonth(OLD)).rejects.toThrow(/GridDB holds 41 row\(s\) for account acme/);
    expect(gd.inMonth(OLD)).toBe(46);
    const again = await s.run(NOW);
    expect(again.months[0].archived).toEqual([{ tenantId: ACME, rows: 41, part: 2 }]);
    expect(again.months[0].expired).toBe(46);
    expect(gd.inMonth(OLD)).toBe(0);
  });

  describe('griddb_expire_month refuses what the archives do not account for', () => {
    const month = () => OLD.toISOString().slice(0, 10);
    const series = JSON.stringify([
      { tenantId: ACME, imei: 'IMEI-A', signal: 'temp' }, { tenantId: ACME, imei: 'IMEI-A', signal: 'vib_x' },
      { tenantId: GLOBEX, imei: 'IMEI-G', signal: 'vib_x' },
    ]);
    const expire = (counts: unknown, s = series, m = month()) => runTenantSpanning(app, 'test expire', (q) =>
      q.query(`SELECT griddb_expire_month($1::date, $2::jsonb, $3::jsonb)`, [m, JSON.stringify(counts), s]));
    beforeEach(async () => { await service().archiveMonth(OLD, NOW); });

    it('a count that differs from the verified archive', async () => {
      await expect(expire([{ tenantId: ACME, rows: 39 }, { tenantId: GLOBEX, rows: 5 }])).rejects.toThrow(/39 row\(s\) for account acme/);
      expect(await catalog(OLD)).toBe(3);
    });
    it('an account left out of the recount', async () => {
      await expect(expire([{ tenantId: ACME, rows: 40 }])).rejects.toThrow(/no recount for account globex/);
    });
    it('a series left out of the list', async () => {
      const short = JSON.stringify([{ tenantId: ACME, imei: 'IMEI-A', signal: 'vib_x' }, { tenantId: GLOBEX, imei: 'IMEI-G', signal: 'vib_x' }]);
      await expect(expire([{ tenantId: ACME, rows: 40 }, { tenantId: GLOBEX, rows: 5 }], short)).rejects.toThrow(/did not count/);
      expect(await catalog(OLD)).toBe(3);
    });
    it('a month still inside the 31-day floor, whatever the archives say', async () => {
      await expect(expire([], '[]', RECENT.toISOString().slice(0, 10))).rejects.toThrow(/ended less than 31 days ago/);
    });
    it('the right counts are accepted, and the catalog loses exactly those series', async () => {
      await expire([{ tenantId: ACME, rows: 40 }, { tenantId: GLOBEX, rows: 5 }]);
      expect(await catalog(OLD)).toBe(0);
      expect(await catalog(RECENT)).toBe(1);
    });
    it('a tenant session, even with the right counts', async () => {
      await expect(withTenantId(app, ACME, (q) => q.query(`SELECT griddb_expire_month($1::date, $2::jsonb, $3::jsonb)`,
        [month(), JSON.stringify([{ tenantId: ACME, rows: 40 }, { tenantId: GLOBEX, rows: 5 }]), series])))
        .rejects.toThrow(/only a tenant-spanning session/);
      expect(await catalog(OLD)).toBe(3);
    });
    it('a direct call to the inner function, which is granted to nobody', async () => {
      await expect(runTenantSpanning(app, 'test inner', (q) => q.query(`SELECT griddb_expire_month_write($1::date, '[]'::jsonb, '[]'::jsonb)`, [month()])))
        .rejects.toThrow(/permission denied/);
    });
  });

  it('two passes fired together both settle, and the month is dropped once', async () => {
    const results = await Promise.allSettled([service().run(NOW), service().run(NOW)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(gd.inMonth(OLD)).toBe(0);
    expect(await drops()).toEqual([{ month: OLD.toISOString().slice(0, 10), rows: 45, containers: 3 }]);
  });

  it("Postgres's partition drop no longer accepts a GridDB archive as its proof", async () => {
    await service().archiveMonth(OLD, NOW);
    // The same month in Postgres, with ACME's 40 readings and only GridDB's archive of them.
    await runTenantSpanning(app, 'test pg rows', async (m) => {
      for (let i = 0; i < 40; i++) {
        await m.query(
          `INSERT INTO telemetry_reading (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
           VALUES ($1, 'IMEI-A', $2, 1, 'A', $3, $3, 'live')`, [ACME, i < 30 ? 'vib_x' : 'temp', at(OLD, (i % 30) * 60)]);
      }
    });
    await expect(owner.query(`SELECT drop_archived_telemetry_partition($1::date)`, [OLD.toISOString().slice(0, 10)]))
      .rejects.toThrow(/no verified archive of exactly that many/);
    await owner.query(`TRUNCATE telemetry_reading`);
  });

  it('does nothing without a bucket', async () => {
    const off = new GriddbExpiryService(app, { configured: false } as ArchiveStorage, gd);
    expect((await off.run(NOW)).status).toBe('not_configured');
    expect(gd.inMonth(OLD)).toBe(45);
  });

  it('down path: GriddbExpiry1767300000000 removes the expiry and the store column', async () => {
    await undoMigrationNamed(owner, 'GriddbExpiry1767300000000');
    await expect(owner.query(`SELECT 1 FROM griddb_month_drop`)).rejects.toThrow(/does not exist/);
    await expect(owner.query(`SELECT store FROM telemetry_archive`)).rejects.toThrow(/does not exist/);
    await owner.runMigrations({ transaction: 'all' });
  });
});
