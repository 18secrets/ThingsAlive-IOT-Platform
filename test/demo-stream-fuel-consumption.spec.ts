import { DataSource } from 'typeorm';
import { CADENCE_SECONDS, DEMO_MACHINES, DEMO_TENANT, imeiOf, running, seedDemo, topUpDemo } from '../src/database/seeds/seed-demo';
import { createTestDataSource, describeDb } from './db';
import { memoryGridDb, seedReadings } from './support/memory-griddb';

/** A Tuesday, 12:30 in Pune — the seed's own test clock. */
const SEEDED = new Date('2026-10-06T07:00:00.000Z');
const LATER = new Date(SEEDED.getTime() + 3 * 3_600_000);
/** Where the other stream stopped: a day before the seed clock. */
const STOPPED = new Date(SEEDED.getTime() - 86_400_000);
const ENABLED = { SEED_DEMO_ENABLED: 'true' } as NodeJS.ProcessEnv;
const STEP = CADENCE_SECONDS * 1000;
const imei = (externalId: string) => imeiOf(DEMO_MACHINES.find((m) => m.externalId === externalId)!);

/**
 * On dev, fuel_consumption arrived from a laptop's cron stream, and when that stopped on
 * 23 Oct every demo machine's OEE read "readings are stale" with the rest of its signals
 * fresh. The top-up now carries on a fuel rate a machine already reports, from its own
 * last reading; a machine that never reported one is left without.
 */
describeDb('seed:demo top-up continues fuel_consumption', () => {
  let owner: DataSource;

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await seedDemo(owner, { now: SEEDED, env: ENABLED });
    // The other stream's last fuel rate on EX-01, as dev had it.
    await seedReadings(owner, [
      { tenantId: DEMO_TENANT, imei: imei('EX-01'), signal: 'fuel_consumption', value: 12.9, unit: 'L/h', at: STOPPED, source: 'simulated' },
    ]);
  }, 180_000);

  afterAll(async () => { await owner?.destroy(); });

  // Oldest first: `all()` orders each series by time.
  const fuel = async (externalId: string): Promise<{ at: Date; value: number }[]> => memoryGridDb().all(DEMO_TENANT)
    .filter((r) => r.imei === imei(externalId) && r.signal === 'fuel_consumption')
    .map((r) => ({ at: r.at, value: r.value }));

  it('two top-ups fired together both settle, and the gap from its last fuel reading to now is filled once', async () => {
    const results = await Promise.allSettled([
      topUpDemo(owner, { now: LATER, env: ENABLED }),
      topUpDemo(owner, { now: LATER, env: ENABLED }),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const rows = await fuel('EX-01');
    expect(rows).toHaveLength((LATER.getTime() - STOPPED.getTime()) / STEP + 1);
    rows.forEach((r, i) => expect(r.at.getTime()).toBe(STOPPED.getTime() + i * STEP));
  });

  it('a rate while the engine runs, zero while it is stopped', async () => {
    for (const r of (await fuel('EX-01')).slice(1)) {
      if (running(r.at.getTime())) {
        expect(r.value).toBeGreaterThanOrEqual(12.4);
        expect(r.value).toBeLessThan(13.9);
      } else {
        expect(r.value).toBe(0);
      }
    }
  });

  it('a machine that never reported a fuel rate is not given one', async () => {
    expect(await fuel('EX-02')).toEqual([]);
  });
});
