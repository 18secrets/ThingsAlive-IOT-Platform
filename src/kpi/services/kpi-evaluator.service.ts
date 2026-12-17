import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { RequestScope } from '../../auth/types/request-scope';
import {
  alertExcludedRanges, ExcludedRange, OperatingGate, openWorkOrderExcludedRanges, Reading,
} from '../../catalog/formula/baseline-operators';
import { ExecContext, lookupExecutor } from '../../catalog/formula/executor-registry';
import { ArgKind, lookupOperator } from '../../catalog/formula/operator-registry';
import { EquipmentClassSensorRequirement } from '../../catalog/entities/equipment-class-sensor-requirement.entity';
import { ClientEquipmentClass } from '../../client-catalog/entities/client-equipment-class.entity';
import { ClientFormula } from '../../client-catalog/entities/client-formula.entity';
import { EquipmentProfile } from '../../equipment/equipment-profile.entity';
import { Plant } from '../../equipment/entities/plant.entity';
import { SiteBoundary } from '../../catalog/formula/geofence';
import { GeofenceZone } from '../../geofence/entities/geofence-zone.entity';
import { zoneAppliesTo } from '../../geofence/geofence.service';
import { ZoneShape } from '../../geofence/geometry';
import { chainForEquipment, resolveParameters } from '../../parameters/services/parameter-resolution';
import { withTenantSession } from '../../scope/tenant-session';
import { TenantReads, tenantReads, withinTransaction } from '../../telemetry/store/scoped-telemetry';
import { BindingSegment, bindingSegments, overlapping, SignalBindingService } from '../../signal-binding/services/signal-binding.service';
import { classifyFreshness, DEFAULT_STALE_AFTER_SECONDS, resolveStaleAfterSeconds } from '../../signal-binding/services/signal-freshness';
import { WorkOrder } from '../../work/entities/work-order.entity';
import { Coverage, EquipmentRef, KpiEnvelope, Readiness, Reason, SeriesPoint } from '../types';
import { BucketAggregate, TelemetrySegment } from '../../telemetry/store/telemetry-store';
import { loadOperatingGate, loadOperatingGateWith } from './operating-gate';
import { EquipmentShift } from '../../shift/entities/equipment-shift.entity';
import { scheduledIntervals } from '../../utilization/services/availability';
import { MAX_BUCKETS_OVERRIDE, pickBucketSeconds } from './bucketing';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** D29's §4: below this ratio of expected-to-actual readings, a KPI is not
 * trustworthy enough to show a number for. Named rather than left as a literal
 * so the next person reading a diff sees it change on purpose. */
export const MIN_COVERAGE_RATIO = 0.5;

/** Fallback only — `signal_binding_version.expected_period_seconds` (Q08S s1,
 * never read anywhere before this) is the real declared cadence when a binding
 * sets it. This is what `coverage.expected` falls back to for a bound signal
 * that never set one. */
export const DEFAULT_EXPECTED_INTERVAL_SECONDS = 300;

interface Window { from: Date; to: Date }

type SignalStatus =
  | { ok: true; series: Reading[]; expectedPeriodSeconds: number | null }
  | { ok: false; readiness: Readiness; reason?: Reason };

interface PlanEvalContext {
  window: Window;
  signals: Map<string, SignalStatus>;
  /** Numeric client parameters for this machine, resolved once per batch at the
   * window's end (task QPARAM1 §4a). A name absent here has no value at any scope. */
  parameters: Map<string, number>;
  /** The machine's site boundary (task QGEO1); null when it has no site or the site
   * is unfenced. */
  siteBoundary: SiteBoundary | null;
  /** The machine's enabled geofence zones by code (task QGEO2). */
  zones: Map<string, ZoneShape>;
  /** The machine's model's duty curve (D58), or null: no model, or a model without one. */
  dutyCurve: number[][] | null;
  siblings: Map<string, { plan: unknown }>;
  /** Per-signal (task QCE2.1 §5) — a rule on oil pressure must not dirty a
   * coolant-temperature baseline. Work-order ranges are machine-wide (no
   * `signal` column on `work_order`) and already merged into every entry here;
   * alert ranges are signal-specific and only merged into their own signal's. */
  excludedRangesBySignal: Map<string, ExcludedRange[]>;
  /** When this machine was operating, over the whole read window (task QFIX-BASELINE).
   * Only built when a target uses a baseline operator. */
  operating?: OperatingGate;
}

type EvalResult =
  | { ok: true; value: number }
  | { ok: false; readiness: Readiness; reason?: Reason };

/**
 * Executes a `compiled_plan` over the telemetry store and returns an envelope,
 * always (task QCE2). Never `eval`, never `new Function` — the plan is data,
 * walked node by node, same discipline as the compiler that produced it.
 */
@Injectable()
export class KpiEvaluatorService {
  constructor(
    private readonly ds: DataSource,
    private readonly signalBindings: SignalBindingService,
  ) {}

  async evaluateAll(scope: RequestScope, equipment: EquipmentRef, at: Date = new Date()): Promise<KpiEnvelope[]> {
    // D67: short transactions for the database work, none while telemetry is read.
    const reads = tenantReads(this.ds, scope.tenantId);
    const { formulas, profile } = await reads.run((m) => this.loadFormulas(m, scope.tenantId, equipment));
    if (!formulas.length) return [];
    return this.evaluateBatch(reads, scope.tenantId, equipment, profile, formulas, formulas, at);
  }

  async evaluateOne(
    scope: RequestScope, equipment: EquipmentRef, formulaKey: string,
    at: Date = new Date(), explicitWindow?: Window,
  ): Promise<KpiEnvelope> {
    const reads = tenantReads(this.ds, scope.tenantId);
    const { formulas, profile } = await reads.run((m) => this.loadFormulas(m, scope.tenantId, equipment));
    const target = formulas.find((f) => f.formulaKey === formulaKey);
    if (!target) throw new NotFoundException(`No KPI "${formulaKey}" on this equipment's class.`);
    const [envelope] = await this.evaluateBatch(
      reads, scope.tenantId, equipment, profile, formulas, [target], at, explicitWindow,
    );
    return envelope;
  }

