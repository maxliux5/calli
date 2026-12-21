import type { Store } from './store.js';

/**
 * The north-star readout: interruptions that reached a person and whether turns could run.
 *
 * Everything is derived from rows the hub already keeps. The only write is the small
 * `north_star.since` marker, which says when this readout first became able to describe a whole
 * window. Push history is the exception: it lives only in this process and is capped at 20 rows,
 * so an uncovered window reports `pushNotices: null` instead of a reassuring zero.
 */

export const NORTH_STAR_SINCE_KEY = 'north_star.since';
export const NORTH_STAR_VERSION = 1;
export const NORTH_STAR_PUSH_LIMIT = 20;

export type NorthStarDays = 1 | 7;
export type NorthStarScope = 'mainOrSupervising' | 'worker' | 'other';
export type NorthStarFailureReason = 'timeout' | 'quota' | 'offline' | 'auth' | 'other';
export type NorthStarPushState = 'complete' | 'partial' | 'unavailable';
export type NorthStarGap = 'before_recording' | 'push_history' | 'push_unavailable';

export interface NorthStarSince {
  at: string;
  version: number;
}

export interface NorthStarPendingApprovals {
  count: number;
  /** Null when nothing is waiting: there is no oldest request. */
  oldestWaitSec: number | null;
}

export interface NorthStarAvailability {
  attempts: number;
  ok: number;
  failed: number;
  interrupted: number;
  /** Started turns with no terminal event yet, so their result is not known. */
  unknown: number;
  /** ok / attempts; null when there were no attempts rather than 0% or 100%. */
  rate: number | null;
}

export interface NorthStarAgentAvailability extends NorthStarAvailability {
  agent: string;
}

export interface NorthStarAvailabilityDetail extends NorthStarAvailability {
  byScope: Record<NorthStarScope, NorthStarAvailability>;
  byAgent: NorthStarAgentAvailability[];
  failureReasons: Record<NorthStarFailureReason, number>;
}

/** Deduplicated observe-only soft-failure episodes persisted as `softfail.signal` events. */
export interface NorthStarSoftFailures {
  total: number;
  toolLoop: number;
  zeroProgress: number;
  affectedThreads: number;
}

export interface NorthStarSource {
  threadId: string;
  title: string;
  category: NorthStarScope;
  count: number;
}

export interface NorthStarInterruptions {
  /** Known counted items. When `pushNotices` is null this excludes push notices entirely. */
  total: number;
  /** True when `total` is a lower bound because a source does not cover the whole window. */
  totalLowerBound: boolean;
  approvals: number;
  questions: number;
  /** Null when retained push records cannot cover the whole window. */
  pushNotices: number | null;
  /** Retained sent pushes included in `total`, even while `pushNotices` is null. */
  knownPushNotices: number;
  errorAttention: number;
  /** Requests answered by the supervising conversation, excluded from the counts above. */
  supervisorHandled: number;
  /** Raw child-branch pushes muted in favour of a topic summary are not counted anywhere. */
  mutedChildSaved: null;
  repeatedSources: number;
  repeatedItems: number;
  pendingApprovals: NorthStarPendingApprovals;
  topSources: NorthStarSource[];
}

export interface NorthStarCoverage {
  beforeSince: boolean;
  gaps: NorthStarGap[];
  push: {
    state: NorthStarPushState;
    startedAt: string | null;
    retained: number;
    limit: number;
  };
}

export interface NorthStarDay {
  date: string;
  since: string;
  until: string;
  partial: boolean;
  interruptions: Omit<NorthStarInterruptions, 'pendingApprovals' | 'topSources' | 'mutedChildSaved'>;
  availability: NorthStarAvailability;
  /** Optional for older hand-built fixtures; readNorthStar always populates it. */
  softFailures?: NorthStarSoftFailures;
}

export interface NorthStarReport {
  days: NorthStarDays;
  /** Start of the first local calendar day in the window. */
  since: string;
  until: string;
  date: string;
  recordingSince: string;
  partial: boolean;
  coverage: NorthStarCoverage;
  interruptions: NorthStarInterruptions;
  availability: NorthStarAvailabilityDetail;
  /** Optional for older hand-built fixtures; readNorthStar always populates it. */
  softFailures?: NorthStarSoftFailures;
  daily: NorthStarDay[];
}

