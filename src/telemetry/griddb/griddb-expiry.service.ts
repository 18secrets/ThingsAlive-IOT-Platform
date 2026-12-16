import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ParquetWriter } from '@dsnp/parquetjs';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DataSource, IsNull } from 'typeorm';
import { runTenantSpanning } from '../../scope/tenant-session';
import { ARCHIVE_STORAGE, ArchiveStorage } from '../archive/archive-storage';
import { TelemetryArchive } from '../archive/telemetry-archive.entity';
import {
  ARCHIVE_FIELDS, ARCHIVE_SCHEMA, ArchiveRow, canonicalArchiveRow, checkArchiveObject, hotDays, nextPart,
} from '../archive/telemetry-archive.service';
import { containerName, ExpiryStore, GRIDDB_WRITE_STORE, monthContainers, SeriesKey, utcDay } from './griddb-store';

const DAY = 86_400_000;
const monthKey = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const nextMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
const day = (d: Date) => d.toISOString().slice(0, 10);

interface Series { tenant_id: string; imei: string; signal: string }
interface Binding {
  id: string; imei: string; signal_key: string; valid_from: Date; valid_to: Date | null;
  source_system: string; external_id: string; component_id: string; measurement_role: string;
  canonical_unit: string | null; calibration_version_id: string | null;
}

export interface GriddbTrimResult {
  status: 'not_configured' | 'ran';
  /** The day's start everything before which left GridDB this pass (D66). */
  before: string | null;
  months: { month: string; archived: { tenantId: string; rows: number; part: number }[]; removed: number | null; error?: string }[];
}

export interface GriddbExpiryResult {
  status: 'not_configured' | 'ran';
  months: { month: string; archived: { tenantId: string; rows: number; part: number }[]; expired: number | null; error?: string }[];
}

/**
 * D14's expiry for readings in GridDB (D65): GridDB 5.x has no row expiry, and a clock
 * could not wait for a verified export anyway, so months go the way Postgres partitions
 * go. Per month past the hot window, per account: export its readings to Parquet under its
 * own prefix, read the object back and check count and checksum, record it verified. Then
 * expire the month: take every one of its container locks (the ones each writer takes, so
 * nothing lands meanwhile), count each container, and let `griddb_expire_month` refuse
 * unless every account's count equals its verified archive; only then drop the
 * containers, before that transaction commits. A month that fails anywhere stays, and the
 * next pass tries again.
 *
 * The archive is the same file Postgres's archiver writes (`ARCHIVE_SCHEMA`), so a month
 * reads the same whichever store it left. GridDB rows have no `id`; theirs is the
 * reading's key, `imei|signal|epoch ms`, which is unique and says which reading it was.
 */
@Injectable()
export class GriddbExpiryService {
  private readonly logger = new Logger(GriddbExpiryService.name);

  constructor(
    private readonly ds: DataSource,
    @Inject(ARCHIVE_STORAGE) private readonly storage: ArchiveStorage,
    @Optional() @Inject(GRIDDB_WRITE_STORE) private readonly store?: ExpiryStore | null,
  ) {}

  /** Months GridDB holds whose whole month ended more than the hot window before `now`. */
  async eligibleMonths(now = new Date()): Promise<Date[]> {
    const cutoff = new Date(now.getTime() - hotDays() * DAY);
    const rows: { month: string }[] = await runTenantSpanning(this.ds, 'griddb expiry: months', (m) => m.query(
      `SELECT DISTINCT to_char("month", 'YYYY-MM-DD') AS month FROM "telemetry_series_month"
        WHERE "month" + interval '1 month' <= $1 ORDER BY 1`, [cutoff],
    ));
    return rows.map((r) => new Date(`${r.month}T00:00:00Z`));
  }

  async run(now = new Date()): Promise<GriddbExpiryResult> {
    if (!this.storage.configured || !this.store) {
      this.logger.warn('GridDB expiry needs both ARCHIVE_S3_* and GRIDDB_* configuration; nothing expired.');
      return { status: 'not_configured', months: [] };
    }
    const result: GriddbExpiryResult = { status: 'ran', months: [] };
    for (const month of await this.eligibleMonths(now)) {
      const entry: GriddbExpiryResult['months'][number] = { month: monthKey(month), archived: [], expired: null };
      result.months.push(entry);
      try {
        entry.archived = await this.archiveMonth(month, now);
        entry.expired = await this.expireMonth(month);
        this.logger.log(`GridDB ${monthKey(month)} archived and expired: ${entry.expired} reading(s).`);
      } catch (err) {
        entry.error = (err as Error).message;
        this.logger.error(`GridDB ${monthKey(month)} not expired: ${entry.error}`);
      }
    }
    return result;
  }

