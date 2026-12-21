import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AgentInfo, Api, Thread, TopicPendingRequest, TopicSupervisionBranch, WorkItem, WorkItemsSnapshot } from '../api';
import { t } from '../i18n';
import { folderName } from '../paths';
import {
  BRANCH_COLLAPSE_MIN,
  isMissingWorkItemsEndpoint,
  isPureWorkerBranch,
  markDoneSeen,
  parseWorkItemsSnapshot,
  readSeenDoneMap,
  topicFamilyBuckets,
  topicFamilyCountView,
  unseenDoneThreads,
  type PatrolTurnMeta,
  type SupervisionActionCounts,
  type SupervisionAnswerEntry,
  type SupervisionBranchEntry,
} from '../supervision';
export { isPureWorkerBranch, topicFamilyBuckets };
import { clockLabel, type Item, type SupervisionAction } from '../timeline';
import { Popover } from './Popover';
import { ThinResultCard } from './ThinResultCard';
import {
  AgentMark,
  IconCheck,
  IconCheckCircle,
  IconChevron,
  IconClock,
  IconCopy,
  IconExternal,
  IconFork,
  IconHand,
  IconHandover,
  IconInfo,
  IconRefresh,
  IconStop,
} from './icons';

function relativeTimeLabel(iso: string | undefined): string {
  if (!iso) return t('supervise.branchNoActivity');
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return t('supervise.branchNoActivity');
  const diffMin = Math.floor((Date.now() - ms) / 60_000);
  if (diffMin < 1) return t('supervise.branchActiveNow');
  if (diffMin < 60) return t('supervise.branchActiveMins', diffMin);
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return t('supervise.branchActiveHours', diffHr);
  return t('supervise.branchActiveDays', Math.floor(diffHr / 24));
}

function branchTagLabel(entry: { tag?: string | null; forkKind?: string | null; wake?: string }): string | null {
  if (entry.tag) return entry.tag;
  if (entry.forkKind === 'handoff' || entry.wake === 'continued') return t('supervise.tagContinue');
  if (entry.forkKind === 'fork') return t('supervise.tagFork');
  return entry.wake === 'created' ? t('supervise.tagNew') : null;
}

type LiveThreadSummary = Pick<Thread, 'id' | 'title'> & Partial<Thread>;

type DispatchTone = 'waiting' | 'running' | 'done' | 'error' | 'idle';

/** One popover row: a server work item when projected, otherwise a plain local thread. */
interface DockRow {
  key: string;
  item?: WorkItem;
  thread?: Thread;
}

function workItemDispatchState(item: WorkItem): { text: string; tone: DispatchTone } {
  if (item.state === 'needs_you') return { text: t('supervise.statusBlocked'), tone: 'waiting' };
  if (item.state === 'failed') return { text: t('supervise.statusError'), tone: 'error' };
  if (item.state === 'running') return { text: t('supervise.statusRunning'), tone: 'running' };
  return { text: t('supervise.statusDone'), tone: 'done' };
}

function dockRowState(row: DockRow): { text: string; tone: DispatchTone; reason: { text: string; tone: 'warn' | 'error' } | null } {
  // Branch rows keep the richer live progress note. Checker rows use the projected state because
  // the target thread they point at may be done while its review/drift run is still active.
  if (row.thread && (!row.item || row.item.kind === 'branch')) return dispatchStateOf(row.thread);
  if (row.item) return { ...workItemDispatchState(row.item), reason: null };
  return dispatchStateOf(row.thread);
}

function dockRowTitle(row: DockRow): string {
  return row.thread?.title || row.item?.title || row.key;
}

function dockRowTag(row: DockRow): string | null {
  if (row.item?.tag) return row.item.tag;
  if (row.thread) return branchTagLabel({ tag: row.thread.forkTag, forkKind: row.thread.forkKind });
  return null;
}

function dockRowTarget(row: DockRow): string {
  return row.thread?.id || row.item?.targetId || row.item?.id || row.key;
}

function dispatchStateOf(thread: Partial<Thread> | undefined): {
  text: string;
  tone: DispatchTone;
  reason: { text: string; tone: 'warn' | 'error' } | null;
} {
  if (!thread) return { text: t('supervise.statusIdle'), tone: 'idle', reason: null };
  if (thread.doneAt) return { text: t('supervise.statusDone'), tone: 'done', reason: null };
  if (thread.waitingReason === 'approval') {
    return { text: t('supervise.statusApproval'), tone: 'waiting', reason: { text: t('supervise.reasonApproval'), tone: 'warn' } };
  }
  if (thread.waitingReason === 'plan') {
    return { text: t('supervise.statusPlan'), tone: 'waiting', reason: { text: t('supervise.reasonPlan'), tone: 'warn' } };
  }
  if (thread.waitingReason === 'question') {
    return { text: t('supervise.statusQuestion'), tone: 'waiting', reason: { text: t('supervise.reasonQuestion'), tone: 'warn' } };
  }
  if (thread.waiting) {
    return { text: t('supervise.statusBlocked'), tone: 'waiting', reason: { text: t('supervise.reasonApproval'), tone: 'warn' } };
  }
  if (thread.status === 'error') {
    const msg = thread.failure?.message || t('supervise.statusError');
    return { text: t('supervise.statusError'), tone: 'error', reason: { text: msg, tone: 'error' } };
  }
  if (thread.report?.stage === 'blocked') {
    const msg = thread.report.note || t('supervise.statusBlocked');
    return { text: t('supervise.statusBlocked'), tone: 'waiting', reason: { text: msg, tone: 'warn' } };
  }
  if (thread.status === 'running') return { text: t('supervise.statusRunning'), tone: 'running', reason: null };
  if (thread.report?.stage === 'review') return { text: thread.report.note || t('supervise.statusReview'), tone: 'done', reason: null };
  return { text: thread.report?.note || t('supervise.statusIdle'), tone: 'idle', reason: null };
}

