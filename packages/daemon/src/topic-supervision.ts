import { randomUUID } from 'node:crypto';
import type { ApprovalRequest, DispatchPromptData, PermissionMode, UserInputRequest } from './adapters/types.js';
import {
  approvalCommandOf,
  classifyApprovalRisk,
  classifyCommandRedline,
  LOCAL_FILE_EDIT_TOOLS,
  LOCAL_READ_TOOLS,
  pickSingleUseAllowOption,
  SHELL_TOOLS,
} from './approval-risk.js';
export {
  approvalCommandOf,
  classifyApprovalRisk,
  classifyCommandRedline,
  pickSingleUseAllowOption,
};
import { HttpError } from './errors.js';
import type { StoredEvent, SupervisorAttribution } from './events.js';
import {
  DISPATCH_DEFAULTS_KEY,
  normalizeDispatchPermission,
  parseDispatchPermission,
  patchDispatchDefaults,
  readDispatchDefaults,
  rememberDispatchDefault,
  resolveDispatchPolicy,
  type DispatchDefault,
  type DispatchDefaultsPatch,
  type DispatchDefaultsSettings,
  type DispatchPermissionMode,
} from './dispatch-defaults.js';
import { parseProgress, type ProgressReport } from './progress-report.js';
import type { PushKind, PushRecord, PushService } from './push.js';
import type { Store, ThreadRecord } from './store.js';
import type { AgentInfo, RelatedThreadItem, RelatedThreadListing, ThreadManager } from './threads.js';
import type { AutoRecommendView } from './auto-recommend.js';
import {
  autoReviewStatusLabel,
  AutoReviewJournal,
  buildAutoReviewReworkPrompt,
  classifyAutoReviewVerdict,
  extractBlockingIssues,
  planAutoReviewStart,
  type AutoReviewSettings,
  type AutoReviewState,
  type AutoReviewView,
} from './auto-review-loop.js';
import { askedText } from './util.js';
import { classifyReadOnlyCheckerApproval } from './readonly-checker-gate.js';
export { classifyReadOnlyCheckerApproval } from './readonly-checker-gate.js';
import {
  buildReviewPrompt,
  cleanReviewText,
  collectGitReviewSnapshot,
  doneWhenFromFirstTurn,
  originalTaskFromFirstTurn,
  parseReviewConclusion,
  reviewNeedsUiChecks,
  reviewLabel as formatReviewLabel,
  reviewChecksLabel as formatReviewChecksLabel,
  ReviewJournal,
  type ReviewMetadata,
  type ReviewPermissionGate,
  type ReviewStatus,
} from './topic-review.js';
import {
  buildDriftPrompt,
  DriftJournal,
  driftLabel as formatDriftLabel,
  driftView,
  parseDriftVerdict,
  parseThinResult,
  type DriftMetadata,
  type DriftView,
  type ParsedDriftVerdict,
  type ThinResult,
} from './thin-result.js';

export interface PendingQuestionOptionView {
  value: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface PendingInputView {
  kind: 'question' | 'plan';
  requestId: string;
  title: string;
  plan?: string;
  /** Present while the global recommendation engine evaluated this request. */
  autoRecommend?: AutoRecommendView;
  questions: Array<{
    id: string;
    question: string;
    header?: string;
    multiple?: boolean;
    freeText?: boolean;
    required?: boolean;
    options: PendingQuestionOptionView[];
  }>;
}

export interface PendingApprovalView {
  kind: 'approval';
  requestId: string;
  title: string;
  command: string | null;
  risk: 'safe' | 'redline';
  riskReason?: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
}

export type PendingRelatedRequest = PendingInputView | PendingApprovalView;

export interface TopicWatchRecord {
  ownerId: string;
  mode: 'watch' | 'loop';
  intervalMinutes: number | null;
  goal: string | null;
  maxAttempts: number;
  attempts: number;
  nextAt: string | null;
  lastFingerprint: string | null;
  createdAt: string;
  updatedAt: string;
  exhausted?: boolean;
}

export interface TopicWatchView {
  active: boolean;
  mode: 'watch' | 'loop';
  intervalMinutes: number | null;
  goal: string | null;
  nextAt: string | null;
  attempts: number;
  maxAttempts: number;
  exhausted?: boolean;
}

export interface EnrichedRelatedThreadItem extends RelatedThreadItem {
  supervised: boolean;
  /** Resolved conversation owning this branch, or null when it is unsupervised/unowned. */
  supervisedBy: string | null;
  doneWhen: string | null;
  canSupervise: boolean;
  waiting: 'approval' | 'question' | 'plan' | null;
  progress: ProgressReport | null;
  lastError: string | null;
  lastReplyPreview: string | null;
  pending: PendingRelatedRequest[];
  /** Latest independent review of this branch, when one was requested. */
  review: ReviewMetadata | null;
  reviewStatus: ReviewStatus | null;
  reviewLabel: string | null;
  reviewChecksLabel: string | null;
  /** Parsed one-screen result from the branch's latest finished answer. */
  thinResult: ThinResult | null;
  /** Latest read-only drift verdict for this branch. */
  drift: DriftView | null;
  driftLabel: string | null;
  /** Set on a drift checker thread: the branch it inspected. */
  driftTargetId: string | null;
  /** Set on the reviewer thread: the branch it was asked to inspect. */
  reviewTargetId: string | null;
  /** Compact automatic review/rework convergence state for this branch. */
  autoReview: AutoReviewView | null;
}

interface AutoReviewWakeReason {
  targetId: string;
  kind: 'passed' | 'exhausted' | 'inconclusive';
  text: string;
  at: string;
}

export interface EnrichedRelatedListing extends Omit<RelatedThreadListing, 'threads'> {
  threads: EnrichedRelatedThreadItem[];
  watch: TopicWatchView | null;
}

const WATCHES_KEY = 'topicSupervision.watches';
const CRITERIA_KEY = 'topicSupervision.criteria';
const DEFAULT_MAX_ATTEMPTS = 12;
const MAX_ATTEMPTS_CAP = 30;
const MAX_ACTIVE_TOPIC_BRANCHES = 12;
const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 720;
const MAX_AGE_MS = 7 * 24 * 3600_000;
const DEFAULT_USER_COOLDOWN_MS = 120_000;
const DEFAULT_PUSH_FALLBACK_MS = 60_000;
const DEFAULT_AUTO_REVIEW_TIMEOUT_MS = 15 * 60_000;
const THIN_RESULT_CACHE_MAX = 4096;

type LatestLifecycle = { turnId: string; seq: number; type: 'turn.started' | 'turn.done' | 'turn.error'; ts: string };
type LastTurnInfo = { preview: string | null; parsedReport: ProgressReport | null; thinResult: ThinResult | null };

export interface TopicSupervisionViewBatch {
  reviewsByTarget: Map<string, ReviewMetadata>;
  reviewsByReviewer: Map<string, ReviewMetadata>;
  driftsByTarget: Map<string, DriftMetadata>;
  driftsByChecker: Map<string, DriftMetadata>;
  watches: Record<string, TopicWatchRecord>;
  latestLifecycles: Map<string, LatestLifecycle>;
}
/** TC37 and future read-only checkers use these tags; blind review keeps its stricter marker check. */
const DRIFT_CHECKER_TAG_RE = /(?:漂移检查|防漂移|drift[\s_-]?check|read[\s_-]?only[\s_-]?check|checker)/i;

/** Returns true when a thread is a nested child branch inside a topic rather than the topic root. */
export function isTopicChild(thread: { id: string; forkGroup?: string | null } | null | undefined): boolean {
  return Boolean(thread?.forkGroup && thread.forkGroup !== thread.id);
}

/**
 * True when a thread is locked to pure worker execution (cannot dispatch, supervise, or steer
 * other branches): either an actively supervised sub-agent (`supervised: true`) or a quick
 * side-chat ask (`forkKind: 'ask'`). User-initiated manual forks and handoff continuations
 * (`supervised: false`, `forkKind !== 'ask'`) remain first-class working conversations that can
 * dispatch and supervise their own workers.
 */
export function isPureWorkerBranch(
  thread: { id: string; forkGroup?: string | null; supervised?: boolean; forkKind?: string | null } | null | undefined,
): boolean {
  return Boolean(isTopicChild(thread) && (thread?.supervised || thread?.forkKind === 'ask'));
}

function parseDoneWhen(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? clip(trimmed, 1000) : null;
  }
  if (Array.isArray(raw)) {
    const items = raw
      .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
      .map((v) => v.trim());
    return items.length ? clip(items.map((item) => `- ${item}`).join('\n'), 1000) : null;
  }
  return null;
}

const envNumber = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

