import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AlertService } from '../src/alert/services/alert.service';
import { RequestScope } from '../src/auth/types/request-scope';
import { ClientCatalogEntitlement } from '../src/catalog/entities/client-catalog-entitlement.entity';
import { EquipmentClassProfile } from '../src/catalog/entities/equipment-class-profile.entity';
import { EntitlementService } from '../src/catalog/services/entitlement.service';
import { CopyOnGrantService } from '../src/client-catalog/services/copy-on-grant.service';
import {
  BREACH_TAIL, CADENCE_SECONDS, countDemoRows, DEMO_CLASS, DEMO_MACHINES, DEMO_SOURCE, DEMO_TENANT, imeiOf,
  resetDemo, seedDemo, STALE_AFTER_SECONDS,
} from '../src/database/seeds/seed-demo';
import { KpiEvaluatorService } from '../src/kpi/services/kpi-evaluator.service';
import { KpiEnvelope } from '../src/kpi/types';
import { createApp } from '../src/main';
import { PageService } from '../src/page/page.service';
import { FailureModeRow, ReadinessRow } from '../src/page/page-widgets';
import { SignalBindingService } from '../src/signal-binding/services/signal-binding.service';
import { AvailabilityService } from '../src/utilization/services/availability.service';
import { runTenantSpanning, withTenantId } from '../src/scope/tenant-session';
import { telemetry } from '../src/telemetry/store/telemetry-store.factory';
import { createAppDataSource, createTestDataSource, describeDb, undoMigrationNamed } from './db';
import { memoryGridDb } from './support/memory-griddb';

const MIGRATION = 'SeedOnlyClass1758900000000';
/** A Tuesday, 12:30 in Pune: mid-shift, so "running now" is true for the demo. */
const NOW = new Date('2026-10-06T07:00:00.000Z');
const ENABLED = { SEED_DEMO_ENABLED: 'true' } as NodeJS.ProcessEnv;
const demo: RequestScope = { tenantId: DEMO_TENANT, userId: 'u-demo', roles: ['ceo-manager'], isPlatformRole: false };
const platform: RequestScope = { tenantId: '', userId: 'u-master', roles: ['master-admin'], isPlatformRole: true };
const ref = (externalId: string) => ({ sourceSystem: DEMO_SOURCE, externalId });

/**
 * The demo tenant (task QSEED1). The six machines exist to show six states side by
 * side, so each state is asserted through the producer a tester's screen reads — the
 * evaluator, coverage, the page, alerts, availability — never against the seeder's own
 * description of what it meant to write.
 */
