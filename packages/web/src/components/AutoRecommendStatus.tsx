import { useEffect, useState } from 'react';
import { ApiError, type Api, type AutoRecommendView } from '../api';
import { t } from '../i18n';
import './auto-recommend.css';

const REDLINE_KEYS = {
  secret_exposure: 'autoRecommend.redline.secret_exposure',
  permission_escalation: 'autoRecommend.redline.permission_escalation',
  deletion: 'autoRecommend.redline.deletion',
  remote_publish: 'autoRecommend.redline.remote_publish',
  outward_message: 'autoRecommend.redline.outward_message',
  payment: 'autoRecommend.redline.payment',
  process_or_remote: 'autoRecommend.redline.process_or_remote',
} as const;

function secondsLeft(at: string): number {
  return Math.max(0, Math.ceil((Date.parse(at) - Date.now()) / 1000));
}

/** One live countdown/red-line row. Buttons are optional so the collapsed bar can be read-only. */
export function AutoRecommendStatus({ view, busy = false, failed = false, onApply, onCancel }: {
  view: AutoRecommendView;
  busy?: boolean;
  failed?: boolean;
  onApply?: () => void;
  onCancel?: () => void;
}) {
  const [left, setLeft] = useState(() => view.state === 'scheduled' ? secondsLeft(view.at) : 0);
  useEffect(() => {
    if (view.state !== 'scheduled') return;
    setLeft(secondsLeft(view.at));
    const timer = window.setInterval(() => setLeft(secondsLeft(view.at)), 500);
    return () => window.clearInterval(timer);
  }, [view.state, view.state === 'scheduled' ? view.at : '']);

  if (view.state === 'no_recommendation' || view.state === 'excluded') return null;
  if (view.state === 'cancelled') {
    return <span className="auto-rec muted" data-auto-recommend-state="cancelled">{t('autoRecommend.cancelled')}</span>;
  }
  if (view.state === 'redline_blocked') {
    const key = view.category && view.category in REDLINE_KEYS
      ? REDLINE_KEYS[view.category as keyof typeof REDLINE_KEYS]
      : 'autoRecommend.redline';
    return <span className="auto-rec blocked" role="note" data-auto-recommend-state="redline_blocked" title={view.reason}>
      {t(key)}
    </span>;
  }

  const summary = view.summary.join('；');
  return <span className="auto-rec scheduled" data-auto-recommend-state="scheduled" title={summary ? t('autoRecommend.summaryTitle', summary) : undefined}>
    <span className="auto-rec-count">
      {view.mode === 'immediate' ? t('autoRecommend.imminent') : t('autoRecommend.countdown', left)}
    </span>
    {onApply && <button type="button" className="auto-rec-btn primary" disabled={busy}
      data-auto-recommend-action="apply" onClick={onApply}>{t('autoRecommend.applyNow')}</button>}
    {onCancel && <button type="button" className="auto-rec-btn" disabled={busy}
      data-auto-recommend-action="cancel" onClick={onCancel}>{t('autoRecommend.cancel')}</button>}
    {failed && <span className="auto-rec-error" role="alert">{t('autoRecommend.actionFailed')}</span>}
  </span>;
}

/** Polls one request's ephemeral state for the question sheet in the open conversation. */
export function AutoRecommendRequest({ api, requestId }: { api?: Api; requestId: string }) {
  const [view, setView] = useState<AutoRecommendView | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!api || api.demo) return;
    let live = true;
    const load = async () => {
      try {
        const next = await api.autoRecommendStatus(requestId);
        if (live) setView(next.autoRecommend);
      } catch (error) {
        if (live && error instanceof ApiError && error.status === 404) setView(null);
      }
    };
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 1500);
    return () => { live = false; window.clearInterval(timer); };
  }, [api, requestId]);

  if (!api || !view || view.state === 'no_recommendation' || view.state === 'excluded') return null;
  const act = async (action: 'apply' | 'cancel') => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      if (action === 'apply') {
        await api.applyAutoRecommend(requestId);
        setView(null);
      } else {
        const result = await api.cancelAutoRecommend(requestId);
        setView(result.autoRecommend);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return <div className="auto-rec-sheet" data-request-id={requestId}>
    <AutoRecommendStatus view={view} busy={busy} failed={failed} onApply={() => void act('apply')} onCancel={() => void act('cancel')} />
  </div>;
}
