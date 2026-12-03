import { Module } from '@nestjs/common';
import { MailModule } from '../../mail/mail.module';
import { ARCHIVE_STORAGE, archiveStorageFrom } from '../archive/archive-storage';
import { GriddbExpiryScheduler } from './griddb-expiry.scheduler';
import { GriddbExpiryService } from './griddb-expiry.service';
import { GridDbTelemetryStore, gridDbConfigFromEnv } from './griddb-store';
import { GRIDDB_WRITE_STORE, GriddbMirrorService } from './griddb-mirror.service';
import { GriddbBackfillService } from './griddb-backfill.service';
import { GriddbMirrorScheduler } from './griddb-mirror.scheduler';

/**
 * Wiring only (D65, task QGDB3). The store is null without GRIDDB_* configuration, and
 * constructing it opens nothing: the native client is loaded on the first pass, so an
 * api process — which has no client in its image — never touches it.
 */
@Module({
  imports: [MailModule],
  providers: [
    {
      provide: GRIDDB_WRITE_STORE,
      useFactory: () => {
        const cfg = gridDbConfigFromEnv();
        return cfg ? new GridDbTelemetryStore(cfg) : null;
      },
    },
    // The archive bucket, for D14's expiry of GridDB months; the same one Postgres's archive uses.
    { provide: ARCHIVE_STORAGE, useFactory: () => archiveStorageFrom(process.env) },
    GriddbMirrorService,
    GriddbBackfillService,
    GriddbMirrorScheduler,
    GriddbExpiryService,
    GriddbExpiryScheduler,
  ],
  exports: [GriddbMirrorService, GriddbBackfillService, GriddbExpiryService],
})
export class GriddbMirrorModule {}
