import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { GriddbMirrorService } from './griddb-mirror.service';

export const DEFAULT_TICK_SECONDS = 15;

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

  constructor(private readonly mirror: GriddbMirrorService) {}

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

  async tick(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const r = await this.mirror.pass(now);
      if (!r.ok) this.logger.warn(`GridDB mirror pass failed: ${r.error}`);
      else if (r.moved) this.logger.log(`GridDB mirror: ${r.moved} queued, ${r.written} new.`);
    } catch (err) {
      this.logger.error(`GridDB mirror pass threw: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
