import type { Thread } from './api';
import type { Item, SupervisionAction } from './timeline';

export type SupervisionAnswerEntry = Extract<SupervisionAction, { action: 'answer' }>;
export type SupervisionBranchEntry = Extract<SupervisionAction, { action: 'branch' }>;

/** Minimum consecutive branch handoff cards before collapsing behind a summary pill (matching Persona). */
export const BRANCH_COLLAPSE_MIN = 3;

export type GroupedRenderEntry =
  | { kind: 'item'; item: Item; originalIndex: number }
  | {
      kind: 'supervision-answers';
      key: string;
      turnId: string;
      targetId: string;
      targetTitle: string;
      entries: SupervisionAnswerEntry[];
    }
  | {
      kind: 'supervision-branches';
      key: string;
      entries: SupervisionBranchEntry[];
    };

export interface SilentSupervisionMeta {
  summary: string;
  mode: 'watch' | 'loop';
  at: string;
  answerCount: number;
  sayCount: number;
}

export type PatrolCategory = 'anomaly' | 'needs_you' | 'summary' | 'update';

export interface PatrolTurnMeta {
  category: PatrolCategory;
  tone: 'warn' | 'info' | 'ok';
  at: string;
}

// Unicode escapes keep CJK keyword matching out of source literals (enforced by i18n.test.ts).
const ANOMALY_RE = /\u5f02\u5e38|\u5faa\u73af|\u5361\u4f4f|\u963b\u585e|\u5931\u8d25|\u51fa\u9519|\u8d85\u65f6|\u62a5\u9519|loop|stuck|blocked|error|fail|anomal/i;
const NEEDS_YOU_RE = /\u9700\u8981\u4f60|\u62cd\u677f|\u786e\u8ba4|\u6388\u6743|\u5ba1\u6279|\u7ea2\u7ebf|wait(?:ing)?\s+for\s+you|approval|confirm/i;

/**
 * Classifies a non-silent supervision wake turn that produced a user-visible assistant reply so the
 * timeline can wrap it in the LoopX-style patrol card with a semantic category chip.
 */
export function patrolTurnMeta(turnItems: Item[]): PatrolTurnMeta | null {
  const first = turnItems[0];
  if (!first || first.kind !== 'user' || first.channel?.kind !== 'supervise') return null;
  if (silentSupervisionTurn(turnItems)) return null;
  const answer = turnItems.find((it): it is Extract<Item, { kind: 'assistant' }> => it.kind === 'assistant' && Boolean(it.text.trim()));
  if (!answer) return null;
  const hasError = turnItems.some((it) => it.kind === 'error');
  const text = answer.text;
  const actionAt = turnItems.find((it): it is Extract<Item, { kind: 'actions' }> => it.kind === 'actions')?.at;
  const supAt = turnItems.find((it): it is Extract<Item, { kind: 'supervision' }> => it.kind === 'supervision')?.data.at;
  const workAt = turnItems.find((it): it is Extract<Item, { kind: 'work' }> => it.kind === 'work');
  const at = actionAt || supAt || workAt?.endedAt || workAt?.startedAt || '';

  if (hasError || ANOMALY_RE.test(text)) {
    return { category: 'anomaly', tone: 'warn', at };
  }
  if (NEEDS_YOU_RE.test(text)) {
    return { category: 'needs_you', tone: 'warn', at };
  }
  if (first.channel.mode === 'loop') {
    return { category: 'summary', tone: 'info', at };
  }
  return { category: 'update', tone: 'ok', at };
}

const SEEN_DONE_KEY = 'calli.supervision.seenDone';

/** Reads per-thread timestamps marking when completed branches were acknowledged by the user. */
export function readSeenDoneMap(): Record<string, number> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(SEEN_DONE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Records that completed branches have been seen so the "just finished" highlight clears cleanly. */
export function markDoneSeen(threads: ReadonlyArray<Pick<Thread, 'id' | 'doneAt' | 'updatedAt'>>): Record<string, number> {
  const current = readSeenDoneMap();
  const now = Date.now();
  for (const item of threads) {
    const stamp = Date.parse(item.doneAt || item.updatedAt || '') || now;
    current[item.id] = Math.max(current[item.id] ?? 0, stamp, now);
  }
  // Keep storage bounded to the 120 most recent entries.
  const entries = Object.entries(current).sort((a, b) => b[1] - a[1]).slice(0, 120);
  const next = Object.fromEntries(entries);
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(SEEN_DONE_KEY, JSON.stringify(next));
  } catch {
    // Storage quota or private mode: degrade gracefully.
  }
  return next;
}

/** Returns done branches whose completion timestamp is newer than what the user already saw. */
export function unseenDoneThreads(done: readonly Thread[], seen: Readonly<Record<string, number>>): Thread[] {
  return done.filter((item) => {
    const stamp = Date.parse(item.doneAt || item.updatedAt || '');
    if (!Number.isFinite(stamp)) return false;
    return (seen[item.id] ?? 0) < stamp;
  });
}

/**
 * Collapses consecutive `supervision` auto-answer actions targeting the same child thread into one
 * expandable pill (solving Persona's 13-stacked-pills wall on mobile while preserving full audit detail).
 * Also omits bare `finish` markers from ordinary visible item flow.
 */
