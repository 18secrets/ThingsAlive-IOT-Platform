import { ForbiddenException } from '@nestjs/common';
import { ParquetReader } from '@dsnp/parquetjs';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { DataSource } from 'typeorm';
import { RequestScope } from '../src/auth/types/request-scope';
import { runTenantSpanning, withTenantId } from '../src/scope/tenant-session';
import { ArchiveStorage } from '../src/telemetry/archive/archive-storage';
import { TelemetryArchive } from '../src/telemetry/archive/telemetry-archive.entity';
import { TelemetryArchiveController } from '../src/telemetry/archive/telemetry-archive.controller';
import { checkArchiveObject, TelemetryArchiveService } from '../src/telemetry/archive/telemetry-archive.service';
import { GriddbExpiryService } from '../src/telemetry/griddb/griddb-expiry.service';
import { containerName, ExpiryStore } from '../src/telemetry/griddb/griddb-store';
import { clearReadings, MemoryGridDb, memoryGridDb, seedReadings } from './support/memory-griddb';
import { createAppDataSource, createTestDataSource, describeDb, undoMigrationNamed } from './db';

const MIGRATION = 'TelemetryArchive1760300000000';
const NOW = new Date('2026-10-14T00:00:00.000Z');
const JUNE = new Date('2026-06-01T00:00:00.000Z');

/** A bucket on local disk — and one that can be told to lose the end of what it is given. */
class DiskStorage implements ArchiveStorage {
  readonly configured = true;
  readonly root = mkdtempSync(join(tmpdir(), 'ta-bucket-'));
  truncate = false;
  async put(key: string, local: string) {
    const target = join(this.root, key);
    mkdirSync(dirname(target), { recursive: true });
    if (this.truncate) writeFileSync(target, readFileSync(local).subarray(0, 200));
    else copyFileSync(local, target);
  }
  async get(key: string, local: string) { copyFileSync(join(this.root, key), local); }
  has(key: string) { return existsSync(join(this.root, key)); }
}

/** The shared in-memory GridDB, with the count and drop the expiry asks of GridDB. */
const expiryStore = (gd: MemoryGridDb): ExpiryStore => ({
  ping: () => gd.ping(),
  write: (readings) => gd.write(readings),
  window: (key, month, from, to) => gd.window(key, month, from, to),
  newest: (key, month, a, b) => gd.newest(key, month, a, b),
  count: async (key, month, before) => (await gd.window(key, month, new Date(0), new Date(before.getTime() - 1))).length,
  drop: async (key, month) => { gd.containers.delete(containerName({ ...key, sourceTimestamp: month })); },
});

/**
 * The telemetry archive: what an archived month looks like, how an archive is proved,
 * and who may read the log of them (task QARCH1, D14).
 *
 * Postgres's own archive pass went with `telemetry_reading` (D65); GridDB's expiry writes
 * the same file now, and `griddb-expiry.spec.ts` proves its order of export, verify and
 * drop. What stays here is what both stores share: the file's contents, the read-back
 * check, the archive log's own rules, and the hot window's arithmetic. Every refusal is
 * attempted, not asserted to exist.
 */
