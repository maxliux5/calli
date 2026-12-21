import { useEffect, useState } from 'react';
import type { Api, GoalLoopAction, GoalLoopItem, GoalLoopRecord, GoalView } from '../api';
import { t } from '../i18n';
import { clockLabel } from '../timeline';
import { Dialog } from './Dialog';
import { IconCheck, IconChevron, IconFork, IconPause, IconPlay, IconPlus, IconTrash } from './icons';

/** Which quick actions the card offers, from what the agent supports right now. */
export type GoalCardAction = 'pause' | 'resume' | 'clear';

export interface GoalCardProps {
  goal: GoalView;
  /** A turn is running: only the agent's running controls may act. */
  running: boolean;
  actions?: Array<'set' | 'show' | 'pause' | 'resume' | 'clear'>;
  controls?: Array<'show' | 'pause' | 'clear'>;
  onAction: (action: GoalCardAction) => void;
}

/** The card's heading for a status, in the agent's own vocabulary. */
export function goalCardLabel(status: string): string {
  const labels: Record<string, string> = {
    active: t('goal.card.active'),
    paused: t('goal.card.paused'),
    blocked: t('goal.card.blocked'),
    complete: t('goal.card.complete'),
    achieved: t('goal.card.complete'),
    completed: t('goal.card.complete'),
    usageLimited: t('goal.card.limited'),
    budgetLimited: t('goal.card.limited'),
    failed: t('goal.card.failed'),
  };
  return labels[status] ?? t('goal.card.other');
}

/** Whether the dot next to the heading should say "working" (green) or rest. */
export const goalIsActive = (status: string): boolean => status === 'active';

/** Statuses where the work stopped but could pick up where it left off. */
const resumable = new Set(['paused', 'blocked', 'usageLimited', 'budgetLimited']);

/** Elapsed active work, ms, counting on from the view's timestamp while the goal is active. */
export function goalElapsedMs(goal: GoalView, now = Date.now()): number {
  return goal.activeMs + (goalIsActive(goal.status) ? Math.max(0, now - Date.parse(goal.at)) : 0);
}

/** Which quick actions apply to the goal right now. Unavailable ones stay off the card. */
export function goalCardActions(goal: GoalView, running: boolean, actions?: GoalCardProps['actions'], controls?: GoalCardProps['controls']): GoalCardAction[] {
  const supported = (action: GoalCardAction) =>
    running ? (controls ?? []).includes(action as 'pause') : (actions ?? []).includes(action);
  const out: GoalCardAction[] = [];
  if (goalIsActive(goal.status) && supported('pause')) out.push('pause');
  if (resumable.has(goal.status) && supported('resume')) out.push('resume');
  if (supported('clear')) out.push('clear');
  return out;
}

/** Like the work blocks' durations: whole seconds first, then minutes with the remainder. */
function elapsedLabel(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return t('duration.seconds', secs);
  if (secs < 3600) return t('duration.minutes', Math.floor(secs / 60), secs % 60);
  return t('duration.hours', Math.floor(secs / 3600), Math.floor(secs % 3600 / 60), secs % 60);
}

/**
 * The native goal as a band above the input: one line for what is running and for how long, the
 * quick controls beside it, and the details behind a click.
 */
export function GoalCard({ goal, running, actions, controls, onAction }: GoalCardProps) {
  const [now, setNow] = useState(() => Date.now());
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!goalIsActive(goal.status)) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [goal.status]);

  const available = goalCardActions(goal, running, actions, controls);
  return (
    <div className={`goal-card${goalIsActive(goal.status) ? ' active' : ''}`} aria-label={t('goal.card.other')}>
      <div className="goal-card-row">
        <span className={`goal-dot${goalIsActive(goal.status) ? ' on' : ''}`} aria-hidden="true" />
        <span className="goal-heading">{goalCardLabel(goal.status)}</span>
        <span className="goal-card-objective" title={goal.objective}>{goal.objective}</span>
        <span className="goal-elapsed">{elapsedLabel(goalElapsedMs(goal, now))}</span>
        {available.map((action) => (
          <button
            key={action}
            type="button"
            className="icon-btn goal-action"
            aria-label={t(`goal.${action}`)}
            title={t(`goal.${action}`)}
            onClick={() => onAction(action)}
          >
            {action === 'pause' ? <IconPause size={15} /> : action === 'resume' ? <IconPlay size={15} /> : <IconTrash size={15} />}
          </button>
        ))}
        <button
          type="button"
          className="icon-btn goal-action"
          aria-label={t('goal.details')}
          title={t('goal.details')}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <IconChevron size={14} open={open} />
        </button>
      </div>
      {open && (
        <div className="goal-card-details">
          <p className="goal-full">{goal.objective}</p>
          <dl>
            <div>
              <dt>{t('goal.status')}</dt>
              <dd>{goalCardLabel(goal.status)}</dd>
            </div>
            <div>
              <dt>{t('goal.started')}</dt>
              <dd>{clockLabel(goal.startedAt)}</dd>
            </div>
            {goal.tokensUsed !== undefined && (
              <div>
                <dt>{t('goal.tokens')}</dt>
                <dd>{t('goal.tokensUsed', goal.tokensUsed, goal.tokenBudget)}</dd>
              </div>
            )}
          </dl>
        </div>
      )}
    </div>
  );
}

