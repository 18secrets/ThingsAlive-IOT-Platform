import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { AlertEvent } from '../src/alert/entities/alert-event.entity';
import { Severity } from '../src/common/severity';
import { withTenantId } from '../src/scope/tenant-session';
import { VaniBreaker } from '../src/vani/vani-breaker';
import { VaniResponse, VaniTransport } from '../src/vani/vani-client';
import { vaniDemoTenants, vaniPredictionSources } from '../src/vani/vani-demo';
import { queueVaniPredictionCalls } from '../src/vani/vani-prediction-queue';
import { queueVaniCalls } from '../src/vani/vani-queue';
import { speakablePredictions, VaniSnapshotPusher } from '../src/vani/vani-snapshot';
import { createAppDataSource, createTestDataSource, describeDb } from './db';

/**
 * A demo tenant's replayed predictions reach what Vani is told (`src/vani/vani-demo.ts`).
 *
 * The demo tenant runs on simulated readings, so all it has is replays, and a replay is
 * history everywhere else. The rules worth proving are both edges: a tenant named in
 * `VANI_DEMO_TENANTS` has its predictions in the account review and the health card; any
 * other tenant does not, setting or no setting; and a replay still never rings a phone,
 * on a demo tenant or not — the exception is for what Vani says when asked, not for when
 * it calls.
 */
class ScriptedVani implements VaniTransport {
  configured = true;
  sent: { path: string; body: any }[] = [];
  async post(path: string, body: any): Promise<VaniResponse> {
    this.sent.push({ path, body });
    return { status: 200, body: { ok: true } };
  }
}

describe('vani demo tenants: the setting', () => {
  it('reads a comma-separated list, ignoring blanks and spaces', () => {
    expect([...vaniDemoTenants({ VANI_DEMO_TENANTS: ' demo-construction , ,other ' })])
      .toEqual(['demo-construction', 'other']);
    expect(vaniDemoTenants({}).size).toBe(0);
  });

  it('widens to replayed only for a tenant it names', () => {
    const env = { VANI_DEMO_TENANTS: 'demo-construction' };
    expect(vaniPredictionSources('demo-construction', env)).toEqual(['live', 'replayed']);
    expect(vaniPredictionSources('motors', env)).toEqual(['live']);
    expect(vaniPredictionSources('demo-construction', {})).toEqual(['live']);
  });
});

