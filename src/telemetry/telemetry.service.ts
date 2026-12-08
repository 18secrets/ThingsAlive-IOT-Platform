import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { TelemetryBatchEnvelope } from '../projection/contracts/contracts';
import { SensorMapProjection } from '../projection/entities/sensor-map-projection.entity';
import { ProjectionRejection } from '../projection/entities/projection-rejection.entity';
import { NewReading } from './store/telemetry-store';
import { telemetry } from './store/telemetry-store.factory';
import { runTenantSpanning } from '../scope/tenant-session';

export interface IngestResult {
  accepted: number;
  duplicates: number;
  rejected: number;
}

/**
 * How far back an ingest accepts a reading, rather than refuse it (task QPART1). It
 * keeps a reconnecting logger's backlog and the legacy backfill (months, sometimes
 * years, of real history) landing, and stops a device with a broken clock reporting
 * the year 2000 from opening GridDB containers nobody asked for, one per series per month.
 */
export const MAX_BACKFILL_MONTHS = 24;

/**
 * Ingest for readings, idempotent by design (task P1-44).
 *
 * The dedupe key is (imei, signal, source_timestamp). Two workers consuming the same
 * queue would both pass a bare check and both write, so the store decides under each
 * container's lock, and a duplicate becomes a counted no-op instead of a second write.
 */
@Injectable()
export class TelemetryService {
  private readonly logger = new Logger(TelemetryService.name);

  constructor(
    private readonly ds: DataSource,
  ) {}

  /**
   * A batch off the broker carries readings for whatever devices happened to report,
   * which is to say several tenants at once. Like the projection sync, ingest is a
   * producer of tenant data and runs tenant-spanning; the tenant of each row is
   * decided here, from the sensor map, and a reading that cannot resolve one is
   * refused rather than stored under a guess.
   */
  async ingest(envelope: TelemetryBatchEnvelope, receivedAt = new Date()): Promise<IngestResult> {
    if (!envelope.readings.length) return { accepted: 0, duplicates: 0, rejected: 0 };
    return runTenantSpanning(this.ds, `telemetry ingest from ${envelope.sourceSystem}`, (m) =>
      this.ingestWithin(m, envelope, receivedAt),
    );
  }

  private async ingestWithin(
    m: EntityManager,
    envelope: TelemetryBatchEnvelope,
    receivedAt: Date,
  ): Promise<IngestResult> {
    const result: IngestResult = { accepted: 0, duplicates: 0, rejected: 0 };

    // A reading whose device is not mapped has no tenant, and therefore no home.
    const imeis = [...new Set(envelope.readings.map((r) => r.imei))];
    const tenantByImei = new Map<string, string>();
    const sensorMapRepo = m.getRepository(SensorMapProjection);
    for (const row of await sensorMapRepo.find({ where: imeis.map((imei) => ({ imei })) })) {
      tenantByImei.set(row.imei, row.tenantId);
    }

    const rejections = m.getRepository(ProjectionRejection);
    const oldestAllowedMonth = new Date(Date.UTC(
      receivedAt.getUTCFullYear(), receivedAt.getUTCMonth() - MAX_BACKFILL_MONTHS, 1,
    ));

    const rows: NewReading[] = [];
    for (const r of envelope.readings) {
      const tenantId = tenantByImei.get(r.imei);
      if (!tenantId) {
        await rejections.save(
          rejections.create({
            sourceSystem: envelope.sourceSystem,
            kind: 'telemetry',
            externalId: r.imei,
            reason: `No sensor mapping for IMEI ${r.imei}; the reading has no resolvable tenant.`,
            payload: r as unknown as Record<string, unknown>,
          }),
        );
        result.rejected += 1;
        continue;
      }

      const sourceTimestamp = new Date(r.sourceTimestamp);
      if (sourceTimestamp < oldestAllowedMonth) {
        await rejections.save(
          rejections.create({
            sourceSystem: envelope.sourceSystem,
            kind: 'telemetry',
            externalId: r.imei,
            reason: `Reading for ${r.imei}/${r.signal} is dated ${sourceTimestamp.toISOString()}, `
              + `more than ${MAX_BACKFILL_MONTHS} months before it arrived — refused rather than `
              + 'storing it, since a value this old is more likely a clock fault '
              + 'than a backfill.',
            payload: r as unknown as Record<string, unknown>,
          }),
        );
        result.rejected += 1;
        continue;
      }

      rows.push({
        tenantId,
        imei: r.imei,
        signal: r.signal,
        value: r.value,
        unit: r.unit ?? null,
        at: sourceTimestamp,
        receivedAt,
        source: envelope.source,
      });
    }

    if (!rows.length) return result;

    // The first copy stands: GridDB's read under the container lock decides.
    result.accepted = await telemetry.insertReadings(m, rows);
    result.duplicates = rows.length - result.accepted;
    if (result.duplicates) {
      this.logger.debug(`${result.duplicates} duplicate reading(s) ignored (${envelope.source}).`);
    }
    return result;
  }
}
