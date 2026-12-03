import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { onboardTwinDemoMachines, tickSiteTwinDemo } from '../src/site-twin/site-twin-demo';
import { containerName, MirrorReading, SeriesBackend, SeriesKey, SeriesRow, TelemetryWriteStore } from '../src/telemetry/griddb/griddb-store';
import { setTelemetryStoreForTests } from '../src/telemetry/store/telemetry-store.factory';
import { createTestDataSource, describeDb } from './db';

/** GridDB as the store sees it: containers to read and to put into. */
class MemoryGridDb implements SeriesBackend, TelemetryWriteStore {
  containers = new Map<string, Map<number, SeriesRow>>();
  async ping() {}
  reset() {}
  async write(readings: MirrorReading[]) {
    for (const r of readings) {
      const name = containerName(r);
      const rows = this.containers.get(name) ?? new Map<number, SeriesRow>();
      rows.set(r.sourceTimestamp.getTime(), { at: r.sourceTimestamp, value: r.value, unit: r.unit, receivedAt: r.receivedAt, source: r.source });
      this.containers.set(name, rows);
    }
    return readings.length;
  }
  private rows(key: SeriesKey, month: Date) {
    return [...(this.containers.get(containerName({ ...key, sourceTimestamp: month }))?.values() ?? [])]
      .sort((a, b) => a.at.getTime() - b.at.getTime());
  }
  async window(key: SeriesKey, month: Date, from: Date, to: Date) { return this.rows(key, month).filter((r) => r.at >= from && r.at <= to); }
  async newest(key: SeriesKey, month: Date, a: Date, b: Date) { return this.rows(key, month).filter((r) => r.at >= a && r.at <= b).pop() ?? null; }
  held(imei: string, signal: string, at: Date): SeriesRow | undefined {
    return this.containers.get(containerName({ tenantId: 'acme', imei, signal, sourceTimestamp: at }))?.get(at.getTime());
  }
}

/**
 * The site-twin demo once demo-stream writes to GridDB (D65). demo-stream calls it with
 * its bare connection pool, as `seed-demo --follow` does; before each write ran in the
 * account's own session, GridDB mode refused every one of them at the catalog, and the
 * container locks lasted a single statement. Written against the owner connection on
 * purpose: that is what demo-stream holds.
 */
describeDb('site twin demo with readings in GridDB', () => {
  let owner: DataSource;
  let gd: MemoryGridDb;
  const SRC = 'iot-platform-1';
  const NOW = new Date(Math.floor(Date.now() / 60_000) * 60_000);

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ('acme', 'acme'), ('globex', 'globex')`);
    await owner.query(
      `INSERT INTO equipment_class_profile (slug, version, name, status, expected_signals) VALUES ('demo-excavator', 1, 'demo', 'published', $1::jsonb)`,
      [JSON.stringify([{ signal: 'engine_running_status', unit: 'x', required: true }, { signal: 'engine_load', unit: 'x', required: true }])],
    );
    for (const role of ['engine_running_status', 'engine_load']) {
      await owner.query(
        `INSERT INTO equipment_class_sensor_requirement (class_slug, class_version, measurement_role, canonical_unit, min_count, stale_after_seconds)
           VALUES ('demo-excavator', 1, $1, 'x', 1, 3600)`, [role],
      );
    }
    await owner.query(
      `INSERT INTO client_equipment_class (tenant_id, slug, name, template_slug, template_version) VALUES ('acme', 'demo-excavator', 'Demo', 'demo-excavator', 1)`,
    );
    const [{ id: yard }] = await owner.query(`INSERT INTO plant (tenant_id, code, name) VALUES ('acme', 'test-yard', 'Test yard') RETURNING id`);
    await owner.query(
      `INSERT INTO equipment_profile (tenant_id, source_system, external_id, name, plant_id, tier, readiness, updated_by)
         VALUES ('acme', $1, 'TEST-DIPPY-NOLIB-01', 'No library', $2, 'standard', '{}'::jsonb, 'u')`, [SRC, yard],
    );
  }, 60_000);

  beforeEach(() => {
    gd = new MemoryGridDb();
    setTelemetryStoreForTests({ TELEMETRY_STORE_READ: 'griddb', TELEMETRY_STORE_WRITE: 'griddb' }, gd);
  });

  afterAll(async () => {
    setTelemetryStoreForTests({}, null);
    await owner?.destroy();
  });

  it('onboarding writes a reading per bound role into GridDB, lists it in the catalog, and puts none in Postgres', async () => {
    await onboardTwinDemoMachines(owner, 'acme', NOW);
    const imei = 'TWIN-DEMO-TEST-DIPPY-NOLIB-01';
    expect(gd.held(imei, 'engine_running_status', NOW)?.value).toBe(1);
    expect(gd.held(imei, 'engine_load', NOW)).toBeDefined();
    const listed = await owner.query(`SELECT signal FROM telemetry_series_month WHERE imei = $1 ORDER BY 1`, [imei]);
    expect(listed.map((r: { signal: string }) => r.signal)).toEqual(['engine_load', 'engine_running_status']);
    expect(Number((await owner.query(`SELECT count(*) AS n FROM telemetry_reading`))[0].n)).toBe(0);
  });

  it("a tick writes engine load for the machine that is running, into GridDB, under the account's own series", async () => {
    await onboardTwinDemoMachines(owner, 'acme', NOW);
    const later = new Date(NOW.getTime() + 60_000);
    await tickSiteTwinDemo(owner, 'acme', later, { writeLoad: true });
    expect(gd.held('TWIN-DEMO-TEST-DIPPY-NOLIB-01', 'engine_load', later)).toBeDefined();
    const tenants = await owner.query(`SELECT DISTINCT tenant_id FROM telemetry_series_month`);
    expect(tenants).toEqual([{ tenant_id: 'acme' }]);
    expect(Number((await owner.query(`SELECT count(*) AS n FROM telemetry_reading`))[0].n)).toBe(0);
  });
});
