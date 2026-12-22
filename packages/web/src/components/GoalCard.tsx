import { useEffect, useState } from 'react';
import type {
  Api,
  GoalLoopAction,
  GoalLoopCollectResult,
  GoalLoopItem,
  GoalLoopRecord,
  GoalSignalSourceConfig,
  GoalSignalSourceKind,
  GoalSuggestion,
  GoalSuggestionPriority,
  GoalView,
  Thread,
} from '../api';
import { t } from '../i18n';
import { clockLabel } from '../timeline';
import { Dialog } from './Dialog';
import { IconCheck, IconChevron, IconClose, IconFork, IconPause, IconPlay, IconPlus, IconRefresh, IconTarget, IconTrash } from './icons';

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

const SOURCE_KINDS: readonly GoalSignalSourceKind[] = ['trace_rsi', 'git_repo', 'feishu_chat', 'webhook', 'manual'];

export function goalLoopNewSuggestions(loop: Pick<GoalLoopRecord, 'suggestions'>): GoalSuggestion[] {
  return (loop.suggestions ?? []).filter((s) => s.status === 'new');
}

/** Guarded Goal Loop entry for the open thread's overflow menu so it never edits a different thread. */
export function pageGoalLoopEntry(
  thread: Pick<Thread, 'id' | 'archivedAt'>,
  onGoalLoop?: (thread: Thread) => void,
  activeThreadId?: string | null,
) {
  if (!onGoalLoop || thread.archivedAt) return [];
  if (activeThreadId !== undefined && thread.id !== activeThreadId) return [];
  return [{ id: 'goal-loop', label: t('goalLoop.menuLabel'), icon: IconTarget, onSelect: () => onGoalLoop(thread as Thread) }];
}

function sourceKindLabel(kind: GoalSignalSourceKind): string {
  const map: Record<GoalSignalSourceKind, string> = {
    trace_rsi: t('goalLoop.sourceKind.trace_rsi'),
    git_repo: t('goalLoop.sourceKind.git_repo'),
    feishu_chat: t('goalLoop.sourceKind.feishu_chat'),
    webhook: t('goalLoop.sourceKind.webhook'),
    manual: t('goalLoop.sourceKind.manual'),
  };
  return map[kind];
}

function suggestionPriorityLabel(priority: GoalSuggestionPriority): string {
  const map: Record<GoalSuggestionPriority, string> = {
    high: t('goalLoop.priority.high'),
    medium: t('goalLoop.priority.medium'),
    low: t('goalLoop.priority.low'),
  };
  return map[priority];
}

/** Formats collection feedback compactly, showing noise/merge counts only when triage acted. */
export function formatGoalLoopCollectNotice(
  res: Pick<GoalLoopCollectResult, 'collected' | 'skippedDuplicates' | 'filteredNoise' | 'mergedDuplicates'>,
): string {
  const filtered = res.filteredNoise ?? 0;
  const merged = res.mergedDuplicates ?? 0;
  if (filtered <= 0 && merged <= 0) {
    return t('goalLoop.collectResult', res.collected, res.skippedDuplicates);
  }
  const parts = [t('goalLoop.collectAdded', res.collected)];
  if (filtered > 0) parts.push(t('goalLoop.collectFilteredNoise', filtered));
  if (merged > 0) parts.push(t('goalLoop.collectMerged', merged));
  return parts.join(' · ');
}

export interface GoalLoopCardProps {
  loop: GoalLoopRecord;
  busy?: boolean;
  defaultOpen?: boolean;
  openNonce?: number;
  defaultTab?: 'todos' | 'suggestions';
  notice?: string | null;
  onAction: (action: GoalLoopAction) => void;
  onAddItem: (title: string) => void;
  onUpdateItem: (itemId: string, patch: Partial<GoalLoopItem>) => void;
  onDeleteItem: (itemId: string) => void;
  onOpenWorker?: (workerThreadId: string) => void;
  onEdit?: () => void;
  onCollect?: () => void;
  onAdoptSuggestion?: (suggestionId: string) => void;
  onDismissSuggestion?: (suggestionId: string) => void;
  onAddSource?: () => void;
  onRemoveSource?: (sourceId: string) => void;
}

