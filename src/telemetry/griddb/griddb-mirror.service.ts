import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { MailService } from '../../mail/mail.service';
import { runTenantSpanning } from '../../scope/tenant-session';
import { telemetryWriteMode } from '../store/telemetry-store.factory';
import { containerName, MirrorReading, TelemetryWriteStore } from './griddb-store';

export const GRIDDB_WRITE_STORE = Symbol('GRIDDB_WRITE_STORE');

/** Rows moved per pass. A pass is one Postgres transaction; it should stay short. */
export const MIRROR_BATCH = 5_000;
/** Failing this long, without one good pass, is "GridDB has stopped taking data". */
export const DOWN_AFTER_MS = 5 * 60_000;
/** Oldest queued reading older than this is "GridDB is falling behind", which is the same email. */
export const BEHIND_AFTER_MS = 10 * 60_000;

export interface MirrorPassResult {
  moved: number;
  written: number;
  ok: boolean;
  error?: string;
  alert?: 'down' | 'recovered';
}

interface QueueRow {
  id: string;
  tenant_id: string;
  imei: string;
  signal: string;
  value: number;
  unit: string | null;
  source_timestamp: Date;
  received_at: Date;
  source: string;
}

/**
 * Moves queued readings into GridDB (D65's overlap) and says so by email when it cannot.
 *
 * Order inside a pass: rows are claimed with `FOR UPDATE SKIP LOCKED`, written to GridDB
 * and committed there, and only then deleted from the queue and committed here. A crash
 * between the two commits leaves rows that GridDB already holds; the next pass writes
 * them again, with the same value. The reverse order could delete a reading GridDB never
 * got, so it is not used.
 *
 * A queue row says which reading changed, not what it now is: the value written is the
 * one Postgres holds when the container's lock has been taken. Two passes that each hold
 * a version of one reading (its insert, then its revision) therefore cannot leave the
 * older one in GridDB, whichever order they reach it in.
 *
 * The heartbeat the trigger reads moves only after GridDB answered. A mirror that is
 * running but cannot reach GridDB therefore stops the queue growing within ten minutes,
 * the same as a mirror that is not running at all (see the migration).
 */
@Injectable()
export class GriddbMirrorService {
  private readonly logger = new Logger(GriddbMirrorService.name);

  constructor(
    private readonly ds: DataSource,
    private readonly mail: MailService,
    @Optional() @Inject(GRIDDB_WRITE_STORE) private readonly store?: TelemetryWriteStore | null,
  ) {}

  get configured(): boolean {
    return !!this.store;
  }

  async pass(now = new Date(), batch = MIRROR_BATCH): Promise<MirrorPassResult> {
    if (!this.store) return { moved: 0, written: 0, ok: false, error: 'GridDB is not configured' };
    const store = this.store;
    let result: MirrorPassResult;
    try {
      await store.ping();
      result = await runTenantSpanning(this.ds, 'griddb mirror pass', async (m) => {
        const rows: QueueRow[] = await m.query(
          `SELECT id, tenant_id, imei, signal, value, unit, source_timestamp, received_at, source
             FROM griddb_mirror_queue ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`,
          [batch],
        );
        let written = 0;
        if (rows.length) {
          written = await writeCurrent(m, store, rows);
          await m.query(`DELETE FROM griddb_mirror_queue WHERE id = ANY($1::bigint[])`, [rows.map((r) => r.id)]);
        }
        // After the flip the writers say whether GridDB takes data; a ping that gets an
        // answer must not clear a failure they recorded (GridDB can answer and still
        // refuse writes, a full disk for one). Before it, a good pass is the proof.
        await m.query(
          telemetryWriteMode() === 'griddb'
            ? `UPDATE griddb_mirror_state SET heartbeat_at = $1, last_ok_at = $1 WHERE id = 1`
            : `UPDATE griddb_mirror_state SET heartbeat_at = $1, last_ok_at = $1, failing_since = NULL, last_error = NULL WHERE id = 1`,
          [now],
        );
        return { moved: rows.length, written, ok: true };
      });
    } catch (err) {
      (store as { reset?: () => void }).reset?.();
      const error = (err as Error).message ?? String(err);
      await this.ds.query(
        `UPDATE griddb_mirror_state SET failing_since = COALESCE(failing_since, $1), last_error = $2 WHERE id = 1`,
        [now, error.slice(0, 1000)],
      );
      result = { moved: 0, written: 0, ok: false, error };
    }
    const alert = await this.alertIfChanged(now);
    if (alert) result.alert = alert;
    return result;
  }

