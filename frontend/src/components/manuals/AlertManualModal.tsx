import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, ManualHit, ManualSearch, apiAlertManualReferences, apiMachineDocumentFile } from '../../lib/api';
import { Modal } from '../common/Modal';
import { PanelRows } from '../common/PanelRow';
import { Skeleton } from '../common/Skeleton';
import { ErrorLine, HitRow, noHitsMessage, useOpenManual } from './ManualParts';

export interface AlertForManual { id: string; sourceSystem: string; externalId: string; ruleName: string; machineName: string }

/**
 * What the machine's manuals say about one alert: the pages the server finds with the
 * alert's own words (rule, description, summary, recommended action), each opening the
 * manual at its page. It cites; it does not change the recommendation, whose evidence
 * is fixed when it is made.
 */
export const AlertManualModal: React.FC<{ alert: AlertForManual | null; onClose: () => void }> = ({ alert, onClose }) => {
  const { t } = useTranslation('manuals');
  const [result, setResult] = useState<ManualSearch | null>(null);
  const [error, setError] = useState<string | undefined>(undefined);
  const { open, error: openError } = useOpenManual();

  useEffect(() => {
    setResult(null);
    setError(undefined);
    if (!alert) return;
    let live = true;
    apiAlertManualReferences(alert.sourceSystem, alert.externalId, alert.id)
      .then((r) => { if (live) setResult(r); })
      .catch((err) => { if (live) setError(err instanceof ApiError ? err.message : t('alert.failed')); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [alert?.id]);

  const openHit = (hit: ManualHit) => alert && open(() => apiMachineDocumentFile(alert.sourceSystem, alert.externalId, hit.documentId, hit.page));

  return (
    <Modal isOpen={alert !== null} onClose={onClose} title={t('alert.title')}
      subtitle={alert ? t('alert.subtitle', { rule: alert.ruleName, machine: alert.machineName }) : undefined} maxWidth="max-w-2xl">
      <div className="space-y-3">
        <ErrorLine message={error ?? openError} />
        {!result && !error ? <Skeleton lines={3} />
          : result && result.hits.length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">{noHitsMessage(t, result.coverage)}</p>
            : result && (
              <>
                <PanelRows>{result.hits.map((h) => <HitRow key={`${h.documentId}-${h.page}-${h.rank}`} hit={h} onOpen={openHit} />)}</PanelRows>
                <p className="text-xs text-slate-500 dark:text-slate-400">{t('alert.footnote')}</p>
              </>
            )}
      </div>
    </Modal>
  );
};