const clip = (text: string, max: number) => {
  const chars = [...text.trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
};

const RECOMMENDED_RE = /(?<!不|非|勿)推荐|\brecommended\b/i;
const NEGATED_RECOMMENDED_RE = /(?:不|非|勿)推荐|\b(?:not|never|non)[\s-]+recommended\b/gi;
const OPTION_DECLINE_PREFIX_RE = /^\s*(?:don'?t|do not|never|skip|cancel|decline|refuse|no\b|不要|别|暂不|取消|拒绝|跳过|放弃|否\b|不(?:删除|删|推|发|合并|部署|付|买|覆盖|写入|写|保存|上传|退款|退费|上线|发布))/i;

/** Detects whether a choice explicitly carries a positive recommendation marker. */
export function isRecommendedOption(option: { label: string; description?: string }): boolean {
  // Strip "not recommended", "non-recommended", "不推荐" before looking for a positive marker;
  // otherwise the word "recommended" inside a warning counts as an endorsement.
  const positiveText = (text: string) => text.replace(NEGATED_RECOMMENDED_RE, ' ');
  return RECOMMENDED_RE.test(positiveText(option.label))
    || (typeof option.description === 'string' && RECOMMENDED_RE.test(positiveText(option.description)));
}

/** Checks choice text for red-line actions while exempting leading declining options like "不要删除" / "Don't push". */
export function classifyTextRedline(text: string): { category: string; label: string } | null {
  const trimmed = text.trim();
  if (!trimmed || OPTION_DECLINE_PREFIX_RE.test(trimmed)) return null;
  return classifyCommandRedline(trimmed);
}

/**
 * Checks every field of a selected option plus the question that gives a vague label context.
 * A leading decline ("不要推送") may exempt the question, but it never hides red-line text in
 * the option's description or machine value.
 */
function classifySelectedOptionRedline(
  option: { label: string; description?: string; value: string },
  question: string,
): { category: string; label: string } | null {
  const declining = OPTION_DECLINE_PREFIX_RE.test(option.label.trim());
  return classifyTextRedline(option.label)
    ?? classifyTextRedline(option.description ?? '')
    ?? classifyCommandRedline(option.value)
    // Action and target are often split between a vague label ("合并") and its value ("main").
    ?? (!declining ? classifyCommandRedline(`${option.label} ${option.value}`) : null)
    ?? (!declining ? classifyTextRedline(question) : null);
}

/**
 * Returns whether the daemon may auto-approve a permission request without waking the owner LLM.
 * Unknown external/MCP tools stay pending so the main conversation agent reviews them against the goal.
 */
export function isDaemonAutoApprovable(
  approval: { title: string; options: ReadonlyArray<{ optionId: string; name: string; kind: string }>; toolCall?: Record<string, unknown> },
  opts: { cwd?: string } = {},
): boolean {
  if (!pickSingleUseAllowOption(approval.options)) return false;
  if (classifyApprovalRisk(approval, opts).risk !== 'safe') return false;
  const tc = approval.toolCall ?? {};
  const toolName = String(tc.name ?? tc.toolName ?? tc.title ?? '').trim().toLowerCase();
  const kind = String(tc.kind ?? '').trim().toLowerCase();
  if (['read', 'search', 'edit', 'filechange', 'command', 'execute'].includes(kind)) return true;
  if (LOCAL_FILE_EDIT_TOOLS.has(toolName) || LOCAL_READ_TOOLS.has(toolName) || SHELL_TOOLS.has(toolName)) return true;
  if (approvalCommandOf(tc) !== null) return true;
  return false;
}

/** Resolves recommended answers for every question on a pending input/plan prompt. */
export function pickRecommendedAnswers(
  request: UserInputRequest,
  opts: { explicitOnly?: boolean } = {},
): { answers: Record<string, string[]>; summary: string[] } | {
  error: string;
  redline?: boolean;
  redlineCategory?: string;
  redlineLabel?: string;
} {
  if (request.id?.startsWith('dispatch-') || request.dispatch) {
    return { error: '派发选择卡需由用户确认，不能自动代答' };
  }
  const answers: Record<string, string[]> = {};
  const summary: string[] = [];
  let answeredCount = 0;

  for (const q of request.questions) {
    const recommended = q.options.filter((opt) => isRecommendedOption(opt));
    let picked = q.multiple ? recommended : recommended.slice(0, 1);

    // Agents commonly append an optional free-text "other" question after every choice. Leaving
    // it blank is valid; it must not block all the required recommended answers.
    if (!picked.length && q.required === false) {
      answers[q.id] = [];
      continue;
    }
    // The global auto-recommend engine is deliberately stricter than topic supervision: only an
    // explicit recommendation is enough, and a single-choice question with several markers is
    // ambiguous rather than a reason to take the first one.
    if (opts.explicitOnly && !q.multiple && recommended.length > 1) {
      return {
        error: `问题「${clip(q.question || q.header || request.title, 80)}」有多个推荐项，无法确定唯一答案`,
      };
    }
    if (!opts.explicitOnly && !picked.length && request.kind === 'plan' && q.options.length > 0) {
      const first = q.options[0];
      if (!OPTION_DECLINE_PREFIX_RE.test(first.label)) picked = [first];
    }
    if (!opts.explicitOnly && !picked.length && q.options.length === 1 && q.required !== false) {
      picked = [q.options[0]];
    }
    if (!picked.length) {
      return {
        error: `问题「${clip(q.question || q.header || request.title, 80)}」没有明确推荐项，请改用 --option-id / --answers-file 指定，或交由用户选择`,
      };
    }

    for (const opt of picked) {
      const hit = classifySelectedOptionRedline(opt, q.question || q.header || request.title);
      if (hit) {
        return {
          error: `选项「${opt.label}」触及红线（${hit.label}），不能自动代选，请转交用户拍板`,
          redline: true,
          redlineCategory: hit.category,
          redlineLabel: hit.label,
        };
      }
    }

    answeredCount++;
    answers[q.id] = picked.map((o) => o.value);
    summary.push(`${q.header || clip(q.question, 40)}：${picked.map((o) => o.label).join(' · ')}`);
  }

  if (answeredCount === 0) {
    return { error: '没有可自动代答的推荐项，请由主对话或用户决定' };
  }

  return { answers, summary };
}

/**
 * Review starts in `ask` whenever the agent supports it. Unlike ordinary dispatch, an unsupported
 * ask mode must never silently degrade to auto_edit/full_access. A non-ask explicit mode (or the
 * allowPermissionFallback escape hatch) is the caller's explicit downgrade.
 */
const REVIEW_FORK_TAG = '盲审';
const DRIFT_FORK_TAG = '漂移检查';
const THIN_RESULT_PROMPT = [
  '【薄结果交付】完成后在回复末尾追加 ≤800 字摘要，只写结论与证据，不贴过程和长日志：',
  '<calli-result>{"summary":"一句话结论","evidence":["path:line"],"verified":["已实跑的检查"],"unverified":["未覆盖项"],"risks":["风险，没有可留空"]}',
  '</calli-result>',
].join('\n');

export function resolveReviewPermission(input: {
  agentId: string;
  supported: readonly string[] | undefined;
  requestedMode?: DispatchPermissionMode | null;
  allowFallback?: boolean;
}): { permissionMode: PermissionMode | null; gate: ReviewPermissionGate } {
  const supported = input.supported ?? [];
  if (supported.length === 0) return { permissionMode: null, gate: 'none' };
  const modes = supported
    .map((mode) => parseDispatchPermission(mode))
    .filter((mode): mode is DispatchPermissionMode => mode !== null);
  const requested = input.requestedMode ?? null;
  if (requested && !modes.includes(requested)) {
    throw new HttpError(400, `agent ${input.agentId} does not support permission mode ${requested}`);
  }
  if (modes.includes('ask') && (!requested || requested === 'ask')) {
    return { permissionMode: 'ask', gate: 'ask' };
  }
  if (requested && requested !== 'ask') {
    return { permissionMode: requested, gate: 'fallback' };
  }
  if (input.allowFallback) {
    const fallback = modes.includes('auto_edit') ? 'auto_edit' : modes[0];
    if (fallback) return { permissionMode: fallback, gate: 'fallback' };
  }
  throw new HttpError(400, `agent ${input.agentId} 不支持 ask 权限确认；为避免盲审静默获得自动写权限，请换支持 ask 的 agent，或显式传 permissionMode: "auto_edit"（或 full_access）确认降级`);
}

/**
 * Broad CLI family used to avoid reviewing code with the same agent family that wrote it.
 * Instance ids commonly carry a suffix (`claude-worker`, `agy2`, `codex-work`); the configured
 * adapter is stronger evidence when the id itself is arbitrary.
 */
export function agentFamily(id: string, adapter?: string | null): string {
  const provider = adapter?.trim().toLowerCase();
  if (provider) return provider;
  const match = /^[a-z]+/i.exec(id.trim());
  return (match?.[0] ?? id.trim()).toLowerCase();
}

/**
 * Topic main-chat supervision: gives any conversation with fork/handoff branches Persona-like
 * inspection, safe auto-answering, quiet nudging/interrupting, event-driven watching, and
 * recurring wakeups — strictly scoped to its own topic fork family.
 */
export class TopicSupervision {
  private timer: ReturnType<typeof setInterval> | null = null;
  private push: PushService | null = null;
  private readonly coalesceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly fastTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly fallbackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly fallbackMeta = new Map<string, { ownerId: string; threadId: string; kind: 'approval' | 'question' | 'plan'; title: string; armedAt: number }>();
  private readonly pushedTurnIds = new Set<string>();
  private readonly ownerLastPushedAt = new Map<string, number>();
  private readonly pendingChildNotices = new Map<string, { seq: number; text: string }>();
  /** In-flight spawns counted synchronously before their first await, keyed by topic root. */
  private readonly reservedBranchSlots = new Map<string, number>();
  private readonly checking = new Set<string>();
  private readonly userSpokeAt = new Map<string, number>();
  private readonly reviewJournal: ReviewJournal;
  private readonly autoReviewJournal: AutoReviewJournal;
  private readonly autoReviewTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly autoReviewStarting = new Set<string>();
  private readonly autoReviewRetried = new Set<string>();
  /** Terminal results waiting for the next main-conversation wake, keyed by owner then target. */
  private readonly autoWakeReasons = new Map<string, Map<string, AutoReviewWakeReason>>();
  /** Targets whose terminal result already woke the owner; prevents the watch waking twice. */
  private readonly autoTerminalAnnounced = new Set<string>();
  private readonly driftJournal: DriftJournal;
  /** Synchronous per-target startup lock, held across the awaits before a checker record exists. */
  private readonly driftStarting = new Set<string>();
  /** Caches parsed results (including null) by the last lifecycle seq so repeated thread-list reads skip DB scans. */
  private readonly thinResultCache = new Map<string, { seq: number; result: ThinResult | null }>();
  /** Caches settled turn preview/report/thinResult by lifecycle seq for `/related` enrichment. */
  private readonly lastTurnInfoCache = new Map<string, { seq: number; info: LastTurnInfo }>();
  private unsubscribe: (() => void) | null = null;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly manager: ThreadManager,
    private readonly minuteMs: number = envNumber('CALLI_TOPIC_SUPERVISE_MINUTE_MS', 60_000),
    private readonly coalesceMs: number = envNumber('CALLI_TOPIC_SUPERVISE_COALESCE_MS', 5_000),
    private readonly tickMs: number = envNumber('CALLI_TOPIC_SUPERVISE_TICK_MS', 15_000),
    private readonly userCooldownMs: number = envNumber('CALLI_TOPIC_USER_COOLDOWN_MS', DEFAULT_USER_COOLDOWN_MS),
    private readonly fallbackTimeoutMs: number = envNumber('CALLI_TOPIC_PUSH_FALLBACK_MS', DEFAULT_PUSH_FALLBACK_MS),
    private readonly autoReviewDelayMs: number = envNumber('CALLI_AUTO_REVIEW_SETTLE_MS', 500),
    private readonly autoReviewTimeoutMs: number = envNumber('CALLI_AUTO_REVIEW_TIMEOUT_MS', DEFAULT_AUTO_REVIEW_TIMEOUT_MS),
  ) {
    this.reviewJournal = new ReviewJournal(store);
    this.autoReviewJournal = new AutoReviewJournal(store);
    this.driftJournal = new DriftJournal(store);
  }

  attachPush(push: PushService): void {
    this.push = push;
  }

  detachPush(push: PushService): void {
    if (this.push === push) this.push = null;
  }

  private lookupThread(ownerId: string, byId?: Map<string, ThreadRecord>): ThreadRecord | null {
    return byId ? (byId.get(ownerId) ?? null) : this.store.getThread(ownerId);
  }

  /** True when `ownerId` is an active, non-worker conversation in `thread`'s topic family. */
  isEligibleSupervisor(
    thread: ThreadRecord,
    ownerId: string | null | undefined,
    byId?: Map<string, ThreadRecord>,
  ): boolean {
    if (!ownerId || ownerId === thread.id || !isTopicChild(thread)) return false;
    const groupId = thread.forkGroup!;
    const owner = this.lookupThread(ownerId, byId);
    return Boolean(owner
      && !owner.archivedAt
      && !isPureWorkerBranch(owner)
      && (owner.forkGroup || owner.id) === groupId);
  }

  private rootSupervisorId(thread: ThreadRecord, byId?: Map<string, ThreadRecord>): string | null {
    const groupId = thread.forkGroup;
    if (!groupId || !this.isEligibleSupervisor(thread, groupId, byId)) return null;
    return groupId;
  }

  /**
   * Default owner for a newly adopted or legacy unspecified branch: the direct fork source when it
   * can supervise, otherwise the topic root. This never consults the watch map.
   */
  defaultSupervisorId(thread: ThreadRecord, byId?: Map<string, ThreadRecord>): string | null {
    if (!isTopicChild(thread)) return null;
    if (this.isEligibleSupervisor(thread, thread.forkedFrom, byId)) return thread.forkedFrom!;
    return this.rootSupervisorId(thread, byId);
  }

  /**
   * The single source of truth for who owns a supervised branch. Explicit `supervisedBy` wins while
   * that owner is active and eligible. An archived/deleted handoff owner falls back to the topic
   * root only (never a parallel handoff); an active but cross-topic/pure-worker owner invalidates
   * the link. Legacy rows with NULL fall back to `forkedFrom`, then the topic root.
   */
  effectiveSupervisorId(thread: ThreadRecord | null | undefined, byId?: Map<string, ThreadRecord>): string | null {
    if (!thread || !thread.supervised || !isTopicChild(thread)) return null;
    if (thread.supervisedBy) {
      const owner = this.lookupThread(thread.supervisedBy, byId);
      if (!owner || owner.archivedAt) return this.rootSupervisorId(thread, byId);
      return this.isEligibleSupervisor(thread, thread.supervisedBy, byId) ? thread.supervisedBy : null;
    }
    return this.defaultSupervisorId(thread, byId);
  }

  /** Returns the conversation that actually owns this supervised worker, or null. */
  supervisorOf(threadId: string, byId?: Map<string, ThreadRecord>): ThreadRecord | null {
    const thread = this.store.getThread(threadId);
    const ownerId = this.effectiveSupervisorId(thread, byId);
    return ownerId ? this.lookupThread(ownerId, byId) : null;
  }

  /** IDs of conversations that currently run a watch or own unfinished supervised children. */
  private activeSupervisorIds(): Set<string> {
    const ids = new Set<string>();
    for (const watch of Object.values(this.watches())) {
      if (!watch.exhausted) ids.add(watch.ownerId);
    }
    // One global snapshot backs every lookup below. Archived owners are intentionally absent:
    // effectiveSupervisorId treats them as gone and falls back to the topic root.
    const children = this.store.listThreads();
    const byId = new Map(children.map((thread) => [thread.id, thread]));
    const journalCheckers = new Set<string>();
    for (const review of this.reviewJournal.list()) {
      for (const reviewerId of review.reviewerThreadIds) journalCheckers.add(reviewerId);
    }
    for (const drift of this.driftJournal.list()) {
      for (const checkerId of drift.checkerThreadIds) journalCheckers.add(checkerId);
    }
    for (const child of children) {
      if (child.doneAt || !child.supervised) continue;
      if (child.status !== 'running') {
        // Journals identify both reviewers and drift checkers without touching per-thread rows.
        // Drift-style tags are sufficient on their own; a plain "盲审" tag still needs its journal
        // because ordinary workers may be spawned with that display label.
        const checker = journalCheckers.has(child.id)
          || Boolean(child.forkTag && DRIFT_CHECKER_TAG_RE.test(child.forkTag));
        if (checker) continue;
      }
      const ownerId = this.effectiveSupervisorId(child, byId);
      if (ownerId) ids.add(ownerId);
    }
    return ids;
  }

  /** True when `threadId` independently supervises work and must not be enrolled or steered as a child. */
  isActiveSupervisor(threadId: string): boolean {
    return this.activeSupervisorIds().has(threadId);
  }

  /**
   * Returns why `owner` may not intervene on `target`, or null when allowed. Root conversations may
   * adopt unassigned branches; non-root handoffs may only act on branches they directly derived.
   */
  private supervisionBlockReason(
    owner: string,
    ownerThread: ThreadRecord | null | undefined,
    target: ThreadRecord,
    activeSupervisors?: Set<string>,
    byId?: Map<string, ThreadRecord>,
    currentOwnerId?: string | null,
  ): string | null {
    if ((activeSupervisors ?? this.activeSupervisorIds()).has(target.id)) {
      return '该分支正在独立督办自己的子任务，不能将其作为子分支干预或纳入督办';
    }
    if (target.supervised) {
      const resolvedOwnerId = currentOwnerId === undefined
        ? this.effectiveSupervisorId(target, byId)
        : currentOwnerId;
      if (resolvedOwnerId ? resolvedOwnerId !== owner : isTopicChild(ownerThread)) {
        return '该子分支当前由其他会话督办，不能跨分支抢单、推进或验收';
      }
      return null;
    }
    if (isTopicChild(ownerThread) && target.forkedFrom !== owner) {
      return '平行手动分支彼此独立，只能督办自己派发的子分支';
    }
    return null;
  }

  /** True when `threadId` is a supervised child branch muted in favor of consolidated topic-root reporting. */
  isMutedChild(threadId: string): boolean {
    return this.supervisorOf(threadId) !== null;
  }

  /**
   * Called by PushService before enqueuing a raw push for `threadId`.
   * Supervised child branches stay silent so the topic root owns one consolidated summary push;
   * pending waiting requests still arm a deterministic fallback timer pointing back to the root.
   */
  shouldMuteRawPush(threadId: string, kind: PushKind, event: StoredEvent): boolean {
    if (this.closed || kind === 'snooze') return false;
    const root = this.supervisorOf(threadId);
    if (!root) return false;
    if (kind === 'approval' || kind === 'question' || kind === 'plan') {
      const requestId = String(event.data.approvalId ?? event.data.inputId ?? `${threadId}:${event.seq}`);
      this.armFallback(requestId, root.id, threadId, kind, String(event.data.title ?? ''));
      return true;
    }
    if (kind === 'failure' || kind === 'notice' || kind === 'confirmation' || kind === 'scheduled' || kind === 'done') {
      return true;
    }
    return false;
  }

  private armFallback(
    requestId: string,
    ownerId: string,
    threadId: string,
    kind: 'approval' | 'question' | 'plan',
    title: string,
  ): void {
    if (this.closed || this.fallbackTimers.has(requestId)) return;
    const armedAt = Date.now();
    this.fallbackMeta.set(requestId, { ownerId, threadId, kind, title: clip(title, 120), armedAt });
    const timer = setTimeout(() => {
      const meta = this.fallbackMeta.get(requestId);
      this.fallbackTimers.delete(requestId);
      this.fallbackMeta.delete(requestId);
      if (this.closed || !meta) return;
      const root = this.supervisorOf(meta.threadId);
      if (!root || root.id !== meta.ownerId) return;
      const stillPending = this.manager.pendingApprovals(meta.threadId).some((a) => a.approvalId === requestId)
        || this.manager.pendingInputs(meta.threadId).some((i) => i.inputId === requestId);
      if (!stillPending) return;
      const lastPushed = this.ownerLastPushedAt.get(meta.ownerId) ?? 0;
      if (lastPushed >= meta.armedAt) return;

      // Coalesce any simultaneously waiting supervised children under the same topic root into one fallback push.
      const listing = this.enrichRelated(meta.ownerId, this.manager.forkFamilyList(meta.ownerId));
      const waitingChildren = listing.threads.filter((b) => b.canSupervise && b.supervised && b.supervisedBy === meta.ownerId && !b.done && b.pending.length > 0);
      const waitWord = (k: 'approval' | 'question' | 'plan') => (k === 'approval' ? '等待批准' : k === 'plan' ? '计划待确认' : '等你回答');
      const summary = waitingChildren.length > 1
        ? `${waitingChildren.length} 个受督办子分支等待处理：${waitingChildren.slice(0, 3).map((b) => `「${b.title}」`).join('、')}，请回主对话查看`
        : (() => {
            const childTitle = this.store.getThread(meta.threadId)?.title ?? '子分支';
            const detail = meta.title ? `（${meta.title}）` : '';
            return `子分支「${childTitle}」${waitWord(meta.kind)}${detail}，主对话暂未代答，请回主对话处理`;
          })();
      this.noteSupervisorPushed(meta.ownerId, null);
      this.push?.sendTopicSupervision({
        key: `topic-fallback:${requestId}`,
        threadId: meta.ownerId,
        kind: 'fallback',
        summary,
      });
    }, this.fallbackTimeoutMs);
    timer.unref?.();
    this.fallbackTimers.set(requestId, timer);
  }

  clearFallbackTimer(requestId: string): void {
    const timer = this.fallbackTimers.get(requestId);
    if (timer) {
      clearTimeout(timer);
      this.fallbackTimers.delete(requestId);
    }
    this.fallbackMeta.delete(requestId);
  }

  clearThreadFallbackTimers(threadId: string): void {
    for (const [requestId, meta] of [...this.fallbackMeta.entries()]) {
      if (meta.threadId === threadId) this.clearFallbackTimer(requestId);
    }
  }

  clearOwnerFallbackTimers(ownerId: string): void {
    for (const [requestId, meta] of [...this.fallbackMeta.entries()]) {
      if (meta.ownerId === ownerId) this.clearFallbackTimer(requestId);
    }
  }

  /** Records that the topic root has notified the person so pending child fallbacks and turn-end summary do not duplicate it. */
  noteSupervisorPushed(ownerId: string, turnId?: string | null): void {
    this.ownerLastPushedAt.set(ownerId, Date.now());
    this.clearOwnerFallbackTimers(ownerId);
    if (turnId) {
      this.pushedTurnIds.add(`${ownerId}:${turnId}`);
      if (this.pushedTurnIds.size > 200) {
        const oldest = this.pushedTurnIds.values().next().value;
        if (oldest !== undefined) this.pushedTurnIds.delete(oldest);
      }
    }
  }

  private wasSupervisorPushed(ownerId: string, turnId?: string | null): boolean {
    return Boolean(turnId && this.pushedTurnIds.has(`${ownerId}:${turnId}`));
  }

  start(): void {
    if (this.unsubscribe) return;
    // Self-heal any persisted legacy watches on pure worker branches (single-level supervision only).
    const watches = this.watches();
    let cleaned = false;
    for (const ownerId of Object.keys(watches)) {
      const owner = this.store.getThread(ownerId);
      if (!owner || owner.archivedAt || isPureWorkerBranch(owner)) {
        delete watches[ownerId];
        cleaned = true;
      }
    }
    if (cleaned) this.saveWatches(watches);
    this.unsubscribe = this.manager.subscribe((event) => this.onEvent(event));
    this.recoverReadOnlyCheckerApprovals();
    this.timer = setInterval(() => void this.tick().catch(() => undefined), this.tickMs);
    this.timer.unref?.();
    void this.recoverAutoReviews().catch(() => undefined);
  }

  /** Records verified human input in a thread so routine supervision backs off briefly. */
  noteUserSpoke(threadId: string, now = Date.now()): void {
    if (!threadId) return;
    this.userSpokeAt.set(threadId, now);
  }

  /** True while the person recently spoke directly in this thread. */
  isUserActive(threadId: string, now = Date.now()): boolean {
    const at = this.userSpokeAt.get(threadId);
    if (at === undefined) return false;
    if (now - at >= this.userCooldownMs) {
      this.userSpokeAt.delete(threadId);
      return false;
    }
    return true;
  }

  private criteriaMap(): Record<string, string> {
    return this.store.hubSetting<Record<string, string>>(CRITERIA_KEY, {});
  }

  private criterion(threadId: string): string | null {
    const val = this.criteriaMap()[threadId];
    return typeof val === 'string' && val.trim() ? val : null;
  }

  private setCriterion(threadId: string, text: string | null): void {
    const current = { ...this.criteriaMap() };
    if (text && text.trim()) {
      current[threadId] = clip(text.trim(), 1000);
    } else if (threadId in current) {
      delete current[threadId];
    } else {
      return;
    }
    // Keep persisted criteria bounded to active threads.
    const entries = Object.entries(current).slice(-200);
    this.store.saveHubSetting(CRITERIA_KEY, Object.fromEntries(entries));
  }

  private setSupervised(threadId: string, supervised: boolean, ownerId?: string): void {
    const current = this.store.getThread(threadId);
    if (!current) return;
    if (supervised) {
      if (current.supervised && (!ownerId || current.supervisedBy === ownerId)) return;
      this.store.updateThread(threadId, { supervised: true, ...(ownerId ? { supervisedBy: ownerId } : {}) });
    } else {
      if (!current.supervised && !current.supervisedBy) return;
      this.store.updateThread(threadId, { supervised: false, supervisedBy: null });
    }
    this.manager.notifyHandover(threadId);
  }

  dispose(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.coalesceTimers.values()) clearTimeout(t);
    this.coalesceTimers.clear();
    for (const t of this.fastTimers.values()) clearTimeout(t);
    this.fastTimers.clear();
    for (const t of this.fallbackTimers.values()) clearTimeout(t);
    this.fallbackTimers.clear();
    for (const t of this.autoReviewTimers.values()) clearTimeout(t);
    this.autoReviewTimers.clear();
    this.autoReviewStarting.clear();
    this.autoWakeReasons.clear();
    this.fallbackMeta.clear();
    this.pendingChildNotices.clear();
  }

  /** Reads the persisted task-dispatch and auto-approval defaults. */
  dispatchSettings(): DispatchDefaultsSettings {
    return readDispatchDefaults(this.store.hubSetting<unknown>(DISPATCH_DEFAULTS_KEY, null));
  }

  private async normalizeDispatchChoice(
    entry: DispatchDefault,
    agents: AgentInfo[],
  ): Promise<DispatchDefault> {
    const info = agents.find((a) => a.id === entry.agent);
    if (!info) throw new HttpError(400, `unknown agent: ${entry.agent}`);
    const permissionMode = entry.permissionMode
      ? normalizeDispatchPermission(
          entry.permissionMode,
          info.capabilities.permissionModes,
          info.capabilities.defaultPermissionMode,
        )
      : null;
    return { ...entry, permissionMode };
  }

  /** Replaces the task-dispatch defaults (used by PUT /api/dispatch-settings). */
  async saveDispatchSettings(raw: unknown): Promise<DispatchDefaultsSettings> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'invalid dispatch settings');
    if ((raw as Record<string, unknown>).defaultDelegate !== undefined && typeof (raw as Record<string, unknown>).defaultDelegate !== 'boolean') {
      throw new HttpError(400, 'defaultDelegate must be a boolean');
    }
    const parsed = readDispatchDefaults(raw);
    const agents = await this.manager.listAgents();
    const global = parsed.global ? await this.normalizeDispatchChoice(parsed.global, agents) : null;
    const threads: Record<string, DispatchDefault> = {};
    for (const [tid, entry] of Object.entries(parsed.threads)) {
      if (agents.some((a) => a.id === entry.agent)) {
        threads[tid] = await this.normalizeDispatchChoice(entry, agents);
      }
    }
    const next: DispatchDefaultsSettings = {
      threads,
      global,
      autoDispatch: parsed.autoDispatch,
      autoApprove: parsed.autoApprove,
      defaultDelegate: parsed.defaultDelegate,
      threadDelegateOverrides: parsed.threadDelegateOverrides,
    };
    this.store.saveHubSetting(DISPATCH_DEFAULTS_KEY, next);
    return next;
  }

  /** Incrementally updates task-dispatch defaults (used by PATCH /api/dispatch-settings). */
  async patchDispatchSettings(raw: unknown): Promise<DispatchDefaultsSettings> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'invalid dispatch settings patch');
    if ((raw as Record<string, unknown>).defaultDelegate !== undefined && typeof (raw as Record<string, unknown>).defaultDelegate !== 'boolean') {
      throw new HttpError(400, 'defaultDelegate must be a boolean');
    }
    const override = (raw as Record<string, unknown>).threadDefaultDelegate;
    if (override !== undefined) {
      if (!override || typeof override !== 'object' || Array.isArray(override)) throw new HttpError(400, 'threadDefaultDelegate must be an object');
      const value = override as Record<string, unknown>;
      if (typeof value.threadId !== 'string' || (value.enabled !== null && typeof value.enabled !== 'boolean')) {
        throw new HttpError(400, 'threadDefaultDelegate requires a threadId and boolean or null enabled');
      }
    }
    const patch = raw as DispatchDefaultsPatch;
    const current = this.dispatchSettings();
    const next = patchDispatchDefaults(current, patch);
    const agents = await this.manager.listAgents();
    if (patch.global && next.global) {
      next.global = await this.normalizeDispatchChoice(next.global, agents);
    }
    if (patch.thread?.choice && next.threads[patch.thread.threadId]) {
      next.threads[patch.thread.threadId] = await this.normalizeDispatchChoice(next.threads[patch.thread.threadId], agents);
    }
    this.store.saveHubSetting(DISPATCH_DEFAULTS_KEY, next);
    return next;
  }

  private watches(): Record<string, TopicWatchRecord> {
    return this.store.hubSetting<Record<string, TopicWatchRecord>>(WATCHES_KEY, {});
  }

  /** True when `threadId` is a supervised child branch muted in favor of consolidated topic-root reporting. */
  isSupervisedBranch(threadId: string): boolean {
    return this.isMutedChild(threadId);
  }

  private saveWatches(watches: Record<string, TopicWatchRecord>): void {
    this.store.saveHubSetting(WATCHES_KEY, watches);
  }

  view(threadId: string): TopicWatchView | null {
    if (isPureWorkerBranch(this.store.getThread(threadId))) return null;
    return this.viewFromWatches(threadId, this.watches());
  }

  /** Renders a supervision watch view from a preloaded watch map (caller already excluded pure workers). */
  viewFromWatches(threadId: string, watches: Record<string, TopicWatchRecord>): TopicWatchView | null {
    const w = watches[threadId];
    if (!w) return null;
    return {
      active: !w.exhausted,
      mode: w.mode,
      intervalMinutes: w.intervalMinutes,
      goal: w.goal,
      nextAt: w.exhausted ? null : w.nextAt,
      attempts: w.attempts,
      maxAttempts: w.maxAttempts,
      ...(w.exhausted ? { exhausted: true } : {}),
    };
  }

  /** Preloads supervision, review, drift and child lifecycle metadata once for a batch of thread views. */
  viewBatch(childForkIds: string[]): TopicSupervisionViewBatch {
    const reviews = this.reviewJournal.list();
    const reviewsByTarget = new Map<string, ReviewMetadata>();
    const reviewsByReviewer = new Map<string, ReviewMetadata>();
    for (const review of reviews) {
      reviewsByTarget.set(review.targetId, review);
      for (const reviewerId of review.reviewerThreadIds) {
        const prev = reviewsByReviewer.get(reviewerId);
        if (!prev || review.updatedAt.localeCompare(prev.updatedAt) > 0) {
          reviewsByReviewer.set(reviewerId, review);
        }
      }
    }
    const drifts = this.driftJournal.list();
    const driftsByTarget = new Map<string, DriftMetadata>();
    const driftsByChecker = new Map<string, DriftMetadata>();
    for (const drift of drifts) {
      driftsByTarget.set(drift.targetId, drift);
      for (const checkerId of drift.checkerThreadIds) {
        const prev = driftsByChecker.get(checkerId);
        if (!prev || drift.updatedAt.localeCompare(prev.updatedAt) > 0) {
          driftsByChecker.set(checkerId, drift);
        }
      }
    }
    return {
      reviewsByTarget,
      reviewsByReviewer,
      driftsByTarget,
      driftsByChecker,
      watches: this.watches(),
      latestLifecycles: childForkIds.length ? this.store.latestLifecycles(childForkIds) : new Map(),
    };
  }

  /** Lists pending approvals and inputs on one thread with recommendation and red-line metadata. */
  pendingRequests(threadId: string): PendingRelatedRequest[] {
    const out: PendingRelatedRequest[] = [];
    const cwd = this.store.getThread(threadId)?.cwd;
    for (const approval of this.manager.pendingApprovals(threadId)) {
      const { risk, reason } = classifyApprovalRisk({ title: approval.title, toolCall: approval.toolCall }, { cwd });
      out.push({
        kind: 'approval',
        requestId: approval.approvalId,
        title: approval.title,
        command: approvalCommandOf(approval.toolCall),
        risk,
        ...(reason ? { riskReason: reason } : {}),
        options: approval.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
      });
    }
    for (const input of this.manager.pendingInputs(threadId)) {
      const autoRecommend = this.manager.autoRecommend.status(input.inputId);
      out.push({
        kind: input.request.kind ?? 'question',
        requestId: input.inputId,
        title: input.request.title,
        ...(input.request.plan ? { plan: clip(input.request.plan, 600) } : {}),
        ...(autoRecommend ? { autoRecommend } : {}),
        questions: input.request.questions.map((q) => ({
          id: q.id,
          question: q.question,
          ...(q.header ? { header: q.header } : {}),
          ...(q.multiple ? { multiple: true } : {}),
          ...(q.freeText ? { freeText: true } : {}),
          ...(q.required === false ? { required: false } : {}),
          options: q.options.map((o) => ({
            value: o.value,
            label: o.label,
            ...(o.description ? { description: o.description } : {}),
            ...(isRecommendedOption(o) ? { recommended: true } : {}),
          })),
        })),
      });
    }
    return out;
  }

  private touchCache<V>(cache: Map<string, V>, key: string, value: V): void {
    cache.delete(key);
    cache.set(key, value);
    if (cache.size > THIN_RESULT_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }

  private computeThinResult(answer: string): ThinResult | null {
    if (!answer.trim()) return null;
    const result = parseThinResult(answer);
    if (!result.summary && result.evidence.length === 0) return null;
    return result;
  }

  /** Latest completed turn's thin result for a thread view; running turns keep the previous state hidden. */
  thinResultFor(threadId: string, latest?: LatestLifecycle | null): ThinResult | null {
    const last = latest !== undefined ? latest : this.store.latestLifecycle(threadId);
    if (!last?.turnId || last.type === 'turn.started') return null;
    const cached = this.thinResultCache.get(threadId);
    if (cached && cached.seq === last.seq) {
      this.touchCache(this.thinResultCache, threadId, cached);
      return cached.result;
    }
    const answer = this.store.finalTurnAnswer(threadId, last.turnId);
    const result = this.computeThinResult(answer);
    this.touchCache(this.thinResultCache, threadId, { seq: last.seq, result });
    return result;
  }

  private lastTurnInfo(threadId: string, latest?: LatestLifecycle | null): LastTurnInfo {
    const last = latest !== undefined ? latest : this.store.latestLifecycle(threadId);
    if (!last?.turnId) return { preview: null, parsedReport: null, thinResult: null };
    const settled = last.type !== 'turn.started';
    if (settled) {
      const cached = this.lastTurnInfoCache.get(threadId);
      if (cached && cached.seq === last.seq) {
        this.touchCache(this.lastTurnInfoCache, threadId, cached);
        return cached.info;
      }
    }
    const answer = this.store.finalTurnAnswer(threadId, last.turnId);
    if (!answer) {
      const empty: LastTurnInfo = { preview: null, parsedReport: null, thinResult: null };
      if (settled) {
        this.touchCache(this.thinResultCache, threadId, { seq: last.seq, result: null });
        this.touchCache(this.lastTurnInfoCache, threadId, { seq: last.seq, info: empty });
      }
      return empty;
    }
    const parsed = parseProgress(answer);
    let thinResult: ThinResult | null = null;
    if (settled) {
      const cachedThin = this.thinResultCache.get(threadId);
      if (cachedThin && cachedThin.seq === last.seq) {
        this.touchCache(this.thinResultCache, threadId, cachedThin);
        thinResult = cachedThin.result;
      } else {
        thinResult = this.computeThinResult(answer);
        this.touchCache(this.thinResultCache, threadId, { seq: last.seq, result: thinResult });
      }
    }
    const previewText = thinResult?.summary || answer;
    const info: LastTurnInfo = {
      preview: clip(previewText.replace(/\s+/g, ' '), 240),
      parsedReport: parsed ? { ...parsed, at: last.ts } : null,
      thinResult,
    };
    if (settled) this.touchCache(this.lastTurnInfoCache, threadId, { seq: last.seq, info });
    return info;
  }

  /** Enriches `calli related` output with live progress, pending prompts, and supervision capability. */
  enrichRelated(owner: string, listing: RelatedThreadListing): EnrichedRelatedListing {
    const ownerRecord = this.store.getThread(owner);
    const ownerIsPureWorker = isPureWorkerBranch(ownerRecord);
    const familyIds = this.manager.forkFamilyIds(owner);
    const criteria = this.criteriaMap();
    const reviews = this.reviewJournal.list();
    const reviewsByTarget = new Map(reviews.map((review) => [review.targetId, review]));
    const autoReviewsByTarget = new Map(
      this.autoReviewJournal.list().map((state) => [state.targetId, {
        status: state.status,
        round: state.round,
        maxRounds: state.maxRounds,
      } satisfies AutoReviewView]),
    );
    const reviewsByReviewer = new Map<string, ReviewMetadata>();
    for (const review of reviews) {
      for (const reviewerId of review.reviewerThreadIds) reviewsByReviewer.set(reviewerId, review);
    }
    const drifts = this.driftJournal.list();
    const driftsByTarget = new Map(drifts.map((drift) => [drift.targetId, drift]));
    const driftsByChecker = new Map<string, DriftMetadata>();
    for (const drift of drifts) {
      for (const checkerId of drift.checkerThreadIds) driftsByChecker.set(checkerId, drift);
    }
    const localIds = listing.threads.filter((item) => !item.remote && !item.archived).map((item) => item.id);
    const recordsById = localIds.length ? this.store.getThreadsByIds(localIds) : new Map<string, ThreadRecord>();
    const latestById = localIds.length ? this.store.latestLifecycles(localIds) : new Map<string, LatestLifecycle>();
    // Resolve every owner/parent/root from one cache. Candidate ids outside the active family
    // (archived owners, cross-topic bad data) are loaded in a single bulk query, never per row.
    const resolutionById = new Map(recordsById);
    if (ownerRecord) resolutionById.set(owner, ownerRecord);
    const missingOwnerIds = new Set<string>();
    for (const record of recordsById.values()) {
      for (const candidateId of [record.supervisedBy, record.forkedFrom, record.forkGroup]) {
        if (candidateId && !resolutionById.has(candidateId)) missingOwnerIds.add(candidateId);
      }
    }
    if (missingOwnerIds.size) {
      for (const [id, record] of this.store.getThreadsByIds([...missingOwnerIds])) resolutionById.set(id, record);
    }
    const activeSupervisors = this.activeSupervisorIds();
    const threads: EnrichedRelatedThreadItem[] = listing.threads.map((item) => {
      const local = !item.remote && !item.archived;
      const record = local ? (recordsById.get(item.id) ?? null) : null;
      const supervised = Boolean(record?.supervised);
      const effectiveOwner = record ? this.effectiveSupervisorId(record, resolutionById) : null;
      const ownershipBlock = record
        ? this.supervisionBlockReason(owner, ownerRecord, record, activeSupervisors, resolutionById, effectiveOwner)
        : null;
      // Single-level supervision: topic roots and manual handoff/fork sessions can supervise child branches; pure workers stay read-only.
      const canSupervise = Boolean(
        !ownerIsPureWorker
        && local
        && record
        && isTopicChild(record)
        && familyIds.has(item.id)
        && item.id !== owner
        && !ownershipBlock
        && (record.forkKind !== 'ask' || supervised),
      );
      const pending = local && record ? this.pendingRequests(item.id) : [];
      const waiting: EnrichedRelatedThreadItem['waiting'] = pending.some((p) => p.kind === 'approval')
        ? 'approval'
        : pending.some((p) => p.kind === 'plan')
          ? 'plan'
          : pending.some((p) => p.kind === 'question')
            ? 'question'
            : null;
      const failure = local && record && record.status === 'error' ? this.store.lastTurnFailure(item.id) : null;
      const turnInfo = local && record ? this.lastTurnInfo(item.id, latestById.get(item.id) ?? null) : { preview: null, parsedReport: null, thinResult: null };
      const review = reviewsByTarget.get(item.id) ?? null;
      const reviewerOf = reviewsByReviewer.get(item.id) ?? null;
      const drift = driftsByTarget.get(item.id) ?? null;
      const driftCheckerOf = driftsByChecker.get(item.id) ?? null;
      return {
        ...item,
        supervised,
        supervisedBy: effectiveOwner,
        doneWhen: criteria[item.id] ?? null,
        canSupervise,
        waiting,
        progress: record?.report ?? turnInfo.parsedReport,
        lastError: failure ? clip(failure.message, 240) : null,
        lastReplyPreview: turnInfo.preview,
        pending,
        review,
        reviewStatus: review?.status ?? null,
        reviewLabel: review ? formatReviewLabel(review) : null,
        reviewChecksLabel: review ? formatReviewChecksLabel(review.checks) : null,
        reviewTargetId: reviewerOf?.targetId ?? null,
        autoReview: autoReviewsByTarget.get(item.id) ?? null,
        thinResult: turnInfo.thinResult,
        drift: driftView(drift),
        driftLabel: formatDriftLabel(drift),
        driftTargetId: driftCheckerOf?.targetId ?? null,
      };
    });
    return {
      ...listing,
      threads,
      watch: ownerIsPureWorker ? null : this.view(owner),
    };
  }

  /** Enforces single-level supervision: pure workers (dispatched sub-agents or side-chat asks) cannot dispatch or steer branches. */
  assertIsTopicSupervisor(owner: string) {
    if (owner === 'operator') throw new HttpError(403, 'supervision commands require thread-scoped credentials');
    const ownerThread = this.manager.getThread(owner);
    if (isPureWorkerBranch(ownerThread)) {
      throw new HttpError(403, '受督办子分支仅负责执行当前任务，不能派发、督办或干预其他分支；如需拆分或调整请在主对话处理');
    }
    return ownerThread;
  }

  /** Review state shown on the reviewed branch. */
  reviewFor(targetId: string): ReviewMetadata | null {
    return this.reviewJournal.get(targetId);
  }

  autoReviewSettings(): AutoReviewSettings {
    return this.autoReviewJournal.settings();
  }

  saveAutoReviewSettings(input: unknown): AutoReviewSettings {
    const previous = this.autoReviewJournal.settings();
    const next = this.autoReviewJournal.saveSettings(input);
    if (previous.enabled && !next.enabled) {
      for (const timer of this.autoReviewTimers.values()) clearTimeout(timer);
      this.autoReviewTimers.clear();
      for (const state of this.autoReviewJournal.list()) {
        if (state.status !== 'reviewing' && state.status !== 'reworking') continue;
        this.interruptAutoReview(state.targetId, '自动盲审开关已关闭', {
          wake: true,
          action: 'disabled',
          cancelReviewer: true,
        });
      }
    }
    return next;
  }

  /** Compact automatic-review state for `calli related` and HTTP clients. */
  autoReviewFor(targetId: string): AutoReviewView | null {
    return this.autoReviewJournal.view(targetId);
  }

  /** Full durable state for tests and diagnostics. */
  autoReviewStateFor(targetId: string): AutoReviewState | null {
    return this.autoReviewJournal.get(targetId);
  }

  /** Review state shown on the reviewer branch itself. */
  reviewForReviewer(reviewerId: string): ReviewMetadata | null {
    return this.reviewJournal.findByReviewer(reviewerId);
  }

  driftFor(targetId: string): DriftMetadata | null {
    return this.driftJournal.get(targetId);
  }

  driftForChecker(checkerId: string): DriftMetadata | null {
    return this.driftJournal.findByChecker(checkerId);
  }

  /** True for the context-free reviewer, which ordinary supervision must not steer or auto-answer. */
  isReviewer(threadId: string): boolean {
    if (this.reviewJournal.findByReviewer(threadId)) return true;
    // The journal is saved just after fork creation. Before that, a review turn's persisted marker
    // closes the approval-event race without treating an ordinary `related spawn --tag 盲审` as a
    // reviewer after the journal is evicted.
    const thread = this.store.getThread(threadId);
    if (thread?.forkTag !== REVIEW_FORK_TAG) return false;
    return this.store.listEventsOfType(threadId, 'turn.started').some((event) => event.data.review === true);
  }

  isDriftChecker(threadId: string): boolean {
    if (this.driftJournal.findByChecker(threadId)) return true;
    const thread = this.store.getThread(threadId);
    if (thread?.forkTag !== DRIFT_FORK_TAG) return false;
    return this.store.listEventsOfType(threadId, 'turn.started').some((event) =>
      event.data.review === true || event.data.drift === true);
  }

  /**
   * Covers blind reviewers, TC37 drift checkers and future one-shot read-only checks. Drift tags
   * are sufficient on their own; any persisted review/checker turn marker also wins even when a
   * future checker uses a different display tag.
   */
  isReadOnlyChecker(threadId: string): boolean {
    if (this.isReviewer(threadId) || this.isDriftChecker(threadId)) return true;
    const thread = this.store.getThread(threadId);
    if (!thread) return false;
    if (thread.forkTag && DRIFT_CHECKER_TAG_RE.test(thread.forkTag)) return true;
    return this.store.listEventsOfType(threadId, 'turn.started').some((event) =>
      event.data.review === true
      || event.data.drift === true
      || event.data.checker === true
      || event.data.checker === 'true');
  }

  /** Read-only related listing for HTTP clients; write actions still go through the checks below. */
  related(owner: string): EnrichedRelatedListing {
    this.manager.getThread(owner);
    return this.enrichRelated(owner, this.manager.forkFamilyList(owner));
  }

  private firstTaskForReview(target: ThreadRecord): { task: string; doneWhen: string | null } {
    const starts = this.store.listEventsOfType(target.id, 'turn.started');
    const first = starts.find((event) => !event.data.imported && !event.data.fromTerminal) ?? starts[0];
    const raw = askedText(String(first?.data.displayText ?? first?.data.text ?? target.preview ?? target.title ?? ''));
    return {
      task: originalTaskFromFirstTurn(raw),
      doneWhen: this.criterion(target.id) ?? doneWhenFromFirstTurn(raw),
    };
  }

  private latestFinishedAnswer(threadId: string): { answer: string } | null {
    const last = this.store.latestLifecycle(threadId);
    if (!last?.turnId || last.type !== 'turn.done') return null;
    return { answer: this.store.finalTurnAnswer(threadId, last.turnId) };
  }

  private announceReview(record: ReviewMetadata): void {
    const owner = this.store.getThread(record.ownerId);
    if (!owner || owner.archivedAt) return;
    const target = this.store.getThread(record.targetId);
    const summary = record.summary ? `｜${clip(record.summary.replace(/\s+/g, ' '), 220)}` : '';
    const text = `独立盲审结束：${target?.title ?? record.targetId}｜${formatReviewLabel(record)}${summary}`;
    try {
      this.manager.notice(owner.id, clip(text, 480));
    } catch {
      // The verdict is already persisted; a missing or archived owner must not fail completion.
    }
  }

  private finishReview(
    record: ReviewMetadata,
    result: Pick<ReviewMetadata, 'status' | 'p0Count' | 'p1Count' | 'summary' | 'checks'>,
    answer?: string | null,
    opts: { announce?: boolean } = {},
  ): ReviewMetadata {
    const updated: ReviewMetadata = {
      ...record,
      ...result,
      updatedAt: new Date().toISOString(),
    };
    this.reviewJournal.save(updated);
    this.manager.notifyHandover(record.targetId);
    this.manager.notifyHandover(record.reviewerThreadId);
    if (opts.announce !== false) this.announceReview(updated);
    void this.settleAutoReview(updated, answer ?? null).catch(() => undefined);
    return updated;
  }

  private failReview(
    record: ReviewMetadata,
    message: unknown,
    code?: unknown,
    opts: { announce?: boolean } = {},
  ): ReviewMetadata {
    const detail = cleanReviewText(
      typeof message === 'string' && message.trim()
        ? message
        : typeof code === 'string' && code
          ? `reviewer turn failed (${code})`
          : 'reviewer turn ended without a verdict',
      500,
    ).text;
    return this.finishReview(record, {
      status: 'inconclusive',
      p0Count: null,
      p1Count: null,
      summary: `审查异常中断：${detail || '未收到审查结论'}`,
      checks: null,
    }, null, opts);
  }

  private settleReview(record: ReviewMetadata, answer?: { answer: string } | null): ReviewMetadata {
    if (record.status !== 'running') return record;
    const finished = answer === undefined ? this.latestFinishedAnswer(record.reviewerThreadId) : answer;
    if (!finished) {
      // A reviewer can fail before emitting turn.done. Without this convergence the target is
      // stuck behind a permanent `running` record and can never be reviewed again.
      const failure = this.store.lastTurnFailure(record.reviewerThreadId);
      return failure ? this.failReview(record, failure.message, failure.code) : record;
    }
    const parsed = parseReviewConclusion(finished.answer, { uiRequired: record.uiRequired });
    return this.finishReview(record, {
      status: parsed.status,
      p0Count: parsed.p0Count,
      p1Count: parsed.p1Count,
      summary: parsed.summary,
      checks: parsed.checks,
    }, finished.answer);
  }

  /** Parses the reviewer's first finished turn exactly once; later chats in that thread do not rewrite it. */
  private settleReviewEvent(event: StoredEvent): void {
    if (!event.turnId || (event.type !== 'turn.done' && event.type !== 'turn.error')) return;
    const record = this.reviewJournal.findByReviewer(event.threadId);
    if (!record || record.status !== 'running') return;
    // Historical reviewer IDs remain valid for identity/403 checks, but only the current run may
    // settle the current record. A later chat in an old branch must not rewrite the new verdict.
    if (record.reviewerThreadId !== event.threadId) return;
    if (event.type === 'turn.error') {
      this.failReview(record, event.data.message, event.data.code);
      return;
    }
    const answer = this.store.finalTurnAnswer(event.threadId, event.turnId);
    this.settleReview(record, { answer });
  }

  private announceDrift(record: DriftMetadata): void {
    const owner = this.store.getThread(record.ownerId);
    if (!owner || owner.archivedAt) return;
    const target = this.store.getThread(record.targetId);
    const summary = record.summary ? `｜${clip(record.summary.replace(/\s+/g, ' '), 220)}` : '';
    try {
      this.manager.notice(owner.id, clip(`防漂移检查结束：${target?.title ?? record.targetId}｜${formatDriftLabel(record)}${summary}`, 480));
    } catch {
      // The verdict is already persisted; a missing owner must not fail completion.
    }
  }

  private finishDrift(record: DriftMetadata, parsed: ParsedDriftVerdict | null, detail?: string): DriftMetadata {
    const now = new Date().toISOString();
    const updated: DriftMetadata = {
      ...record,
      status: parsed ? 'done' : 'inconclusive',
      verdict: parsed?.verdict ?? null,
      score: parsed?.score ?? null,
      summary: parsed?.summary ?? detail ?? '未收到有效漂移裁决',
      gaps: parsed?.gaps ?? [],
      nextAction: parsed?.nextAction ?? null,
      checkedAt: now,
      updatedAt: now,
    };
    this.driftJournal.save(updated);
    this.manager.notifyHandover(record.targetId);
    this.manager.notifyHandover(record.checkerThreadId);
    this.announceDrift(updated);
    return updated;
  }

  private settleDrift(record: DriftMetadata, answer?: { answer: string } | null): DriftMetadata {
    if (record.status !== 'running') return record;
    const finished = answer === undefined ? this.latestFinishedAnswer(record.checkerThreadId) : answer;
    if (!finished) {
      const failure = this.store.lastTurnFailure(record.checkerThreadId);
      return failure
        ? this.finishDrift(record, null, `检查异常中断：${clip(failure.message || failure.code || '未收到裁决', 400)}`)
        : record;
    }
    return this.finishDrift(record, parseDriftVerdict(finished.answer));
  }

  /** Parses only the current checker's first finished turn; later chats cannot rewrite the verdict. */
  private settleDriftEvent(event: StoredEvent): void {
    if (!event.turnId || (event.type !== 'turn.done' && event.type !== 'turn.error')) return;
    const record = this.driftJournal.findByChecker(event.threadId);
    if (!record || record.status !== 'running' || record.checkerThreadId !== event.threadId) return;
    if (event.type === 'turn.error') {
      this.finishDrift(record, null, `检查异常中断：${clip(String(event.data.message ?? event.data.code ?? '未收到裁决'), 400)}`);
      return;
    }
    const answer = this.store.finalTurnAnswer(event.threadId, event.turnId);
    this.settleDrift(record, { answer });
  }

  /** Shared read-only checker selection for blind review and drift checks. */
  private async selectCheckerAgent(
    owner: string,
    ownerThread: ThreadRecord,
    target: ThreadRecord,
    input: Record<string, unknown>,
    options: { strictReadOnly?: boolean } = {},
  ): Promise<{
    agent: string;
    permission: { permissionMode: PermissionMode | null; gate: ReviewPermissionGate };
    model: string | undefined;
    effort: string | undefined;
  }> {
    const requestedAgent = typeof input.agent === 'string' && input.agent.trim() ? input.agent.trim() : null;
    const requestedModel = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
    const requestedEffort = typeof input.effort === 'string' && input.effort.trim() ? input.effort.trim() : undefined;
    const rawPermission = typeof input.permissionMode === 'string' && input.permissionMode.trim()
      ? input.permissionMode.trim()
      : null;
    const requestedPermission = rawPermission ? parseDispatchPermission(rawPermission) : null;
    if (rawPermission && !requestedPermission) {
      throw new HttpError(400, 'permissionMode must be one of ask, auto_edit, full_access');
    }
    const strictReadOnly = options.strictReadOnly === true;
    if (strictReadOnly && requestedPermission && requestedPermission !== 'ask') {
      throw new HttpError(400, '防漂移检查严格只读：只允许 ask，不能使用 auto_edit 或 full_access');
    }
    const allowFallback = strictReadOnly
      ? false
      : input.allowPermissionFallback === true || input.allowUngated === true;
    const allowUngated = strictReadOnly && input.allowUngated === true;
    // Keep the full directory for target family metadata: a hidden or temporarily unavailable
    // target is absent from dispatch candidates but still has its configured adapter family.
    const allAgents = await this.manager.listAgents();
    const agents = await this.dispatchCandidates(allAgents);
    if (requestedAgent && !agents.some((candidate) => candidate.id === requestedAgent)) {
      throw new HttpError(400, `agent is unavailable: ${requestedAgent}`);
    }
    const policy = resolveDispatchPolicy(this.dispatchSettings(), owner);
    const askCapable = agents.filter((candidate) => (candidate.capabilities.permissionModes ?? []).includes('ask'));
    const ungated = agents.filter((candidate) => (candidate.capabilities.permissionModes ?? []).length === 0);
    // Prefer a real ask gate, then an ungated agent that needs an explicit prompt warning. Never
    // let a saved auto_edit/full_access policy override either safe default. An explicit non-ask
    // mode narrows selection to agents that actually support it.
    let preferred: AgentInfo[];
    if (strictReadOnly) {
      if (requestedAgent) {
        const requested = agents.find((candidate) => candidate.id === requestedAgent)!;
        const modes = requested.capabilities.permissionModes ?? [];
        if (modes.length > 0 && !modes.includes('ask')) {
          throw new HttpError(400, `防漂移检查严格只读：agent ${requestedAgent} 不支持 ask；请换支持 ask 的 agent，不能降级到写入模式`);
        }
        if (modes.length === 0 && !allowUngated) {
          throw new HttpError(400, `agent ${requestedAgent} 没有权限模式；如确认它只能只读运行，请显式传 allowUngated: true`);
        }
      }
      preferred = allowUngated ? [...askCapable, ...ungated] : askCapable;
      if (!preferred.length) {
        throw new HttpError(400, 'no ask-capable agent for the read-only drift check; specify another agent or explicitly allow a genuinely ungated agent with allowUngated: true');
      }
    } else {
      preferred = (() => {
        if (requestedPermission && requestedPermission !== 'ask') {
          return agents.filter((candidate) => {
            const modes = candidate.capabilities.permissionModes ?? [];
            return modes.length === 0 || modes.includes(requestedPermission);
          });
        }
        if (askCapable.length) return askCapable;
        return ungated.length ? ungated : agents;
      })();
    }
    const selectable = preferred.length ? preferred : agents;
    const targetInfo = allAgents.find((candidate) => candidate.id === target.agent);
    const targetFamily = agentFamily(target.agent, targetInfo?.adapter);
    const familyOf = (candidate: AgentInfo) => agentFamily(candidate.id, candidate.adapter);
    const hetero = selectable.filter((candidate) =>
      candidate.id !== target.agent && familyOf(candidate) !== targetFamily);
    const ownerCandidate = selectable.find((candidate) => candidate.id === ownerThread.agent) ?? null;
    const policyCandidate = policy
      ? selectable.find((candidate) => candidate.id === policy.choice.agent) ?? null
      : null;

    let agent = requestedAgent;
    if (!agent && ownerCandidate && hetero.includes(ownerCandidate)) agent = ownerCandidate.id;
    if (!agent) {
      // Prefer any other family over the saved coding default, which usually belongs to the
      // branch being reviewed. The policy candidate is still acceptable when it is the only
      // heterogeneous choice.
      const alternatives = hetero.filter((candidate) => candidate.id !== ownerCandidate?.id);
      const nonPolicy = alternatives.filter((candidate) => candidate.id !== policy?.choice.agent);
      agent = (nonPolicy[0] ?? alternatives[0])?.id ?? null;
    }
    if (!agent) {
      // One family only: keep the review working instead of failing or demanding --agent.
      agent = ownerCandidate?.id ?? policyCandidate?.id ?? selectable[0]?.id ?? null;
    }
    if (!agent) throw new HttpError(400, 'no available agent to run the read-only check; specify --agent');
    const agentInfo = agents.find((candidate) => candidate.id === agent)!;
    const permission = resolveReviewPermission({
      agentId: agent,
      supported: agentInfo.capabilities.permissionModes,
      requestedMode: requestedPermission,
      allowFallback,
    });
    const choice = policy?.choice.agent === agent ? policy.choice : null;
    // Never apply the coding agent's saved model/effort to a different checker. Without explicit
    // values, spawn() applies the checker's own draft preferences; for the owner agent the
    // same-agent fork path also inherits the owner thread's current model/effort.
    const model = requestedModel ?? choice?.model ?? undefined;
    const effort = requestedEffort ?? (requestedModel === undefined ? choice?.effort ?? undefined : undefined);
    return { agent, permission, model, effort };
  }

  /**
   * Starts a fresh lightweight reviewer in the same fork family. It receives no source history:
   * only the opening task, acceptance criteria and a bounded read-only git snapshot.
   */
  async startReview(owner: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const targetId = String(input.target ?? input.childId ?? '').trim();
    const { ownerThread, target } = this.assertCanSupervise(owner, targetId);
    if (this.isReadOnlyChecker(targetId)) {
      throw new HttpError(403, '只读检查分支只输出裁决，不能再派生新的审查');
    }
    if (target.status === 'running' || this.manager.activeTurnId(targetId)) {
      throw new HttpError(409, '被审分支仍在运行；请等它结束后再派独立盲审');
    }

    const existing = this.reviewJournal.get(targetId);
    const settled = existing?.status === 'running' ? this.settleReview(existing) : existing;
    if (settled?.status === 'running') {
      throw new HttpError(409, '该分支已有盲审正在进行，请等待盲审分支返回结论');
    }

    const first = this.firstTaskForReview(target);
    const snapshot = await collectGitReviewSnapshot(target.cwd, { mainDir: target.worktree?.of ?? null });
    const uiRequired = reviewNeedsUiChecks(snapshot);

    const { agent, permission, model, effort } = await this.selectCheckerAgent(owner, ownerThread, target, input);

    const prompt = buildReviewPrompt({
      targetId,
      targetTitle: target.title,
      targetCwd: target.cwd,
      task: first.task,
      doneWhen: first.doneWhen,
      snapshot,
      permissionGate: permission.gate,
    });

    const created = await this.spawn(owner, {
      text: prompt,
      agent,
      tag: REVIEW_FORK_TAG,
      worktree: false,
      ...(permission.permissionMode ? { permissionMode: permission.permissionMode } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    }, signal, { review: true });

    const now = new Date().toISOString();
    const reviewerThreadId = String(created.id);
    const previousReviewerIds = existing?.reviewerThreadIds ?? [];
    const record: ReviewMetadata = {
      status: 'running',
      reviewerThreadId,
      ownerId: owner,
      targetId,
      reviewTargetId: targetId,
      updatedAt: now,
      p0Count: null,
      p1Count: null,
      summary: null,
      checks: null,
      uiRequired,
      permissionGate: permission.gate,
      autoApprove: false,
      reviewerThreadIds: [...previousReviewerIds, reviewerThreadId],
    };
    this.reviewJournal.save(record);
    this.manager.notifyHandover(targetId);
    // A very fast fake/CLI may have finished before the record existed; catch up deterministically.
    const current = this.settleReview(record);
    return {
      action: 'review',
      id: reviewerThreadId,
      reviewerThreadId,
      targetId,
      status: current.status,
      review: current,
    };
  }

  private clearAutoReviewTimer(targetId: string): void {
    const timer = this.autoReviewTimers.get(targetId);
    if (timer) clearTimeout(timer);
    this.autoReviewTimers.delete(targetId);
    this.autoReviewRetried.delete(targetId);
  }

  /** Best-effort stop of a reviewer whose auto state has just been terminated. */
  private cancelActiveReviewer(targetId: string, detail: string): void {
    const record = this.reviewJournal.get(targetId);
    if (record?.status === 'running') {
      try {
        // The auto state is already terminal, so this verdict settlement is ignored by the loop.
        this.failReview(record, detail, undefined, { announce: false });
      } catch {
        // Cancellation/convergence is best effort; the durable auto state must still be released.
      }
    }
    if (record?.reviewerThreadId && this.manager.hasActiveTurn(record.reviewerThreadId)) {
      void this.manager.cancelTurn(record.reviewerThreadId).catch(() => undefined);
    }
  }

  /**
   * Single exit for reviewing/reworking states that must not hold main-chat acceptance forever.
   * User-driven closures (accept/archive/takeover) wake nobody; unexpected interruptions do.
   */
  private interruptAutoReview(
    targetId: string,
    detail: string,
    opts: { wake?: boolean; action?: string; cancelReviewer?: boolean; ownerId?: string } = {},
  ): AutoReviewState | null {
    const current = this.autoReviewJournal.get(targetId);
    if (!current || (current.status !== 'reviewing' && current.status !== 'reworking')) return current;
    const updatedAt = new Date().toISOString();
    const next: AutoReviewState = {
      ...current,
      ...(opts.ownerId ? { ownerId: opts.ownerId } : {}),
      status: 'inconclusive',
      lastVerdict: 'INCONCLUSIVE',
      updatedAt,
    };
    this.autoReviewJournal.save(next);
    this.clearAutoReviewTimer(targetId);
    this.recordAutoAction(opts.action ?? 'interrupted', next, { detail: clip(detail, 300) });
    if (opts.cancelReviewer) this.cancelActiveReviewer(targetId, detail);
    if (opts.wake !== false) {
      this.queueAutoWake(next.ownerId, {
        targetId,
        kind: 'inconclusive',
        text: `自动盲审收口中断：${clip(detail, 220)}。已停止自动打回，请主对话接管。`,
        at: updatedAt,
      });
    }
    return next;
  }

  private autoReviewTimedOut(state: AutoReviewState, now = Date.now()): boolean {
    const updated = Date.parse(state.updatedAt);
    if (!Number.isFinite(updated)) return true;
    return now - updated >= this.autoReviewTimeoutMs;
  }

  private targetReworkGate(targetId: string): 'ok' | 'missing' | 'done' | 'archived' | 'unsupervised' | 'error' {
    const target = this.store.getThread(targetId);
    if (!target) return 'missing';
    if (target.doneAt) return 'done';
    if (target.archivedAt) return 'archived';
    if (target.supervised !== true || !isTopicChild(target)) return 'unsupervised';
    if (target.status === 'error') return 'error';
    return 'ok';
  }

  private quietAutoReviewClosure(reason: ReturnType<TopicSupervision['targetReworkGate']>): boolean {
    return reason === 'missing' || reason === 'done' || reason === 'archived' || reason === 'unsupervised';
  }

  private convergeReworkingSkip(targetId: string, reason: string): void {
    const state = this.autoReviewJournal.get(targetId);
    if (state?.status !== 'reworking') return;
    if (reason === 'busy' || reason === 'reviewing' || reason === 'disabled') return;
    const quiet = reason === 'done' || reason === 'archived' || reason === 'not_supervised'
      || reason === 'reviewer' || reason === 'not_child';
    this.interruptAutoReview(targetId, `继续自动复审失败：${reason}`, {
      wake: !quiet,
      action: `skip_${reason}`,
    });
  }

  /**
   * Automatic review entry point. Public for deterministic tests; normal production calls arrive
   * from the target child's `turn.done` event after a short settle delay.
   */
  async maybeStartAutoReview(targetId: string): Promise<{ started: boolean; reason?: string; round?: number }> {
    if (this.closed) return { started: false, reason: 'closed' };
    const settings = this.autoReviewSettings();
    if (!settings.enabled) return { started: false, reason: 'disabled' };
    const target = this.store.getThread(targetId);
    const state = this.autoReviewJournal.get(targetId);
    if (!target) {
      if (state?.status === 'reworking' || state?.status === 'reviewing') {
        this.interruptAutoReview(targetId, '目标分支已不存在', { wake: true, action: 'target_missing' });
      }
      return { started: false, reason: 'missing_target' };
    }
    const reviewer = this.isReadOnlyChecker(targetId);
    const fact = {
      isChild: isTopicChild(target),
      supervised: target.supervised === true,
      isReviewer: reviewer,
      archived: Boolean(target.archivedAt),
      done: Boolean(target.doneAt),
      errored: target.status === 'error',
      busy: target.status === 'running' || this.manager.hasActiveTurn(targetId) || this.manager.isTurnStarting(targetId),
      hasWorktree: Boolean(target.worktree?.root),
      // Checked below with a real snapshot; passing true here lets the pure gate reach that step.
      hasChanges: true,
    };
    const plan = planAutoReviewStart(settings, state, fact);
    if (plan.action === 'exhaust' && state) {
      const owner = this.supervisorOf(targetId);
      if (owner) await this.exhaustAutoReviewRounds(owner.id, state, settings.maxRounds);
      return { started: false, reason: 'max_rounds', round: plan.round };
    }
    if (plan.action === 'skip') {
      this.convergeReworkingSkip(targetId, plan.reason);
      if (plan.reason === 'busy' && !this.autoReviewRetried.has(targetId)) {
        this.autoReviewRetried.add(targetId);
        this.scheduleAutoReview(targetId, 1_000);
      }
      return { started: false, reason: plan.reason };
    }
    if (this.autoReviewStarting.has(targetId) || state?.status === 'reviewing') {
      return { started: false, reason: 'reviewing' };
    }
    const owner = this.supervisorOf(targetId);
    if (!owner || owner.archivedAt || isPureWorkerBranch(owner)) {
      this.convergeReworkingSkip(targetId, 'no_supervisor');
      return { started: false, reason: 'no_supervisor' };
    }

    this.autoReviewStarting.add(targetId);
    let savedReviewing = false;
    try {
      if (settings.triggerScope === 'worktree_only') {
        const snapshot = await collectGitReviewSnapshot(target.cwd, { mainDir: target.worktree?.of ?? null });
        const hasChanges = snapshot.available
          && ((snapshot.files?.length ?? 0) > 0 || Boolean(snapshot.status?.trim()));
        if (!hasChanges) {
          this.convergeReworkingSkip(targetId, 'no_changes');
          return { started: false, reason: 'no_changes' };
        }
      }
      if (!this.autoReviewSettings().enabled) return { started: false, reason: 'disabled' };

      // The branch may have resumed, been accepted or archived while git was being collected.
      const fresh = this.store.getThread(targetId);
      if (!fresh) {
        this.interruptAutoReview(targetId, '目标分支已不存在', { wake: true, action: 'target_missing' });
        return { started: false, reason: 'missing_target' };
      }
      if (fresh.archivedAt || fresh.doneAt || fresh.supervised !== true || !isTopicChild(fresh)) {
        const reason = fresh.doneAt ? 'done' : fresh.archivedAt ? 'archived' : 'not_supervised';
        this.convergeReworkingSkip(targetId, reason);
        return { started: false, reason };
      }
      if (fresh.status === 'error') {
        this.convergeReworkingSkip(targetId, 'error');
        return { started: false, reason: 'error' };
      }
      if (fresh.status === 'running' || this.manager.hasActiveTurn(targetId)) {
        return { started: false, reason: 'busy' };
      }
      const current = this.autoReviewJournal.get(targetId);
      if (current?.status === 'reviewing') return { started: false, reason: 'reviewing' };

      const now = new Date().toISOString();
      const reviewing: AutoReviewState = {
        targetId,
        ownerId: owner.id,
        round: plan.round,
        maxRounds: settings.maxRounds,
        status: 'reviewing',
        lastVerdict: current?.lastVerdict ?? null,
        lastReviewerId: null,
        updatedAt: now,
      };
      this.autoReviewJournal.save(reviewing);
      this.autoTerminalAnnounced.delete(targetId);
      savedReviewing = true;
      this.recordAutoAction('start', reviewing);

      const result = await this.startReview(owner.id, {
        target: targetId,
        ...(settings.reviewerAgent ? { agent: settings.reviewerAgent } : {}),
        ...(settings.reviewerModel ? { model: settings.reviewerModel } : {}),
        ...(settings.reviewerEffort ? { effort: settings.reviewerEffort } : {}),
      });
      const reviewerThreadId = String(result.reviewerThreadId ?? '');
      const afterStart = this.autoReviewJournal.get(targetId);
      if (reviewerThreadId && afterStart?.status === 'reviewing' && afterStart.round === plan.round) {
        this.autoReviewJournal.save({ ...afterStart, lastReviewerId: reviewerThreadId, updatedAt: new Date().toISOString() });
      }
      this.autoReviewRetried.delete(targetId);
      return { started: true, round: plan.round };
    } catch (error) {
      if (error instanceof HttpError && error.status === 409 && /仍在运行|已有盲审/.test(error.message)) {
        // The previous state is still the truthful one; a later turn-end event can retry.
        if (state) this.autoReviewJournal.save(state);
        else this.autoReviewJournal.remove(targetId);
        if (!this.autoReviewRetried.has(targetId)) {
          this.autoReviewRetried.add(targetId);
          this.scheduleAutoReview(targetId, 1_000);
        }
        return { started: false, reason: 'busy' };
      }
      if (savedReviewing) {
        const failed = this.autoReviewJournal.get(targetId);
        if (failed?.status === 'reviewing') {
          const next: AutoReviewState = {
            ...failed,
            status: 'inconclusive',
            lastVerdict: 'INCONCLUSIVE',
            updatedAt: new Date().toISOString(),
          };
          this.autoReviewJournal.save(next);
          this.recordAutoAction('inconclusive', next, {
            error: clip(error instanceof Error ? error.message : String(error), 300),
          });
          this.queueAutoWake(owner.id, {
            targetId,
            kind: 'inconclusive',
            text: `${autoReviewStatusLabel(next)}：${clip(error instanceof Error ? error.message : String(error), 220)}`,
            at: next.updatedAt,
          });
        }
      } else if (this.autoReviewJournal.get(targetId)?.status === 'reworking') {
        this.interruptAutoReview(targetId, `发起下一轮盲审失败：${error instanceof Error ? error.message : String(error)}`, {
          wake: true,
          action: 'start_failed',
        });
      }
      return { started: false, reason: 'start_failed' };
    } finally {
      this.autoReviewStarting.delete(targetId);
    }
  }

  /** Applies a finished independent verdict to the durable round state. */
  private async settleAutoReview(review: ReviewMetadata, answer: string | null): Promise<void> {
    const state = this.autoReviewJournal.get(review.targetId);
    if (!state || state.status !== 'reviewing') return;
    if (state.lastReviewerId && state.lastReviewerId !== review.reviewerThreadId) return;
    const settings = this.autoReviewSettings();
    const verdict = review.status === 'passed'
      ? 'PASS' as const
      : review.status === 'changes_requested' ? 'CHANGES_REQUESTED' as const : null;
    const now = new Date().toISOString();
    const base: AutoReviewState = {
      ...state,
      ownerId: review.ownerId || state.ownerId,
      maxRounds: settings.maxRounds,
      lastReviewerId: review.reviewerThreadId,
      lastVerdict: verdict === null ? 'INCONCLUSIVE' : verdict,
      updatedAt: now,
    };

    // Turning the feature off must not cause a new automatic kickback. The manual review verdict
    // remains visible in the review journal.
    if (!settings.enabled) {
      this.autoReviewJournal.save({ ...base, status: 'inconclusive', lastVerdict: 'INCONCLUSIVE' });
      this.clearAutoReviewTimer(review.targetId);
      return;
    }

    // Re-read the target before any PASS handback or rework: a human may have accepted, archived
    // or taken over the branch while the reviewer was running. Never reactivate it from stale data.
    const targetGate = this.targetReworkGate(review.targetId);
    if (targetGate !== 'ok') {
      const next: AutoReviewState = { ...base, status: 'inconclusive', lastVerdict: 'INCONCLUSIVE' };
      this.autoReviewJournal.save(next);
      this.recordAutoAction('target_closed', next, { gate: targetGate });
      if (!this.quietAutoReviewClosure(targetGate)) {
        this.queueAutoWake(next.ownerId, {
          targetId: next.targetId,
          kind: 'inconclusive',
          text: `自动盲审结束时目标分支已出错，已停止自动收口：${autoReviewStatusLabel(next)}`,
          at: now,
        });
      }
      return;
    }

    const outcome = classifyAutoReviewVerdict({ ...review, verdict, answer }, settings, answer);
    if (outcome === 'inconclusive') {
      const next: AutoReviewState = { ...base, status: 'inconclusive' };
      this.autoReviewJournal.save(next);
      this.recordAutoAction('inconclusive', next, { summary: review.summary });
      this.queueAutoWake(next.ownerId, {
        targetId: next.targetId,
        kind: 'inconclusive',
        text: `${autoReviewStatusLabel(next)}${review.summary ? `｜${clip(review.summary.replace(/\s+/g, ' '), 220)}` : ''}`,
        at: now,
      });
      return;
    }

    if (outcome === 'passed') {
      const next: AutoReviewState = { ...base, status: 'passed' };
      this.autoReviewJournal.save(next);
      this.recordAutoAction('passed', next, { p0Count: review.p0Count, p1Count: review.p1Count });
      this.queueAutoWake(next.ownerId, {
        targetId: next.targetId,
        kind: 'passed',
        text: `${autoReviewStatusLabel(next)}${review.summary ? `｜${clip(review.summary.replace(/\s+/g, ' '), 220)}` : ''}`,
        at: now,
      });
      return;
    }

    if (state.round >= settings.maxRounds) {
      await this.exhaustAutoReviewRounds(state.ownerId, base, settings.maxRounds, review.summary);
      return;
    }

    const reworking: AutoReviewState = { ...base, status: 'reworking' };
    this.autoReviewJournal.save(reworking);
    this.autoTerminalAnnounced.delete(reworking.targetId);
    const issues = extractBlockingIssues(answer, { includeP1: settings.rejectOnP1 });
    const prompt = buildAutoReviewReworkPrompt({
      round: state.round,
      maxRounds: settings.maxRounds,
      p0Count: review.p0Count,
      p1Count: review.p1Count,
      summary: review.summary,
      issues,
    });
    this.recordAutoAction('rework', reworking, {
      p0Count: review.p0Count,
      p1Count: review.p1Count,
      issueCount: issues.length,
      locations: issues.map((issue) => issue.location).filter(Boolean).slice(0, 10),
    });
    try {
      await this.say(reworking.ownerId, { target: reworking.targetId, text: prompt });
    } catch (error) {
      const failed: AutoReviewState = {
        ...reworking,
        status: 'inconclusive',
        lastVerdict: 'INCONCLUSIVE',
        updatedAt: new Date().toISOString(),
      };
      this.autoReviewJournal.save(failed);
      this.recordAutoAction('rework_failed', failed, {
        error: clip(error instanceof Error ? error.message : String(error), 300),
      });
      const gate = this.targetReworkGate(failed.targetId);
      if (!this.quietAutoReviewClosure(gate)) {
        this.queueAutoWake(failed.ownerId, {
          targetId: failed.targetId,
          kind: 'inconclusive',
          text: `自动打回失败，已停止自动收口：${clip(error instanceof Error ? error.message : String(error), 220)}`,
          at: failed.updatedAt,
        });
      }
    }
  }

  private async exhaustAutoReviewRounds(
    ownerId: string,
    state: AutoReviewState,
    maxRounds: number,
    summary?: string | null,
  ): Promise<void> {
    const next: AutoReviewState = {
      ...state,
      ownerId,
      maxRounds,
      status: 'exhausted',
      updatedAt: new Date().toISOString(),
    };
    this.autoReviewJournal.save(next);
    const review = this.reviewJournal.get(next.targetId);
    const residual = summary ?? review?.summary;
    this.recordAutoAction('exhausted', next, { p0Count: review?.p0Count ?? null, p1Count: review?.p1Count ?? null });
    this.queueAutoWake(ownerId, {
      targetId: next.targetId,
      kind: 'exhausted',
      text: `${autoReviewStatusLabel(next)}${residual ? `｜残留：${clip(residual.replace(/\s+/g, ' '), 220)}` : ''}。已停止自动打回，请主对话或人工介入。`,
      at: next.updatedAt,
    });
  }

  private recordAutoAction(action: string, state: AutoReviewState, extra: Record<string, unknown> = {}): void {
    try {
      this.manager.recordSupervisionAction(
        state.ownerId,
        this.manager.activeTurnId(state.ownerId),
        {
          action: `auto_review_${action}`,
          targetId: state.targetId,
          round: state.round,
          maxRounds: state.maxRounds,
          at: new Date().toISOString(),
          ...extra,
        },
      );
    } catch {
      // Audit failure must not roll back the persisted state transition.
    }
  }

  private scheduleAutoReview(targetId: string, delayMs = this.autoReviewDelayMs): void {
    if (this.closed || this.autoReviewTimers.has(targetId)) return;
    if (!this.autoReviewJournal.settings().enabled) return;
    const timer = setTimeout(() => {
      this.autoReviewTimers.delete(targetId);
      void this.maybeStartAutoReview(targetId).catch(() => undefined);
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.autoReviewTimers.set(targetId, timer);
  }

  private clearAutoReviewWake(ownerId: string, targetId: string): void {
    this.autoWakeReasons.get(ownerId)?.delete(targetId);
    if (this.autoWakeReasons.get(ownerId)?.size === 0) this.autoWakeReasons.delete(ownerId);
  }

  private queueAutoWake(ownerId: string, reason: AutoReviewWakeReason): void {
    if (this.closed) return;
    const pending = this.autoWakeReasons.get(ownerId) ?? new Map<string, AutoReviewWakeReason>();
    pending.set(reason.targetId, reason);
    this.autoWakeReasons.set(ownerId, pending);
    try {
      this.manager.notice(ownerId, clip(reason.text, 480));
    } catch {
      // The owner may have been archived; the durable branch state still carries the result.
    }
    const watch = this.watches()[ownerId];
    if (!watch || watch.exhausted || watch.mode !== 'watch') {
      void this.deliverAutoWake(ownerId).catch(() => undefined);
      return;
    }
    this.scheduleCoalescedCheck(ownerId, 150);
  }

  private async deliverAutoWake(ownerId: string): Promise<void> {
    const pending = this.autoWakeReasons.get(ownerId);
    if (!pending?.size || this.closed) return;
    const owner = this.store.getThread(ownerId);
    if (!owner || owner.archivedAt) {
      this.autoWakeReasons.delete(ownerId);
      return;
    }
    const reasons = [...pending.values()];
    pending.clear();
    this.autoWakeReasons.delete(ownerId);
    const needsHelp = reasons.some((reason) => reason.kind !== 'passed');
    const prompt = [
      '<calli-supervision-wake>',
      '自动盲审收口结果：',
      ...reasons.map((reason) => `- ${reason.text}`),
      needsHelp
        ? '请主对话立即接管：核对盲审报告与实际改动，决定人工返工、继续督办或向用户说明阻塞。自动打回已经熔断，不要再依赖自动复审。'
        : '请主对话核对测试证据与实际改动后决定是否 accept；通过盲审不等于自动验收。',
      '任何情况下都不要自动合并、push、部署或对外发送消息。',
      '</calli-supervision-wake>',
    ].join('\n');
    const label = needsHelp
      ? `自动盲审熔断 · ${reasons.length} 个分支待介入`
      : `自动盲审通过 · ${reasons.length} 个分支待验收`;
    try {
      await this.manager.startTurn(ownerId, {
        text: prompt,
        displayText: label,
        channel: { kind: 'supervise', count: reasons.length, mode: 'watch', label },
        queue: true,
        replaceKey: `auto-review-wake:${ownerId}`,
        lowPriority: true,
      });
      for (const reason of reasons) this.autoTerminalAnnounced.add(reason.targetId);
    } catch (error) {
      const restored = this.autoWakeReasons.get(ownerId) ?? new Map<string, AutoReviewWakeReason>();
      for (const reason of reasons) {
        if (!restored.has(reason.targetId)) restored.set(reason.targetId, reason);
      }
      this.autoWakeReasons.set(ownerId, restored);
      throw error;
    }
  }

  /** True while automatic review/rework owns the branch's convergence and the watch must not wake early. */
  autoReviewHoldsAcceptance(targetId: string): boolean {
    if (!this.autoReviewSettings().enabled) return false;
    const status = this.autoReviewJournal.get(targetId)?.status;
    if (status === 'reviewing' || status === 'reworking') return true;
    if (status === 'passed' || status === 'exhausted' || status === 'inconclusive') return false;
    // Before the durable reviewing state is written, a git snapshot/start is still in flight.
    return this.autoReviewTimers.has(targetId) || this.autoReviewStarting.has(targetId);
  }

  /** A terminal result already delivered to the owner is treated as settled to avoid a second wake. */
  private autoReviewAnnouncedSettled(targetId: string): boolean {
    if (!this.autoTerminalAnnounced.has(targetId)) return false;
    const status = this.autoReviewJournal.get(targetId)?.status;
    return status === 'passed' || status === 'exhausted' || status === 'inconclusive';
  }

  /** Periodic bounded timeout for reviewers that never emit a terminal event. */
  async expireStaleAutoReviews(now = Date.now()): Promise<void> {
    if (this.closed) return;
    for (const state of this.autoReviewJournal.list()) {
      if (state.status !== 'reviewing' || !this.autoReviewTimedOut(state, now)) continue;
      const gate = this.targetReworkGate(state.targetId);
      this.interruptAutoReview(
        state.targetId,
        `盲审超过 ${Math.round(this.autoReviewTimeoutMs / 60_000)} 分钟未返回结论`,
        {
          wake: !this.quietAutoReviewClosure(gate),
          action: 'timeout',
          cancelReviewer: true,
        },
      );
    }
  }

  /**
   * Startup reconciliation. A reviewing state without a journal/thread is an orphan and cannot be
   * allowed to hold acceptance; a residual reworking state either resumes with the next clean
   * review or converges to inconclusive. User-closed targets stay silent.
   */
  async recoverAutoReviews(): Promise<void> {
    if (this.closed) return;
    for (const state of this.autoReviewJournal.list()) {
      if (state.status !== 'reviewing' && state.status !== 'reworking') continue;
      if (!this.autoReviewSettings().enabled) {
        this.interruptAutoReview(state.targetId, '自动盲审处于关闭状态', {
          wake: false,
          action: 'recover_disabled',
          cancelReviewer: true,
        });
        continue;
      }

      const gate = this.targetReworkGate(state.targetId);
      if (gate !== 'ok') {
        this.interruptAutoReview(state.targetId, `重启恢复时目标分支不可继续（${gate}）`, {
          wake: !this.quietAutoReviewClosure(gate),
          action: `recover_${gate}`,
          cancelReviewer: true,
        });
        continue;
      }

      if (state.status === 'reworking') {
        if (this.manager.hasActiveTurn(state.targetId)) continue;
        if (this.store.getThread(state.targetId)?.status === 'running') {
          this.interruptAutoReview(state.targetId, '重启后分支仍标记运行中，但已没有本 hub 在途轮次', {
            wake: true,
            action: 'recover_stale_running',
          });
          continue;
        }
        await this.maybeStartAutoReview(state.targetId).catch(() => undefined);
        continue;
      }

      const record = this.reviewJournal.get(state.targetId);
      if (!record) {
        this.interruptAutoReview(state.targetId, '重启后找不到对应盲审记录', {
          wake: true,
          action: 'orphan_reviewing',
        });
        continue;
      }
      if (!this.store.getThread(record.reviewerThreadId)) {
        this.interruptAutoReview(state.targetId, '盲审分支已不存在', {
          wake: true,
          action: 'reviewer_missing',
          cancelReviewer: false,
        });
        continue;
      }
      let current = record;
      if (current.status === 'running') {
        current = this.settleReview(current);
        if (current.status === 'running') {
          if (this.autoReviewTimedOut(state)) {
            this.interruptAutoReview(state.targetId, '盲审超过时限仍未返回结论', {
              wake: true,
              action: 'timeout',
              cancelReviewer: true,
            });
          }
          continue;
        }
      }
      const answer = this.latestFinishedAnswer(current.reviewerThreadId)?.answer ?? null;
      await this.settleAutoReview(current, answer);
    }
  }

  /**
   * Starts a context-free drift check. The checker sees only the opening task, doneWhen, current
   * diff stat/file list and the latest thin result — never the owner's conversation history.
   */
  async startDriftCheck(owner: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const targetId = String(input.target ?? input.childId ?? '').trim();
    // Async functions run synchronously until their first await: reserve before git/agent I/O so
    // two concurrent HTTP/CLI starts cannot both spawn and overwrite each other's journal record.
    if (this.driftStarting.has(targetId)) {
      throw new HttpError(409, '该分支的防漂移检查正在启动，请勿重复触发');
    }
    this.driftStarting.add(targetId);
    try {
      return await this.startDriftCheckExclusive(owner, input, signal, targetId);
    } finally {
      this.driftStarting.delete(targetId);
    }
  }

  private async startDriftCheckExclusive(
    owner: string,
    input: Record<string, unknown>,
    signal: AbortSignal | undefined,
    targetId: string,
  ): Promise<Record<string, unknown>> {
    const { ownerThread, target } = this.assertCanSupervise(owner, targetId);
    if (this.isReadOnlyChecker(targetId)) {
      throw new HttpError(403, '只读检查分支不能再接受防漂移检查');
    }
    if (target.status === 'running' || this.manager.activeTurnId(targetId)) {
      throw new HttpError(409, '被检分支仍在运行；请等它结束后再做防漂移检查');
    }

    const existing = this.driftJournal.get(targetId);
    const settled = existing?.status === 'running' ? this.settleDrift(existing) : existing;
    if (settled?.status === 'running') {
      throw new HttpError(409, '该分支已有防漂移检查正在进行，请等待检查分支返回裁决');
    }

    const first = this.firstTaskForReview(target);
    const { agent, permission, model, effort } = await this.selectCheckerAgent(owner, ownerThread, target, input, { strictReadOnly: true });
    const snapshot = await collectGitReviewSnapshot(target.cwd, { mainDir: target.worktree?.of ?? null });
    const finished = this.latestFinishedAnswer(targetId);
    const thinResult = finished ? parseThinResult(finished.answer) : null;

    const prompt = buildDriftPrompt({
      targetId,
      targetTitle: target.title,
      targetCwd: target.cwd,
      task: first.task,
      doneWhen: first.doneWhen,
      diffStat: snapshot.diffStat,
      files: snapshot.files ?? [],
      thinResult,
      permissionGate: permission.gate,
    });

    const created = await this.spawn(owner, {
      text: prompt,
      agent,
      tag: DRIFT_FORK_TAG,
      worktree: false,
      ...(permission.permissionMode ? { permissionMode: permission.permissionMode } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    }, signal, { drift: true });

    const now = new Date().toISOString();
    const checkerThreadId = String(created.id);
    const previousCheckerIds = existing?.checkerThreadIds ?? [];
    const record: DriftMetadata = {
      status: 'running',
      verdict: null,
      score: null,
      summary: null,
      gaps: [],
      nextAction: null,
      checkerThreadId,
      ownerId: owner,
      targetId,
      checkedAt: now,
      updatedAt: now,
      permissionGate: permission.gate,
      autoApprove: false,
      checkerThreadIds: [...previousCheckerIds, checkerThreadId],
    };
    this.driftJournal.save(record);
    this.manager.notifyHandover(targetId);
    const current = this.settleDrift(record);
    return {
      action: 'drift',
      id: checkerThreadId,
      checkerThreadId,
      targetId,
      status: current.status,
      drift: current,
    };
  }

  /** Verifies that `targetId` belongs to `owner`'s local non-archived topic fork family. */
  private assertCanSupervise(owner: string, targetId: string) {
    const ownerThread = this.assertIsTopicSupervisor(owner);
    if (!targetId || typeof targetId !== 'string') throw new HttpError(400, 'target thread id is required');
    if (targetId === owner) throw new HttpError(403, 'a conversation cannot supervise itself');
    if (!this.manager.forkFamilyIds(owner).has(targetId)) {
      throw new HttpError(403, 'target thread is outside this topic fork family');
    }
    const target = this.store.getThread(targetId);
    if (!target) throw new HttpError(404, 'target thread not found');
    if (target.archivedAt) throw new HttpError(409, 'target thread is archived');
    if (!isTopicChild(target)) {
      throw new HttpError(403, '不能把话题主对话当作子分支来督办或干预');
    }
    if (target.forkKind === 'ask' && !target.supervised) {
      throw new HttpError(403, '划词追问会话默认不纳入督办；如需接管请在侧栏菜单中手动纳入督办');
    }
    const ownershipBlock = this.supervisionBlockReason(owner, ownerThread, target);
    if (ownershipBlock) throw new HttpError(403, ownershipBlock);
    return { ownerThread, target };
  }

  private emitAction(owner: string, data: Record<string, unknown>): void {
    const turnId = this.manager.activeTurnId(owner);
    this.manager.recordSupervisionAction(owner, turnId, data);
  }

  /** Answers a pending question, plan confirmation, or safe single-use approval on a family branch. */
  answer(owner: string, input: Record<string, unknown>): Record<string, unknown> {
    const targetId = String(input.target ?? '').trim();
    const { ownerThread, target } = this.assertCanSupervise(owner, targetId);
    if (this.isReadOnlyChecker(targetId)) {
      throw new HttpError(403, '盲审员没有主对话代答或自动放行通道；漂移检查员及其他只读检查分支同样如此，请由本人处理其权限请求');
    }
    const requestId = String(input.requestId ?? '').trim();
    if (!requestId) throw new HttpError(400, '--request-id is required');
    const reason = typeof input.reason === 'string' && input.reason.trim()
      ? clip(input.reason, 300)
      : '主对话按任务目标与推荐方案代答';
    const attribution: SupervisorAttribution = {
      kind: 'supervisor',
      threadId: owner,
      title: ownerThread.title,
      reason,
    };
    const now = new Date().toISOString();

    // 1. Pending native approval on target thread.
    const approval = this.manager.pendingApprovals(targetId).find((a) => a.approvalId === requestId);
    if (approval) {
      let option: ApprovalRequest['options'][number] | undefined;
      if (input.recommended === true) {
        option = pickSingleUseAllowOption(approval.options) as ApprovalRequest['options'][number] | undefined;
        if (!option) throw new HttpError(403, 'no single-use allow_once option is offered; ask the user');
      } else {
        const optionId = String(input.optionId ?? '').trim();
        if (!optionId) throw new HttpError(400, 'provide --option-id or --recommended');
        option = approval.options.find((o) => o.optionId === optionId || o.name === optionId);
        if (!option) throw new HttpError(400, `option ${optionId} is not offered by this approval request`);
      }

      if (option.kind === 'allow_always') {
        throw new HttpError(403, '主对话不能自动选 allow_always（永久放行），请选单次允许或交由用户拍板');
      }
      const allowed = option.kind.startsWith('allow') || (!option.kind.startsWith('reject') && /^(?:allow|accept)/i.test(option.optionId));
      if (allowed) {
        const risk = classifyApprovalRisk({ title: approval.title, toolCall: approval.toolCall }, { cwd: target.cwd });
        if (risk.risk === 'redline') {
          throw new HttpError(403, `该审批触及红线（${risk.reason ?? '高风险操作'}），不能自动同意，请停下询问用户`);
        }
      }

      const resolved = this.manager.resolveApproval(requestId, { optionId: option.optionId }, attribution);
      if (resolved) {
        this.setSupervised(targetId, true, owner);
        this.emitAction(owner, {
          action: 'answer',
          targetId,
          targetTitle: target.title,
          requestId,
          requestKind: 'approval',
          question: clip(approval.title, 240),
          picked: clip(option.name, 160),
          allowed,
          reason,
          at: now,
        });
      }
      return {
        action: 'answer',
        kind: 'approval',
        targetId,
        requestId,
        optionId: option.optionId,
        optionName: option.name,
        allowed,
        resolved,
        reason,
      };
    }

    // 2. Pending native question or plan confirmation on target thread.
    const pendingInput = this.manager.pendingInputs(targetId).find((i) => i.inputId === requestId);
    if (pendingInput) {
      if (pendingInput.request.id?.startsWith('dispatch-')) {
        throw new HttpError(403, '派发选择卡需由用户本人确认，不能代答');
      }
      let answers: Record<string, string[]>;
      let summaryParts: string[];

      if (input.recommended === true) {
        const picked = pickRecommendedAnswers(pendingInput.request);
        if ('error' in picked) throw new HttpError(picked.redline ? 403 : 400, picked.error);
        answers = picked.answers;
        summaryParts = picked.summary;
      } else if (input.answers && typeof input.answers === 'object' && !Array.isArray(input.answers)) {
        answers = input.answers as Record<string, string[]>;
        summaryParts = [];
        for (const q of pendingInput.request.questions) {
          const vals = Array.isArray(answers[q.id]) ? answers[q.id] : [];
          for (const val of vals) {
            const opt = q.options.find((o) => o.value === val || o.label === val);
            const label = opt?.label ?? val;
            const hit = classifyTextRedline(`${label} ${opt?.description ?? ''}`) ?? (
              !OPTION_DECLINE_PREFIX_RE.test(label) ? classifyTextRedline(q.question) : null
            );
            if (hit) {
              throw new HttpError(403, `选项「${label}」触及红线（${hit.label}），不能自动代选，请转交用户拍板`);
            }
          }
          const labels = vals.map((v) => q.options.find((o) => o.value === v)?.label ?? v);
          if (labels.length) summaryParts.push(`${q.header || clip(q.question, 40)}：${labels.join(' · ')}`);
        }
      } else if (typeof input.optionId === 'string' && input.optionId.trim()) {
        if (pendingInput.request.questions.length !== 1) {
          throw new HttpError(400, 'multi-question prompt requires --answers-file or --recommended');
        }
        const q = pendingInput.request.questions[0];
        const rawOpt = input.optionId.trim();
        const opt = q.options.find((o) => o.value === rawOpt || o.label === rawOpt);
        const value = opt ? opt.value : rawOpt;
        const label = opt?.label ?? rawOpt;
        const hit = classifyTextRedline(`${label} ${opt?.description ?? ''}`) ?? (
          !OPTION_DECLINE_PREFIX_RE.test(label) ? classifyTextRedline(q.question) : null
        );
        if (hit) {
          throw new HttpError(403, `选项「${label}」触及红线（${hit.label}），不能自动代选，请转交用户拍板`);
        }
        answers = { [q.id]: [value] };
        summaryParts = [`${q.header || clip(q.question, 40)}：${label}`];
      } else {
        throw new HttpError(400, 'provide --recommended, --option-id, or --answers-file');
      }

      const resolved = this.manager.inputs.answer(requestId, { answers }, false, attribution);
      const kind = pendingInput.request.kind ?? 'question';
      if (resolved) {
        this.setSupervised(targetId, true, owner);
        const questionText = pendingInput.request.questions[0]?.question || pendingInput.request.title || (kind === 'plan' ? '计划确认' : '问题');
        this.emitAction(owner, {
          action: 'answer',
          targetId,
          targetTitle: target.title,
          requestId,
          requestKind: kind,
          question: clip(questionText, 240),
          picked: clip(summaryParts.join('；') || '已提交选择', 240),
          allowed: true,
          reason,
          at: now,
        });
      }
      return {
        action: 'answer',
        kind,
        targetId,
        requestId,
        answers,
        picked: summaryParts.join('；'),
        resolved,
        reason,
      };
    }

    return {
      action: 'answer',
      targetId,
      requestId,
      resolved: false,
      reason: 'request is no longer pending (already answered or expired)',
    };
  }

  /** Sends a follow-up or steering instruction to a family branch, optionally interrupting its active turn first. */
  async say(owner: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const targetId = String(input.target ?? '').trim();
    const { ownerThread, target } = this.assertCanSupervise(owner, targetId);
    if (this.isReadOnlyChecker(targetId)) {
      throw new HttpError(403, '只读检查分支只输出裁决，不接受主对话推进、打回或其他指令');
    }
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) throw new HttpError(400, '--text-file with non-empty text is required');
    if (text.length > 16_000) throw new HttpError(400, 'instruction exceeds 16000 characters');

    const wantInterrupt = input.interrupt === true;
    let interrupted = false;
    if (wantInterrupt && this.manager.threadView(targetId).status === 'running') {
      await this.manager.cancelTurn(targetId);
      interrupted = true;
    }

    const prompt = `${text}\n\n由主对话「${ownerThread.title}」督办推进。只处理原任务范围，不推远端、不给别人发消息、不删除、不付款。停下时写清结果和 [进度] 状态。`;
    this.setSupervised(targetId, true, owner);
    // A human/main-conversation kickback takes over from a terminal automatic round. The durable
    // state stays terminal (no endless automatic retry), while normal watch verification resumes.
    this.autoTerminalAnnounced.delete(targetId);
    this.clearAutoReviewWake(owner, targetId);
    const userActive = this.isUserActive(targetId);
    const started = await this.manager.startTurn(targetId, {
      text: prompt,
      displayText: `主对话推进：${clip(text, 240)}`,
      queue: true,
      replaceKey: `supervision-say:${owner}`,
      lowPriority: true,
    });
    const now = new Date().toISOString();
    this.emitAction(owner, {
      action: 'say',
      targetId,
      targetTitle: target.title,
      interrupted,
      text: clip(text, 2000),
      at: now,
    });
    // Re-arm supervision if an earlier watch retired after a review wake and the owner pushed the branch back.
    this.noteDispatched(owner, text);
    return {
      action: 'say',
      targetId,
      targetTitle: target.title,
      interrupted,
      ...(userActive ? { userActive: true } : {}),
      ...started,
    };
  }

  /** Accepts a verified supervised branch, marking it done so it moves cleanly to the Done bucket. */
  async accept(owner: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const targetId = String(input.target ?? '').trim();
    const { target } = this.assertCanSupervise(owner, targetId);
    const note = typeof input.note === 'string' && input.note.trim() ? clip(input.note.trim(), 300) : null;
    await this.manager.updateThread(targetId, { done: true, supervised: true, supervisedBy: owner, unread: false });
    this.clearThreadFallbackTimers(targetId);
    this.pendingChildNotices.delete(targetId);
    this.autoTerminalAnnounced.delete(targetId);
    this.clearAutoReviewWake(owner, targetId);
    this.interruptAutoReview(targetId, '分支已由主对话验收，自动审查终止', {
      wake: false,
      action: 'accepted',
      cancelReviewer: true,
    });
    const now = new Date().toISOString();
    this.emitAction(owner, {
      action: 'accept',
      targetId,
      targetTitle: target.title,
      ...(note ? { note } : {}),
      at: now,
    });
    // Background only: acceptance never waits for the lightweight model. Smooth first-pass
    // branches return before any project resolution or model call inside the learner.
    void this.manager.projectLessons.learnFromAcceptance(owner, target, note).catch(() => undefined);
    return {
      action: 'accept',
      targetId,
      targetTitle: target.title,
      done: true,
      ...(note ? { note } : {}),
    };
  }

  /** Counts active child branches plus spawns that have not created their thread yet. */
  private assertBranchQuota(owner: string, swarm = false, rootId?: string): void {
    const listing = this.manager.forkFamilyList(owner);
    const activeBranches = listing.threads.filter((t) => !t.archived && !t.done && !t.remote && t.kind !== 'root'
      // A swarm batch can contain up to 12 tasks and several sequential batches. Its own scheduler
      // owns concurrency; idle finished branches must not consume the running-branch quota.
      && (!swarm || t.status === 'running')).length;
    const reserved = this.reservedBranchSlots.get(rootId ?? listing.rootId) ?? 0;
    if (activeBranches + reserved >= MAX_ACTIVE_TOPIC_BRANCHES) {
      throw new HttpError(409, `同话题活跃接力分支已达上限（${MAX_ACTIVE_TOPIC_BRANCHES}），请先归档或复用既有分支`);
    }
  }

  /** Reserves one slot without awaiting, so concurrent spawns cannot all pass the same count. */
  private reserveBranchSlot(ownerThread: ThreadRecord, swarm: boolean): () => void {
    const rootId = ownerThread.forkGroup || ownerThread.id;
    this.assertBranchQuota(ownerThread.id, swarm, rootId);
    this.reservedBranchSlots.set(rootId, (this.reservedBranchSlots.get(rootId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.reservedBranchSlots.get(rootId) ?? 1) - 1;
      if (count > 0) this.reservedBranchSlots.set(rootId, count);
      else this.reservedBranchSlots.delete(rootId);
    };
  }

  /** Spawns a new grouped sub-branch in the same topic so the main chat can delegate work cleanly. */
  async spawn(
    owner: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    opts: { review?: boolean; drift?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const ownerThread = this.assertIsTopicSupervisor(owner);
    const releaseSlot = this.reserveBranchSlot(ownerThread, input.swarm === true);
    try {
      return await this.spawnWithReservedSlot(ownerThread, input, signal, opts);
    } finally {
      releaseSlot();
    }
  }

  private async spawnWithReservedSlot(
    ownerThread: ThreadRecord,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    opts: { review?: boolean; drift?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const owner = ownerThread.id;
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) throw new HttpError(400, '--text-file (or --text) with non-empty task is required');
    if (text.length > 16_000) throw new HttpError(400, 'task exceeds 16000 characters');
    const doneWhen = parseDoneWhen(input.doneWhen);
    const checker = opts.review === true || opts.drift === true;
    // Swarm text already carries its own boundary and is length-validated by the dispatcher.
    const acceptance = doneWhen && input.swarm !== true
      ? `${text}\n\n验收要点：\n${doneWhen}\n完成后请逐条给出可核验的证据，并以 \`[进度] 待验收：...\` 结尾。`
      : text;
    const firstMessage = !checker && input.swarm !== true && !text.includes('<calli-result')
      ? `${acceptance}\n\n${THIN_RESULT_PROMPT}`
      : acceptance;
    const tag = typeof input.tag === 'string' && input.tag.trim() ? clip(input.tag.trim(), 40) : '接力';
    const branchName = typeof input.branchName === 'string' && input.branchName.trim() ? input.branchName.trim() : undefined;
    const forceChoose = input.choose === true;
    const requestedAgent = typeof input.agent === 'string' && input.agent.trim() ? input.agent.trim() : null;
    const requestedModel = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
    const requestedEffort = typeof input.effort === 'string' && input.effort.trim() ? input.effort.trim() : undefined;
    const rawPermission = typeof input.permissionMode === 'string' && input.permissionMode.trim() ? input.permissionMode.trim() : undefined;
    const requestedPermission = rawPermission ? (parseDispatchPermission(rawPermission) ?? undefined) : undefined;
    if (rawPermission && !requestedPermission) {
      throw new HttpError(400, `--permission must be one of ask, auto_edit, full_access`);
    }
    let worktree = input.worktree === true;
    const preferences = await this.manager.draftModelPreferences();
    const agents = await this.dispatchCandidates();
    let agent = forceChoose ? null : requestedAgent;
    let model: string | null | undefined = requestedModel;
    let effort: string | null | undefined = requestedEffort;
    let permissionMode: PermissionMode | undefined = requestedPermission;
    let remembered: DispatchDefault | null = null;
    let rememberedScope: 'thread' | 'global' | null = null;
    let leanedOnSavedModel = false;

    if (!agent) {
      const defaults = this.dispatchSettings();
      const policy = resolveDispatchPolicy(defaults, owner);
      const policyAvailable = Boolean(policy && agents.some((a) => a.id === policy.choice.agent));
      if (!forceChoose && policy && policyAvailable && (policy.direct || input.swarm === true)) {
        agent = policy.choice.agent;
        const pref = preferences[agent];
        if (requestedModel === undefined) {
          if (policy.choice.model) {
            model = policy.choice.model;
            effort = requestedEffort ?? policy.choice.effort ?? undefined;
            leanedOnSavedModel = true;
          } else if (pref?.model) {
            model = pref.model;
            effort = requestedEffort ?? pref.effort ?? undefined;
            leanedOnSavedModel = true;
          } else if (requestedEffort === undefined && policy.choice.effort) {
            effort = policy.choice.effort;
            leanedOnSavedModel = true;
          }
        }
    if (permissionMode === undefined && policy.choice.permissionMode && !checker) {
      permissionMode = policy.choice.permissionMode;
    }
        if (input.worktree === undefined && policy.choice.worktree) {
          worktree = true;
        }
        remembered = policy.choice;
        rememberedScope = policy.scope;
      } else if (input.swarm !== true && (forceChoose || agents.length > 1 || (policy && policyAvailable && !policy.direct))) {
        const defaultHint = policy && policyAvailable ? policy.choice : null;
        const initialWorktree = input.worktree === true || (input.worktree === undefined && Boolean(defaultHint?.worktree));
        const choice = await this.askDispatchTarget(owner, text, agents, preferences, defaultHint, initialWorktree, signal);
        if (signal?.aborted) throw new HttpError(409, '派发请求已中断');
        agent = choice.agent;
        worktree = choice.worktree;
        if (requestedModel === undefined) {
          if (choice.model !== undefined) {
            model = choice.model;
            if (choice.model !== null) leanedOnSavedModel = true;
          }
        }
        if (requestedEffort === undefined && requestedModel === undefined) {
          if (choice.effort !== undefined) {
            effort = choice.effort;
            if (choice.effort !== null) leanedOnSavedModel = true;
          }
        }
        if (permissionMode === undefined && choice.permissionMode) {
          permissionMode = choice.permissionMode;
        }
        if (choice.scope !== 'once') {
          const freshDefaults = this.dispatchSettings();
          const next = rememberDispatchDefault(freshDefaults, choice.scope, owner, {
            agent,
            model: requestedModel ?? choice.model ?? null,
            effort: requestedEffort ?? (requestedModel ? null : (choice.effort ?? null)),
            permissionMode: permissionMode ?? choice.permissionMode ?? null,
            ...(worktree ? { worktree: true } : {}),
          });
          this.store.saveHubSetting(DISPATCH_DEFAULTS_KEY, next);
          remembered = choice.scope === 'global' ? next.global : (next.threads[owner] ?? null);
          rememberedScope = choice.scope;
        }
      } else if (agents.length === 1) {
        agent = agents[0]!.id;
      } else {
        throw new HttpError(400, 'no available agent to dispatch to; specify --agent');
      }
    }

    if (requestedModel === undefined && model === undefined) {
      const preferred = preferences[agent];
      if (preferred?.model) {
        model = preferred.model;
        leanedOnSavedModel = true;
        if (requestedEffort === undefined && effort === undefined && preferred.effort) effort = preferred.effort;
      } else if (requestedEffort === undefined && effort === undefined && preferred?.effort && agent !== ownerThread.agent) {
        effort = preferred.effort;
        leanedOnSavedModel = true;
      }
    }

    const targetInfo = agents.find((a) => a.id === agent);
    if (permissionMode && targetInfo) {
      permissionMode = normalizeDispatchPermission(
        permissionMode,
        targetInfo.capabilities.permissionModes,
        targetInfo.capabilities.defaultPermissionMode,
      ) ?? undefined;
    }

    const runFork = (forkModel: string | null | undefined, forkEffort: string | null | undefined) =>
      this.manager.forkThread(owner, {
        grouped: true,
        lightweight: true,
        forkKind: 'fork',
        forkTag: tag,
        supervised: true,
        supervisedBy: owner,
        ...(input.swarm === true ? { swarm: true, awaitStart: true } : {}),
        ...(branchName ? { branchName } : {}),
        agent: agent!,
        ...(forkModel !== undefined ? { model: forkModel } : {}),
        ...(forkEffort !== undefined ? { effort: forkEffort } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(worktree ? { worktree: true } : {}),
        firstMessage,
        ...(!checker && input.swarm !== true ? { firstMessageDisplay: acceptance } : {}),
        ...(checker ? { review: true } : {}),
        recordBranchOn: owner,
        recordBranchTurnId: this.manager.activeTurnId(owner),
      });

    const created = await runFork(model, effort).catch((err) => {
      // A remembered or draft model/effort that the provider later retired must never block dispatch.
      if (leanedOnSavedModel && err instanceof HttpError && err.status === 400) {
        return runFork(requestedModel, requestedEffort);
      }
      throw err;
    });
    if (doneWhen) this.setCriterion(created.id, doneWhen);
    // A checker reports once and is not steered by the ordinary branch watch loop.
    if (!checker) this.noteDispatched(owner, text);
    return {
      action: 'spawn',
      id: created.id,
      title: created.title,
      tag: created.forkTag ?? null,
      ...(doneWhen ? { doneWhen } : {}),
      agent: created.agent,
      model: created.model,
      effort: created.effort,
      permissionMode: created.permissionMode,
      worktree: created.worktree?.branch ?? null,
      status: created.status,
      ...(remembered ? { dispatchDefault: { scope: rememberedScope, agent: remembered.agent } } : {}),
    };
  }

  /** Available instances a dispatch card can offer. */
  private async dispatchCandidates(source?: AgentInfo[]): Promise<AgentInfo[]> {
    const agents = source ?? await this.manager.listAgents();
    const visible = agents.filter(a => a.available && !a.hidden);
    return visible.length ? visible : agents.filter(a => a.available);
  }

  /**
   * Asks the person through a single LoopX-style dispatch card (backed by the ordinary input
   * protocol) which Agent / model / effort / permission / worktree to use and whether to remember
   * it for subsequent dispatches. Cancels cleanly if the CLI connection drops before response.
   */
  private async askDispatchTarget(
    owner: string,
    text: string,
    agents: AgentInfo[],
    preferences: Awaited<ReturnType<ThreadManager['draftModelPreferences']>>,
    defaultHint: DispatchDefault | null,
    defaultWorktree: boolean,
    signal?: AbortSignal,
  ): Promise<{
    agent: string;
    model: string | null | undefined;
    effort: string | null | undefined;
    permissionMode: DispatchPermissionMode | null;
    worktree: boolean;
    scope: 'thread' | 'global' | 'once';
  }> {
    if (!agents.length) throw new HttpError(400, 'no available agent to dispatch to; specify --agent');
    if (signal?.aborted) throw new HttpError(409, '派发请求已中断');
    const orderedAgents = defaultHint && agents.some((a) => a.id === defaultHint.agent)
      ? [agents.find((a) => a.id === defaultHint.agent)!, ...agents.filter((a) => a.id !== defaultHint.agent)]
      : agents;

    const agentDefaults: DispatchPromptData['agentDefaults'] = {};
    for (const a of orderedAgents) {
      const useHint = defaultHint?.agent === a.id;
      const pref = preferences[a.id];
      const model = useHint ? (defaultHint!.model ?? pref?.model ?? null) : (pref?.model ?? null);
      const effort = useHint
        ? (defaultHint!.effort ?? (defaultHint!.model ? null : pref?.effort ?? null))
        : (pref?.effort ?? null);
      const permissionMode = useHint && defaultHint!.permissionMode
        ? normalizeDispatchPermission(
            defaultHint!.permissionMode,
            a.capabilities.permissionModes,
            a.capabilities.defaultPermissionMode,
          )
        : null;
      agentDefaults[a.id] = { model, effort, permissionMode };
    }

    const firstAgent = orderedAgents[0]!;
    const firstDefaults = agentDefaults[firstAgent.id]!;
    const dispatch: DispatchPromptData = {
      task: clip(text, 500),
      defaultAgent: firstAgent.id,
      defaultModel: firstDefaults.model,
      defaultEffort: firstDefaults.effort,
      defaultPermission: firstDefaults.permissionMode,
      defaultWorktree,
      agentDefaults,
    };

    const options = orderedAgents.map((a) => {
      const d = agentDefaults[a.id]!;
      const detail = [d.model, d.effort].filter(Boolean).join(' · ');
      const suffix = defaultHint?.agent === a.id ? '（当前默认）' : '';
      return {
        value: a.id,
        label: `${a.label}${a.id === a.label ? '' : ` (${a.id})`}${detail ? ` · ${detail}` : ''}${suffix}`,
      };
    });
    const turnId = this.manager.activeTurnId(owner) ?? randomUUID();
    const dispatchId = `dispatch-${randomUUID()}`;
    const onAbort = () => this.manager.inputs.cancel(owner, dispatchId, true);
    signal?.addEventListener('abort', onAbort, { once: true });
    let answer;
    try {
      answer = await this.manager.inputs.request(owner, turnId, {
        id: dispatchId,
        title: `派发任务：${clip(text, 120)}`,
        kind: 'question',
        dispatch,
        questions: [
          { id: 'agent', header: '执行实例', question: `${clip(text, 500)}\n\n选择这次派发的 Agent`, required: true, options },
          {
            id: 'remember', header: '默认配置', question: '以后未指定 Agent 时怎么派发？', required: true,
            options: [
              { value: 'thread', label: '本会话直接使用该配置（推荐）' },
              { value: 'global', label: '所有会话直接使用该配置' },
              { value: 'once', label: '只这一次，不记住' },
            ],
          },
          { id: 'model', header: '模型', question: '模型', freeText: true, required: false, options: [] },
          { id: 'effort', header: '思考档', question: '思考档', freeText: true, required: false, options: [] },
          { id: 'permission', header: '执行权限', question: '执行权限', freeText: true, required: false, options: [] },
          { id: 'worktree', header: '工作区', question: '独立 worktree', freeText: true, required: false, options: [] },
        ],
      });
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted) throw new HttpError(409, '派发请求已中断');
    if ('cancelled' in answer) throw new HttpError(409, '已取消派发');
    const agent = answer.answers.agent?.[0] ?? '';
    const agentInfo = agents.find((a) => a.id === agent);
    if (!agentInfo) throw new HttpError(400, '选择的 Agent 不可用');
    const scopeValue = answer.answers.remember?.[0] ?? 'once';
    if (!['thread', 'global', 'once'].includes(scopeValue)) throw new HttpError(400, '无效的默认配置范围');

    const fallback = agentDefaults[agent] ?? { model: null, effort: null, permissionMode: null };
    const rawModel = answer.answers.model?.[0];
    const model = rawModel !== undefined ? (rawModel === '__default__' ? null : rawModel) : fallback.model;
    const rawEffort = answer.answers.effort?.[0];
    const effort = rawEffort !== undefined
      ? (rawEffort === '__default__' ? null : rawEffort)
      : (rawModel !== undefined && model !== fallback.model ? null : fallback.effort);
    const rawPerm = answer.answers.permission?.[0];
    const permissionMode = rawPerm !== undefined
      ? (rawPerm === '__default__' ? null : parseDispatchPermission(rawPerm))
      : fallback.permissionMode;
    const rawWorktree = answer.answers.worktree?.[0];
    const worktree = rawWorktree === 'true' ? true : rawWorktree === 'false' ? false : defaultWorktree;

    return {
      agent,
      model,
      effort,
      permissionMode,
      worktree,
      scope: scopeValue as 'thread' | 'global' | 'once',
    };
  }

  /**
   * Arms event-driven supervision for a newly dispatched branch. Existing watches keep their
   * cadence and attempt budget; only the first dispatch on a conversation creates one.
   */
  noteDispatched(owner: string, task: string): void {
    try {
      const current = this.watches()[owner];
      if (current && !current.exhausted) return;
      this.watch(owner, {
        mode: 'on',
        maxAttempts: MAX_ATTEMPTS_CAP,
        goal: `跟进刚派发的任务：${clip(task, 80)}`,
      });
      // The child may already have asked before the watch record existed.
      this.scheduleFastAutoAnswer(owner);
      this.scheduleCoalescedCheck(owner);
    } catch {
      // Supervision is an enhancement; it must never fail the dispatch itself.
    }
  }

  /**
   * Takes over a stuck, errored, or idle sibling branch by launching a lightweight continuation
   * branch from it (carrying its 0-token paired Q&A anchor) and optionally switching agent/model.
   */
  async takeover(owner: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const targetId = String(input.target ?? '').trim();
    const { ownerThread, target } = this.assertCanSupervise(owner, targetId);
    this.assertBranchQuota(owner, false, ownerThread.forkGroup || ownerThread.id);
    const rawText = typeof input.text === 'string' ? input.text.trim() : '';
    if (rawText.length > 16_000) throw new HttpError(400, 'instruction exceeds 16000 characters');
    const text = rawText || '接手上一分支未完成的工作并继续推进，先核对现状再补齐验证。';
    const doneWhen = parseDoneWhen(input.doneWhen) ?? this.criterion(targetId);
    const firstMessage = doneWhen
      ? `${text}\n\n验收要点：\n${doneWhen}\n完成后请逐条给出可核验的证据，并以 \`[进度] 待验收：...\` 结尾。`
      : text;

    let interrupted = false;
    if (this.manager.threadView(targetId).status === 'running') {
      if (input.interrupt !== true) {
        throw new HttpError(409, '目标分支仍在运行中；如需先打断再接手，请加 --interrupt');
      }
      await this.manager.cancelTurn(targetId);
      interrupted = true;
    }

    const tag = typeof input.tag === 'string' && input.tag.trim()
      ? clip(input.tag.trim(), 40)
      : (target.forkTag || '接手');
    const agent = typeof input.agent === 'string' && input.agent.trim() ? input.agent.trim() : undefined;
    const requestedModel = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
    const requestedEffort = typeof input.effort === 'string' && input.effort.trim() ? input.effort.trim() : undefined;
    const rawPermission = typeof input.permissionMode === 'string' && input.permissionMode.trim() ? input.permissionMode.trim() : undefined;
    const requestedPermission = rawPermission ? parseDispatchPermission(rawPermission) : undefined;
    if (rawPermission && !requestedPermission) {
      throw new HttpError(400, `--permission must be one of ask, auto_edit, full_access`);
    }
    const worktree = input.worktree === true;
    const branchName = typeof input.branchName === 'string' && input.branchName.trim() ? input.branchName.trim() : undefined;
    let model = requestedModel;
    let effort = requestedEffort;
    let leaned = false;
    if (agent && model === undefined) {
      const pref = (await this.manager.draftModelPreferences())[agent];
      if (pref?.model) {
        model = pref.model;
        leaned = true;
        if (effort === undefined && pref.effort) effort = pref.effort;
      }
    }

    const runFork = (forkModel: string | undefined, forkEffort: string | undefined) =>
      this.manager.forkThread(targetId, {
        grouped: true,
        lightweight: true,
        continueFromSource: true,
        forkKind: 'handoff',
        forkTag: tag,
        supervised: true,
        supervisedBy: owner,
        ...(branchName ? { branchName } : {}),
        ...(agent ? { agent } : {}),
        ...(forkModel !== undefined ? { model: forkModel } : {}),
        ...(forkEffort !== undefined ? { effort: forkEffort } : {}),
        ...(requestedPermission ? { permissionMode: requestedPermission } : {}),
        ...(worktree ? { worktree: true } : {}),
        firstMessage,
        recordBranchOn: owner,
        recordBranchTurnId: this.manager.activeTurnId(owner),
      });

    const created = await runFork(model, effort).catch((err) => {
      if (leaned && err instanceof HttpError && err.status === 400) return runFork(requestedModel, requestedEffort);
      throw err;
    });
    if (doneWhen) this.setCriterion(created.id, doneWhen);
    // Transfer active supervision cleanly from the superseded branch to its successor.
    this.setSupervised(targetId, false);
    this.noteDispatched(owner, text);
    return {
      action: 'takeover',
      fromId: targetId,
      fromTitle: target.title,
      id: created.id,
      title: created.title,
      tag: created.forkTag ?? null,
      ...(doneWhen ? { doneWhen } : {}),
      agent: created.agent,
      model: created.model,
      effort: created.effort,
      permissionMode: created.permissionMode,
      worktree: created.worktree?.branch ?? null,
      interrupted,
      status: created.status,
    };
  }

  /** Stops a running family branch cleanly. */
  async stop(owner: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const targetId = String(input.target ?? '').trim();
    const { target } = this.assertCanSupervise(owner, targetId);
    await this.manager.cancelTurn(targetId);
    const now = new Date().toISOString();
    this.emitAction(owner, {
      action: 'stop',
      targetId,
      targetTitle: target.title,
      at: now,
    });
    return { action: 'stop', targetId, targetTitle: target.title, stopped: true };
  }

  /** Marks a background supervision turn as silent (folded into a compact row) or user-visible. */
  finish(owner: string, input: Record<string, unknown>): Record<string, unknown> {
    if (owner === 'operator') throw new HttpError(403, 'supervision commands require thread-scoped credentials');
    this.manager.getThread(owner);
    const visibility = input.visibility === 'silent' || input.visibility === 'user' ? input.visibility : null;
    if (!visibility) throw new HttpError(400, '--visibility must be silent or user');
    const summary = typeof input.summary === 'string' && input.summary.trim() ? clip(input.summary, 400) : '';
    if (!summary) throw new HttpError(400, '--summary is required');
    const now = new Date().toISOString();
    const turnId = this.manager.activeTurnId(owner);
    if (visibility === 'silent') {
      if (turnId) this.manager.quiet(owner);
    } else {
      this.manager.unquiet(owner);
    }
    this.emitAction(owner, {
      action: 'finish',
      visibility,
      summary,
      at: now,
    });
    let pushed: PushRecord | null = null;
    if (visibility === 'user' && !isPureWorkerBranch(this.store.getThread(owner)) && !this.wasSupervisorPushed(owner, turnId)) {
      const listing = this.enrichRelated(owner, this.manager.forkFamilyList(owner));
      const counts = this.summarizeFamily(owner, listing.threads);
      const kind = counts.needsYou > 0 ? 'needs_user' : 'summary';
      this.noteSupervisorPushed(owner, turnId);
      pushed = this.push?.sendTopicSupervision({
        key: `topic-finish:${owner}:${turnId ?? now}`,
        threadId: owner,
        kind,
        summary,
      }) ?? null;
    }
    return { action: 'finish', visibility, summary, ...(pushed ? { pushed: pushed.result !== 'dropped' } : {}) };
  }

  /** Enables, disables, or inspects continuous event-driven / recurring loop supervision for `owner`. */
  watch(owner: string, input: Record<string, unknown>, opts: { emitTimeline?: boolean } = {}): Record<string, unknown> {
    if (owner === 'operator') throw new HttpError(403, 'supervision commands require thread-scoped credentials');
    this.manager.getThread(owner);
    const mode = String(input.mode ?? 'status').trim();
    if (!['on', 'off', 'status'].includes(mode)) throw new HttpError(400, 'watch mode must be on, off, or status');

    if (mode === 'status') {
      const listing = this.enrichRelated(owner, this.manager.forkFamilyList(owner));
      const counts = this.summarizeFamily(owner, listing.threads);
      return { watch: this.view(owner), counts };
    }

    if (mode === 'off') {
      const stopped = this.disableWatch(owner, opts.emitTimeline !== false);
      return { watch: null, stopped };
    }

    this.assertIsTopicSupervisor(owner);

    let intervalMinutes: number | null = null;
    if (input.intervalMinutes !== undefined && input.intervalMinutes !== null && input.intervalMinutes !== '') {
      const n = Number(input.intervalMinutes);
      if (!Number.isInteger(n) || n < MIN_INTERVAL_MINUTES || n > MAX_INTERVAL_MINUTES) {
        throw new HttpError(400, `--interval must be an integer between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES} minutes`);
      }
      intervalMinutes = n;
    }

    let maxAttempts = DEFAULT_MAX_ATTEMPTS;
    if (input.maxAttempts !== undefined && input.maxAttempts !== null && input.maxAttempts !== '') {
      const n = Number(input.maxAttempts);
      if (!Number.isInteger(n) || n < 1 || n > MAX_ATTEMPTS_CAP) {
        throw new HttpError(400, `--max must be an integer between 1 and ${MAX_ATTEMPTS_CAP}`);
      }
      maxAttempts = n;
    }

    const goal = typeof input.goal === 'string' && input.goal.trim() ? clip(input.goal, 500) : null;
    const now = new Date();
    const nowIso = now.toISOString();
    const nextAt = intervalMinutes ? new Date(now.getTime() + intervalMinutes * this.minuteMs).toISOString() : null;
    const record: TopicWatchRecord = {
      ownerId: owner,
      mode: intervalMinutes ? 'loop' : 'watch',
      intervalMinutes,
      goal,
      maxAttempts,
      attempts: 0,
      nextAt,
      lastFingerprint: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const watches = this.watches();
    watches[owner] = record;
    this.saveWatches(watches);
    if (opts.emitTimeline !== false) {
      this.emitAction(owner, {
        action: 'watch',
        active: true,
        mode: record.mode,
        intervalMinutes: record.intervalMinutes,
        goal: record.goal,
        nextAt: record.nextAt,
        maxAttempts: record.maxAttempts,
        at: nowIso,
      });
    }
    this.manager.notifyHandover(owner);
    return { watch: this.view(owner) };
  }

  /** Stops and deletes the supervision watch for `owner` (used by CLI, HTTP DELETE, and UI stop button). */
  disableWatch(owner: string, emitTimeline = false): boolean {
    const pendingTimer = this.coalesceTimers.get(owner);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.coalesceTimers.delete(owner);
    }
    const fastTimer = this.fastTimers.get(owner);
    if (fastTimer) {
      clearTimeout(fastTimer);
      this.fastTimers.delete(owner);
    }
    const watches = this.watches();
    if (!watches[owner]) return false;
    delete watches[owner];
    this.saveWatches(watches);
    if (emitTimeline) {
      this.emitAction(owner, {
        action: 'watch',
        active: false,
        at: new Date().toISOString(),
      });
    }
    this.manager.notifyHandover(owner);
    return true;
  }

  private summarizeFamily(ownerId: string, items: EnrichedRelatedThreadItem[]) {
    let needsYou = 0;
    let working = 0;
    let done = 0;
    for (const item of items) {
      if (item.archived || item.remote || !item.supervised || !item.canSupervise) continue;
      if (item.supervisedBy !== ownerId) continue;
      if (item.reviewTargetId) continue;
      if (item.done) { done++; continue; }
      if (item.waiting || item.lastError || item.progress?.stage === 'blocked') needsYou++;
      else if (item.status === 'running') working++;
      else if (item.progress?.stage === 'review') done++;
      else working++;
    }
    return { needsYou, working, done, total: needsYou + working + done };
  }

  private maybePushSupervisorTurnSummary(event: StoredEvent): void {
    if (!event.threadId || !event.turnId || !this.push) return;
    if (event.data.stopReason === 'cancelled' || event.data.imported || event.data.fromTerminal || event.data.quiet === true) return;
    const owner = this.store.getThread(event.threadId);
    if (!owner || owner.archivedAt || isPureWorkerBranch(owner)) return;
    if (this.wasSupervisorPushed(owner.id, event.turnId)) return;

    const turnEvents = this.store.listTurnEvents(owner.id, event.turnId);
    const started = turnEvents.find((e) => e.type === 'turn.started');
    const channel = started?.data.channel as { kind?: unknown } | undefined;
    if (channel?.kind !== 'supervise') return;
    if (turnEvents.some((e) => e.type === 'agent.notice')) {
      this.noteSupervisorPushed(owner.id, event.turnId);
      return;
    }

    let lastFinishVisibility: string | null = null;
    let kickedBack = false;
    let acceptedInTurn = false;
    for (const ev of turnEvents) {
      if (ev.type !== 'supervision.action') continue;
      if (ev.data.action === 'finish' && typeof ev.data.visibility === 'string') {
        lastFinishVisibility = ev.data.visibility;
      } else if (ev.data.action === 'say' || ev.data.action === 'spawn' || ev.data.action === 'takeover') {
        kickedBack = true;
      } else if (ev.data.action === 'accept') {
        acceptedInTurn = true;
      }
    }
    if (lastFinishVisibility === 'silent') return;

    const listing = this.enrichRelated(owner.id, this.manager.forkFamilyList(owner.id));
    const counts = this.summarizeFamily(owner.id, listing.threads);
    const needsUser = counts.needsYou > 0;
    if (kickedBack && !needsUser) return;
    const watch = this.watches()[owner.id];
    const watchActive = Boolean(watch && !watch.exhausted);
    const settledSummary = !watchActive && counts.working === 0 && (counts.total > 0 || acceptedInTurn);
    if (!needsUser && !settledSummary) return;

    const reply = this.store.finalTurnAnswer(owner.id, event.turnId);
    const summary = reply
      ? clip(reply.replace(/\s+/g, ' '), 360)
      : (needsUser ? '受督办子分支需要你拍板，请回主对话处理' : '受督办子分支已完成核验汇总，请查看');
    this.noteSupervisorPushed(owner.id, event.turnId);
    this.push.sendTopicSupervision({
      key: `topic-turn:${owner.id}:${event.turnId}`,
      threadId: owner.id,
      kind: needsUser ? 'needs_user' : 'summary',
      summary,
    });
  }

  private onEvent(event: StoredEvent): void {
    if (this.closed) return;
    if (event.type === 'thread.updated' && event.data.archivedAt) {
      this.setCriterion(event.threadId, null);
      this.clearThreadFallbackTimers(event.threadId);
      this.clearOwnerFallbackTimers(event.threadId);
      this.interruptAutoReview(event.threadId, '分支已归档，自动审查终止', {
        wake: false,
        action: 'archived',
        cancelReviewer: true,
      });
      const autoTimer = this.autoReviewTimers.get(event.threadId);
      if (autoTimer) clearTimeout(autoTimer);
      this.autoReviewTimers.delete(event.threadId);
      this.autoTerminalAnnounced.delete(event.threadId);
      this.pendingChildNotices.delete(event.threadId);
      if (this.watches()[event.threadId]) this.disableWatch(event.threadId, false);
      return;
    }
    if (event.type === 'thread.updated' && event.data.supervised === false) {
      this.clearThreadFallbackTimers(event.threadId);
      this.pendingChildNotices.delete(event.threadId);
      this.interruptAutoReview(event.threadId, '分支已取消督办，自动审查终止', {
        wake: false,
        action: 'supervision_off',
        cancelReviewer: true,
      });
      return;
    }
    if (event.type === 'turn.done' || event.type === 'turn.error') {
      this.settleReviewEvent(event);
      this.settleDriftEvent(event);
      if (event.type === 'turn.done') this.maybePushSupervisorTurnSummary(event);
    }
    if (!['input.request', 'approval.request', 'turn.done', 'turn.error', 'agent.notice'].includes(event.type)) return;

    const eventThread = this.store.getThread(event.threadId);
    // Checker threads are read-only one-shot jobs: never auto-answer ordinary questions, nudge or
    // summarize them as implementation branches. Their native approvals go through the dedicated
    // strict read-only gate instead of the owner-supervised auto-approval channel.
    if (this.isReadOnlyChecker(event.threadId)) {
      if (event.type === 'approval.request') this.handleReadOnlyCheckerApproval(event.threadId, event);
      return;
    }
    if (event.type === 'turn.error'
      || (event.type === 'turn.done' && event.data.stopReason === 'cancelled')) {
      const autoState = this.autoReviewJournal.get(event.threadId);
      if (autoState?.status === 'reworking') {
        const detail = event.type === 'turn.error'
          ? `返工分支出错：${typeof event.data.message === 'string' ? clip(event.data.message, 180) : 'turn error'}`
          : '返工分支被取消';
        this.interruptAutoReview(event.threadId, detail, {
          wake: true,
          action: event.type === 'turn.error' ? 'rework_error' : 'rework_cancelled',
        });
      }
    }
    if (event.type === 'turn.done' && event.data.stopReason !== 'cancelled'
      && eventThread?.supervised && isTopicChild(eventThread)) {
      this.scheduleAutoReview(event.threadId);
    }
    if (event.type === 'agent.notice' && eventThread?.supervised && isTopicChild(eventThread)) {
      const noticeText = typeof event.data.text === 'string' ? clip(event.data.text, 200) : '';
      if (noticeText) this.pendingChildNotices.set(event.threadId, { seq: event.seq, text: noticeText });
    }

    const watches = this.watches();
    const activeOwners = Object.values(watches).filter((w) => !w.exhausted);
    if (!activeOwners.length) return;

    const isChildRequest = event.type === 'input.request' || event.type === 'approval.request';
    const eventOwnerId = eventThread?.supervised ? this.effectiveSupervisorId(eventThread) : null;
    for (const watch of activeOwners) {
      const ownerThread = this.store.getThread(watch.ownerId);
      if (!ownerThread || ownerThread.archivedAt || isPureWorkerBranch(ownerThread)) {
        this.disableWatch(watch.ownerId, false);
        continue;
      }
      if (event.threadId === watch.ownerId) {
        // A child request may have arrived while the owner was busy. Re-check when its turn ends
        // (even if cancelled) so an event-only watch wakes once the owner becomes idle.
        if (event.type === 'turn.done' || event.type === 'turn.error') this.scheduleCoalescedCheck(watch.ownerId);
        continue;
      }
      if (event.type === 'turn.done' && event.data.stopReason === 'cancelled') continue;
      if (!eventThread?.supervised) continue;
      // Only the branch's actual owner may be woken; parallel handoffs in the same topic stay quiet.
      if (!eventOwnerId || eventOwnerId !== watch.ownerId) continue;
      if (isChildRequest) this.scheduleFastAutoAnswer(watch.ownerId);
      this.scheduleCoalescedCheck(watch.ownerId);
    }
  }

  /**
   * Resolves one checker approval outside the ordinary supervisor channel. Read-only commands use
   * a single-use allow option; explicit writes are rejected once; ambiguous requests stay pending.
   * This never consults ReviewMetadata.autoApprove and never selects allow_always.
   */
  handleReadOnlyCheckerApproval(threadId: string, event?: StoredEvent): void {
    if (this.closed) return;
    const thread = this.store.getThread(threadId);
    if (!thread || thread.archivedAt) return;
    const review = this.reviewJournal.findByReviewer(threadId);
    const drift = this.driftJournal.findByChecker(threadId);
    const ownerId = review?.ownerId
      ?? drift?.ownerId
      ?? this.effectiveSupervisorId(thread)
      ?? thread.forkedFrom
      ?? thread.forkGroup
      ?? threadId;
    const ownerTitle = this.store.getThread(ownerId)?.title ?? '只读检查';
    const eventApprovalId = event?.type === 'approval.request'
      ? String(event.data.approvalId ?? '')
      : '';

    for (const approval of this.manager.pendingApprovals(threadId)) {
      if (eventApprovalId && approval.approvalId !== eventApprovalId) continue;
      let verdict;
      try {
        verdict = classifyReadOnlyCheckerApproval(
          { title: approval.title, toolCall: approval.toolCall },
          { cwd: thread.cwd },
        );
      } catch {
        continue;
      }
      if (verdict.decision === 'ask_human') continue;

      let option: ApprovalRequest['options'][number] | undefined;
      let reason: string;
      if (verdict.decision === 'allow_readonly') {
        option = approval.options.find((candidate) => candidate.kind === 'allow_once') as ApprovalRequest['options'][number] | undefined;
        if (!option) continue;
        reason = `只读检查自动放行：${verdict.reason}`;
      } else {
        option = approval.options.find((candidate) => candidate.kind === 'reject_once') as ApprovalRequest['options'][number] | undefined;
        if (!option) continue;
        reason = `只读检查自动拦截：${verdict.reason}`;
      }

      const attribution: SupervisorAttribution = {
        kind: 'supervisor',
        threadId: ownerId,
        title: ownerTitle,
        reason: clip(reason, 300),
      };
      try {
        this.manager.resolveApproval(approval.approvalId, { optionId: option.optionId }, attribution);
      } catch {
        // A concurrent human answer or a vanished approval wins; never retry with another option.
      }
    }
  }

  /** Startup/tick reconciliation for approvals whose request event was missed or replayed. */
  recoverReadOnlyCheckerApprovals(): void {
    if (this.closed) return;
    for (const thread of this.store.listThreads()) {
      if (!this.manager.pendingApprovals(thread.id).length) continue;
      if (!this.isReadOnlyChecker(thread.id)) continue;
      this.handleReadOnlyCheckerApproval(thread.id);
    }
  }

  private scheduleFastAutoAnswer(ownerId: string): void {
    if (this.closed || this.fastTimers.has(ownerId)) return;
    const delay = Math.min(this.coalesceMs, 150);
    const timer = setTimeout(() => {
      this.fastTimers.delete(ownerId);
      const watch = this.watches()[ownerId];
      if (!watch || watch.exhausted) return;
      this.autoAnswerSafeRequests(ownerId);
    }, delay);
    timer.unref?.();
    this.fastTimers.set(ownerId, timer);
  }

  private scheduleCoalescedCheck(ownerId: string, delayMs = this.coalesceMs): void {
    if (this.closed || this.coalesceTimers.has(ownerId)) return;
    const timer = setTimeout(() => {
      this.coalesceTimers.delete(ownerId);
      void this.checkWatch(ownerId, 'event').catch(() => undefined);
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.coalesceTimers.set(ownerId, timer);
  }

  /** Public for deterministic testing: runs due recurring loop watches once. */
  async tick(): Promise<void> {
    if (this.closed) return;
    this.recoverReadOnlyCheckerApprovals();
    const now = Date.now();
    await this.expireStaleAutoReviews(now);
    for (const watch of Object.values(this.watches())) {
      if (watch.exhausted) continue;
      if (now - Date.parse(watch.createdAt) > MAX_AGE_MS) {
        this.disableWatch(watch.ownerId, false);
        continue;
      }
      if (watch.nextAt && Date.parse(watch.nextAt) <= now) {
        await this.checkWatch(watch.ownerId, 'loop');
      }
    }
  }

  /**
   * Resolves the requests that need no model judgment: recommended/optional questions, plan
   * confirmations with a safe default, and non-redline local-dev single-use approvals.
   * Ambiguous choices, unknown external tools, and red lines stay pending for the owner agent
   * (and ultimately the person).
   */
  private autoAnswerSafeRequests(ownerId: string): void {
    if (!this.dispatchSettings().autoApprove) return;
    const owner = this.store.getThread(ownerId);
    if (!owner || owner.archivedAt || isPureWorkerBranch(owner)) return;
    const listing = this.enrichRelated(ownerId, this.manager.forkFamilyList(ownerId));
    for (const branch of listing.threads) {
      if (!branch.canSupervise || !branch.supervised || branch.supervisedBy !== ownerId || branch.archived || branch.remote) continue;
      if (branch.reviewTargetId) continue;
      const cwd = this.store.getThread(branch.id)?.cwd;
      for (const request of branch.pending) {
        try {
          if (request.kind === 'approval') {
            const rawApproval = this.manager.pendingApprovals(branch.id).find((a) => a.approvalId === request.requestId);
            if (!rawApproval || !isDaemonAutoApprovable(rawApproval, { cwd })) continue;
            this.answer(ownerId, {
              target: branch.id, requestId: request.requestId, recommended: true,
              reason: '自动督办：非红线本地单次权限请求',
            });
            continue;
          }
          const pending = this.manager.pendingInputs(branch.id).find(i => i.inputId === request.requestId);
          if (!pending) continue;
          const picked = pickRecommendedAnswers(pending.request);
          if ('error' in picked) continue;
          this.answer(ownerId, {
            target: branch.id, requestId: request.requestId, recommended: true,
            reason: '自动督办：按推荐项或唯一安全选项代答',
          });
        } catch {
          // The request may have been answered concurrently or crossed a red line on re-check.
        }
      }
    }
  }

  /** Evaluates one watched main thread and wakes it only when actionable work or a due loop exists. */
  async checkWatch(ownerId: string, trigger: 'event' | 'loop'): Promise<boolean> {
    if (this.closed || this.checking.has(ownerId)) return false;
    this.checking.add(ownerId);
    try {
      const watches = this.watches();
      const watch = watches[ownerId];
      if (!watch || watch.exhausted) return false;
      const owner = this.store.getThread(ownerId);
      if (!owner || owner.archivedAt || isPureWorkerBranch(owner)) {
        this.disableWatch(ownerId, false);
        return false;
      }

      // Safe answers do not need the owner to be idle; resolve them before checking its status.
      this.autoAnswerSafeRequests(ownerId);

      const ownerView = this.manager.threadView(ownerId);
      if (ownerView.status === 'running' || ownerView.waiting) return false;

      const listing = this.enrichRelated(ownerId, this.manager.forkFamilyList(ownerId));
      if (this.autoWakeReasons.get(ownerId)?.size) {
        await this.deliverAutoWake(ownerId);
        return true;
      }
      const branches = listing.threads.filter((t) => t.canSupervise
        && t.supervised
        && t.supervisedBy === ownerId
        && !t.reviewTargetId
        && !t.driftTargetId);
      if (!branches.length && trigger === 'event') return false;

      const nowMs = Date.now();
      const userBusy = (t: EnrichedRelatedThreadItem) => this.isUserActive(t.id, nowMs);
      const autoHeld = new Set(branches.filter((t) => this.autoReviewHoldsAcceptance(t.id)).map((t) => t.id));
      const actionable = branches.filter((t) =>
        !t.done && !autoHeld.has(t.id) && !userBusy(t) && (
          t.pending.length > 0
          || Boolean(t.lastError)
          || this.pendingChildNotices.has(t.id)
          || (!this.autoReviewAnnouncedSettled(t.id) && t.status === 'idle' && t.progress?.stage !== 'review')
        ),
      );
      const running = branches.filter((t) => !t.done && (userBusy(t)
        || (t.status === 'running' && t.pending.length === 0 && !this.pendingChildNotices.has(t.id))
        || (autoHeld.has(t.id) && t.pending.length === 0)));
      const allSettled = branches.length > 0 && branches.every((t) => {
        if (userBusy(t) || this.pendingChildNotices.has(t.id) || autoHeld.has(t.id)) return false;
        if (t.done) return true;
        if (t.pending.length || t.lastError) return false;
        if (this.autoReviewAnnouncedSettled(t.id)) return true;
        return t.status === 'idle' && t.progress?.stage === 'review';
      });

      // Event-driven watch: once every branch settled, wake the owner to verify & accept in the main chat
      // (pushing back with `calli related say` re-arms supervision automatically).
      if (trigger === 'event' && watch.mode === 'watch' && allSettled && running.length === 0 && actionable.length === 0) {
        const needsVerify = branches.filter((b) => !b.done);
        const alreadyAutoAnnounced = needsVerify.length > 0
          && needsVerify.every((b) => this.autoReviewAnnouncedSettled(b.id));
        this.disableWatch(ownerId, false);
        // The dedicated automatic-review wake already told the owner; do not start a second turn
        // after that wake finishes just because the watch record is still being processed.
        if (alreadyAutoAnnounced) return false;
        const label = needsVerify.length
          ? (watch.goal ? `督办验收 · ${clip(watch.goal, 80)}` : `督办验收 · ${needsVerify.length} 个分支待核验`)
          : (watch.goal ? `督办收尾 · ${clip(watch.goal, 80)}` : '督办收尾 · 所有子分支已完成');
        const lines = branches.map((b) => {
          const autoState = this.autoReviewJournal.get(b.id);
          const autoNote = autoState ? `｜${autoReviewStatusLabel(autoState)}` : '';
          const state = b.done ? '已完成' : b.progress?.note || '待验收';
          const summary = b.thinResult?.summary ? clip(b.thinResult.summary, 220) : null;
          const evidence = b.thinResult?.evidence.length
            ? `｜证据：${b.thinResult.evidence.slice(0, 2).map((item) => clip(item, 100)).join('，')}`
            : '';
          const drift = b.drift?.status === 'done' && b.drift.verdict
            ? `｜${formatDriftLabel(b.drift)}`
            : '';
          return `- ${b.title}（${b.id}）：${state}${autoNote}${summary ? `｜结果：${summary}` : ''}${evidence}${drift}${b.doneWhen ? `｜验收要点：${clip(b.doneWhen.replace(/\s+/g, ' '), 120)}` : ''}`;
        });
        const instructions = needsVerify.length
          ? [
              '所有受督办子分支已提交结果（子分支已静音，由主对话统一汇报），请由主对话直接完成验收（不要让用户切去子对话）：',
              ...lines,
              '验收步骤：按需用 `calli history <id> --turns 4` 或直接核对改动与测试证据。若遗漏需求、验证不足或有问题，立刻用 `calli related say <id> --text-file -` 打回子分支继续修改（打回后会自动续挂督办与安全审批）；确认达标后用 `calli related accept <id> [--note 摘要]` 标为已完成，再用简洁结论 + 关键证据向用户汇报（本轮结束后将由主对话统一推送给用户），仅把红线决策、合入/发布拍板或主观取舍留给用户。不要复述子会话全文。',
            ].join('\n')
          : [
              '所有受督办子分支均已完成，持续督办已自动结束：',
              ...lines,
              '请用一句简洁的话向用户汇总结果与关键证据（本轮结束后将由主对话统一推送给用户）；不要复述子会话全文。',
            ].join('\n');
        await this.manager.startTurn(ownerId, {
          text: `<calli-supervision-wake>\n${instructions}\n</calli-supervision-wake>`,
          displayText: label,
          channel: { kind: 'supervise', count: branches.length, mode: 'watch', label },
          queue: true,
          replaceKey: `supervision-wake:${ownerId}`,
          lowPriority: true,
        });
        return true;
      }

      if (trigger === 'event' && actionable.length === 0) return false;

      const fingerprint = JSON.stringify(actionable.map((b) => ({
        id: b.id,
        status: b.status,
        waiting: b.waiting,
        pending: b.pending.map((p) => p.requestId),
        noticeSeq: this.pendingChildNotices.get(b.id)?.seq ?? null,
        stage: b.progress?.stage ?? null,
        note: b.progress?.note ?? null,
        error: b.lastError,
        turns: b.turns,
      })));
      if (trigger === 'event' && watch.lastFingerprint === fingerprint) return false;

      if (watch.attempts >= watch.maxAttempts) {
        watches[ownerId] = { ...watch, exhausted: true, nextAt: null, updatedAt: new Date().toISOString() };
        this.saveWatches(watches);
        this.manager.notifyHandover(ownerId);
        return false;
      }

      const now = new Date();
      const nextAt = watch.intervalMinutes
        ? new Date(now.getTime() + watch.intervalMinutes * this.minuteMs).toISOString()
        : null;
      watches[ownerId] = {
        ...watch,
        attempts: watch.attempts + 1,
        nextAt,
        lastFingerprint: fingerprint,
        updatedAt: now.toISOString(),
      };
      this.saveWatches(watches);
      this.manager.notifyHandover(ownerId);

      const branchLines = (actionable.length ? actionable : branches).slice(0, 10).map((b) => {
        const pendingNote = b.pending.map((p) => (
          p.kind === 'approval'
            ? `审批(${p.requestId}, risk=${p.risk}): ${p.title}`
            : `提问(${p.requestId}): ${p.questions[0]?.question ?? p.title}`
        )).join('；');
        const childNotice = this.pendingChildNotices.get(b.id);
        if (childNotice) this.pendingChildNotices.delete(b.id);
        const autoState = this.autoReviewJournal.get(b.id);
        const autoPrefix = autoState && autoState.status !== 'idle' ? `${autoReviewStatusLabel(autoState)}；` : '';
        const stateText = autoPrefix + (pendingNote || (childNotice ? `子分支通知（已静音转交）: ${childNotice.text}` : b.lastError ? `出错: ${b.lastError}` : b.progress ? `${b.progress.stage}: ${b.progress.note}` : b.status === 'running' ? '运行中' : '空闲'));
        return `- ${b.tag ? `[${b.tag}] ` : ''}${b.title}（id: ${b.id}）→ ${stateText}`;
      });

      const label = trigger === 'loop'
        ? (watch.goal ? `循环唤醒 · ${clip(watch.goal, 80)}` : `循环唤醒 · 第 ${watch.attempts + 1} 次巡检`)
        : (watch.goal ? `督办巡检 · ${clip(watch.goal, 80)}` : `督办巡检 · ${actionable.length} 个分支有新动态`);

      const prompt = [
        '<calli-supervision-wake>',
        trigger === 'loop'
          ? `定时循环唤醒（第 ${watch.attempts + 1}/${watch.maxAttempts} 次）${watch.goal ? `，目标：${watch.goal}` : ''}。`
          : `同话题接力分支有新动态（第 ${watch.attempts + 1}/${watch.maxAttempts} 次督办）${watch.goal ? `，目标：${watch.goal}` : ''}。`,
        '当前关注分支：',
        ...(branchLines.length ? branchLines : ['- 暂无待处理分支，请用 calli related 确认最新状态']),
        '处理规则：先用 `calli related` 确认最新状态、验收要点与待答选项。安全选择题/计划确认/非红线单次审批直接用 `calli related answer` 代答（优先 `--recommended`）；未完成且空闲的分支用 `calli related say` 推进；核验达标的分支用 `calli related accept <id> [--note 摘要]` 标为已完成；红线操作或真要用户拍板的，停下并给出选项与推荐，调 `calli related finish --visibility user --summary "..."`；若本轮仅完成安静巡检/代答/推进且无需打扰用户，调 `calli related finish --visibility silent --summary "一句话概括做了什么"` 后结束本轮。若子分支仍在运行，直接调 `calli related finish --visibility silent --summary "..."` 结束本轮，交由后台 `watch` 自动唤醒；不要调用自身的 `schedule`/定时器或 `sleep` 挂起当前轮轮询。不要复述子会话全文。',
        '</calli-supervision-wake>',
      ].join('\n');

      await this.manager.startTurn(ownerId, {
        text: prompt,
        displayText: label,
        channel: { kind: 'supervise', count: actionable.length || branches.length, mode: trigger === 'loop' ? 'loop' : 'watch', label },
        queue: true,
        replaceKey: `supervision-wake:${ownerId}`,
        lowPriority: true,
      });
      return true;
    } finally {
      this.checking.delete(ownerId);
    }
  }
}
