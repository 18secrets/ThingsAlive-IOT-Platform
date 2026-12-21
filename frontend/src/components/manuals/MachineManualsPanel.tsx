import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, BookOpen, ExternalLink, Plus, RotateCw, Search, X } from 'lucide-react';
import {
  ApiError, EquipmentDocument, ManualHit, ManualSearch, apiArchiveMachineDocument, apiConfirmMachineDocument, apiListMachineDocuments,
  apiMachineDocumentFile, apiMyPermissions, apiReindexMachineDocument, apiRequestMachineDocumentUpload, apiSearchManuals,
} from '../../lib/api';
import { PanelRow, PanelRows } from '../common/PanelRow';
import { Skeleton } from '../common/Skeleton';
import {
  DocumentStatusChip, ErrorLine, HitRow, ICON_BUTTON, OPEN_BUTTON, UploadDocumentModal, documentDetail, isReading, noHitsMessage,
  useOpenManual,
} from './ManualParts';

/** How often a list with a manual still being read looks again. Reading takes minutes, not seconds. */
const POLL_MS = 15_000;

/**
 * A machine's manuals on its page: its type's library manuals and its own documents, a
 * search across them that opens the manual at the page found, and — for someone allowed
 * to change the machine (equipment.write) — attaching, re-reading and archiving its own.
 * A library manual is Things Alive's, managed on the class; here it is read-only.
 */
