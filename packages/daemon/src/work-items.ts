/**
 * One read-only projection for all background work attached to a topic.
 *
 * The projection deliberately has no persistence of its own: branches, review/drift journals and
 * the supervision watch remain the facts. This module only assigns each fact one identity,
 * resolves its state and derives every count from the resulting item set.
 */

export type WorkItemKind = 'branch' | 'review' | 'drift' | 'watch';
export type WorkItemState = 'needs_you' | 'running' | 'failed' | 'done';

export interface WorkItem {
  id: string;
  kind: WorkItemKind;
  state: WorkItemState;
  title: string;
  tag: string | null;
  agent: string | null;
  hostId: string | null;
  /** The execution branch for a branch item; the inspected branch for review/drift; the owner for watch. */
  targetId: string | null;
  updatedAt: string;
  summary: string | null;
  pendingCount: number;
}

export interface WorkItemsCounts {
  needsYou: number;
  running: number;
  failed: number;
  done: number;
  total: number;
}

export interface WorkItemsSnapshot {
  ownerId: string;
  rootId: string;
  counts: WorkItemsCounts;
  items: WorkItem[];
}

/** The subset of an enriched related row used by the projection. */
export interface WorkItemThreadFact {
  id: string;
  title: string;
  tag?: string | null;
  agent?: string | null;
  status?: 'running' | 'idle' | 'error' | string;
  done?: boolean;
  archived?: boolean;
  remote?: boolean;
  updatedAt?: string | null;
  supervised?: boolean;
  supervisedBy?: string | null;
  waiting?: 'approval' | 'question' | 'plan' | null;
  progress?: { stage?: string | null; note?: string | null } | null;
  lastError?: string | null;
  lastReplyPreview?: string | null;
  pending?: readonly unknown[];
  review?: WorkItemReviewFact | null;
  drift?: WorkItemDriftFact | null;
  /** Set on a reviewer thread: the branch it inspected. */
  reviewTargetId?: string | null;
  /** Set on a drift-checker thread: the branch it inspected. */
  driftTargetId?: string | null;
}

export interface WorkItemReviewFact {
  status: 'running' | 'passed' | 'changes_requested' | 'inconclusive' | string;
  summary?: string | null;
  updatedAt?: string | null;
  reviewerThreadId?: string | null;
}

export interface WorkItemDriftFact {
  status: 'running' | 'done' | 'inconclusive' | string;
  verdict?: 'aligned' | 'drifted' | 'stop' | string | null;
  summary?: string | null;
  gaps?: string[] | null;
  checkedAt?: string | null;
  checkerThreadId?: string | null;
}

export interface WorkItemWatchFact {
  active: boolean;
  mode?: 'watch' | 'loop' | string;
  goal?: string | null;
}

export interface WorkItemsProjectionInput {
  ownerId: string;
  rootId?: string | null;
  threads: readonly WorkItemThreadFact[];
  watch?: WorkItemWatchFact | null;
  /** The owner row is excluded from the family listing, so its clock is passed separately. */
  ownerUpdatedAt?: string | null;
}

const STATE_RANK: Record<WorkItemState, number> = {
  needs_you: 0,
  running: 1,
  failed: 2,
  done: 3,
};

function text(value: string | null | undefined): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || null;
}

function branchState(thread: WorkItemThreadFact): WorkItemState {
  // A person's explicit done marker wins, matching the existing topic dock.
  if (thread.done) return 'done';
  if ((thread.pending?.length ?? 0) > 0 || thread.waiting || thread.progress?.stage === 'blocked') return 'needs_you';
  if (thread.lastError || thread.status === 'error') return 'failed';
  if (thread.status === 'running') return 'running';
  // An idle branch that reported it is waiting for acceptance is already finished from the
  // execution point of view; other idle branches remain open work.
  if (thread.progress?.stage === 'review') return 'done';
  return 'running';
}

function reviewState(review: WorkItemReviewFact, reviewer: WorkItemThreadFact | undefined): WorkItemState {
  if ((reviewer?.pending?.length ?? 0) > 0 || reviewer?.waiting) return 'needs_you';
  if (review.status === 'running') return reviewer?.lastError || reviewer?.status === 'error' ? 'failed' : 'running';
  if (review.status === 'passed') return 'done';
  if (review.status === 'changes_requested') return 'needs_you';
  // Inconclusive or malformed terminal reviews did not produce a usable verdict.
  return 'failed';
}

function driftState(drift: WorkItemDriftFact, checker: WorkItemThreadFact | undefined): WorkItemState {
  if ((checker?.pending?.length ?? 0) > 0 || checker?.waiting) return 'needs_you';
  if (drift.status === 'running') return checker?.lastError || checker?.status === 'error' ? 'failed' : 'running';
  if (drift.status === 'inconclusive') return 'failed';
  if (drift.verdict === 'aligned') return 'done';
  if (drift.verdict === 'drifted') return 'needs_you';
  if (drift.verdict === 'stop') return 'failed';
  return 'failed';
}

