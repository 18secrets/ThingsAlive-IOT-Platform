import React, { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Activity, Bell, BookOpen, Fuel, GitBranch, Image as ImageIcon, Radio } from 'lucide-react';
import {
  AlertRuleTemplate, AlertRuleTemplateInput, CausalChain, CausalChainInput, EquipmentClass, Scenario, ScenarioInput,
} from '../lib/api';
import { usePageHeader } from '../lib/PageHeaderContext';
import { ClassScenariosPanel } from '../components/admin/class-detail/ClassScenariosPanel';
import { ClassAlertTemplatesPanel } from '../components/admin/class-detail/ClassAlertTemplatesPanel';
import { ClassCausalChainsPanel } from '../components/admin/class-detail/ClassCausalChainsPanel';
import { ClassVisualPanel } from '../components/admin/class-detail/ClassVisualPanel';
import { ClassModelPanel } from '../components/admin/class-detail/ClassModelPanel';
import { ClassFuelFiguresPanel } from '../components/admin/class-detail/ClassFuelFiguresPanel';
import { ClassManualsPanel } from '../components/manuals/ClassManualsPanel';
import { representativeOf } from '../lib/classVersion';

type DetailTab = 'signals' | 'predictions' | 'alerts' | 'chains' | 'visual' | 'fuel' | 'manuals';

interface EquipmentClassDetailPageProps {
  classes: EquipmentClass[];
  scenarios: Scenario[];
  scenariosError?: string;
  onCreateScenario: (slug: string, equipmentClassSlug: string, input: ScenarioInput) => Promise<Scenario>;
  onUpdateScenario: (slug: string, input: ScenarioInput) => Promise<Scenario>;
  onPublishScenario: (slug: string) => Promise<void>;
  alertTemplates: AlertRuleTemplate[];
  alertTemplatesError?: string;
  onCreateAlertTemplate: (slug: string, equipmentClassSlug: string, input: AlertRuleTemplateInput) => Promise<AlertRuleTemplate>;
  onUpdateAlertTemplate: (slug: string, input: AlertRuleTemplateInput) => Promise<AlertRuleTemplate>;
  onPublishAlertTemplate: (slug: string) => Promise<void>;
  onRetireAlertTemplate: (slug: string) => Promise<void>;
  causalChains: CausalChain[];
  causalChainsError?: string;
  onCreateCausalChain: (slug: string, input: CausalChainInput) => Promise<CausalChain>;
  onPublishCausalChain: (slug: string) => Promise<void>;
}

/** The draft in progress if any, else the latest published version, else whatever's left. */
function representativeForSlug(rows: EquipmentClass[], slug: string): EquipmentClass | undefined {
  const versions = rows.filter((c) => c.slug === slug);
  return versions.length ? representativeOf(versions) : undefined;
}

