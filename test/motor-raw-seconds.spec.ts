import { DataSource } from 'typeorm';
import { MotorIngestService, RAW_SECOND_SIGNALS } from '../src/motor-ingest/motor-ingest.service';
import { batches, simulate } from '../scripts/motor-logger-sim';
import { runTenantSpanning } from '../src/scope/tenant-session';
import { containerName } from '../src/telemetry/griddb/griddb-store';
import { telemetry } from '../src/telemetry/store/telemetry-store.factory';
import { createAppDataSource, createTestDataSource, describeDb } from './db';
import { clearReadings, memoryGridDb } from './support/memory-griddb';

const RECEIVER_INSERT = `
  INSERT INTO motor_sensor_records
      (device_id, seq, device_ts, voltage_v, current_a,
       power_factor, temperature_c, rpm, batch_id, received_at,
       ambient_c, vibration_mm_s, load_pct, water_air_gap)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
  ON CONFLICT (device_id, seq) DO NOTHING`;

/**
 * D66: the motor pass keeps the loggers' seconds, not only their minutes, for predictive
 * maintenance — batched, one write per logger per pass, into a container per day. Off
 * until MOTOR_RAW_SECONDS=on, and kept out of the reads that list every signal.
 */
describeDb('motor raw seconds into GridDB', () => {
  let owner: DataSource;
  let ds: DataSource;
  let motors: MotorIngestService;
  const env = { ...process.env };
  const NOW = new Date('2026-11-09T12:00:00.000Z');
  const END = Math.floor(NOW.getTime() / 1000);
  const RAW = RAW_SECOND_SIGNALS.map((s) => s.signal);

  const store = async (records: ReturnType<typeof simulate>) => {
    for (const b of batches('MOTOR_001', records, 0)) {
      for (const r of b.records) {
        await owner.query(RECEIVER_INSERT, [b.device_id, r.seq, r.timestamp, r.voltage, r.current, r.power_factor, r.temperature, r.rpm,
          b.batch_id, new Date((b.records[b.records.length - 1].seq + 1) * 1000),
          r.ambient_c ?? null, r.vibration_mm_s ?? null, r.load_pct ?? null, null]);
      }
      await owner.query(
        `INSERT INTO motor_upload_log (device_id, batch_id, first_seq, last_seq, record_count, stored_count, boot, lost_total, dropped_total, received_at)
         VALUES ($1, $2, $3, $4, $5, $5, 1, 0, 0, $6)`,
        [b.device_id, b.batch_id, b.first_seq, b.last_seq, b.count, new Date((b.last_seq + 1) * 1000)]);
    }
  };
  const stored = () => memoryGridDb().all().filter((r) => r.imei === 'MOTOR_001');
  const raw = () => stored().filter((r) => RAW.includes(r.signal));
  const minutes = () => stored().filter((r) => !RAW.includes(r.signal))
    .map((r) => `${r.signal}@${r.at.toISOString()}=${r.value}`).sort();

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    ds = await createAppDataSource();
    motors = new MotorIngestService(ds);
  }, 30_000);

  afterAll(async () => { await ds?.destroy(); await owner?.destroy(); });

  beforeEach(async () => {
    process.env = { ...env };
    await clearReadings(owner);
    await owner.query(`TRUNCATE "motor_sensor_records", "motor_upload_log", "device_inventory" CASCADE`);
    await owner.query(`INSERT INTO "device_inventory" ("imei", "tenant_id", "state") VALUES ('MOTOR_001', 'motors', 'assigned')`);
  });

  afterEach(() => { process.env = { ...env }; });

  it('off by default: the pass writes its minutes and no second', async () => {
    delete process.env.MOTOR_RAW_SECONDS;
    await store(simulate('normal', 180, END, END - 300, undefined, true));
    const summary = await motors.processPending(NOW);
    expect(summary.readings).toBe(180);
    expect(summary).not.toHaveProperty('rawSeconds');
    expect(raw()).toHaveLength(0);
  });

  it('on: every placed second, four signals each, at the time the pass placed it; the minutes are unchanged', async () => {
    const records = simulate('normal', 180, END, END - 300, undefined, true);
    await store(records);
    await motors.processPending(NOW);
    const minutesOff = minutes();

    await clearReadings(owner);
    await owner.query(`TRUNCATE "motor_sensor_records", "motor_upload_log"`);
    process.env.MOTOR_RAW_SECONDS = 'on';
    await store(records);
    const summary = await motors.processPending(NOW);
    expect(summary.rawSeconds).toBe(720);
    expect(minutes()).toEqual(minutesOff);

    const placed: { reading_at: Date; vibration_mm_s: string; current_a: string }[] = await owner.query(
      `SELECT reading_at, vibration_mm_s, current_a FROM motor_sensor_records WHERE device_id = 'MOTOR_001' ORDER BY reading_at`);
    const vib = raw().filter((r) => r.signal === 'vibration_velocity_1s');
    expect(vib.map((r) => r.at.getTime())).toEqual(placed.map((p) => new Date(p.reading_at).getTime()));
    expect(vib.map((r) => r.value)).toEqual(placed.map((p) => Number(p.vibration_mm_s)));
    const amps = raw().filter((r) => r.signal === 'motor_current_1s');
    expect(amps.map((r) => r.value)).toEqual(placed.map((p) => Number(p.current_a)));
    expect([...new Set(raw().map((r) => r.unit))].sort()).toEqual(['A', 'V', 'degC', 'mm/s']);
    // A container per day, not per month.
    expect(memoryGridDb().containers.has(containerName({
      tenantId: 'motors', imei: 'MOTOR_001', signal: 'motor_current_1s', sourceTimestamp: placed[0].reading_at,
    }))).toBe(true);
    expect(containerName({ tenantId: 'motors', imei: 'MOTOR_001', signal: 'motor_current_1s', sourceTimestamp: NOW }))
      .toBe('tr_motors_MOTOR_001_motor_current_1s_2026_11_09');
  });

  it('a logger without vibration writes three signals, and no zero for the fourth', async () => {
    process.env.MOTOR_RAW_SECONDS = 'on';
    await store(simulate('normal', 120, END, END - 300));
    const summary = await motors.processPending(NOW);
    expect(summary.rawSeconds).toBe(360);
    expect(raw().some((r) => r.signal === 'vibration_velocity_1s')).toBe(false);
  });

  it('a second pass places nothing and writes nothing again', async () => {
    process.env.MOTOR_RAW_SECONDS = 'on';
    await store(simulate('normal', 90, END, END - 300, undefined, true));
    await motors.processPending(NOW);
    const again = await motors.processPending(NOW);
    expect(again.rawSeconds).toBe(0);
    expect(raw()).toHaveLength(360);
  });

  it('two passes fired together both settle, and each second is written once', async () => {
    process.env.MOTOR_RAW_SECONDS = 'on';
    await store(simulate('normal', 90, END, END - 300, undefined, true));
    const results = await Promise.allSettled([motors.processPending(NOW), motors.processPending(NOW)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const written = results.map((r) => (r.status === 'fulfilled' ? r.value.rawSeconds ?? 0 : 0));
    expect(written.reduce((a, b) => a + b, 0)).toBe(360);
    expect(raw()).toHaveLength(360);
  });

  it('kept out of the reads that list every signal, and there for a read that names one', async () => {
    process.env.MOTOR_RAW_SECONDS = 'on';
    await store(simulate('normal', 120, END, END - 300, undefined, true));
    await motors.processPending(NOW);
    const since = new Date(NOW.getTime() - 3_600_000);
    // The live alert pass's read.
    const window = await runTenantSpanning(ds, 'test window', (m) =>
      telemetry.deviceWindow<{ signal: string }>(m, 'motors', 'MOTOR_001', since, NOW));
    expect(window.length).toBeGreaterThan(0);
    expect(window.some((r) => RAW.includes(r.signal))).toBe(false);
    const latest = await runTenantSpanning(ds, 'test latest', (m) =>
      telemetry.latestPerDeviceSignal<{ signal: string }>(m, 'motors', ['MOTOR_001'], since));
    expect(latest.some((r) => RAW.includes(r.signal))).toBe(false);
    const named = await runTenantSpanning(ds, 'test named', (m) =>
      // A second past NOW: the newest reading is placed at NOW, and a read's end is exclusive.
      telemetry.read(m, 'motors', ['MOTOR_001'], ['vibration_velocity_1s'], since, new Date(NOW.getTime() + 1000)));
    expect(named.get('vibration_velocity_1s')).toHaveLength(120);
  });
});