export const MachineManualsPanel: React.FC<{ sourceSystem: string; externalId: string }> = ({ sourceSystem, externalId }) => {
  const { t } = useTranslation('manuals');
  const [docs, setDocs] = useState<EquipmentDocument[] | null>(null);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [canEdit, setCanEdit] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [result, setResult] = useState<ManualSearch | null>(null);
  const [searchError, setSearchError] = useState<string | undefined>(undefined);
  const { open, error: openError } = useOpenManual();

  const load = () => apiListMachineDocuments(sourceSystem, externalId)
    .then((d) => { setDocs(d); setLoadError(undefined); })
    .catch((err) => setLoadError(err instanceof ApiError ? err.message : t('loadFailed')));

  useEffect(() => {
    setDocs(null); setResult(null); setQuery('');
    load();
    apiMyPermissions().then((p) => setCanEdit(!!p.capabilities['equipment.write'])).catch(() => setCanEdit(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceSystem, externalId]);

  const reading = !!docs?.some(isReading);
  useEffect(() => {
    if (!reading) return undefined;
    const timer = window.setInterval(load, POLL_MS);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reading, sourceSystem, externalId]);

  async function search(e?: React.FormEvent) {
    e?.preventDefault();
    const q = query.trim();
    if (!q) return;
    setSearching(true);
    setSearchError(undefined);
    try {
      setResult(await apiSearchManuals(sourceSystem, externalId, q));
    } catch (err) {
      setSearchError(err instanceof ApiError ? err.message : t('search.failed'));
    } finally {
      setSearching(false);
    }
  }

  async function act(doc: EquipmentDocument, action: 'archive' | 'reindex') {
    if (action === 'archive' && !window.confirm(t('confirmArchive', { title: doc.title }))) return;
    setBusyId(doc.id);
    setActionError(undefined);
    try {
      await (action === 'archive' ? apiArchiveMachineDocument : apiReindexMachineDocument)(sourceSystem, externalId, doc.id);
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : t('actionFailed'));
    } finally {
      setBusyId(null);
    }
  }

  const openHit = (hit: ManualHit) => open(() => apiMachineDocumentFile(sourceSystem, externalId, hit.documentId, hit.page));

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-3" data-purpose="machine-manuals">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-800 dark:text-slate-100"><BookOpen className="w-4 h-4" />{t('title')}</p>
        {canEdit && (
          <button type="button" onClick={() => setUploading(true)}
            className="inline-flex items-center gap-1 text-xs font-medium text-sky-700 dark:text-sky-400 hover:underline cursor-pointer">
            <Plus className="w-3.5 h-3.5" />{t('attach')}
          </button>
        )}
      </div>

      {docs && docs.some((d) => d.status === 'ready') && (
        <form onSubmit={search} className="flex items-center gap-2" role="search">
          <div className="relative flex-1 min-w-0">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} maxLength={500}
              placeholder={t('search.placeholder')} aria-label={t('search.label')}
              className="w-full h-8 pl-8 pr-8 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:border-sky-400" />
            {(query || result) && (
              <button type="button" onClick={() => { setQuery(''); setResult(null); setSearchError(undefined); }}
                aria-label={t('search.clear')} title={t('search.clear')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer">
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <button type="submit" disabled={searching || !query.trim()}
            className="h-8 px-3 text-xs font-semibold whitespace-nowrap rounded-lg bg-sky-600 hover:bg-sky-700 text-white disabled:opacity-50 cursor-pointer">
            {searching ? t('search.searching') : t('search.button')}
          </button>
        </form>
      )}

      <ErrorLine message={searchError ?? openError ?? actionError} />

      {result && (
        <div className="space-y-1">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{t('search.results', { query: result.query })}</p>
          {result.hits.length === 0
            ? <p className="text-xs text-slate-500 dark:text-slate-400">{noHitsMessage(t, result.coverage)}</p>
            : <PanelRows>{result.hits.map((h) => <HitRow key={`${h.documentId}-${h.page}-${h.rank}`} hit={h} onOpen={openHit} />)}</PanelRows>}
        </div>
      )}

      {loadError ? <p className="text-xs text-slate-500 dark:text-slate-400">{loadError}</p>
        : !docs ? <Skeleton lines={2} />
          : docs.length === 0 ? <p className="text-xs text-slate-500 dark:text-slate-400">{canEdit ? t('emptyCanAttach') : t('empty')}</p>
            : (
              <div className="space-y-1">
                {result && <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 pt-1">{t('attached')}</p>}
                <PanelRows>
                  {docs.map((d) => (
                    <PanelRow key={d.id} title={d.title}
                      detail={d.status === 'failed' && d.note ? `${documentDetail(t, d)} · ${d.note}` : documentDetail(t, d)}
                      right={(
                        <div className="flex items-center justify-end gap-1.5 flex-wrap">
                          <DocumentStatusChip status={d.status} />
                          {d.status === 'ready' && (
                            <button type="button" className={OPEN_BUTTON} onClick={() => open(() => apiMachineDocumentFile(sourceSystem, externalId, d.id))}>
                              <ExternalLink className="w-3.5 h-3.5" />{t('open')}
                            </button>
                          )}
                          {canEdit && d.scope === 'machine' && (d.status === 'failed' || d.status === 'ready') && (
                            <button type="button" className={ICON_BUTTON} disabled={busyId === d.id} onClick={() => act(d, 'reindex')}
                              title={t('reindex')} aria-label={t('reindex')}><RotateCw className="w-3.5 h-3.5" /></button>
                          )}
                          {canEdit && d.scope === 'machine' && (
                            <button type="button" className={ICON_BUTTON} disabled={busyId === d.id} onClick={() => act(d, 'archive')}
                              title={t('archive')} aria-label={t('archive')}><Archive className="w-3.5 h-3.5" /></button>
                          )}
                        </div>
                      )} />
                  ))}
                </PanelRows>
              </div>
            )}

      <UploadDocumentModal
        isOpen={uploading}
        onClose={() => setUploading(false)}
        subtitle={t('form.machineSubtitle')}
        requestUpload={(input) => apiRequestMachineDocumentUpload(sourceSystem, externalId, input)}
        confirm={(id) => apiConfirmMachineDocument(sourceSystem, externalId, id)}
        onDone={() => { setUploading(false); load(); }}
      />
    </div>
  );
};
