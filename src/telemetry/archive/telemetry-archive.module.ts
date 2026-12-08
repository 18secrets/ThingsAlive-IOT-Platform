import { Module } from '@nestjs/common';
import { GriddbModule } from '../griddb/griddb.module';
import { TelemetryArchiveController } from './telemetry-archive.controller';
import { TelemetryArchiveService } from './telemetry-archive.service';

/** The archive log, and the platform's button for GridDB's expiry pass (D14, D65). */
@Module({
  imports: [GriddbModule],
  controllers: [TelemetryArchiveController],
  providers: [TelemetryArchiveService],
  exports: [TelemetryArchiveService],
})
export class TelemetryArchiveModule {}
