import { DataSource } from 'typeorm';
import { RequestScope } from '../src/auth/types/request-scope';
import { compileFormula } from '../src/catalog/formula/formula-compiler';
import { ClientEquipmentClass } from '../src/client-catalog/entities/client-equipment-class.entity';
import { ClientFormula } from '../src/client-catalog/entities/client-formula.entity';
import { EquipmentProfile } from '../src/equipment/equipment-profile.entity';
import { KpiEvaluatorService } from '../src/kpi/services/kpi-evaluator.service';
import { runTenantSpanning, withTenantId } from '../src/scope/tenant-session';
import { EquipmentShift } from '../src/shift/entities/equipment-shift.entity';
import { SignalBindingVersion } from '../src/signal-binding/entities/signal-binding-version.entity';
import { SignalBindingService } from '../src/signal-binding/services/signal-binding.service';
import { setTelemetryStoreForTests, TelemetryBackend } from '../src/telemetry/store/telemetry-store.factory';
import { OeeService } from '../src/utilization/services/oee.service';
import { createAppDataSource, createTestDataSource, describeDb } from './db';
import { memoryGridDb, seedReadings } from './support/memory-griddb';

/**
 * D67 step 2: a KPI and an OEE wait on GridDB with no session idle in a transaction.
 *
 * The KPI evaluator used to run a machine's whole batch in one transaction: settings,
 * readings, more settings, more readings, all while the connection sat idle every time
 * GridDB was asked. These hold GridDB still in the middle of the real entry points and
 * look at Postgres. The proposal flow's `evaluateCandidate` still runs inside its
 * caller's transaction (a later D67 step); the last test shows it still does, which is
 * also what shows the measurement can see one.
 */