/** The compact payload shown before the person expands details. */
export interface NorthStarSummary {
  days: NorthStarDays;
  since: string;
  until: string;
  date: string;
  recordingSince: string;
  partial: boolean;
  coverage: NorthStarCoverage;
  interruptions: Pick<NorthStarInterruptions,
    'total' | 'totalLowerBound' | 'pushNotices' | 'supervisorHandled' | 'pendingApprovals'>;
  availability: NorthStarAvailability;
  /** Optional for older hand-built fixtures; northStarSummary always populates it. */
  softFailures?: NorthStarSoftFailures;
}

export interface NorthStarPushRecord {
  at: string;
  kind: string;
  threadId: string | null;
  result: string;
}

export interface NorthStarPushHistory {
  startedAt: string | null;
  records: NorthStarPushRecord[];
  limit?: number;
}

export interface NorthStarOptions {
  /** Testable clock, milliseconds since the epoch. */
  now?: number;
  days?: NorthStarDays;
  /** Defaults to the personal Router thread saved by PersonalRouter. */
  mainThreadId?: string | null;
  /** Omit drill-down structures for the compact first-paint read. */
  detail?: boolean;
  /** Omit when the caller has no push service; that makes push coverage unknown. */
  push?: NorthStarPushHistory | null;
}

interface ThreadInfo {
  id: string;
  title: string;
  agent: string;
  scope: NorthStarScope;
  /** Events copied or imported before this boundary are history, not new activity here. */
  createdAt: number;
}

interface RequestRow {
  thread_id: string;
  turn_id: string | null;
  seq: number;
  ts: string;
  type: string;
  approval_id: string | null;
  input_id: string | null;
  input_kind: string | null;
  auto_type: string | null;
  auto_resolved: number | null;
  ended: number;
}

interface ResolutionRow {
  ts: string;
  type: string;
  approval_id: string | null;
  input_id: string | null;
  answered_by: string | null;
}

interface LifecycleRow {
  thread_id: string;
  turn_id: string | null;
  seq: number;
  type: string;
  ts: string;
  imported: number | null;
  from_terminal: number | null;
  stop_reason: string | null;
  code: string | null;
  message: string | null;
}

interface Attempt {
  key: string;
  threadId: string;
  agent: string;
  startedAt: number;
  outcome?: 'ok' | 'failed' | 'interrupted';
  reason?: NorthStarFailureReason;
}

interface InterruptionItem {
  /** Global notices have no thread and still count, but cannot appear in top sources. */
  threadId: string | null;
  at: number;
  kind: 'approval' | 'question' | 'push' | 'error';
}

interface DayBounds {
  date: string;
  start: number;
  /** Exclusive end of the local calendar day. */
  end: number;
}

const EMPTY_REASONS = (): Record<NorthStarFailureReason, number> => ({
  timeout: 0,
  quota: 0,
  offline: 0,
  auth: 0,
  other: 0,
});

/**
 * Must match the partial index predicate in Store. SQLite only proves that an `IN (...)` subset
 * implies a partial index when the full list is also present, so the queries below repeat this
 * list alongside their narrower type filter.
 */
const INDEXED_EVENT_TYPES_SQL = `('turn.started', 'turn.done', 'turn.error', 'turn.interrupted',
  'approval.request', 'approval.resolved', 'input.request', 'input.resolved', 'supervision.action')`;

export function ensureNorthStarSince(store: Store, now = Date.now()): NorthStarSince {
  try {
    const saved = store.hubSetting<Partial<NorthStarSince>>(NORTH_STAR_SINCE_KEY, {});
    if (saved && typeof saved.at === 'string' && Number.isFinite(Date.parse(saved.at))) {
      return { at: saved.at, version: typeof saved.version === 'number' ? saved.version : NORTH_STAR_VERSION };
    }
  } catch {
    // An unreadable value is replaced below; the rest of the hub's settings stay untouched.
  }
  const value = { at: new Date(now).toISOString(), version: NORTH_STAR_VERSION };
  store.saveHubSetting(NORTH_STAR_SINCE_KEY, value);
  return value;
}

function localDayKey(at: Date): string {
  const year = at.getFullYear();
  const month = String(at.getMonth() + 1).padStart(2, '0');
  const day = String(at.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function startOfLocalDay(at: Date): Date {
  return new Date(at.getFullYear(), at.getMonth(), at.getDate());
}

function dayBounds(now: Date, days: NorthStarDays): DayBounds[] {
  const today = startOfLocalDay(now);
  const first = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1));
  const out: DayBounds[] = [];
  for (let i = 0; i < days; i++) {
    const start = new Date(first.getFullYear(), first.getMonth(), first.getDate() + i);
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
    out.push({ date: localDayKey(start), start: start.getTime(), end: end.getTime() });
  }
  return out;
}