  /**
   * Several of one machine's KPIs in one pass (task QTX1) — what a site page needs from
   * each machine, without evaluating formulas no widget shows or one session per key.
   * A key the machine's class does not declare is simply absent from the result.
   */
  async evaluateKeys(
    scope: RequestScope, equipment: EquipmentRef, formulaKeys: string[], at: Date = new Date(),
  ): Promise<Map<string, KpiEnvelope>> {
    const reads = tenantReads(this.ds, scope.tenantId);
    const { formulas, profile } = await reads.run((m) => this.loadFormulas(m, scope.tenantId, equipment));
    const wanted = new Set(formulaKeys);
    const targets = formulas.filter((f) => wanted.has(f.formulaKey));
    if (!targets.length) return new Map();
    const envelopes = await this.evaluateBatch(reads, scope.tenantId, equipment, profile, formulas, targets, at);
    return new Map(envelopes.map((e) => [e.formulaKey, e]));
  }

  /** The operating periods a baseline on this machine learns from (task QFIX-BASELINE).
   * Public so the claim that it agrees with Availability can be checked, not assumed. */
  async operatingPeriods(scope: RequestScope, equipment: EquipmentRef, from: Date, to: Date): Promise<OperatingGate> {
    return loadOperatingGateWith(tenantReads(this.ds, scope.tenantId), scope.tenantId, equipment, from, to);
  }

  /**
   * Evaluate a candidate formula once, read-only, for informational gate feedback (task QGEN2).
   * Not a live formula; attaches to gate_detail so an approver sees unbound/stale before approval.
   */
  async evaluateCandidate(
    m: EntityManager,
    tenantId: string,
    equipment: EquipmentRef,
    candidate: ClientFormula,
    at: Date = new Date(),
  ): Promise<KpiEnvelope> {
    const { formulas, profile } = await this.loadFormulas(m, tenantId, equipment);
    const siblings = formulas.filter((f) => f.formulaKey !== candidate.formulaKey);
    siblings.push(candidate);
    // Inside the caller's transaction still: the proposal flow holds one (a later D67 step).
    const [envelope] = await this.evaluateBatch(withinTransaction(m, tenantId), tenantId, equipment, profile, siblings, [candidate], at);
    return envelope;
  }

  /** Each active formula's `display_format`, by key, for the routes that show its value. */
  async displayFormats(scope: RequestScope, equipment: EquipmentRef): Promise<Map<string, string>> {
    return withTenantSession(this.ds, scope, async (m) => {
      const { formulas } = await this.loadFormulas(m, scope.tenantId, equipment);
      return new Map(formulas.map((f) => [f.formulaKey, f.displayFormat]));
    });
  }

  private async loadFormulas(
    m: EntityManager, tenantId: string, equipment: EquipmentRef,
  ): Promise<{ formulas: ClientFormula[]; profile: EquipmentProfile }> {
    const profile = await m.getRepository(EquipmentProfile).findOne({
      where: { tenantId, sourceSystem: equipment.sourceSystem, externalId: equipment.externalId },
    });
    if (!profile) throw new NotFoundException('No such equipment in this account.');
    if (!profile.equipmentClassSlug) return { formulas: [], profile };

    const clientClass = await m.getRepository(ClientEquipmentClass).findOne({
      where: { tenantId, slug: profile.equipmentClassSlug },
    });
    if (!clientClass) return { formulas: [], profile };

    const formulas = await m.getRepository(ClientFormula).find({
      where: { tenantId, clientEquipmentClassSlug: clientClass.slug, status: 'active' },
    });
    return { formulas, profile };
  }

