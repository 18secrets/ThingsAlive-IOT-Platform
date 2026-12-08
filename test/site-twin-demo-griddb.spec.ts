import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { onboardTwinDemoMachines, tickSiteTwinDemo } from '../src/site-twin/site-twin-demo';
import { installMemoryGridDb, MemoryGridDb } from './support/memory-griddb';
import { createTestDataSource, describeDb } from './db';

/**
 * The site-twin demo once demo-stream writes to GridDB (D65). demo-stream calls it with
 * its bare connection pool, as `seed-demo --follow` does; before each write ran in the
 * account's own session, GridDB refused every one of them at the catalog, and the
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
    gd = installMemoryGridDb();
  });

  afterAll(async () => {
    await owner?.destroy();
  });

  it('onboarding writes a reading per bound role into GridDB, and lists it in the catalog', async () => {
    await onboardTwinDemoMachines(owner, 'acme', NOW);
    const imei = 'TWIN-DEMO-TEST-DIPPY-NOLIB-01';
    expect(gd.held('acme', imei, 'engine_running_status', NOW)?.value).toBe(1);
    expect(gd.held('acme', imei, 'engine_load', NOW)).toBeDefined();
    const listed = await owner.query(`SELECT signal FROM telemetry_series_month WHERE imei = $1 ORDER BY 1`, [imei]);
    expect(listed.map((r: { signal: string }) => r.signal)).toEqual(['engine_load', 'engine_running_status']);
  });

  it("a tick writes engine load for the machine that is running, into GridDB, under the account's own series", async () => {
    await onboardTwinDemoMachines(owner, 'acme', NOW);
    const later = new Date(NOW.getTime() + 60_000);
    await tickSiteTwinDemo(owner, 'acme', later, { writeLoad: true });
    expect(gd.held('acme', 'TWIN-DEMO-TEST-DIPPY-NOLIB-01', 'engine_load', later)).toBeDefined();
    const tenants = await owner.query(`SELECT DISTINCT tenant_id FROM telemetry_series_month`);
    expect(tenants).toEqual([{ tenant_id: 'acme' }]);
  });
});
