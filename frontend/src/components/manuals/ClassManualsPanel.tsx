import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, BookOpen, ExternalLink, RotateCw, Upload } from 'lucide-react';
import {
  ApiError, EquipmentDocument, apiArchiveClassDocument, apiClassDocumentFile, apiConfirmClassDocument, apiListClassDocuments,
  apiReindexClassDocument, apiRequestClassDocumentUpload,
} from '../../lib/api';
import { useAuth } from '../../lib/AuthProvider';
import { staffMay } from '../../lib/pageAccess';
import { appLocale, appTimeZone } from '../../lib/dateLocale';
import { PanelRow, PanelRows } from '../common/PanelRow';
import { Skeleton } from '../common/Skeleton';
import { DocumentStatusChip, ErrorLine, ICON_BUTTON, OPEN_BUTTON, UploadDocumentModal, documentDetail, isReading, useOpenManual } from './ManualParts';

const POLL_MS = 15_000;

/**
 * A library class's manuals (D68), on the class page beside its visuals. One upload here
 * serves every machine of this type in every account that has one, which is why it is
 * Things Alive's to manage (catalog.write); a role without it sees the list and opens
 * the files. Manuals belong to the class, not to a version: a new version keeps them.
 */
export const ClassManualsPanel: React.FC<{ slug: string }> = ({ slug }) => {
  const { t } = useTranslation('manuals');
  const { authUser } = useAuth();
  const canEdit = staffMay(authUser, 'catalog.write');
  const [docs, setDocs] = useState<EquipmentDocument[] | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const [uploading, setUploading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const { open, error: openError } = useOpenManual();

  const load = () => apiListClassDocuments(slug, showArchived)
    .then((d) => { setDocs(d); setLoadError(undefined); })
    .catch((err) => setLoadError(err instanceof ApiError ? err.message : t('loadFailed')));

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [slug, showArchived]);

  const reading = !!docs?.some(isReading);
  useEffect(() => {
    if (!reading) return undefined;
    const timer = window.setInterval(load, POLL_MS);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reading, slug, showArchived]);

  async function act(doc: EquipmentDocument, action: 'archive' | 'reindex') {
    if (action === 'archive' && !window.confirm(t('class.confirmArchive', { title: doc.title }))) return;
    setBusyId(doc.id);
    setActionError(undefined);
    try {
      await (action === 'archive' ? apiArchiveClassDocument : apiReindexClassDocument)(slug, doc.id);
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : t('actionFailed'));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs space-y-4" data-purpose="class-manuals">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <h3 className="font-semibold text-slate-900 dark:text-white text-base flex items-center gap-2"><BookOpen className="w-4 h-4 text-sky-600" />{t('class.heading')}</h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">{t('class.help')}</p>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
            {t('class.showArchived')}
          </label>
          {canEdit && (
            <button type="button" onClick={() => setUploading(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:border-sky-300 cursor-pointer">
              <Upload className="w-4 h-4" />{t('class.upload')}
            </button>
          )}
        </div>
      </div>

      <ErrorLine message={openError ?? actionError} />

      {loadError ? <p className="text-sm text-slate-500 dark:text-slate-400">{loadError}</p>
        : !docs ? <Skeleton lines={2} />
          : docs.length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">{canEdit ? t('class.emptyCanUpload') : t('class.empty')}</p>
            : (
              <PanelRows>
                {docs.map((d) => (
                  <PanelRow key={d.id} title={d.title}
                    detail={[
                      documentDetail(t, d, false),
                      t('class.uploaded', { date: new Date(d.uploadedAt).toLocaleDateString(appLocale(), { timeZone: appTimeZone() }) }),
                      ...(d.note && (d.status === 'failed' || d.status === 'ready') ? [d.note] : []),
                    ].join(' · ')}
                    right={(
                      <div className="flex items-center justify-end gap-1.5 flex-wrap">
                        <DocumentStatusChip status={d.status} />
                        {d.status === 'ready' && (
                          <button type="button" className={OPEN_BUTTON} onClick={() => open(() => apiClassDocumentFile(slug, d.id))}>
                            <ExternalLink className="w-3.5 h-3.5" />{t('open')}
                          </button>
                        )}
                        {canEdit && (d.status === 'failed' || d.status === 'ready') && (
                          <button type="button" className={ICON_BUTTON} disabled={busyId === d.id} onClick={() => act(d, 'reindex')}
                            title={t('reindex')} aria-label={t('reindex')}><RotateCw className="w-3.5 h-3.5" /></button>
                        )}
                        {canEdit && d.status !== 'archived' && (
                          <button type="button" className={ICON_BUTTON} disabled={busyId === d.id} onClick={() => act(d, 'archive')}
                            title={t('archive')} aria-label={t('archive')}><Archive className="w-3.5 h-3.5" /></button>
                        )}
                      </div>
                    )} />
                ))}
              </PanelRows>
            )}

      <UploadDocumentModal
        isOpen={uploading}
        onClose={() => setUploading(false)}
        subtitle={t('form.classSubtitle')}
        requestUpload={(input) => apiRequestClassDocumentUpload(slug, input)}
        confirm={(id) => apiConfirmClassDocument(slug, id)}
        onDone={() => { setUploading(false); load(); }}
      />
    </div>
  );
};