  /**
   * At most one email each way. "Down" when failing for five minutes or ten minutes
   * behind; "recovered" when neither is true any more. `alerted_down_at` is the latch,
   * claimed with a conditional UPDATE so two schedulers cannot both send it.
   */
  private async alertIfChanged(now: Date): Promise<'down' | 'recovered' | undefined> {
    const [s] = await this.ds.query(
      `SELECT failing_since, last_error, alerted_down_at FROM griddb_mirror_state WHERE id = 1`,
    );
    // The queue's policy hides every row outside a tenant session, so its age is read
    // inside the spanning one; read here it would always look empty and never "behind".
    const oldest: Date | null = await runTenantSpanning(this.ds, 'griddb mirror lag', async (m) =>
      (await m.query(`SELECT min(enqueued_at) AS oldest FROM griddb_mirror_queue`))[0]?.oldest ?? null);
    const failingFor = s?.failing_since ? now.getTime() - new Date(s.failing_since).getTime() : 0;
    const behindBy = oldest ? now.getTime() - new Date(oldest).getTime() : 0;
    const down = failingFor >= DOWN_AFTER_MS || behindBy >= BEHIND_AFTER_MS;

    if (down && !s?.alerted_down_at) {
      const claimed = await this.ds.query(
        `UPDATE griddb_mirror_state SET alerted_down_at = $1 WHERE id = 1 AND alerted_down_at IS NULL RETURNING id`,
        [now],
      );
      if (!claimedOne(claimed)) return undefined;
      const why = failingFor >= DOWN_AFTER_MS
        ? `GridDB has refused every write for ${Math.round(failingFor / 60_000)} minutes. Last error: ${s?.last_error ?? 'unknown'}.`
        : `The oldest reading waiting for GridDB is ${Math.round(behindBy / 60_000)} minutes old.`;
      await this.notify(
        'GridDB has stopped taking telemetry',
        telemetryWriteMode() === 'griddb'
          ? `${why}\n\nPostgres no longer holds readings, so every write of a reading fails and its transaction `
            + 'rolls back: work that retries (the motor ingest pass, the legacy pull) tries again on its next run, and '
            + 'a readings import is refused. No new reading is stored anywhere until GridDB takes writes again.'
          : `${why}\n\nReadings are still stored in Postgres while D65's overlap lasts, so nothing is lost yet. `
            + 'If this lasts ten minutes the queue stops filling, and GridDB will have a gap to back-fill.',
      );
      this.logger.error(`GridDB down: ${why}`);
      return 'down';
    }
    if (!down && s?.alerted_down_at) {
      const claimed = await this.ds.query(
        `UPDATE griddb_mirror_state SET alerted_down_at = NULL WHERE id = 1 AND alerted_down_at IS NOT NULL RETURNING id`,
      );
      if (!claimedOne(claimed)) return undefined;
      const since = new Date(s.alerted_down_at).toISOString();
      await this.notify(
        'GridDB is taking telemetry again',
        `GridDB accepted writes again at ${now.toISOString()}, after the alert sent at ${since}. `
        + 'Readings that arrived while the queue was not filling are not in GridDB yet; they are still in Postgres.',
      );
      this.logger.log('GridDB recovered.');
      return 'recovered';
    }
    return undefined;
  }

  /** Every active platform staff member: this is the platform's own plumbing, not an account's. */
  private async notify(subject: string, text: string): Promise<void> {
    const people: { email: string; full_name: string | null }[] = await this.ds.query(
      `SELECT email, full_name FROM platform_user WHERE status = 'active' AND email IS NOT NULL`,
    );
    for (const p of people) {
      await this.mail.send({ to: p.email, subject, text: `Hello ${p.full_name ?? ''},\n\n${text}\n` });
    }
  }
}

/** Which reading: what the mirror's queue and the history back-fill both hand over. */
export interface ReadingKey {
  tenant_id: string;
  imei: string;
  signal: string;
  source_timestamp: Date;
}