function permissionShortLabel(mode: string | null | undefined): string | null {
  if (!mode) return null;
  if (mode === 'ask') return t('permission.ask.short');
  if (mode === 'auto_edit') return t('permission.auto_edit.short');
  if (mode === 'full_access') return t('permission.full_access.short');
  return mode;
}

function effortShortLabel(effort: string | null | undefined): string | null {
  if (!effort) return null;
  if (effort === 'off') return t('effort.off');
  if (effort === 'minimal') return t('effort.minimal');
  if (effort === 'low') return t('effort.low');
  if (effort === 'medium') return t('effort.medium');
  if (effort === 'high') return t('effort.high');
  if (effort === 'xhigh') return t('effort.xhigh');
  if (effort === 'max') return t('effort.max');
  return effort;
}

function branchMetaParts(thread: Partial<Thread> | undefined, agentsById: ReadonlyMap<string, AgentInfo>): {
  icon?: string;
  agentLabel?: string;
  rest: string[];
} {
  if (!thread) return { rest: [] };
  const info = thread.agent ? agentsById.get(thread.agent) : undefined;
  const agentLabel = info?.label || thread.agent || undefined;
  const rest: string[] = [];
  if (thread.model) rest.push(thread.model);
  const effort = effortShortLabel(thread.effort);
  if (effort) rest.push(effort);
  const perm = permissionShortLabel(thread.permissionMode);
  if (perm) rest.push(perm);
  const dirPath = thread.worktree?.of || thread.cwd;
  if (dirPath) {
    const dir = folderName(dirPath);
    if (dir) rest.push(dir);
  }
  return { icon: info?.icon, agentLabel, rest };
}

/**
 * LoopX-style flat inline dispatched branch cards inside the main conversation timeline:
 * 1–2 cards render directly with status dot, supervising chip, execution environment metadata,
 * inline detail button and bottom waiting/error banner; 3+ consecutive cards fold behind one pill.
 */
export function SupervisionBranchCards({
  entries,
  threads,
  agents,
  supervising = false,
  onOpenThread,
}: {
  entries: SupervisionBranchEntry[];
  threads?: LiveThreadSummary[];
  agents?: AgentInfo[];
  supervising?: boolean;
  onOpenThread?: (threadId: string) => void;
}) {
  const collapsible = entries.length >= BRANCH_COLLAPSE_MIN;
  const [open, setOpen] = useState(!collapsible);
  const byId = useMemo(() => new Map((threads ?? []).map((item) => [item.id, item])), [threads]);
  const agentsById = useMemo(() => new Map((agents ?? []).map((a) => [a.id, a])), [agents]);

  const renderCard = (entry: SupervisionBranchEntry) => {
    const live = byId.get(entry.targetId);
    const title = live?.title || entry.targetTitle;
    const tag = branchTagLabel({
      tag: live?.forkTag ?? entry.tag,
      forkKind: live?.forkKind ?? entry.forkKind,
      wake: entry.wake,
    });
    const st = dispatchStateOf(live);
    const timeText = entry.at ? clockLabel(entry.at) : relativeTimeLabel(live?.updatedAt);
    const meta = branchMetaParts(live, agentsById);
    const showSupChip = supervising && st.tone !== 'done';
    const interactive = Boolean(onOpenThread);
    const hasMeta = Boolean(meta.agentLabel || meta.rest.length > 0);

    const hitBody = (
      <>
        <span className="tsup-dispatch-line">
          <span className="tsup-dispatch-title-wrap">
            <span className="tsup-dispatch-branch" aria-hidden="true">↳</span>
            <span className={`tsup-status-dot is-${st.tone}`} aria-hidden="true" />
            <span className="tsup-branch-title">{title}</span>
          </span>
          {tag && <span className="tsup-branch-tag">{tag}</span>}
          <span className={`tsup-dispatch-status is-${st.tone}`}>
            {st.tone === 'done' && <IconCheckCircle size={12} filled />}
            <span>{st.text}</span>
          </span>
          {showSupChip && (
            <span className="tsup-sup-chip">
              <IconCheck size={11} />
              <span>{t('supervise.supervisingChip')}</span>
            </span>
          )}
          {timeText && <span className="tsup-dispatch-time">{timeText}</span>}
          {interactive && (
            <span className="tsup-dispatch-arrow" aria-hidden="true">
              <IconExternal size={13} />
            </span>
          )}
        </span>
        {hasMeta && (
          <span className="tsup-dispatch-meta">
            {meta.icon && <AgentMark path={meta.icon} size={11} />}
            {meta.agentLabel && <span className="tsup-dispatch-agent">{meta.agentLabel}</span>}
            {meta.rest.map((part, idx) => (
              <span key={`${part}-${idx}`} className="tsup-dispatch-meta-item">
                {(meta.agentLabel || idx > 0) && <span aria-hidden="true">· </span>}
                {part}
              </span>
            ))}
          </span>
        )}
      </>
    );

    return (
      <div
        key={entry.targetId}
        className={`tsup-handoff-card is-${st.tone}${interactive ? ' interactive' : ''}`}
      >
        <div className="tsup-dispatch-main">
          {interactive ? (
            <button
              type="button"
              className="tsup-dispatch-hit"
              onClick={() => onOpenThread!(entry.targetId)}
            >
              {hitBody}
            </button>
          ) : (
            <div className="tsup-dispatch-hit">{hitBody}</div>
          )}
          {interactive && (
            <button
              type="button"
              className="tsup-dispatch-detail-btn"
              onClick={() => onOpenThread!(entry.targetId)}
            >
              {t('supervise.detailButton')}
            </button>
          )}
        </div>
        {st.reason && (
          <div className={`tsup-dispatch-reason is-${st.reason.tone}`}>
            {st.reason.text}
          </div>
        )}
      </div>
    );
  };

  if (collapsible && !open) {
    return (
      <div className="row tsup-row">
        <button
          type="button"
          className="tsup-pill"
          aria-expanded={false}
          onClick={() => setOpen(true)}
        >
          <span className="tsup-pill-icon muted">
            <IconHandover size={13} />
          </span>
          <span className="tsup-pill-text">
            <span className="tsup-pill-title">{t('supervise.branchGroupSummary', entries.length)}</span>
          </span>
          <span className="tsup-pill-chevron">
            <IconChevron size={12} open={false} />
          </span>
        </button>
      </div>
    );
  }

  return (
    <div className="row tsup-row tsup-handoff-list">
      {collapsible && (
        <button
          type="button"
          className="tsup-pill"
          aria-expanded={true}
          onClick={() => setOpen(false)}
        >
          <span className="tsup-pill-icon muted">
            <IconHandover size={13} />
          </span>
          <span className="tsup-pill-text">
            <span className="tsup-pill-title">{t('supervise.branchGroupSummary', entries.length)}</span>
          </span>
          <span className="tsup-pill-chevron">
            <IconChevron size={12} open={true} />
          </span>
        </button>
      )}
      {entries.map(renderCard)}
    </div>
  );
}