  /**
   * Every account with series in the month gets a verified archive of exactly what GridDB
   * holds for it now. One already verified at that count is left alone; a count that has
   * moved since (a late arrival) is exported again as the next part.
   */
  async archiveMonth(month: Date, now = new Date()): Promise<{ tenantId: string; rows: number; part: number }[]> {
    const series = await this.series(month);
    const done: { tenantId: string; rows: number; part: number }[] = [];
    for (const tenantId of [...new Set(series.map((s) => s.tenant_id))]) {
      const own = series.filter((s) => s.tenant_id === tenantId);
      let held = 0;
      for (const s of own) held += await this.store!.count(key(s), month, nextMonth(month));
      // A trim's archive (D66) holds part of the month, so it never stands for the whole.
      const latest = await runTenantSpanning(this.ds, 'griddb expiry: latest', (m) => m.getRepository(TelemetryArchive).findOne({
        where: { tenantId, month: day(month), store: 'griddb', trimmedBefore: IsNull() }, order: { part: 'DESC' },
      }));
      if (latest?.verifiedAt && Number(latest.rowCount) === held) continue;
      const archive = await this.exportTenantMonth(tenantId, own, month, now, null);
      const problem = await checkArchiveObject(this.storage, archive);
      await runTenantSpanning(this.ds, 'griddb expiry: verify', (m) => m.getRepository(TelemetryArchive).update(
        { id: archive.id }, problem ? { verifyError: problem } : { verifiedAt: new Date(), verifyError: null },
      ));
      if (problem) throw new Error(`${archive.objectKey}: ${problem}`);
      done.push({ tenantId, rows: Number(archive.rowCount), part: archive.part });
    }
    return done;
  }

