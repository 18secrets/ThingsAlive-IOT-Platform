import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';

export const DEFAULT_RETENTION_TICK_SECONDS = 86_400;
/** Matches the database's own floor in `prune_motor_sensor_records` (D64). */
export const MIN_RETENTION_DAYS = 31;
const BATCH = 10_000;
/** 5M rows a pass at most: a first pass over a long backlog finishes on the next tick. */
const MAX_BATCHES_PER_PASS = 500;
const DAY = 86_400_000;

/**
 * Days of raw motor logger readings to keep, or null when nothing is pruned (D64).
 * Unset means off, so a deployment keeps everything until someone decides otherwise —
 * production has not.
 */
export function motorRetentionDays(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.MOTOR_RECORDS_RETENTION_DAYS?.trim();
  if (!raw) return null;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < MIN_RETENTION_DAYS) {
    throw new Error(`MOTOR_RECORDS_RETENTION_DAYS="${raw}" is not a whole number of days of at least ${MIN_RETENTION_DAYS}.`);
  }
  return days;
}

/**
 * Daily delete of motor logger readings older than MOTOR_RECORDS_RETENTION_DAYS (D64).
 *
 * The rules — never a reading the motor job has not placed yet, never inside 31 days —
 * are in `prune_motor_sensor_records`, not here; this only asks, in batches, until a
 * batch comes back short. A bad setting is refused at start, so the process says so in
 * its first log line instead of failing quietly once a day.
 */
@Injectable()
export class MotorRecordRetentionScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MotorRecordRetentionScheduler.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly ds: DataSource) {}

  onModuleInit(): void {
    const days = motorRetentionDays();
    if (days === null) {
      this.logger.log('MOTOR_RECORDS_RETENTION_DAYS is not set, so motor logger readings are kept indefinitely by this process.');
      return;
    }
    const seconds = Math.max(60, Number(process.env.MOTOR_RECORDS_RETENTION_TICK_SECONDS ?? DEFAULT_RETENTION_TICK_SECONDS));
    this.timer = setInterval(() => void this.tick(), seconds * 1000);
    this.timer.unref?.();
    this.logger.log(`Motor logger readings older than ${days} days pruned every ${seconds}s.`);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const days = motorRetentionDays();
      if (days !== null) await this.prune(new Date(now.getTime() - days * DAY));
    } catch (err) {
      this.logger.error(`Motor record prune failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** Deletes placed readings older than `before`, batch by batch; returns how many went. */
  async prune(before: Date): Promise<number> {
    let total = 0;
    for (let i = 0; i < MAX_BATCHES_PER_PASS; i += 1) {
      const [row] = await this.ds.query(`SELECT prune_motor_sensor_records($1::timestamptz, $2::int) AS n`, [before, BATCH]);
      const n = Number(row.n);
      total += n;
      if (n < BATCH) break;
    }
    if (total) this.logger.log(`Pruned ${total} motor logger reading(s) placed before ${before.toISOString()}.`);
    return total;
  }
}