  private async evaluateBatch(
    reads: TenantReads, tenantId: string, equipment: EquipmentRef, profile: EquipmentProfile,
    allFormulas: ClientFormula[], targets: ClientFormula[], at: Date, explicitWindow?: Window,
  ): Promise<KpiEnvelope[]> {
    const siblings = new Map(allFormulas.map((f) => [f.formulaKey, f]));

    // Per-target display window, and the lookback-extended read window each one
    // actually needs (baseline operators reach further back than the display
    // window they render — see collectSignalLookback).
    const perTargetWindow = new Map<string, Window | null>();
    const signalLookbackHours = new Map<string, number>();
    // A `shift` window is the machine's own shift, so it needs the machine's schedule:
    // read once for the batch, and only when some formula asks for it.
    const shiftRows = !explicitWindow && targets.some((t) => t.aggregationWindow === 'shift')
      ? await reads.run((m) => m.getRepository(EquipmentShift).find({
        where: { tenantId, sourceSystem: equipment.sourceSystem, externalId: equipment.externalId, status: 'active' },
      }))
      : null;
    const shift = shiftRows ? shiftWindow(shiftRows, at) : null;
    for (const target of targets) {
      const display = explicitWindow
        ?? (target.aggregationWindow === 'shift' ? shift : resolveWindow(target.aggregationWindow, at));
      perTargetWindow.set(target.formulaKey, display);
      if (!target.compiledPlan) continue;
      collectSignalLookback(target.compiledPlan, signalLookbackHours);
      // #formula_key composition pulls in a sibling's own signals too.
      for (const dep of target.requiredSignals) signalLookbackHours.set(dep, signalLookbackHours.get(dep) ?? 0);
    }

    const allRequiredSignals = [...new Set(targets.flatMap((t) => t.requiredSignals))];

    // One read covering every target: from the earliest (display-or-lookback)
    // start to the latest display end, across the whole batch.
    const starts = targets.map((t) => {
      const display = perTargetWindow.get(t.formulaKey);
      if (!display) return at;
      const maxLookback = Math.max(0, ...t.requiredSignals.map((s) => signalLookbackHours.get(s) ?? 0));
      return new Date(Math.min(display.from.getTime(), display.to.getTime() - maxLookback * HOUR));
    });
    const readFrom = starts.length ? new Date(Math.min(...starts.map((d) => d.getTime()))) : at;
    const readTo = at;

    // Which device produced each signal on this machine, and when: the bindings
    // (task QFIX-DEVICES). Not `device_projection` — that is where 1.0 thinks a
    // device is, and coverage reading `device_inventory` while this read the
    // projection is how one page showed a KPI ready beside its signal reporting no
    // readings. A reading counts only inside the segment of the binding that put
    // that device on this machine, so a device that moved is attributed correctly
    // on both sides of the move.
    const segments = await reads.run((m) => bindingSegments(m, tenantId, equipment, allRequiredSignals, { by: 'signalKey', componentId: '' }));
    const toTelemetry = (list: BindingSegment[]): TelemetrySegment[] =>
      list.map(({ signal, imei, from, to }) => ({ signal, imei, from, to }));
    const readSegmentsInWindow = toTelemetry(overlapping(segments, readFrom, readTo));

    const seriesBySignal = await reads.telemetry.readSegments(readSegmentsInWindow, readFrom, readTo);
    // Unbounded on the early side on purpose (task Q08S s3) — `seriesBySignal`
    // only holds what the window above asked for, so telling `stale` (readings
    // exist, none recently) apart from `no_readings` (none ever) needs the latest
    // reading regardless of when. "Ever" now means "ever on this machine": bounded
    // by the bindings, not by the device's whole life.
    const latestEverBySignal = await reads.telemetry.latestPerSignalInSegments(
      toTelemetry(segments.filter((s) => s.from <= at)), at,
    );

    // Everything else the batch needs from the database, in one short transaction
    // (D67): parameters, staleness, work orders, alert windows, the site and zones,
    // the duty curve. No telemetry is read inside it.
    const {
      parameters, tenantStaleAfter, staleAfterSecondsBySignal, bindingStatus,
      baselineSignals, excludedRangesBySignal, siteBoundary, zones, dutyCurve,
    } = await reads.run(async (m) => {
      // Client parameters (task QPARAM1 §4), one read for the whole batch, at the
      // window's end — a fuel price that changed mid-month applies from when it was
      // effective, not retroactively to a report that already ran.
      const parameterNames = [...new Set(['stale_after_seconds', ...targets.flatMap((t) => t.requiredParameters)])];
      const resolvedParameters = await resolveParameters(
        m, tenantId, chainForEquipment(profile), parameterNames, explicitWindow?.to ?? at,
      );
      const parameters = new Map<string, number>();
      for (const [name, resolved] of resolvedParameters) {
        if (typeof resolved?.value === 'number') parameters.set(name, resolved.value);
      }
      const tenantStaleAfter = parameters.get('stale_after_seconds') ?? null;

      // Per-signal staleness threshold: a tenant `stale_after_seconds` first, then
      // the class's own requirement row, pinned to the equipment's granted
      // class_version — there is no tenant copy of
      // `equipment_class_sensor_requirement` to read instead (see
      // `signal-freshness.ts`).
      const staleAfterSecondsBySignal = new Map<string, number>();
      if (profile.equipmentClassSlug && profile.classVersion) {
        const requirements = await m.getRepository(EquipmentClassSensorRequirement).find({
          where: {
            classSlug: profile.equipmentClassSlug, classVersion: profile.classVersion, componentScope: '',
            measurementRole: In(allRequiredSignals),
          },
        });
        for (const req of requirements) {
          staleAfterSecondsBySignal.set(req.measurementRole, resolveStaleAfterSeconds(req, tenantStaleAfter));
        }
      }

      // Bound for this evaluation when a binding was in force at some point in the
      // display window — not only at its end. A device moved off this machine mid-
      // window still produced the first part of it here (task QFIX-DEVICES §2, case 4);
      // a binding that closed before the window began is `unbound`, never a read from
      // a device that has since left. The declared expected-period is the most recent
      // binding's (signal_binding_version.expected_period_seconds, Q08S s1).
      const displayFroms = targets.map((t) => perTargetWindow.get(t.formulaKey)?.from.getTime() ?? at.getTime());
      const boundFrom = new Date(Math.min(at.getTime(), ...displayFroms));
      const bindingStatus = new Map<string, number | null | undefined>();
      for (const signal of allRequiredSignals) {
        const inForce = overlapping(segments.filter((s) => s.signal === signal), boundFrom, at)
          .sort((a, b) => b.from.getTime() - a.from.getTime());
        // undefined = unbound; null | number = bound, with or without a declared period.
        bindingStatus.set(signal, inForce.length ? inForce[0].expectedPeriodSeconds : undefined);
      }

      const openOrders = await m.getRepository(WorkOrder).find({
        where: { tenantId, sourceSystem: equipment.sourceSystem, externalId: equipment.externalId },
      });
      // Machine-wide (task QCE4's own finding: work_order has no signal column)
      // — the same ranges apply to every signal's baseline.
      const workOrderRanges = openWorkOrderExcludedRanges(
        openOrders.map((o) => ({
          status: o.status as 'created' | 'in-progress' | 'completed' | 'cancelled',
          startedAt: o.startedAt, createdAt: o.createdAt, endedAt: o.endedAt,
        })),
        at,
      );
      // Signal-specific (task QCE2.1 §5) — only the signals a baseline operator
      // actually reaches back for need this at all.
      const baselineSignals = [...signalLookbackHours.entries()].filter(([, h]) => h > 0).map(([s]) => s);
      const alertRangesBySignal = await this.loadAlertExcludedRangesBySignal(
        m, tenantId, equipment, profile, baselineSignals, at,
      );
      const excludedRangesBySignal = new Map<string, ExcludedRange[]>();
      for (const signal of allRequiredSignals) {
        excludedRangesBySignal.set(signal, [...workOrderRanges, ...(alertRangesBySignal.get(signal) ?? [])]);
      }

      // The site boundary (task QGEO1), read in this tenant session like the rest. One
      // row, and only when the machine is placed somewhere.
      const plant = profile.plantId
        ? await m.getRepository(Plant).findOne({ where: { tenantId, id: profile.plantId } })
        : null;
      const siteBoundary = plant?.boundary ?? null;

      // The machine's geofence zones (task QGEO2), by code — the same rule the zone API
      // uses for "which zones apply to this machine". Few rows per account; read whole.
      const zones = new Map(
        (await m.getRepository(GeofenceZone).find({ where: { tenantId, enabled: true } }))
          .filter((z) => zoneAppliesTo(z, profile))
          .map((z) => [z.code, z.shape] as [string, ZoneShape]),
      );

      // The model's duty curve (D58), read only when a formula here asks for it. Ordered
      // along the curve, as [head_m, flow_lpm, input_kw]: `CURVE_COLUMNS`' codes.
      const wantsCurve = [...targets, ...siblings.values()].some((f) => callsOperator(f.compiledPlan, 'curve_at'));
      const dutyCurve = wantsCurve
        ? ((await m.query(
          `SELECT c."head_m" AS h, c."flow_lpm" AS q, c."input_kw" AS p
             FROM "equipment_model" em
             JOIN "client_equipment_template_curve_point" c
               ON c."tenant_id" = em."tenant_id" AND c."template_id" = em."client_equipment_template_id"
            WHERE em."tenant_id" = $1 AND em."equipment_id" = $2 AND c."curve" = 'duty'
            ORDER BY c."point"`, [tenantId, profile.id],
        )) as { h: number; q: number; p: number }[]).map((r) => [r.h, r.q, r.p])
        : null;
      return {
        parameters, tenantStaleAfter, staleAfterSecondsBySignal, bindingStatus,
        baselineSignals, excludedRangesBySignal, siteBoundary, zones, dutyCurve,
      };
    });

    // The baseline operators learn from operating hours only, and `avg_while_operating`
    // averages over them (fuel test report FU-4): either needs the gate.
    const operating = baselineSignals.length || targets.some((t) => callsOperator(t.compiledPlan, 'avg_while_operating'))
      ? await loadOperatingGateWith(reads, tenantId, equipment, readFrom, readTo)
      : undefined;

    const signals = new Map<string, SignalStatus>();
    for (const signal of allRequiredSignals) {
      const staleAfterSeconds = staleAfterSecondsBySignal.get(signal) ?? tenantStaleAfter ?? DEFAULT_STALE_AFTER_SECONDS;
      signals.set(signal, resolveSignalStatus(
        signal, bindingStatus, seriesBySignal, latestEverBySignal, staleAfterSeconds, at,
      ));
    }

    return Promise.all(targets.map((target) => this.buildEnvelope(
      target, perTargetWindow.get(target.formulaKey) ?? null,
      {
        signals, parameters, excludedRangesBySignal, siteBoundary, zones, operating,
        dutyCurve: dutyCurve && dutyCurve.length >= 2 ? dutyCurve : null,
        siblings: new Map([...siblings].map(([k, f]) => [k, { plan: f.compiledPlan }])),
      },
      reads, toTelemetry(segments),
    )));
  }

