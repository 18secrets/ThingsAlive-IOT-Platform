import { Module } from '@nestjs/common';
import { MailModule } from '../../mail/mail.module';
import { ARCHIVE_STORAGE, archiveStorageFrom } from '../archive/archive-storage';
import { GriddbExpiryScheduler } from './griddb-expiry.scheduler';
import { GriddbExpiryService } from './griddb-expiry.service';
import { GriddbHealthScheduler } from './griddb-health.scheduler';
import { GriddbHealthService } from './griddb-health.service';
import { GriddbTimingController } from './griddb-timing.controller';
import { GriddbTimingService } from './griddb-timing.service';
import { GriddbTrimScheduler } from './griddb-trim.scheduler';
import { GRIDDB_WRITE_STORE, GridDbTelemetryStore, gridDbConfigFromEnv } from './griddb-store';

/**
 * Wiring only (D65). The store is null without GRIDDB_* configuration, and constructing
 * it opens nothing: the native client is loaded on first use.
 */
@Module({
  imports: [MailModule],
  controllers: [GriddbTimingController],
  providers: [
    {
      provide: GRIDDB_WRITE_STORE,
      useFactory: () => {
        const cfg = gridDbConfigFromEnv();
        return cfg ? new GridDbTelemetryStore(cfg) : null;
      },
    },
    // The archive bucket, for D14's expiry of GridDB months.
    { provide: ARCHIVE_STORAGE, useFactory: () => archiveStorageFrom(process.env) },
    GriddbHealthService,
    GriddbHealthScheduler,
    GriddbExpiryService,
    GriddbExpiryScheduler,
    GriddbTrimScheduler,
    GriddbTimingService,
  ],
  exports: [GriddbHealthService, GriddbExpiryService],
})
export class GriddbModule {}