export function groupSupervisionItems(list: Item[]): GroupedRenderEntry[] {
  const out: GroupedRenderEntry[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (item.kind === 'supervision' && item.data.action === 'finish') continue;
    if (item.kind === 'supervision' && item.data.action === 'answer') {
      const prev = out[out.length - 1];
      if (prev?.kind === 'supervision-answers' && prev.targetId === item.data.targetId && prev.turnId === item.turnId) {
        prev.entries.push(item.data);
      } else {
        out.push({
          kind: 'supervision-answers',
          key: item.key,
          turnId: item.turnId,
          targetId: item.data.targetId,
          targetTitle: item.data.targetTitle,
          entries: [item.data],
        });
      }
      continue;
    }
    if (item.kind === 'supervision' && item.data.action === 'branch') {
      const branch = item.data;
      const prev = out[out.length - 1];
      if (prev?.kind === 'supervision-branches') {
        // Deduplicate repeated handoff marks for the same branch within one consecutive run.
        if (!prev.entries.some((e) => e.targetId === branch.targetId)) prev.entries.push(branch);
      } else {
        out.push({
          kind: 'supervision-branches',
          key: item.key,
          entries: [branch],
        });
      }
      continue;
    }
    out.push({ kind: 'item', item, originalIndex: i });
  }
  return out;
}

/**
 * Returns fold metadata when a completed background supervision/loop wakeup turn explicitly finished
 * with `visibility: "silent"` and had no errors or later `visibility: "user"` promotion.
 */
export function silentSupervisionTurn(turnItems: Item[]): SilentSupervisionMeta | null {
  const first = turnItems[0];
  if (!first || first.kind !== 'user' || first.channel?.kind !== 'supervise') return null;
  if (turnItems.some((it) => it.kind === 'waiting' || it.kind === 'error' || (it.kind === 'work' && !it.done))) {
    return null;
  }
  let silentFinish: Extract<SupervisionAction, { action: 'finish' }> | null = null;
  let answerCount = 0;
  let sayCount = 0;
  for (const it of turnItems) {
    if (it.kind !== 'supervision') continue;
    if (it.data.action === 'answer') answerCount++;
    else if (it.data.action === 'say') sayCount++;
    else if (it.data.action === 'finish') {
      if (it.data.visibility === 'user') return null;
      silentFinish = it.data;
    }
  }
  if (!silentFinish) return null;
  return {
    summary: silentFinish.summary,
    mode: first.channel.mode === 'loop' ? 'loop' : 'watch',
    at: silentFinish.at,
    answerCount,
    sayCount,
  };
}

export interface TopicFamilyBuckets {
  total: number;
  needsYou: Thread[];
  working: Thread[];
  done: Thread[];
}

/**
 * True when a thread is locked to pure worker execution (dispatched/supervised sub-agent or quick
 * side-chat ask). User-initiated manual forks and handoff continuations (`supervised !== true`)
 * remain full working conversations that can dispatch and supervise workers.
 */
export function isPureWorkerBranch(
  thread: Pick<Thread, 'id' | 'forkGroup' | 'supervised' | 'forkKind'> | null | undefined,
): boolean {
  return Boolean(thread?.forkGroup && thread.forkGroup !== thread.id && (thread.supervised || thread.forkKind === 'ask'));
}

/**
 * Whether an independent read-only review may be requested for this branch: an idle, non-archived
 * topic child that is not itself reviewing another branch. Mirrors the daemon's `assertCanSupervise`,
 * whose one special case keeps a lightweight side-chat ask branch out until it is manually marked
 * supervised from the sidebar menu.
 */
type RelatedCheckableThread = Pick<Thread, 'id' | 'forkGroup' | 'forkKind' | 'supervised' | 'archivedAt' | 'status' | 'reviewTargetId' | 'driftTargetId'>;

function canRequestRelatedCheck(thread: RelatedCheckableThread | null | undefined): boolean {
  if (!thread?.forkGroup || thread.forkGroup === thread.id) return false;
  if (thread.archivedAt || thread.status === 'running') return false;
  if (thread.reviewTargetId || thread.driftTargetId) return false;
  return !(thread.forkKind === 'ask' && !thread.supervised);
}

/** Whether an independent read-only review may be requested for this branch. */
export function canRequestRelatedReview(thread: RelatedCheckableThread | null | undefined): boolean {
  return canRequestRelatedCheck(thread);
}

/** Whether a read-only drift check may be requested; same idle child-branch guard as review. */
export function canRequestRelatedDrift(thread: RelatedCheckableThread | null | undefined): boolean {
  return canRequestRelatedCheck(thread);
}

/**
 * Synchronously derives the supervising conversation's local non-archived supervised child branches
 * from the already-loaded thread list (zero extra requests, zero layout jump).
 * Pure worker branches (`supervised: true` or `forkKind: 'ask'`) stay pure execution views and never
 * render a family supervision dock; manual forks/handoffs (`supervised: false`) can supervise workers
 * in their topic family.
 */
export function topicFamilyBuckets(selected: Thread | undefined, threads: Thread[]): TopicFamilyBuckets {
  if (!selected || selected.archivedAt) return { total: 0, needsYou: [], working: [], done: [] };
  if (isPureWorkerBranch(selected)) {
    return { total: 0, needsYou: [], working: [], done: [] };
  }
  const groupId = selected.forkGroup || selected.id;
  const related = threads.filter((t) => {
    if (t.id === selected.id || t.archivedAt) return false;
    return t.forkGroup === groupId && t.supervised === true;
  });

  const needsYou: Thread[] = [];
  const working: Thread[] = [];
  const done: Thread[] = [];
  for (const t of related) {
    if (t.doneAt) {
      done.push(t);
    } else if (t.waiting || t.status === 'error' || t.report?.stage === 'blocked') {
      needsYou.push(t);
    } else if (t.status !== 'running' && t.report?.stage === 'review') {
      done.push(t);
    } else {
      working.push(t);
    }
  }
  return { total: related.length, needsYou, working, done };
}
