import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { runTenantSpanning } from '../../scope/tenant-session';
import { BackfillStore } from './griddb-store';
import { GRIDDB_WRITE_STORE, ReadingKey, writeCurrent } from './griddb-mirror.service';

/** Readings copied per step: one Postgres transaction, kept to a few seconds. */
export const BACKFILL_CHUNK = 20_000;
/** Series counted in both stores per verifying step. */
export const VERIFY_SERIES_PER_STEP = 200;
/** A verified window ends this far before the moment verifying began: the mirror's lag. */
const SETTLE_MS = 2 * 60_000;
/** The longest `mismatched` note kept; the first series are enough to know where to look. */
const NOTE_MAX = 2_000;

interface BackfillRow {
  month: Date | string;
  status: 'pending' | 'copying' | 'verifying' | 'done' | 'mismatch';
  cursor_imei: string | null;
  cursor_signal: string | null;
  cursor_at: Date | null;
  copied: string;
  postgres_rows: string | null;
  griddb_rows: string | null;
  mismatched: string | null;
}

export interface BackfillStepResult {
  month: string;
  status: BackfillRow['status'];
  copied: number;
}

/**
 * Copies Postgres's history into GridDB a month at a time, and proves each month by
 * counting it in both stores (see migration 1767100000000 for why it is not the queue).
 *
 * A step takes the oldest unfinished month with SKIP LOCKED, so two schedulers never
 * work one month together. Copying reads the next chunk of keys in the dedupe index's
 * order, `(imei, signal, source_timestamp)`, and hands them to `writeCurrent`: the
 * mirror's own write, which locks the containers and only then reads each reading's
 * value. The cursor moves in the same transaction, so a crash re-copies nothing and
 * skips nothing.
 *
 * Verifying counts every series the month holds, in both stores, up to a horizon two
 * minutes before verifying began. Readings still arriving for the current month are the
 * mirror's, and it has not necessarily delivered the last few yet. The month's total in
 * Postgres must then equal the sum of its series' counts, or a series the copy never
 * reached would pass unnoticed.
 */
@Injectable()
export class GriddbBackfillService {
  private readonly logger = new Logger(GriddbBackfillService.name);

  constructor(
    private readonly ds: DataSource,
    @Optional() @Inject(GRIDDB_WRITE_STORE) private readonly store?: BackfillStore | null,
  ) {}

  async step(now = new Date(), chunk = BACKFILL_CHUNK, verifyPer = VERIFY_SERIES_PER_STEP): Promise<BackfillStepResult | null> {
    const store = this.store;
    if (!store) return null;
    return runTenantSpanning(this.ds, 'griddb history back-fill', async (m) => {
      const [job]: BackfillRow[] = await m.query(
        `SELECT * FROM griddb_backfill WHERE status IN ('pending', 'copying', 'verifying')
          ORDER BY month LIMIT 1 FOR UPDATE SKIP LOCKED`,
      );
      if (!job) return null;
      const month = utcMonth(job.month);
      const next = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
      const label = month.toISOString().slice(0, 7);
      if (job.status === 'verifying') return { month: label, ...(await this.verify(m, store, job, month, next, now, verifyPer)) };

      const keys: ReadingKey[] = await m.query(
        `SELECT tenant_id, imei, signal, source_timestamp FROM telemetry_reading
          WHERE source_timestamp >= $1 AND source_timestamp < $2
            AND ($3::text IS NULL OR (imei, signal, source_timestamp) > ($3, $4, $5::timestamptz))
          ORDER BY imei, signal, source_timestamp
          LIMIT $6`,
        [month, next, job.cursor_imei, job.cursor_signal, job.cursor_at, chunk],
      );
      await writeCurrent(m, store, keys);
      const copied = Number(job.copied) + keys.length;
      if (keys.length < chunk) {
        // Copied. The verifying cursor starts before every series; its horizon is fixed now.
        const horizon = new Date(Math.min(next.getTime(), now.getTime() - SETTLE_MS));
        await m.query(
          `UPDATE griddb_backfill SET status = 'verifying', copied = $2, cursor_imei = '', cursor_signal = '', cursor_at = $3,
                  postgres_rows = 0, griddb_rows = 0, mismatched = NULL WHERE month = $1`,
          [month, copied, horizon],
        );
        return { month: label, status: 'verifying', copied };
      }
      const last = keys[keys.length - 1];
      await m.query(
        `UPDATE griddb_backfill SET status = 'copying', copied = $2, cursor_imei = $3, cursor_signal = $4, cursor_at = $5
          WHERE month = $1`,
        [month, copied, last.imei, last.signal, last.source_timestamp],
      );
      return { month: label, status: 'copying', copied };
    });
  }