  /** Public for the forecast band (QML1 Q12): one operating gate, not a second (`operating-gate.ts`). */
  async loadOperatingGate(
    m: EntityManager, tenantId: string, equipment: EquipmentRef, from: Date, to: Date,
  ): Promise<OperatingGate> {
    return loadOperatingGate(m, tenantId, equipment, from, to);
  }

  /** Condition (a) of task QCE2.1 §5 — the same four-branch `appliesTo`
   * predicate `AlertService.applicableTo` already uses (`alert.service.ts`),
   * reused rather than reinvented. Condition (b) — the rule's signal must be
   * the baseline's input signal — is the SQL filter on `params->>'signal'`
   * below; without it, one noisy account-wide alert would dirty every
   * baseline on every machine. */
  /** Public for the forecast band (QML1 §6): one dirty-window rule, not a second. */
  async loadAlertExcludedRangesBySignal(
    m: EntityManager, tenantId: string, equipment: EquipmentRef, profile: EquipmentProfile,
    signals: string[], at: Date,
  ): Promise<Map<string, ExcludedRange[]>> {
    const result = new Map<string, ExcludedRange[]>();
    if (!signals.length) return result;

    const rules: {
      id: string; appliesTo: string; plantId: string | null;
      sourceSystem: string | null; externalId: string | null;
      equipmentClassSlug: string | null; signal: string;
    }[] = await m.query(
      `SELECT "id", "applies_to" AS "appliesTo", "plant_id" AS "plantId",
              "source_system" AS "sourceSystem", "external_id" AS "externalId",
              "equipment_class_slug" AS "equipmentClassSlug", "params"->>'signal' AS "signal"
         FROM "alert_rule"
        WHERE "tenant_id" = $1 AND "enabled" = true AND "params"->>'signal' = ANY($2::text[])`,
      [tenantId, signals],
    );

    const applicable = rules.filter((r) => {
      if (r.appliesTo === 'account') return true;
      if (r.appliesTo === 'plant') return !!profile.plantId && r.plantId === profile.plantId;
      if (r.appliesTo === 'equipment-class') {
        return !!profile.equipmentClassSlug && r.equipmentClassSlug === profile.equipmentClassSlug;
      }
      return r.sourceSystem === equipment.sourceSystem && r.externalId === equipment.externalId;
    });
    if (!applicable.length) return result;

    const ruleIds = applicable.map((r) => r.id);
    const events: { ruleId: string; firedAt: Date; resolvedAt: Date | null }[] = await m.query(
      `SELECT "rule_id" AS "ruleId", "fired_at" AS "firedAt", "resolved_at" AS "resolvedAt"
         FROM "alert_event" WHERE "tenant_id" = $1 AND "rule_id" = ANY($2::uuid[])`,
      [tenantId, ruleIds],
    );

    const ruleSignal = new Map(applicable.map((r) => [r.id, r.signal]));
    const bySignal = new Map<string, { firedAt: Date; resolvedAt: Date | null }[]>();
    for (const e of events) {
      const signal = ruleSignal.get(e.ruleId);
      if (!signal) continue;
      const list = bySignal.get(signal) ?? [];
      list.push({ firedAt: new Date(e.firedAt), resolvedAt: e.resolvedAt ? new Date(e.resolvedAt) : null });
      bySignal.set(signal, list);
    }
    for (const [signal, spans] of bySignal) result.set(signal, alertExcludedRanges(spans, at));
    return result;
  }