/**
 * Unified expandable auto-answer container:
 * collapsed = single pill (`Branch · answered N items`);
 * expanded = opens into a rounded card with every Q/A & reason inside.
 */
export function SupervisionAnswerGroup({
  targetId,
  targetTitle,
  entries,
  onOpenThread,
}: {
  targetId: string;
  targetTitle: string;
  entries: SupervisionAnswerEntry[];
  onOpenThread?: (threadId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const first = entries[0];
  const anyRejected = entries.some((e) => e.allowed === false);
  const summary = entries.length === 1
    ? t('supervise.answeredOne', first.reason ? `${first.picked} · ${first.reason}` : first.picked)
    : t('supervise.answeredCount', entries.length);

  return (
    <div className="row tsup-row">
      <div className={`tsup-answer-box${open ? ' open' : ''}`}>
        <div className="tsup-answer-head">
          <span className={`tsup-pill-icon${anyRejected ? ' rejected' : ''}`} aria-hidden="true">
            {anyRejected ? <IconHand size={13} /> : <IconCheck size={13} />}
          </span>
          {onOpenThread ? (
            <button
              type="button"
              className="tsup-answer-branch"
              onClick={() => onOpenThread(targetId)}
            >
              {targetTitle}
            </button>
          ) : (
            <span className="tsup-answer-branch static">{targetTitle}</span>
          )}
          <button
            type="button"
            className="tsup-answer-toggle"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            <span className="tsup-pill-text">
              {'· '}
              {summary}
            </span>
            <span className="tsup-pill-chevron">
              <IconChevron size={12} open={open} />
            </span>
          </button>
        </div>

        {open && (
          <div className="tsup-answer-body">
            {entries.map((entry, idx) => (
              <div key={`${entry.requestId || idx}-${idx}`} className="tsup-detail-item">
                {entry.question && <div className="tsup-detail-q">{entry.question}</div>}
                <div className="tsup-detail-meta">
                  {t('supervise.detailPicked', entry.picked)}
                  {entry.reason ? ` · ${t('supervise.detailReason', entry.reason)}` : ''}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** Collapsed instruction card sent from main chat to a sub-branch. */
export function SupervisionInstructionCard({
  data,
  onOpenThread,
}: {
  data: Extract<SupervisionAction, { action: 'say' }>;
  onOpenThread?: (threadId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const longText = data.text.length > 150 || data.text.split('\n').length > 3;

  const copyInstruction = () => {
    void navigator.clipboard?.writeText(data.text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => undefined);
  };

  return (
    <div className="row tsup-row">
      <div className="tsup-say">
        <div className="tsup-say-head">
          {data.interrupted && (
            <>
              <span className="tsup-interrupt-dot" aria-hidden="true" />
              <span className="tsup-interrupt-label">{t('supervise.interrupted')}</span>
              <span aria-hidden="true">·</span>
            </>
          )}
          <span>{t('supervise.sentPrefix')}</span>
          {onOpenThread ? (
            <button
              type="button"
              className="tsup-target-link"
              onClick={() => onOpenThread(data.targetId)}
            >
              @{data.targetTitle}
            </button>
          ) : (
            <span className="tsup-pill-title">@{data.targetTitle}</span>
          )}
        </div>
        <div className="tsup-say-box">
          <div className={`tsup-say-text${longText && !expanded ? ' clamped' : ''}`}>
            {data.text}
          </div>
          <div className="tsup-say-actions">
            {longText && (
              <button
                type="button"
                className="tsup-expand-btn"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
              >
                <span>{expanded ? t('supervise.collapse') : t('supervise.expand')}</span>
                <span className={`tsup-down-chevron${expanded ? ' open' : ''}`} aria-hidden="true">
                  <IconChevron size={11} />
                </span>
              </button>
            )}
            <button type="button" className="tsup-copy-btn" onClick={copyInstruction}>
              <IconCopy size={12} />
              <span>{copied ? t('supervise.copied') : t('supervise.copyText')}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Quiet single-line mark when the main chat stops a running branch. */
export function SupervisionStopLine({
  data,
  onOpenThread,
}: {
  data: Extract<SupervisionAction, { action: 'stop' }>;
  onOpenThread?: (threadId: string) => void;
}) {
  return (
    <div className="row tsup-row">
      <div className="tsup-watch-line">
        <IconStop size={12} />
        <span>{t('supervise.stoppedBranch', data.targetTitle)}</span>
        {onOpenThread && (
          <button type="button" className="tsup-target-link" onClick={() => onOpenThread(data.targetId)}>
            {t('supervise.openBranch')}
          </button>
        )}
      </div>
    </div>
  );
}

/** Quiet single-line mark when the main chat verifies and accepts a supervised branch. */
export function SupervisionAcceptLine({
  data,
  onOpenThread,
}: {
  data: Extract<SupervisionAction, { action: 'accept' }>;
  onOpenThread?: (threadId: string) => void;
}) {
  return (
    <div className="row tsup-row">
      <div className="tsup-watch-line">
        <IconCheckCircle size={12} />
        <span>{t('supervise.acceptedBranch', data.targetTitle, data.note ?? '')}</span>
        {onOpenThread && (
          <button type="button" className="tsup-target-link" onClick={() => onOpenThread(data.targetId)}>
            {t('supervise.openBranch')}
          </button>
        )}
      </div>
    </div>
  );
}

/** Quiet single-line mark when continuous watch or recurring wakeup is armed or stopped. */
export function SupervisionWatchLine({
  data,
}: {
  data: Extract<SupervisionAction, { action: 'watch' }>;
}) {
  const label = !data.active
    ? t('supervise.watchStopped')
    : data.mode === 'loop' && data.nextAt
      ? t('supervise.loopArmed', clockLabel(data.nextAt), data.goal || t('supervise.loopDefaultGoal', data.intervalMinutes ?? 30))
      : t('supervise.watchArmed', data.goal || t('supervise.watchDefaultGoal'));

  return (
    <div className="row tsup-row">
      <div className="tsup-watch-line">
        <IconRefresh size={13} />
        <span>{label}</span>
      </div>
    </div>
  );
}

/** Lightweight provenance above a full-width supervision answer. */
function SupervisionSourceLine({ meta, label }: { meta: PatrolTurnMeta; label: string }) {
  const time = meta.at ? clockLabel(meta.at) : '';
  const text = meta.category === 'needs_you'
    ? t('supervise.patrolNeedsYou')
    : meta.category === 'anomaly'
      ? t('supervise.patrolAnomaly')
      : meta.category === 'summary'
        ? t('supervise.patrolSummary')
        : label || t('supervise.patrolUpdate');
  return (
    <div className={`tsup-source-line is-${meta.tone}`} data-testid="supervision-source-line">
      <span className="tsup-source-mark" aria-hidden="true">
        {meta.category === 'needs_you' ? <IconHand size={12} />
          : meta.category === 'anomaly' ? <IconInfo size={12} />
            : meta.category === 'summary' ? <IconRefresh size={12} />
              : <IconCheck size={12} />}
      </span>
      <span className="tsup-source-text">{text}</span>
      {time && <time className="tsup-source-time">{time}</time>}
    </div>
  );
}

export interface SupervisionProcessRound {
  key: string;
  turnId: string;
  label: string;
  at: string;
  summary: string;
  items: Item[];
}

function processCountLabel(counts: SupervisionActionCounts): string {
  const parts: string[] = [];
  if (counts.say) parts.push(t('supervise.shortPushes', counts.say));
  if (counts.answer) parts.push(t('supervise.shortAnswers', counts.answer));
  if (counts.accept) parts.push(t('supervise.processAccepts', counts.accept));
  if (counts.stop) parts.push(t('supervise.processStops', counts.stop));
  return parts.join(' · ');
}

/** One quiet disclosure for a single turn or a run of consecutive background turns. */
export function SupervisionTurnHeader({
  turnId,
  source,
  sourceLabel,
  rounds,
  counts,
  at,
  renderItems,
}: {
  turnId: string;
  source: PatrolTurnMeta | null;
  sourceLabel: string;
  rounds: SupervisionProcessRound[];
  counts: SupervisionActionCounts;
  at: string;
  renderItems: (items: Item[]) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const hasProcess = rounds.length > 0;
  if (!source && !hasProcess) return null;
  const countText = processCountLabel(counts);
  const multi = rounds.length > 1;
  const processTitle = source
    ? countText || t('supervise.processInline')
    : [multi ? t('supervise.processRounds', rounds.length) : t('supervise.processBackground'), countText].filter(Boolean).join(' · ');
  const time = !source && at ? clockLabel(at) : '';

  return (
    <>
      <div className="tsup-turn-head" data-turn={turnId}>
        {source && <SupervisionSourceLine meta={source} label={sourceLabel} />}
        {hasProcess && (
          <button
            type="button"
            className={`tsup-process-toggle${source ? ' is-inline' : ''}`}
            aria-expanded={open}
            aria-controls={panelId}
            aria-label={t('supervise.processAria')}
            title={t('supervise.processAria')}
            onClick={() => setOpen((value) => !value)}
          >
            <IconRefresh size={12} />
            <span className="tsup-process-summary">{processTitle}</span>
            {time && <time className="tsup-process-time">{time}</time>}
            <span className="tsup-pill-chevron"><IconChevron size={12} open={open} /></span>
          </button>
        )}
      </div>
      {open && hasProcess && (
        <div id={panelId} className="tsup-process-timeline" role="group" aria-label={t('supervise.processAria')}>
          {rounds.map((round) => (
            <section className="tsup-process-event" key={round.key} data-turn={round.turnId}>
              <div className="tsup-process-event-head">
                {round.at && <time>{clockLabel(round.at)}</time>}
                <strong>{round.label}</strong>
              </div>
              {round.summary && <div className="tsup-process-result">{round.summary}</div>}
              {renderItems(round.items)}
            </section>
          ))}
        </div>
      )}
    </>
  );
}

function BranchListPopover({
  heading,
  rows,
  count = rows.length,
  agentsById,
  supervising,
  onSelect,
}: {
  heading: string;
  rows: DockRow[];
  count?: number;
  agentsById: ReadonlyMap<string, AgentInfo>;
  supervising: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="tsup-pop">
      <div className="tsup-pop-head">
        <span>{heading}</span>
        <span>{count}</span>
      </div>
      {rows.length === 0 ? (
        <div className="tsup-pop-empty">{t('supervise.bucketEmpty')}</div>
      ) : (
        rows.map((row) => {
          const branch = row.thread;
          const st = dockRowState(row);
          const title = dockRowTitle(row);
          const tag = dockRowTag(row);
          const meta = branchMetaParts(branch, agentsById);
          const targetId = dockRowTarget(row);
          return (
            <div className="tsup-branch-entry" key={row.key}>
              <button
                type="button"
                className="tsup-branch-card"
                title={row.item?.summary ?? undefined}
                onClick={() => onSelect(targetId)}
              >
                <span className="tsup-branch-lead" aria-hidden="true">
                  {meta.icon ? <AgentMark path={meta.icon} size={14} /> : <IconFork size={13} />}
                </span>
                <span className="tsup-branch-main">
                  <span className="tsup-branch-top">
                    <span className="tsup-branch-title">{title}</span>
                    {tag && <span className="tsup-branch-tag">{tag}</span>}
                    {supervising && st.tone !== 'done' && (
                      <span className="tsup-sup-chip">
                        <IconCheck size={10} />
                        <span>{t('supervise.supervisingChip')}</span>
                      </span>
                    )}
                  </span>
                  <span className={`tsup-branch-sub is-${st.tone}`}>
                    {st.tone === 'done' ? <IconCheckCircle size={11} filled /> : <IconClock size={11} />}
                    <span>{st.text}</span>
                    {meta.rest.length > 0 && <span className="tsup-branch-meta-tail">· {meta.rest.slice(0, 2).join(' · ')}</span>}
                  </span>
                </span>
                <span className="tsup-branch-open" aria-hidden="true">
                  <IconExternal size={13} />
                </span>
              </button>
              {(!row.item || row.item.kind === 'branch') && branch && (
                <ThinResultCard
                  result={branch.thinResult}
                  drift={branch.drift}
                  onOpenChecker={onSelect}
                />
              )}
            </div>
          );
        })
      )}
    </div>
  );
}

function DoneBranchListPopover({
  heading,
  rows,
  count,
  unseen,
  agentsById,
  onMarkSeen,
  onSelect,
}: {
  heading: string;
  rows: DockRow[];
  count?: number;
  unseen: Thread[];
  agentsById: ReadonlyMap<string, AgentInfo>;
  onMarkSeen: (items: Thread[]) => void;
  onSelect: (id: string) => void;
}) {
  useEffect(() => {
    if (unseen.length > 0) onMarkSeen(unseen);
  }, [onMarkSeen, unseen]);

  return (
    <BranchListPopover
      heading={heading}
      rows={rows}
      count={count}
      agentsById={agentsById}
      supervising={false}
      onSelect={onSelect}
    />
  );
}

/**
 * In-place Needs-You popover (LoopX Mist Blue + keyboard shortcut aesthetic):
 * lazily loads pending approvals & questions on open so the user can approve, reject, or answer
 * single-question items directly — including pressing 1 / 2 / 3 on keyboard for the first live item.
 */
function NeedsYouPopover({
  api,
  ownerId,
  rows,
  count = rows.length,
  agentsById,
  onSelect,
  onRefresh,
  onError,
}: {
  api: Api;
  ownerId: string;
  rows: DockRow[];
  /** Canonical server count; can include review/drift items that have no pending card. */
  count?: number;
  agentsById: ReadonlyMap<string, AgentInfo>;
  onSelect: (id: string) => void;
  onRefresh: () => unknown;
  onError: (error: unknown) => void;
}) {
  const pendingTargets = rows.filter((row): row is DockRow & { thread: Thread } =>
    Boolean(row.thread) && (!row.item || row.item.kind === 'branch'));
  const pendingTargetCount = pendingTargets.length;
  const pendingTargetKey = pendingTargets.map((row) => row.thread.id).join('|');
  const [state, setState] = useState<'loading' | 'ready' | 'error'>(() => (pendingTargetCount ? 'loading' : 'ready'));
  const [details, setDetails] = useState<Map<string, TopicSupervisionBranch>>(new Map());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [handled, setHandled] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (!pendingTargetCount) {
      setState('ready');
      return;
    }
    let alive = true;
    setState('loading');
    void api.threadSupervision(ownerId).then(
      (snap) => {
        if (!alive) return;
        setDetails(new Map(snap.threads.map((item) => [item.id, item])));
        setState('ready');
      },
      () => {
        if (!alive) return;
        setState('error');
      },
    );
    return () => { alive = false; };
  }, [api, ownerId, pendingTargetKey]);

  const act = useCallback(async (requestId: string, fn: () => Promise<void>) => {
    setBusyId(requestId);
    try {
      await fn();
      setHandled((prev) => new Set(prev).add(requestId));
      await onRefresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusyId(null);
    }
  }, [onError, onRefresh]);

  // First actionable pending request receives 1 / 2 / 3 keyboard shortcuts while the tray is open.
  const firstPending = useMemo(() => {
    for (const branchRow of pendingTargets) {
      const branch = branchRow.thread;
      const list = details.get(branch.id)?.pending ?? [];
      for (const req of list) {
        if (!handled.has(req.requestId)) return { branch, req };
      }
    }
    return null;
    // `rows` is memoized by the dock and stays stable across this popover's local state updates.
  }, [details, handled, rows]);

  useEffect(() => {
    if (!firstPending || busyId) return;
    const { req } = firstPending;
    const actions: Array<() => Promise<void>> = [];
    if (req.kind === 'approval') {
      const allowOptions = req.options.filter((o) => o.kind.startsWith('allow'));
      const rejectOption = req.options.find((o) => o.kind.startsWith('reject'));
      for (const opt of allowOptions) {
        actions.push(() => api.decide(req.requestId, { optionId: opt.optionId }));
      }
      actions.push(() => api.decide(req.requestId, rejectOption ? { optionId: rejectOption.optionId } : { cancel: true }));
    } else if (req.questions.length === 1 && req.questions[0].options.length > 0 && !req.questions[0].multiple) {
      const single = req.questions[0];
      for (const opt of single.options) {
        actions.push(() => api.answerInput(req.requestId, { answers: { [single.id]: [opt.value] } }));
      }
    }
    if (!actions.length) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      const idx = Number(e.key) - 1;
      if (idx >= 0 && idx < Math.min(actions.length, 3)) {
        e.preventDefault();
        e.stopPropagation();
        void act(req.requestId, actions[idx]!);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [act, api, busyId, firstPending]);

  const renderPending = (branch: Thread, req: TopicPendingRequest) => {
    if (handled.has(req.requestId)) {
      return (
        <div key={req.requestId} className="tsup-inline-done">
          <IconCheck size={12} />
          <span>{t('supervise.answeredInline')}</span>
        </div>
      );
    }
    const busy = busyId === req.requestId;
    const isShortcutOwner = firstPending?.req.requestId === req.requestId;
    if (req.kind === 'approval') {
      const allowOptions = req.options.filter((o) => o.kind.startsWith('allow'));
      const rejectOption = req.options.find((o) => o.kind.startsWith('reject'));
      return (
        <div key={req.requestId} className="tsup-inline-req">
          <div className="tsup-inline-req-head">
            <span className="tsup-inline-req-title">{req.command || req.title}</span>
            {req.risk === 'redline' && (
              <span className="tsup-inline-badge warn">{t('supervise.redlineBadge')}</span>
            )}
          </div>
          {req.riskReason && <div className="tsup-inline-reason">{req.riskReason}</div>}
          <div className="tsup-inline-actions">
            {allowOptions.map((opt, idx) => (
              <button
                key={opt.optionId}
                type="button"
                className={`tsup-inline-btn${opt.kind === 'allow_once' ? ' primary' : ''}`}
                disabled={busy}
                onClick={() => void act(req.requestId, () => api.decide(req.requestId, { optionId: opt.optionId }))}
              >
                {isShortcutOwner && idx < 3 && <kbd className="tsup-kbd">{idx + 1}</kbd>}
                <span>{opt.name}</span>
              </button>
            ))}
            <button
              type="button"
              className="tsup-inline-btn"
              disabled={busy}
              onClick={() => void act(req.requestId, () => api.decide(req.requestId, rejectOption ? { optionId: rejectOption.optionId } : { cancel: true }))}
            >
              {isShortcutOwner && allowOptions.length < 3 && <kbd className="tsup-kbd">{allowOptions.length + 1}</kbd>}
              <span>{rejectOption?.name || t('supervise.rejectApproval')}</span>
            </button>
          </div>
        </div>
      );
    }

    const single = req.questions.length === 1 && req.questions[0].options.length > 0 && !req.questions[0].multiple
      ? req.questions[0]
      : null;
    if (!single) {
      return (
        <div key={req.requestId} className="tsup-inline-req">
          <div className="tsup-inline-req-title">{req.questions[0]?.question || req.title}</div>
          <div className="tsup-inline-actions">
            <button type="button" className="tsup-inline-btn" onClick={() => onSelect(branch.id)}>
              {t('supervise.openBranchMulti')}
            </button>
          </div>
        </div>
      );
    }

    return (
      <div key={req.requestId} className="tsup-inline-req">
        <div className="tsup-inline-req-title">{single.question || req.title}</div>
        <div className="tsup-inline-actions">
          {single.options.map((opt, idx) => (
            <button
              key={opt.value}
              type="button"
              className={`tsup-inline-btn${opt.recommended ? ' primary' : ''}`}
              disabled={busy}
              onClick={() => void act(req.requestId, () => api.answerInput(req.requestId, { answers: { [single.id]: [opt.value] } }))}
            >
              {isShortcutOwner && idx < 3 && <kbd className="tsup-kbd">{idx + 1}</kbd>}
              <span>{opt.label}</span>
              {opt.recommended && <span className="tsup-rec-tag">{t('supervise.recommendedBadge')}</span>}
            </button>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div className="tsup-pop">
      <div className="tsup-pop-head">
        <span>{t('supervise.bucketNeedsYou')}</span>
        <span>{count}</span>
      </div>
      {rows.length === 0 ? (
        <div className="tsup-pop-empty">{t('supervise.bucketEmpty')}</div>
      ) : (
        <>
          {state === 'loading' && <div className="tsup-pop-status">{t('supervise.loadingPending')}</div>}
          {state === 'error' && <div className="tsup-pop-status warn">{t('supervise.loadPendingFailed')}</div>}
          {rows.map((row) => {
            const branch = row.thread;
            const st = dockRowState(row);
            const title = dockRowTitle(row);
            const tag = dockRowTag(row);
            const meta = branchMetaParts(branch, agentsById);
            const targetId = dockRowTarget(row);
            const pending = branch && (!row.item || row.item.kind === 'branch')
              ? details.get(branch.id)?.pending ?? []
              : [];
            return (
              <div key={row.key} className="tsup-needs-wrap">
                <button
                  type="button"
                  className="tsup-branch-card"
                  title={row.item?.summary ?? undefined}
                  onClick={() => onSelect(targetId)}
                >
                  <span className="tsup-branch-lead" aria-hidden="true">
                    {meta.icon ? <AgentMark path={meta.icon} size={14} /> : <IconFork size={13} />}
                  </span>
                  <span className="tsup-branch-main">
                    <span className="tsup-branch-top">
                      <span className="tsup-branch-title">{title}</span>
                      {tag && <span className="tsup-branch-tag">{tag}</span>}
                    </span>
                    <span className={`tsup-branch-sub is-${st.tone}`}>
                      <IconClock size={11} />
                      <span>{st.text}</span>
                      {meta.rest.length > 0 && <span className="tsup-branch-meta-tail">· {meta.rest.slice(0, 2).join(' · ')}</span>}
                    </span>
                  </span>
                  <span className="tsup-branch-open" aria-hidden="true">
                    <IconExternal size={13} />
                  </span>
                </button>
                {branch && pending.map((req) => renderPending(branch, req))}
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}

/**
 * Compact topic-status dock above the composer. Watch, pending decisions, running branches and
 * newly finished branches share one compact row of independent pills; full goal and decision
 * details stay in popovers.
 */
export function TopicSupervisionDock({
  api,
  thread,
  threads,
  agents,
  suppressNeeds = false,
  onOpenThread,
  onRefresh,
  onError,
}: {
  api: Api;
  thread: Thread;
  threads: Thread[];
  agents?: AgentInfo[];
  /** The global pending-decision bar already shows this queue; keep only working/done here. */
  suppressNeeds?: boolean;
  onOpenThread: (threadId: string) => void;
  onRefresh: () => unknown;
  onError: (error: unknown) => void;
}) {
  const [stopping, setStopping] = useState(false);
  const [seenDone, setSeenDone] = useState<Record<string, number>>(() => readSeenDoneMap());
  const buckets = useMemo(() => topicFamilyBuckets(thread, threads), [thread, threads]);
  const agentsById = useMemo(() => new Map((agents ?? []).map((a) => [a.id, a])), [agents]);
  const unseenDone = useMemo(() => unseenDoneThreads(buckets.done, seenDone), [buckets.done, seenDone]);
  const isPureWorker = isPureWorkerBranch(thread);
  const watch = !isPureWorker && thread.supervision?.active ? thread.supervision : null;
  const [projection, setProjection] = useState<{ ownerId: string; snapshot: WorkItemsSnapshot } | null>(null);
  const unsupportedRef = useRef(false);
  const familyRevision = useMemo(() => [
    ...buckets.needsYou,
    ...buckets.working,
    ...buckets.done,
  ].map((item) => [
    item.id,
    item.status,
    item.waiting ? 'waiting' : '',
    item.waitingReason ?? '',
    item.doneAt ?? '',
    item.report?.stage ?? '',
    item.reviewStatus ?? item.review?.status ?? '',
    item.drift?.status ?? '',
    item.autoReview?.status ?? '',
    item.updatedAt,
  ].join(':')).join('|'), [buckets]);

  // The server projection is an optional enhancement: local buckets render immediately and a
  // missing/old endpoint never becomes a visible error or blocks the dock.
  useEffect(() => {
    if (isPureWorker || buckets.total === 0 || unsupportedRef.current) return;
    if (typeof api.workItems !== 'function') {
      unsupportedRef.current = true;
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api.workItems(thread.id, controller.signal).then((raw) => {
        const snapshot = parseWorkItemsSnapshot(raw);
        if (snapshot && snapshot.ownerId === thread.id) setProjection({ ownerId: thread.id, snapshot });
      }, (error: unknown) => {
        if (controller.signal.aborted) return;
        if (isMissingWorkItemsEndpoint(error)) unsupportedRef.current = true;
        // Keep the last good projection or the local fallback for transient failures.
      });
    }, 120);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, thread.id, buckets.total, familyRevision, isPureWorker]);

  const activeProjection = buckets.total > 0 && projection?.ownerId === thread.id ? projection.snapshot : null;
  const counts = topicFamilyCountView(buckets, activeProjection);
  const rows = useMemo(() => {
    if (!activeProjection) {
      return {
        needsYou: buckets.needsYou.map((branch) => ({ key: branch.id, thread: branch })),
        working: buckets.working.map((branch) => ({ key: branch.id, thread: branch })),
        done: buckets.done.map((branch) => ({ key: branch.id, thread: branch })),
      };
    }
    const byId = new Map(threads.map((item) => [item.id, item]));
    const next: { needsYou: DockRow[]; working: DockRow[]; done: DockRow[] } = {
      needsYou: [], working: [], done: [],
    };
    for (const item of activeProjection.items) {
      if (item.kind === 'watch') continue;
      const bucket = item.state === 'needs_you' || item.state === 'failed'
        ? 'needsYou'
        : item.state === 'running' ? 'working' : 'done';
      next[bucket].push({
        key: item.id,
        item,
        thread: item.targetId ? byId.get(item.targetId) : undefined,
      });
    }
    return next;
  }, [activeProjection, buckets, threads]);

  if (isPureWorker || (counts.total === 0 && !watch)) return null;
  if (suppressNeeds && !watch && counts.working === 0 && counts.done === 0) return null;

  const stopWatch = async (close: () => void) => {
    setStopping(true);
    try {
      await api.stopThreadSupervision(thread.id);
      await onRefresh();
      close();
    } catch (err) {
      onError(err);
    } finally {
      setStopping(false);
    }
  };

  const openAndAcknowledge = (id: string, close: () => void) => {
    const match = buckets.done.find((item) => item.id === id);
    if (match) setSeenDone(markDoneSeen([match]));
    close();
    onOpenThread(id);
  };

  const hasRunning = rows.working.some((row) => row.thread?.status === 'running');
  const showBuckets = counts.total > 0 && (counts.working > 0 || counts.done > 0 || !suppressNeeds);

  const watchControl = watch ? (
    <Popover
      label={t('supervise.watchPillLabel')}
      placement="above"
      align="start"
      triggerClassName={`tsup-dock-watch-bar${showBuckets ? ' is-icon' : ' is-label'}`}
      triggerLabel={t('supervise.watchIconLabel')}
      triggerTitle={t('supervise.watchIconLabel')}
      trigger={
        <>
          <IconRefresh size={14} />
          {!showBuckets && <span>{t('supervise.watchShort')}</span>}
        </>
      }
    >
      {(close) => (
        <div className="tsup-pop">
          <div className="tsup-watch-detail">
            <div className="tsup-watch-goal">
              {watch.goal || (watch.mode === 'loop' ? t('supervise.loopDefaultGoal', watch.intervalMinutes ?? 30) : t('supervise.watchDefaultGoal'))}
            </div>
            <div className="tsup-watch-meta">
              {watch.mode === 'loop' && watch.nextAt
                ? t('supervise.watchMetaLoop', clockLabel(watch.nextAt), watch.attempts, watch.maxAttempts)
                : t('supervise.watchMetaEvent', watch.attempts, watch.maxAttempts)}
            </div>
            <button
              type="button"
              className="tsup-watch-stop"
              disabled={stopping}
              onClick={() => void stopWatch(close)}
            >
              {t('supervise.stopWatch')}
            </button>
          </div>
        </div>
      )}
    </Popover>
  ) : null;

  return (
    <div className="tsup-dock" role="region" aria-label={t('supervise.dockLabel')}>
      <div className="tsup-dock-pills">
        {watchControl}

        {showBuckets && (
          <>
          {!suppressNeeds && <Popover
            label={t('supervise.bucketNeedsYou')}
            placement="above"
            align="start"
            triggerClassName={`tsup-dock-pill is-needs${counts.needsYou > 0 ? ' attention' : ''}`}
            trigger={
              <span>
                {counts.needsYou > 0
                  ? t('supervise.pillNeedsYouCount', counts.needsYou)
                  : t('supervise.pillNeedsYou')}
              </span>
            }
          >
            {(close) => (
              <NeedsYouPopover
                api={api}
                ownerId={thread.id}
                rows={rows.needsYou}
                count={counts.needsYou}
                agentsById={agentsById}
                onSelect={(id) => { close(); onOpenThread(id); }}
                onRefresh={onRefresh}
                onError={onError}
              />
            )}
          </Popover>}

          <Popover
            label={t('supervise.bucketWorking')}
            placement="above"
            align="start"
            triggerClassName="tsup-dock-pill is-progress"
            trigger={
              <>
                {(hasRunning || Boolean(watch)) && (
                  <span className="tsup-dock-dot running" aria-hidden="true" />
                )}
                <span>
                  {counts.working > 0
                    ? t('supervise.pillWorkingCount', counts.working)
                    : t('supervise.pillWorking')}
                </span>
              </>
            }
          >
            {(close) => (
              <BranchListPopover
                heading={t('supervise.bucketWorking')}
                rows={rows.working}
                count={counts.working}
                agentsById={agentsById}
                supervising={Boolean(watch)}
                onSelect={(id) => { close(); onOpenThread(id); }}
              />
            )}
          </Popover>

          <Popover
            label={t('supervise.bucketDone')}
            placement="above"
            align="start"
            triggerClassName={`tsup-dock-pill is-done${unseenDone.length > 0 ? ' is-unseen' : ''}`}
            trigger={
              <>
                {counts.done > 0 && <IconCheck size={12} />}
                <span>
                  {counts.done > 0
                    ? t('supervise.pillDoneCount', counts.done)
                    : t('supervise.pillDone')}
                </span>
              </>
            }
          >
            {(close) => (
              <DoneBranchListPopover
                heading={t('supervise.bucketDone')}
                rows={rows.done}
                count={counts.done}
                unseen={unseenDone}
                agentsById={agentsById}
                onMarkSeen={(items) => setSeenDone(markDoneSeen(items))}
                onSelect={(id) => openAndAcknowledge(id, close)}
              />
            )}
          </Popover>
          </>
        )}
      </div>
    </div>
  );
}