describeDb('telemetry archive: the file, its proof, and its log', () => {
  let owner: DataSource;
  let ds: DataSource;
  let bucket: DiskStorage;
  let expiry: GriddbExpiryService;

  const master: RequestScope = { tenantId: 'things-alive', userId: 'u-master', roles: ['master-admin'], isPlatformRole: true };
  const client: RequestScope = { tenantId: 'acme', userId: 'u-acme', roles: ['admin'], isPlatformRole: false };
  const archives = () => runTenantSpanning(ds, 'test read archives', (m) =>
    m.getRepository(TelemetryArchive).find({ order: { tenantId: 'ASC', part: 'ASC' } }));

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ('acme', 'acme'), ('globex', 'globex') ON CONFLICT DO NOTHING`);
    ds = await createAppDataSource();
  }, 60_000);

  afterAll(async () => { await ds?.destroy(); await owner?.destroy(); });

  beforeEach(async () => {
    await owner.query(`TRUNCATE TABLE "telemetry_archive", "telemetry_partition_drop", "signal_binding_version", "equipment_profile" CASCADE`);
    await clearReadings(owner);
    await owner.query(
      `INSERT INTO equipment_profile (tenant_id, source_system, external_id, tier, readiness, updated_by)
         VALUES ('acme', 'src', 'DG-1', 'standard', '{}'::jsonb, 'u')`,
    );
    // Bound from 10 June: readings before it have nothing to interpret them, and are still archived.
    await owner.query(
      `INSERT INTO signal_binding_version (tenant_id, source_system, external_id, signal_key, measurement_role, component_id,
         origin, imei, channel, canonical_unit, valid_from, is_primary, status, discovered_by, approved_by, approved_at)
       VALUES ('acme', 'src', 'DG-1', 'coolant', 'coolant_temp', '', 'physical', 'imei-a', 'ch1', 'degC', '2026-06-10', true, 'active', 'manual', 'u', '2026-06-10')`,
    );
    await seedReadings(owner, [
      { tenantId: 'acme', imei: 'imei-a', signal: 'coolant', value: 70, unit: 'degC', at: new Date('2026-06-05T10:00:00Z') },
      { tenantId: 'acme', imei: 'imei-a', signal: 'coolant', value: 80.25, unit: 'degC', at: new Date('2026-06-20T10:00:00Z') },
      { tenantId: 'acme', imei: 'imei-a', signal: 'coolant', value: 81, unit: 'degC', at: new Date('2026-06-21T10:00:00Z') },
      { tenantId: 'globex', imei: 'imei-g', signal: 'flow', value: 12, unit: 'degC', at: new Date('2026-06-15T10:00:00Z') },
      { tenantId: 'acme', imei: 'imei-a', signal: 'coolant', value: 90, unit: 'degC', at: new Date('2026-07-20T10:00:00Z') },
    ]);
    bucket = new DiskStorage();
    expiry = new GriddbExpiryService(ds, bucket, expiryStore(memoryGridDb()));
  });

  it('only months that ended more than 90 days ago are eligible (D14.4)', async () => {
    const months = (await expiry.eligibleMonths(NOW)).map((d) => d.toISOString().slice(0, 7));
    expect(months).toContain('2026-06');
    expect(months).not.toContain('2026-07');
  });

  it('each account gets its own object under its own prefix', async () => {
    await expiry.archiveMonth(JUNE, NOW);
    const a = await archives();
    expect(a.map((r) => [r.tenantId, Number(r.rowCount), r.part])).toEqual([['acme', 3, 1], ['globex', 1, 1]]);
    for (const r of a) {
      expect(r.objectKey).toMatch(new RegExp(`^tenants/${r.tenantId}/telemetry/2026-06/`));
      expect(bucket.has(r.objectKey)).toBe(true);
    }
  });

  it('archived rows are self-describing: the binding that interpreted each, or nothing where none did (D14.1)', async () => {
    await expiry.archiveMonth(JUNE, NOW);
    const acme = (await archives()).find((r) => r.tenantId === 'acme')!;
    const reader = await ParquetReader.openFile(join(bucket.root, acme.objectKey));
    const cursor = reader.getCursor();
    const rows: Record<string, unknown>[] = [];
    for (let r = await cursor.next(); r; r = await cursor.next()) rows.push(r as Record<string, unknown>);
    await reader.close();
    expect(rows.map((r) => [r.value, r.measurement_role ?? null, r.equipment_external_id ?? null, r.canonical_unit ?? null]))
      .toEqual([[70, null, null, null], [80.25, 'coolant_temp', 'DG-1', 'degC'], [81, 'coolant_temp', 'DG-1', 'degC']]);
    expect(rows.every((r) => r.tenant_id === 'acme')).toBe(true);
  });

  describe('checkArchiveObject: an archive is proved by reading the object back', () => {
    it('passes an object that holds what was recorded', async () => {
      await expiry.archiveMonth(JUNE, NOW);
      for (const a of await archives()) expect(await checkArchiveObject(bucket, a)).toBeNull();
    });

    it('fails a truncated object, and the archive is left unverified with the reason', async () => {
      bucket.truncate = true;
      await expect(expiry.archiveMonth(JUNE, NOW)).rejects.toThrow(/could not be read back|row\(s\)|checksum/);
      const [first] = await archives();
      expect(first.verifiedAt).toBeNull();
      expect(first.verifyError).toMatch(/could not be read back|row\(s\)|checksum/);
      expect(await checkArchiveObject(bucket, first)).toMatch(/could not be read back|row\(s\)|checksum/);
    });

    it('fails an object whose count or checksum differs from what was recorded', async () => {
      await expiry.archiveMonth(JUNE, NOW);
      const acme = (await archives()).find((r) => r.tenantId === 'acme')!;
      expect(await checkArchiveObject(bucket, { ...acme, rowCount: '4' })).toMatch(/object holds 3 row\(s\), 4 were written/);
      expect(await checkArchiveObject(bucket, { ...acme, checksum: 'f'.repeat(64) })).toMatch(/checksum/);
    });
  });

  describe('the archive log', () => {
    it("an archive record can only point under its own account's prefix, and each account sees only its own", async () => {
      await expiry.archiveMonth(JUNE, NOW);
      await expect(owner.query(
        `INSERT INTO telemetry_archive (tenant_id, month, part, object_key, row_count, checksum, byte_size, exported_at)
           VALUES ('acme', '2026-05-01', 1, 'tenants/globex/telemetry/2026-05/part-1.parquet', 1, 'x', 1, now())`,
      )).rejects.toThrow(/ck_telemetry_archive_prefix/);
      const seen = await withTenantId(ds, 'globex', (m) => m.query(`SELECT tenant_id FROM telemetry_archive`));
      expect(seen).toEqual([{ tenant_id: 'globex' }]);
    });

    it('list() gives Things Alive every account\'s archives and drops, and refuses anyone else', async () => {
      await expiry.archiveMonth(JUNE, NOW);
      const service = new TelemetryArchiveService(ds);
      const log = await service.list(master);
      expect(log.archives.map((a) => a.tenantId).sort()).toEqual(['acme', 'globex']);
      expect(log.drops).toEqual([]);
      await expect(service.list(client)).rejects.toThrow(ForbiddenException);
    });

    it('the controller lists for Things Alive, and will not run the pass for a customer', async () => {
      const controller = new TelemetryArchiveController(new TelemetryArchiveService(ds), expiry);
      expect((await controller.list(master)).archives).toEqual([]);
      expect(() => controller.run(client)).toThrow(ForbiddenException);
      // Refused before anything ran: nothing archived, nothing expired.
      expect(await archives()).toEqual([]);
      expect(memoryGridDb().count()).toBe(5);
    });
  });

  it(`down path (${MIGRATION}): the tables and the drop function are gone`, async () => {
    await undoMigrationNamed(owner, MIGRATION);
    try {
      expect(await owner.query(`SELECT to_regclass('telemetry_archive') AS a, to_regclass('telemetry_partition_drop') AS d`))
        .toEqual([{ a: null, d: null }]);
      expect(await owner.query(`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'drop_archived_telemetry_partition'`))
        .toEqual([{ n: 0 }]);
    } finally {
      await owner.runMigrations({ transaction: 'all' });
    }
  }, 60_000);
});
