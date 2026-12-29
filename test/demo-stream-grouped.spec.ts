import { DataSource } from 'typeorm';
import { CADENCE_SECONDS, DEMO_TENANT, seedDemo, topUpDemo } from '../src/database/seeds/seed-demo';
import { GriddbTelemetryStore } from '../src/telemetry/store/griddb-telemetry-store';
import { createTestDataSource, describeDb } from './db';
import { memoryGridDb } from './support/memory-griddb';

const SEEDED = new Date('2026-10-06T07:00:00.000Z');
const LATER = new Date(SEEDED.getTime() + 3_600_000);
const ENABLED = { SEED_DEMO_ENABLED: 'true' } as NodeJS.ProcessEnv;

/**
 * With GridDB in another region every write is several trips there (D69). A round that
 * wrote signal by signal took minutes, and the machines read minutes behind.
 */
describeDb('the demo top-up writes a machine at a time', () => {
  let owner: DataSource;

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await owner.runMigrations({ transaction: 'all' });
    await seedDemo(owner, { now: SEEDED, env: ENABLED });
  }, 180_000);
  afterAll(async () => { jest.restoreAllMocks(); await owner?.destroy(); });

  it('one write per machine that is reporting, holding every reading of the round', async () => {
    // On the class: `telemetry` is a proxy that hands out a bound copy, so a spy on it is never seen.
    const insert = jest.spyOn(GriddbTelemetryStore.prototype, 'insertReadings');
    const { written } = await topUpDemo(owner, { now: LATER, env: ENABLED });
    const batches = insert.mock.calls.map(([, rows]) => rows);
    expect(batches).toHaveLength(Object.keys(written).length);
    for (const rows of batches) expect(new Set(rows.map((r) => r.imei)).size).toBe(1);
    const ticks = 3600 / CADENCE_SECONDS;
    expect(Object.values(written)).toEqual(Array(5).fill(ticks * 6));
    expect(memoryGridDb().all(DEMO_TENANT).filter((r) => r.at > SEEDED)).toHaveLength(ticks * 6 * 5);
  });
});
