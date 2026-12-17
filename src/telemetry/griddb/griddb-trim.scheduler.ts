import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { GriddbExpiryService } from './griddb-expiry.service';

/**
 * Hourly, so a reading leaves GridDB within a day and an hour of turning 90 days old (D66):
 * the trim cuts at a day's start, and a daily clock that a deploy keeps restarting could
 * leave a day behind. A pass with nothing before the edge reads the catalog and stops.
 */
export const DEFAULT_TRIM_TICK_SECONDS = 3_600;

/**
 * D66's strict hot window, behind the same TELEMETRY_ARCHIVE_ENABLED switch as the month
 * expiry: the archive bucket is what both depend on, and one switch means a service is
 * never trimming without archiving or archiving without trimming. Its own clock, not the
 * expiry's, so the expiry's daily pass keeps the timing its callers rely on.
 */
@Injectable()
export class GriddbTrimScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GriddbTrimScheduler.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly expiry: GriddbExpiryService) {}

  onModuleInit(): void {
    if (`${process.env.TELEMETRY_ARCHIVE_ENABLED ?? ''}`.toLowerCase() !== 'true') {
      this.logger.log('TELEMETRY_ARCHIVE_ENABLED is not true, so GridDB readings past the hot window are not trimmed by this process.');
      return;
    }
    const seconds = Math.max(60, Number(process.env.TELEMETRY_TRIM_TICK_SECONDS ?? DEFAULT_TRIM_TICK_SECONDS));
    this.timer = setInterval(() => void this.tick(), seconds * 1000);
    this.timer.unref?.();
    this.logger.log(`GridDB trim pass every ${seconds}s.`);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.expiry.trim(now);
    } catch (err) {
      this.logger.error(`GridDB trim pass failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