  private async buildEnvelope(
    formula: ClientFormula, window: Window | null,
    ctxBase: {
      signals: Map<string, SignalStatus>; parameters: Map<string, number>;
      siblings: Map<string, { plan: unknown }>; excludedRangesBySignal: Map<string, ExcludedRange[]>;
      siteBoundary: SiteBoundary | null; zones: Map<string, ZoneShape>; operating?: OperatingGate;
      dutyCurve: number[][] | null;
    },
    reads: TenantReads, segments: TelemetrySegment[],
  ): Promise<KpiEnvelope> {
    const unit = formula.resultUnit ?? 'dimensionless';
    const resultKind = formula.resultKind ?? 'scalar';

    const base: Omit<KpiEnvelope, 'value' | 'readiness' | 'reason' | 'coverage'> = {
      formulaKey: formula.formulaKey, unit, resultKind,
      window: window ? { from: window.from.toISOString(), to: window.to.toISOString() } : null,
    };

    // Never 0 (task QPARAM1 §4a): a cost of zero is a number a customer will act on.
    // `required_parameters` is transitive through `#formula_key`, so a sibling's
    // parameter is caught here too, before any telemetry is touched.
    const missingParameters = formula.requiredParameters.filter((p) => !ctxBase.parameters.has(p));
    if (missingParameters.length) {
      return {
        ...base, value: null, readiness: 'not_configured', reason: 'parameter_not_set',
        missingParameters, coverage: zeroCoverage(),
      };
    }
    if (!window) {
      // A `shift` formula on a machine with no shift schedule (or none in the last
      // eight days): nothing to resolve the window from. An explicit from/to still
      // answers, so the reason says which half is missing.
      return { ...base, value: null, readiness: 'not_configured', reason: 'window_not_resolved', coverage: zeroCoverage() };
    }
    if (!formula.compiledPlan) {
      return { ...base, value: null, readiness: 'not_configured', reason: 'formula_not_compiled', coverage: zeroCoverage() };
    }

    // Structural signal problems (unbound / no readings / stale) are checked
    // before coverage, not after — a signal with zero readings has a coverage
    // ratio of 0 too, and "insufficient_coverage" would otherwise preempt the
    // more specific, more actionable "unbound"/"no_readings"/"stale" every time.
    for (const name of formula.requiredSignals) {
      const sig = ctxBase.signals.get(name);
      if (!sig) {
        return { ...base, value: null, readiness: 'not_configured', reason: 'unbound', coverage: zeroCoverage() };
      }
      if (sig.ok === false) {
        return {
          ...base, value: null, readiness: sig.readiness, reason: sig.reason, coverage: zeroCoverage(),
        };
      }
    }

    const coverage = computeCoverage(formula.requiredSignals, ctxBase.signals, window);
    if (coverage.expected > 0 && coverage.ratio < MIN_COVERAGE_RATIO) {
      return {
        ...base, value: null, readiness: 'not_available', reason: 'insufficient_coverage', coverage,
      };
    }

    const ctx: PlanEvalContext = {
      window, signals: ctxBase.signals, parameters: ctxBase.parameters, siblings: ctxBase.siblings,
      excludedRangesBySignal: ctxBase.excludedRangesBySignal, siteBoundary: ctxBase.siteBoundary,
      zones: ctxBase.zones, operating: ctxBase.operating, dutyCurve: ctxBase.dutyCurve,
    };

    if (resultKind === 'series') {
      const points = await this.evaluateSeries(formula, ctx, reads, segments);
      if (points.ok === false) {
        return { ...base, value: null, readiness: points.readiness, reason: points.reason, coverage };
      }
      return { ...base, value: points.value, readiness: 'ready', coverage };
    }

    const result = evalNode(formula.compiledPlan, ctx);
    if (result.ok === false) {
      return {
        ...base, value: null, readiness: result.readiness, reason: result.reason, coverage,
      };
    }
    // A `scalar`-declared plan is guaranteed a plain number by the type of
    // `result.value` here; the mirror-image check (a `series` plan that
    // produced a scalar) is `evaluateSeries`'s own job, below.
    return { ...base, value: result.value, readiness: 'ready', coverage };
  }

  /**
   * `resultKind: 'series'` evaluation (task QCE2.1 §1-4). A baseline-family
   * root (`baseline_avg`/`baseline_sd`/`zscore`/`delta_ratio`) returns its
   * existing single value as a **one-point array** — §4's documented
   * exception, not a failure. Anything else is bucketed in the database
   * (§2-3) and walked per bucket. A plan shape this cannot bucket (anything
   * beyond a bare signal, a single reducer directly wrapping one signal, or
   * `+`/`-`/`*`/`/`/unary-minus over two such shapes) throws, naming the
   * formula key — reported as a scope limit, not guessed at.
   */
  private async evaluateSeries(
    formula: ClientFormula, ctx: PlanEvalContext, reads: TenantReads, segments: TelemetrySegment[],
  ): Promise<{ ok: true; value: SeriesPoint[] } | { ok: false; readiness: Readiness; reason?: Reason }> {
    const plan = formula.compiledPlan as any;

    if (isBaselinePointPlan(plan)) {
      const result = evalNode(plan, ctx);
      if (result.ok === false) return result;
      return { ok: true, value: [{ t: ctx.window.to.toISOString(), v: result.value }] };
    }

    const bucketPlan = planBucketShape(plan);
    if (!bucketPlan) {
      throw new Error(
        `formula "${formula.formulaKey}": declares result_kind "series" with a plan shape series `
          + 'bucketing does not support (only a bare signal, one reducer directly wrapping one signal, '
          + 'or +/-/*// / unary-minus / a comparison over such shapes and constants) — QCE2.1 scopes this '
          + 'out rather than guessing.',
      );
    }

    const bucketSeconds = pickBucketSeconds((ctx.window.to.getTime() - ctx.window.from.getTime()) / 1000);
    const bucketed = await reads.telemetry.readBucketedSegments(
      segments.filter((seg) => bucketPlan.columnBySignal.has(seg.signal)),
      bucketSeconds, ctx.window.from, ctx.window.to,
    );
    const byBucketBySignal = new Map<string, Map<number, BucketAggregate>>();
    for (const [signal, rows] of bucketed) {
      byBucketBySignal.set(signal, new Map(rows.map((r) => [r.bucket.getTime(), r])));
    }

    const points: SeriesPoint[] = [];
    const startEpoch = Math.floor(ctx.window.from.getTime() / 1000 / bucketSeconds) * bucketSeconds;
    const endEpoch = ctx.window.to.getTime() / 1000;
    for (let epoch = startEpoch; epoch <= endEpoch; epoch += bucketSeconds) {
      const bucketMs = epoch * 1000;
      const v = evalBucketNode(bucketPlan.node, bucketMs, byBucketBySignal, bucketPlan.columnBySignal, ctx.parameters);
      points.push({ t: new Date(bucketMs).toISOString(), v });
    }
    // A `series` plan is guaranteed an array here — never a bare number, even
    // when the window is short enough to produce exactly one bucket.
    return { ok: true, value: points };
  }
}

