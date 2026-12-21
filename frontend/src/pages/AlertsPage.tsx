import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { AlertCircle, AlertTriangle, BookOpen, CheckCircle2, Plus, Sparkles, Edit2, ExternalLink } from 'lucide-react';
import { Input, SelectPicker } from 'rsuite';
import { usePageHeader } from '../lib/PageHeaderContext';
import { Modal } from '../components/common/Modal';
import { AlertForManual, AlertManualModal } from '../components/manuals/AlertManualModal';
import { Chip } from '../components/common/Chip';
import { ListTable } from '../components/common/ListTable';
import { LIST_PANEL, TablePagination, usePagination } from '../components/common/TablePagination';
import { ViewModeToggle, useViewMode } from '../components/common/ViewModeToggle';
import { statusTone, severityTone } from '../components/common/statusTone';
import { ExportCsvButton } from '../components/common/ExportCsvButton';
import { FILTER_PICKER } from '../lib/filterPicker';
import {
  AlertEvent, AlertRule, AlertRuleInput, AlertRuleSeverity, AlertTrigger, ApiError,
  EquipmentProfile, Plant, SignalThresholdParams, PredictionSeverityParams,
  apiAcknowledgeAlert, apiCreateAlertRule, apiDisableAlertRule, apiEnableAlertRule, apiListAlertRules,
  apiListAlerts, apiListEquipment, apiListMyCatalogEquipmentClasses, apiListPlants, apiResolveAlert, apiUpdateAlertRule,
} from '../lib/api';
import { sortRows, useSort } from '../lib/useSort';
import { appLocale, appTimeZone } from '../lib/dateLocale';

const SEVERITY_TONE = (s: string) => severityTone(s);
const SEVERITY_OPTIONS: AlertRuleSeverity[] = ['none', 'low', 'medium', 'high', 'critical'];
// The real backend whitelist for POST/PATCH /alerts/rules (alert.controller.ts's own
// TRIGGERS) excludes fuel-loss and chain-origin from tenant-authored rules entirely —
// both only ever reach an account by being copied down from a published class
// template (chain-origin: ClassAlertTemplatesPanel), never hand-authored here.
const CREATABLE_TRIGGERS: AlertTrigger[] = ['prediction-severity', 'signal-threshold', 'no-telemetry'];

function slugify(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'rule';
}

function ruleScopeText(rule: AlertRule, plants: Plant[], equipment: EquipmentProfile[], t: TFunction<'alerts'>): string {
  if (rule.appliesTo === 'plant' && rule.plantId) return plants.find((p) => p.id === rule.plantId)?.name ?? t('scope.unknownPlant');
  if (rule.appliesTo === 'equipment' && rule.sourceSystem && rule.externalId) {
    const match = equipment.find((e) => e.sourceSystem === rule.sourceSystem && e.externalId === rule.externalId);
    return match?.name ?? rule.externalId;
  }
  if (rule.appliesTo === 'equipment-class') return rule.equipmentClassSlug ?? t('scope.equipmentClass');
  return t('scope.account');
}

