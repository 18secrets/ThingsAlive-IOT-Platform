import { ForbiddenException, Injectable } from '@nestjs/common';
import { ParquetReader, ParquetSchema } from '@dsnp/parquetjs';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DataSource } from 'typeorm';
import { RequestScope } from '../../auth/types/request-scope';
import { runTenantSpanning } from '../../scope/tenant-session';
import { ArchiveStorage } from './archive-storage';
import { TelemetryArchive } from './telemetry-archive.entity';

/** D14: raw readings stay hot this long; a month is archived once all of it is older. */
export const HOT_DAYS = 90;
/**
 * The shortest window TELEMETRY_HOT_DAYS may ask for (D64). Under it the setting is
 * refused, not clamped: "6" typed for "60" would otherwise archive two months early,
 * and a refused pass archives nothing, which is the side to fail on.
 */
export const MIN_HOT_DAYS = 31;

/**
 * What one archived reading carries (D14.1): the raw row, and the binding that
 * interpreted it when it was taken — so the file still means something after that
 * binding is superseded and its calibration replaced. A reading no binding covered is
 * archived with those fields empty rather than left out: it was in the month, and the
 * month is about to be dropped.
 */
export const ARCHIVE_SCHEMA = new ParquetSchema({
  id: { type: 'UTF8' },
  tenant_id: { type: 'UTF8' },
  imei: { type: 'UTF8' },
  signal: { type: 'UTF8' },
  value: { type: 'DOUBLE' },
  unit: { type: 'UTF8', optional: true },
  source_timestamp: { type: 'TIMESTAMP_MILLIS' },
  received_at: { type: 'TIMESTAMP_MILLIS' },
  /** `live` or `replayed`: the reading's own quality flag. */
  source: { type: 'UTF8' },
  binding_version_id: { type: 'UTF8', optional: true },
  equipment_source_system: { type: 'UTF8', optional: true },
  equipment_external_id: { type: 'UTF8', optional: true },
  component_id: { type: 'UTF8', optional: true },
  signal_key: { type: 'UTF8', optional: true },
  measurement_role: { type: 'UTF8', optional: true },
  canonical_unit: { type: 'UTF8', optional: true },
  calibration_version_id: { type: 'UTF8', optional: true },
});

const FIELDS = Object.keys(ARCHIVE_SCHEMA.fields);
type ArchiveRow = Record<string, string | number | Date | null>;

/** One line per row, in file order — the same function over what was read from the
 * database and over what was read back from the object. */
function canonical(row: ArchiveRow): string {
  return JSON.stringify(FIELDS.map((f) => {
    const v = row[f] ?? null;
    return v instanceof Date ? v.getTime() : v;
  })) + '\n';
}

/**
 * How long raw readings stay hot here (D64): D14's 90 days unless TELEMETRY_HOT_DAYS says
 * otherwise. Read per pass, so a changed setting needs no new code path to take effect.
 */
export function hotDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TELEMETRY_HOT_DAYS?.trim();
  if (!raw) return HOT_DAYS;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < MIN_HOT_DAYS) {
    throw new Error(`TELEMETRY_HOT_DAYS="${raw}" is not a whole number of days of at least ${MIN_HOT_DAYS}; nothing archived.`);
  }
  return days;
}

/**
 * The archive log (task QARCH1, D14, D64). GridDB's expiry writes it (`GriddbExpiryService`);
 * the archives Postgres's own pass wrote before D65 are in it too, under store 'postgres',
 * and stay listed: they are where those months now live.
 */
@Injectable()
export class TelemetryArchiveService {
  constructor(private readonly ds: DataSource) {}

  /** The platform's view: every archive written and every partition or month dropped. */
  async list(scope: RequestScope) {
    if (!scope.isPlatformRole) throw new ForbiddenException('Only Things Alive can read the telemetry archive log.');
    return runTenantSpanning(this.ds, `telemetry archive read by ${scope.userId}`, async (m) => ({
      archives: await m.getRepository(TelemetryArchive).find({ order: { month: 'DESC', tenantId: 'ASC', part: 'DESC' } }),
      drops: await m.query(`SELECT * FROM "telemetry_partition_drop" ORDER BY "month" DESC`),
    }));
  }
}

/**
 * Reads an archive's object back — not the local file, which proves only that the write
 * began — and recomputes count and checksum. Null when both match what was recorded;
 * otherwise what is wrong. Shared by both stores' archivers (D14, D65).
 */
export async function checkArchiveObject(storage: ArchiveStorage, archive: TelemetryArchive): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), 'ta-verify-'));
  const file = join(dir, 'part.parquet');
  let problem: string | null = null;
  try {
    await storage.get(archive.objectKey, file);
    const reader = await ParquetReader.openFile(file);
    const cursor = reader.getCursor();
    const hash = createHash('sha256');
    let rows = 0;
    for (let row = await cursor.next(); row; row = await cursor.next()) {
      const r = row as ArchiveRow;
      const clean: ArchiveRow = {};
      for (const f of FIELDS) {
        const v = r[f] ?? null;
        clean[f] = (f === 'source_timestamp' || f === 'received_at') && v !== null ? new Date(v as Date) : v;
      }
      hash.update(canonical(clean));
      rows += 1;
    }
    await reader.close();
    if (rows !== Number(archive.rowCount)) problem = `object holds ${rows} row(s), ${archive.rowCount} were written`;
    else if (hash.digest('hex') !== archive.checksum) problem = 'checksum of the object differs from what was written';
  } catch (err) {
    problem = `object could not be read back: ${(err as Error).message}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return problem;
}

/** The next part number for an account's month, across both stores: parts are unique per account and month. */
export async function nextPart(ds: DataSource, tenantId: string, month: Date): Promise<number> {
  const [row] = await runTenantSpanning(ds, 'telemetry archive: next part', (m) => m.query(
    `SELECT coalesce(max("part"), 0) + 1 AS part FROM "telemetry_archive" WHERE "tenant_id" = $1 AND "month" = $2::date`,
    [tenantId, month.toISOString().slice(0, 10)],
  ));
  return Number(row.part);
}

export { canonical as canonicalArchiveRow, FIELDS as ARCHIVE_FIELDS };
export type { ArchiveRow };