/** No schedule is a configuration gap; too little operating data is a block on the
 * baseline as a whole (QFIX-BASELINE §3); everything else is a value not available now. */
function readinessFor(reason: Reason): Readiness {
  // A curve with two answers is a fault in the model's data, fixed by whoever owns it;
  // a reading outside the printed range is today's operating condition.
  if (reason === 'no_shift_schedule' || reason === 'curve_not_monotonic') return 'not_configured';
  if (reason === 'insufficient_coverage') return 'blocked';
  return 'not_available';
}

/** 1 when the ordering holds, else 0 (task QCE5). */
function compareValues(op: '>' | '>=' | '<' | '<=', left: number, right: number): number {
  const holds = op === '>' ? left > right
    : op === '>=' ? left >= right
      : op === '<' ? left < right
        : left <= right;
  return holds ? 1 : 0;
}

/**
 * QCE2.1 §4's one-point exception, extended by task QCE5 from a bare baseline root to
 * arithmetic and comparisons over baseline roots — the cross-sensor risk score,
 * `(zscore(a, 90d) > 2) + (zscore(b, 90d) > 2)`. Every series input sits under a
 * baseline operator, which is single-valued at the window's end already, so the whole
 * plan is too. A bare signal or any other call anywhere disqualifies it: those vary
 * per bucket, and this must not quietly collapse them to one point.
 */
function isBaselinePointPlan(node: any): boolean {
  let sawBaseline = false;
  const ok = (n: any): boolean => {
    switch (n?.type) {
      case 'call':
        if (!BASELINE_OPERATOR_NAMES.has(n.name)) return false;
        sawBaseline = true;
        return true;
      case 'const': case 'duration': case 'param':
        return true;
      case 'unary':
        return ok(n.operand);
      case 'binary': case 'compare':
        return ok(n.left) && ok(n.right);
      default:
        return false;
    }
  };
  return ok(node) && sawBaseline;
}

/** Baseline operators are declared `series` (QCE4) because they are genuinely
 * time-varying quantities, but are not recomputed per bucket (QCE2.1 §4) —
 * they return their existing single value as a one-point array instead. */
const BASELINE_OPERATOR_NAMES = new Set(['baseline_avg', 'baseline_sd', 'zscore', 'delta_ratio']);

function zeroCoverage(): Coverage {
  return { expected: 0, actual: 0, ratio: 0 };
}

function computeCoverage(requiredSignals: string[], signals: Map<string, SignalStatus>, window: Window): Coverage {
  const seconds = Math.max(0, (window.to.getTime() - window.from.getTime()) / 1000);
  let expected = 0;
  let actual = 0;
  for (const name of requiredSignals) {
    const s = signals.get(name);
    const period = (s && s.ok === true && s.expectedPeriodSeconds) || DEFAULT_EXPECTED_INTERVAL_SECONDS;
    expected += Math.floor(seconds / period);
    if (s && s.ok === true) actual += s.series.filter((r) => r.at >= window.from && r.at <= window.to).length;
  }
  return { expected, actual, ratio: expected > 0 ? Math.min(1, actual / expected) : 1 };
}

/**
 * Readiness for `unbound` is `not_configured` (task Q08S s3's own table), not
 * `blocked` — nothing has been wired yet, which is a configuration gap, not an
 * active obstruction. `no_readings`/`stale` come from `latestEverBySignal`,
 * unbounded on purpose: `seriesBySignal` only holds what the read window
 * asked for, and a reading older than its lower bound would otherwise look
 * identical to one that never existed.
 */
function resolveSignalStatus(
  name: string, bindingStatus: Map<string, number | null | undefined>,
  seriesBySignal: Map<string, Reading[]>, latestEverBySignal: Map<string, Date>,
  staleAfterSeconds: number, at: Date,
): SignalStatus {
  if (!bindingStatus.has(name) || bindingStatus.get(name) === undefined) {
    return { ok: false, readiness: 'not_configured', reason: 'unbound' };
  }
  const freshness = classifyFreshness(latestEverBySignal.get(name) ?? null, at, staleAfterSeconds);
  if (freshness === 'no_readings') return { ok: false, readiness: 'not_available', reason: 'no_readings' };
  if (freshness === 'stale') return { ok: false, readiness: 'not_available', reason: 'stale' };
  const series = seriesBySignal.get(name) ?? [];
  return { ok: true, series, expectedPeriodSeconds: bindingStatus.get(name) ?? null };
}

/** Rolling from the evaluation instant for `24h`/`7d`/`30d`; UTC calendar
 * alignment for `today`/`mtd`/`ytd`. `shift` is declared on the formula but not
 * resolved here — it needs the equipment's actual shift schedule
 * (`EquipmentShift`/`ShiftRun`), which this task does not wire. A formula using
 * it reads `not_configured` rather than silently falling back to something it
 * did not ask for. */
function resolveWindow(aggWindow: string, at: Date): Window | null {
  switch (aggWindow) {
    case '24h': return { from: new Date(at.getTime() - DAY), to: at };
    case '7d': return { from: new Date(at.getTime() - 7 * DAY), to: at };
    case '30d': return { from: new Date(at.getTime() - 30 * DAY), to: at };
    case 'today': return { from: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())), to: at };
    case 'mtd': return { from: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)), to: at };
    case 'ytd': return { from: new Date(Date.UTC(at.getUTCFullYear(), 0, 1)), to: at };
    case 'shift': return null; // resolved from the machine's schedule: see shiftWindow
    default: return { from: new Date(at.getTime() - DAY), to: at };
  }
}

