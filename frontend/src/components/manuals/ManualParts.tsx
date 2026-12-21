import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, ExternalLink, Upload } from 'lucide-react';
import {
  ApiError, DOCUMENT_KINDS, DocumentFile, DocumentInput, DocumentKind, DocumentUpload, EquipmentDocument, MAX_DOCUMENT_BYTES,
  ManualHit, ManualSearch,
} from '../../lib/api';
import { Chip, ChipTone } from '../common/Chip';
import { Modal } from '../common/Modal';
import { PanelRow } from '../common/PanelRow';

const STATUS_TONE: Record<EquipmentDocument['status'], ChipTone> = {
  upload_pending: 'slate', queued: 'sky', indexing: 'sky', ready: 'emerald', failed: 'rose', archived: 'slate',
};

/** Still on its way to ready: the lists look again until it gets there. */
export const isReading = (d: EquipmentDocument) => d.status === 'queued' || d.status === 'indexing';

export const DocumentStatusChip: React.FC<{ status: EquipmentDocument['status'] }> = ({ status }) => {
  const { t } = useTranslation('manuals');
  return <Chip tone={STATUS_TONE[status]}>{t(`status.${status}`)}</Chip>;
};

/**
 * "Operator manual · Library · 162 pages", the second line of a document's row. On the
 * class's own page every document is the library's, so it leaves the scope out there.
 */
export function documentDetail(t: (k: string, o?: Record<string, unknown>) => string, d: EquipmentDocument, withScope = true): string {
  const parts = [t(`kind.${d.kind}`), ...(withScope ? [t(`scope.${d.scope}`)] : [])];
  if (d.pageCount) parts.push(t('pages', { count: d.pageCount }));
  if (d.status === 'ready' && d.pages && d.pages.read > 0) parts.push(t('scannedPages', { count: d.pages.read }));
  if (d.status === 'ready' && d.pages && d.pages.unreadable > 0) parts.push(t('unreadablePages', { count: d.pages.unreadable }));
  return parts.join(' · ');
}

/**
 * Opens a manual in a new tab, at a page when there is one. The tab is opened first, on
 * the click, and pointed at the file once its link arrives: a tab opened after waiting
 * for the server is one the browser counts as a pop-up and blocks. The link is a
 * short-lived signed URL, so it is asked for on each click rather than kept in the page.
 */
export function useOpenManual(): { open: (fetchFile: () => Promise<DocumentFile>) => void; error: string | undefined } {
  const { t } = useTranslation('manuals');
  const [error, setError] = useState<string | undefined>(undefined);
  const open = (fetchFile: () => Promise<DocumentFile>) => {
    setError(undefined);
    const tab = window.open('', '_blank');
    if (!tab) { setError(t('popupBlocked')); return; }
    fetchFile()
      .then((f) => { tab.opener = null; tab.location.href = f.viewerUrl; })
      .catch((err) => { tab.close(); setError(err instanceof ApiError ? err.message : t('openFailed')); });
  };
  return { open, error };
}

export const ErrorLine: React.FC<{ message: string | undefined }> = ({ message }) => (message ? (
  <div role="alert" className="flex items-start gap-2 text-xs text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 rounded-lg px-3 py-2">
    <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" /><span className="break-words min-w-0">{message}</span>
  </div>
) : null);

export const OPEN_BUTTON = 'inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold whitespace-nowrap rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-sky-300 cursor-pointer disabled:opacity-50';
export const ICON_BUTTON = 'p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:text-sky-600 hover:border-sky-300 cursor-pointer disabled:opacity-50';

/**
 * One passage a search found: where it is (title, PDF page), the passage itself, and a
 * button that opens the manual at that page. A scanned page says so, because its text is
 * a model's reading and a number in it is worth checking against the page.
 */
export const HitRow: React.FC<{ hit: ManualHit; onOpen: (hit: ManualHit) => void }> = ({ hit, onOpen }) => {
  const { t } = useTranslation('manuals');
  return (
    <PanelRow
      title={`${hit.title} · ${t('page', { page: hit.page })}`}
      detail={(
        <span className="block">
          {/* The clamp is on its own element: `block` would override the box display it
              needs, and the scanned-page warning must never be the part that gets cut. */}
          <span className="whitespace-pre-line break-words line-clamp-4">
            {hit.matchedBy.includes('definition') && <span className="font-semibold text-sky-700 dark:text-sky-400">{t('search.definition')} · </span>}
            {hit.text}
          </span>
          {hit.extraction === 'read' && <span className="block text-amber-700 dark:text-amber-400 mt-0.5">{t('search.scanned')}</span>}
        </span>
      )}
      right={(
        <button type="button" onClick={() => onOpen(hit)} className={OPEN_BUTTON} aria-label={t('openAtPage', { page: hit.page })}>
          <ExternalLink className="w-3.5 h-3.5" /><span className="hidden sm:inline">{t('openAtPage', { page: hit.page })}</span>
          <span className="sm:hidden">{t('page', { page: hit.page })}</span>
        </button>
      )}
    />
  );
};

