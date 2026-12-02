import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { MailService } from '../../mail/mail.service';
import { runTenantSpanning } from '../../scope/tenant-session';
import { MirrorReading, TelemetryWriteStore } from './griddb-store';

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
 * between the two commits leaves rows that GridDB already holds; the next pass offers
 * them again and the store's first-wins write ignores them. The reverse order could
 * delete a reading GridDB never got, so it is not used.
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
          // One writer per GridDB container at a time. The lock is Postgres's, held to the
          // end of this transaction: the GridDB Node binding offers no row lock that holds
          // (QGDB3 found `fetch(true)` let a second writer straight through), and every
          // GridDB write already happens inside one of these transactions.
          written = await store.writeFirstWins(rows.map(toReading), async (container) => {
            await m.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`griddb-container:${container}`]);
          });
          await m.query(`DELETE FROM griddb_mirror_queue WHERE id = ANY($1::bigint[])`, [rows.map((r) => r.id)]);
        }
        await m.query(
          `UPDATE griddb_mirror_state SET heartbeat_at = $1, last_ok_at = $1, failing_since = NULL, last_error = NULL WHERE id = 1`,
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
        `${why}\n\nReadings are still stored in Postgres while D65's overlap lasts, so nothing is lost yet. `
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