function roundRate(ok: number, attempts: number): number | null {
  return attempts === 0 ? null : Math.round((ok / attempts) * 1000) / 1000;
}

function availabilityOf(attempts: readonly Attempt[]): NorthStarAvailability {
  let ok = 0, failed = 0, interrupted = 0;
  for (const attempt of attempts) {
    if (attempt.outcome === 'ok') ok++;
    else if (attempt.outcome === 'failed') failed++;
    else if (attempt.outcome === 'interrupted') interrupted++;
  }
  const total = attempts.length;
  return {
    attempts: total,
    ok,
    failed,
    interrupted,
    unknown: total - ok - failed - interrupted,
    rate: roundRate(ok, total),
  };
}

interface SoftFailRow {
  threadId: string;
  at: number;
  signal: string;
}

function summarizeSoftFailures(rows: readonly SoftFailRow[]): NorthStarSoftFailures {
  const threads = new Set<string>();
  let toolLoop = 0, zeroProgress = 0;
  for (const row of rows) {
    if (row.signal === 'tool_loop') toolLoop++;
    else if (row.signal === 'zero_progress') zeroProgress++;
    else continue;
    threads.add(row.threadId);
  }
  return { total: toolLoop + zeroProgress, toolLoop, zeroProgress, affectedThreads: threads.size };
}

export function classifyFailureReason(code: unknown, message: unknown): NorthStarFailureReason {
  const text = `${typeof code === 'string' ? code : ''} ${typeof message === 'string' ? message : ''}`;
  if (/timed?\s*out|timeout|ETIMEDOUT|deadline exceeded/i.test(text)) return 'timeout';
  if (/insufficient_quota|exceeded the quota|quota|credit|billing|exhaust|rate.?limit|429|额度|余额|上限|限额/i.test(text)) return 'quota';
  if (/offline|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|disconnected|connection (?:error|reset|lost)|fetch failed|socket hang up|network/i.test(text)) return 'offline';
  if (/unauthori[sz]ed|authentication|not logged|sign.?in required|invalid (?:api|credential)|401|403|forbidden|credential|登录|认证|凭据/i.test(text)) return 'auth';
  return 'other';
}

function requestKey(row: Pick<RequestRow, 'type' | 'approval_id' | 'input_id'>): string {
  const approval = row.type.startsWith('approval.');
  const id = approval ? row.approval_id : row.input_id;
  return `${approval ? 'approval' : 'input'}:${id ?? ''}`;
}

function isPlan(row: RequestRow): boolean {
  return row.type === 'approval.request' || row.input_kind === 'plan';
}

function loadThreads(store: Store, mainThreadId: string | null | undefined, startIso: string, includeActions: boolean): Map<string, ThreadInfo> {
  const rows = store.db.prepare(`SELECT id, title, agent, fork_group, forked_from, supervised, created_at
    FROM threads`).all() as Array<{
      id: string; title: string; agent: string; fork_group: string | null;
      forked_from: string | null; supervised: number; created_at: string;
    }>;
  let main = mainThreadId;
  if (main === undefined) {
    const router = store.hubSetting<{ threadId?: string | null }>('personalRouter', {});
    main = typeof router.threadId === 'string' ? router.threadId : null;
  }
  const supervisors = new Set<string>();
  for (const row of rows) {
    if (!row.supervised) continue;
    if (row.fork_group) supervisors.add(row.fork_group);
    if (row.forked_from) supervisors.add(row.forked_from);
  }
  // Any thread that emitted a supervision action in the window is a supervising parent even if
  // its child rows were archived or deleted. Summary reads do not need scope drill-downs.
  if (includeActions) {
    const acting = store.db.prepare(`SELECT DISTINCT thread_id FROM events
      WHERE type = 'supervision.action' AND type IN ${INDEXED_EVENT_TYPES_SQL} AND ts >= ?`).all(startIso) as Array<{ thread_id: string }>;
    for (const row of acting) supervisors.add(row.thread_id);
  }

  const result = new Map<string, ThreadInfo>();
  for (const row of rows) {
    let scope: NorthStarScope;
    if (row.id === main || supervisors.has(row.id)) scope = 'mainOrSupervising';
    else if ((row.fork_group && row.fork_group !== row.id) || row.forked_from) scope = 'worker';
    else scope = 'other';
    result.set(row.id, {
      id: row.id,
      title: row.title || row.id,
      agent: row.agent || 'unknown',
      scope,
      createdAt: Date.parse(row.created_at),
    });
  }
  return result;
}