describeDb('vani demo tenants: what Vani is told', () => {
  let owner: DataSource;
  let app: DataSource;

  const SRC = 'seed-demo';
  const NOW = new Date();
  const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
  const DEMO = { VANI_DEMO_TENANTS: 'demo-co' };

  const machine = (tenant: string, ext: string) => owner.query(
    `INSERT INTO equipment_profile (tenant_id, source_system, external_id, name, origin, status, tier, readiness)
       VALUES ($1, $2, $3, $3, 'client', 'active', 'basic', '{}'::jsonb)`, [tenant, SRC, ext]);
  const onboard = async (tenant: string, imei: string, ext: string) => {
    await owner.query(
      `INSERT INTO device_inventory (imei, tenant_id, state, equipment_external_id, claimed_at)
         VALUES ($1, $2, 'assigned', $3, $4)`, [imei, tenant, ext, ago(100)]);
    await owner.query(
      `INSERT INTO device_link_health
         (tenant_id, imei, source_system, external_id, local_date, window_start, window_end, state, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'healthy', 'd')`,
      [tenant, imei, SRC, ext, ago(1).toISOString().slice(0, 10), ago(9), ago(1)]);
  };
  const replayed = (tenant: string, ext: string, slug = 'coolant-drift') => owner.query(
    `INSERT INTO prediction (tenant_id, source_system, external_id, client_scenario_slug, severity, risk_score, confidence,
                             window_days, occurred_at, source)
       VALUES ($1, $2, $3, $4, 'high', 80, 'full', 7, $5, 'replayed')`, [tenant, SRC, ext, slug, ago(2)]);
  const linkVani = async (tenant: string, account: string) => {
    await owner.query(`INSERT INTO vani_account_link (tenant_id, vani_account_id) VALUES ($1, $2)`, [tenant, account]);
    await owner.query(
      `INSERT INTO vani_machine_link (tenant_id, source_system, external_id, machine_id, spoken_name)
         VALUES ($1, $2, 'EX-01', 'ex-01', 'Excavator EX-01')`, [tenant, SRC]);
  };
  const pushed = async (env: NodeJS.ProcessEnv) => {
    const vani = new ScriptedVani();
    await new VaniSnapshotPusher(app, vani, new VaniBreaker(), { ...env, VANI_SNAPSHOT_DETAIL: 'true' }).pass(NOW);
    return vani.sent;
  };

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    app = await createAppDataSource();
    for (const t of ['demo-co', 'real-co']) {
      await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [t]);
      await machine(t, 'EX-01');
    }
  }, 60_000);

  afterAll(async () => {
    delete process.env.VANI_DEMO_TENANTS;
    await app?.destroy(); await owner?.destroy();
  });

  beforeEach(async () => {
    delete process.env.VANI_DEMO_TENANTS;
    for (const t of ['vani_call', 'vani_machine_link', 'vani_account_link', 'alert_event', 'prediction',
      'device_link_health', 'device_inventory']) {
      await owner.query(`DELETE FROM "${t}"`);
    }
    for (const [t, imei] of [['demo-co', 'L-DEMO'], ['real-co', 'L-REAL']]) {
      await onboard(t, imei, 'EX-01');
      await replayed(t, 'EX-01');
    }
  });

  it('puts a demo tenant\'s replayed prediction in the account review and its health card', async () => {
    await linkVani('demo-co', 'demo-01');
    const [sent] = await pushed(DEMO);
    const [m] = sent.body.machines;
    expect(m.open_predictions).toEqual([
      expect.objectContaining({ scenario: 'coolant drift', severity: 'high', risk_score: 80, confidence: 'full' }),
    ]);
    expect(m.health_card_summary).toContain('a prediction showing rising risk');
  });

  it('leaves it out without the setting, exactly as before', async () => {
    await linkVani('demo-co', 'demo-01');
    const [sent] = await pushed({});
    const [m] = sent.body.machines;
    expect(m.open_predictions).toEqual([]);
    expect(m.health_card_summary).not.toContain('prediction');
  });

  it('leaves it out for a tenant the setting does not name', async () => {
    await linkVani('real-co', 'real-01');
    const [sent] = await pushed(DEMO);
    const [m] = sent.body.machines;
    expect(m.open_predictions).toEqual([]);
    expect(m.health_card_summary).not.toContain('prediction');
  });

  it('counts it in the health card on a call about a demo tenant\'s alert', async () => {
    process.env.VANI_DEMO_TENANTS = 'demo-co';
    await linkVani('demo-co', 'demo-01');
    const [{ id }] = await owner.query(
      `INSERT INTO alert_event (tenant_id, rule_id, rule_name, source_system, external_id, severity, summary, evidence,
                               state, fired_at)
         VALUES ('demo-co', gen_random_uuid(), 'Coolant hot', $1, 'EX-01', 'high', 's', '{}'::jsonb, 'open', now())
       RETURNING id`, [SRC]);
    const a = await owner.getRepository(AlertEvent).findOneByOrFail({ id });
    await withTenantId(app, 'demo-co', (m) => queueVaniCalls(m, 'demo-co', [a]));
    const [row] = await owner.query(`SELECT request FROM vani_call WHERE alert_event_id = $1`, [id]);
    expect(row.request.context.health_card).toContain('a prediction showing rising risk');
  });

  // A demo fleet spends most days at low risk; a caller asking about predictions should
  // still hear the machine's top score, said as what it is.
  describe('a quiet demo machine', () => {
    const quiet = (tenant: string, slug: string, risk: number, confidence = 'full') => owner.query(
      `INSERT INTO prediction (tenant_id, source_system, external_id, client_scenario_slug, severity, risk_score, confidence,
                               window_days, occurred_at, source)
         VALUES ($1, $2, 'EX-01', $3, 'none', $4, $5, 7, $6, 'replayed')`, [tenant, SRC, slug, risk, confidence, ago(1)]);

    beforeEach(async () => { await owner.query(`DELETE FROM "prediction"`); });

    it('gets its single highest score when nothing is elevated', async () => {
      await quiet('demo-co', 'fuel-burn', 11);
      await quiet('demo-co', 'oil-pressure', 34);
      await quiet('demo-co', 'engine-stress', 90, 'none');  // read from nothing: never said
      await linkVani('demo-co', 'demo-01');
      const [m] = (await pushed(DEMO))[0].body.machines;
      expect(m.open_predictions).toEqual([
        expect.objectContaining({ scenario: 'oil pressure', severity: 'none', risk_score: 34 }),
      ]);
    });

    it('gets only the elevated ones when there are any', async () => {
      await quiet('demo-co', 'fuel-burn', 40);
      await replayed('demo-co', 'EX-01', 'coolant-drift');
      await linkVani('demo-co', 'demo-01');
      const [m] = (await pushed(DEMO))[0].body.machines;
      expect(m.open_predictions.map((p: { scenario: string }) => p.scenario)).toEqual(['coolant drift']);
    });

    it('gets nothing quiet on a tenant the setting does not name', async () => {
      await quiet('real-co', 'fuel-burn', 40);
      await linkVani('real-co', 'real-01');
      const [m] = (await pushed(DEMO))[0].body.machines;
      expect(m.open_predictions).toEqual([]);
    });

    it('gets every scenario\'s score, quiet or not, so any one can be asked about', async () => {
      await quiet('demo-co', 'fuel-burn', 11);
      await quiet('demo-co', 'oil-pressure', 34);
      await quiet('demo-co', 'engine-stress', 90, 'none');  // read from nothing: never said
      await replayed('demo-co', 'EX-01', 'coolant-drift');
      await linkVani('demo-co', 'demo-01');
      const [m] = (await pushed(DEMO))[0].body.machines;
      expect(m.prediction_scores).toEqual([
        { scenario: 'coolant drift', severity: 'high', risk_score: 80, confidence: 'full' },
        { scenario: 'fuel burn', severity: 'none', risk_score: 11, confidence: 'full' },
        { scenario: 'oil pressure', severity: 'none', risk_score: 34, confidence: 'full' },
      ]);
    });

    it('sends no score list at all for a tenant the setting does not name', async () => {
      await quiet('real-co', 'fuel-burn', 40);
      await linkVani('real-co', 'real-01');
      const [m] = (await pushed(DEMO))[0].body.machines;
      expect(m).not.toHaveProperty('prediction_scores');
    });

    it('picks without a database too', () => {
      const rows = [{ severity: 'none', risk_score: 5 }, { severity: 'low', risk_score: 20 }];
      expect(speakablePredictions(rows, true)).toEqual([{ severity: 'low', risk_score: 20 }]);
      expect(speakablePredictions(rows, false)).toEqual(rows);
      expect(speakablePredictions([], true)).toEqual([]);
    });
  });

  it('still never rings a phone about a replay, on a demo tenant', async () => {
    process.env.VANI_DEMO_TENANTS = 'demo-co';
    await linkVani('demo-co', 'demo-01');
    const queued = await queueVaniPredictionCalls(app,
      { tenantId: 'demo-co', sourceSystem: SRC, externalId: 'EX-01', localDate: '2026-12-14' },
      [{ id: randomUUID(), clientScenarioSlug: 'coolant-drift', severity: Severity.Critical, confidence: 'full',
        source: 'replayed', riskScore: 90, abnormalCount: 2, occurredAt: ago(1) }]);
    expect(queued).toBe(0);
    expect(await owner.query(`SELECT 1 FROM vani_call`)).toEqual([]);
  });
});
