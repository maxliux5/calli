import { useEffect, useState } from 'react';
import type { Api, FailureDiagnosis, RecoveryCode, Thread } from '../api';
import { copyText } from '../clipboard';
import { t } from '../i18n';
import { IconAlert, IconCheck, IconChevron, IconClose, IconCopy, IconRefresh } from './icons';

const DISMISS_PREFIX = 'calli.model-recovery.dismissed:';

function dismissedAt(threadId: string): string | null {
  try { return window.localStorage.getItem(DISMISS_PREFIX + threadId); } catch { return null; }
}

function rememberDismiss(threadId: string, at: string): void {
  try { window.localStorage.setItem(DISMISS_PREFIX + threadId, at); } catch { /* private storage can be unavailable */ }
}

function diagnosisTitle(code: RecoveryCode): string {
  switch (code) {
    case 'model_unsupported': return t('recovery.modelUnsupported.title');
    case 'not_logged_in': return t('recovery.notLoggedIn.title');
    case 'auth_failed': return t('recovery.authFailed.title');
    case 'quota_exhausted': return t('recovery.quotaExhausted.title');
    case 'gateway_error': return t('recovery.gatewayError.title');
    default: return t('recovery.unknown.title');
  }
}

function diagnosisHint(code: RecoveryCode): string {
  switch (code) {
    case 'model_unsupported': return t('recovery.modelUnsupported.hint');
    case 'not_logged_in': return t('recovery.notLoggedIn.hint');
    case 'auth_failed': return t('recovery.authFailed.hint');
    case 'quota_exhausted': return t('recovery.quotaExhausted.hint');
    case 'gateway_error': return t('recovery.gatewayError.hint');
    default: return t('recovery.unknown.hint');
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ModelRecoveryCard({ thread, api, onFix, onRestored }: {
  thread: Thread;
  api: Api;
  onFix: (target: 'model' | 'account') => void;
  onRestored: (thread: Thread) => void;
}) {
  const diagnosis: FailureDiagnosis | null | undefined = thread.failureDiagnosis;
  const errorAt = diagnosis?.at ?? thread.restoredFailureAt ?? '';
  const [closedAt, setClosedAt] = useState(() => dismissedAt(thread.id));
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restored, setRestored] = useState(false);
  const [finished, setFinished] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    setClosedAt(dismissedAt(thread.id));
    setDetailsOpen(false);
    setRawOpen(false);
    setRestored(false);
    setFinished(false);
    setActionError('');
  }, [thread.id, errorAt]);

  useEffect(() => {
    if (!restored) return;
    const timer = window.setTimeout(() => setFinished(true), 2200);
    return () => window.clearTimeout(timer);
  }, [restored]);

  if (restored && !finished) {
    return <div className="model-recovery-success" role="status"><IconCheck size={14} /><span>{t('recovery.restored')}</span></div>;
  }
  if (!diagnosis || finished || restored || closedAt === errorAt) return null;

  const close = () => {
    rememberDismiss(thread.id, errorAt);
    setClosedAt(errorAt);
  };
  const restore = async () => {
    setRestoring(true);
    setActionError('');
    try {
      const result = await api.restoreLastGood(thread.id);
      rememberDismiss(thread.id, errorAt);
      setClosedAt(errorAt);
      setRestored(true);
      onRestored(result.thread);
    } catch (error) {
      setActionError(t('recovery.restoreFailed', errorText(error)));
    } finally {
      setRestoring(false);
    }
  };
  const copy = async () => {
    const ok = await copyText(diagnosis.rawError || thread.failure?.message || '');
    setCopyState(ok ? 'copied' : 'failed');
    if (!ok) setActionError(t('recovery.copyFailed'));
    if (ok) window.setTimeout(() => setCopyState('idle'), 1600);
  };
  const time = new Date(errorAt);
  const timeText = Number.isNaN(time.getTime()) ? '' : time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  return (
    <section className="model-recovery-card" role="status" data-testid="model-recovery-card" data-code={diagnosis.code}>
      <div className="model-recovery-head">
        <IconAlert size={17} />
        <div className="model-recovery-message">
          <div className="model-recovery-title"><span>{diagnosis.agentLabel}</span><span aria-hidden="true">·</span><strong>{diagnosisTitle(diagnosis.code)}</strong></div>
          <p>{diagnosisHint(diagnosis.code)}</p>
        </div>
        <button type="button" className="model-recovery-close" aria-label={t('recovery.dismiss')} title={t('recovery.dismiss')} onClick={close}>
          <IconClose size={14} />
        </button>
      </div>
      <div className="model-recovery-actions">
        <button type="button" className="model-recovery-fix" onClick={() => onFix(diagnosis.code === 'not_logged_in' || diagnosis.code === 'auth_failed' ? 'account' : 'model')}>
          {t('recovery.fix')}
        </button>
        {diagnosis.canRestoreLastGood && (
          <button type="button" className="model-recovery-restore" onClick={() => void restore()} disabled={restoring}>
            <IconRefresh size={13} />
            <span>{restoring ? t('recovery.restoring') : t('recovery.restore')}</span>
          </button>
        )}
        <button type="button" className="model-recovery-details-toggle" aria-expanded={detailsOpen} onClick={() => setDetailsOpen(value => !value)}>
          <span>{detailsOpen ? t('recovery.hideDetails') : t('recovery.details')}</span>
          <IconChevron size={12} open={detailsOpen} />
        </button>
      </div>
      {actionError && <p className="model-recovery-action-error" role="alert">{actionError}</p>}
      {detailsOpen && (
        <div className="model-recovery-details">
          <div className="model-recovery-meta">
            {timeText && <span>{t('recovery.time', timeText)}</span>}
            <button type="button" className="model-recovery-raw-toggle" aria-expanded={rawOpen} onClick={() => setRawOpen(value => !value)}>
              <span>{rawOpen ? t('recovery.hideRaw') : t('recovery.raw')}</span>
              <IconChevron size={11} open={rawOpen} />
            </button>
          </div>
          {rawOpen && (
            <div className="model-recovery-raw-wrap">
              <pre className="model-recovery-raw"><code>{diagnosis.rawError || thread.failure?.message || ''}</code></pre>
              <button type="button" className="model-recovery-copy" onClick={() => void copy()} aria-label={copyState === 'copied' ? t('recovery.copied') : copyState === 'failed' ? t('recovery.copyFailed') : t('recovery.copy')}>
                {copyState === 'copied' ? <IconCheck size={13} /> : <IconCopy size={13} />}
                <span>{copyState === 'copied' ? t('recovery.copied') : t('recovery.copy')}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