/** Walks a compiled plan recording, per signal name, the largest duration
 * literal it is ever passed alongside (a `baseline_avg(x, 90d)` needs 90 days
 * of `x` the display window itself does not cover) — so the batched telemetry
 * read's lower bound reaches far enough back for every operator in the plan,
 * not just the ones with no lookback of their own. */
/** Whether a compiled plan calls `name` anywhere in it, sibling compositions aside. */
function callsOperator(node: any, name: string): boolean {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'call' && node.name === name) return true;
  return Object.values(node).some((v) => (Array.isArray(v) ? v.some((x) => callsOperator(x, name)) : callsOperator(v, name)));
}

function collectSignalLookback(node: any, acc: Map<string, number>): void {
  if (!node || typeof node !== 'object') return;
  switch (node.type) {
    case 'unary': collectSignalLookback(node.operand, acc); return;
    case 'binary':
    case 'compare': collectSignalLookback(node.left, acc); collectSignalLookback(node.right, acc); return;
    case 'call': {
      const durationHours = node.args
        .filter((a: any) => a.type === 'duration')
        .map((a: any) => a.hours as number);
      const maxDuration = durationHours.length ? Math.max(...durationHours) : 0;
      for (const arg of node.args) {
        if (arg.type === 'signal') {
          acc.set(arg.name, Math.max(acc.get(arg.name) ?? 0, maxDuration));
        } else {
          collectSignalLookback(arg, acc);
        }
      }
      return;
    }
    default:
  }
}

function evalNode(node: any, ctx: PlanEvalContext): EvalResult {
  switch (node.type) {
    case 'const':
      return { ok: true, value: node.value };
    case 'duration':
      return { ok: true, value: node.hours };
    case 'param': {
      // buildEnvelope already refused a formula missing one; this is the net for a
      // plan reached some other way.
      const value = ctx.parameters.get(node.name);
      if (value === undefined) return { ok: false, readiness: 'not_configured', reason: 'parameter_not_set' };
      return { ok: true, value };
    }
    case 'signal': {
      const sig = ctx.signals.get(node.name);
      if (!sig) return { ok: false, readiness: 'not_configured', reason: 'unbound' };
      if (sig.ok === false) return { ok: false, readiness: sig.readiness, reason: sig.reason };
      const rows = sig.series.filter((r) => r.at >= ctx.window.from && r.at <= ctx.window.to);
      if (!rows.length) return { ok: false, readiness: 'not_available', reason: 'no_readings' };
      return { ok: true, value: rows[rows.length - 1].value };
    }
    case 'formula_ref': {
      const sib = ctx.siblings.get(node.formulaKey);
      if (!sib || !sib.plan) return { ok: false, readiness: 'not_configured' };
      return evalNode(sib.plan, ctx);
    }
    case 'unary': {
      const operand = evalNode(node.operand, ctx);
      if (operand.ok === false) return operand;
      return { ok: true, value: -operand.value };
    }
    case 'binary': {
      const left = evalNode(node.left, ctx);
      if (left.ok === false) return left;
      const right = evalNode(node.right, ctx);
      if (right.ok === false) return right;
      if (node.op === '/' && right.value === 0) {
        return { ok: false, readiness: 'not_available', reason: 'undefined_result' };
      }
      const value = node.op === '+' ? left.value + right.value
        : node.op === '-' ? left.value - right.value
          : node.op === '*' ? left.value * right.value
            : left.value / right.value;
      return { ok: true, value };
    }
    case 'compare': {
      const left = evalNode(node.left, ctx);
      if (left.ok === false) return left;
      const right = evalNode(node.right, ctx);
      if (right.ok === false) return right;
      return { ok: true, value: compareValues(node.op, left.value, right.value) };
    }
    case 'call': {
      const opEntry = lookupOperator(node.name);
      const executor = lookupExecutor(node.name);
      if (!opEntry || !executor) {
        throw new Error(`no executor registered for operator "${node.name}" — registry drift.`);
      }
      // An unfenced site is not a site the machine is in (task QGEO1).
      if (opEntry.needsSiteBoundary && !ctx.siteBoundary) {
        return { ok: false, readiness: 'not_configured', reason: 'site_boundary_not_set' };
      }
      // A zone this machine does not have is not one it is outside of (task QGEO2).
      let zoneShape: ZoneShape | null = null;
      if (opEntry.needsZone) {
        const zoneArg = node.args.find((a: { type: string }) => a.type === 'zone');
        zoneShape = zoneArg ? ctx.zones.get(zoneArg.code) ?? null : null;
        if (!zoneShape) return { ok: false, readiness: 'not_configured', reason: 'zone_not_applied' };
      }
      // A machine with no model, or a model with no curve, has no duty point to read (D58).
      if (opEntry.needsCurve && !ctx.dutyCurve) {
        return { ok: false, readiness: 'not_configured', reason: 'duty_curve_not_set' };
      }
      const seriesArgs: Reading[][] = [];
      const scalarArgs: number[] = [];
      const durationArgs: number[] = [];
      let seriesArgSignal: string | null = null;
      for (let i = 0; i < node.args.length; i += 1) {
        const argNode = node.args[i];
        const kind: ArgKind = opEntry.argKinds[i];
        if (kind === 'duration') {
          durationArgs.push(argNode.hours);
          continue;
        }
        if (kind === 'zone') continue; // resolved above, into zoneShape
        if (kind === 'curve_column') { scalarArgs.push(argNode.code); continue; }

        // A state's code, resolved at publish (task QCAT1). Null only in a plan that
        // never went through publish — not configured, rather than a guessed state.
        if (kind === 'state') {
          if (typeof argNode.code !== 'number') return { ok: false, readiness: 'not_configured' };
          scalarArgs.push(argNode.code);
          continue;
        }
        if (kind === 'series') {
          // The compiler refuses anything but a signal here. A plan stored before it
          // did is not configurable as written — and is not "unbound", which would
          // send somebody to wire a sensor that is already wired.
          if (argNode.type !== 'signal') return { ok: false, readiness: 'not_configured' };
          const sig = ctx.signals.get(argNode.name);
          if (!sig) return { ok: false, readiness: 'not_configured', reason: 'unbound' };
          if (sig.ok === false) return { ok: false, readiness: sig.readiness, reason: sig.reason };
          seriesArgs.push(sig.series);
          seriesArgSignal = seriesArgSignal ?? argNode.name;
          continue;
        }
        const scalar = evalNode(argNode, ctx);
        if (scalar.ok === false) return scalar;
        scalarArgs.push(scalar.value);
      }
      // Per-signal (task QCE2.1 §5) — a rule on a different signal must not
      // dirty this one's baseline.
      const excludedRanges = seriesArgSignal ? (ctx.excludedRangesBySignal.get(seriesArgSignal) ?? []) : [];
      const execCtx: ExecContext = {
        windowFrom: ctx.window.from, windowTo: ctx.window.to, history: [], excludedRanges,
        siteBoundary: ctx.siteBoundary, zoneShape, operating: ctx.operating, dutyCurve: ctx.dutyCurve,
      };
      const result = executor.run(seriesArgs, scalarArgs, durationArgs, execCtx);
      if (result.ok === false) return { ok: false, readiness: readinessFor(result.reason), reason: result.reason };
      return { ok: true, value: result.value };
    }
    default:
      throw new Error(`unrecognised plan node: ${JSON.stringify(node)}`);
  }
}