/**
 * The one way a reading reaches GridDB while Postgres holds readings: the mirror and the
 * history back-fill both call it, so they cannot disagree about one.
 *
 * One writer per GridDB container at a time. The lock is Postgres's, held to the end of
 * the caller's transaction: the GridDB Node binding offers no row lock that holds (QGDB3
 * found `fetch(true)` let a second writer straight through), and every GridDB write
 * happens inside one of these transactions. Taken in sorted order, so two writers needing
 * the same containers cannot deadlock. The value written is read after the locks, so a
 * revision committed meanwhile is the one written, whichever writer gets there first.
 */
export async function writeCurrent(m: EntityManager, store: TelemetryWriteStore, keys: ReadingKey[]): Promise<number> {
  if (!keys.length) return 0;
  for (const c of [...new Set(keys.map((r) => containerName(toReading(r as QueueRow))))].sort()) {
    await m.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`griddb-container:${c}`]);
  }
  const current = await currentValues(m, keys);
  const written = await store.write(current.map(toReading));
  await noteSeries(m, current);
  return written;
}

/**
 * What Postgres holds now for each queued reading. A reading gone since it was queued
 * (its partition dropped under retention) has nothing to write. The outer bounds let the
 * planner prune partitions; the join alone would probe every month.
 */
async function currentValues(m: EntityManager, rows: ReadingKey[]): Promise<QueueRow[]> {
  const keys = new Map<string, ReadingKey>();
  for (const r of rows) keys.set(`${r.imei}\u0000${r.signal}\u0000${new Date(r.source_timestamp).getTime()}`, r);
  const list = [...keys.values()];
  const ts = list.map((r) => new Date(r.source_timestamp).getTime());
  return m.query(
    `SELECT r.tenant_id, r.imei, r.signal, r.value, r.unit, r.source_timestamp, r.received_at, r.source
       FROM unnest($1::text[], $2::text[], $3::timestamptz[]) AS k(imei, signal, at)
       JOIN telemetry_reading r ON r.imei = k.imei AND r.signal = k.signal AND r.source_timestamp = k.at
      WHERE r.source_timestamp >= $4 AND r.source_timestamp <= $5`,
    [list.map((r) => r.imei), list.map((r) => r.signal), list.map((r) => r.source_timestamp),
      new Date(Math.min(...ts)), new Date(Math.max(...ts))],
  );
}

/**
 * Records in `telemetry_series_month` the months these readings were written to. Inside
 * the pass's transaction and under the containers' locks it already holds, so the list
 * moves with GridDB's commit and two passes never contend for one row. Upserted in key
 * order all the same, the order the locks were taken in.
 */
async function noteSeries(m: EntityManager, rows: QueueRow[]): Promise<void> {
  if (!rows.length) return;
  await m.query(
    `INSERT INTO telemetry_series_month (tenant_id, imei, signal, month, first_at, last_at, last_received_at)
     SELECT tenant_id, imei, signal, (date_trunc('month', at AT TIME ZONE 'UTC'))::date, min(at), max(at), max(received)
       FROM unnest($1::text[], $2::text[], $3::text[], $4::timestamptz[], $5::timestamptz[])
            AS r(tenant_id, imei, signal, at, received)
      GROUP BY 1, 2, 3, 4
      ORDER BY 1, 2, 3, 4
     ON CONFLICT (tenant_id, imei, signal, month) DO UPDATE
       SET first_at = least(telemetry_series_month.first_at, EXCLUDED.first_at),
           last_at = greatest(telemetry_series_month.last_at, EXCLUDED.last_at),
           last_received_at = greatest(telemetry_series_month.last_received_at, EXCLUDED.last_received_at)`,
    [rows.map((r) => r.tenant_id), rows.map((r) => r.imei), rows.map((r) => r.signal),
      rows.map((r) => r.source_timestamp), rows.map((r) => r.received_at)],
  );
}

/** TypeORM hands back `[rows, count]` for an UPDATE … RETURNING on Postgres. */
function claimedOne(result: unknown): boolean {
  const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
  return Array.isArray(rows) && rows.length > 0;
}

function toReading(r: QueueRow): MirrorReading {
  return {
    tenantId: r.tenant_id,
    imei: r.imei,
    signal: r.signal,
    value: Number(r.value),
    unit: r.unit,
    sourceTimestamp: new Date(r.source_timestamp),
    receivedAt: new Date(r.received_at),
    source: r.source,
  };
}
