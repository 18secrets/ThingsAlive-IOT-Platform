import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { MailService } from '../../mail/mail.service';
import { GRIDDB_WRITE_STORE, TelemetryWriteStore } from './griddb-store';

/** Failing this long, without one good write, is "GridDB has stopped taking data". */
export const DOWN_AFTER_MS = 5 * 60_000;

export interface HealthPassResult {
  ok: boolean;
  error?: string;
  alert?: 'down' | 'recovered';
}

/**
 * Says by email when GridDB stops taking readings, and when it takes them again (D65).
 *
 * This was the mirror's second job. The mirror is gone — Postgres holds no readings to
 * copy — but the alert is not: a GridDB that refuses writes now means no reading is
 * stored anywhere, which is worse than the gap it used to mean.
 *
 * The writers decide whether GridDB takes data. Each failed write records itself in
 * `griddb_mirror_state` and each good one clears it (see `GriddbTelemetryStore.put`), so
 * a ping that gets an answer clears nothing: GridDB can answer and still refuse writes, a
 * full disk for one. A ping that gets none records a failure, so a GridDB that has died
 * while nothing was writing is still noticed.
 */
@Injectable()
export class GriddbHealthService {
  private readonly logger = new Logger(GriddbHealthService.name);

  constructor(
    private readonly ds: DataSource,
    private readonly mail: MailService,
    @Optional() @Inject(GRIDDB_WRITE_STORE) private readonly store?: TelemetryWriteStore | null,
  ) {}

  get configured(): boolean {
    return !!this.store;
  }

  async pass(now = new Date()): Promise<HealthPassResult> {
    if (!this.store) return { ok: false, error: 'GridDB is not configured' };
    let result: HealthPassResult;
    try {
      await this.store.ping();
      await this.ds.query(`UPDATE griddb_mirror_state SET heartbeat_at = $1, last_ok_at = $1 WHERE id = 1`, [now]);
      result = { ok: true };
    } catch (err) {
      (this.store as { reset?: () => void }).reset?.();
      const error = (err as Error).message ?? String(err);
      await this.ds.query(
        `UPDATE griddb_mirror_state SET failing_since = COALESCE(failing_since, $1), last_error = $2 WHERE id = 1`,
        [now, error.slice(0, 1000)],
      );
      result = { ok: false, error };
    }
    const alert = await this.alertIfChanged(now);
    if (alert) result.alert = alert;
    return result;
  }

  /**
   * At most one email each way. "Down" when failing for five minutes; "recovered" when
   * not any more. `alerted_down_at` is the latch, claimed with a conditional UPDATE so two
   * schedulers cannot both send it.
   */
  private async alertIfChanged(now: Date): Promise<'down' | 'recovered' | undefined> {
    const [s] = await this.ds.query(
      `SELECT failing_since, last_error, alerted_down_at FROM griddb_mirror_state WHERE id = 1`,
    );
    const failingFor = s?.failing_since ? now.getTime() - new Date(s.failing_since).getTime() : 0;
    const down = failingFor >= DOWN_AFTER_MS;

    if (down && !s?.alerted_down_at) {
      const claimed = await this.ds.query(
        `UPDATE griddb_mirror_state SET alerted_down_at = $1 WHERE id = 1 AND alerted_down_at IS NULL RETURNING id`,
        [now],
      );
      if (!claimedOne(claimed)) return undefined;
      const why = `GridDB has refused every write for ${Math.round(failingFor / 60_000)} minutes. `
        + `Last error: ${s?.last_error ?? 'unknown'}.`;
      await this.notify(
        'GridDB has stopped taking telemetry',
        `${why}\n\nPostgres holds no readings, so every write of a reading fails and its transaction `
          + 'rolls back: work that retries (the motor ingest pass, the legacy pull) tries again on its next run, and '
          + 'a readings import is refused. No new reading is stored anywhere until GridDB takes writes again.',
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
        + 'Readings sent while it refused them were not stored; a device or import that retries will have sent them again.',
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
