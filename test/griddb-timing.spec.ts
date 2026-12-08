import { ForbiddenException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { RequestScope } from '../src/auth/types/request-scope';
import { GriddbTimingController } from '../src/telemetry/griddb/griddb-timing.controller';
import { GriddbTimingService, TIMING_RUNS } from '../src/telemetry/griddb/griddb-timing.service';
import { createAppDataSource, createTestDataSource, describeDb } from './db';
import { clearReadings, FixtureReading, seedReadings } from './support/memory-griddb';

/**
 * The timing read D65 never had: it must time the device a dashboard would find hardest
 * (the most series this month), report what each read returned so a fast "0 rows" is not
 * mistaken for a fast read, and be Things Alive's alone to call.
 */
describeDb('GridDB read timings', () => {
  let owner: DataSource;
  let app: DataSource;
  let timing: GriddbTimingService;
  const NOW = new Date();
  const MONTH = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), 1));
  // Inside this month and the last 24 hours, whatever day the suite runs on.
  const recent = (minutesAgo: number) => new Date(Math.max(MONTH.getTime(), NOW.getTime() - minutesAgo * 60_000));
  const master: RequestScope = { tenantId: 'things-alive', userId: 'u-master', roles: ['master-admin'], isPlatformRole: true };
  const client: RequestScope = { tenantId: 'acme', userId: 'u-acme', roles: ['admin'], isPlatformRole: false };

  const readings = (tenantId: string, imei: string, signals: string[], n: number): FixtureReading[] =>
    signals.flatMap((signal) => Array.from({ length: n }, (_, i) => ({
      tenantId, imei, signal, value: i, at: new Date(recent(1).getTime() - i * 60_000),
    })));

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    for (const t of ['acme', 'globex']) await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [t]);
    app = await createAppDataSource();
    timing = new GriddbTimingService(app);
  }, 60_000);

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  beforeEach(() => clearReadings(owner));

  it('times the device with the most series this month, and says what each read returned', async () => {
    // Clamped to the month's first minute, so these sit inside both today's window and this month.
    await seedReadings(owner, [
      ...readings('acme', 'IMEI-SMALL', ['a'], 3),
      ...readings('globex', 'IMEI-BIG', ['a', 'b', 'c'], 4),
    ]);
    const report = await timing.measure(NOW);
    expect(report.series).toEqual({ tenantId: 'globex', imei: 'IMEI-BIG', signals: 3 });
    const by = Object.fromEntries(report.timings.map((t) => [t.read, t]));
    expect(Object.keys(by)).toHaveLength(5);
    expect(by['latestPerSignal: every signal'].rows).toBe(3);
    expect(by['read: every signal, last 24 h'].rows).toBeGreaterThan(0);
    for (const t of report.timings) {
      expect(t.ms.min).toBeLessThanOrEqual(t.ms.median);
      expect(t.ms.median).toBeLessThanOrEqual(t.ms.max);
    }
    expect(TIMING_RUNS).toBeGreaterThanOrEqual(3);
  });

  it('reports no series, and times nothing, when no device has readings this month', async () => {
    expect(await timing.measure(NOW)).toEqual({ at: NOW.toISOString(), series: null, timings: [] });
  });

  it('is refused to a customer, and answered for Things Alive', async () => {
    const controller = new GriddbTimingController(timing);
    expect(() => controller.measure(client)).toThrow(ForbiddenException);
    await expect(controller.measure(master)).resolves.toMatchObject({ series: null });
  });
});