/**
 * Externalized Goal Loop band above the composer: single tight row with progress capsule when
 * collapsed, expanding into the structured todo list and signal-backed suggestions pool.
 */
export function GoalLoopCard({
  loop,
  busy = false,
  defaultOpen = false,
  openNonce = 0,
  defaultTab = 'todos',
  notice = null,
  onAction,
  onAddItem,
  onUpdateItem,
  onDeleteItem,
  onOpenWorker,
  onEdit,
  onCollect,
  onAdoptSuggestion,
  onDismissSuggestion,
  onAddSource,
  onRemoveSource,
}: GoalLoopCardProps) {
  const [open, setOpen] = useState(defaultOpen || openNonce > 0);
  useEffect(() => {
    if (openNonce > 0) setOpen(true);
  }, [openNonce]);
  const [tab, setTab] = useState<'todos' | 'suggestions'>(defaultTab);
  const [showHandled, setShowHandled] = useState(false);
  const [draft, setDraft] = useState('');
  const progress = goalLoopProgress(loop);
  const sources = loop.sources ?? [];
  const allSuggestions = loop.suggestions ?? [];
  const newSuggestions = allSuggestions.filter((s) => s.status === 'new');
  const handledSuggestions = allSuggestions.filter((s) => s.status !== 'new');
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
        {newSuggestions.length > 0 && (
          <button
            type="button"
            className="goal-loop-sug-pill"
            title={t('goalLoop.tabSuggestions')}
            onClick={() => {
              setTab('suggestions');
              setOpen(true);
            }}
          >
            {t('goalLoop.suggestionsBadge', newSuggestions.length)}
          </button>
        )}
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
          <div className="goal-loop-tabs" role="tablist" aria-label={t('goalLoop.title')}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'todos'}
              className={`goal-loop-tab${tab === 'todos' ? ' active' : ''}`}
              onClick={() => setTab('todos')}
            >
              <span>{t('goalLoop.tabTodos')}</span>
              <span className="goal-loop-tab-count">{progress.total}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'suggestions'}
              className={`goal-loop-tab${tab === 'suggestions' ? ' active' : ''}`}
              onClick={() => setTab('suggestions')}
            >
              <span>{t('goalLoop.tabSuggestions')}</span>
              {newSuggestions.length > 0 && <span className="goal-loop-tab-count accent">{newSuggestions.length}</span>}
            </button>
          </div>
          {tab === 'todos' ? (
            <>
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
                  {sources.length === 0 && onAddSource && (
                    <button
                      type="button"
                      className="goal-loop-chip-btn"
                      disabled={busy}
                      onClick={onAddSource}
                    >
                      <IconPlus size={12} />
                      <span>{t('goalLoop.addSource')}</span>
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
            </>
          ) : (
            <div className="goal-loop-suggestions">
              <div className="goal-loop-meta">
                <span className="goal-loop-meta-info">
                  <span>{t('goalLoop.sourcesSummary', sources.length)}</span>
                  {notice && <span className="goal-loop-notice">{notice}</span>}
                </span>
                <span className="goal-loop-meta-actions">
                  {onCollect && (
                    <button
                      type="button"
                      className="goal-loop-chip-btn"
                      disabled={busy || sources.length === 0}
                      onClick={onCollect}
                    >
                      <IconRefresh size={12} />
                      <span>{t('goalLoop.collect')}</span>
                    </button>
                  )}
                  {onAddSource && (
                    <button
                      type="button"
                      className="goal-loop-chip-btn"
                      disabled={busy}
                      onClick={onAddSource}
                    >
                      <IconPlus size={12} />
                      <span>{t('goalLoop.addSource')}</span>
                    </button>
                  )}
                </span>
              </div>
              {sources.length > 0 && (
                <div className="goal-loop-sources">
                  {sources.map((src) => (
                    <span
                      key={src.id}
                      className={`goal-loop-source-chip${src.lastError ? ' error' : !src.enabled ? ' off' : ''}`}
                      title={src.lastError || `${sourceKindLabel(src.kind)} · ${src.label}`}
                    >
                      <span className="goal-loop-source-dot" aria-hidden="true" />
                      <span className="goal-loop-source-name">{src.label}</span>
                      <span className="goal-loop-source-kind">{sourceKindLabel(src.kind)}</span>
                      {onRemoveSource && (
                        <button
                          type="button"
                          className="goal-loop-source-remove"
                          disabled={busy}
                          aria-label={t('goalLoop.removeSource')}
                          title={t('goalLoop.removeSource')}
                          onClick={() => onRemoveSource(src.id)}
                        >
                          <IconClose size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              )}
              {newSuggestions.length === 0 ? (
                <p className="goal-loop-empty">{sources.length === 0 ? t('goalLoop.suggestionsEmptyNoSources') : t('goalLoop.suggestionsEmpty')}</p>
              ) : (
                <ul className="goal-loop-sug-list">
                  {newSuggestions.map((sug) => (
                    <li key={sug.id} className="goal-loop-sug-item">
                      <div className="goal-loop-sug-main">
                        <div className="goal-loop-sug-head" title={sug.triageNote || undefined}>
                          <span className={`goal-loop-priority ${sug.priority}`}>
                            {suggestionPriorityLabel(sug.priority)}
                          </span>
                          {sug.risk === 'needs_human' && (
                            <span className="goal-loop-risk needs-human">
                              {t('goalLoop.riskNeedsHuman')}
                            </span>
                          )}
                          <span className="goal-loop-sug-source">{sug.sourceLabel}</span>
                          <span className="goal-loop-sug-title">{sug.title}</span>
                        </div>
                        {sug.detail && <p className="goal-loop-sug-detail">{sug.detail}</p>}
                        {sug.evidence && <p className="goal-loop-sug-evidence">{sug.evidence}</p>}
                      </div>
                      <div className="goal-loop-sug-actions">
                        {onAdoptSuggestion && (
                          <button
                            type="button"
                            className="goal-loop-chip-btn primary"
                            disabled={busy}
                            onClick={() => onAdoptSuggestion(sug.id)}
                          >
                            <span>{t('goalLoop.adoptSuggestion')}</span>
                          </button>
                        )}
                        {onDismissSuggestion && (
                          <button
                            type="button"
                            className="goal-loop-chip-btn"
                            disabled={busy}
                            onClick={() => onDismissSuggestion(sug.id)}
                          >
                            <span>{t('goalLoop.dismissSuggestion')}</span>
                          </button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {handledSuggestions.length > 0 && (
                <div className="goal-loop-handled">
                  <button
                    type="button"
                    className="goal-loop-handled-toggle"
                    onClick={() => setShowHandled((prev) => !prev)}
                  >
                    <IconChevron size={12} open={showHandled} />
                    <span>{t('goalLoop.handledCount', handledSuggestions.length)}</span>
                  </button>
                  {showHandled && (
                    <ul className="goal-loop-sug-list handled">
                      {handledSuggestions.map((sug) => (
                        <li key={sug.id} className={`goal-loop-sug-item ${sug.status}`}>
                          <div className="goal-loop-sug-main">
                            <div className="goal-loop-sug-head">
                              <span className="goal-loop-sug-source">
                                {sug.status === 'adopted' ? t('goalLoop.statusAdopted') : t('goalLoop.statusDismissed')}
                              </span>
                              <span className="goal-loop-sug-title">{sug.title}</span>
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function buildGoalLoopChatPrompt(idea: string): string {
  return t('goalLoop.chatPrompt', idea.trim());
}

export interface GoalLoopStartDialogProps {
  onStartChat: (prompt: string, rawIdea: string) => void;
  onManual: () => void;
  onCancel: () => void;
}

/** One-field conversational entry dialog for Goal Loop creation, with a fallback to the manual form. */
export function GoalLoopStartDialog({ onStartChat, onManual, onCancel }: GoalLoopStartDialogProps) {
  const [idea, setIdea] = useState('');
  const trimmed = idea.trim();

  const submit = () => {
    if (!trimmed) return;
    onStartChat(buildGoalLoopChatPrompt(trimmed), trimmed);
  };

  return (
    <Dialog
      title={t('goalLoop.startTitle')}
      message={t('goalLoop.startSubtitle')}
      confirmLabel={t('goalLoop.startSubmit')}
      confirmDisabled={!trimmed}
      className="goal-loop-start-dialog"
      onCancel={onCancel}
      onConfirm={submit}
    >
      <div className="goal-loop-form">
        <textarea
          rows={3}
          autoFocus
          value={idea}
          placeholder={t('goalLoop.startPlaceholder')}
          aria-label={t('goalLoop.startTitle')}
          onChange={(e) => setIdea(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="goal-loop-start-foot">
          <button type="button" className="goal-loop-link-btn" onClick={onManual}>
            {t('goalLoop.startManual')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/** Routes new Goal Loop creation through conversational planning, while edits open the manual dialog directly. */
export function GoalLoopModal({
  initial,
  onSave,
  onStartChat,
  onCancel,
}: {
  initial?: GoalLoopRecord | null;
  onSave: GoalLoopDialogProps['onSave'];
  onStartChat: (prompt: string) => void;
  onCancel: () => void;
}) {
  const [manual, setManual] = useState(false);
  if (initial || manual) {
    return <GoalLoopDialog initial={initial} onSave={onSave} onCancel={onCancel} />;
  }
  return (
    <GoalLoopStartDialog
      onCancel={onCancel}
      onManual={() => setManual(true)}
      onStartChat={(prompt) => onStartChat(prompt)}
    />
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

export interface GoalLoopSourceDialogProps {
  onSave: (draft: { kind: GoalSignalSourceKind; label: string; config: GoalSignalSourceConfig }) => void;
  onCancel: () => void;
}

/** In-app modal to attach a read-only signal source (no native <select>). */
export function GoalLoopSourceDialog({ onSave, onCancel }: GoalLoopSourceDialogProps) {
  const [kind, setKind] = useState<GoalSignalSourceKind>('trace_rsi');
  const [label, setLabel] = useState('');
  const [hours, setHours] = useState('24');
  const [repoPath, setRepoPath] = useState('');
  const [sinceDays, setSinceDays] = useState('7');
  const [maxItems, setMaxItems] = useState('10');
  const [chatId, setChatId] = useState('');
  const [query, setQuery] = useState('');
  const [note, setNote] = useState('');

  const missingRequired = !label.trim()
    || (kind === 'git_repo' && !repoPath.trim())
    || (kind === 'feishu_chat' && !chatId.trim());

  const buildConfig = (): GoalSignalSourceConfig => {
    if (kind === 'trace_rsi') return { hours: Math.max(1, Math.min(720, Math.round(Number(hours) || 24))) };
    if (kind === 'git_repo') {
      return {
        path: repoPath.trim(),
        sinceDays: Math.max(1, Math.min(365, Math.round(Number(sinceDays) || 7))),
        maxItems: Math.max(1, Math.min(50, Math.round(Number(maxItems) || 10))),
      };
    }
    if (kind === 'feishu_chat') {
      return { chatId: chatId.trim(), ...(query.trim() ? { query: query.trim() } : {}) };
    }
    return note.trim() ? { note: note.trim() } : {};
  };

  return (
    <Dialog
      title={t('goalLoop.sourceDialogTitle')}
      confirmLabel={t('goalLoop.add')}
      confirmDisabled={missingRequired}
      onCancel={onCancel}
      onConfirm={() => {
        if (missingRequired) return;
        onSave({ kind, label: label.trim(), config: buildConfig() });
      }}
    >
      <div className="goal-loop-form">
        <div className="goal-loop-field-group">
          <span className="goal-loop-field-label">{t('goalLoop.fieldSourceKind')}</span>
          <div className="goal-loop-kind-grid" role="radiogroup" aria-label={t('goalLoop.fieldSourceKind')}>
            {SOURCE_KINDS.map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                className={`goal-loop-kind-btn${kind === k ? ' active' : ''}`}
                onClick={() => setKind(k)}
              >
                {sourceKindLabel(k)}
              </button>
            ))}
          </div>
        </div>
        <label>
          <span>{t('goalLoop.fieldSourceLabel')}</span>
          <input
            type="text"
            value={label}
            autoFocus
            placeholder={t('goalLoop.fieldSourceLabelHint')}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        {kind === 'trace_rsi' && (
          <label>
            <span>{t('goalLoop.fieldSourceHours')}</span>
            <input
              type="text"
              inputMode="numeric"
              value={hours}
              onChange={(e) => setHours(e.target.value)}
            />
          </label>
        )}
        {kind === 'git_repo' && (
          <>
            <label>
              <span>{t('goalLoop.fieldSourcePath')}</span>
              <input
                type="text"
                value={repoPath}
                placeholder="/path/to/repo"
                onChange={(e) => setRepoPath(e.target.value)}
              />
            </label>
            <div className="goal-loop-form-row">
              <label>
                <span>{t('goalLoop.fieldSourceSinceDays')}</span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={sinceDays}
                  onChange={(e) => setSinceDays(e.target.value)}
                />
              </label>
              <label>
                <span>{t('goalLoop.fieldSourceMaxItems')}</span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={maxItems}
                  onChange={(e) => setMaxItems(e.target.value)}
                />
              </label>
            </div>
          </>
        )}
        {kind === 'feishu_chat' && (
          <>
            <label>
              <span>{t('goalLoop.fieldSourceChatId')}</span>
              <input
                type="text"
                value={chatId}
                placeholder="oc_..."
                onChange={(e) => setChatId(e.target.value)}
              />
            </label>
            <label>
              <span>{t('goalLoop.fieldSourceQuery')}</span>
              <input
                type="text"
                value={query}
                placeholder={t('goalLoop.fieldSourceQueryHint')}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
          </>
        )}
        {(kind === 'webhook' || kind === 'manual') && (
          <label>
            <span>{t('goalLoop.fieldSourceNote')}</span>
            <input
              type="text"
              value={note}
              placeholder={t('goalLoop.fieldSourceNoteHint')}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
        )}
      </div>
    </Dialog>
  );
}

/** Stateful wrapper keeping Goal Loop mutations beside GoalCard rather than bloating App.tsx. */
export function GoalLoopPanel({
  api,
  threadId,
  loop,
  openNonce = 0,
  onChange,
  onOpenWorker,
  onEdit,
  onError,
}: {
  api: Api;
  threadId: string;
  loop: GoalLoopRecord;
  openNonce?: number;
  onChange: (next: GoalLoopRecord | null) => void;
  onOpenWorker: (workerThreadId: string) => void;
  onEdit: () => void;
  onError: (err: unknown) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [sourceDialogOpen, setSourceDialogOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const run = (work: Promise<{ goalLoop: GoalLoopRecord | null }>) => {
    setBusy(true);
    void work.then((res) => onChange(res.goalLoop)).catch(onError).finally(() => setBusy(false));
  };
  return (
    <>
      <GoalLoopCard
        loop={loop}
        busy={busy}
        openNonce={openNonce}
        notice={notice}
        onAction={(action) => run(api.goalLoopAction(threadId, action))}
        onAddItem={(title) => run(api.addGoalLoopItem(threadId, { title }))}
        onUpdateItem={(itemId, patch) => run(api.updateGoalLoopItem(threadId, itemId, patch))}
        onDeleteItem={(itemId) => run(api.deleteGoalLoopItem(threadId, itemId))}
        onOpenWorker={onOpenWorker}
        onEdit={onEdit}
        onCollect={() => {
          setBusy(true);
          setNotice(null);
          void api.collectGoalLoopSignals(threadId)
            .then((res) => {
              onChange(res.goalLoop);
              setNotice(formatGoalLoopCollectNotice(res));
            })
            .catch(onError)
            .finally(() => setBusy(false));
        }}
        onAdoptSuggestion={(suggestionId) => run(api.adoptGoalLoopSuggestion(threadId, suggestionId))}
        onDismissSuggestion={(suggestionId) => run(api.dismissGoalLoopSuggestion(threadId, suggestionId))}
        onAddSource={() => setSourceDialogOpen(true)}
        onRemoveSource={(sourceId) => run(api.deleteGoalLoopSource(threadId, sourceId))}
      />
      {sourceDialogOpen && (
        <GoalLoopSourceDialog
          onCancel={() => setSourceDialogOpen(false)}
          onSave={(draft) => {
            setSourceDialogOpen(false);
            run(api.addGoalLoopSource(threadId, draft));
          }}
        />
      )}
    </>
  );
}
