import { PredictionSource } from '../prediction/entities/prediction.entity';

/**
 * Tenants whose replayed predictions Vani treats as the machine now, from
 * `VANI_DEMO_TENANTS` (comma-separated tenant ids).
 *
 * A demo tenant runs on simulated readings (`seed-demo.ts`), so every prediction scored
 * from them is `replayed`, and everywhere else a replay is history, never news. For the
 * one tenant a sales demo is run on, that rule would leave Vani with nothing to say when
 * asked: no predictions in the account review, none in the health card. Named one
 * tenant at a time, by setting, so a real customer's tenant can never pick this up by a
 * naming convention or a seed that ran in the wrong place.
 *
 * What Vani is told only — it does not widen which predictions place a call
 * (`worthACall` still wants a live one): the demo is a customer phoning in and asking,
 * and a phone ringing on simulated readings was not asked for.
 */
export function vaniDemoTenants(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set((env.VANI_DEMO_TENANTS ?? '').split(',').map((t) => t.trim()).filter(Boolean));
}

/** The prediction sources Vani may speak from for this tenant. */
export function vaniPredictionSources(tenantId: string, env: NodeJS.ProcessEnv = process.env): PredictionSource[] {
  return vaniDemoTenants(env).has(tenantId) ? ['live', 'replayed'] : ['live'];
}