export const EquipmentClassDetailPage: React.FC<EquipmentClassDetailPageProps> = ({
  classes, scenarios, scenariosError, onCreateScenario, onUpdateScenario, onPublishScenario,
  alertTemplates, alertTemplatesError, onCreateAlertTemplate, onUpdateAlertTemplate,
  onPublishAlertTemplate, onRetireAlertTemplate,
  causalChains, causalChainsError, onCreateCausalChain, onPublishCausalChain,
}) => {
  const { slug } = useParams<{ slug: string }>();
  const navigate = useNavigate();
  const { t } = useTranslation('catalog');
  const [tab, setTab] = useState<DetailTab>('predictions');

  usePageHeader({
    title: t('classDetail.title'),
    subtitle: t('classDetail.subtitle'),
    breadcrumb: t('classDetail.breadcrumb'),
    onBack: () => navigate('/admin/category'),
  });

  const cls = slug ? representativeForSlug(classes, slug) : undefined;
  if (!cls) {
    return (
      <div className="max-w-lg mx-auto py-16 text-center text-slate-400 text-sm">
        <p>{t('classDetail.notFound')}</p>
        <button onClick={() => navigate('/admin/category')} className="mt-3 text-sky-600 dark:text-sky-400 font-semibold text-xs cursor-pointer">
          {t('classDetail.back')}
        </button>
      </div>
    );
  }

  const scenariosForClass = scenarios.filter((s) => s.equipmentClassSlug === cls.slug);
  const alertTemplatesForClass = alertTemplates.filter((a) => a.equipmentClassSlug === cls.slug);
  const causalChainsForClass = causalChains.filter((c) => c.equipmentClassSlug === cls.slug);
  const availableSignals = cls.expectedSignals.map((s) => s.signal);

  const tabs: { id: DetailTab; label: string; icon: React.FC<{ className?: string }>; count?: number }[] = [
    // The signals the type asks every machine to map, and which it requires: nowhere on
    // this page before, so a type with none looked complete here and blocked mapping on
    // every machine (TC_276).
    { id: 'signals', label: t('classDetail.tabs.signals'), icon: Radio, count: cls.expectedSignals.length },
    { id: 'predictions', label: t('classDetail.tabs.predictions'), icon: Activity, count: scenariosForClass.length },
    { id: 'alerts', label: t('classDetail.tabs.alerts'), icon: Bell, count: alertTemplatesForClass.length },
    { id: 'chains', label: t('classDetail.tabs.chains'), icon: GitBranch, count: causalChainsForClass.length },
    { id: 'visual', label: t('classDetail.tabs.visual'), icon: ImageIcon },
    { id: 'fuel', label: t('classDetail.tabs.fuel'), icon: Fuel },
    { id: 'manuals', label: t('classDetail.tabs.manuals'), icon: BookOpen },
  ];

  return (
    <div className="space-y-3" data-purpose="equipment-class-detail">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs">
        <div className="flex items-start justify-between flex-wrap gap-3">
          <div>
            <div className="flex items-center gap-2 mb-1">
              <span className="font-mono text-xs font-semibold text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/60 px-2 py-0.5 rounded border border-sky-200 dark:border-sky-800">
                #{cls.slug} · v{cls.version}
              </span>
              {cls.category && <span className="text-xs text-slate-400">{cls.category}</span>}
            </div>
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white">{cls.name}</h2>
            {cls.description && <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-xl">{cls.description}</p>}
          </div>
        </div>
      </div>

      {/* Wraps on a phone: in one row the tabs ran past the screen edge. */}
      <div className="flex flex-wrap items-center gap-2.5">
        {tabs.map((dt) => {
          const Icon = dt.icon;
          const isActive = tab === dt.id;
          return (
            <button
              key={dt.id}
              onClick={() => setTab(dt.id)}
              className={`px-4 py-2 text-sm font-medium rounded-lg border transition-all flex items-center gap-2 cursor-pointer ${
                isActive
                  ? 'bg-sky-100 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border-sky-300 dark:border-sky-700 shadow-xs font-semibold'
                  : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              <Icon className={`w-4 h-4 ${isActive ? 'text-sky-600 dark:text-sky-400' : 'text-slate-500 dark:text-slate-400'}`} />
              <span>{dt.label}</span>
              {dt.count !== undefined && (
                <span className="text-[0.6875rem] px-1.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">{dt.count}</span>
              )}
            </button>
          );
        })}
      </div>

      {tab === 'signals' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs">
          {cls.expectedSignals.length === 0 ? (
            <p className="text-sm text-amber-700 dark:text-amber-300">{t('classDetail.signals.none')}</p>
          ) : (
            <>
              {!cls.expectedSignals.some((s) => s.required) && (
                <p className="mb-3 text-sm text-amber-700 dark:text-amber-300">{t('classDetail.signals.noneRequired')}</p>
              )}
              <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                {cls.expectedSignals.map((s) => (
                  <li key={s.signal} className="py-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="font-mono text-sm text-slate-800 dark:text-slate-100 break-all">{s.signal}</span>
                    {s.unit && <span className="text-xs text-slate-500 dark:text-slate-400">{s.unit}</span>}
                    <span className={`ml-auto text-xs px-2 py-0.5 rounded-full border ${s.required
                      ? 'bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800'
                      : 'bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'}`}>
                      {s.required ? t('classDetail.signals.required') : t('classDetail.signals.optional')}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {tab === 'predictions' && (
        <ClassScenariosPanel
          equipmentClassSlug={cls.slug}
          availableSignals={availableSignals}
          scenarios={scenariosForClass}
          error={scenariosError}
          onCreate={onCreateScenario}
          onUpdate={onUpdateScenario}
          onPublish={onPublishScenario}
        />
      )}
      {tab === 'alerts' && (
        <ClassAlertTemplatesPanel
          equipmentClassSlug={cls.slug}
          availableSignals={availableSignals}
          templates={alertTemplatesForClass}
          error={alertTemplatesError}
          onCreate={onCreateAlertTemplate}
          onUpdate={onUpdateAlertTemplate}
          onPublish={onPublishAlertTemplate}
          onRetire={onRetireAlertTemplate}
        />
      )}
      {tab === 'chains' && (
        <ClassCausalChainsPanel
          equipmentClassSlug={cls.slug}
          availableSignals={availableSignals}
          chains={causalChainsForClass}
          error={causalChainsError}
          onCreate={onCreateCausalChain}
          onPublish={onPublishCausalChain}
        />
      )}
      {tab === 'visual' && (
        <div className="space-y-4">
          <ClassVisualPanel key={`${cls.slug}-${cls.version}`} slug={cls.slug} version={cls.version} isDraft={cls.status === 'draft'} />
          <ClassModelPanel key={`model-${cls.slug}-${cls.version}`} slug={cls.slug} version={cls.version} isDraft={cls.status === 'draft'} />
        </div>
      )}
      {tab === 'fuel' && <ClassFuelFiguresPanel slug={cls.slug} version={cls.version} />}
      {tab === 'manuals' && <ClassManualsPanel slug={cls.slug} />}
    </div>
  );
};
