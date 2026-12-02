import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { GriddbBackfillService } from './griddb-backfill.service';
import { GriddbMirrorService } from './griddb-mirror.service';

export const DEFAULT_TICK_SECONDS = 15;
/**
 * How long a tick may spend on the history back-fill after the mirror's pass. Inside the
 * tick, so the back-fill never runs while the mirror is failing and never delays its next
 * pass by more than this; about four chunks, so Dev's 18M readings take an hour or so.
 */
export const BACKFILL_BUDGET_MS = 10_000;

/**
 * Runs the mirror on the pattern of `TelemetryPartitionScheduler`, and off unless
 * GRIDDB_MIRROR_ENABLED=true for the same reason: a job that starts itself everywhere
 * runs in tests and against databases it has no business touching. Set it on the
 * scheduler service only, with the GRIDDB_* connection variables; the api has no
 * GridDB client in its image. Two processes running it is safe (SKIP LOCKED), not useful.
 */
@Injectable()
export class GriddbMirrorScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GriddbMirrorScheduler.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly mirror: GriddbMirrorService, private readonly backfill: GriddbBackfillService) {}

  onModuleInit(): void {
    if (`${process.env.GRIDDB_MIRROR_ENABLED ?? ''}`.toLowerCase() !== 'true') {
      this.logger.log('GRIDDB_MIRROR_ENABLED is not true, so nothing is copied to GridDB by this process.');
      return;
    }
    if (!this.mirror.configured) {
      // Said loudly: enabled but unconfigured is a mistake, not a choice.
      this.logger.error('GRIDDB_MIRROR_ENABLED is true but GRIDDB_HOST/CLUSTER_NAME/USERNAME/PASSWORD are not all set.');
      return;
    }
    const seconds = Math.max(5, Number(process.env.GRIDDB_MIRROR_TICK_SECONDS ?? DEFAULT_TICK_SECONDS));
    this.timer = setInterval(() => void this.tick(), seconds * 1000);
    this.timer.unref?.();
    this.logger.log(`GridDB mirror pass every ${seconds}s.`);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Back-fill steps until the budget is spent or nothing is left; one log line per tick. */
  private async backfillFor(budgetMs: number): Promise<void> {
    const until = Date.now() + budgetMs;
    let last = null;
    try {
      while (Date.now() < until) {
        const step = await this.backfill.step();
        if (!step) break;
        last = step;
      }
    } catch (err) {
      this.logger.warn(`GridDB back-fill step failed: ${(err as Error).message}`);
    }
    if (last) this.logger.log(`GridDB back-fill: ${last.month} ${last.status}, ${last.copied} copied.`);
  }

  async tick(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const r = await this.mirror.pass(now);
      if (!r.ok) this.logger.warn(`GridDB mirror pass failed: ${r.error}`);
      else if (r.moved) this.logger.log(`GridDB mirror: ${r.moved} queued, ${r.written} written.`);
      if (r.ok) await this.backfillFor(BACKFILL_BUDGET_MS);
    } catch (err) {
      this.logger.error(`GridDB mirror pass threw: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