  private async verify(
    m: EntityManager, store: BackfillStore, job: BackfillRow, month: Date, next: Date, now: Date, per: number,
  ): Promise<{ status: BackfillRow['status']; copied: number }> {
    const horizon = new Date(job.cursor_at!);
    // The catalog lists what the copy wrote; the total check below catches what it did not.
    const pairs: { imei: string; signal: string }[] = await m.query(
      `SELECT DISTINCT imei, signal FROM telemetry_series_month
        WHERE month = $1 AND (imei, signal) > ($2, $3) ORDER BY imei, signal LIMIT $4`,
      [month, job.cursor_imei, job.cursor_signal, per],
    );
    let pgRows = Number(job.postgres_rows ?? 0);
    let gdRows = Number(job.griddb_rows ?? 0);
    let note = job.mismatched ?? '';
    for (const p of pairs) {
      const series: { tenant_id: string; n: string }[] = await m.query(
        `SELECT tenant_id, count(*) AS n FROM telemetry_reading
          WHERE imei = $1 AND signal = $2 AND source_timestamp >= $3 AND source_timestamp < $4
          GROUP BY tenant_id ORDER BY tenant_id`,
        [p.imei, p.signal, month, horizon],
      );
      const tenants: { tenant_id: string }[] = await m.query(
        `SELECT tenant_id FROM telemetry_series_month WHERE month = $1 AND imei = $2 AND signal = $3 ORDER BY tenant_id`,
        [month, p.imei, p.signal],
      );
      for (const t of new Set([...series.map((s) => s.tenant_id), ...tenants.map((s) => s.tenant_id)])) {
        const pg = Number(series.find((s) => s.tenant_id === t)?.n ?? 0);
        const gd = await store.count({ tenantId: t, imei: p.imei, signal: p.signal }, month, horizon);
        pgRows += pg;
        gdRows += gd;
        if (pg !== gd && note.length < NOTE_MAX) note += `${t}/${p.imei}/${p.signal}: Postgres ${pg}, GridDB ${gd}; `;
      }
    }
    if (pairs.length === per) {
      const last = pairs[pairs.length - 1];
      await m.query(
        `UPDATE griddb_backfill SET cursor_imei = $2, cursor_signal = $3, postgres_rows = $4, griddb_rows = $5, mismatched = $6
          WHERE month = $1`,
        [month, last.imei, last.signal, pgRows, gdRows, note || null],
      );
      return { status: 'verifying', copied: Number(job.copied) };
    }
    const [{ total }] = await m.query(
      `SELECT count(*) AS total FROM telemetry_reading WHERE source_timestamp >= $1 AND source_timestamp < $2`,
      [month, horizon],
    );
    if (Number(total) !== pgRows && note.length < NOTE_MAX) {
      note += `Postgres holds ${total} readings in the month but its series account for ${pgRows}: a series was never copied; `;
    }
    const status = note ? 'mismatch' : 'done';
    await m.query(
      `UPDATE griddb_backfill SET status = $2, cursor_imei = NULL, cursor_signal = NULL, cursor_at = NULL,
              postgres_rows = $3, griddb_rows = $4, mismatched = $5, finished_at = $6 WHERE month = $1`,
      [month, status, Number(total), gdRows, note || null, now],
    );
    if (status === 'done') this.logger.log(`GridDB back-fill: ${month.toISOString().slice(0, 7)} verified, ${total} readings in both stores.`);
    else this.logger.warn(`GridDB back-fill: ${month.toISOString().slice(0, 7)} does not match: ${note}`);
    return { status, copied: Number(job.copied) };
  }
}

function utcMonth(d: Date | string): Date {
  if (typeof d === 'string') return new Date(`${d.slice(0, 10)}T00:00:00Z`);
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), 1));
}
