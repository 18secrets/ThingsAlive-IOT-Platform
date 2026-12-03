import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DEFAULT_TICK_SECONDS } from '../archive/telemetry-archive.scheduler';
import { GriddbExpiryService } from './griddb-expiry.service';

/**
 * GridDB's daily expiry pass, beside Postgres's archive pass and behind the same switch,
 * TELEMETRY_ARCHIVE_ENABLED: D14 is one retention rule, and turning it on for one store
 * and not the other would leave the two holding different months without anyone
 * having chosen that.
 */
@Injectable()
export class GriddbExpiryScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GriddbExpiryScheduler.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly expiry: GriddbExpiryService) {}

  onModuleInit(): void {
    if (`${process.env.TELEMETRY_ARCHIVE_ENABLED ?? ''}`.toLowerCase() !== 'true') {
      this.logger.log('TELEMETRY_ARCHIVE_ENABLED is not true, so GridDB months past the hot window are not expired by this process.');
      return;
    }
    const seconds = Math.max(60, Number(process.env.TELEMETRY_ARCHIVE_TICK_SECONDS ?? DEFAULT_TICK_SECONDS));
    this.timer = setInterval(() => void this.tick(), seconds * 1000);
    this.timer.unref?.();
    this.logger.log(`GridDB expiry pass every ${seconds}s.`);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.expiry.run(now);
    } catch (err) {
      this.logger.error(`GridDB expiry pass failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