  /**
   * Drops the month's containers once `griddb_expire_month` accepts their counts. All in
   * one transaction holding every container's lock, taken in name order as writers take
   * them; the list is read again once they are held, and a month that changed meanwhile
   * is left for the next pass.
   */
  async expireMonth(month: Date): Promise<number> {
    const store = this.store!;
    return runTenantSpanning(this.ds, 'griddb expiry: drop', async (m) => {
      const listed = await this.series(month, m);
      if (!listed.length) return 0;
      const names = listed.map((s) => containerName({ tenantId: s.tenant_id, imei: s.imei, signal: s.signal, sourceTimestamp: month }));
      for (const name of [...names].sort()) {
        await m.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`griddb-container:${name}`]);
      }
      const again = await this.series(month, m);
      if (JSON.stringify(again) !== JSON.stringify(listed)) {
        throw new Error(`${monthKey(month)} gained or lost a series while it was being expired; the next pass tries again`);
      }
      const totals = new Map<string, number>();
      for (const s of listed) totals.set(s.tenant_id, (totals.get(s.tenant_id) ?? 0) + await store.count(key(s), month, nextMonth(month)));
      const [row] = await m.query(
        `SELECT griddb_expire_month($1::date, $2::jsonb, $3::jsonb) AS expired`,
        [day(month), JSON.stringify([...totals].map(([tenantId, rows]) => ({ tenantId, rows }))),
          JSON.stringify(listed.map((s) => ({ tenantId: s.tenant_id, imei: s.imei, signal: s.signal })))],
      );
      // GridDB has no transaction across containers: a drop that fails part way rolls the
      // catalog back here, and the next pass finds fewer rows than the archive and refuses,
      // naming the month. The readings are in the verified archive either way.
      for (const s of listed) await store.drop(key(s), month);
      return Number(row.expired);
    });
  }

  /**
   * D66's strict hot window: everything GridDB holds from before the start of the day the
   * hot window begins is archived, verified and removed, month by month. Run hourly, so a
   * reading is gone within a day and an hour of turning 90 days old, never a month later.
   * A month that fails anywhere keeps its readings, and the next pass tries again.
   */
  async trim(now = new Date()): Promise<GriddbTrimResult> {
    if (!this.storage.configured || !this.store) {
      this.logger.warn('GridDB trim needs both ARCHIVE_S3_* and GRIDDB_* configuration; nothing trimmed.');
      return { status: 'not_configured', before: null, months: [] };
    }
    if (!this.store.trim) throw new Error('This GridDB store cannot remove readings, so nothing can be trimmed');
    const before = utcDay(new Date(now.getTime() - hotDays() * DAY));
    const result: GriddbTrimResult = { status: 'ran', before: before.toISOString(), months: [] };
    const months: { month: string }[] = await runTenantSpanning(this.ds, 'griddb trim: months', (m) => m.query(
      `SELECT DISTINCT to_char("month", 'YYYY-MM-DD') AS month FROM "telemetry_series_month"
        WHERE "first_at" < $1 ORDER BY 1`, [before],
    ));
    for (const { month: text } of months) {
      const month = new Date(`${text}T00:00:00Z`);
      const entry: GriddbTrimResult['months'][number] = { month: monthKey(month), archived: [], removed: null };
      result.months.push(entry);
      try {
        entry.archived = await this.archiveTrim(month, before, now);
        entry.removed = await this.trimMonth(month, before);
        this.logger.log(`GridDB ${monthKey(month)} before ${day(before)} archived and removed: ${entry.removed} reading(s).`);
      } catch (err) {
        entry.error = (err as Error).message;
        this.logger.error(`GridDB ${monthKey(month)} not trimmed: ${entry.error}`);
      }
    }
    return result;
  }

  /**
   * Every account with readings in the month before `before` gets a verified archive of
   * exactly those. One already verified at that count is left alone; a count that has
   * moved since (a late arrival, or a trim that failed part way) is exported again.
   */
  async archiveTrim(month: Date, before: Date, now = new Date()): Promise<{ tenantId: string; rows: number; part: number }[]> {
    const series = await this.seriesBefore(month, before);
    const done: { tenantId: string; rows: number; part: number }[] = [];
    for (const tenantId of [...new Set(series.map((s) => s.tenant_id))]) {
      const own = series.filter((s) => s.tenant_id === tenantId);
      let held = 0;
      for (const s of own) held += await this.store!.count(key(s), month, before);
      const latest = await runTenantSpanning(this.ds, 'griddb trim: latest', (m) => m.getRepository(TelemetryArchive).findOne({
        where: { tenantId, month: day(month), store: 'griddb', trimmedBefore: before }, order: { part: 'DESC' },
      }));
      if (latest?.verifiedAt && Number(latest.rowCount) === held) continue;
      const archive = await this.exportTenantMonth(tenantId, own, month, now, before);
      const problem = await checkArchiveObject(this.storage, archive);
      await runTenantSpanning(this.ds, 'griddb trim: verify', (m) => m.getRepository(TelemetryArchive).update(
        { id: archive.id }, problem ? { verifyError: problem } : { verifiedAt: new Date(), verifyError: null },
      ));
      if (problem) throw new Error(`${archive.objectKey}: ${problem}`);
      done.push({ tenantId, rows: Number(archive.rowCount), part: archive.part });
    }
    return done;
  }

  /**
   * Removes the month's readings before `before` once `griddb_trim_month` accepts their
   * counts: one transaction holding the lock of every container a removal touches (a
   * per-second series' days included), taken in name order as writers take them, the list
   * read again once they are held.
   */
  async trimMonth(month: Date, before: Date): Promise<number> {
    const store = this.store!;
    return runTenantSpanning(this.ds, 'griddb trim: remove', async (m) => {
      const listed = await this.seriesBefore(month, before, m);
      if (!listed.length) return 0;
      const last = new Date(before.getTime() - 1);
      const names = listed.flatMap((s) => monthContainers(key(s), month, undefined, last).map((c) => c.name)).sort();
      for (const name of names) {
        await m.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`griddb-container:${name}`]);
      }
      const again = await this.seriesBefore(month, before, m);
      if (JSON.stringify(again) !== JSON.stringify(listed)) {
        throw new Error(`${monthKey(month)} gained or lost a series while it was being trimmed; the next pass tries again`);
      }
      const totals = new Map<string, number>();
      for (const s of listed) totals.set(s.tenant_id, (totals.get(s.tenant_id) ?? 0) + await store.count(key(s), month, before));
      const [row] = await m.query(
        `SELECT griddb_trim_month($1::date, $2::timestamptz, $3::jsonb, $4::jsonb) AS removed`,
        [day(month), before, JSON.stringify([...totals].map(([tenantId, rows]) => ({ tenantId, rows }))),
          JSON.stringify(listed.map((s) => ({ tenantId: s.tenant_id, imei: s.imei, signal: s.signal })))],
      );
      // GridDB commits each removal at once. One that fails part way rolls the catalog back
      // here; the next pass counts fewer than the archive and archives what is left again.
      for (const s of listed) await store.trim!(key(s), month, before);
      return Number(row.removed);
    });
  }

  // ------------------------------------------------------------------------- inside

  private async seriesBefore(month: Date, before: Date, m?: { query: DataSource['query'] }): Promise<Series[]> {
    const ask = (q: { query: DataSource['query'] }) => q.query(
      `SELECT "tenant_id", "imei", "signal" FROM "telemetry_series_month"
        WHERE "month" = $1::date AND "first_at" < $2 ORDER BY 1, 2, 3`, [day(month), before],
    ) as Promise<Series[]>;
    return m ? ask(m) : runTenantSpanning(this.ds, 'griddb trim: series', (q) => ask(q));
  }

  private async series(month: Date, m?: { query: DataSource['query'] }): Promise<Series[]> {
    const ask = (q: { query: DataSource['query'] }) => q.query(
      `SELECT "tenant_id", "imei", "signal" FROM "telemetry_series_month" WHERE "month" = $1::date ORDER BY 1, 2, 3`, [day(month)],
    ) as Promise<Series[]>;
    return m ? ask(m) : runTenantSpanning(this.ds, 'griddb expiry: series', (q) => ask(q));
  }

  /**
   * One account's readings of the month as a Parquet object: all of them, or with
   * `before` (a trim, D66) only those before it.
   */
  private async exportTenantMonth(
    tenantId: string, series: Series[], month: Date, now: Date, before: Date | null,
  ): Promise<TelemetryArchive> {
    const part = await nextPart(this.ds, tenantId, month);
    const key_ = before
      ? `tenants/${tenantId}/telemetry/${monthKey(month)}/griddb-trim-${day(before)}-part-${part}.parquet`
      : `tenants/${tenantId}/telemetry/${monthKey(month)}/griddb-part-${part}.parquet`;
    const end = Math.min(nextMonth(month).getTime(), before?.getTime() ?? Infinity);
    // The binding that interpreted each reading when it was taken (D14.1), as the
    // Postgres archiver's LATERAL join finds it: primary, active or superseded, the
    // newest valid_from that covers the reading.
    const bindings: Binding[] = await runTenantSpanning(this.ds, 'griddb expiry: bindings', (m) => m.query(
      `SELECT "id", "imei", "signal_key", "valid_from", "valid_to", "source_system", "external_id", "component_id",
              "measurement_role", "canonical_unit", "calibration_version_id"::text AS calibration_version_id
         FROM "signal_binding_version"
        WHERE "tenant_id" = $1 AND "is_primary" AND "status" IN ('active', 'superseded') AND "imei" IS NOT NULL
        ORDER BY "valid_from" DESC`, [tenantId],
    ));
    const dir = mkdtempSync(join(tmpdir(), 'ta-griddb-archive-'));
    const file = join(dir, 'part.parquet');
    try {
      const writer = await ParquetWriter.openFile(ARCHIVE_SCHEMA, file);
      const hash = createHash('sha256');
      let rows = 0;
      for (const s of series) {
        const own = bindings.filter((b) => b.imei === s.imei && b.signal_key === s.signal);
        // A day at a time: a month of a per-second series is 2.6M readings, past what
        // GridDB will return to one query (CM_MEMORY_LIMIT_EXCEEDED in the D66 load test).
        for (let t = month.getTime(); t < end; t += DAY) {
          for (const r of await this.store!.window(key(s), month, new Date(t), new Date(Math.min(t + DAY, end) - 1))) {
            const b = own.find((x) => new Date(x.valid_from) <= r.at && (!x.valid_to || new Date(x.valid_to) > r.at));
            const clean: ArchiveRow = {
              id: `${s.imei}|${s.signal}|${r.at.getTime()}`, tenant_id: tenantId, imei: s.imei, signal: s.signal,
              value: r.value, unit: r.unit, source_timestamp: r.at, received_at: r.receivedAt, source: r.source,
              binding_version_id: b?.id ?? null, equipment_source_system: b?.source_system ?? null,
              equipment_external_id: b?.external_id ?? null, component_id: b?.component_id ?? null,
              signal_key: b?.signal_key ?? null, measurement_role: b?.measurement_role ?? null,
              canonical_unit: b?.canonical_unit ?? null, calibration_version_id: b?.calibration_version_id ?? null,
            };
            for (const f of ARCHIVE_FIELDS) clean[f] = clean[f] ?? null;
            await writer.appendRow(Object.fromEntries(Object.entries(clean).filter(([, v]) => v !== null)));
            hash.update(canonicalArchiveRow(clean));
            rows += 1;
          }
        }
      }
      await writer.close();
      const byteSize = statSync(file).size;
      await this.storage.put(key_, file);
      // Awaited here, inside the try: the `finally` below removes the file.
      return await runTenantSpanning(this.ds, 'griddb expiry: record', (m) => m.getRepository(TelemetryArchive).save({
        tenantId, month: day(month), part, objectKey: key_, store: 'griddb' as const,
        rowCount: String(rows), checksum: hash.digest('hex'), byteSize: String(byteSize),
        exportedAt: now, verifiedAt: null, verifyError: null, trimmedBefore: before,
      }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

const key = (s: Series): SeriesKey => ({ tenantId: s.tenant_id, imei: s.imei, signal: s.signal });