export interface GoalLoopProgress {
  done: number;
  total: number;
  running: number;
  blocked: number;
}

/** Summarizes progress across structured Goal Loop todo items. */
export function goalLoopProgress(loop: Pick<GoalLoopRecord, 'items'>): GoalLoopProgress {
  let done = 0;
  let running = 0;
  let blocked = 0;
  for (const item of loop.items) {
    if (item.status === 'done' || item.status === 'skipped') done++;
    else if (item.status === 'running') running++;
    else if (item.status === 'blocked') blocked++;
  }
  return { done, total: loop.items.length, running, blocked };
}

export function goalLoopStatusLabel(status: GoalLoopRecord['status']): string {
  const labels: Record<GoalLoopRecord['status'], string> = {
    planning: t('goalLoop.status.planning'),
    active: t('goalLoop.status.active'),
    paused: t('goalLoop.status.paused'),
    blocked: t('goalLoop.status.blocked'),
    done: t('goalLoop.status.done'),
  };
  return labels[status];
}

export interface GoalLoopCardProps {
  loop: GoalLoopRecord;
  busy?: boolean;
  defaultOpen?: boolean;
  onAction: (action: GoalLoopAction) => void;
  onAddItem: (title: string) => void;
  onUpdateItem: (itemId: string, patch: Partial<GoalLoopItem>) => void;
  onDeleteItem: (itemId: string) => void;
  onOpenWorker?: (workerThreadId: string) => void;
  onEdit?: () => void;
}

/**
 * Externalized Goal Loop band above the composer: single tight row with progress capsule when
 * collapsed, expanding into the structured todo list with inline quick-add and worker jumps.
 */