/** What to say when a search found nothing: no manuals, manuals still being read, or manuals that do not cover it. */
export function noHitsMessage(t: (k: string, o?: Record<string, unknown>) => string, coverage: ManualSearch['coverage']): string {
  if (coverage.documents === 0) return t('search.noManuals');
  if (coverage.ready === 0 && coverage.waiting > 0) return t('search.allWaiting', { count: coverage.waiting });
  const base = t('search.none');
  return coverage.waiting > 0 ? `${base} ${t('search.someWaiting', { count: coverage.waiting })}` : base;
}

const FIELD = 'w-full h-8 px-2.5 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:border-sky-400';
const LABEL = 'block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1';

/**
 * Attach a PDF: a title and a type, then the file goes straight to storage on a presigned
 * URL (the server never holds it in memory) and is confirmed, as a class's 3-D model is.
 * Reading it happens afterwards on the server; the list shows its progress.
 */
export const UploadDocumentModal: React.FC<{
  isOpen: boolean;
  onClose: () => void;
  subtitle: string;
  requestUpload: (input: DocumentInput) => Promise<DocumentUpload>;
  confirm: (id: string) => Promise<EquipmentDocument>;
  onDone: (doc: EquipmentDocument) => void;
}> = ({ isOpen, onClose, subtitle, requestUpload, confirm, onDone }) => {
  const { t } = useTranslation('manuals');
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<DocumentKind>('manual');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const limitMb = MAX_DOCUMENT_BYTES / 1048576;

  const reset = () => { setTitle(''); setKind('manual'); setFile(null); setError(undefined); };
  const close = () => { if (!busy) { reset(); onClose(); } };

  function choose(f: File | undefined) {
    setError(undefined);
    if (!f) return;
    // Browsers agree on application/pdf; the extension covers one that reports nothing.
    if (f.type !== 'application/pdf' && !f.name.toLowerCase().endsWith('.pdf')) { setFile(null); setError(t('form.notPdf')); return; }
    if (f.size > MAX_DOCUMENT_BYTES) {
      setFile(null);
      setError(t('form.tooLarge', { size: (f.size / 1048576).toFixed(1), limit: limitMb }));
      return;
    }
    setFile(f);
    if (!title.trim()) setTitle(f.name.replace(/\.pdf$/i, ''));
  }

  async function submit() {
    if (!title.trim()) { setError(t('form.needTitle')); return; }
    if (!file) { setError(t('form.needFile')); return; }
    setBusy(true);
    setError(undefined);
    try {
      const target = await requestUpload({ title: title.trim(), kind, contentType: 'application/pdf' });
      const put = await fetch(target.uploadUrl, { method: target.method, headers: target.headers, body: file });
      if (!put.ok) throw new Error(t('form.storageRefused', { status: put.status }));
      const doc = await confirm(target.document.id);
      reset();
      onDone(doc);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('form.failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal isOpen={isOpen} onClose={close} title={t('form.title')} subtitle={subtitle} maxWidth="max-w-lg">
      <div className="space-y-4">
        <div>
          <label htmlFor="manual-file" className={LABEL}>{t('form.file')}</label>
          <label htmlFor="manual-file" className={`flex items-center gap-2 px-3 py-2 rounded-lg border border-dashed border-slate-300 dark:border-slate-700 text-sm cursor-pointer hover:border-sky-400 ${busy ? 'opacity-50 pointer-events-none' : ''}`}>
            <Upload className="w-4 h-4 text-slate-500 shrink-0" />
            <span className={`truncate min-w-0 ${file ? 'text-slate-800 dark:text-slate-100' : 'text-slate-500 dark:text-slate-400'}`}>
              {file ? `${file.name} · ${(file.size / 1048576).toFixed(1)} MB` : t('form.choose', { limit: limitMb })}
            </span>
          </label>
          <input id="manual-file" type="file" accept="application/pdf,.pdf" className="sr-only"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; choose(f); }} />
        </div>
        <div>
          <label htmlFor="manual-title" className={LABEL}>{t('form.name')}</label>
          <input id="manual-title" className={FIELD} value={title} maxLength={200} disabled={busy}
            placeholder={t('form.namePlaceholder')} onChange={(e) => setTitle(e.target.value)} />
        </div>
        <div>
          <label htmlFor="manual-kind" className={LABEL}>{t('form.kind')}</label>
          <select id="manual-kind" className={FIELD} value={kind} disabled={busy} onChange={(e) => setKind(e.target.value as DocumentKind)}>
            {DOCUMENT_KINDS.map((k) => <option key={k} value={k}>{t(`kind.${k}`)}</option>)}
          </select>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">{t('form.afterUpload')}</p>
        <ErrorLine message={error} />
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <button type="button" onClick={close} disabled={busy}
            className="px-3.5 py-2 text-sm font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer">
            {t('form.cancel')}
          </button>
          <button type="button" onClick={submit} disabled={busy}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-semibold rounded-lg bg-sky-600 hover:bg-sky-700 text-white disabled:opacity-50 cursor-pointer">
            <Upload className="w-4 h-4" />{busy ? t('form.uploading') : t('form.upload')}
          </button>
        </div>
      </div>
    </Modal>
  );
};
