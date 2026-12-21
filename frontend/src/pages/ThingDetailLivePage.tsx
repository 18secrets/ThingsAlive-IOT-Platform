import React, { useMemo } from 'react';
import { severityTone, statusTone } from '../components/common/statusTone';
import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Activity, Bell, ClipboardList, Gauge, Plus, ShieldCheck, Wrench } from 'lucide-react';
import { useGoBack } from '../lib/useGoBack';
import { worstPrediction } from '../lib/worstPrediction';
import { useRaiseWorkOrder } from '../lib/workOrderPrefill';
import { usePageHeader } from '../lib/PageHeaderContext';
import { Slot, useSlot } from '../lib/useSlot';
import { Chip } from '../components/common/Chip';
import { RingGauge } from '../components/common/RingGauge';
import { MachineLinks } from '../components/common/MachineLinks';
import {
  AlertEvent, EffectiveParameter, EquipmentAvailability, EquipmentOee, EquipmentProfile, FleetLinkRow, Plant,
  Prediction, ShieldSummary, WorkOrder,
  apiGetDeviceHealthFleet, apiGetEffectiveParameters, apiGetEquipmentAvailability, apiGetEquipmentOee, apiGetLatestPredictions,
  apiGetShieldSummary, apiListAlerts, apiListEquipment, apiListPlants, apiListWorkOrders,
} from '../lib/api';
import { PanelRow, PanelRows, shortWhen } from '../components/common/PanelRow';
import { FuelPerShiftPanel } from '../components/equipment/FuelPerShiftPanel';
import { MachineManualsPanel } from '../components/manuals/MachineManualsPanel';
import { appLocale, appTimeZone } from '../lib/dateLocale';
import { Skeleton } from '../components/common/Skeleton';

const DAY = 86_400_000;
const pct = (v: number | null | undefined) => (v == null ? '—' : `${(v * 100).toFixed(0)}%`);

const SEVERITY_TONE = (s: string) => severityTone(s, { noneIsHealthy: true });

/**
 * One machine at a glance, from live data (the live dashboard's drill-down): status,
 * this week's OEE and availability, predictions, open alerts and jobs, its compliance
 * status and the cost parameters that apply to it. Each block comes from the page that
 * owns it and links there.
 */