export function GoalLoopCard({
  loop,
  busy = false,
  defaultOpen = false,
  onAction,
  onAddItem,
  onUpdateItem,
  onDeleteItem,
  onOpenWorker,
  onEdit,
}: GoalLoopCardProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [draft, setDraft] = useState('');
  const progress = goalLoopProgress(loop);
  const canStep = loop.status !== 'done' && loop.status !== 'paused' && loop.status !== 'blocked' && progress.running === 0;
  const primaryAction: GoalLoopAction | null = loop.status === 'active'
    ? 'pause'
    : loop.status === 'planning'
      ? 'start'
      : loop.status === 'paused' || loop.status === 'blocked'
        ? 'resume'
        : null;

  const submitDraft = () => {
    const title = draft.trim();
    if (!title || busy) return;
    onAddItem(title);
    setDraft('');
  };

  return (
    <div className={`goal-loop-card ${loop.status}`} aria-label={t('goalLoop.title')}>
      <div className="goal-loop-row">
        <span className={`goal-loop-dot ${loop.status}`} aria-hidden="true" />
        <span className="goal-loop-heading">{goalLoopStatusLabel(loop.status)}</span>
        <span className="goal-loop-objective" title={loop.objective}>{loop.objective}</span>
        <span className={`goal-loop-pill${loop.status === 'blocked' ? ' blocked' : loop.status === 'done' ? ' done' : ''}`}>
          {progress.done}/{progress.total}
        </span>
        {primaryAction && (
          <button
            type="button"
            className="icon-btn goal-action"
            disabled={busy}
            aria-label={t(`goalLoop.action.${primaryAction}`)}
            title={t(`goalLoop.action.${primaryAction}`)}
            onClick={() => onAction(primaryAction)}
          >
            {primaryAction === 'pause' ? <IconPause size={15} /> : <IconPlay size={15} />}
          </button>
        )}
        <button
          type="button"
          className="icon-btn goal-action"
          aria-label={t('goalLoop.toggle')}
          title={t('goalLoop.toggle')}
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
        >
          <IconChevron size={14} open={open} />
        </button>
      </div>
      {open && (
        <div className="goal-loop-body">
          {loop.doneWhen && <p className="goal-loop-done-when">{t('goalLoop.doneWhenPrefix', loop.doneWhen)}</p>}
          {loop.blockedReason && <p className="goal-loop-blocked" role="alert">{loop.blockedReason}</p>}
          <div className="goal-loop-meta">
            <span className="goal-loop-meta-info">
              <span>{t('goalLoop.rounds', loop.roundsUsed, loop.maxRounds)}</span>
              <span>{loop.autoAdvance ? t('goalLoop.autoOn') : t('goalLoop.autoOff')}</span>
            </span>
            <span className="goal-loop-meta-actions">
              {canStep && (
                <button
                  type="button"
                  className="goal-loop-chip-btn"
                  disabled={busy}
                  onClick={() => onAction('step')}
                >
                  <IconPlay size={12} />
                  <span>{t('goalLoop.action.step')}</span>
                </button>
              )}
              {onEdit && (
                <button
                  type="button"
                  className="goal-loop-chip-btn"
                  disabled={busy}
                  onClick={onEdit}
                >
                  <span>{t('goalLoop.edit')}</span>
                </button>
              )}
              <button
                type="button"
                className="goal-loop-chip-btn danger"
                disabled={busy}
                onClick={() => onAction('clear')}
              >
                <IconTrash size={12} />
                <span>{t('goalLoop.action.clear')}</span>
              </button>
            </span>
          </div>
          {loop.items.length === 0 ? (
            <p className="goal-loop-empty">{t('goalLoop.empty')}</p>
          ) : (
            <ul className="goal-loop-list">
              {loop.items.map((item) => {
                const nextStatus = item.status === 'done' ? 'pending' : 'done';
                return (
                  <li key={item.id} className={`goal-loop-item ${item.status}`}>
                    <button
                      type="button"
                      className={`goal-loop-check ${item.status}`}
                      disabled={busy}
                      aria-label={item.status === 'done' ? t('goalLoop.markPending') : t('goalLoop.markDone')}
                      title={item.status === 'done' ? t('goalLoop.markPending') : t('goalLoop.markDone')}
                      onClick={() => onUpdateItem(item.id, { status: nextStatus })}
                    >
                      {item.status === 'done' && <IconCheck size={12} />}
                    </button>
                    <div className="goal-loop-item-main">
                      <div className="goal-loop-item-head">
                        <span className="goal-loop-item-title">{item.title}</span>
                        {item.attempts > 0 && <span className="goal-loop-tag">×{item.attempts}</span>}
                        {item.dependsOn.length > 0 && (
                          <span className="goal-loop-tag">{t('goalLoop.dependsOn', item.dependsOn.join(', '))}</span>
                        )}
                      </div>
                      {item.evidence && <p className="goal-loop-evidence">{item.evidence}</p>}
                      {item.lastError && <p className="goal-loop-error">{item.lastError}</p>}
                    </div>
                    <div className="goal-loop-item-actions">
                      {item.workerThreadId && onOpenWorker && (
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={t('goalLoop.openWorker')}
                          title={t('goalLoop.openWorker')}
                          onClick={() => onOpenWorker(item.workerThreadId!)}
                        >
                          <IconFork size={14} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={busy}
                        aria-label={t('goalLoop.deleteItem')}
                        title={t('goalLoop.deleteItem')}
                        onClick={() => onDeleteItem(item.id)}
                      >
                        <IconTrash size={14} />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <form
            className="goal-loop-add"
            onSubmit={(e) => {
              e.preventDefault();
              submitDraft();
            }}
          >
            <input
              type="text"
              value={draft}
              disabled={busy}
              placeholder={t('goalLoop.addPlaceholder')}
              aria-label={t('goalLoop.addPlaceholder')}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault();
              }}
            />
            <button type="submit" disabled={busy || !draft.trim()}>
              <IconPlus size={14} />
              <span>{t('goalLoop.add')}</span>
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

export interface GoalLoopDialogProps {
  initial?: GoalLoopRecord | null;
  onSave: (draft: { objective: string; doneWhen: string; autoAdvance: boolean; items?: Array<{ title: string }> }) => void;
  onCancel: () => void;
}

/** Modal dialog to create or edit an externalized Goal Loop from the composer `+` menu or `/goal-loop`. */
export function GoalLoopDialog({ initial, onSave, onCancel }: GoalLoopDialogProps) {
  const [objective, setObjective] = useState(initial?.objective ?? '');
  const [doneWhen, setDoneWhen] = useState(initial?.doneWhen ?? '');
  const [todosText, setTodosText] = useState('');
  const [autoAdvance, setAutoAdvance] = useState(initial?.autoAdvance ?? true);

  const parsedTodos = todosText
    .split('\n')
    .map((line) => line.replace(/^[-*]\s*(?:\[[ xX]\]\s*)?/, '').trim())
    .filter(Boolean);

  return (
    <Dialog
      title={initial ? t('goalLoop.dialogEditTitle') : t('goalLoop.dialogTitle')}
      confirmLabel={initial ? t('goalLoop.dialogSave') : t('goalLoop.dialogCreate')}
      confirmDisabled={!objective.trim()}
      onCancel={onCancel}
      onConfirm={() => {
        const trimmedObj = objective.trim();
        if (!trimmedObj) return;
        onSave({
          objective: trimmedObj,
          doneWhen: doneWhen.trim(),
          autoAdvance,
          ...(!initial ? { items: parsedTodos.map((title) => ({ title })) } : {}),
        });
      }}
    >
      <div className="goal-loop-form">
        <label>
          <span>{t('goalLoop.fieldObjective')}</span>
          <input
            type="text"
            value={objective}
            autoFocus
            placeholder={t('goalLoop.fieldObjectiveHint')}
            onChange={(e) => setObjective(e.target.value)}
          />
        </label>
        <label>
          <span>{t('goalLoop.fieldDoneWhen')}</span>
          <input
            type="text"
            value={doneWhen}
            placeholder={t('goalLoop.fieldDoneWhenHint')}
            onChange={(e) => setDoneWhen(e.target.value)}
          />
        </label>
        {!initial && (
          <label>
            <span>{t('goalLoop.fieldTodos')}</span>
            <textarea
              rows={4}
              value={todosText}
              placeholder={t('goalLoop.fieldTodosHint')}
              onChange={(e) => setTodosText(e.target.value)}
            />
          </label>
        )}
        <label className="goal-loop-check-row">
          <input
            type="checkbox"
            checked={autoAdvance}
            onChange={(e) => setAutoAdvance(e.target.checked)}
          />
          <span>{t('goalLoop.fieldAutoAdvance')}</span>
        </label>
      </div>
    </Dialog>
  );
}

/** Stateful wrapper keeping Goal Loop mutations beside GoalCard rather than bloating App.tsx. */
export function GoalLoopPanel({
  api,
  threadId,
  loop,
  onChange,
  onOpenWorker,
  onEdit,
  onError,
}: {
  api: Api;
  threadId: string;
  loop: GoalLoopRecord;
  onChange: (next: GoalLoopRecord | null) => void;
  onOpenWorker: (workerThreadId: string) => void;
  onEdit: () => void;
  onError: (err: unknown) => void;
}) {
  const [busy, setBusy] = useState(false);
  const run = (work: Promise<{ goalLoop: GoalLoopRecord | null }>) => {
    setBusy(true);
    void work.then((res) => onChange(res.goalLoop)).catch(onError).finally(() => setBusy(false));
  };
  return (
    <GoalLoopCard
      loop={loop}
      busy={busy}
      onAction={(action) => run(api.goalLoopAction(threadId, action))}
      onAddItem={(title) => run(api.addGoalLoopItem(threadId, { title }))}
      onUpdateItem={(itemId, patch) => run(api.updateGoalLoopItem(threadId, itemId, patch))}
      onDeleteItem={(itemId) => run(api.deleteGoalLoopItem(threadId, itemId))}
      onOpenWorker={onOpenWorker}
      onEdit={onEdit}
    />
  );
}