function pushStateFor(history: NorthStarPushHistory | null | undefined, start: number): NorthStarPushState {
  if (!history) return 'unavailable';
  const started = history.startedAt ? Date.parse(history.startedAt) : Number.NaN;
  if (!Number.isFinite(started) || started > start) return 'partial';
  const limit = history.limit ?? NORTH_STAR_PUSH_LIMIT;
  if (history.records.length >= limit) {
    let earliest = Number.POSITIVE_INFINITY;
    for (const record of history.records) {
      const at = Date.parse(record.at);
      if (Number.isFinite(at)) earliest = Math.min(earliest, at);
    }
    // At the cap, older rows may have been evicted. If the oldest retained row is inside the
    // window, the beginning of that window is not covered. If it predates the window, every
    // record in the window is still retained.
    if (earliest > start) return 'partial';
  }
  return 'complete';
}

function summarizeInterruptions(
  items: readonly InterruptionItem[],
  supervisorHandled: number,
  pushKnown: boolean,
  totalLowerBound: boolean,
  threads: Map<string, ThreadInfo>,
  aggregateSources: boolean,
  includeTopSources: boolean,
): NorthStarInterruptions {
  let approvals = 0, questions = 0, errorAttention = 0, pushes = 0;
  const sources = new Map<string, number>();
  for (const item of items) {
    if (item.kind === 'approval') approvals++;
    else if (item.kind === 'question') questions++;
    else if (item.kind === 'error') errorAttention++;
    else if (item.kind === 'push') pushes++;
    if (aggregateSources && item.threadId) sources.set(item.threadId, (sources.get(item.threadId) ?? 0) + 1);
  }
  const sourceRows = [...sources.entries()]
    .map(([threadId, count]) => {
      const thread = threads.get(threadId);
      return {
        threadId,
        title: thread?.title ?? threadId,
        category: thread?.scope ?? 'other',
        count,
      };
    })
    .sort((a, b) => b.count - a.count || a.threadId.localeCompare(b.threadId));
  const repeatedSources = sourceRows.filter(row => row.count >= 2).length;
  const repeatedItems = sourceRows.reduce((sum, row) => sum + Math.max(0, row.count - 1), 0);
  const pushNotices = pushKnown ? pushes : null;
  return {
    total: approvals + questions + errorAttention + pushes,
    totalLowerBound,
    approvals,
    questions,
    pushNotices,
    knownPushNotices: pushes,
    errorAttention,
    supervisorHandled,
    mutedChildSaved: null,
    repeatedSources,
    repeatedItems,
    pendingApprovals: { count: 0, oldestWaitSec: null },
    topSources: includeTopSources ? sourceRows.slice(0, 5) : [],
  };
}

