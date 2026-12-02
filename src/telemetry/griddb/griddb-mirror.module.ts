import { Module } from '@nestjs/common';
import { MailModule } from '../../mail/mail.module';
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
    GriddbMirrorService,
    GriddbBackfillService,
    GriddbMirrorScheduler,
  ],
  exports: [GriddbMirrorService, GriddbBackfillService],
})
export class GriddbMirrorModule {}
