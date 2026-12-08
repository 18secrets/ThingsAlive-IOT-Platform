import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { GriddbExpiryService } from './griddb-expiry.service';

export const DEFAULT_TICK_SECONDS = 86_400;

/**
 * GridDB's daily expiry pass, D14's retention, behind TELEMETRY_ARCHIVE_ENABLED: the
 * switch Postgres's archive pass had, kept so the setting already on a service still
 * means what it meant.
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
