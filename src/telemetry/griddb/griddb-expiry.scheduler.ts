import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { GriddbExpiryService } from './griddb-expiry.service';

export const DEFAULT_TICK_SECONDS = 86_400;
/**
 * The first pass, this long after start: past the boot's own work, well short of a day.
 * Without it the first pass came a full tick after start, and every deploy restarted
 * that clock — on Dev, which deploys most days, expiry might never have run at all.
 */
export const START_PASS_DELAY_MS = 5 * 60_000;

/**
 * GridDB's daily expiry pass, D14's retention, behind TELEMETRY_ARCHIVE_ENABLED: the
 * switch Postgres's archive pass had, kept so the setting already on a service still
 * means what it meant.
 */
@Injectable()
export class GriddbExpiryScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GriddbExpiryScheduler.name);
  private timer: NodeJS.Timeout | null = null;
  private startPass: NodeJS.Timeout | null = null;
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
    // A pass with nothing past the window reads the catalog and stops, so one per start costs nothing.
    this.startPass = setTimeout(() => void this.tick(), START_PASS_DELAY_MS);
    this.startPass.unref?.();
    this.logger.log(`GridDB expiry pass ${START_PASS_DELAY_MS / 60_000} min after start, then every ${seconds}s.`);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.startPass) clearTimeout(this.startPass);
    this.timer = null;
    this.startPass = null;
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