type BucketColumn = 'avg' | 'min' | 'max' | 'sum' | 'count' | 'first' | 'last';

/** Which per-bucket column answers each reducer (task QCE2.1 §3). `delta`,
 * `integrate`, `rate` and `fraction_within` have no single column that
 * reproduces them exactly within one bucket — `last` is the stated fallback
 * ("say what you do... rather than guessing silently"), not a silent choice. */
const OPERATOR_BUCKET_COLUMN: Partial<Record<string, BucketColumn>> = {
  avg: 'avg', min: 'min', max: 'max', sum: 'sum', count: 'count', first: 'first', last: 'last',
};

interface BucketShape {
  node: any;
  columnBySignal: Map<string, BucketColumn>;
}

/**
 * Validates that a `series`-kind plan is one of the shapes this task buckets
 * (task QCE2.1 §3), and records which per-bucket column each signal needs.
 * Supported: a bare signal; one reducer directly wrapping exactly one bare
 * signal; `+`/`-`/`*`/`/` or unary-minus combining such shapes. Anything else
 * (nested calls, `#formula_key` composition, a reducer over more than one
 * signal) returns `null` — `evaluateSeries` throws rather than guess at it.
 */
function planBucketShape(node: any): BucketShape | null {
  const columnBySignal = new Map<string, BucketColumn>();
  const supported = (n: any): boolean => {
    if (!n || typeof n !== 'object') return false;
    switch (n.type) {
      case 'signal':
        if (!columnBySignal.has(n.name)) columnBySignal.set(n.name, 'last');
        return true;
      // One value for the whole window (task QPARAM1) — the same in every bucket.
      case 'param':
      // The same in every bucket (task QCE5) — `coolant_temp_c > 105` needs its 105.
      case 'const':
        return true;
      case 'unary':
        return supported(n.operand);
      case 'binary':
      case 'compare':
        return supported(n.left) && supported(n.right);
      case 'call': {
        if (n.args.length !== 1 || n.args[0].type !== 'signal') return false;
        columnBySignal.set(n.args[0].name, OPERATOR_BUCKET_COLUMN[n.name] ?? 'last');
        return true;
      }
      default:
        return false;
    }
  };
  return supported(node) ? { node, columnBySignal } : null;
}

/**
 * One bucket's value for a plan `planBucketShape` already approved. `null`
 * propagates through arithmetic rather than being treated as 0 — a bucket
 * missing one side of a ratio has no answer for that point, not a confident
 * wrong one, same rule as everywhere else in this file.
 */
function evalBucketNode(
  node: any, bucketMs: number, byBucketBySignal: Map<string, Map<number, BucketAggregate>>,
  columnBySignal: Map<string, BucketColumn>, parameters: Map<string, number>,
): number | null {
  switch (node.type) {
    case 'param':
      return parameters.get(node.name) ?? null;
    case 'const':
      return node.value;
    case 'signal': {
      const agg = byBucketBySignal.get(node.name)?.get(bucketMs);
      if (!agg) return null;
      return agg[columnBySignal.get(node.name) ?? 'last'];
    }
    case 'unary': {
      const v = evalBucketNode(node.operand, bucketMs, byBucketBySignal, columnBySignal, parameters);
      return v === null ? null : -v;
    }
    case 'binary': {
      const left = evalBucketNode(node.left, bucketMs, byBucketBySignal, columnBySignal, parameters);
      const right = evalBucketNode(node.right, bucketMs, byBucketBySignal, columnBySignal, parameters);
      if (left === null || right === null) return null;
      if (node.op === '/' && right === 0) return null;
      return node.op === '+' ? left + right
        : node.op === '-' ? left - right
          : node.op === '*' ? left * right
            : left / right;
    }
    case 'compare': {
      // A bucket missing either side has no answer — not a confident 0.
      const left = evalBucketNode(node.left, bucketMs, byBucketBySignal, columnBySignal, parameters);
      const right = evalBucketNode(node.right, bucketMs, byBucketBySignal, columnBySignal, parameters);
      if (left === null || right === null) return null;
      return compareValues(node.op, left, right);
    }
    case 'call': {
      const agg = byBucketBySignal.get(node.args[0].name)?.get(bucketMs);
      if (!agg) return null;
      return agg[columnBySignal.get(node.args[0].name) ?? 'last'];
    }
    default:
      return null;
  }
}

/**
 * A `shift` aggregation window: the machine's current shift up to `at` while one is
 * running, else the most recent shift that ended. Availability's own arithmetic
 * (`scheduledIntervals`) over the last eight days, enough for a weekly schedule with a
 * long weekend. No schedule, or none scheduled in that span: no window, and the
 * envelope says `window_not_resolved` as it always has.
 */
export function shiftWindow(shifts: EquipmentShift[], at: Date): Window | null {
  if (!shifts.length) return null;
  const intervals = scheduledIntervals(shifts, { from: new Date(at.getTime() - 8 * DAY), to: at })
    .filter((i) => i.end > i.start)
    .sort((a, b) => a.end - b.end);
  const last = intervals[intervals.length - 1];
  return last ? { from: new Date(last.start), to: new Date(last.end) } : null;
}
