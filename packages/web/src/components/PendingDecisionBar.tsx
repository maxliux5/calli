import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Api, PendingQueueItem, PendingQueueView } from '../api';
import { t } from '../i18n';
import { IconChevron, IconChevronRight } from './icons';

function summaryOf(item: PendingQueueItem): string {
  if (item.kind === 'approval') return item.command || item.title;
  return item.questions[0]?.question || item.title;
}

function kindLabel(item: PendingQueueItem): string {
  if (item.kind === 'approval') return item.risk === 'redline' ? t('pending.redline') : t('pending.approval');
  if (item.kind === 'plan') return t('pending.plan');
  return t('pending.question');
}

function questionOptions(item: PendingQueueItem) {
  if (item.kind !== 'question' || item.requestId.startsWith('dispatch-')) return null;
  if (item.questions.length !== 1) return null;
  const question = item.questions[0];
  if (!question || question.multiple || question.options.length === 0) return null;
  return question;
}

/**
 * Collie-style one-line queue above the composer. The first line only summarizes the oldest
 * request; expanding shows every live approval/question and allows safe single-step answers.
 */
export function PendingDecisionBar({ api, excludeThreadId, onOpenThread, onChanged, onPresence }: {
  api: Api;
  /** The open thread already asks through its composer sheet/cards; do not duplicate that request. */
  excludeThreadId?: string;
  onOpenThread: (threadId: string) => void;
  onChanged?: () => unknown;
  onPresence?: (present: boolean) => void;
}) {
  const [queue, setQueue] = useState<PendingQueueView | null>(null);
  const [handled, setHandled] = useState<Set<string>>(() => new Set());
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState(false);
  const requestSeq = useRef(0);
  const root = useRef<HTMLDivElement>(null);
  const callbacks = useRef({ onChanged, onPresence });
  callbacks.current = { onChanged, onPresence };

  const load = useCallback(async () => {
    if (api.demo) return;
    const seq = ++requestSeq.current;
    try {
      const next = await api.pendingQueue();
      if (seq === requestSeq.current) setQueue(next);
    } catch {
      // The existing topic dock remains the fallback when this endpoint is unavailable.
      if (seq === requestSeq.current) setQueue(null);
    }
  }, [api]);

  useEffect(() => {
    setQueue(null);
    setHandled(new Set());
    setOpen(false);
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 8000);
    const visible = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', visible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
      requestSeq.current++;
      callbacks.current.onPresence?.(false);
    };
  }, [load]);

  const items = useMemo(() => (queue?.items ?? []).filter(item => !handled.has(item.requestId) && item.threadId !== excludeThreadId), [queue, handled, excludeThreadId]);
  const present = items.length > 0;
  useEffect(() => { callbacks.current.onPresence?.(present); }, [present]);
  useEffect(() => { if (!present) setOpen(false); }, [present]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (api.demo || !present) return null;
  const first = items[0];

  const openItem = (item: PendingQueueItem) => {
    setOpen(false);
    onOpenThread(item.threadId);
  };

  const act = async (item: PendingQueueItem, run: () => Promise<void>) => {
    if (busy) return;
    setBusy(item.requestId);
    setActionError(false);
    try {
      await run();
      setHandled(previous => new Set(previous).add(item.requestId));
      callbacks.current.onChanged?.();
      await load();
    } catch {
      setActionError(true);
    } finally {
      setBusy(null);
    }
  };

  const approvalActions = (item: Extract<PendingQueueItem, { kind: 'approval' }>) => {
    const allow = item.options.filter(option => option.kind.startsWith('allow')).slice(0, 2);
    const reject = item.options.find(option => option.kind === 'reject_once')
      ?? item.options.find(option => option.kind.startsWith('reject'));
    return { allow, reject };
  };

  const renderActions = (item: PendingQueueItem) => {
    const disabled = busy === item.requestId;
    if (item.kind === 'approval') {
      const { allow, reject } = approvalActions(item);
      return <>
        {allow.map((option, index) => <button key={option.optionId} type="button" className={`pdecision-act${index === 0 ? ' primary' : ''}`} disabled={disabled}
          onClick={() => void act(item, () => api.decide(item.requestId, { optionId: option.optionId }))}>{option.name}</button>)}
        {reject && <button type="button" className="pdecision-act quiet" disabled={disabled}
          onClick={() => void act(item, () => api.decide(item.requestId, { optionId: reject.optionId }))}>{reject.name}</button>}
      </>;
    }
    const question = questionOptions(item);
    if (question) {
      const primaryValue = question.options.find(option => option.recommended)?.value ?? question.options[0]?.value;
      return question.options.slice(0, 3).map(option => <button key={option.value} type="button"
        className={`pdecision-act${option.value === primaryValue ? ' primary' : ''}`} disabled={disabled}
        onClick={() => void act(item, () => api.answerInput(item.requestId, { answers: { [question.id]: [option.value] } }))}>
        {option.label}
      </button>);
    }
    return null;
  };

  return <div className="pdecision" ref={root}>
    {open && <div className="pdecision-pop" id="pdecision-list" role="dialog" aria-label={t('pending.listLabel')}>
      <div className="pdecision-pop-head">
        <span>{t('pending.title')}</span><span>{t('pending.count', items.length)}</span>
      </div>
      {items.map(item => {
        const summary = summaryOf(item);
        const title = item.threadTitle || t('pending.untitled');
        return <div className="pdecision-row" key={item.requestId} data-pending-request={item.requestId}>
          <button type="button" className="pdecision-row-main" onClick={() => openItem(item)} title={summary}>
            <span className={`pdecision-dot${item.kind === 'approval' && item.risk === 'redline' ? ' danger' : ''}`} />
            <span className="pdecision-row-copy">
              <span className="pdecision-row-title">
                <span className="pdecision-thread">{title}</span>
                <span className={`pdecision-kind${item.kind === 'approval' && item.risk === 'redline' ? ' danger' : ''}`}>{kindLabel(item)}</span>
              </span>
              <span className="pdecision-row-summary">{summary}</span>
            </span>
            <IconChevronRight size={14} />
          </button>
          <div className="pdecision-actions">
            {renderActions(item)}
            <button type="button" className="pdecision-act quiet" disabled={busy === item.requestId} onClick={() => openItem(item)}>{t('pending.openThread')}</button>
          </div>
        </div>;
      })}
      {actionError && <p className="pdecision-error" role="alert">{t('pending.actionFailed')}</p>}
    </div>}

    <div className="pdecision-bar">
      <button type="button" className="pdecision-main" onClick={() => openItem(first)} title={`${first.threadTitle || t('pending.untitled')} · ${summaryOf(first)}`}>
        <span className={`pdecision-dot${first.kind === 'approval' && first.risk === 'redline' ? ' danger' : ''}`} />
        <span className="pdecision-thread">{first.threadTitle || t('pending.untitled')}</span>
        <span className={`pdecision-kind${first.kind === 'approval' && first.risk === 'redline' ? ' danger' : ''}`}>{kindLabel(first)}</span>
        <span className="pdecision-sep" aria-hidden="true">·</span>
        <span className="pdecision-summary">{summaryOf(first)}</span>
      </button>
      <button type="button" className="pdecision-more" aria-expanded={open} aria-controls="pdecision-list"
        aria-label={open ? t('pending.collapse') : t('pending.expand', items.length)} onClick={() => setOpen(value => !value)}>
        <span className="pdecision-count">{items.length}</span>
        <IconChevron size={13} open={open} />
      </button>
    </div>
  </div>;
}