export const ThingDetailLivePage: React.FC = () => {
  const { sourceSystem = '', externalId = '' } = useParams<{ sourceSystem: string; externalId: string }>();
  const navigate = useNavigate();
  const raiseWorkOrder = useRaiseWorkOrder();
  const goBack = useGoBack('/dashboard');
  const { t } = useTranslation('dashboard');
  const key = [sourceSystem, externalId];

  const profile = useSlot<EquipmentProfile | null>(
    () => apiListEquipment().then((l) => l.find((e) => e.sourceSystem === sourceSystem && e.externalId === externalId) ?? null), key);
  const plants = useSlot<Plant[]>(() => apiListPlants(), []);
  const link = useSlot<FleetLinkRow | null>(
    () => apiGetDeviceHealthFleet({ days: 7 }).then((rows) => rows.find((r) => r.externalId === externalId) ?? null), key);
  // One period for both: the chip's availability and the OEE box's Availability are the
  // same calculation, and asking for "the last 7 days" beside "this calendar week" showed
  // the same machine two different numbers under the same word.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const last7Days = useMemo(() => ({ from: new Date(Date.now() - 7 * DAY), to: new Date() }), key);
  const oee = useSlot<EquipmentOee>(() => apiGetEquipmentOee(sourceSystem, externalId, last7Days), key);
  const availability = useSlot<EquipmentAvailability>(
    () => apiGetEquipmentAvailability(sourceSystem, externalId, last7Days.from.toISOString(), last7Days.to.toISOString()), key);
  const predictions = useSlot<Prediction[]>(() => apiGetLatestPredictions(sourceSystem, externalId), key);
  const alerts = useSlot<AlertEvent[]>(() => apiListAlerts({ state: ['open', 'acknowledged'], equipment: externalId }), key);
  const orders = useSlot<WorkOrder[]>(() => apiListWorkOrders({ status: ['created', 'in-progress'], equipment: externalId }), key);
  const shield = useSlot<ShieldSummary>(() => apiGetShieldSummary(), key);
  // Parameters resolve per machine by its register id, which only the profile carries.
  // While the profile loads this stays pending — rejecting flashed "not available for
  // your role", which is what any rejection renders as, before the real answer arrived.
  const params = useSlot<EffectiveParameter[]>(
    () => (profile.state === 'loading' ? new Promise<never>(() => {})
      : profile.state === 'ok' && profile.data ? apiGetEffectiveParameters({ scope: 'equipment', scopeRef: profile.data.id })
      : Promise.reject(new Error('no profile'))),
    [profile.state],
  );

  // Not the bare code while the profile loads: it flashed in the title before the name
  // replaced it (test report COS-6). The code stays the fallback for a machine with no name.
  const name = profile.state === 'loading' ? t('common.loading')
    : profile.state === 'ok' && profile.data ? profile.data.name ?? externalId : externalId;
  usePageHeader({ breadcrumb: t('translation:sidebar.dashboard'), title: name, subtitle: t('thingLive.subtitle'), onBack: goBack });

  if (profile.state === 'ok' && !profile.data) {
    return <p className="text-sm text-slate-500">{t('thingLive.notInRegister')}</p>;
  }

  const p = profile.state === 'ok' ? profile.data : null;
  const siteName = p?.plantId && plants.state === 'ok' ? plants.data.find((x) => x.id === p.plantId)?.name : undefined;
  const shieldCells = shield.state === 'ok'
    ? shield.data.machines.find((m) => m.machine.sourceSystem === sourceSystem && m.machine.externalId === externalId)?.categories
    : undefined;

  return (
    <div className="space-y-3">
      <div className="bg-gradient-to-r from-sky-600 to-cyan-600 rounded-xl p-6 text-white space-y-1">
        <span className="text-xs font-semibold tracking-wider uppercase text-sky-100">{t('thingLive.banner')}</span>
        <h2 className="text-xl font-bold">{profile.state === 'loading' ? '…' : name}</h2>
        <p className="text-xs text-sky-100">
          {/* "not classified" only once the register has answered; before, it is just unknown (COS-6). */}
          {sourceSystem}/{externalId}{p?.equipmentClassSlug ? ` · ${p.equipmentClassSlug}` : profile.state === 'ok' ? ` · ${t('thingLive.notClassified')}` : ''}{siteName ? ` · ${siteName}` : ''}
        </p>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs flex items-center gap-5 flex-wrap">
        <span title={t('thingLive.oeeCalendarWeek')}>
          <RingGauge value={oee.state === 'ok' && oee.data.oee.value != null ? oee.data.oee.value * 100 : null} size={72} colorClass="text-emerald-500 dark:text-emerald-400" />
        </span>
        <div className="space-y-1.5 text-xs">
          <div className="flex items-center gap-1.5 flex-wrap">
            {link.state === 'ok' && (link.data
              ? <Chip tone={link.data.state === 'dark' ? 'rose' : link.data.state === 'healthy' ? 'emerald' : 'amber'}>{link.data.state === 'dark' ? t('linkState.dark') : t('thingLive.onlineState', { state: t(`linkState.${link.data.state}`, { defaultValue: link.data.state }) })}</Chip>
              : <Chip tone="slate">{t('thingLive.noLoggerHealth')}</Chip>)}
            <Chip tone="slate">{t('thingLive.oeeThisWeek', { value: oee.state === 'ok' && oee.data.oee.readiness === 'ready' ? pct(oee.data.oee.value) : '—' })}</Chip>
            <Chip tone="slate">
              {t('thingLive.availability7d', { value: availability.state === 'ok' && availability.data.availability != null ? `${(availability.data.availability * 100).toFixed(0)}%` : '—' })}
            </Chip>
          </div>
          {oee.state === 'ok' && oee.data.oee.readiness !== 'ready' && (
            <p className="text-slate-400">{t('thingLive.oeeUnavailable', { reason: oee.data.oee.reason ? t(`thingLive.oeeReason.${oee.data.oee.reason}`, { defaultValue: oee.data.oee.reason }) : oee.data.oee.readiness })}</p>
          )}
          <div className="pt-1">
            <MachineLinks sourceSystem={sourceSystem} externalId={externalId} current="detail" />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <Panel title={t('thingLive.predictions')} icon={<Activity className="w-4 h-4" />} slot={predictions} empty={t('thingLive.predictionsEmpty')}
          render={(d) => d.map((x) => (
            <PanelRow key={x.id} title={x.clientScenarioSlug}
              detail={t('thingLive.risk', { score: x.riskScore, confidence: t(`confidence.${x.confidence}`, { defaultValue: x.confidence }) })}
              right={<Chip tone={SEVERITY_TONE(x.severity) ?? 'slate'}>{t(`severity.${x.severity}`, { defaultValue: x.severity })}</Chip>} />
          ))} />
        <Panel title={t('thingLive.openAlerts')} icon={<Bell className="w-4 h-4" />} slot={alerts} empty={t('thingLive.openAlertsEmpty')}
          render={(d) => d.map((a) => (
            <PanelRow key={a.id} title={a.ruleName} detail={a.summary}
              meta={`${t(`state.${a.state}`, { defaultValue: a.state })} · ${shortWhen(a.firedAt)}`}
              right={<Chip tone={SEVERITY_TONE(a.severity) ?? 'slate'}>{t(`severity.${a.severity}`, { defaultValue: a.severity })}</Chip>} />
          ))} />
      </div>

      {/* Work, compliance and this week's OEE down the left; the long cost list down the right,
          beside all three rather than stretching one card to its height. */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="flex flex-col gap-3">
          <Panel title={t('thingLive.openWorkOrders')} icon={<ClipboardList className="w-4 h-4" />} slot={orders} empty={t('thingLive.openWorkOrdersEmpty')}
            action={<button onClick={() => raiseWorkOrder({
              machine: { sourceSystem, externalId, name: p?.name }, from: 'machine',
              worst: predictions.state === 'ok' ? worstPrediction(predictions.data) : null,
            })} className="inline-flex items-center gap-1 text-xs font-medium text-sky-700 dark:text-sky-400 hover:underline cursor-pointer"><Plus className="w-3.5 h-3.5" /> {t('thingLive.create')}</button>}
            render={(d) => d.map((o) => (
              <PanelRow key={o.id} title={o.title}
                detail={`${o.reference} · ${t(`priority.${o.priority}`, { defaultValue: o.priority })}${o.dueAt ? ` · ${t('thingLive.due', { date: new Date(o.dueAt).toLocaleDateString(appLocale(), { timeZone: appTimeZone() }) })}` : ''}`}
                right={<Chip tone={statusTone(o.status)}>{t(`workOrderStatus.${o.status}`, { defaultValue: o.status })}</Chip>} />
            ))} />
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-2">
            <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-800 dark:text-slate-100"><ShieldCheck className="w-4 h-4" />{t('thingLive.compliance')}</p>
            {shield.state === 'loading' ? <Skeleton lines={2} /> : !shieldCells ? <Muted>{t('common.unavailable')}</Muted> : (
              <div className="flex gap-1.5 flex-wrap">
                {(['compliance', 'safety', 'security'] as const).map((c) => (
                  <Chip key={c} tone={{ current: 'emerald', due_soon: 'amber', overdue: 'rose', action_required: 'rose', not_recorded: 'slate' }[shieldCells[c].status] as 'emerald'}>
                    {t('thingLive.shieldCell', { category: t(`shieldCategory.${c}`), status: t(`shieldStatus.${shieldCells[c].status}`, { defaultValue: shieldCells[c].status.replace('_', ' ') }) })}
                  </Chip>
                ))}
              </div>
            )}
          </div>
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-2">
            <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-800 dark:text-slate-100"><Gauge className="w-4 h-4" />{t('thingLive.last7DaysOee')}</p>
            {oee.state !== 'ok' ? (oee.state === 'loading' ? <Skeleton lines={2} /> : <Muted>{t('common.unavailable')}</Muted>) : (
              <div className="grid grid-cols-3 gap-2 text-xs">
                {([[t('common.availability'), oee.data.availability], [t('common.performance'), oee.data.performance], [t('common.quality'), oee.data.quality]] as const).map(([label, f]) => (
                  <div key={label} className="border border-slate-100 dark:border-slate-800 rounded-lg p-2.5">
                    <p className="text-xs text-slate-400">{label}</p>
                    <p className="text-lg font-bold font-mono text-slate-800 dark:text-slate-100">{f.readiness === 'ready' ? pct(f.value) : '—'}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
          <FuelPerShiftPanel sourceSystem={sourceSystem} externalId={externalId} />
          <MachineManualsPanel sourceSystem={sourceSystem} externalId={externalId} />
        </div>
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-2">
          <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-800 dark:text-slate-100"><Wrench className="w-4 h-4" />{t('thingLive.costParams')}</p>
          {params.state === 'loading' ? <Skeleton lines={2} /> : params.state === 'unavailable' ? <Muted>{t('common.unavailable')}</Muted> : (
            <PanelRows>
              {/* Cost units are stored as "currency/L"; the account's currency is itself a parameter. */}
              {params.data.map((x) => (
                <PanelRow key={x.name} title={x.name.replace(/_/g, ' ')}
                  detail={x.source && x.value != null ? t(`paramScope.${x.source.scope}`, { defaultValue: x.source.scope }) : t('thingLive.notSet')}
                  right={x.source && x.value != null
                    ? <span className="font-mono text-sm text-slate-700 dark:text-slate-200">{String(x.value)}{x.unit && x.name !== 'currency' ? ` ${x.unit.replace(/currency/g, String(params.data.find((c) => c.name === 'currency')?.value ?? 'currency'))}` : ''}</span>
                    : <span className="text-slate-400">—</span>} />
              ))}
            </PanelRows>
          )}
        </div>
      </div>
    </div>
  );
};

const Muted: React.FC<{ children: React.ReactNode }> = ({ children }) => <p className="text-xs text-slate-400">{children}</p>;


function Panel<T>({ title, icon, slot, empty, render, action }: {
  title: string; icon: React.ReactNode; slot: Slot<T[]>; empty: string; render: (d: T[]) => React.ReactNode; action?: React.ReactNode;
}) {
  const { t } = useTranslation('dashboard');
  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-2">
      <div className="flex items-center justify-between">
        <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-800 dark:text-slate-100">{icon}{title}</p>
        {action}
      </div>
      {slot.state === 'loading' ? <Skeleton lines={2} />
        : slot.state === 'unavailable' ? <Muted>{t('common.unavailable')}</Muted>
          : slot.data.length === 0 ? <Muted>{empty}</Muted>
            : <PanelRows>{render(slot.data)}</PanelRows>}
    </div>
  );
}