describeDb('seed:demo', () => {
  let owner: DataSource;
  let app: INestApplication;
  let evaluator: KpiEvaluatorService;
  let bindings: SignalBindingService;
  let pages: PageService;
  let alerts: AlertService;
  let availability: AvailabilityService;

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    process.env.AUTH_JWT_SECRET = 'test-secret-seed-demo';
    process.env.AUTH_JWT_ISSUER = 'things-alive-seed-demo-test';
    process.env.AUTH_TENANT_CLAIM = 'client_id';
    process.env.CORS_ORIGINS = 'http://localhost:3000';
    app = await createApp({ database: true });
    await app.init();
    evaluator = app.get(KpiEvaluatorService);
    bindings = app.get(SignalBindingService);
    pages = app.get(PageService);
    alerts = app.get(AlertService);
    availability = app.get(AvailabilityService);
    await seedDemo(owner, { now: NOW, env: ENABLED });
  }, 180_000);

  afterAll(async () => { await app?.close(); await owner?.destroy(); });

  const kpis = async (externalId: string) =>
    new Map((await evaluator.evaluateAll(demo, ref(externalId), NOW)).map((e) => [e.formulaKey, e] as [string, KpiEnvelope]));
  const readiness = async (externalId: string) => {
    const page = await pages.machinePage(demo, ref(externalId), NOW);
    return new Map(((page.widgets.find((w) => w.widgetKey === 'readiness')!.data ?? []) as ReadinessRow[]).map((r) => [r.signal, r]));
  };
  const openAlertsOn = async (externalId: string) =>
    (await alerts.listEvents(demo, { state: ['open', 'acknowledged'] })).filter((e) => e.externalId === externalId);
  const BASELINE_KPIS = ['coolant_vs_baseline', 'hydraulic_vs_baseline'];
  /** Mean of a series KPI's points over its last six hours that have a value. */
  const recentMean = (e: KpiEnvelope) => {
    const points = (e.value as { t: string; v: number | null }[])
      .filter((p) => p.v !== null && new Date(p.t).getTime() > NOW.getTime() - 6 * 3_600_000);
    expect(points.length).toBeGreaterThan(0);
    return points.reduce((sum, p) => sum + (p.v as number), 0) / points.length;
  };

  // ==================================================================== guards
  it('refuses to run, or to reset, without SEED_DEMO_ENABLED=true', async () => {
    await expect(seedDemo(owner, { now: NOW, env: {} })).rejects.toThrow(/SEED_DEMO_ENABLED=true/);
    await expect(resetDemo(owner, { SEED_DEMO_ENABLED: 'yes' })).rejects.toThrow(/SEED_DEMO_ENABLED=true/);
  });

  it('is idempotent: a second run leaves one demo tenant and changes no row', async () => {
    const before = await countDemoRows(owner);
    const again = await seedDemo(owner, { now: NOW, env: ENABLED });
    expect(again.created).toBe(false);
    expect(await countDemoRows(owner)).toEqual(before);
    expect(await owner.query(`SELECT count(*)::int AS n FROM tenant WHERE tenant_id = $1`, [DEMO_TENANT])).toEqual([{ n: 1 }]);
  });

  it('every signal declares the 10-minute cadence, and staleness is six missed readings of it', async () => {
    expect(CADENCE_SECONDS).toBe(600);
    const periods = await owner.query(
      `SELECT DISTINCT expected_period_seconds AS p FROM signal_binding_version WHERE tenant_id = $1`, [DEMO_TENANT],
    );
    expect(periods).toEqual([{ p: CADENCE_SECONDS }]);
    const stale = await owner.query(
      `SELECT DISTINCT stale_after_seconds AS s FROM equipment_class_sensor_requirement WHERE class_slug = $1`, [DEMO_CLASS],
    );
    expect(stale).toEqual([{ s: STALE_AFTER_SECONDS }]);
    expect(STALE_AFTER_SECONDS).toBe(6 * CADENCE_SECONDS);
    // And the telemetry really arrives at that cadence.
    const ats = memoryGridDb().all(DEMO_TENANT)
      .filter((x) => x.imei.endsWith('0100') && x.signal === 'engine_coolant_temperature')
      .map((x) => x.at.getTime()).sort((a, b) => a - b);
    expect(ats.length).toBeGreaterThan(1);
    const gap = Math.max(...ats.slice(1).map((t, i) => t - ats[i])) / 1000;
    expect(gap).toBe(CADENCE_SECONDS);
  });

  // ============================================================ the six states
  it('EX-01 healthy: every KPI ready, every required signal covered, availability high, no alert', async () => {
    const envelopes = await kpis('EX-01');
    expect([...envelopes.values()].filter((e) => e.readiness !== 'ready').map((e) => `${e.formulaKey}: ${e.reason}`)).toEqual([]);
    // Telemetry that looks like telemetry: a flat series would make the baseline's sd
    // zero and this `undefined_result`.
    const z = recentMean(envelopes.get('coolant_vs_baseline')!);
    expect(Number.isFinite(z)).toBe(true);
    // Whether z sits where a healthy machine's should is the next test.
    expect((await bindings.coverage(demo, ref('EX-01'), NOW)).missing).toEqual([]);
    const avail = await availability.forEquipment(demo, ref('EX-01'), { from: new Date(NOW.getTime() - 7 * 86_400_000), to: NOW });
    expect(avail.readiness).toBe('ready');
    expect(avail.availability).toBeGreaterThan(0.8);
    expect(avail.availability).toBeLessThan(1);
    expect(await openAlertsOn('EX-01')).toEqual([]);
  });

  // Was pending against QFIX-BASELINE, with the bound unchanged: the 30-day baseline
  // mixed running and parked hours, so a healthy engine mid-shift read +1.58σ. Over
  // operating periods only it reads 0.23 at this instant.
  it('EX-01 healthy: no daily baseline excursion', async () => {
    const z = recentMean((await kpis('EX-01')).get('coolant_vs_baseline')!);
    expect(Math.abs(z)).toBeLessThan(1.5);
  });

  it('EX-02 trending: ready, coolant well above its own baseline, under the bound, no alert', async () => {
    const trending = await kpis('EX-02');
    const healthy = await kpis('EX-01');
    expect(trending.get('avg_coolant_temp')!.readiness).toBe('ready');
    expect(recentMean(trending.get('coolant_vs_baseline')!)).toBeGreaterThan(recentMean(healthy.get('coolant_vs_baseline')!) + 0.3);
    const coolant = memoryGridDb().all(DEMO_TENANT)
      .filter((x) => x.signal === 'engine_coolant_temperature' && x.imei.endsWith('0200')).map((x) => x.value);
    expect(coolant.length).toBeGreaterThan(0);
    expect(Math.max(...coolant)).toBeLessThan(105);
    expect(await openAlertsOn('EX-02')).toEqual([]);
  });

  it('EX-03 breaching: one open alert from the class rule, and its failure mode reads active', async () => {
    const open = await openAlertsOn('EX-03');
    expect(open.map((e) => [e.severity, e.state])).toEqual([['high', 'open']]);
    const page = await pages.machinePage(demo, ref('EX-03'), NOW);
    const modes = page.widgets.find((w) => w.widgetKey === 'failure_modes')!.data as FailureModeRow[];
    expect(modes.find((f) => f.code === 'COOLANT_OVERHEAT')!.status).toBe('active');
    expect(modes.find((f) => f.code === 'LOW_OIL_PRESSURE')!.status).toBe('clear');
  });

  it('EX-04 gone quiet: stale, not no_readings — it has sixty days of history', async () => {
    const envelopes = await kpis('EX-04');
    expect(envelopes.get('avg_coolant_temp')).toMatchObject({ readiness: 'not_available', reason: 'stale' });
    const rows = await readiness('EX-04');
    expect([...rows.values()].map((r) => r.reason)).toEqual(expect.arrayContaining(['stale']));
    expect([...rows.values()].some((r) => r.reason === 'no_readings')).toBe(false);
  });

  // EX-05 was the demo's newly commissioned machine until 8b90917 gave it ninety days, so
  // that every demo machine shows its baseline KPIs. Its baseline is now as ready as its plain KPIs.
  it('EX-05: ninety days of history, so its baseline KPIs are ready as well as the plain ones', async () => {
    const envelopes = await kpis('EX-05');
    expect(envelopes.get('avg_coolant_temp')!.readiness).toBe('ready');
    for (const key of BASELINE_KPIS) expect(envelopes.get(key)!.readiness).toBe('ready');
  });

  it('EX-06 partly unbound: the two unbound signals and their KPIs read not_configured / unbound, the rest ready', async () => {
    const envelopes = await kpis('EX-06');
    expect(envelopes.get('avg_hydraulic_temp')).toMatchObject({ readiness: 'not_configured', reason: 'unbound' });
    expect(envelopes.get('avg_fuel_level')).toMatchObject({ readiness: 'not_configured', reason: 'unbound' });
    expect(envelopes.get('avg_coolant_temp')!.readiness).toBe('ready');
    const coverage = await bindings.coverage(demo, ref('EX-06'), NOW);
    expect(coverage.missing.map((r) => [r.measurementRole, r.reason]).sort()).toEqual([
      ['fuel_level', 'unbound'], ['hydraulic_oil_temperature', 'unbound'],
    ]);
    const rows = await readiness('EX-06');
    expect(rows.get('hydraulic_oil_temperature')).toMatchObject({ readiness: 'not_configured', reason: 'unbound' });
  });

  it('the six machines show six different things — none of them is a copy of another', async () => {
    const summaries = await Promise.all(DEMO_MACHINES.map(async (m) => JSON.stringify(
      [...(await kpis(m.externalId)).values()].map((e) => [e.formulaKey, e.readiness, e.reason ?? null]),
    ) + (await openAlertsOn(m.externalId)).length));
    // EX-01, EX-02 and EX-03 are all "ready" on every KPI; what sets them apart is the
    // value (drift) and the alert. So distinctness here is of the state signature plus
    // the alert count, with the drift asserted on its own above.
    expect(new Set(summaries).size).toBeGreaterThanOrEqual(4);
  });

  // ============================================== the seed-only class's guards
  it('the class is seed_only, and granting it to a real tenant is refused — by the service and by the database', async () => {
    const [cls] = await owner.query(`SELECT seed_only, status FROM equipment_class_profile WHERE slug = $1`, [DEMO_CLASS]);
    expect(cls).toEqual({ seed_only: true, status: 'published' });

    const entitlements = new EntitlementService(
      owner.getRepository(ClientCatalogEntitlement), owner.getRepository(EquipmentClassProfile), new CopyOnGrantService(owner),
    );
    const previous = process.env.SEED_DEMO_ENABLED;
    delete process.env.SEED_DEMO_ENABLED;
    try {
      await expect(entitlements.grant(platform, 'acme', DEMO_CLASS)).rejects.toThrow(/seed-only class/);
    } finally {
      if (previous !== undefined) process.env.SEED_DEMO_ENABLED = previous;
    }
    // Around the service entirely: the row itself is refused.
    await expect(owner.query(
      `INSERT INTO client_catalog_entitlement (tenant_id, equipment_class_slug, granted_by) VALUES ('acme', $1, 'u')`, [DEMO_CLASS],
    )).rejects.toThrow(/ck_seed_only_grant/);
    expect(await owner.query(`SELECT count(*)::int AS n FROM client_catalog_entitlement WHERE tenant_id = 'acme'`)).toEqual([{ n: 0 }]);
  });

  it('the grant guard holds from a tenant-scoped ta_app session too, not only from platform context', async () => {
    // Tests elsewhere grant as the owner, where every row is visible. A guard that read
    // under the caller's role could pass there and fail open here; it is definer, so it
    // does not depend on what this session can see.
    const app = await createAppDataSource();
    try {
      await expect(withTenantId(app, 'acme', (m) => m.query(
        `INSERT INTO client_catalog_entitlement (tenant_id, equipment_class_slug, granted_by) VALUES ('acme', $1, 'u')`, [DEMO_CLASS],
      ))).rejects.toThrow(/ck_seed_only_grant/);
    } finally {
      await app.destroy();
    }
  });

  it('published seed-only content is deletable by the seeder\'s session only', async () => {
    // Without ta.seed_demo — any other session, any other code path — it is as
    // immutable as library content.
    await expect(owner.query(`DELETE FROM equipment_class_recommendation WHERE class_slug = $1`, [DEMO_CLASS]))
      .rejects.toThrow(/ck_class_content_draft_only/);
    // With it, inside a transaction that is then rolled back: the exemption exists.
    await owner.transaction(async (m) => {
      await m.query(`SELECT set_config('ta.seed_demo', 'on', true)`);
      const result = await m.query(`DELETE FROM equipment_class_recommendation WHERE class_slug = $1`, [DEMO_CLASS]);
      expect(Number(result[1])).toBeGreaterThan(0);
      throw new Error('rollback');
    }).catch((err: Error) => { if (err.message !== 'rollback') throw err; });
    expect(await owner.query(`SELECT count(*)::int AS n FROM equipment_class_recommendation WHERE class_slug = $1`, [DEMO_CLASS]))
      .toEqual([{ n: 3 }]);
  });

  it('published content stays immutable: the seed-only exemption is DELETE only, and only for seed_only', async () => {
    await expect(owner.query(`UPDATE equipment_class_failure_mode SET name = 'x' WHERE class_slug = $1`, [DEMO_CLASS]))
      .rejects.toThrow(/ck_class_content_draft_only/);
    // A published library class: its content still refuses DELETE.
    await owner.query(
      `INSERT INTO equipment_class_profile (slug, version, status, name, expected_signals)
         VALUES ('lib-class', 1, 'published', 'Library class', '[{"signal":"engine_load","unit":"%","required":true}]'::jsonb)`,
    );
    await owner.query(
      `INSERT INTO equipment_class_failure_mode (class_slug, class_version, code, name, symptom, signals)
         VALUES ('lib-class', 1, 'F1', 'Mode', 'Symptom', '{engine_load}')`,
    );
    await expect(owner.query(`DELETE FROM equipment_class_failure_mode WHERE class_slug = 'lib-class'`))
      .rejects.toThrow(/ck_class_content_draft_only/);
  });

  // ===================================================================== reset
  it('reset removes everything it created and nothing else; seeding again works', async () => {
    // Somebody else's data, which must survive.
    await owner.query(
      `INSERT INTO equipment_profile (tenant_id, source_system, external_id, tier, readiness, updated_by, name)
         VALUES ('acme', 'iot-platform-1', 'DG-1', 'standard', '{}'::jsonb, 'u', 'Not the demo')`,
    );

    const imeis = DEMO_MACHINES.map(imeiOf);
    const removed = await resetDemo(owner, ENABLED);
    // Readings are GridDB's (D65). The catalog going is not enough: a reseed's catalog
    // spans the same months and would read the old seed's readings back.
    expect(removed.telemetry_series_month).toBeGreaterThan(0);
    const after = await runTenantSpanning(owner, 'test read', (m) => telemetry.read(
      m, DEMO_TENANT, imeis, ['engine_coolant_temperature', 'engine_running_status'], new Date(0), NOW));
    expect([...after.values()].flat()).toEqual([]);
    expect(memoryGridDb().count(DEMO_TENANT)).toBe(0);
    expect(removed.equipment_class_profile).toBe(1);
    expect(await countDemoRows(owner)).toEqual({});
    expect(await owner.query(`SELECT count(*)::int AS n FROM equipment_profile WHERE tenant_id = 'acme'`)).toEqual([{ n: 1 }]);
    expect(await owner.query(`SELECT count(*)::int AS n FROM equipment_class_profile WHERE slug = 'lib-class'`)).toEqual([{ n: 1 }]);
    // A second reset has nothing to do.
    expect(await resetDemo(owner, ENABLED)).toEqual({});

    const again = await seedDemo(owner, { now: NOW, env: ENABLED });
    expect(again.created).toBe(true);
    expect(again.counts.equipment_profile).toBe(6);
  }, 180_000);

  it('the breach comes from the shift calendar, not the hour the seed ran: seeded at 06:10, it still lands on a running engine', async () => {
    // Wednesday 06:10 in Pune — parked, before the shift. The wall-clock version put
    // 108 °C coolant on a parked engine here (the first Development seed did exactly that).
    const parkedHour = new Date('2026-10-07T00:40:00.000Z');
    await resetDemo(owner, ENABLED);
    await seedDemo(owner, { now: parkedHour, env: ENABLED });
    const ex03 = DEMO_MACHINES.find((m) => m.externalId === 'EX-03')!;
    // Through the store, so only what this seed's catalog points at is read.
    const rows = await runTenantSpanning(owner, 'test read', (m) => telemetry.deviceWindow<{ signal: string; value: number; at: Date }>(
      m, DEMO_TENANT, imeiOf(ex03), new Date(0), parkedHour));
    const running = new Map(rows.filter((x) => x.signal === 'engine_running_status').map((x) => [x.at.getTime(), x.value]));
    const breach = rows.filter((x) => x.signal === 'engine_coolant_temperature' && x.value > 97)
      .map((x) => ({ ts: x.at, value: x.value, running: running.get(x.at.getTime()) }));
    expect(breach.map((b) => Number(b.value))).toEqual(BREACH_TAIL);
    // Every one taken with the engine running, inside Tuesday's shift (08:00–18:00 IST).
    expect(breach.every((b) => Number(b.running) === 1)).toBe(true);
    const ist = (d: Date) => new Date(new Date(d).getTime() + 330 * 60_000);
    expect(breach.every((b) => ist(b.ts).getUTCDay() === 2 && ist(b.ts).getUTCHours() >= 8 && ist(b.ts).getUTCHours() < 18)).toBe(true);
    // And the class rule still fires on it, through the engine.
    expect((await openAlertsOn('EX-03')).map((e) => [e.severity, e.state])).toEqual([['high', 'open']]);
  }, 180_000);

  it('reset refuses to remove a class by that name that is not seed_only', async () => {
    await resetDemo(owner, ENABLED);
    await owner.query(
      `INSERT INTO equipment_class_profile (slug, version, status, name) VALUES ($1, 1, 'draft', 'Imposter')`, [DEMO_CLASS],
    );
    await expect(resetDemo(owner, ENABLED)).rejects.toThrow(/not seed_only/);
    await owner.query(`DELETE FROM equipment_class_profile WHERE slug = $1`, [DEMO_CLASS]);
  }, 120_000);

  // ================================================================= migration
  it(`seeded before it runs (${MIGRATION}): existing classes become seed_only = false`, async () => {
    await undoMigrationNamed(owner, MIGRATION);
    try {
      await owner.query(`INSERT INTO equipment_class_profile (slug, version, status, name) VALUES ('pre-existing', 1, 'draft', 'Old')`);
      await owner.runMigrations({ transaction: 'all' });
      expect(await owner.query(`SELECT seed_only FROM equipment_class_profile WHERE slug = 'pre-existing'`)).toEqual([{ seed_only: false }]);
    } finally {
      await owner.runMigrations({ transaction: 'all' });
    }
  }, 60_000);

  it(`down path (${MIGRATION}): the column, the grant trigger and the exemption are gone`, async () => {
    await undoMigrationNamed(owner, MIGRATION);
    try {
      const [{ n }] = await owner.query(
        `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'equipment_class_profile' AND column_name = 'seed_only'`,
      );
      expect(n).toBe(0);
      expect(await owner.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'trg_seed_only_grant'`)).toEqual([{ n: 0 }]);
      await expect(owner.query(`DELETE FROM equipment_class_failure_mode WHERE class_slug = 'lib-class'`))
        .rejects.toThrow(/ck_class_content_draft_only/);
    } finally {
      await owner.runMigrations({ transaction: 'all' });
    }
  }, 60_000);
});