export function readNorthStar(store: Store, options: NorthStarOptions = {}): NorthStarReport {
  const nowMs = options.now ?? Date.now();
  const now = new Date(nowMs);
  if (options.days !== undefined && options.days !== 1 && options.days !== 7) {
    throw new Error('days must be 1 or 7');
  }
  const days: NorthStarDays = options.days ?? 1;
  const bounds = dayBounds(now, days);
  const startMs = bounds[0]!.start;
  const untilIso = now.toISOString();
  const startIso = new Date(startMs).toISOString();
  const since = ensureNorthStarSince(store, nowMs);
  const sinceMs = Date.parse(since.at);
  const detail = options.detail !== false;
  const threads = loadThreads(store, options.mainThreadId, startIso, detail);
  const isCopiedHistory = (threadId: string, at: number): boolean => {
    const created = threads.get(threadId)?.createdAt;
    return Number.isFinite(created) && at < created!;
  };

  // Requests carry their own ids; resolutions are matched in JS because approval and input rows
  // use different id columns. The `ended` flag removes requests that died with their turn but
  // never received a explicit cancellation resolution (a daemon crash).
  const requests = store.db.prepare(`SELECT e.thread_id, e.turn_id, e.seq, e.ts, e.type,
      json_extract(e.data, '$.approvalId') AS approval_id,
      json_extract(e.data, '$.inputId') AS input_id,
      json_extract(e.data, '$.kind') AS input_kind,
      json_type(e.data, '$.auto') AS auto_type,
      json_extract(e.data, '$.autoResolved') AS auto_resolved,
      EXISTS (
        SELECT 1 FROM events t
        WHERE t.thread_id = e.thread_id AND t.turn_id = e.turn_id
          AND t.type IN ('turn.done', 'turn.error') AND t.seq > e.seq AND t.ts <= ?
      ) AS ended
    FROM events e
    WHERE e.type IN ${INDEXED_EVENT_TYPES_SQL}
      AND e.type IN ('approval.request', 'input.request') AND e.ts <= ?`).all(untilIso, untilIso) as unknown as RequestRow[];

  const resolutions = store.db.prepare(`SELECT ts, type,
      json_extract(data, '$.approvalId') AS approval_id,
      json_extract(data, '$.inputId') AS input_id,
      json_extract(data, '$.answeredBy.kind') AS answered_by
    FROM events
    WHERE type IN ${INDEXED_EVENT_TYPES_SQL}
      AND type IN ('approval.resolved', 'input.resolved') AND ts <= ?`).all(untilIso) as unknown as ResolutionRow[];
  const resolved = new Map<string, ResolutionRow>();
  for (const row of resolutions) {
    const key = requestKey(row);
    const previous = resolved.get(key);
    if (!previous || Date.parse(row.ts) < Date.parse(previous.ts)) resolved.set(key, row);
  }

  const answerActions = store.db.prepare(`SELECT DISTINCT json_extract(data, '$.requestId') AS request_id
    FROM events
    WHERE type IN ${INDEXED_EVENT_TYPES_SQL}
      AND type = 'supervision.action' AND ts <= ?
      AND json_extract(data, '$.action') = 'answer'`).all(untilIso) as Array<{ request_id: string | null }>;
  const actionAnswers = new Set(answerActions.map(row => row.request_id).filter((id): id is string => Boolean(id)));

  const items: InterruptionItem[] = [];
  const handledAt: number[] = [];
  const pendingRequests: RequestRow[] = [];
  const seenPending = new Set<string>();

  for (const row of requests) {
    const at = Date.parse(row.ts);
    if (!Number.isFinite(at) || at > nowMs || isCopiedHistory(row.thread_id, at)) continue;
    const id = row.type === 'approval.request' ? row.approval_id : row.input_id;
    const key = requestKey(row);
    const resolution = id ? resolved.get(key) : undefined;
    const handled = resolution?.answered_by === 'supervisor' || Boolean(id && actionAnswers.has(id));
    const automatic = row.auto_type === 'object' || row.auto_resolved === 1 || resolution?.answered_by === 'readonly_gate';
    const inWindow = at >= startMs;

    if (inWindow && !automatic) {
      if (handled) handledAt.push(at);
      else items.push({ threadId: row.thread_id, at, kind: isPlan(row) ? 'approval' : 'question' });
    }

    if (isPlan(row) && !automatic && !resolution && !row.ended && id && !seenPending.has(key)) {
      seenPending.add(key);
      pendingRequests.push(row);
    }
  }

  let oldestPendingAt = Number.POSITIVE_INFINITY;
  for (const row of pendingRequests) {
    const at = Date.parse(row.ts);
    if (Number.isFinite(at)) oldestPendingAt = Math.min(oldestPendingAt, at);
  }
  const pendingApprovals: NorthStarPendingApprovals = {
    count: pendingRequests.length,
    oldestWaitSec: Number.isFinite(oldestPendingAt)
      ? Math.max(0, Math.floor((nowMs - oldestPendingAt) / 1000))
      : null,
  };

  // Availability is assigned to the day the turn started. Terminal rows only need to reach the
  // read time: a turn started just before midnight may end on the next calendar day.
  const lifecycle = store.db.prepare(`SELECT thread_id, turn_id, seq, type, ts,
      json_extract(data, '$.imported') AS imported,
      json_extract(data, '$.fromTerminal') AS from_terminal,
      json_extract(data, '$.stopReason') AS stop_reason,
      json_extract(data, '$.code') AS code,
      json_extract(data, '$.message') AS message
    FROM events
    WHERE type IN ${INDEXED_EVENT_TYPES_SQL}
      AND type IN ('turn.started', 'turn.done', 'turn.error', 'turn.interrupted') AND ts >= ? AND ts <= ?
    ORDER BY thread_id, seq`).all(startIso, untilIso) as unknown as LifecycleRow[];

  const attempts = new Map<string, Attempt>();
  const ignoredTurns = new Set<string>();
  for (const row of lifecycle) {
    const rowAt = Date.parse(row.ts);
    if (!Number.isFinite(rowAt) || isCopiedHistory(row.thread_id, rowAt)) continue;
    if (row.type !== 'turn.started' || !row.turn_id) continue;
    const key = `${row.thread_id}:${row.turn_id}`;
    if (row.imported === 1 || row.from_terminal === 1) { ignoredTurns.add(key); continue; }
    const at = Date.parse(row.ts);
    if (!Number.isFinite(at) || at < startMs || at > nowMs || attempts.has(key)) continue;
    attempts.set(key, {
      key,
      threadId: row.thread_id,
      agent: threads.get(row.thread_id)?.agent ?? 'unknown',
      startedAt: at,
    });
  }

  const errorTurns = new Set<string>();
  for (const row of lifecycle) {
    const rowAt = Date.parse(row.ts);
    if (!Number.isFinite(rowAt) || isCopiedHistory(row.thread_id, rowAt)) continue;
    const key = `${row.thread_id}:${row.turn_id ?? ''}`;
    if (row.imported === 1 || row.from_terminal === 1 || ignoredTurns.has(key)) continue;
    if (row.type === 'turn.error') {
      const code = row.code ?? '';
      if (code === 'interrupted' || code === 'cancelled') {
        const attempt = attempts.get(key);
        if (attempt && !attempt.outcome) attempt.outcome = 'interrupted';
        continue;
      }
      const at = Date.parse(row.ts);
      if (Number.isFinite(at) && at >= startMs && at <= nowMs && row.turn_id && !errorTurns.has(key)) {
        errorTurns.add(key);
        items.push({ threadId: row.thread_id, at, kind: 'error' });
      }
      const attempt = attempts.get(key);
      if (attempt && !attempt.outcome) {
        attempt.outcome = 'failed';
        attempt.reason = classifyFailureReason(row.code, row.message);
      }
    } else if (row.type === 'turn.interrupted') {
      const attempt = attempts.get(key);
      if (attempt && !attempt.outcome) attempt.outcome = 'interrupted';
    } else if (row.type === 'turn.done') {
      const attempt = attempts.get(key);
      if (!attempt || attempt.outcome) continue;
      attempt.outcome = /cancel|interrupt|abort/i.test(row.stop_reason ?? '') ? 'interrupted' : 'ok';
    }
  }

  const softFailRows: SoftFailRow[] = [];
  const softFailEvents = store.db.prepare(`SELECT thread_id, ts,
      json_extract(data, '$.signal') AS signal
    FROM events
    WHERE type = 'softfail.signal' AND ts >= ? AND ts <= ?`).all(startIso, untilIso) as Array<{
      thread_id: string; ts: string; signal: string | null;
    }>;
  for (const row of softFailEvents) {
    const at = Date.parse(row.ts);
    if (!Number.isFinite(at) || at > nowMs || isCopiedHistory(row.thread_id, at)) continue;
    if (row.signal !== 'tool_loop' && row.signal !== 'zero_progress') continue;
    softFailRows.push({ threadId: row.thread_id, at, signal: row.signal });
  }

  const push = options.push ?? null;
  const pushState = pushStateFor(push, startMs);
  const pushKnown = pushState === 'complete';
  if (push) {
    const excluded = new Set(['approval', 'question', 'plan', 'failure', 'test']);
    for (const record of push.records) {
      const at = Date.parse(record.at);
      if (!Number.isFinite(at) || at < startMs || at > nowMs) continue;
      if (record.result !== 'sent' || excluded.has(record.kind)) continue;
      // Retained rows are known even when the wider window is not. They stay in the lower-bound
      // total and sources; `pushNotices` becomes null for an uncovered day instead of claiming 0.
      items.push({ threadId: record.threadId, at, kind: 'push' });
    }
  }

  const attemptList = [...attempts.values()];
  const emptyAvailability = (): NorthStarAvailability => ({ attempts: 0, ok: 0, failed: 0, interrupted: 0, unknown: 0, rate: null });
  const byScope: Record<NorthStarScope, NorthStarAvailability> = detail ? {
    mainOrSupervising: availabilityOf(attemptList.filter(a => threads.get(a.threadId)?.scope === 'mainOrSupervising')),
    worker: availabilityOf(attemptList.filter(a => threads.get(a.threadId)?.scope === 'worker')),
    other: availabilityOf(attemptList.filter(a => threads.get(a.threadId)?.scope === 'other')),
  } : {
    mainOrSupervising: emptyAvailability(),
    worker: emptyAvailability(),
    other: emptyAvailability(),
  };
  const agentIds = detail ? [...new Set(attemptList.map(a => a.agent))].sort((a, b) => a.localeCompare(b)) : [];
  const byAgent = agentIds.map(agent => ({
    agent,
    ...availabilityOf(attemptList.filter(a => a.agent === agent)),
  })).sort((a, b) => b.attempts - a.attempts || a.agent.localeCompare(b.agent));
  const failureReasons = EMPTY_REASONS();
  if (detail) for (const attempt of attemptList) {
    if (attempt.outcome === 'failed' && attempt.reason) failureReasons[attempt.reason]++;
  }
  const availability: NorthStarAvailabilityDetail = {
    ...availabilityOf(attemptList),
    byScope,
    byAgent,
    failureReasons,
  };

  const beforeSince = startMs < sinceMs;
  const gaps: NorthStarGap[] = [];
  if (beforeSince) gaps.push('before_recording');
  if (pushState === 'partial') gaps.push('push_history');
  if (pushState === 'unavailable') gaps.push('push_unavailable');
  const partial = gaps.length > 0;

  const interruptionBase = summarizeInterruptions(items, handledAt.length, pushKnown, partial, threads, detail, detail);
  interruptionBase.pendingApprovals = pendingApprovals;
  const interruptions: NorthStarInterruptions = {
    ...interruptionBase,
    totalLowerBound: partial,
  };

  const daily: NorthStarDay[] = detail ? bounds.map(day => {
    const dayItems = items.filter(item => item.at >= day.start && item.at < day.end);
    const dayHandled = handledAt.filter(at => at >= day.start && at < day.end).length;
    const dayBeforeSince = day.start < sinceMs;
    const dayPushState = pushStateFor(push, day.start);
    const dayPushKnown = dayPushState === 'complete';
    const dayPartial = dayBeforeSince || dayPushState !== 'complete';
    const dayInterruptions = summarizeInterruptions(dayItems, dayHandled, dayPushKnown, dayPartial, threads, true, false);
    const dayAttempts = attemptList.filter(attempt => attempt.startedAt >= day.start && attempt.startedAt < day.end);
    const { pendingApprovals: _pending, topSources: _top, mutedChildSaved: _muted, ...core } = dayInterruptions;
    return {
      date: day.date,
      since: new Date(day.start).toISOString(),
      until: new Date(Math.min(day.end, nowMs)).toISOString(),
      partial: dayPartial,
      interruptions: { ...core, totalLowerBound: dayPartial },
      availability: availabilityOf(dayAttempts),
      softFailures: summarizeSoftFailures(softFailRows.filter(row => row.at >= day.start && row.at < day.end)),
    };
  }) : [];

  return {
    days,
    since: startIso,
    until: untilIso,
    date: localDayKey(now),
    recordingSince: since.at,
    partial,
    coverage: {
      beforeSince,
      gaps,
      push: {
        state: pushState,
        startedAt: push?.startedAt ?? null,
        retained: push?.records.length ?? 0,
        limit: push?.limit ?? NORTH_STAR_PUSH_LIMIT,
      },
    },
    interruptions,
    availability,
    softFailures: summarizeSoftFailures(softFailRows),
    daily,
  };
}

export function northStarSummary(report: NorthStarReport): NorthStarSummary {
  return {
    days: report.days,
    since: report.since,
    until: report.until,
    date: report.date,
    recordingSince: report.recordingSince,
    partial: report.partial,
    coverage: report.coverage,
    interruptions: {
      total: report.interruptions.total,
      totalLowerBound: report.interruptions.totalLowerBound,
      pushNotices: report.interruptions.pushNotices,
      supervisorHandled: report.interruptions.supervisorHandled,
      pendingApprovals: report.interruptions.pendingApprovals,
    },
    availability: {
      attempts: report.availability.attempts,
      ok: report.availability.ok,
      failed: report.availability.failed,
      interrupted: report.availability.interrupted,
      unknown: report.availability.unknown,
      rate: report.availability.rate,
    },
    softFailures: report.softFailures,
  };
}