describeDb('D67 step 2: KPI and OEE reads hold no transaction while GridDB answers', () => {
  let owner: DataSource;
  let app: DataSource;
  let kpis: KpiEvaluatorService;
  let oee: OeeService;

  const SRC = 'iot-platform-1';
  const scope: RequestScope = { tenantId: 'acme', userId: 'u-acme', roles: ['admin'], isPlatformRole: false };
  const NOW = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 2, 12));
  const HOUR = 3_600_000;
  const MINUTE = 60_000;
  const compiled = compileFormula({
    formulaKey: 'avg_coolant', expression: 'avg(coolant_temp_c)', classSlug: 'dg',
    expectedSignals: [{ signal: 'coolant_temp_c', unit: 'degC' }],
  });

  /** Holds the next GridDB window read until `release`; every read after that passes. */
  let held: { reached: Promise<void>; release: () => void } | null = null;
  let arrive: () => void = () => undefined;
  let released: Promise<void> = Promise.resolve();
  const hold = () => {
    let release!: () => void;
    released = new Promise<void>((r) => { release = r; });
    const reached = new Promise<void>((r) => { arrive = r; });
    held = { reached, release };
  };
  const idleInTransaction = async (): Promise<number> => (await owner.query(
    `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
  ))[0].n;

  const binding = (externalId: string, signal: string, imei: string, expectedPeriodSeconds = 300) => ({
    tenantId: 'acme', sourceSystem: SRC, externalId, signalKey: signal, measurementRole: signal, componentId: '',
    origin: 'physical' as const, imei, channel: 'ch1', sensorInstanceId: null, canonicalUnit: 'x', sourceUnit: null,
    validFrom: new Date('2026-01-01'), validTo: null, expectedPeriodSeconds, isPrimary: true,
    status: 'active' as const, discoveredFrom: null, discoveredBy: 'manual' as const, approvedBy: 'u', approvedAt: NOW,
  });

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    app = await createAppDataSource();
    kpis = new KpiEvaluatorService(app, new SignalBindingService(app));
    oee = new OeeService(app);

    const gd = memoryGridDb();
    setTelemetryStoreForTests(new Proxy(gd, {
      get(target, prop, receiver) {
        if (prop === 'window') {
          return async (...args: Parameters<typeof gd.window>) => {
            if (held) { arrive(); await released; }
            return target.window(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as TelemetryBackend);

    await runTenantSpanning(owner, 'test fixture', async (m) => {
      await m.getRepository(ClientEquipmentClass).save({
        tenantId: 'acme', slug: 'dg', name: 'DG', description: null, category: 'power', expectedSignals: [],
        failureModes: [], defaultThresholds: {}, templateSlug: 'dg', templateVersion: 1, templateChecksum: 'c',
        copiedAt: NOW, status: 'active', updatedBy: 'u',
      });
      await m.getRepository(ClientFormula).save({
        tenantId: 'acme', clientEquipmentClassSlug: 'dg', formulaKey: 'avg_coolant', kind: 'empirical',
        expression: 'avg(coolant_temp_c)', compiledPlan: compiled.plan as any, compiledAt: NOW, // eslint-disable-line @typescript-eslint/no-explicit-any
        compilerVersion: compiled.compilerVersion, resultUnit: compiled.resultUnit, requiredSignals: compiled.requiredSignals,
        requiredParameters: [], bindings: [], resultKind: compiled.resultKind, displayUnit: null, displayFormat: 'number:1',
        targetValue: null, targetMin: null, targetMax: null, targetDirection: 'none', comparisonBasis: 'none',
        aggregationWindow: '24h', chartType: 'none', templateVersion: 1, copiedAt: NOW, status: 'active', updatedBy: 'u',
      } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
      for (const [externalId, cls] of [['DG-1', 'dg'], ['EX-1', null]] as const) {
        await m.getRepository(EquipmentProfile).save({
          tenantId: 'acme', sourceSystem: SRC, externalId, equipmentClassSlug: cls, classVersion: cls ? 1 : null,
          tier: 'standard', commissionedAt: null, serviceIntervalHours: null, readiness: {}, updatedBy: 'u',
        } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
      }
      await m.getRepository(SignalBindingVersion).save([
        // Twelve hours between readings: two readings cover the KPI's 24-hour window.
        binding('DG-1', 'coolant_temp_c', 'IMEI-K', 12 * 3_600),
        binding('EX-1', 'engine_running_status', 'IMEI-X'),
      ]);
      await m.getRepository(EquipmentShift).save({
        tenantId: 'acme', sourceSystem: SRC, externalId: 'EX-1', name: 'All day', startMinute: 0, endMinute: 24 * 60,
        days: [0, 1, 2, 3, 4, 5, 6] as any, timeZone: 'UTC', status: 'active', // eslint-disable-line @typescript-eslint/no-explicit-any
        scoredThrough: null, arrivalsThrough: null, createdBy: 'u', updatedBy: 'u',
      });
    });
    await seedReadings(app, [
      // Five minutes old: inside the default fifteen-minute staleness limit, so the KPI is ready.
      { tenantId: 'acme', imei: 'IMEI-K', signal: 'coolant_temp_c', value: 80, at: new Date(NOW.getTime() - 5 * MINUTE) },
      { tenantId: 'acme', imei: 'IMEI-K', signal: 'coolant_temp_c', value: 90, at: new Date(NOW.getTime() - 2 * HOUR) },
      { tenantId: 'acme', imei: 'IMEI-X', signal: 'engine_running_status', value: 1, at: new Date(NOW.getTime() - HOUR) },
    ]);
  }, 30_000);

  afterEach(() => {
    held?.release();
    held = null;
  });

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  it('a machine\'s KPIs: nothing open while GridDB has not answered, and the value is the same', async () => {
    hold();
    const evaluating = kpis.evaluateAll(scope, { sourceSystem: SRC, externalId: 'DG-1' }, NOW);
    await held!.reached;
    expect(await idleInTransaction()).toBe(0);
    held!.release();
    const [envelope] = await evaluating;
        expect(envelope).toMatchObject({ formulaKey: 'avg_coolant', readiness: 'ready', value: 85 });
  });

  it('a machine\'s OEE: nothing open while GridDB has not answered', async () => {
    hold();
    const measuring = oee.forEquipment(scope, { sourceSystem: SRC, externalId: 'EX-1' }, 'day', NOW, NOW);
    await held!.reached;
    expect(await idleInTransaction()).toBe(0);
    held!.release();
    const result = await measuring;
    expect(result.availability.scheduledMinutes).toBeGreaterThan(0);
  });

  it('a proposal\'s candidate KPI, still inside its caller\'s transaction, still holds it (a later step)', async () => {
    const candidate = (await owner.getRepository(ClientFormula).findOneByOrFail({ formulaKey: 'avg_coolant' }));
    hold();
    const evaluating = withTenantId(app, 'acme', (m) =>
      kpis.evaluateCandidate(m, 'acme', { sourceSystem: SRC, externalId: 'DG-1' }, candidate, NOW));
    await held!.reached;
    expect(await idleInTransaction()).toBe(1);
    held!.release();
    expect((await evaluating).value).toBe(85);
  });
});