function summarize(thread: WorkItemThreadFact): string | null {
  return text(thread.lastError)
    ?? text(thread.progress?.note)
    ?? text(thread.lastReplyPreview);
}

function makeCounts(items: readonly WorkItem[]): WorkItemsCounts {
  const counts: WorkItemsCounts = { needsYou: 0, running: 0, failed: 0, done: 0, total: items.length };
  for (const item of items) {
    if (item.state === 'needs_you') counts.needsYou++;
    else if (item.state === 'running') counts.running++;
    else if (item.state === 'failed') counts.failed++;
    else counts.done++;
  }
  return counts;
}

/**
 * Derives the canonical item set for one supervising conversation.
 *
 * Only rows whose resolved `supervisedBy` is exactly `ownerId` belong to that owner. Reviewer and
 * checker threads are not emitted as ordinary branches: their journal record is the single
 * identity for that run, which keeps the same execution unit from being counted twice.
 */
export function projectWorkItems(input: WorkItemsProjectionInput): WorkItemsSnapshot {
  const { ownerId } = input;
  const byId = new Map<string, WorkItemThreadFact>();
  for (const thread of input.threads) {
    if (!byId.has(thread.id)) byId.set(thread.id, thread);
  }

  const items: WorkItem[] = [];
  const add = (item: WorkItem) => items.push(item);

  for (const thread of byId.values()) {
    if (thread.id === ownerId || thread.archived || thread.remote) continue;
    if (!thread.supervised || thread.supervisedBy !== ownerId) continue;

    const reviewer = thread.review?.reviewerThreadId ? byId.get(thread.review.reviewerThreadId) : undefined;
    const checker = thread.drift?.checkerThreadId ? byId.get(thread.drift.checkerThreadId) : undefined;

    // Reviewer/checker rows remain in the related directory for navigation but are represented by
    // their review/drift item below, not by a second branch item.
    if (!thread.reviewTargetId && !thread.driftTargetId) {
      add({
        id: `branch:${thread.id}`,
        kind: 'branch',
        state: branchState(thread),
        title: thread.title || thread.id,
        tag: text(thread.tag),
        agent: text(thread.agent),
        hostId: null,
        targetId: thread.id,
        updatedAt: thread.updatedAt ?? '',
        summary: summarize(thread),
        pendingCount: thread.pending?.length ?? 0,
      });
    }

    if (thread.review) {
      const review = thread.review;
      add({
        id: `review:${thread.id}`,
        kind: 'review',
        state: reviewState(review, reviewer),
        title: thread.title || thread.id,
        tag: '盲审',
        agent: text(reviewer?.agent) ?? text(thread.agent),
        hostId: null,
        targetId: thread.id,
        updatedAt: review.updatedAt || reviewer?.updatedAt || thread.updatedAt || '',
        summary: text(review.summary) ?? summarize(reviewer ?? thread),
        pendingCount: reviewer?.pending?.length ?? 0,
      });
    }

    if (thread.drift) {
      const drift = thread.drift;
      add({
        id: `drift:${thread.id}`,
        kind: 'drift',
        state: driftState(drift, checker),
        title: thread.title || thread.id,
        tag: '防漂移',
        agent: text(checker?.agent) ?? text(thread.agent),
        hostId: null,
        targetId: thread.id,
        updatedAt: drift.checkedAt || checker?.updatedAt || thread.updatedAt || '',
        summary: text(drift.summary) ?? text(drift.gaps?.[0]) ?? summarize(checker ?? thread),
        pendingCount: checker?.pending?.length ?? 0,
      });
    }
  }

  // The armed watch has its own compact control. It is still part of the inventory and counts;
  // the web dock subtracts it from the three branch buckets because that control is separate.
  if (input.watch?.active) {
    add({
      id: `watch:${ownerId}`,
      kind: 'watch',
      state: 'running',
      title: text(input.watch.goal) ?? '持续督办',
      tag: input.watch.mode === 'loop' ? '定时巡检' : '持续督办',
      agent: null,
      hostId: null,
      targetId: ownerId,
      updatedAt: input.ownerUpdatedAt ?? '',
      summary: text(input.watch.goal),
      pendingCount: 0,
    });
  }

  // Defensive identity dedup: one row per kind/target even if a caller merges duplicate listings.
  const unique = new Map<string, WorkItem>();
  for (const item of items) {
    const key = `${item.kind}:${item.id}`;
    if (!unique.has(key)) unique.set(key, item);
  }
  const sorted = [...unique.values()].sort((a, b) => {
    const state = STATE_RANK[a.state] - STATE_RANK[b.state];
    if (state !== 0) return state;
    const time = b.updatedAt.localeCompare(a.updatedAt);
    if (time !== 0) return time;
    return a.id.localeCompare(b.id);
  });

  return {
    ownerId,
    rootId: input.rootId || ownerId,
    counts: makeCounts(sorted),
    items: sorted,
  };
}
