import { DataSource } from 'typeorm';
import { TelemetryService } from '../src/telemetry/telemetry.service';
import { SensorMapProjection } from '../src/projection/entities/sensor-map-projection.entity';
import { ProjectionRejection } from '../src/projection/entities/projection-rejection.entity';
import { TELEMETRY_READING_V1, TelemetryBatchEnvelope } from '../src/projection/contracts/contracts';
import { clearReadings, memoryGridDb } from './support/memory-griddb';
import { createTestDataSource, describeDb } from './db';

/**
 * How far back ingest reaches (task QPART1, `MAX_BACKFILL_MONTHS`).
 *
 * The monthly partitions this file was named for are gone with `telemetry_reading`
 * (D65); the bound they needed is not. GridDB opens a container per series per month,
 * so the same gap that lets a reconnecting logger's backlog or the legacy backfill land
 * would let a device with a broken clock reporting the year 2000 open hundreds of empty
 * ones.
 */
describeDb('telemetry ingest: how far back a reading may be', () => {
  let owner: DataSource;

  const ACME = 'acme';
  const RECEIVED_AT = new Date('2026-09-30T00:00:00.000Z');
  const IMEI = 'imei-ingest-bounds';

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [ACME]);
    await clearReadings(owner);
    const sensors = owner.getRepository(SensorMapProjection);
    await sensors.save(sensors.create({
      sourceSystem: 'iot-platform-1', externalId: `sm-${IMEI}`, tenantId: ACME,
      payload: {}, checksum: 'c', imei: IMEI, signal: 'coolant_temp_c', sensorName: null, unit: null,
    }));
  }, 30_000);

  afterAll(async () => { await owner?.destroy(); });

  const batch = (sourceTimestamp: Date): TelemetryBatchEnvelope => ({
    contract: TELEMETRY_READING_V1,
    sourceSystem: 'iot-platform-1',
    source: 'live',
    readings: [{
      imei: IMEI, signal: 'coolant_temp_c', value: 80, sourceTimestamp: sourceTimestamp.toISOString(),
    }],
  });

  it('a reading 400 days old is accepted, and stored under its own month', async () => {
    const at = new Date(RECEIVED_AT.getTime() - 400 * 86_400_000);
    const telemetry = new TelemetryService(owner);

    const result = await telemetry.ingest(batch(at), RECEIVED_AT);
    expect(result).toMatchObject({ accepted: 1, rejected: 0 });

    expect(memoryGridDb().held(ACME, IMEI, 'coolant_temp_c', at)?.value).toBe(80);
    const [cat] = await owner.query(`SELECT to_char(month, 'YYYY-MM') AS month FROM telemetry_series_month WHERE imei = $1`, [IMEI]);
    expect(cat.month).toBe(at.toISOString().slice(0, 7));
  });

  it('a reading 10 years old is refused, with a reason recorded, and nothing is opened for it', async () => {
    const at = new Date(RECEIVED_AT.getTime() - 365 * 10 * 86_400_000);
    const telemetry = new TelemetryService(owner);
    const before = memoryGridDb().count();

    const result = await telemetry.ingest(batch(at), RECEIVED_AT);
    expect(result).toMatchObject({ accepted: 0, rejected: 1 });

    // Refused before the store was asked: no container, no catalog month for it.
    expect(memoryGridDb().count()).toBe(before);
    expect(memoryGridDb().held(ACME, IMEI, 'coolant_temp_c', at)).toBeUndefined();
    const months = await owner.query(
      `SELECT 1 FROM telemetry_series_month WHERE imei = $1 AND month = date_trunc('month', $2::timestamptz AT TIME ZONE 'UTC')::date`,
      [IMEI, at],
    );
    expect(months).toHaveLength(0);

    const rejection = await owner.getRepository(ProjectionRejection).findOneOrFail({
      where: { kind: 'telemetry', externalId: IMEI },
    });
    expect(rejection.reason).toMatch(/more than 24 months before it arrived/);
  });
});
