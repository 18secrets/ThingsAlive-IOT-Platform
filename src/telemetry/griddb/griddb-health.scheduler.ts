import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { GriddbHealthService } from './griddb-health.service';

export const DEFAULT_TICK_SECONDS = 60;

/**
 * Runs the GridDB health check, off unless GRIDDB_HEALTH_ENABLED=true: a job that starts
 * itself everywhere runs in tests and against databases it has no business touching. Set
 * it on the scheduler service only, beside the GRIDDB_* connection. Two processes running
 * it is safe (the email latch is claimed), not useful.
 */
@Injectable()
export class GriddbHealthScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GriddbHealthScheduler.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly health: GriddbHealthService) {}

  onModuleInit(): void {
    if (`${process.env.GRIDDB_HEALTH_ENABLED ?? ''}`.toLowerCase() !== 'true') {
      this.logger.log('GRIDDB_HEALTH_ENABLED is not true, so this process sends no "GridDB has stopped" email.');
      return;
    }
    if (!this.health.configured) {
      // Said loudly: enabled but unconfigured is a mistake, not a choice.
      this.logger.error('GRIDDB_HEALTH_ENABLED is true but GRIDDB_HOST/CLUSTER_NAME/USERNAME/PASSWORD are not all set.');
      return;
    }
    const seconds = Math.max(5, Number(process.env.GRIDDB_HEALTH_TICK_SECONDS ?? DEFAULT_TICK_SECONDS));
    this.timer = setInterval(() => void this.tick(), seconds * 1000);
    this.timer.unref?.();
    this.logger.log(`GridDB health check every ${seconds}s.`);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const r = await this.health.pass(now);
      if (!r.ok) this.logger.warn(`GridDB health check failed: ${r.error}`);
    } catch (err) {
      this.logger.error(`GridDB health check threw: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