export const AlertsPage: React.FC = () => {
  const { t } = useTranslation('alerts');
  const { t: ts } = useTranslation('shared');
  const { t: tm } = useTranslation('manuals');
  const [viewMode, setViewMode] = useViewMode('alerts');
  usePageHeader({ title: t('translation:pages.alerts.title'), subtitle: t('translation:pages.alerts.subtitle') });
  const navigate = useNavigate();

  const [events, setEvents] = useState<AlertEvent[]>([]);
  const [rules, setRules] = useState<AlertRule[]>([]);
  const [plants, setPlants] = useState<Plant[]>([]);
  const [equipment, setEquipment] = useState<EquipmentProfile[]>([]);
  // Class category by slug: motor and pump alerts also read in Crompton's three tiers (U4).
  const [classCategory, setClassCategory] = useState<Map<string, string | null>>(new Map());
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [manualFor, setManualFor] = useState<AlertForManual | null>(null);
  const [editingRule, setEditingRule] = useState<AlertRule | 'new' | null>(null);

  const refreshEvents = () => apiListAlerts({ state: ['open', 'acknowledged'] }).then(setEvents);
  const refreshRules = () => apiListAlertRules().then(setRules);

  useEffect(() => {
    let live = true;
    setLoading(true);
    // Independent, not Promise.all — one failing fetch (e.g. no plants yet)
    // shouldn't blank out data the others already loaded.
    apiListPlants().then((p) => { if (live) setPlants(p); }).catch(() => {});
    apiListEquipment().then((eq) => { if (live) setEquipment(eq); }).catch(() => {});
    apiListMyCatalogEquipmentClasses().then((c) => { if (live) setClassCategory(new Map(c.map((x) => [x.slug, x.category ?? null]))); }).catch(() => {});
    apiListAlertRules().then((r) => { if (live) setRules(r); }).catch((err) => { if (live) setError(err instanceof ApiError ? err.message : t('errors.loadRules')); });
    apiListAlerts({ state: ['open', 'acknowledged'] })
      .then((e) => { if (live) { setEvents(e); setError(undefined); } })
      .catch((err) => { if (live) setError(err instanceof ApiError ? err.message : t('errors.loadAlerts')); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, []);

  async function acknowledge(id: string) {
    // There is no un-acknowledge, so a stray click must not be the whole decision.
    if (!window.confirm(t('prompts.acknowledgeConfirm'))) return;
    setBusyId(id);
    try {
      await apiAcknowledgeAlert(id);
      await refreshEvents();
    } catch (err) {
      window.alert(err instanceof ApiError ? err.message : t('errors.acknowledge'));
    } finally {
      setBusyId(null);
    }
  }

  async function resolve(id: string) {
    const note = window.prompt(t('prompts.resolve'));
    if (!note?.trim()) return;
    setBusyId(id);
    try {
      await apiResolveAlert(id, note.trim());
      await refreshEvents();
    } catch (err) {
      window.alert(err instanceof ApiError ? err.message : t('errors.resolve'));
    } finally {
      setBusyId(null);
    }
  }

  async function toggleRule(rule: AlertRule) {
    // Switching a rule off silences it for every machine it covers; switching on is harmless.
    if (rule.enabled && !window.confirm(t('prompts.disableRuleConfirm', { name: rule.name }))) return;
    setBusyId(rule.id);
    try {
      if (rule.enabled) await apiDisableAlertRule(rule.id); else await apiEnableAlertRule(rule.id);
      await refreshRules();
    } catch (err) {
      window.alert(err instanceof ApiError ? err.message : t('errors.toggle'));
    } finally {
      setBusyId(null);
    }
  }

  async function saveRule(input: AlertRuleInput) {
    try {
      if (editingRule && editingRule !== 'new') {
        await apiUpdateAlertRule(editingRule.id, input);
      } else {
        await apiCreateAlertRule(input);
      }
      setEditingRule(null);
      await refreshRules();
    } catch (err) {
      window.alert(err instanceof ApiError ? err.message : t('errors.save'));
    }
  }

  const openCount = useMemo(() => events.filter((e) => e.state === 'open').length, [events]);
  // The list holds open and acknowledged alerts; this narrows it to one (test report MIN-7, MIN-9).
  const [stateFilter, setStateFilter] = useState<'all' | 'open' | 'acknowledged'>('all');
  const shown = useMemo(() => events.filter((e) => stateFilter === 'all' || e.state === stateFilter), [events, stateFilter]);

  // Both lists are paged, in both views.
  const { pageItems: ruleItems, ...rulePager } = usePagination(rules);
  const rulePage = { pageItems: ruleItems };
  // Sortable headers on the alerts (test report MAJ-9); newest first, as the list already ran.
  const { sort: eventSort, toggle: toggleEventSort } = useSort<'severity' | 'state' | 'name' | 'machine' | 'fired'>({ key: 'fired', dir: 'desc' });
  const sortedEvents = useMemo(() => sortRows(shown, eventSort, {
    severity: (e) => SEVERITY_OPTIONS.indexOf(e.severity as AlertRuleSeverity),
    state: (e) => e.state,
    name: (e) => e.ruleName,
    machine: (e) => equipment.find((eq) => eq.sourceSystem === e.sourceSystem && eq.externalId === e.externalId)?.name ?? e.externalId,
    fired: (e) => e.firedAt,
  }), [shown, eventSort, equipment]);
  const { pageItems: eventItems, ...eventPager } = usePagination(sortedEvents);
  const eventPage = { pageItems: eventItems };

  type Rule = (typeof rules)[number];
  type Event = (typeof events)[number];
  // The card's controls, shared with the list row.
  const ruleToggle = (r: Rule) => (
    <button
      disabled={busyId === r.id}
      onClick={() => toggleRule(r)}
      className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none cursor-pointer disabled:opacity-50 ${r.enabled ? 'bg-sky-600' : 'bg-slate-300 dark:bg-slate-600'}`}
      title={r.enabled ? t('rules.disable') : t('rules.enable')}
    >
      <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${r.enabled ? 'translate-x-4.5' : 'translate-x-1'}`} />
    </button>
  );
  const ruleChips = (r: Rule) => (
    <>
      <Chip tone={SEVERITY_TONE(r.severity)}>{t(`severity.${r.severity}`, { defaultValue: r.severity })}</Chip>
      <Chip tone="slate">{t(`trigger.${r.trigger}`, { defaultValue: r.trigger })}</Chip>
      {r.templateSlug && <Chip tone="slate">{t('rules.fromTemplate')}</Chip>}
    </>
  );
  const ruleEdit = (r: Rule) => CREATABLE_TRIGGERS.includes(r.trigger) ? (
    // The pencil, as on every other table (Models, devices); the word is its tooltip.
    <button onClick={() => setEditingRule(r)} title={t('rules.edit')} aria-label={t('rules.edit')} className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-sky-600 hover:border-sky-300 disabled:opacity-50 cursor-pointer">
      <Edit2 className="w-3.5 h-3.5" />
    </button>
  ) : null;
  const machineName = (e: Event) =>
    equipment.find((eq) => eq.sourceSystem === e.sourceSystem && eq.externalId === e.externalId)?.name ?? e.externalId;
  // Crompton's Critical / Warning / Normal (U4) beside our five severities, for motors and
  // pumps only: every other account's alerts read exactly as before.
  const tierOf = (e: Event): 'critical' | 'warning' | 'normal' | null => {
    const slug = equipment.find((eq) => eq.sourceSystem === e.sourceSystem && eq.externalId === e.externalId)?.equipmentClassSlug;
    const category = slug ? classCategory.get(slug) : null;
    if (category !== 'motor' && category !== 'pump') return null;
    return e.severity === 'critical' ? 'critical' : e.severity === 'high' || e.severity === 'medium' ? 'warning' : 'normal';
  };
  const tierChip = (e: Event) => {
    const tier = tierOf(e);
    return tier ? <Chip tone={tier === 'critical' ? 'rose' : tier === 'warning' ? 'amber' : 'emerald'} title={t('tier.title')}>{t(`tier.${tier}`)}</Chip> : null;
  };
  // `compact` in the table: "View machine" as an icon (its words the tooltip and the label),
  // so a row's buttons fit one line; three labelled buttons wrapped most rows onto two.
  const eventActions = (e: Event, compact = false) => (
    <>
      {e.state === 'open' && (
        <button disabled={busyId === e.id} onClick={() => acknowledge(e.id)} className="px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:border-sky-300 disabled:opacity-50 cursor-pointer">
          {t('events.acknowledge')}
        </button>
      )}
      <button disabled={busyId === e.id} onClick={() => resolve(e.id)} className="px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:border-emerald-300 disabled:opacity-50 cursor-pointer">
        {t('events.resolve')}
      </button>
      {/* What the machine's manuals say about this alert, opening at the page (D68). */}
      <button
        onClick={() => setManualFor({ id: e.id, sourceSystem: e.sourceSystem, externalId: e.externalId, ruleName: e.ruleName, machineName: machineName(e) })}
        title={tm('alert.button')}
        aria-label={tm('alert.button')}
        className={`${compact ? 'p-1.5 text-slate-500 hover:text-sky-600' : 'inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold'} rounded-lg border border-slate-200 dark:border-slate-700 hover:border-sky-300 cursor-pointer`}
      >
        {compact ? <BookOpen className="w-3.5 h-3.5" /> : <><BookOpen className="w-3.5 h-3.5" />{tm('alert.buttonShort')}</>}
      </button>
      <button
        onClick={() => navigate(`/admin/equipment/${encodeURIComponent(e.sourceSystem)}/${encodeURIComponent(e.externalId)}/page`)}
        title={t('events.viewMachine')}
        aria-label={t('events.viewMachine')}
        className={`${compact ? 'p-1.5 text-slate-500 hover:text-sky-600' : 'px-2.5 py-1.5 text-xs font-semibold ml-auto'} rounded-lg border border-slate-200 dark:border-slate-700 hover:border-sky-300 cursor-pointer`}
      >
        {compact ? <ExternalLink className="w-3.5 h-3.5" /> : t('events.viewMachine')}
      </button>
    </>
  );

  return (
    <div id="alerts-view" className="space-y-3">
      <div className="bg-gradient-to-r from-sky-600 to-cyan-600 rounded-xl p-6 text-white space-y-1">
        <h2 className="text-xl font-bold">{t('hero.title')}</h2>
        <p className="text-sm text-sky-100">{t('hero.subtitle')}</p>
      </div>

      {error && (
        <div className="flex items-center gap-2 text-xs text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 rounded-lg px-3 py-2">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs">
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-semibold text-slate-900 dark:text-white text-base">{t('rules.heading')}</h3>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <ViewModeToggle mode={viewMode} onChange={setViewMode} />
            <button
              onClick={() => setEditingRule('new')}
              className="px-3.5 py-2 text-sm font-medium rounded-lg bg-sky-600 text-white hover:bg-sky-700 cursor-pointer inline-flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" /> {t('rules.create')}
            </button>
            <button
              onClick={() => navigate('/alert-agent', { state: { view: 'assistant', backTo: '/alerts' } })}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-sky-300 cursor-pointer"
            >
              <Sparkles className="w-4 h-4" /> {t('rules.createWithAi')}
            </button>
          </div>
        </div>
        <div className={LIST_PANEL}>
          {loading ? (
            <p className="p-4 text-sm text-slate-500">{t('loading')}</p>
          ) : rules.length === 0 ? (
            <p className="p-4 text-sm text-slate-400">{t('rules.empty')}</p>
          ) : viewMode === 'list' ? (
            <ListTable bare
              // As on Scenarios: the toggle and the pencil are narrow and fixed, the edit
              // right-aligned; the rest goes to the rule, its chips and what it covers.
              columns={[
                { label: ts('listCol.name'), grow: 2, minWidth: 130 },
                { label: ts('listCol.details'), grow: 3, minWidth: 180 },
                { label: ts('listCol.scope'), grow: 2, minWidth: 130 },
                { label: ts('listCol.enabled'), width: 100 },
                { label: ts('listCol.actions'), width: 80, align: 'right' },
              ]}
              rows={rulePage.pageItems}
              rowKey={(r) => r.id}
              cells={(r) => [
                <span className="font-medium">{r.name}</span>,
                <div className="flex items-center gap-1.5 flex-wrap">{ruleChips(r)}</div>,
                <span className="text-xs text-slate-500">{ruleScopeText(r, plants, equipment, t)}</span>,
                ruleToggle(r),
                ruleEdit(r),
              ]}
            />
          ) : (
            <div className="p-4 grid grid-cols-1 md:grid-cols-2 gap-3">
              {rulePage.pageItems.map((r) => (
                <div key={r.id} className="border border-slate-100 dark:border-slate-800 rounded-lg p-3.5 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <h4 className="font-semibold text-slate-800 dark:text-slate-100 text-sm">{r.name}</h4>
                    {ruleToggle(r)}
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {ruleChips(r)}
                  </div>
                  <p className="text-xs text-slate-400 dark:text-slate-500">{ruleScopeText(r, plants, equipment, t)}</p>
                  {ruleEdit(r)}
                </div>
              ))}
            </div>
          )}
          {!loading && rules.length > 0 && <TablePagination {...rulePager} />}
        </div>
      </div>

      {/* One card, as Configured alert rules above it (17 Nov): the heading, counts and
          controls sat loose on the page background, the table a separate box below. */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
          <div className="min-w-0">
            <h3 className="font-semibold text-slate-900 dark:text-white text-base">{t('events.heading')}</h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{loading ? t('loading') : t('events.counts', { open: openCount, acknowledged: events.length - openCount })}</p>
          </div>
          <span className="flex flex-wrap items-center gap-2">
          <SelectPicker
            size="sm"
            data={(['all', 'open', 'acknowledged'] as const).map((s) => ({ label: s === 'all' ? t('events.allStates') : t(`state.${s}`), value: s }))}
            value={stateFilter}
            onChange={(v) => setStateFilter((v ?? 'all') as 'all' | 'open' | 'acknowledged')}
            searchable={false}
            cleanable={false}
            // Nothing to filter with no alerts at all (TC_197); with some, it stays usable
            // even when the chosen state shows none, so the reader can switch back.
            disabled={!loading && events.length === 0}
            // The theme's own disabled look is too faint to read as off; dimmed like Export CSV beside it.
            // Held to one width like the other filter rows: a min-width alone let the toggle
            // shrink to "Open" and leave a gap before Export CSV.
            className={`w-full sm:w-52 ${FILTER_PICKER} ${!loading && events.length === 0 ? 'opacity-50' : ''}`}
          />
          <ExportCsvButton
            name="alerts"
            disabled={!shown.length}
            headers={['fired', 'machine', 'rule', 'severity', 'state', 'summary', 'acknowledgedAt'].map((c) => t(`events.col.${c}`))}
            rows={() => sortedEvents.map((e) => [
              e.firedAt, equipment.find((eq) => eq.sourceSystem === e.sourceSystem && eq.externalId === e.externalId)?.name ?? e.externalId,
              e.ruleName, t(`severity.${e.severity}`), t(`state.${e.state}`), e.summary, e.acknowledgedAt,
            ])}
          />
          </span>
        </div>

        <div className={LIST_PANEL}>
          {loading ? (
            <p className="p-4 text-sm text-slate-500">{t('loading')}</p>
          ) : shown.length === 0 ? (
            <div className="py-10 text-center text-slate-400 text-sm flex flex-col items-center gap-2">
              <CheckCircle2 className="w-6 h-6" /> {t('events.empty')}
            </div>
          ) : viewMode === 'list' ? (
            <ListTable bare
              sort={eventSort}
              onSort={(key) => { toggleEventSort(key as typeof eventSort.key, key === 'fired' || key === 'severity' ? 'desc' : 'asc'); eventPager.setPage(1); }}
              // Chips and the time need little room; the summary, the longest text, gets the
              // most, so it no longer wraps to six lines beside two half-empty chip columns.
              columns={[
                { label: ts('listCol.severity'), sortKey: 'severity', width: 110 },
                { label: ts('listCol.state'), sortKey: 'state', width: 125 },
                { label: ts('listCol.name'), sortKey: 'name', grow: 2, minWidth: 110 },
                // A larger share, not only a larger minimum: a minimum above its share widened the
                // table past its card and clipped the actions.
                { label: ts('listCol.machine'), sortKey: 'machine', grow: 3, minWidth: 140 },
                { label: ts('listCol.summary'), grow: 4, minWidth: 160 },
                { label: ts('listCol.firedAt'), sortKey: 'fired', width: 150 },
                { label: ts('listCol.actions'), width: 245, align: 'right' },
              ]}
              rows={eventPage.pageItems}
              rowKey={(e) => e.id}
              cells={(e) => [
                <span className="inline-flex flex-wrap items-center gap-1"><Chip icon={AlertTriangle} tone={SEVERITY_TONE(e.severity)}>{t(`severity.${e.severity}`, { defaultValue: e.severity })}</Chip>{tierChip(e)}</span>,
                <Chip tone={statusTone(e.state)}>{t(`state.${e.state}`, { defaultValue: e.state })}</Chip>,
                <span className="font-medium">{e.ruleName}</span>,
                machineName(e),
                e.summary,
                new Date(e.firedAt).toLocaleString(appLocale(), { timeZone: appTimeZone() }),
                // A button never breaks inside its label; when they do not all fit they wrap,
                // right-aligned like the column.
                <div className="flex flex-wrap items-center justify-end gap-2 [&>*]:whitespace-nowrap">{eventActions(e, true)}</div>,
              ]}
            />
          ) : (
            <div className="p-4 grid grid-cols-1 md:grid-cols-2 gap-4">
              {eventPage.pageItems.map((e) => (
                <div key={e.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex flex-wrap items-center gap-1"><Chip icon={AlertTriangle} tone={SEVERITY_TONE(e.severity)}>{t(`severity.${e.severity}`, { defaultValue: e.severity })}</Chip>{tierChip(e)}</span>
                    <Chip tone={statusTone(e.state)}>{t(`state.${e.state}`, { defaultValue: e.state })}</Chip>
                  </div>
                  <h4 className="font-semibold text-slate-900 dark:text-white text-base">{e.ruleName}</h4>
                  <p className="text-sm text-slate-500 dark:text-slate-400">{machineName(e)}</p>
                  <p className="text-sm text-slate-600 dark:text-slate-300">{e.summary}</p>
                  <p className="text-xs text-slate-400 dark:text-slate-500">{new Date(e.firedAt).toLocaleString(appLocale(), { timeZone: appTimeZone() })}</p>
                  <div className="flex items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                    {eventActions(e)}
                  </div>
                </div>
              ))}
            </div>
          )}
          {!loading && shown.length > 0 && <TablePagination pinToBottom {...eventPager} />}
        </div>
      </div>

      <AlertManualModal alert={manualFor} onClose={() => setManualFor(null)} />

      <Modal
        isOpen={editingRule !== null}
        onClose={() => setEditingRule(null)}
        title={editingRule !== 'new' ? t('form.editTitle') : t('form.createTitle')}
        subtitle={t('form.subtitle')}
        maxWidth="max-w-xl"
      >
        <AlertRuleForm
          rule={editingRule !== 'new' ? editingRule ?? undefined : undefined}
          plants={plants}
          equipment={equipment}
          onCancel={() => setEditingRule(null)}
          onSave={saveRule}
        />
      </Modal>
    </div>
  );
};

const AlertRuleForm: React.FC<{
  rule?: AlertRule;
  plants: Plant[];
  equipment: EquipmentProfile[];
  onCancel: () => void;
  onSave: (input: AlertRuleInput) => void;
}> = ({ rule, plants, equipment, onCancel, onSave }) => {
  const { t } = useTranslation('alerts');
  const [name, setName] = useState(rule?.name ?? '');
  const [description, setDescription] = useState(rule?.description ?? '');
  const [trigger, setTrigger] = useState<AlertTrigger>(rule?.trigger ?? 'signal-threshold');
  const [severity, setSeverity] = useState<AlertRuleSeverity>(rule?.severity ?? 'high');
  const [appliesTo, setAppliesTo] = useState<'account' | 'plant' | 'equipment'>(
    rule?.appliesTo === 'plant' || rule?.appliesTo === 'equipment' ? rule.appliesTo : 'account',
  );
  const [plantId, setPlantId] = useState<string | null>(rule?.plantId ?? null);
  const [equipmentKey, setEquipmentKey] = useState<string | null>(
    rule?.sourceSystem && rule?.externalId ? `${rule.sourceSystem}|${rule.externalId}` : null,
  );

  const thresholdParams = (rule?.trigger === 'signal-threshold' ? rule.params as SignalThresholdParams : undefined);
  const [signal, setSignal] = useState(thresholdParams?.signal ?? '');
  const [min, setMin] = useState(thresholdParams?.min != null ? String(thresholdParams.min) : '');
  const [max, setMax] = useState(thresholdParams?.max != null ? String(thresholdParams.max) : '');

  const predictionParams = (rule?.trigger === 'prediction-severity' ? rule.params as PredictionSeverityParams : undefined);
  const [atLeast, setAtLeast] = useState<AlertRuleSeverity>((predictionParams?.atLeast as AlertRuleSeverity) ?? 'high');
  const [clientScenarioSlug, setClientScenarioSlug] = useState(predictionParams?.clientScenarioSlug ?? '');

  function buildParams(): SignalThresholdParams | PredictionSeverityParams | Record<string, never> {
    if (trigger === 'signal-threshold') {
      return {
        signal: signal.trim(),
        min: minValue,
        max: maxValue,
      };
    }
    if (trigger === 'prediction-severity') {
      return { atLeast, clientScenarioSlug: clientScenarioSlug.trim() || null };
    }
    return {};
  }

  // An unreadable bound would go out as null (JSON has no NaN) and the rule would save
  // watching one side only, so each is checked here and the reason shown under it.
  const asNumber = (raw: string) => (raw.trim() === '' ? null : Number(raw.trim()));
  const minValue = asNumber(min);
  const maxValue = asNumber(max);
  const minError = minValue !== null && !Number.isFinite(minValue) ? t('form.notANumber') : undefined;
  const maxError = maxValue !== null && !Number.isFinite(maxValue) ? t('form.notANumber')
    : minValue !== null && maxValue !== null && !minError && minValue >= maxValue ? t('form.minBelowMax') : undefined;

  function valid(): boolean {
    if (!name.trim()) return false;
    if (trigger === 'signal-threshold' && (!signal.trim() || (!min.trim() && !max.trim()))) return false;
    if (trigger === 'signal-threshold' && (minError || maxError)) return false;
    if (appliesTo === 'plant' && !plantId) return false;
    if (appliesTo === 'equipment' && !equipmentKey) return false;
    return true;
  }

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid()) return;
        const [sourceSystem, externalId] = equipmentKey ? equipmentKey.split('|') : [undefined, undefined];
        onSave({
          slug: rule?.slug ?? slugify(name),
          name: name.trim(),
          description: description.trim() || undefined,
          trigger,
          params: buildParams(),
          appliesTo,
          plantId: appliesTo === 'plant' ? plantId ?? undefined : undefined,
          sourceSystem: appliesTo === 'equipment' ? sourceSystem : undefined,
          externalId: appliesTo === 'equipment' ? externalId : undefined,
          severity,
        });
      }}
    >
      <label className="block space-y-1">
        <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{t('form.name')}</span>
        <Input required value={name} onChange={(value) => setName(value)} placeholder={t('form.namePlaceholder')} />
      </label>

      <div className="block space-y-1">
        <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{t('form.watches')}</span>
        <SelectPicker
          data={CREATABLE_TRIGGERS.map((tr) => ({ label: t(`trigger.${tr}`, { defaultValue: tr }), value: tr }))}
          value={trigger}
          onChange={(value) => setTrigger((value ?? 'signal-threshold') as AlertTrigger)}
          block
          searchable={false}
          cleanable={false}
          disabled={!!rule}
        />
      </div>

      {trigger === 'signal-threshold' && (
        <div className="grid grid-cols-3 gap-3">
          <label className="block space-y-1 col-span-1">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{t('form.signal')}</span>
            <Input required value={signal} onChange={(value) => setSignal(value)} placeholder="coolant_temperature" />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{t('form.min')}</span>
            <Input type="number" inputMode="decimal" value={min} onChange={(value) => setMin(value)} placeholder={t('form.optional')} />
            {minError && <span className="text-xs text-rose-600 dark:text-rose-400">{minError}</span>}
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{t('form.max')}</span>
            <Input type="number" inputMode="decimal" value={max} onChange={(value) => setMax(value)} placeholder={t('form.optional')} />
            {maxError && <span className="text-xs text-rose-600 dark:text-rose-400">{maxError}</span>}
          </label>
          {/* Negative bounds are kept on purpose (test report MAJ-4a, decided 11 Nov): a
              temperature or a pressure difference goes below zero. Said, so it reads as meant. */}
          <p className="col-span-full text-xs text-slate-400 dark:text-slate-500">{t('form.negativeAllowed')}</p>
        </div>
      )}

      {trigger === 'prediction-severity' && (
        <div className="grid grid-cols-2 gap-3">
          <div className="block space-y-1">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{t('form.firesAtLeast')}</span>
            <SelectPicker
              data={SEVERITY_OPTIONS.map((s) => ({ label: t(`severity.${s}`, { defaultValue: s }), value: s }))}
              value={atLeast}
              onChange={(value) => setAtLeast((value ?? 'high') as AlertRuleSeverity)}
              block
              searchable={false}
              cleanable={false}
            />
          </div>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{t('form.scenario')}</span>
            <Input value={clientScenarioSlug ?? ''} onChange={(value) => setClientScenarioSlug(value)} placeholder={t('form.anyScenario')} />
          </label>
        </div>
      )}

      {trigger === 'no-telemetry' && (
        <p className="text-xs text-slate-400">{t('form.noTelemetryHint')}</p>
      )}

      <div className="grid grid-cols-2 gap-3">
        <div className="block space-y-1">
          <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{t('form.severity')}</span>
          <SelectPicker
            data={SEVERITY_OPTIONS.map((s) => ({ label: t(`severity.${s}`, { defaultValue: s }), value: s }))}
            value={severity}
            onChange={(value) => setSeverity((value ?? 'high') as AlertRuleSeverity)}
            block
            searchable={false}
            cleanable={false}
          />
        </div>
        <div className="block space-y-1">
          <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{t('form.appliesTo')}</span>
          <SelectPicker
            data={[{ label: t('scope.account'), value: 'account' }, { label: t('scope.oneSite'), value: 'plant' }, { label: t('scope.oneMachine'), value: 'equipment' }]}
            value={appliesTo}
            onChange={(value) => setAppliesTo((value ?? 'account') as 'account' | 'plant' | 'equipment')}
            block
            searchable={false}
            cleanable={false}
          />
        </div>
      </div>

      {appliesTo === 'plant' && (
        <div className="block space-y-1">
          <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{t('form.site')}</span>
          <SelectPicker
            data={plants.map((p) => ({ label: p.name, value: p.id }))}
            value={plantId}
            onChange={(value) => setPlantId(value ?? null)}
            block
            searchable
            cleanable={false}
          />
        </div>
      )}

      {appliesTo === 'equipment' && (
        <div className="block space-y-1">
          <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{t('translation:sidebar.equipment')}</span>
          <SelectPicker
            data={equipment.map((e) => ({ label: `${e.name ?? e.externalId} (${e.externalId})`, value: `${e.sourceSystem}|${e.externalId}` }))}
            value={equipmentKey}
            onChange={(value) => setEquipmentKey(value ?? null)}
            block
            searchable
            cleanable={false}
          />
        </div>
      )}

      <label className="block space-y-1">
        <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{t('form.description')}</span>
        <Input as="textarea" rows={2} value={description ?? ''} onChange={(value) => setDescription(value)} />
      </label>

      <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-end gap-3">
        <button type="button" onClick={onCancel} className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-sm font-semibold hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer">
          {t('form.cancel')}
        </button>
        <button type="submit" disabled={!valid()} className="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-sm font-semibold transition-colors disabled:opacity-50 cursor-pointer">
          {rule ? t('form.save') : t('rules.create')}
        </button>
      </div>
    </form>
  );
};
