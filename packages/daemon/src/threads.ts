import {
  extractGoalLoopDraft,
  formatAuiReplyText,
  summarizeAuiResolution,
  validateAuiCardSpec,
  validateAuiResponse,
  type AuiCardSpec,
  type AuiResolution,
} from './aui.js';
import { SessionWarmups, type WarmSession } from './session-warmups.js';
import { applyModelPreference, readModelPreferences, type DraftModelPreference, type DraftModelPreferences, type ModelPreferencePatch } from './model-preferences.js';
import { PreviewNotes } from './preview-notes.js';
import { shellArgument } from './context-history.js';
import { ContextReferences, referenceBody, referenceDisplay } from './context-references.js';
import { GitManager, gitWorktreeRoot } from './git.js';
import { PersonalBriefSchedule } from './personal-brief-schedule.js';
import { changedFiles, mentionedFiles, checkMissingFiles, MAX_OUTPUT_ITEMS, type ThreadOutputs } from './outputs.js';
import { LarkChannel } from './channels/lark.js';
import { PersonalService } from './personal.js';
import { AutoHandover, type AutoHandoverView, type HandoverTarget, type SettledOutcome } from './auto-handover.js';
import { QuotaResume, type ResumeView } from './quota-resume.js';
import { AutoRetry, type RetryView } from './auto-retry.js';
import { AutoAdvance, type AdvanceState, type AdvanceView } from './auto-advance.js';
import { TurnResilience, isTransientTurnError } from './turn-resilience.js';
import type { VoiceTransport } from './voice-sessions.js';
import { VoiceConversation } from './voice-conversation.js';
import { turnOutcome } from './lifecycle.js';
import { UserInputs, type InputSubmission } from './user-input.js';
import type { HistoryTurn, LoginState, SystemPrompt, WorkMode } from './adapters/types.js';
import { diagnosticFailure } from './adapters/diagnostics.js';
import { turnAnswer, type CoordinationManager, type CoordinationSetup } from './coordination.js';
import { Injections, type InjectionGate } from './injections.js';
import { parseProgress, progressInstructions, PROGRESS_STAGES, type ProgressStage } from './progress-report.js';
import { habitsPath, isEditableArticle, isWritingStage, newestArticle, noteFile, saveArticle, writingInstructions, type WritingState } from './writing.js';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, rmdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  EFFORT_LEVELS,
  PERMISSION_MODES,
  type AgentAdapter,
  type AgentSession,
  type AgentSessionSummary,
  type ApprovalDecision,
  type ApprovalRequest,
  type EffortLevel,
  type ModelOption,
  type PermissionMode,
  type PlanQuota,
  type SlashCommand,
  type TurnHooks,
  type TurnInput,
  type StartOptions,
} from './adapters/types.js';
import type { GoalSnapshot } from './adapters/native-goal.js';
import { findFiles, listDir, readText, type Listing, type TextFile } from './browse.js';
import { referencedFile } from './artifacts.js';
import { imagePathNote, isVideoType, MAX_IMAGES, sniffImageType, sniffSvg, type AttachmentStore, type StoredAttachment, type StoredVideo } from './attachments.js';
import { extractQuotedImages, resolveQuotedImages } from './quoted-images.js';
import { HttpError } from './errors.js';
import { buildForkAnchor, handoverBrief, synthesizeBrief, type ChainSegment } from './handover.js';
import { McpManager } from './mcp.js';
import { SkillsManager } from './skills.js';
import { isWithinWorkdirs, Workdirs } from './workdirs.js';
import { coalesceToolEvents, compactDeltas, hasDiffParts, toolText, type EmittedEvent, type EventType, type StoredEvent, type ApprovalAttribution, type TurnChannel, type TurnOrigin, normalizeTurnOrigin } from './events.js';
import { classifyReadOnlyCheckerApproval } from './readonly-checker-gate.js';
import { classifyTurnError, ModelRecoveryStore, normalizeAttachedContext, sameConfig, type AttachedContextItem, type FailureDiagnosis, type LastGoodConfig } from './model-recovery.js';
import { TopicSupervision, type TopicSupervisionViewBatch, type TopicWatchView } from './topic-supervision.js';
import { GoalLoopEngine, type GoalLoopRecord } from './goal-loop.js';
import { AutoRecommendEngine } from './auto-recommend.js';
import type { ReviewMetadata, ReviewStatus } from './topic-review.js';
import type { DriftMetadata, ThinResult } from './thin-result.js';
import { SwarmDispatcher } from './swarm-dispatcher.js';
import { ProjectLessons } from './project-lessons.js';
import type { ForkKind, SearchHit, SectionRecord, Store, ThreadRecord, ThreadWorktree, TodoProposal, TodoRecord, TodoUrgency } from './store.js';
import { readBrief, type ThreadBrief } from './brief.js';
import { urgencyOf } from './store.js';
import { parseResearchTrigger, type ResearchTrigger } from './research-trigger.js';
import { todoStages } from './todo-stage.js';
import { batchShape, mergeBatches, type TurnBatch } from './turn-batch.js';
import { buildTrace, type TurnTrace } from './trace.js';
import { aggregateThreadStats, statsOfTrace, type ThreadStats, type TurnStatsRow } from './turn-stats.js';
import { SoftFailTracker, SOFTFAIL_SIGNAL_EVENT_TYPE, type SoftFailToolCall } from './softfail.js';
import { askedText } from './util.js';
import { MessageEdits } from './message-edits.js';
import { addWorktree, classifyWorkCategory, inferWorkCategory, firstWorkSlug, isPlaceholderBranch, pickAvailableBranch, removeWorktree, renameWorktreeBranch as renameGitWorktreeBranch, countChanges, findCheckout, initRepository, samePath, worktreeDirectoryLeaf, worktreeLeftovers, worktreeRepoMain, WORK_CATEGORIES, type Checkout, type Worktree, type WorkCategory } from './worktrees.js';
import { isNoiseExternalSession } from './local-sessions.js';
import {
  AutoCompactGovernor,
  AUTO_COMPACT_TIMEOUT_MS,
  decideCompaction,
  type CompactionDecision,
  type CompactionSettings,
  type CompactionRunResult,
} from './auto-compact.js';
import { isDefaultDelegateRoot, resolveDefaultDelegate } from './dispatch-defaults.js';

/** The subset of turn-start metadata that says whether a person authored the message. */
export interface TurnOriginInput {
  fromUser?: boolean;
  /** Authenticated human inbound from an external chat surface; unlike fromUser, it changes no prompt context. */
  human?: boolean;
  scheduled?: unknown;
  review?: boolean;
  proactive?: unknown;
  autoContinuation?: boolean;
  handoverFrom?: string;
  handover?: unknown;
  dispatchRunId?: string;
}

/** The existing `fromUser` origin rules, shared by event attribution and the idle clock. */
export function isPersonTurnInput(input: TurnOriginInput, delivery?: unknown): boolean {
  return input.fromUser === true && !delivery
    && !input.scheduled && !input.review && !input.proactive && !input.autoContinuation
    && !input.handoverFrom && !input.handover && !input.dispatchRunId;
}

/** Unattended wakeups never count as human activity, even when they carry a channel summary. */
export function isHumanTurnInput(input: TurnOriginInput, delivery?: unknown): boolean {
  return input.human === true || isPersonTurnInput(input, delivery);
}

type SessionContext = Pick<ThreadRecord, 'id' | 'agent' | 'cwd' | 'permissionMode' | 'workMode' | 'model' | 'effort' | 'speed'> & { agentSessionId?: string | null; title?: string };
export interface DraftSessionInput {
  agent: string;
  cwd: string;
  permissionMode?: string;
  workMode?: WorkMode;
  model?: string | null;
  effort?: string | null;
  speed?: string | null;
  scratch?: boolean;
}

/** Why a copy cannot get a worktree of its own, said to whoever asked for one anyway. */
const WORKTREE_REFUSALS = {
  agent: 'this agent cannot continue a copy in another directory',
  not_git: 'the directory is not in a git repository with a commit to start a worktree from',
  outside_workdirs: 'the repository is outside the allowed workdirs, so a worktree in it would be too',
} as const;

/** Scratch purposes that get their own directory below the hub scratch root. */
export type ScratchCategory = 'ask' | 'tool' | 'general' | WorkCategory;
const SCRATCH_CATEGORIES = new Set<string>(['ask', 'tool', 'general', ...WORK_CATEGORIES]);

/** The placeholder title carries no task meaning and must not become a branch name. */
function meaningfulTitle(title: unknown): string | undefined {
  if (typeof title !== 'string') return undefined;
  const trimmed = title.trim();
  return trimmed && !/^New thread$/i.test(trimmed) ? trimmed : undefined;
}

/** One daemon-side preference shared by every agent that supports the chosen permission level. */
const PERMISSION_DEFAULT_KEY = 'permission.default';

/** General preferences are shared by every browser connected to this daemon. */
export type AutoArchiveDays = 1 | 3 | 7 | 15 | 30 | null;
export type AutoDoneDays = 1 | 3 | 5 | 7 | 14 | 30 | null;

const AUTO_ARCHIVE_DAY_OPTIONS = [1, 3, 7, 15, 30] as const;
const AUTO_DONE_DAY_OPTIONS = [1, 3, 5, 7, 14, 30] as const;
const DEFAULT_AUTO_DONE_DAYS: AutoDoneDays = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface GeneralSettings {
  /** The page to open when no thread or page was explicitly requested. */
  startupPage: 'new-thread' | 'recent-thread';
  /** Conversations older than this many days are hidden from the sidebar. Null leaves them alone. */
  autoArchiveDays: AutoArchiveDays;
  /** Idle conversations older than this many days are marked done. Null leaves them open. */
  autoDoneDays: AutoDoneDays;
}

function storedAutoArchiveDays(value: unknown): AutoArchiveDays {
  return AUTO_ARCHIVE_DAY_OPTIONS.includes(value as never) ? value as AutoArchiveDays : null;
}

function storedAutoDoneDays(value: unknown): AutoDoneDays {
  // Settings written before auto-done existed get the default; an explicit null stays off.
  if (value === undefined) return DEFAULT_AUTO_DONE_DAYS;
  return value === null || AUTO_DONE_DAY_OPTIONS.includes(value as never) ? value as AutoDoneDays : null;
}

function parseAutoArchiveDays(value: unknown): AutoArchiveDays {
  if (value === null) return null;
  if (AUTO_ARCHIVE_DAY_OPTIONS.includes(value as never)) return value as AutoArchiveDays;
  throw new HttpError(400, 'invalid auto archive period');
}

function parseAutoDoneDays(value: unknown): AutoDoneDays {
  if (value === null) return null;
  if (AUTO_DONE_DAY_OPTIONS.includes(value as never)) return value as AutoDoneDays;
  throw new HttpError(400, 'invalid auto done period');
}

const DRAFT_MODEL_PREFERENCES_KEY = 'draft.model.preferences';

/** What forking a thread can offer besides a copy in the same directory. */
export interface ForkOptions {
  worktree: {
    available: boolean;
    /** Why not, when it is not: the agent cannot move a copy, the directory is not in a git repository, or the repository lies outside the allowed directories. */
    reason?: 'agent' | 'not_git' | 'outside_workdirs';
    /** The branch the thread's directory is on. Null when HEAD is detached. */
    branch?: string | null;
    /** How many files there differ from the last commit. They come along. */
    changes?: number;
  };
}

export interface ModelQueueView {
  state: string;
  position: number | null;
  operation?: string | null;
  message?: string | null;
  updatedAt: string;
}

type ModelQueueState = ModelQueueView & { turnId: string };

/** A thread as the API returns it: the stored record plus values worked out from it. */
export type ThreadView = Omit<ThreadRecord, 'worktree' | 'writing'> & {
  /** Writing mode, with where the person's writing habits are kept. */
  writing: (WritingState & { habits: string }) | null;
  autoHandover?: AutoHandoverView;
  /** The daemon retrying this thread's transient failure by itself; null when nothing is pending. */
  autoRetry?: RetryView | null;
  /** The daemon advancing this thread by itself (an external wait, an unfinished turn); null when nothing is pending. */
  advance?: AdvanceView | null;
  /** Effective auto follow-up / advance switch for this thread (global or per-thread override). */
  followUp?: AdvanceState;
  /** Active topic main-chat supervision watch / recurring wakeup on this thread; null when inactive. */
  supervision?: TopicWatchView | null;
  /** Latest independent review of this branch, present on the reviewed target. */
  review?: ReviewMetadata | null;
  /** Review state on either the target or its reviewer thread. */
  reviewStatus?: ReviewStatus | null;
  /** Set on a reviewer thread: the branch id it was asked to inspect. */
  reviewTargetId?: string | null;
  /** Latest read-only drift check on this branch. */
  drift?: DriftMetadata | null;
  /** Set on a drift checker thread: the branch id it inspected. */
  driftTargetId?: string | null;
  /** Parsed one-screen result from the latest finished turn on a topic child. */
  thinResult?: ThinResult | null;
  /** `doing`, on a member: its latest task while it works, the opening of its answer once it has returned. */
  coordination?: { retired?: boolean; rootId: string; children: number; paused: boolean; doing?: string; team?: { name: string; status: import('./teams.js').TaskStatus; role: string; error?: string } };
  /** Working in the hub's scratch area: a thread that is in no project. */
  scratch: boolean;
  /** The project directory no longer exists, e.g. a temporary checkout removed after a run. */
  projectGone: boolean;
  /** `of` is how the directory was spelled when the worktree was made; `ofReal` has symlinks resolved, like `cwdReal`. */
  worktree: (ThreadWorktree & { ofReal: string }) | null;
  /** Shell command that continues this conversation in a terminal. Null until the agent session exists. */
  resumeCommand: string | null;
  /**
   * `cwd` with symlinks resolved. Agents report file paths in this form, so the UI needs it to
   * recognise which paths are inside the thread's directory.
   */
  cwdReal: string;
  /** The agent is waiting for the user to respond. */
  waiting: boolean;
  waitingReason: 'approval' | 'question' | 'plan' | null;
  /** Messages sent while a turn was running. They go out, in order, as turns finish. */
  queued: Array<{ id: string; text: string; images: number; videos: number; files?: number; targets?: string[]; error?: string; channel?: TurnChannel }>;
  /** The upstream model-provider queue reported by the native runtime, if this turn is waiting there. */
  modelQueue?: ModelQueueView | null;
  /** Turns the terminal added to this session since the hub last wrote to it. */
  terminalActivity: boolean;
  /** When the running turn started; null while nothing runs. */
  runningSince: string | null;
  /** Why the thread stopped, while its status is `error`: the latest turn's failure. */
  failure?: { code: string | null; message: string; at: string } | null;
  /** Last configuration that completed a turn here without an error or cancellation. */
  lastGood?: LastGoodConfig | null;
  /** The failure timestamp dismissed by a successful restore; older error events stay visible. */
  restoredFailureAt?: string | null;
  /** Human-readable classification of the latest failed turn. */
  failureDiagnosis?: FailureDiagnosis | null;
};

interface QueuedTurn {
  assistantSay?: string;
  dispatchRunId?: string;
  /** This turn was explicitly locked to delegation by the person. */
  delegate?: boolean;
  displayText?: string;
  channel?: TurnChannel;
  origin?: TurnOrigin;
  attachedContext?: AttachedContextItem[];
  /** Later sends carrying a batch fold into this one instead of queueing behind it. */
  coalesce?: TurnBatch;
  voiceSummary?: string;
  collaboration?: CoordinationSetup;
  error?: string;
  workMode?: WorkMode;
  mentions?: unknown[];
  /** Validated pending attachment ids; a read grant is created only when this turn is delivered. */
  references?: string[];
  /** Typed by the person into this thread, rather than sent in by the hub. */
  fromUser?: boolean;
  /** Authenticated human input from an external chat surface. */
  human?: boolean;
  /** Opaque external receipt identity carried through the queue to turn.started. */
  originRef?: string;
  /** Optional key so newer pending system nudges/wakes replace an older queued copy in place. */
  replaceKey?: string;
  /** Lower-priority automated turn that yields ahead of human-authored queued messages. */
  lowPriority?: boolean;
  id: string;
  text: string;
  images: unknown[];
  videos: string[];
}

/** A thread's native goal as the API serves it to the goal card. */
export interface GoalView {
  objective: string;
  /** Active, paused, blocked… in the agent's own vocabulary. */
  status: string;
  tokensUsed?: number;
  tokenBudget?: number;
  /** When this goal was set. ISO. */
  startedAt: string;
  /** When this view was computed. ISO; while active the clock runs on from here in the UI. */
  at: string;
  /** Active work so far, ms. While active: elapsed = activeMs + (now − at). */
  activeMs: number;
}

/** How many messages may wait behind a running turn. */
export const MAX_QUEUED = 5;

const EXPLICIT_DISPATCH = /派活|派发|派给|派(?:个)?子|派(?:个|出|去|一下)?\s*(?:子\s*)?(?:agents?|助手|分支|任务)|(?:让|叫|交给|丢给|扔给)\s*(?:子\s*)?(?:agents?|助手|分支)|\b(?:delegate|dispatch)\b/i;
const SUPERVISION_INTENT = /督办|督促|接力分支|子分支|开(?:个)?(?:子)?分支|接手(?:推进|分支)?|盯着做完|定时巡检|\bsupervis/i;

/** Words that ask for a new agent or branch, rather than only supervising existing work. */
export function hasExplicitDispatchIntent(rawText: string): boolean {
  return EXPLICIT_DISPATCH.test(rawText);
}

/** Words that justify showing the related-branch command block on a fresh topic. */
export function detectDelegationIntent(rawText: string): boolean {
  return hasExplicitDispatchIntent(rawText) || SUPERVISION_INTENT.test(rawText);
}

const SWITCH_DISPATCH_PROMPT = '<calli-dispatch>\n用户已开启本轮「派给子 Agent」开关，要求把本轮任务委派给受督办子分支执行。禁止在主线程直接修改业务代码、提交代码或执行长耗时测试；只做必要的快速定位后，第一时间调用 `calli related spawn --worktree --tag <短标签> --done <验收要点> --text-file -` 派发子分支（自动纳入督办），并简短回报已派出的分支。若主线程已有未完成的半成品改动，先停手说明或交由子分支处理，不得顺手代做完。派完即结束本轮，由 Calli 后台 `watch` 自动唤醒；不要调用自身的 `schedule`/定时器或 `sleep` 挂起当前轮轮询子分支。\n</calli-dispatch>';
const SPOKEN_DISPATCH_PROMPT = '<calli-dispatch>\n检测到用户明确要求派给子 Agent / 子分支处理。除纯问答或需用户拍板的红线决策外，请勿因为改动看似不大或主线程已改到一半而顺手在主线程修改代码，优先快速定位后直接调用 `calli related spawn` 派发受督办子分支并回报。派完即结束本轮，由 Calli 后台 `watch` 自动唤醒；不要调用自身的 `schedule`/定时器或 `sleep` 挂起当前轮轮询子分支。\n</calli-dispatch>';
const DEFAULT_DELEGATE_PROMPT = '<calli-dispatch-default>\n当前主对话已开启默认执行模式：除纯问答、单次只读核查或极简小改动外，先快速定位，再调用 `calli related spawn` 交由子分支执行并督办验收，不要在主对话顺手揽重活。派完即结束本轮，由 Calli 后台 `watch` 自动唤醒；不要调用自身的 `schedule`/定时器或 `sleep` 挂起当前轮轮询子分支。\n</calli-dispatch-default>';

/** The largest image file the hub will serve from a thread's directory. */
const MAX_SERVED_IMAGE_BYTES = 20 * 1024 * 1024;
/** An SVG is text, and the page holds it whole to show it; a drawing is far smaller than this. */
const MAX_SERVED_SVG_BYTES = 5 * 1024 * 1024;
/** How much of a file is read to tell what it is. An SVG may open with a declaration and a comment. */
const SNIFF_BYTES = 4096;
/** How long a plan-usage answer is reused. The probes spawn a CLI; a minute is fresh enough. */
const QUOTA_TTL_MS = 60_000;
/** A reading the agent gave while answering stands in for a probe this long, even on a refresh. */
const OBSERVED_FRESH_MS = 3 * 60_000;

/**
 * The content type a downloaded file is served as. Types a browser can play or show inline are
 * named so a video streams and a PDF opens; everything else is octet-stream, which saves rather
 * than guesses. The browser never sniffs these (X-Content-Type-Options: nosniff).
 */
const DOWNLOAD_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
};
function downloadType(path: string): string {
  const dot = path.lastIndexOf('.');
  return (dot < 0 ? '' : DOWNLOAD_TYPES[path.slice(dot).toLowerCase()]) ?? 'application/octet-stream';
}

/** Quotes a path for a POSIX shell, leaving plain paths readable. */
function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

const FOLLOWUP_CONTEXT_PREFIX = '[Calli interrupted-turn context]';
const FOLLOWUP_CONTEXT_LIMIT = 12_000;

/** A turn's identity for matching hub turns against the agent's history. */
function turnKey(text: string): string {
  const key = text.trim();
  // Follow-ups share a long context header; the complete prompt distinguishes their requests.
  return key.startsWith(FOLLOWUP_CONTEXT_PREFIX) ? key : key.slice(0, 200);
}

function interruptedFollowupPrompt(previous: string, current: string): string {
  return [
    FOLLOWUP_CONTEXT_PREFIX,
    'The previous user request below was interrupted before completion. The current message may be a short follow-up to that request. Use the interrupted request as context when interpreting the current message. If the current message is unrelated, answer the current message.',
    '',
    'Interrupted user request:',
    previous,
    '',
    'Current user message:',
    current,
  ].join('\n');
}

/**
 * Pairs the agent's turns with the hub's, walking both lists from the start. A hub turn the agent
 * never recorded (cancelled before it got there) is skipped, up to `tolerance` in a row. Returns,
 * for each hub turn, which agent turn it is (-1 for none), and the first agent turn the hub does
 * not have. Null when the two histories disagree beyond the tolerance.
 */
export function matchTurns(agentKeys: string[], hubKeys: string[], tolerance: number): { hubToAgent: number[]; agentNext: number } | null {
  const hubToAgent = hubKeys.map(() => -1);
  let ai = 0;
  let hi = 0;
  while (ai < agentKeys.length && hi < hubKeys.length) {
    let j = hi;
    while (j < hubKeys.length && j - hi < tolerance && agentKeys[ai] !== hubKeys[j]) j++;
    if (j >= hubKeys.length || agentKeys[ai] !== hubKeys[j]) return null;
    hubToAgent[j] = ai;
    ai++;
    hi = j + 1;
  }
  return { hubToAgent, agentNext: ai };
}

export interface AgentInfo {
  id: string;
  label: string;
  hidden?: boolean;
  /** The agent's mark, when its adapter has one. Instances of one adapter share it. */
  icon?: string;
  /** Which adapter this instance is: instances of one adapter group together in the picker. */
  adapter?: string;
  /** The account this instance runs as, when it is a linked second login (an email). */
  account?: string | null;
  available: boolean;
  streamBridgeEnabled?: boolean;
  /** How it can be signed in from the hub, when its adapter can start the CLI's login. */
  login?: 'terminal' | 'wizard';
  /** In-progress wizard login session on this daemon, so any client can resume entering the code. */
  activeLogin?: { id: string } & LoginState;
  capabilities: AgentAdapter['capabilities'];
}

export { HttpError };

export type RelatedThreadKind = 'root' | 'fork' | 'handoff' | 'ask' | 'team' | 'handover' | 'reference';

export interface RelatedThreadItem {
  id: string;
  kind: RelatedThreadKind;
  title: string;
  tag: string | null;
  agent: string | null;
  status: 'running' | 'idle';
  done: boolean;
  archived: boolean;
  turns: number;
  updatedAt: string | null;
  memberName?: string;
  retired?: boolean;
  remote?: boolean;
  referenceId?: string;
  command: string | null;
}

export interface RelatedThreadListing {
  threadId: string;
  rootId: string;
  total: number;
  active: number;
  archived: number;
  threads: RelatedThreadItem[];
}

const FORK_DIRECTORY_LIMIT = 12;

interface PendingApproval {
  threadId: string;
  turnId: string;
  title: string;
  options: ApprovalRequest['options'];
  /** The option ids the agent offered. Anything else is refused instead of being passed on. */
  optionIds: string[];
  toolCall: Record<string, unknown>;
  resolve(decision: ApprovalDecision, answeredBy?: ApprovalAttribution): void;
}

type Listener = (event: StoredEvent) => void;

interface SoftFailTurnState {
  startData: Record<string, unknown>;
  tools: Map<string, SoftFailToolCall & { kind?: string }>;
  pendingRequests: Set<string>;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Owns thread lifecycle: starts agent sessions, runs turns, persists every event,
 * fans events out to subscribers, and routes approval decisions back to agents.
 */
/** The most context, in tokens, a handover still carries over by copying the conversation. */
const RESUME_HANDOVER_MAX_CONTEXT = 50_000;

export interface ThreadManagerOptions {
  /** Test hook for the silent `/compact` watchdog; defaults to 90 seconds. */
  autoCompactTimeoutMs?: number;
  /** Test hook for cooldown and human-clock calculations. */
  now?: () => number;
}

export class ThreadManager {
  coordination?: CoordinationManager;
  borrowing?: import('./borrowing.js').BorrowingService;
  autoCompactTimeoutMs: number;
  private readonly now: () => number;

  /** Drop an idle process so runtime-only connection context takes effect on resume. */
  async refreshRuntime(id: string): Promise<void> {
    if (this.running.has(id)) throw new HttpError(409, '请等待当前轮结束后启用协作');
    await this.dropSession(id, 'coordination_enabled');
  }

  notifyCoordination(id: string): void {
    if (this.store.getThread(id)) this.emitThreadEvent(id, null, 'thread.updated', {});
  }
  private readonly personalScopes = new Map<string, boolean>();
  private readonly sessionAdapters = new Map<string, AgentAdapter>();
  private readonly sessionStarts = new Map<string, Promise<AgentSession>>();
  private readonly nativeIdle = new Map<string, Set<() => void>>();
  /** Each thread's native goal, as the goal card shows it. */
  private readonly goals = new Map<string, GoalView>();
  private readonly nativeTurns = new Map<string, Map<string, string>>();
  private readonly voiceThreads = new Set<string>();
  private readonly sessions = new Map<string, AgentSession>();
  private readonly warmups = new SessionWarmups();
  private readonly prewarmed = new Map<string, WarmSession>();
  private readonly sessionReasons = new Map<string, string>();
  private stopping = false;
  /** Threads whose model/effort/speed was changed mid-turn: the setting is stored, the session that
   *  turn still runs in is stale. It is dropped when the turn ends, never interrupted mid-turn. */
  private readonly refreshAfterTurn = new Map<string, string>();
  readonly git = new GitManager(
    id => this.getThread(id).cwd,
    (id, path) => { this.resolveInThread(id, path, new HttpError(403, 'Git repository is outside the readable roots')); },
    root => [...this.running.keys(), ...this.startingTurns.keys()].some(id => gitWorktreeRoot(this.getThread(id).cwd) === root),
  );

  /** Turns in flight. `cancelRequested` covers cancels that arrive before the agent session exists. */
  private readonly running = new Map<string, { turnId: string; cancelRequested: boolean; since: string }>();
  /** Resolved only after runTurn's status write and handover settlement for that turn are done. */
  private readonly turnExits = new Map<string, { promise: Promise<void>; resolve: () => void; settled: boolean }>();
  /** How long a person's send waits for a cancelled schedule turn before falling back to the queue. */
  private readonly schedulePreemptTimeoutMs = 5000;
  readonly inputs = new UserInputs(
    (thread, turn, type, data) => this.emitThreadEvent(thread, turn, type, data),
    submission => this.acceptInput(submission),
  );
  private readonly dispatchingQueues = new Set<string>();
  private readonly startingTurns = new Map<string, Promise<unknown>>();
  private readonly changingModes = new Set<string>();
  /** Turns that asked the agent for a `[进度]` line, read back when they end. */
  private readonly reportTurns = new Set<string>();
  /** Archived threads asking an agent one question (askOnce): they may run, and get nothing added. */
  private readonly backgroundThreads = new Set<string>();
  /** Questions whose input must not enter hub history or search indexes. */
  private readonly unrecordedQuestions = new Set<string>();
  /** Which protocol blocks each thread's agent has read, so a block is not attached to every message. */
  private readonly injections: Injections;
  /** Whether an enabled extension holds `progress.report`. Wired by the daemon's entry point. */
  progressWanted: () => boolean = () => false;
  private readonly approvals = new Map<string, PendingApproval>();
  /** Approval hooks are retired before terminal events or cancellation can reenter listeners. */
  private readonly approvalTurns = new Map<string, string>();
  private readonly listeners = new Set<Listener>();
  /** Agent sessions being imported right now, so the same one is not imported twice in parallel. */
  private readonly importing = new Set<string>();
  /** Read-only checks are cached per instance and share in-flight probes. */
  private readonly diagnosticCache = new Map<string, { at: number; pending: boolean; value: Promise<unknown> }>();
  /** Plan-usage reads in flight or fresh, per agent: the probes spawn a CLI, so they are shared. */
  private readonly quotaCache = new Map<string, { at: number; value: Promise<PlanQuota> }>();
  /** The last probe each agent answered, kept for between-turn decisions when a fresh one fails. */
  private readonly lastGoodQuota = new Map<string, { at: number; quota: PlanQuota }>();
  /** When the agent last told its usage while answering: a refresh within OBSERVED_FRESH_MS uses it. */
  private readonly observedQuotaAt = new Map<string, number>();
  /** The last reading sent to pages, so an unchanged one is not sent again. */
  private readonly publishedQuota = new Map<string, string>();
  private quotaWatch?: NodeJS.Timeout;
  /** Threads whose session is being synced right now, for the same reason. */
  private readonly syncing = new Set<string>();
  /** Messages waiting for the running turn of their thread to finish. Kept in memory only. */
  private readonly queues = new Map<string, QueuedTurn[]>();
  /** Private replay evidence, never inferred from a channel, fromUser flag, or protocol text. */
  private readonly queuedReferenceInputs = new WeakMap<object, string[]>();
  /** Latest provider queue position per thread. Kept in memory; it is only meaningful while a turn runs. */
  private readonly modelQueues = new Map<string, ModelQueueState>();

  /** Where threads may work; directories can be added from the page while the hub runs. */
  readonly dirs: Workdirs;
  readonly references: ContextReferences;
  readonly previewNotes: PreviewNotes;
  readonly autoHandover: AutoHandover;
  readonly personal: PersonalService;
  readonly lark: LarkChannel;
  readonly briefs: PersonalBriefSchedule;
  private readonly quietTurns = new Set<string>();
  private readonly settlingHandovers = new Set<Promise<unknown>>();
  /** Zero-LLM progress detector; its own state is bounded to 512 sessions and never persisted. */
  readonly softFail = new SoftFailTracker();
  /** Tool evidence for live turns only. Terminal events remove the entry. */
  private readonly softFailTurns = new Map<string, SoftFailTurnState>();

  constructor(
    readonly store: Store,
    private readonly adapters: Map<string, AgentAdapter>,
    workdirs: string[] | Workdirs,
    private readonly attachments: AttachmentStore,
    /** What each instance is beyond its adapter: its adapter kind and linked account. */
    private readonly agentMeta: () => Array<{ id: string; adapter?: string; account?: string | null; hidden?: boolean; activeLogin?: { id: string } & LoginState }> = () => [],
    options: ThreadManagerOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.autoCompactTimeoutMs = options.autoCompactTimeoutMs ?? AUTO_COMPACT_TIMEOUT_MS;
    this.dirs = Array.isArray(workdirs) ? new Workdirs(workdirs) : workdirs;
    this.references = new ContextReferences(store, this);
    this.previewNotes = new PreviewNotes(store, this);
    this.injections = new Injections(store);
    this.autoCompact = new AutoCompactGovernor(store, this.now);
    this.recovery = new ModelRecoveryStore(store);
    this.autoHandover = new AutoHandover(store, this);
    this.quotaResume = new QuotaResume(store, this, this.autoHandover);
    this.resilience = new TurnResilience(store, this);
    this.autoRetry = new AutoRetry(store, this);
    this.autoAdvance = new AutoAdvance(store, this);
    this.projectLessons = new ProjectLessons(store, this);
    this.topicSupervision = new TopicSupervision(store, this);
    this.goalLoop = new GoalLoopEngine(store, this);
    this.autoRecommend = new AutoRecommendEngine(store, this);
    this.inputs.lifecycle = {
      requested: pending => this.autoRecommend.onRequest(pending),
      settled: requestId => this.autoRecommend.onSettled(requestId),
    };
    this.swarm = new SwarmDispatcher(store, this, this.topicSupervision);
    this.autoHandover.onSaved = settings => this.quotaResume.onSettings(settings.resume);
    for (const [id, adapter] of adapters) adapter.onQuotaObserved = quota => this.observeQuota(id, quota);
    this.startQuotaWatch();
    this.quotaResume.start();
    this.resilience.start();
    this.autoRetry.start();
    this.autoAdvance.start();
    this.topicSupervision.start();
    this.goalLoop.start();
    void this.backfillNativeTitles().catch(() => undefined);
    this.personal = new PersonalService(store, this, adapters);
    this.lark = new LarkChannel(store, this.personal);
    this.briefs = new PersonalBriefSchedule(store, () => this.personal.review.status().quietHours, () => todoStages(this, this.listTodos()));
    this.dirs.personalDirectory = () => this.personal.directory();
    this.skills = new SkillsManager(this.adapters);
    this.mcp = new McpManager(this.adapters, store.mcpEntries);
  }

  /** Watches parked threads for their quota to reset, then continues them. Owned here so the HTTP layer can reach it. */
  readonly quotaResume: QuotaResume;

  /** Resends turns that died of transient provider errors. Owned here so the HTTP layer can reach it. */
  readonly autoRetry: AutoRetry;

  /** Persistent retry/failover settings and the stalled-turn sweep. */
  readonly resilience: TurnResilience;

  /** Moves threads on by themselves after an `等外部` or `进行中` report. Owned here so the HTTP layer can reach it. */
  readonly autoAdvance: AutoAdvance;

  /** Same-topic main-chat supervision: inspect, answer, nudge, and watch fork branches. */
  readonly topicSupervision: TopicSupervision;

  /** Externalized Goal Loop engine: structured todo state + clean worker branch dispatch. */
  readonly goalLoop: GoalLoopEngine;

  emitGoalLoopUpdated(threadId: string, goalLoop: GoalLoopRecord | null): void {
    const ev: StoredEvent = { threadId, seq: 0, turnId: null, type: 'goal_loop.updated', ts: new Date().toISOString(), data: { goalLoop } };
    for (const l of this.listeners) l(ev);
  }

  /** Validates and persists a declarative AUI card event in the thread timeline. */
  emitAuiCard(threadId: string, rawSpec: unknown): { card: AuiCardSpec; seq: number } {
    this.getThread(threadId);
    const card = validateAuiCardSpec(rawSpec);
    const turnId = this.activeTurnId(threadId);
    const ev = this.emitThreadEvent(threadId, turnId, 'aui.card', { card });
    return { card, seq: ev.seq };
  }

  /** Handles submit/cancel for a persisted AUI card with idempotency and intent routing. */
  async respondAuiCard(
    threadId: string,
    cardId: string,
    input: { action?: unknown; values?: unknown },
  ): Promise<{ ok: true; resolution: AuiResolution; goalLoop?: GoalLoopRecord | null; turn?: { turnId: string } | { queued: true; id: string } }> {
    const thread = this.getThread(threadId);
    const action = input.action;
    if (action !== 'submit' && action !== 'cancel') {
      throw new HttpError(400, 'action must be submit or cancel');
    }
    const cardEvent = this.store
      .listEventsOfType(threadId, 'aui.card')
      .find((ev) => (ev.data.card as AuiCardSpec | undefined)?.id === cardId);
    if (!cardEvent) throw new HttpError(404, `AUI card not found: ${cardId}`);
    const card = cardEvent.data.card as AuiCardSpec;

    const existingResolved = this.store
      .listEventsOfType(threadId, 'aui.resolved')
      .find((ev) => ev.data.cardId === cardId);
    if (existingResolved) throw new HttpError(409, 'AUI card already resolved');

    if (action === 'cancel') {
      const resolution: AuiResolution = { cardId, action: 'cancel' };
      this.emitThreadEvent(threadId, cardEvent.turnId, 'aui.resolved', { ...resolution });
      return { ok: true, resolution };
    }

    const values = validateAuiResponse(card, input.values);
    const summary = summarizeAuiResolution(card, values);

    if (card.intent === 'goal_loop_create') {
      const draft = extractGoalLoopDraft(values, thread.cwd);
      let goalLoop = this.goalLoop.put(threadId, {
        objective: draft.objective,
        doneWhen: draft.doneWhen,
        autoAdvance: draft.autoAdvance,
        items: draft.todos.map((title) => ({ title })),
        status: 'planning',
      });
      for (const source of draft.sources) {
        try {
          goalLoop = this.goalLoop.addSource(threadId, source).goalLoop;
        } catch {
          // Skip invalid or duplicate source entries without blocking Goal Loop creation.
        }
      }
      if (draft.startNow && goalLoop.items.length > 0) {
        const started = await this.goalLoop.action(threadId, 'start');
        goalLoop = started.goalLoop ?? goalLoop;
      }
      const resolution: AuiResolution = {
        cardId,
        action: 'submit',
        values,
        summary,
        goalLoopStatus: goalLoop.status,
      };
      this.emitThreadEvent(threadId, cardEvent.turnId, 'aui.resolved', { ...resolution });
      return { ok: true, resolution, goalLoop };
    }

    const resolution: AuiResolution = { cardId, action: 'submit', values, summary };
    this.emitThreadEvent(threadId, cardEvent.turnId, 'aui.resolved', { ...resolution });
    const replyText = formatAuiReplyText(card, values);
    const turn = await this.startTurn(threadId, { text: replyText, queue: true });
    return { ok: true, resolution, turn };
  }

  /** Global non-redline recommendation countdown for ordinary question cards. */
  readonly autoRecommend: AutoRecommendEngine;

  /** Bounded fan-out, per-role model targets, queueing, and provider error breakers. */
  readonly swarm: SwarmDispatcher;

  /** Idle/soft-limit compaction policy, per-thread human clock and loop circuit breaker. */
  readonly autoCompact: AutoCompactGovernor;

  /** Last usable model configurations, persisted in hub settings. */
  readonly recovery: ModelRecoveryStore;

  /** Background lessons from accepted rework, stored outside every business repository. */
  readonly projectLessons: ProjectLessons;

  /** Records a structured supervision action in the supervising thread's timeline. */
  recordSupervisionAction(threadId: string, turnId: string | null, data: Record<string, unknown>): void {
    this.emitThreadEvent(threadId, turnId, 'supervision.action', data);
  }

  /** The watch's view for the proactive scan: whether the hub's own retry already owns a thread. */
  autoRetryView(id: string): RetryView | null { return this.autoRetry.view(id); }

  /** Marks the timeline: a transient failure was retried by the daemon itself. */
  recordTurnRetry(id: string, attempt: number, max: number): void {
    this.emitThreadEvent(id, null, 'turn.retry', { attempt, max });
  }

  /** The person's cancel of the automatic retry on an error card; arming itself is automatic only. */
  setAutoRetry(id: string, enabled: unknown): ThreadView {
    this.getThread(id);
    if (enabled !== false) throw new HttpError(400, 'arming the automatic retry is not manual');
    this.autoRetry.drop(id);
    return this.threadView(id);
  }

  /** Whether this thread has an executing turn or a native turn still owned by the hub. */
  hasActiveTurn(id: string): boolean {
    return this.running.has(id) || (this.nativeTurns.get(id)?.size ?? 0) > 0;
  }

  /** A send is between validation and claiming the running map; never retry or repair into it. */
  isTurnStarting(id: string): boolean { return this.startingTurns.has(id); }

  /** Audit marker on the source thread when its exhausted retries become one fallback fork. */
  recordTurnFailover(id: string, failedTurnId: string, target: HandoverTarget, forkedThreadId: string): void {
    this.emitThreadEvent(id, null, 'turn.failover', { failedTurnId, target, forkedThreadId });
  }

  /**
   * Repair a thread whose stored status says running although no execution exists. A still-live
   * run, a pending approval/question and a send in setup all return false untouched.
   */
  async repairStalledTurn(id: string): Promise<boolean> {
    const thread = this.store.getThread(id);
    if (!thread || thread.archivedAt || thread.status !== 'running' || this.hasActiveTurn(id) || this.isTurnStarting(id)) return false;
    if (this.threadView(id).waiting) return false;
    const last = this.store.listTurns(id).at(-1);
    const events = last ? this.store.listTurnEvents(id, last.turnId) : [];
    const start = events.find(e => e.type === 'turn.started');
    const ended = events.find(e => e.type === 'turn.done' || e.type === 'turn.error');
    if (start && !ended && last) {
      this.emitThreadEvent(id, last.turnId, 'turn.error', {
        message: 'The turn stopped because no active agent process remained.',
        code: 'stalled_turn',
      });
    }
    const status = (Boolean(start) && !ended || ended?.type === 'turn.error') ? 'error' : 'idle';
    this.autoRetry.drop(id);
    this.autoHandover.cancel(id);
    this.store.updateThread(id, { status, unread: status === 'error' ? true : thread.unread }, { touch: true });
    this.emitThreadEvent(id, null, 'thread.updated', {});
    return true;
  }

  /** The auto-advance watch's own message: a wakeup asking after a wait, or a plain 「继续」. */
  async sendAdvanceWake(id: string, text: string, armingTurn: string): Promise<string> {
    const turnId = randomUUID();
    await this.startTurn(id, { text, autoContinuation: true }, { turnId, source: { advance: armingTurn }, displayText: text, claim: () => {} }, true);
    return turnId;
  }

  /** Marks the timeline: the quota came back and the daemon resent the failed turn by itself. */
  recordQuotaResume(id: string, resetsAt: string | null): void {
    this.emitThreadEvent(id, null, 'handover.resume', { ...(resetsAt ? { resetsAt } : {}) });
  }

  /** The person's 「额度恢复后自动继续」 on an exhausted turn, or its cancel. */
  async setResume(id: string, armed: unknown): Promise<AutoHandoverView & { resume: ResumeView | null }> {
    this.getThread(id);
    if (typeof armed !== 'boolean') throw new HttpError(400, 'resume must be boolean');
    if (armed) await this.quotaResume.arm(id, 'user');
    else this.quotaResume.drop(id);
    return { ...this.autoHandover.view(id), resume: this.quotaResume.view(id) };
  }

  /** The skills every agent instance on this machine can reach. Read-mostly, by the skills page. */
  readonly skills: SkillsManager;

  /** The MCP servers of every agent instance on this machine, and the one-entry writes the page asks for. */
  readonly mcp: McpManager;

  /** Every directory a thread may work in right now, the scratch area included. */
  private get workdirs(): string[] {
    return this.dirs.all();
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Directory browsing permissions include the personal directory, but not scratch threads. */
  get allowedWorkdirs(): string[] {
    return [...this.dirs.roots(), this.personal.directory()];
  }

  async listAgents(): Promise<AgentInfo[]> {
    const out: AgentInfo[] = [];
    const meta = new Map(this.agentMeta().map((m) => [m.id, m]));
    for (const [id, a] of this.adapters) {
      // The key is the instance id: a second account of the same CLI must not report the
      // adapter's own name, or the picker could not tell the two apart.
      const m = meta.get(id);
      const defaultPermissionMode = this.permissionDefault(id);
      out.push({
        id,
        label: a.label,
        icon: a.icon,
        ...(m?.adapter ? { adapter: m.adapter } : {}),
        ...(m?.account !== undefined ? { account: m.account } : {}),
        ...(m?.hidden !== undefined ? { hidden: m.hidden } : {}),
        available: await a.available(),
        ...(a.startLogin ? { login: 'wizard' as const } : a.loginCommand ? { login: 'terminal' as const } : {}),
        ...(m?.activeLogin ? { activeLogin: m.activeLogin } : {}),
        capabilities: { ...a.capabilities, prewarm: a.prewarm === true, ...(defaultPermissionMode ? { defaultPermissionMode } : {}) },
        ...(a.capabilities.streamBridge ? { streamBridgeEnabled: a.streamBridgeEnabled ?? false } : {}),
      });
    }
    return out;
  }

  /** The global remembered level when this agent supports it, otherwise its adapter default. */
  private permissionDefault(agent: string): PermissionMode | undefined {
    const adapter = this.adapters.get(agent);
    if (!adapter?.capabilities.permissionModes.length) return undefined;
    const remembered = this.store.hubSetting<unknown>(PERMISSION_DEFAULT_KEY, null);
    if (typeof remembered === 'string' && adapter.capabilities.permissionModes.includes(remembered as PermissionMode)) {
      return remembered as PermissionMode;
    }
    const own = adapter.capabilities.defaultPermissionMode;
    return own && adapter.capabilities.permissionModes.includes(own) ? own : undefined;
  }

  /** Validates against the agent being changed, then shares that choice with every compatible agent. */
  rememberPermissionDefault(agent: string, value: unknown): PermissionMode {
    const mode = this.validatePermissionMode(agent, value);
    this.store.saveHubSetting(PERMISSION_DEFAULT_KEY, mode);
    return mode;
  }

  /** Invalidate only metadata; running turns keep their existing adapter until they finish. */
  agentSettingsChanged(agent: string): void {
    this.diagnosticCache.delete(agent);
  }

  /** Commands for an agent. `cwd` selects project-level commands and must be an allowed workdir. */
  async listCommands(agent: string, cwd?: string): Promise<SlashCommand[]> {
    const adapter = this.adapters.get(agent);
    if (!adapter) throw new HttpError(404, `unknown agent: ${agent}`);
    const dir = cwd ? resolve(cwd) : undefined;
    if (dir && !isWithinWorkdirs(dir, this.workdirs)) throw new HttpError(400, 'cwd is not in the allowed workdirs');
    return adapter.commands(dir);
  }

  /**
   * Plan usage of an agent instance. The probe costs a CLI run (claude's takes seconds), so the
   * answer is reused for a minute and concurrent callers share one run.
   */
  agentQuota(agent: string, refresh = false, force = false): Promise<PlanQuota> {
    const adapter = this.adapters.get(agent);
    if (!adapter) throw new HttpError(404, `unknown agent: ${agent}`);
    if (!adapter.capabilities.quota || !adapter.fetchQuota) throw new HttpError(400, `${agent} has no plan usage to read`);
    const hit = this.quotaCache.get(agent);
    if (!refresh && hit && Date.now() - hit.at < QUOTA_TTL_MS) return hit.value;
    // Even a refresh does not probe right after the agent said it: the usage endpoint can turn a
    // probe away, and it would not know more.
    const observed = this.observedQuotaAt.get(agent);
    if (refresh && !force && hit && observed !== undefined && Date.now() - observed < OBSERVED_FRESH_MS) return hit.value;
    const value = adapter.fetchQuota().catch((err) => {
      // A failed probe is not worth caching; the next caller can try again right away.
      if (this.quotaCache.get(agent)?.value === value) this.quotaCache.delete(agent);
      throw err;
    });
    this.quotaCache.set(agent, { at: Date.now(), value });
    void value.then(q => { this.lastGoodQuota.set(agent, { at: Date.now(), quota: q }); this.publishQuota(agent, q); }).catch(() => undefined);
    return value;
  }

  /** Whether this instance has plan usage to read at all; a bridge to a third-party model has none. */
  readsQuota(agent: string): boolean {
    const adapter = this.adapters.get(agent);
    return !!adapter?.capabilities.quota && !!adapter.fetchQuota;
  }

  /** The last reading that came through, however old; null when none ever did. */
  lastQuota(agent: string): PlanQuota | null { return this.lastGoodQuota.get(agent)?.quota ?? null; }

  /** What the agent itself said while answering beats any probe: it feeds the same cache the
   *  probes fill, so decisions and the dashboard read one truth. */
  private observeQuota(agent: string, observed: PlanQuota): void {
    // The agent names its windows, not its plan; the plan a probe read still holds.
    const last = this.lastGoodQuota.get(agent)?.quota;
    const plan = observed.plan ?? last?.plan;
    // Nor does it name the balances of keys billed per use; those a probe read still hold too.
    const balances = observed.balances ?? last?.balances;
    const quota = { ...observed, ...(plan ? { plan } : {}), ...(balances ? { balances } : {}) };
    this.lastGoodQuota.set(agent, { at: Date.now(), quota });
    this.quotaCache.set(agent, { at: Date.now(), value: Promise.resolve(quota) });
    this.observedQuotaAt.set(agent, Date.now());
    this.publishQuota(agent, quota);
  }

  /** Sends a new reading to open pages, so quota shown anywhere moves as the agent answers. */
  private publishQuota(agent: string, quota: PlanQuota): void {
    const key = JSON.stringify([quota.windows, quota.balances ?? null, quota.plan ?? null, quota.note ?? null]);
    if (this.publishedQuota.get(agent) === key) return;
    this.publishedQuota.set(agent, key);
    const event: StoredEvent = { threadId: '', seq: 0, turnId: null, type: 'quota.updated', ts: new Date().toISOString(), data: { agent, quota } };
    for (const listener of this.listeners) listener(event);
  }

  /** The freshest reading a between-turn decision may trust: a recent one without a probe, a fresh
   *  probe when the reading is old, and — when even the probe fails — a reading up to `graceMs`
   *  old, for a near-limit check errs better on the side of acting than on waiting. */
  async decisionQuota(agent: string, maxAgeMs = 5 * 60_000, graceMs = 15 * 60_000): Promise<PlanQuota | null> {
    const last = this.lastGoodQuota.get(agent);
    if (last && Date.now() - last.at <= maxAgeMs) return last.quota;
    try {
      return await this.agentQuota(agent, true);
    } catch {
      const older = this.lastGoodQuota.get(agent);
      return older && Date.now() - older.at <= graceMs ? older.quota : null;
    }
  }

  /** Agents worth watching: those of running threads and threads active in the last quarter hour. */
  private quotaWatchAgents(): string[] {
    const agents = new Set<string>();
    for (const id of this.running.keys()) {
      const thread = this.store.getThread(id);
      if (thread) agents.add(thread.agent);
    }
    for (const row of this.store.activeThreadsSince(new Date(Date.now() - 15 * 60_000).toISOString())) {
      const thread = this.store.getThread(row.threadId);
      if (thread && !thread.archivedAt) agents.add(thread.agent);
    }
    return [...agents].filter(a => this.adapters.get(a)?.capabilities.quota).slice(0, 8);
  }

  /** Refreshes the watched agents' quota in the background, so between-turn decisions and the
   *  dashboard see usage move without a probe after every turn. */
  async refreshQuotas(): Promise<void> {
    for (const agent of this.quotaWatchAgents()) await this.agentQuota(agent, true).catch(() => undefined);
  }
  private startQuotaWatch(): void {
    const timer = setInterval(() => void this.refreshQuotas(), 3 * 60_000);
    timer.unref?.();
    this.quotaWatch = timer;
  }

  /**
   * Conversations the agent already has, in directories the hub is allowed to work in.
   * `threadId` is set for those that are already a thread here (including archived ones).
   */
  async listAgentSessions(agent: string): Promise<Array<AgentSessionSummary & { threadId: string | null }>> {
    const adapter = this.adapters.get(agent);
    if (!adapter) throw new HttpError(404, `unknown agent: ${agent}`);
    if (!adapter.capabilities.history || !adapter.listSessions) {
      throw new HttpError(400, `${agent} has no session history to import`);
    }
    const sessions = await adapter.listSessions();
    const allowed = new Map<string, boolean>();
    const workdirs = this.workdirs;
    return sessions
      // A session whose directory has since been removed cannot be continued, so it is not offered.
      .filter((s) => {
        if (!allowed.has(s.cwd)) allowed.set(s.cwd, !!s.cwd && isWithinWorkdirs(s.cwd, workdirs) && isDirectory(s.cwd));
        return allowed.get(s.cwd);
      })
      .map((s) => ({ ...s, threadId: this.store.findThreadByAgentSession(agent, s.id)?.id ?? null }))
      // An imported conversation stays visible even under an automatically generated directory;
      // only sessions nobody has brought in yet are noise.
      .filter((s) => s.threadId !== null || !isNoiseExternalSession(s, workdirs))
      // Newest first; sessions with no date go last.
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  }

  /**
   * Makes a thread out of a conversation the agent already has. Its past turns are written to the
   * event log once; the thread then continues the same agent session, so the terminal and the hub
   * keep sharing it.
   */
  async importSession(input: { agent?: unknown; sessionId?: unknown }): Promise<ThreadView> {
    const agent = String(input.agent ?? '');
    const sessionId = String(input.sessionId ?? '');
    const adapter = this.adapters.get(agent);
    if (!adapter) throw new HttpError(400, `unknown agent: ${agent}`);
    if (!adapter.capabilities.history) throw new HttpError(400, `${agent} has no session history to import`);
    const summary = adapter.getSession
      ? await adapter.getSession(sessionId)
      : adapter.listSessions
        // An explicit import names the session; the noise filter belongs to the lists, not here.
        ? (await adapter.listSessions()).find((s) => s.id === sessionId)
        : (await this.listAgentSessions(agent)).find((s) => s.id === sessionId);
    if (!summary || summary.id !== sessionId || !summary.cwd || !isWithinWorkdirs(summary.cwd, this.workdirs) || !isDirectory(summary.cwd)) {
      throw new HttpError(404, 'session not found, or it is outside the allowed workdirs');
    }
    const key = `${agent}:${sessionId}`;
    if (this.store.findThreadByAgentSession(agent, sessionId) || this.importing.has(key)) throw new HttpError(409, 'this session is already a thread');
    if (!adapter.loadHistory) throw new HttpError(400, `${agent} has no session history to import`);

    this.importing.add(key);
    try {
      const turns = await adapter.loadHistory(sessionId, summary.cwd);
      const title = (summary.title || turns[0]?.text || '').split('\n')[0].trim().slice(0, 60) || '导入的会话';
      const permissionMode = 'auto_edit'; // the same default a new thread gets
      const id = randomUUID();

      // Images are files, written before the database work so a failure there leaves nothing half-done.
      const images: StoredAttachment[][] = turns.map((turn) => {
        if (turn.images.length === 0) return [];
        try {
          return this.attachments.save(id, turn.images.slice(0, MAX_IMAGES)).stored;
        } catch {
          return []; // an image the hub would not accept is left out; the text still comes across
        }
      });

      const events: StoredEvent[] = [];
      try {
        this.store.transaction(() => {
          this.store.createThread({ id, agent, cwd: summary.cwd, title, permissionMode, model: null, effort: null });
          this.store.updateThread(id, { agentSessionId: sessionId, hubTurnAt: new Date().toISOString() });
          const add = (turnId: string | null, type: EventType, data: Record<string, unknown>) =>
            events.push(this.store.appendEvent(id, turnId, type, data));
          add(null, 'thread.created', { agent, cwd: summary.cwd, imported: true });
          turns.forEach((turn, i) => {
            const turnId = randomUUID();
            add(turnId, 'turn.started', { text: turn.text, imported: true, ...(images[i].length ? { images: images[i] } : {}) });
            for (const ev of turn.events) add(turnId, ev.type, ev.data);
            add(turnId, 'turn.done', { stopReason: 'end_turn', imported: true });
          });
        });
      } catch (err) {
        this.attachments.removeThread(id);
        throw err;
      }
      for (const ev of events) for (const l of this.listeners) l(ev);
      return this.threadView(id);
    } finally {
      this.importing.delete(key);
    }
  }

  /**
   * Copies a thread into a new one that can go its own way. The agent copies its side of the
   * conversation; the hub copies the event log and the images. With `turnId` the copy ends where
   * that turn ended, on both sides; without it, or when that turn is the last, it is the whole thread.
   */
  async forkThread(
    id: string,
    opts: {
      turnId?: string;
      worktree?: boolean;
      agent?: string;
      model?: string | null;
      effort?: string | null;
      speed?: string | null;
      permissionMode?: PermissionMode;
      grouped?: boolean;
      lightweight?: boolean;
      continueFromSource?: boolean;
      forkKind?: ForkKind | null;
      forkTag?: string | null;
      /** Mark the forked child as actively supervised by the topic root (dispatched sub-task). */
      supervised?: boolean;
      /** Explicit owning conversation for a supervised child (takeover differs from the fork source). */
      supervisedBy?: string;
      /** Independent review opening turn: omit project lessons, source anchors and directory hints. */
      review?: boolean;
      /** Marks the opening turn as swarm-dispatched so only the swarm scheduler retries its 429s. */
      swarm?: boolean;
      /** Preferred branch name or task text; sanitized into `calli/<slug>`. */
      branchName?: string;
      /** Title hint for the branch when no explicit branch name or tag yields a slug. */
      title?: string;
      firstMessage?: string;
      /** User-visible opening text when `firstMessage` contains hidden delivery instructions. */
      firstMessageDisplay?: string;
      images?: unknown[];
      references?: string[];
      /** Claim the source thread's collaboration seat (lead or member) atomically on the opening turn. */
      claimCollaboration?: boolean;
      /** Explicit failed turn id to carry over (defaults to the source's last turn when it ended in turn.error). */
      failedTurnId?: string;
      /** Wait until the opening turn is started before returning (used by auto-fork so queued turns transfer cleanly). */
      awaitStart?: boolean;
      /** Thread ID on which to record the inline `supervision.action` branch card (defaults to the source thread). */
      recordBranchOn?: string;
      /** Turn ID to attach the inline `supervision.action` branch card to when spawned mid-turn. */
      recordBranchTurnId?: string | null;
    } = {},
  ): Promise<ThreadView> {
    const thread = this.getThread(id);
    const adapter = this.adapters.get(thread.agent);
    const lightweight = opts.lightweight === true;
    const targetAgent = opts.agent && opts.agent.trim() ? opts.agent.trim() : thread.agent;
    const targetAdapter = this.adapters.get(targetAgent);
    // A full-history fork to another agent carries the whole conversation over, the way a resume
    // handover does, instead of copying it in the source agent's own format. A lightweight fork
    // starts a fresh session, so it may switch to any available agent or model directly.
    const across = targetAgent !== thread.agent;
    if (!adapter) throw new HttpError(400, `no such agent: ${thread.agent}`);
    if (lightweight && opts.turnId) throw new HttpError(400, 'a lightweight fork starts a fresh session and does not accept turnId');
    if (!lightweight) {
      if (!across && (!adapter.capabilities.fork || !adapter.forkSession)) throw new HttpError(400, `${thread.agent} cannot fork a conversation`);
      if (!thread.agentSessionId) throw new HttpError(400, 'there is nothing to fork yet; send a message first');
    }
    const running = this.running.has(id);
    if (!lightweight && running && !opts.turnId) throw new HttpError(409, 'wait for the running turn to finish before forking');
    if (!lightweight && across) {
      if (!(await this.canForkAcross(id, targetAgent))) throw new HttpError(400, `${thread.agent}'s conversation cannot be copied to ${targetAgent}`);
      if (opts.turnId) throw new HttpError(400, 'a fork to another agent copies the whole conversation; ask for no particular turn');
    }
    if (!targetAdapter) throw new HttpError(400, `no such agent: ${targetAgent}`);

    // Where the hub's copy stops, and which of its turns that is. Null: the whole thread.
    let cut: { upToSeq: number; hubIndex: number; hubKeys: string[] } | null = null;
    if (opts.turnId) {
      const starts = this.store.listEventsOfType(id, 'turn.started');
      const hubIndex = starts.findIndex((ev) => ev.turnId === opts.turnId);
      if (hubIndex < 0) throw new HttpError(404, 'no such turn in this thread');
      // A turn the user stopped is not a place to go on from: the agent may not have kept it at all.
      const end = this.store.listEventsOfType(id, 'turn.done').find((ev) => ev.turnId === opts.turnId);
      if (running && !end) throw new HttpError(409, 'wait for this turn to finish before forking from it');
      if (end?.data.stopReason === 'cancelled') throw new HttpError(409, 'this turn was stopped, so a copy cannot end there');
      if (hubIndex < starts.length - 1) {
        // Match only through the requested boundary. Later turns may be running or divergent, and
        // they are not part of the copy being made.
        const sessionTurns = this.sessionHubTurns(thread, starts[hubIndex].seq);
        cut = sessionTurns.complete
          ? { upToSeq: starts[hubIndex + 1].seq - 1, hubIndex: sessionTurns.prefixCount + hubIndex, hubKeys: sessionTurns.keys }
          : { upToSeq: starts[hubIndex + 1].seq - 1, hubIndex, hubKeys: starts.slice(0, hubIndex + 1).map((ev) => turnKey(String(ev.data.text ?? ''))) };
      }
    }

    const grouped = opts.grouped === true;
    const rawTag = typeof opts.forkTag === 'string' ? opts.forkTag.trim() : '';
    if (rawTag.length > 40) throw new HttpError(400, 'forkTag must be at most 40 characters');
    // Validate and resolve the target model BEFORE creating any git worktree or native agent
    // session so a rejected model never leaves an unowned worktree/branch behind.
    let copyModel: string | null;
    if (opts.model !== undefined) {
      copyModel = opts.model ? await this.validateModel(targetAgent, opts.model) : null;
    } else if (across) {
      copyModel = lightweight ? null : (await this.handoverModel(targetAgent, thread.model)) ?? null;
    } else {
      copyModel = thread.model;
    }
    const sameModel = !across && copyModel === thread.model;
    const copyEffort: string | null = opts.effort !== undefined
      ? (opts.effort ? await this.validateEffort(targetAgent, copyModel, opts.effort) : null)
      : (sameModel ? (thread.effort ?? null) : null);
    const copySpeed: string | null = opts.speed !== undefined
      ? (opts.speed ? await this.validateSpeed(targetAgent, copyModel, opts.speed) : null)
      : (sameModel ? (thread.speed ?? null) : null);
    const explicitImages = Array.isArray(opts.images) ? opts.images : [];
    const explicitReferences = Array.isArray(opts.references)
      ? opts.references.filter((r): r is string => typeof r === 'string' && r.length > 0)
      : [];
    if (explicitImages.length) await this.checkImages(targetAgent, copyModel, explicitImages);

    const copyId = randomUUID();
    // Where the copy runs. In place, it shares whatever worktree its source stands in.
    let cwd = thread.cwd;
    let worktree = thread.worktree;
    let added: { main: string; tree: Worktree } | null = null;
    const undoWorktree = async () => {
      if (added) await removeWorktree(added.main, added.tree).catch(() => undefined);
    };

    let forkedSessionId: string | null = null;
    try {
      const forkRef = !lightweight && cut ? await this.agentForkRef(thread, adapter, cut.hubIndex, cut.hubKeys) : undefined;
      if (opts.worktree) {
        if (!lightweight && across && !targetAdapter.capabilities.forkInto) throw new HttpError(400, WORKTREE_REFUSALS.agent);
        const plan = await this.worktreePlan(thread, lightweight);
        if (!plan.checkout) throw new HttpError(400, WORKTREE_REFUSALS[plan.reason]);
        const shortId = copyId.slice(0, 8);
        const naming = {
          branchName: opts.branchName,
          forkTag: rawTag,
          title: meaningfulTitle(opts.title),
          firstMessage: opts.firstMessage,
          text: meaningfulTitle(thread.title),
        };
        const category = classifyWorkCategory(naming);
        const slug = firstWorkSlug(
          opts.branchName,
          rawTag,
          meaningfulTitle(opts.title),
          opts.firstMessage,
          meaningfulTitle(thread.title),
        );
        const branch = await pickAvailableBranch(plan.checkout.main, slug, shortId, category);
        const tree = await addWorktree(plan.checkout, worktreeDirectoryLeaf(slug, copyId), { branch, category }).catch((err) => {
          throw new HttpError(500, `could not add a git worktree: ${err instanceof Error ? err.message : err}`);
        });
        added = { main: plan.checkout.main, tree };
        cwd = plan.checkout.prefix ? join(tree.root, plan.checkout.prefix) : tree.root;
        // `.worktrees` could be a link to somewhere else; where it really is still has to be allowed.
        if (!isWithinWorkdirs(cwd, this.workdirs)) throw new HttpError(400, WORKTREE_REFUSALS.outside_workdirs);
        worktree = { root: tree.root, branch: tree.branch, of: thread.worktree?.of ?? thread.cwd };
      }
      if (!lightweight) {
        if (across) {
          forkedSessionId = await this.importHandoverSession(id, targetAgent) ?? '';
          if (!forkedSessionId) throw new HttpError(502, `could not copy the conversation of ${thread.agent} to ${targetAgent}`);
        } else {
          // Not across: the guard above made sure the source agent can copy its own conversation.
          forkedSessionId = await adapter.forkSession!(thread.agentSessionId!, thread.cwd, forkRef, added ? cwd : undefined);
        }
      }
    } catch (err) {
      await undoWorktree();
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, `could not fork the ${thread.agent} session: ${err instanceof Error ? err.message : err}`);
    }

    if (!lightweight) this.attachments.copyThread(thread.id, copyId);
    const targetModes = targetAdapter.capabilities.permissionModes;
    const requestedPerm = opts.permissionMode && targetModes.includes(opts.permissionMode) ? opts.permissionMode : null;
    const acrossDefaultPerm = across && lightweight && targetAdapter.capabilities.defaultPermissionMode
      && targetModes.includes(targetAdapter.capabilities.defaultPermissionMode)
      ? targetAdapter.capabilities.defaultPermissionMode
      : null;
    const copyPermission = requestedPerm
      ?? acrossDefaultPerm
      ?? (targetModes.includes(thread.permissionMode as PermissionMode)
        ? thread.permissionMode
        : (targetModes.includes('ask') ? 'ask' : targetModes[0] ?? thread.permissionMode));
    const copyWorkMode = targetAdapter.capabilities.workModes?.includes(thread.workMode ?? 'execute')
      ? thread.workMode
      : 'execute';
    const forkTag = grouped && rawTag ? rawTag : null;
    const forkGroup = grouped ? this.forkGroupRoot(thread) : null;
    const forkKind: ForkKind | null = grouped
      ? (opts.forkKind ?? (lightweight ? 'handoff' : 'fork'))
      : (opts.forkKind ?? null);
    const supervised = Boolean(opts.supervised === true && forkGroup);
    let supervisedBy: string | null = null;
    if (supervised) {
      if (opts.supervisedBy) {
        supervisedBy = opts.supervisedBy;
      } else {
        const candidate = { ...thread, id: copyId, forkGroup } as ThreadRecord;
        if (this.topicSupervision.isEligibleSupervisor(candidate, thread.id)) {
          supervisedBy = thread.id;
        } else {
          // A pure worker or archived source cannot own its continuation. Keep the real owner
          // (root/handoff) instead of letting the superseded worker capture the new branch.
          supervisedBy = this.topicSupervision.effectiveSupervisorId(thread)
            ?? this.topicSupervision.defaultSupervisorId(candidate);
        }
      }
    }
    const explicitMessage = typeof opts.firstMessage === 'string' ? opts.firstMessage.trim() : '';
    const hasExplicitInput = Boolean(explicitMessage || explicitImages.length);
    const continueFromSource = opts.continueFromSource === true;
    const claimCollaboration = opts.claimCollaboration === true && Boolean(this.coordination?.metadata(id));
    // When continuing a thread whose last turn ended with an error (e.g. plan_exhausted), carry
    // over the interrupted user ask and its attachments so the user does not have to retype it.
    let failedStart: StoredEvent | undefined;
    if (lightweight && continueFromSource && !hasExplicitInput) {
      const targetTurnId = opts.failedTurnId ?? this.store.listTurns(thread.id).at(-1)?.turnId ?? null;
      if (targetTurnId) {
        const targetEvents = this.store.listTurnEvents(thread.id, targetTurnId);
        if (opts.failedTurnId || targetEvents.some((e) => e.type === 'turn.error')) {
          failedStart = targetEvents.find((e) => e.type === 'turn.started');
        }
      }
    }
    const failedAsk = failedStart ? askedText(String(failedStart.data.displayText ?? failedStart.data.text ?? '')).trim() : '';
    const firstMessage = explicitMessage || (continueFromSource && !explicitImages.length ? (failedAsk || '接着上面的事情继续做') : '');
    const copyTitle = claimCollaboration
      ? thread.title
      : grouped
        ? (explicitMessage ? explicitMessage.slice(0, 40) : forkTag || (continueFromSource || forkKind === 'handoff' ? `${thread.title}（继续）` : `${thread.title}（分叉）`))
        : `${thread.title}（分叉）`;
    try {
      this.store.transaction(() => {
        this.store.createThread({
          id: copyId,
          agent: targetAgent,
          cwd,
          title: copyTitle,
          permissionMode: copyPermission,
          workMode: copyWorkMode,
          speed: copySpeed,
          model: copyModel,
          effort: copyEffort,
          forkedFrom: thread.id,
          forkGroup,
          forkKind,
          forkTag,
          supervised,
          supervisedBy,
          worktree,
        });
        this.store.updateThread(copyId, { ...(forkedSessionId ? { agentSessionId: forkedSessionId } : {}), sectionId: thread.sectionId }, { touch: true });
        if (!lightweight) this.store.copyEvents(thread.id, copyId, cut?.upToSeq);
      });
    } catch (err) {
      if (!lightweight) this.attachments.removeThread(copyId);
      await undoWorktree();
      throw err;
    }
    // The last event of the copy: what comes before it was copied, what comes after is its own.
    this.emitThreadEvent(copyId, null, 'thread.updated', { forkedFrom: thread.id, ...(forkGroup ? { forkGroup } : {}), ...(forkKind ? { forkKind } : {}), ...(forkTag ? { forkTag } : {}), ...(supervised ? { supervised: true, supervisedBy } : {}), ...(added ? { worktree: { branch: added.tree.branch } } : {}) });
    if (continueFromSource || claimCollaboration) {
      this.quotaResume.drop(id);
      this.personal.inherit(id, copyId);
      this.references.inherit(id, copyId);
    }
    if (firstMessage || explicitImages.length) {
      let carriedImages: unknown[] = explicitImages;
      let carriedVideos: string[] = [];
      if (failedStart && !explicitImages.length) {
        this.attachments.copyThread(thread.id, copyId);
        carriedImages = ((failedStart.data.images ?? []) as Array<{ id: string }>).flatMap((img) => {
          const file = this.attachments.find(thread.id, img.id);
          return file ? [{ mimeType: file.mimeType, data: readFileSync(file.path).toString('base64') }] : [];
        });
        carriedVideos = ((failedStart.data.videos ?? []) as Array<{ id: string }>).map((v) => v.id);
      }
      const turnId = claimCollaboration ? randomUUID() : undefined;
      const hidden = Boolean(failedStart?.data.hiddenPrompt);
      const carriedPrompt = hidden
        ? String(failedStart!.data.text ?? firstMessage)
        : (claimCollaboration && failedStart?.data.coordination ? askedText(String(failedStart.data.text ?? firstMessage)).trim() || firstMessage : firstMessage);
      // Every supervised branch's first turn gets the same hidden project context, including
      // entries other than `calli related spawn`. It never replaces the person's displayed ask.
      const lessonContext = supervised && firstMessage && opts.review !== true
        ? await this.projectLessons.dispatchBlock(cwd, worktree?.of ?? null).catch(() => '')
        : '';
      const promptWithContext = lessonContext && !carriedPrompt.includes('<calli-project-lessons>')
        ? `${carriedPrompt}\n\n${lessonContext}`
        : carriedPrompt;
      const showOriginalAsk = hidden || promptWithContext !== carriedPrompt;
      const displayText = opts.firstMessageDisplay ?? (showOriginalAsk ? firstMessage || carriedPrompt : undefined);
      const started = this.startTurn(
        copyId,
        {
          text: promptWithContext,
          ...(displayText ? { displayText } : {}),
          ...(failedStart?.data.channel ? { channel: failedStart.data.channel as TurnChannel } : {}),
          ...(carriedImages.length ? { images: carriedImages } : {}),
          ...(carriedVideos.length ? { videos: carriedVideos } : {}),
          ...(explicitReferences.length ? { references: explicitReferences } : {}),
          ...(claimCollaboration ? { handoverFrom: id } : supervised ? {} : { fromUser: true }),
          ...(opts.review === true ? { review: true } : {}),
          ...(opts.swarm ? { swarm: true } : {}),
        },
        claimCollaboration && turnId
          ? {
              turnId,
              source: { handover: id },
              displayText: firstMessage,
              claim: () => this.coordination?.replaceHandoverMember(id, copyId, turnId),
            }
          : undefined,
      );
      if (opts.awaitStart) await started;
      else void started.catch(() => undefined);
    }
    if (supervised && grouped && !claimCollaboration) {
      const recordTarget = opts.recordBranchOn ?? thread.id;
      const recordTurn = opts.recordBranchTurnId ?? null;
      this.recordSupervisionAction(recordTarget, recordTurn, {
        action: 'branch',
        targetId: copyId,
        targetTitle: copyTitle,
        tag: forkTag,
        forkKind,
        wake: continueFromSource || forkKind === 'handoff' ? 'continued' : 'created',
        at: new Date().toISOString(),
      });
    }
    return this.threadView(copyId);
  }

  /**
   * Canonical root thread ID of a grouped fork family. If a thread is already a grouped fork,
   * reuse its root so forks never nest.
   */
  private forkGroupRoot(thread: ThreadRecord): string {
    return thread.forkGroup || thread.id;
  }

  /**
   * Collects every related conversation in the same grouped fork family, direct fork/handover
   * lineage, or attached collaboration (excluding `threadId` itself).
   */
  private collectForkFamily(threadId: string) {
    const self = this.store.getThread(threadId);
    if (!self) return null;
    const selfTeam = this.coordination?.familyMembers(threadId) ?? null;
    const teamRootRecord = selfTeam ? this.store.getThread(selfTeam.rootId) : null;
    const rootId = self.forkGroup ?? (selfTeam ? (teamRootRecord?.forkGroup || selfTeam.rootId) : self.id);
    const rootTeam = rootId !== threadId ? (this.coordination?.familyMembers(rootId) ?? null) : null;

    const teamById = new Map<string, NonNullable<typeof selfTeam>['members'][number]>();
    for (const m of [...(selfTeam?.members ?? []), ...(rootTeam?.members ?? [])]) {
      if (!teamById.has(m.id)) teamById.set(m.id, m);
    }

    const activeThreads = this.store.listThreads();
    const archivedThreads = this.store.listThreads({ archived: true });
    const all = [...activeThreads, ...archivedThreads];
    const byId = new Map(all.map((t) => [t.id, t]));
    const activeRank = new Map(activeThreads.map((t, index) => [t.id, index]));

    const ids = new Set<string>();
    const hasGroupedForks = Boolean(self.forkGroup) || all.some((t) => t.forkGroup === rootId);
    if (hasGroupedForks) {
      ids.add(rootId);
      for (const t of all) {
        if (t.forkGroup === rootId) ids.add(t.id);
      }
    }
    // Include direct fork/handover lineage (ancestors + direct children) for non-grouped forks.
    let cursor = self.forkedFrom ?? self.handover?.sourceId ?? null;
    while (cursor && !ids.has(cursor)) {
      ids.add(cursor);
      const parent = byId.get(cursor) ?? this.store.getThread(cursor);
      cursor = parent?.forkedFrom ?? parent?.handover?.sourceId ?? null;
    }
    for (const t of all) if (t.forkedFrom === threadId) ids.add(t.id);
    if (selfTeam) {
      ids.add(selfTeam.rootId);
      for (const m of selfTeam.members) ids.add(m.id);
    }
    if (rootTeam) {
      ids.add(rootTeam.rootId);
      for (const m of rootTeam.members) ids.add(m.id);
    }
    ids.delete(threadId);

    const entries = [...ids]
      .map((id) => {
        const record = byId.get(id) ?? null;
        const member = teamById.get(id) ?? null;
        if (!record && !member) return null;
        const kind: RelatedThreadKind = member
          ? 'team'
          : id === rootId && !record!.forkGroup
            ? 'root'
            : (record!.forkKind ?? (record!.agentSessionId && record!.forkedFrom ? 'fork' : 'handoff'));
        const remote = Boolean(member?.host && !record);
        const archived = Boolean(record?.archivedAt);
        const inActiveForkGroup = Boolean(
          record && !record.archivedAt && !member && hasGroupedForks && (record.id === rootId || record.forkGroup === rootId),
        );
        return {
          id,
          kind,
          record,
          member,
          remote,
          archived,
          inActiveForkGroup,
          rank: activeRank.get(id) ?? Number.MAX_SAFE_INTEGER,
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    return { rootId, hasGroupedForks, entries };
  }

  /**
   * Every thread ID in the same grouped fork family (and any collaboration on it),
   * so related conversations can read each other on demand via `calli history`.
   */
  forkFamilyIds(threadId: string): Set<string> {
    const family = this.collectForkFamily(threadId);
    if (!family) return new Set<string>();
    return new Set(family.entries.filter((e) => !e.remote).map((e) => e.id));
  }

  /** Complete sibling/family directory, including teammates and archived threads. */
  forkFamilyList(threadId: string): RelatedThreadListing {
    const family = this.collectForkFamily(threadId);
    if (!family) return { threadId, rootId: threadId, total: 0, active: 0, archived: 0, threads: [] };
    const localIds = family.entries.filter((e) => !e.remote).map((e) => e.id);
    const counts = this.store.turnCounts(localIds);

    const sorted = [...family.entries].sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      if (!a.archived && (a.kind === 'root') !== (b.kind === 'root')) return a.kind === 'root' ? -1 : 1;
      if (a.rank !== b.rank) return a.rank - b.rank;
      const timeA = a.record?.updatedAt ?? a.member?.updatedAt ?? '';
      const timeB = b.record?.updatedAt ?? b.member?.updatedAt ?? '';
      return timeB.localeCompare(timeA);
    });

    const threads: RelatedThreadItem[] = sorted.map((e) => {
      const status: 'running' | 'idle' = e.record
        ? (e.record.status === 'running' ? 'running' : 'idle')
        : (e.member?.status === 'running' ? 'running' : 'idle');
      return {
        id: e.id,
        kind: e.kind,
        title: e.record?.title ?? e.member?.title ?? e.member?.name ?? e.id,
        tag: e.record?.forkTag ?? null,
        agent: e.record?.agent ?? e.member?.agent ?? null,
        status,
        done: Boolean(e.record?.doneAt),
        archived: e.archived,
        turns: e.remote ? 0 : (counts.get(e.id) ?? 0),
        updatedAt: e.record?.updatedAt ?? e.member?.updatedAt ?? null,
        ...(e.member ? { memberName: e.member.name, ...(e.member.retired ? { retired: true } : {}) } : {}),
        ...(e.remote ? { remote: true } : {}),
        command: e.remote ? null : `calli history ${shellArgument(e.id)} --turns 6`,
      };
    });

    const archived = threads.filter((f) => f.archived).length;
    return {
      threadId,
      rootId: family.rootId,
      total: threads.length,
      active: threads.length - archived,
      archived,
      threads,
    };
  }

  /** Compact, on-demand directory of sibling conversations in the same grouped fork family. */
  private forkDirectoryBlock(thread: ThreadRecord, rawText = '', includeForIntent = false): string | null {
    const isChild = Boolean(thread.forkGroup && thread.forkGroup !== thread.id);
    const isPureWorker = Boolean(isChild && (thread.supervised || thread.forkKind === 'ask'));
    const hasCollaboration = Boolean(this.coordination?.metadata(thread.id));
    const family = this.collectForkFamily(thread.id);
    const hasFamily = Boolean(family && family.hasGroupedForks && family.entries.length);
    if (!hasFamily) {
      if (isPureWorker || hasCollaboration) return null;
      // Zero extra tokens on ordinary threads without branches unless the user explicitly invokes supervision/delegation.
      if (!includeForIntent && !detectDelegationIntent(rawText)) return null;
      return `<calli-forks>\n当前话题还没有受督办子分支。你可按需用 \`calli related spawn [--tag 标签] [--agent ID] [--model ID] [--effort 档位] [--permission 模式] [--choose] [--worktree] [--done 验收要点] --text-file -\` 拆出纯执行子分支（单层主从，子分支只干活不再套娃派生）；用户没点名实例时省略 --agent，按设置里的默认派发配置或已记住配置直派（无默认时先出选择卡；加 --choose 可重选）。新子分支自动纳入主对话督办与安全审批，也可用 \`calli related\` / \`answer\` / \`say\` / \`takeover\` / \`accept\` / \`stop\` / \`watch on\` 跟进（红线停下问人）。子分支完成后先在主对话内核验证据：不达标用 \`calli related say\` 打回续做，达标后用 \`calli related accept <id> [--note 摘要]\` 标为已完成并一句汇总交付；需要独立复核时用 \`calli related review <id>\` 派只读盲审，结论自动回写；怀疑漏做、缩小范围或越界时用 \`calli related drift <id>\` 派只读防漂移检查。派发或推进子分支后直接结束本轮，由 Calli 后台 \`watch\` 自动唤醒，不要调用自身的 \`schedule\`/定时器或 \`sleep\` 挂起当前轮去轮询子分支（需要定期巡检请用 \`calli related watch on --interval\`）。不复述子会话全文。\n</calli-forks>`;
    }

    const shown = family!.entries
      .filter((e) => e.inActiveForkGroup && e.record)
      .sort((a, b) => a.rank - b.rank)
      .slice(0, FORK_DIRECTORY_LIMIT);
    const shownIds = new Set(shown.map((e) => e.id));
    const omitted = family!.entries.filter((e) => !shownIds.has(e.id));
    const teamOmitted = omitted.filter((e) => e.kind === 'team').length;
    const archivedOmitted = omitted.filter((e) => e.archived).length;
    const notes: string[] = [];
    if (teamOmitted) notes.push(`${teamOmitted} 个协作`);
    if (archivedOmitted) notes.push(`${archivedOmitted} 个已归档`);

    if (!shown.length) {
      const detail = notes.length ? `（含 ${notes.join('、')}）` : '';
      return `<calli-forks>\n同话题共有 ${family!.entries.length} 个关联会话${detail}，查状态与待答项用 \`calli related\`，读历史用 \`calli history <id> --turns 6\`。\n</calli-forks>`;
    }

    const lines = shown.map(({ record: t }) => {
      const label = !t!.forkGroup ? `主会话「${t!.title}」` : t!.forkTag ? `[${t!.forkTag}] ${t!.title}` : t!.title;
      const waiting = this.pendingApprovals(t!.id).length > 0
        ? '等待审批'
        : this.inputs.waitingReason(t!.id) === 'plan'
          ? '计划待确认'
          : this.inputs.waitingReason(t!.id) === 'question'
            ? '等待回答'
            : null;
      const state = waiting ?? (t!.doneAt ? '已完成' : t!.status === 'running' ? '运行中' : t!.status === 'error' ? '出错' : '空闲');
      const supMark = !isPureWorker && t!.forkGroup && t!.supervised ? '，督办中' : '';
      return `- ${label}（id: ${t!.id}，状态: ${state}${supMark}）`;
    });
    if (omitted.length) {
      const extra = notes.length ? `，含 ${notes.join('、')}` : '';
      lines.push(`共 ${family!.entries.length} 个关联会话，此处仅列最近 ${shown.length} 个（另有 ${omitted.length} 个未列出${extra}），查看全部请用 \`calli related\`。`);
    }
    if (isPureWorker) {
      const workerRule = thread.supervised
        ? '\n你正在执行主对话派发的子任务：专注当前范围并在停下时写清结果、证据与 `[进度]` 状态；不要派生子分支、不要开启督办、不要干预其他会话；受督办子分支已静音，不要调用 `calli notify` 直接打扰用户，由主对话核验汇总后统一通知。'
        : '';
      return `<calli-forks>\n同话题关联会话（只读参考，按需用 \`calli history <id> --turns 6\` 读历史，平时勿主动读全文）：\n${lines.join('\n')}${workerRule}\n</calli-forks>`;
    }
    if (hasCollaboration) {
      return `<calli-forks>\n同话题关联会话（只读参考，查状态用 \`calli related\`，读历史用 \`calli history <id> --turns 6\`）：\n${lines.join('\n')}\n</calli-forks>`;
    }
    return `<calli-forks>\n同话题关联分支（按需使用，平时勿主动读全文；查状态与待答项用 \`calli related\`，读历史用 \`calli history <id> --turns 6\`）：\n${lines.join('\n')}\n用户要求派子分支/督促/推进/代选/验收或接手时：用 \`calli related\` 查进度、验收要点与待答选项；用 \`calli related answer <id> --request-id <req> --recommended|--option-id <opt> --reason <理由>\` 代选推荐项或安全单次审批（红线停下问人）；用 \`calli related say <id> --text-file - [--interrupt]\` 推进或验收打回；用 \`calli related spawn [--tag 标签] [--agent ID] [--model ID] [--effort 档位] [--permission 模式] [--choose] [--worktree] [--done 验收要点] --text-file -\` 开纯执行子分支（单层主从，未点名实例时省略 --agent，按默认派发配置直派或出选择卡；新分支自动督办与安全审批）；用 \`calli related takeover <id> [--agent A] [--model M] [--effort E] [--permission P] [--interrupt] [--done 验收要点] --text-file -\` 接手卡住/失败分支；核验达标后用 \`calli related accept <id> [--note 摘要]\` 标为已完成；需要独立复核时用 \`calli related review <id> [--agent A] [--model M] [--effort E]\` 派无历史上下文的只读盲审，结论自动回写；怀疑跑偏时用 \`calli related drift <id>\` 派同样无历史的只读防漂移检查；需持续盯或定时看时用 \`calli related watch on [--interval 分] [--goal ...]\`。派发或推进子分支后直接结束本轮，由 Calli 后台 \`watch\` 自动唤醒，不要调用自身的 \`schedule\`/定时器或 \`sleep\` 挂起当前轮去轮询子分支（需要定期巡检请用 \`calli related watch on --interval\`）。子分支完成后先在主对话内核验证据再向用户一句汇总，不复述子会话全文。\n</calli-forks>`;
  }

  /** What forking this thread can offer. Asked when the user reaches for the fork button, not before. */
  async forkOptions(id: string, opts: { lightweight?: boolean } = {}): Promise<ForkOptions> {
    const plan = await this.worktreePlan(this.getThread(id), opts.lightweight === true);
    if (!plan.checkout) return { worktree: { available: false, reason: plan.reason } };
    return {
      worktree: {
        available: true,
        branch: plan.checkout.branch,
        changes: await countChanges(plan.checkout.top).catch(() => 0),
      },
    };
  }

  /** Whether a copy of this thread could get a worktree of its own, and where its directory stands in git. */
  private async worktreePlan(
    thread: ThreadRecord,
    lightweight = false,
  ): Promise<{ checkout: Checkout; reason?: undefined } | { checkout: null; reason: NonNullable<ForkOptions['worktree']['reason']> }> {
    if (!lightweight && !this.adapters.get(thread.agent)?.capabilities.forkInto) return { checkout: null, reason: 'agent' };
    return this.checkoutFor(thread.cwd);
  }

  /** Where a directory stands in git, when a worktree can be added to its repository. */
  private async checkoutFor(cwd: string): Promise<{ checkout: Checkout; reason?: undefined } | { checkout: null; reason: 'not_git' | 'outside_workdirs' }> {
    const checkout = existsSync(cwd) ? await findCheckout(cwd) : null;
    if (!checkout) return { checkout: null, reason: 'not_git' };
    // Worktrees go under the repository's own directory, so that is what has to be allowed.
    if (!isWithinWorkdirs(checkout.main, this.workdirs)) return { checkout: null, reason: 'outside_workdirs' };
    return { checkout };
  }

  /**
   * What the agent needs to stop its copy where one of the hub's turns ended. The agent numbers
   * and names its turns its own way, so its history is read and lined up with the hub's by what
   * was asked in each turn. Undefined when the agent has nothing after that turn: then its whole
   * conversation is the copy.
   */
  private async agentForkRef(thread: ThreadRecord, adapter: AgentAdapter, hubIndex: number, hubKeys: string[]): Promise<string | undefined> {
    if (!adapter.capabilities.forkAt || !adapter.loadHistory || !thread.agentSessionId) {
      throw new HttpError(400, `${thread.agent} can only fork a whole conversation`);
    }
    const active = this.running.has(thread.id);
    const retryDelays = active ? [0, 50, 150] : [0];
    for (const delayMs of retryDelays) {
      // A second app-server can briefly see the active writer's history one turn behind. Only
      // retry that prefix case; a real text disagreement still fails immediately.
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const agentTurns = (await adapter.forkPoints?.(thread.agentSessionId, thread.cwd)) ?? await adapter.loadHistory(thread.agentSessionId, thread.cwd);
      const matched = matchTurns(agentTurns.map((t) => turnKey(t.text)), hubKeys, ThreadManager.SYNC_SKIP_TOLERANCE);
      const agentIndex = matched?.hubToAgent[hubIndex] ?? -1;
      if (agentIndex < 0) {
        if (matched && delayMs !== retryDelays.at(-1)) continue;
        break;
      }
      // During a live turn the read snapshot may end at this older boundary even though the writer
      // has already started another turn. Pass the explicit ref instead of cloning its moving tip.
      if (!active && agentIndex === agentTurns.length - 1) return undefined;
      const ref = agentTurns[agentIndex].forkRef;
      if (!ref) throw new HttpError(409, `${thread.agent} cannot stop a copy at this turn`);
      return ref;
    }
    throw new HttpError(409, `this turn is not in ${thread.agent}'s own history, so a copy cannot stop there`);
  }

  /** Where a stored image is on disk, for the HTTP layer to stream. */
  getAttachment(threadId: string, attachmentId: string): { path: string; mimeType: string; size: number } {
    this.getThread(threadId);
    const found = this.attachments.find(threadId, attachmentId);
    if (!found) throw new HttpError(404, 'attachment not found');
    return found;
  }

  async saveVideo(threadId: string, source: AsyncIterable<Uint8Array>, name: string): Promise<StoredVideo> {
    const thread = this.getThread(threadId);
    if (thread.archivedAt) throw new HttpError(409, 'this thread is archived');
    return this.attachments.saveVideo(threadId, source, name);
  }

  /** Counts a waiting message's uploads by kind; `videos` held only videos before other files were allowed. */
  private queuedUploads(threadId: string, ids: string[]): { videos: number; files?: number } {
    const files = ids.filter(id => { const found = this.attachments.find(threadId, id); return found && !isVideoType(found.mimeType); }).length;
    return { videos: ids.length - files, ...(files ? { files } : {}) };
  }

  async saveFile(threadId: string, source: AsyncIterable<Uint8Array>, name: string): Promise<StoredVideo> {
    const thread = this.getThread(threadId);
    if (thread.archivedAt) throw new HttpError(409, 'this thread is archived');
    return this.attachments.saveFile(threadId, source, name);
  }

  usageReport(hours: number, agent: string) { return this.store.telemetry.read(hours, agent); }
  usageCosts(hours: number, agent: string) { return this.store.telemetry.costReport(hours, agent); }
  usageDaily(agent: string, timeZone?: string) { return this.store.telemetry.daily(agent, timeZone); }

  activityReport(days: number, agent: string) { return this.store.activity.read(days, agent); }

  /** Keep log summaries until they change; disk checks expire after 30 seconds and share in-flight reads. */
  private readonly outputsCache = new Map<string, { seq: number; checkedAt: number | null; value: Promise<ThreadOutputs> }>();

  /** What the thread has produced over all its turns: changed files, and the pictures and files its answers name. */
  async threadOutputs(threadId: string): Promise<ThreadOutputs> {
    const thread = this.getThread(threadId);
    const latest = this.store.history.latest(threadId);
    const cached = this.outputsCache.get(threadId);
    if (cached && cached.seq === latest && (cached.checkedAt === null || Date.now() - cached.checkedAt < 30_000)) return cached.value;
    const read = async () => {
      if (cached && cached.seq === latest) return checkMissingFiles(await cached.value);
      const { diffs, answers, seq } = await this.store.outputSources(threadId);
      let cwdReal = thread.cwd;
      try { cwdReal = realpathSync(thread.cwd); } catch { /* The directory may have been removed. */ }
      const changes = changedFiles(diffs, thread.cwd, cwdReal);
      return checkMissingFiles({
        ...mentionedFiles(answers, thread.cwd, changes.files, cwdReal), seq,
        changes: { ...changes, files: changes.files.slice(0, MAX_OUTPUT_ITEMS).map(({ seq: _seq, ...file }) => file) },
      });
    };
    const entry: NonNullable<typeof cached> = {
      seq: latest, checkedAt: null,
      value: read().then(outputs => {
        entry.seq = outputs.seq;
        entry.checkedAt = Date.now();
        return outputs;
      }).catch(error => {
        if (this.outputsCache.get(threadId) === entry) this.outputsCache.delete(threadId);
        throw error;
      }),
    };
    this.outputsCache.delete(threadId);
    this.outputsCache.set(threadId, entry);
    if (this.outputsCache.size > 50) this.outputsCache.delete(this.outputsCache.keys().next().value!);
    return entry.value;
  }

  /**
   * The thread's session statistics: stored per-turn timing, tokens summed from the native usage
   * samples, and the running turn's progress computed fresh. Turns without a stored row — old
   * threads, imports, a turn that ended while the daemon was down — are computed once here and
   * then read from storage; the running turn is never stored, it is still growing.
   */
  threadStats(threadId: string): ThreadStats {
    this.getThread(threadId);
    const turns = this.store.listTurns(threadId);
    const runningTurnId = this.store.openTurn(threadId);
    const rows = this.store.telemetry.turnStatsRows(threadId);
    for (const turn of turns) {
      if (rows.has(turn.turnId)) continue;
      const row = this.computeTurnStats(threadId, turn.turnId);
      if (!row) continue;
      rows.set(turn.turnId, row);
      // The running turn is computed fresh on every read and never stored; it is still growing.
      if (turn.turnId !== runningTurnId) this.store.telemetry.recordTurnStats(threadId, turn.turnId, row);
    }
    return aggregateThreadStats({
      threadId,
      checkedAt: new Date().toISOString(),
      running: runningTurnId !== null,
      runningTurnId,
      turns,
      rows,
      tokens: this.store.telemetry.tokenSumsByTurn(threadId),
      compactions: this.store.compactionSummary(threadId),
    });
  }

  private computeTurnStats(threadId: string, turnId: string): TurnStatsRow | null {
    const events = this.store.turnEvents(threadId, turnId);
    if (!events.length) return null;
    const trace = buildTrace(events);
    return statsOfTrace(trace, trace.endedAt ?? events[events.length - 1].ts);
  }

  /** One turn of a thread as a trace, the last turn when none is named. */
  turnTrace(threadId: string, turnId?: string): TurnTrace {
    const thread = this.getThread(threadId);
    const turns = this.store.listTurns(threadId);
    const turn = turnId ? turns.find((t) => t.turnId === turnId) : turns[turns.length - 1];
    if (!turn) throw new HttpError(404, '这个线程没有这一轮');
    const trace = buildTrace(this.store.turnEvents(threadId, turn.turnId));
    return {
      threadId,
      turnId: turn.turnId,
      title: thread.title,
      agent: thread.agent,
      cwd: thread.cwd,
      models: trace.models.length ? trace.models : thread.model ? [thread.model] : [],
      // A turn that never ended and is not the one running now was cut off.
      status: trace.status === 'running' && (thread.status !== 'running' || turn !== turns[turns.length - 1]) ? 'cancelled' : trace.status,
      startedAt: turn.ts,
      endedAt: trace.endedAt,
      steps: trace.steps,
      segments: trace.segments,
      totals: trace.totals,
      turns: turns.map((t) => ({ turnId: t.turnId, ts: t.ts })),
    };
  }

  /**
   * The whole prompt a thread's conversation runs with, from the agent's own session file. Reading
   * it starts nothing and writes nothing; an agent that does not persist its prompt says so.
   */
  async threadSystemPrompt(threadId: string): Promise<SystemPrompt> {
    const thread = this.getThread(threadId);
    if (!thread) throw new HttpError(404, 'no such thread');
    const adapter = this.adapters.get(thread.agent);
    if (!adapter?.capabilities.systemPrompt || !adapter.readSystemPrompt) {
      throw new HttpError(400, `${thread.agent} 的会话文件不保存系统提示词`);
    }
    if (!thread.agentSessionId) throw new HttpError(400, '这个线程还没有会话');
    const prompt = await adapter.readSystemPrompt(thread.agentSessionId, thread.cwd);
    if (!prompt) throw new HttpError(404, '会话文件里没有系统提示词');
    return prompt;
  }

  /**
   * One tool call's complete output, read from the agent's own session file. The hub stores a
   * capped snapshot of every tool output (docs/tool-output-storage-design.md); this is how the
   * page gets past the cap when someone actually wants the whole thing. Reading changes nothing.
   */
  async threadToolOutput(threadId: string, turnId: string, detailId: number): Promise<{ output: string }> {
    const thread = this.getThread(threadId);
    if (!thread) throw new HttpError(404, 'no such thread');
    const detail = await this.store.history.detail(threadId, turnId, detailId) as { toolId?: string | null };
    if (!detail.toolId) throw new HttpError(404, '这个详情不是一次工具调用');
    const adapter = this.adapters.get(thread.agent);
    if (!adapter?.capabilities.history || !adapter.loadHistory) {
      throw new HttpError(400, `${thread.agent} 的会话历史不能从这里读取`);
    }
    if (!thread.agentSessionId) throw new HttpError(400, '这个线程还没有会话');
    const turns = await adapter.loadHistory(thread.agentSessionId, thread.cwd);
    for (const turn of turns) {
      for (const ev of turn.events) {
        if ((ev.type !== 'tool.update' && ev.type !== 'tool.end') || String((ev.data as Record<string, unknown>).id) !== detail.toolId) continue;
        const data = ev.data as Record<string, unknown>;
        const text = toolText(data.output, data.content);
        if (text) return { output: text };
      }
    }
    throw new HttpError(404, 'agent 会话里找不到这个工具的输出');
  }

  /** Whether one thread's full tool outputs can be read back from its agent session. */
  canReadToolOutput(threadId: string): boolean {
    const thread = this.getThread(threadId);
    const adapter = thread && this.adapters.get(thread.agent);
    return !!(thread?.agentSessionId && adapter?.capabilities.history && adapter.loadHistory);
  }

  agentDiagnostic(agent: string, refresh = false): Promise<unknown> {
    const adapter = this.adapters.get(agent);
    if (!adapter) throw new HttpError(404, '未知 agent 实例');
    const hit = this.diagnosticCache.get(agent);
    if (hit && (hit.pending || (!refresh && Date.now() - hit.at < 60000))) return hit.value;
    const entry = { at: Date.now(), pending: true, value: Promise.resolve<unknown>(null) };
    entry.value = (async () => {
      const base = { agent, label: adapter.label, capabilities: adapter.capabilities };
      try {
        if (!await adapter.available()) return { ...base, checkedAt: new Date().toISOString(), state: 'missing', message: '没有找到 CLI，请检查该实例的命令和 PATH。', version: null, protocol: null, models: [] };
        const runtime = await adapter.diagnose?.().catch(() => null);
        if (adapter.capabilities.modelCatalog === false) return {
          ...base, ...runtime, checkedAt: new Date().toISOString(), state: 'cli_only', models: [],
          message: 'CLI 可启动；原生接口不提供模型目录，沿用 CLI 默认设置。登录有效性以实际请求结果为准。',
        };
        try {
          const models = await this.adapterModels(adapter, refresh);
          return { ...base, ...runtime, checkedAt: new Date().toISOString(), state: models.length ? 'ready' : 'empty',
            message: models.length ? '模型读取成功。登录有效性以实际请求结果为准。' : 'CLI 可启动，但未返回可选模型。请检查原生 CLI 的登录、模型配置和套餐。', models };
        } catch (error) { return { ...base, ...runtime, checkedAt: new Date().toISOString(), ...diagnosticFailure(error), models: [] }; }
      } catch (error) { return { ...base, checkedAt: new Date().toISOString(), ...diagnosticFailure(error), models: [] }; }
    })().finally(() => { entry.pending = false; });
    this.diagnosticCache.set(agent, entry);
    return entry.value;
  }

  private splitCombinedModel(models: ModelOption[], model: string | null | undefined): { option: ModelOption; effort: EffortLevel } | null {
    if (!model || models.some((m) => m.id === model)) return null;
    for (const option of models) {
      for (const effort of option.efforts ?? []) {
        if (model === `${option.id}-${effort}`) return { option, effort };
      }
    }
    return null;
  }

  private migrateCombinedModels(agent: string, models: ModelOption[]): void {
    if (!models.length) return;
    for (const thread of [...this.store.listThreads(), ...this.store.listThreads({ archived: true })]) {
      if (thread.agent !== agent || !thread.model) continue;
      const split = this.splitCombinedModel(models, thread.model);
      if (!split) continue;
      this.store.updateThread(thread.id, { model: split.option.id, effort: (thread.effort as EffortLevel | null) ?? split.effort });
      this.emitThreadEvent(thread.id, null, 'thread.updated', {});
    }
    const saved = readModelPreferences(this.store.hubSetting<unknown>(DRAFT_MODEL_PREFERENCES_KEY, {}))[agent];
    const split = this.splitCombinedModel(models, saved?.model);
    if (split) this.rememberModelPreference(agent, { model: split.option.id, effort: (saved?.effort as EffortLevel | null) ?? split.effort });
  }

  private adapterModels(adapter: AgentAdapter, refresh = false): Promise<ModelOption[]> {
    const agent = [...this.adapters].find(([, current]) => current === adapter)?.[0];
    adapter.onModelsChanged = models => {
      // Instance ids can differ from adapter ids; removed/replaced instances must not publish.
      const id = [...this.adapters].find(([, current]) => current === adapter)?.[0];
      if (!id) return;
      this.migrateCombinedModels(id, models);
      const event: StoredEvent = { threadId: '', seq: 0, turnId: null, type: 'agent.modelsChanged',
        ts: new Date().toISOString(), data: { agent: id, models } };
      for (const listener of this.listeners) listener(event);
    };
    return adapter.models(refresh).then(models => {
      if (agent) this.migrateCombinedModels(agent, models);
      return models;
    });
  }

  async listModels(agent: string, refresh = false): Promise<ModelOption[]> {
    const adapter = this.adapters.get(agent);
    if (!adapter) throw new HttpError(404, `unknown agent: ${agent}`);
    return this.adapterModels(adapter, refresh);
  }

  /** Turns of any thread, archived ones too, in which the words were said. */
  search(query: unknown): SearchHit[] {
    return typeof query === 'string' ? this.store.searchText(query.slice(0, 200)) : [];
  }

  /**
   * One question to an agent, answered in a thread of its own that is archived from the start: it
   * never shows in the list, and the asking thread's agent and session are not touched. The answer
   * comes back as plain text. A turn that asks for an approval or a reply is stopped, since nobody
   * is there to give one; so is one that takes longer than `timeoutMs`. An AbortSignal stops this
   * exact question, including startup. `recordPrompt: false` omits its input from hub history;
   * native agent session retention is still owned by the adapter.
   */
  async askOnce(agent: string, text: string, opts: { model?: string | null; title?: string; timeoutMs?: number; signal?: AbortSignal; recordPrompt?: boolean } = {}): Promise<string> {
    opts.signal?.throwIfAborted();
    const adapter = this.adapters.get(agent);
    if (!adapter) throw new HttpError(400, `unknown agent: ${agent}`);
    const modes = adapter.capabilities.permissionModes;
    const permissionMode = modes.includes('ask') ? 'ask' : modes[0];
    const requestedModel = opts.model ? await this.validateModel(agent, opts.model) : null;
    const poolKey = `${agent}\0${requestedModel ?? ''}\0${permissionMode ?? ''}`;
    const pool = this.store.hubSetting<Record<string, string>>('askOnceThreads', {});
    const pooledId = pool[poolKey];
    const pooled = pooledId ? this.store.getThread(pooledId) : null;
    let thread: ThreadView;
    if (pooled && pooled.archivedAt && pooled.agent === agent && pooled.model === requestedModel
      && !this.running.has(pooled.id) && !this.backgroundThreads.has(pooled.id) && pooled.status !== 'running'
      && (!this.dirs.scratchRoot || pooled.cwd.startsWith(this.dirs.scratchRoot + sep))) {
      mkdirSync(pooled.cwd, { recursive: true });
      this.store.updateThread(pooled.id, { agentSessionId: null, title: opts.title ?? 'Calli' });
      thread = this.view(this.getThread(pooled.id));
    } else {
      thread = await this.createThread({
        agent, cwd: '', scratch: true, scratchCategory: 'ask', title: opts.title ?? 'Calli', model: requestedModel,
        permissionMode,
      });
      await this.updateThread(thread.id, { archived: true });
      if (!pooled) this.store.saveHubSetting('askOnceThreads', { ...pool, [poolKey]: thread.id });
    }
    this.backgroundThreads.add(thread.id);
    if (opts.recordPrompt === false) this.unrecordedQuestions.add(thread.id);
    const cancel = () => { void this.cancelTurn(thread.id).catch(() => undefined); };
    opts.signal?.addEventListener('abort', cancel, { once: true });
    let turnId: string | null = null;
    let stop: (() => void) | null = null;
    let timedOut = false;
    try {
      opts.signal?.throwIfAborted();
      const ended = new Promise<StoredEvent>((resolve, reject) => {
        // On timeout the turn is cancelled and its recorded end — `cancelled`, not a session error —
        // is awaited before the process is dropped in the finally below. The safety timer answers
        // if the agent never records anything at all.
        const timeoutMs = opts.timeoutMs ?? 120_000;
        const timer = setTimeout(() => {
          timedOut = true;
          void this.cancelTurn(thread.id).catch(() => undefined);
        }, timeoutMs);
        timer.unref?.();
        const safety = setTimeout(() => reject(new HttpError(504, 'the agent took too long to answer')), timeoutMs + 10_000);
        safety.unref?.();
        const unsubscribe = this.subscribe(ev => {
          if (ev.threadId !== thread.id) return;
          if (ev.type === 'approval.request' || ev.type === 'input.request') void this.cancelTurn(thread.id).catch(() => undefined);
          if (turnId && ev.turnId === turnId && turnOutcome(ev)) resolve(ev);
        });
        stop = () => { clearTimeout(timer); clearTimeout(safety); unsubscribe(); };
      });
      const started = await this.startTurn(thread.id, { text });
      if (!('turnId' in started) || !started.turnId) throw new HttpError(500, 'the question was not sent');
      turnId = started.turnId;
      if (opts.signal?.aborted) cancel();
      // The turn may have ended before its id was known here.
      const done = this.store.listTurnEvents(thread.id, turnId).find(e => turnOutcome(e));
      const end = done ?? await ended;
      const outcome = turnOutcome(end)!;
      opts.signal?.throwIfAborted();
      if (timedOut) throw new HttpError(504, 'the agent took too long to answer');
      if (outcome.outcome !== 'ok') throw new HttpError(502, outcome.message ?? `the agent's turn ended: ${outcome.outcome}`);
      return turnAnswer(this.store.listTurnEvents(thread.id, turnId), turnId).trim();
    } finally {
      (stop as (() => void) | null)?.();
      opts.signal?.removeEventListener('abort', cancel);
      this.unrecordedQuestions.delete(thread.id);
      this.backgroundThreads.delete(thread.id);
      // The answer is read from the store: the agent process and its scratch folder can go now, so
      // one question does not leave a resident process behind.
      await this.dropSession(thread.id, 'background_question_done');
      if (this.store.getThread(thread.id)) this.store.updateThread(thread.id, { agentSessionId: null });
      if (this.dirs.scratchRoot && thread.cwd.startsWith(this.dirs.scratchRoot + sep)) this.removeScratchDirectory(thread.cwd);
    }
  }

  /**
   * Writes a title the person or an extension gave to the agent's own session list: through the
   * live session where it can take one, else straight into the agent's store.
   */
  private syncNativeTitle(id: string, title: string): void {
    const live = this.sessions.get(id);
    if (live?.setTitle) { void live.setTitle(title).catch(() => undefined); return; }
    const thread = this.store.getThread(id);
    if (!thread?.agentSessionId || this.backgroundThreads.has(id)) return;
    void this.adapters.get(thread.agent)?.renameSessions?.([{ agentSessionId: thread.agentSessionId, cwd: thread.cwd, title }]).catch(() => undefined);
  }

  /**
   * Once per hub: the titles named before they were written back, into each agent's own list.
   * Titles the hub took from the first message are left alone; the agent has its own for those.
   */
  private async backfillNativeTitles(): Promise<void> {
    if (this.store.hubSetting('native_titles_v1', false)) return;
    const byAgent = new Map<string, Array<{ agentSessionId: string; cwd: string; title: string }>>();
    for (const thread of [...this.store.listThreads(), ...this.store.listThreads({ archived: true })]) {
      const by = this.store.titleBy(thread.id);
      if (!thread.agentSessionId || (by !== 'user' && by !== 'auto')) continue;
      const list = byAgent.get(thread.agent) ?? [];
      list.push({ agentSessionId: thread.agentSessionId, cwd: thread.cwd, title: thread.title });
      byAgent.set(thread.agent, list);
    }
    for (const [agent, entries] of byAgent) {
      await this.adapters.get(agent)?.renameSessions?.(entries).catch(() => undefined);
    }
    this.store.saveHubSetting('native_titles_v1', true);
  }

  /** A title an extension gave the thread. Marked as such, so a later automatic pass may revise it. */
  autoRename(id: string, title: string): ThreadView {
    const clean = title.trim();
    if (!clean) throw new HttpError(400, 'empty title');
    this.getThread(id);
    this.store.updateThread(id, { title: clean });
    this.store.setTitleBy(id, 'auto');
    this.syncNativeTitle(id, clean);
    this.emitThreadEvent(id, null, 'thread.updated', {});
    return this.threadView(id);
  }


  /** Who set the thread's title; see Store.titleBy. */
  titleBy(id: string) { return this.store.titleBy(id); }

  /** True while this thread's worktree still carries the automatic short-id branch. */
  worktreeBranchNeedsName(id: string): boolean {
    const branch = this.store.getThread(id)?.worktree?.branch;
    return Boolean(branch && isPlaceholderBranch(branch));
  }

  /**
   * Replaces a placeholder branch with one derived from a title or task text. The checkout stays
   * where it is. Every thread sharing the worktree has its stored branch updated and notified.
   * Returns null when there is no ASCII slug or any safety rule in renameWorktreeBranch refuses.
   */
  async renameWorktreeBranchFromText(id: string, text: string): Promise<string | null> {
    const thread = this.store.getThread(id);
    const tree = thread?.worktree;
    if (!tree || !isPlaceholderBranch(tree.branch) || !firstWorkSlug(text)) return null;
    const main = worktreeRepoMain(tree.root);
    if (!main) return null;
    const next = await renameGitWorktreeBranch(main, tree.root, tree.branch, text, { hints: [thread.title] });
    if (!next || next === tree.branch) return next;
    const records = [...this.store.listThreads(), ...this.store.listThreads({ archived: true })];
    for (const current of records) {
      if (!current.worktree || current.worktree.branch !== tree.branch || !samePath(current.worktree.root, tree.root)) continue;
      this.store.updateThread(current.id, { worktree: { ...current.worktree, branch: next } });
      this.emitThreadEvent(current.id, null, 'thread.updated', {});
    }
    return next;
  }

  listThreads(opts: { archived?: boolean } = {}): ThreadView[] {
    const threads = this.store.listThreads(opts);
    if (!threads.length) return [];
    const batch = this.createViewBatch(threads);
    return threads.map((t) => this.view(t, batch));
  }

  /** Lightweight running-thread summary across active and archived threads, merging in-memory turn starts. */
  listRunningThreads(): Array<{ id: string; title: string; agent: string }> {
    const out = new Map<string, { id: string; title: string; agent: string }>();
    for (const row of this.store.listRunningThreads()) out.set(row.id, row);
    for (const id of [...this.running.keys(), ...this.startingTurns.keys()]) {
      if (out.has(id)) continue;
      const thread = this.store.getThread(id);
      out.set(id, { id, title: thread?.title ?? id, agent: thread?.agent ?? '' });
    }
    return [...out.values()];
  }

  generalSettings(): GeneralSettings {
    const value = this.store.hubSetting<Partial<GeneralSettings> | null>('general.settings', null);
    return {
      startupPage: value?.startupPage === 'recent-thread' ? 'recent-thread' : 'new-thread',
      autoArchiveDays: storedAutoArchiveDays(value?.autoArchiveDays),
      autoDoneDays: storedAutoDoneDays(value?.autoDoneDays),
    };
  }

  compactionSettings(): CompactionSettings {
    return this.autoCompact.settings();
  }

  saveCompactionSettings(input: unknown): CompactionSettings {
    return this.autoCompact.saveSettings(input);
  }

  saveGeneralSettings(input: unknown): GeneralSettings {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'invalid general settings');
    const current = this.generalSettings();
    const raw = input as Partial<GeneralSettings>;
    const startupPage = raw.startupPage;
    if (startupPage !== 'new-thread' && startupPage !== 'recent-thread') throw new HttpError(400, 'invalid startup page');
    const autoArchiveDays = Object.hasOwn(raw, 'autoArchiveDays') ? parseAutoArchiveDays(raw.autoArchiveDays) : current.autoArchiveDays;
    const autoDoneDays = Object.hasOwn(raw, 'autoDoneDays') ? parseAutoDoneDays(raw.autoDoneDays) : current.autoDoneDays;
    const value: GeneralSettings = { startupPage, autoArchiveDays, autoDoneDays };
    this.store.saveHubSetting('general.settings', value);
    return value;
  }

  async draftModelPreferences(): Promise<DraftModelPreferences> {
    return readModelPreferences(this.store.hubSetting<unknown>(DRAFT_MODEL_PREFERENCES_KEY, {}));
  }

  /** Legacy clients send a map; merge its entries without deleting another device's choices. */
  async saveDraftModelPreferences(input: unknown): Promise<DraftModelPreferences> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'invalid draft model preferences');
    for (const [agent, value] of Object.entries(input)) {
      if (!this.adapters.has(agent) || !value || typeof value !== 'object') continue;
      const raw = value as DraftModelPreference;
      const model = typeof raw.model === 'string' ? await this.validateModelOrNull(agent, raw.model) : null;
      const effort = typeof raw.effort === 'string' ? await this.validateEffortOrNull(agent, model, raw.effort) : null;
      const speed = typeof raw.speed === 'string' ? await this.validateSpeedOrNull(agent, model, raw.speed) : null;
      this.rememberModelPreference(agent, { model, effort, speed });
    }
    return this.draftModelPreferences();
  }

  async patchDraftModelPreference(input: unknown): Promise<DraftModelPreference> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'invalid model preference');
    const { agent, ...raw } = input as { agent: string } & ModelPreferencePatch;
    if (!this.adapters.has(agent)) throw new HttpError(400, 'unknown agent');
    const patch: ModelPreferencePatch = {};
    for (const key of ['model', 'effort', 'speed'] as const) {
      if (raw[key] === undefined) continue;
      if (raw[key] !== null && (typeof raw[key] !== 'string' || !raw[key])) throw new HttpError(400, 'invalid model preference');
      patch[key] = raw[key];
    }
    if (!Object.keys(patch).length) throw new HttpError(400, 'empty model preference');
    const current = (await this.draftModelPreferences())[agent];
    const model = patch.model === undefined ? current?.model ?? null : patch.model;
    if (patch.model != null) await this.validateModel(agent, patch.model);
    if (patch.effort != null) await this.validateEffort(agent, model, patch.effort);
    if (patch.speed != null) await this.validateSpeed(agent, model, patch.speed);
    // Re-read after asynchronous validation; concurrent edits to other fields/instances survive.
    return this.rememberModelPreference(agent, patch);
  }

  private rememberModelPreference(agent: string, patch: ModelPreferencePatch): DraftModelPreference {
    const all = readModelPreferences(this.store.hubSetting<unknown>(DRAFT_MODEL_PREFERENCES_KEY, {}));
    const preference = applyModelPreference(all[agent], patch);
    this.store.saveHubSetting(DRAFT_MODEL_PREFERENCES_KEY, { ...all, [agent]: preference });
    return preference;
  }

  private async validateModelOrNull(agent: string, model: string): Promise<string | null> {
    try { return await this.validateModel(agent, model); }
    catch { return null; }
  }

  private async validateEffortOrNull(agent: string, model: string | null, effort: string): Promise<EffortLevel | null> {
    try { return await this.validateEffort(agent, model, effort); }
    catch { return null; }
  }

  private async validateSpeedOrNull(agent: string, model: string | null, speed: string): Promise<string | null> {
    try { return await this.validateSpeed(agent, model, speed); }
    catch { return null; }
  }

  /** Periodic housekeeping only archives conversations that do not currently need attention. */
  async autoArchiveOldThreads(now = new Date()): Promise<number> {
    const days = this.generalSettings().autoArchiveDays;
    if (days === null) return 0;
    const cutoff = now.getTime() - days * DAY_MS;
    let archived = 0;
    for (const thread of this.store.listThreads()) {
      const updatedAt = Date.parse(thread.updatedAt);
      // A thread the person marked done is closed by its own clock: N days after it was finished it
      // goes, however much later touches followed. New work reopens it (doneAt cleared) before this.
      const doneAt = thread.doneAt ? Date.parse(thread.doneAt) : NaN;
      const aged = (Number.isFinite(updatedAt) && updatedAt < cutoff)
        || (Number.isFinite(doneAt) && doneAt < cutoff);
      if (!aged) continue;
      if (thread.pinned || thread.unread || thread.status === 'running') continue;
      if (this.view(thread).waiting) continue;
      try {
        await this.updateThread(thread.id, { archived: true });
        archived++;
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) continue;
        throw error;
      }
    }
    return archived;
  }

  /**
   * Marks stale conversations done without archiving them. Pinned, busy, snoozed, assistant and
   * supervising threads stay open, as do roots whose children or collaborators are still unfinished.
   */
  async autoDoneOldThreads(now = new Date()): Promise<number> {
    const days = this.generalSettings().autoDoneDays;
    if (days === null) return 0;
    const cutoff = now.getTime() - days * DAY_MS;
    const threads = this.store.listThreads();
    const routerThreadId = this.personal.router.status().threadId;
    let marked = 0;
    for (const thread of threads) {
      if (thread.doneAt || thread.pinned) continue;
      const updatedAt = Date.parse(thread.updatedAt);
      if (!Number.isFinite(updatedAt) || updatedAt >= cutoff) continue;
      if (thread.status === 'running' || this.running.has(thread.id) || this.startingTurns.has(thread.id)) continue;
      if ((this.queues.get(thread.id)?.length ?? 0) > 0) continue;
      if (this.view(thread).waiting) continue;
      const snoozedUntil = thread.snoozedUntil ? Date.parse(thread.snoozedUntil) : NaN;
      if (Number.isFinite(snoozedUntil) && snoozedUntil > now.getTime()) continue;
      if (routerThreadId === thread.id) continue;
      if (this.topicSupervision.view(thread.id)?.active) continue;
      if (this.hasUnfinishedDependents(thread, threads)) continue;
      try {
        this.store.transaction(() => {
          // Finishing is not conversation activity: keep updatedAt so archive age still follows it.
          this.store.setThreadProgress(thread.id, { doneAt: now.toISOString(), report: null });
          this.store.updateThread(thread.id, { unread: false });
        });
        this.emitThreadEvent(thread.id, null, 'thread.updated', {});
        marked++;
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) continue;
        throw error;
      }
    }
    return marked;
  }

  /** Whether a topic root still has an open branch, direct fork or collaboration member. */
  private hasUnfinishedDependents(thread: ThreadRecord, active: ThreadRecord[]): boolean {
    for (const child of active) {
      if (child.id === thread.id || child.doneAt) continue;
      if (child.forkGroup === thread.id || child.forkedFrom === thread.id || child.handover?.sourceId === thread.id) return true;
    }
    const team = this.coordination?.familyMembers(thread.id);
    if (team?.rootId !== thread.id) return false;
    for (const member of team.members) {
      if (member.id === thread.id || member.retired) continue;
      const record = this.store.getThread(member.id);
      if (!record || (!record.archivedAt && !record.doneAt)) return true;
    }
    return false;
  }

  /**
   * Wakes the threads whose snooze ran out: each leaves quiet mode and, having something to look
   * at again, is marked unread — a waiting thread says so on its own the moment it wakes. The
   * records carry the snooze that ended, so callers can say which time came due.
   */
  async wakeSnoozedThreads(now = new Date()): Promise<ThreadRecord[]> {
    const due = this.store.listSnoozeDue(now.toISOString());
    for (const thread of due) {
      await this.updateThread(thread.id, { snoozedUntil: null, unread: true });
    }
    return due;
  }

  threadView(id: string): ThreadView {
    return this.view(this.getThread(id));
  }

  private createViewBatch(threads: ThreadRecord[]) {
    const childForkIds: string[] = [];
    for (const t of threads) {
      if (t.forkGroup && t.forkGroup !== t.id) childForkIds.push(t.id);
    }
    const approvalThreadIds = new Set<string>();
    for (const p of this.approvals.values()) approvalThreadIds.add(p.threadId);
    const pathCache = new Map<string, { real: string; resolved: string; gone: boolean }>();
    const resolvePath = (path: string) => {
      const hit = pathCache.get(path);
      if (hit) return hit;
      let entry: { real: string; resolved: string; gone: boolean };
      try {
        const real = realpathSync(path);
        entry = { real, resolved: real, gone: false };
      } catch {
        entry = { real: path, resolved: resolve(path), gone: true };
      }
      pathCache.set(path, entry);
      return entry;
    };
    const scratchRootReal = this.dirs.scratchRoot ? resolvePath(this.dirs.scratchRoot).resolved : null;
    const scratchRootPrefix = scratchRootReal ? (scratchRootReal.endsWith(sep) ? scratchRootReal : scratchRootReal + sep) : null;
    let cachedHabits: string | null = null;
    return {
      approvalThreadIds,
      resolvePath,
      scratchRootReal,
      scratchRootPrefix,
      habits: () => (cachedHabits ??= habitsPath()),
      autoHandover: this.autoHandover.viewSnapshot(),
      quotaResume: this.quotaResume.viewSnapshot(),
      autoRetry: this.autoRetry.viewSnapshot(),
      autoAdvance: this.autoAdvance.viewSnapshot(),
      supervision: this.topicSupervision.viewBatch(childForkIds) as TopicSupervisionViewBatch,
    };
  }

  private view(thread: ThreadRecord, batch?: ReturnType<ThreadManager['createViewBatch']>): ThreadView {
    const adapter = this.adapters.get(thread.agent);
    const resumeCommand =
      adapter && thread.agentSessionId
        ? `cd ${shellQuote(thread.cwd)} && ${adapter.resumeCommand(thread.agentSessionId)}`
        : null;
    let cwdReal = thread.cwd;
    let cwdResolved = thread.cwd;
    let cwdGone = false;
    if (batch) {
      const resolvedCwd = batch.resolvePath(thread.cwd);
      cwdReal = resolvedCwd.real;
      cwdResolved = resolvedCwd.resolved;
      cwdGone = resolvedCwd.gone;
    } else {
      try {
        cwdReal = realpathSync(thread.cwd);
        cwdResolved = cwdReal;
      } catch {
        // The directory is gone; the stored spelling is the best there is.
        cwdGone = true;
        cwdResolved = resolve(thread.cwd);
      }
    }
    let waitingReason: ThreadView['waitingReason'] = this.inputs.waitingReason(thread.id);
    if (batch) {
      if (batch.approvalThreadIds.has(thread.id)) waitingReason = 'approval';
    } else {
      for (const p of this.approvals.values()) if (p.threadId === thread.id) { waitingReason = 'approval'; break; }
    }
    const waiting = waitingReason !== null;
    const queued = (this.queues.get(thread.id) ?? []).map((q) => {
      // Only a mention with words of its own is named in the message the person will see; one left
      // blank is the lead's to assign, and the queue's chip follows that message, not the request.
      const targets = (q.mentions ?? []).flatMap((m) => {
        const value = m as { label?: unknown; id?: unknown; task?: unknown };
        if (typeof value.task !== 'string' || !value.task.trim()) return [];
        return typeof value.label === 'string' ? value.label : String(value.id ?? '');
      });
      return { id: q.id, text: q.voiceSummary ? '[语音结束总结]' : q.displayText ?? q.text, images: q.images.length, ...this.queuedUploads(thread.id, q.videos),
        ...(q.channel ? { channel: q.channel } : {}),
        ...(targets.length ? { targets } : {}), ...(q.error ? { error: q.error } : {}) };
    });
    // The terminal wrote to this session after the hub last did: the UI asks before sending more.
    const terminalActivity = thread.externalAt !== null && (thread.hubTurnAt === null || thread.externalAt > thread.hubTurnAt);
    let worktree: ThreadView['worktree'] = null;
    let projectGone = cwdGone;
    if (thread.worktree) {
      let ofReal = thread.worktree.of;
      projectGone = false;
      if (batch) {
        const resolvedOf = batch.resolvePath(thread.worktree.of);
        ofReal = resolvedOf.real;
        projectGone = resolvedOf.gone;
      } else {
        try {
          ofReal = realpathSync(thread.worktree.of);
        } catch {
          // As above.
          projectGone = true;
        }
      }
      worktree = { ...thread.worktree, ofReal };
    }
    const scratch = batch
      ? (batch.scratchRootReal !== null && (cwdResolved === batch.scratchRootReal || cwdResolved.startsWith(batch.scratchRootPrefix!)))
      : (this.dirs.scratchRoot !== null && isWithinWorkdirs(thread.cwd, [this.dirs.scratchRoot]));
    const runningSince = this.running.get(thread.id)?.since ?? null;
    const modelQueueState = this.modelQueues.get(thread.id);
    const modelQueue = modelQueueState ? {
      state: modelQueueState.state,
      position: modelQueueState.position,
      ...(modelQueueState.operation !== undefined ? { operation: modelQueueState.operation } : {}),
      ...(modelQueueState.message !== undefined ? { message: modelQueueState.message } : {}),
      updatedAt: modelQueueState.updatedAt,
    } : null;
    const failed = thread.status === 'error' ? this.store.lastTurnFailure(thread.id) : null;
    const failure = failed ? { code: failed.code, message: failed.message.slice(0, 500), at: failed.at } : null;
    const lastGood = this.recovery.get(thread.id);
    const restoredFailureAt = this.recovery.restoredFailureAt(thread.id);
    const failureDiagnosis = failed && restoredFailureAt !== failed.at ? {
      ...classifyTurnError(failed.code, failed.message),
      agentLabel: adapter?.label ?? thread.agent,
      rawError: failed.message.slice(0, 4000),
      at: failed.at,
      canRestoreLastGood: this.recovery.canRestore(thread),
    } : null;
    const isPureWorker = Boolean(thread.forkGroup && thread.forkGroup !== thread.id && (thread.supervised || thread.forkKind === 'ask'));
    const review = batch ? (batch.supervision.reviewsByTarget.get(thread.id) ?? null) : this.topicSupervision.reviewFor(thread.id);
    const reviewerOf = batch ? (batch.supervision.reviewsByReviewer.get(thread.id) ?? null) : this.topicSupervision.reviewForReviewer(thread.id);
    const drift = batch ? (batch.supervision.driftsByTarget.get(thread.id) ?? null) : this.topicSupervision.driftFor(thread.id);
    const driftCheckerOf = batch ? (batch.supervision.driftsByChecker.get(thread.id) ?? null) : this.topicSupervision.driftForChecker(thread.id);
    const thinResult = thread.forkGroup && thread.forkGroup !== thread.id
      ? this.topicSupervision.thinResultFor(thread.id, batch ? (batch.supervision.latestLifecycles.get(thread.id) ?? null) : undefined)
      : null;
    const supervision = isPureWorker
      ? null
      : (batch ? this.topicSupervision.viewFromWatches(thread.id, batch.supervision.watches) : this.topicSupervision.view(thread.id));
    return {
      ...thread,
      failure,
      lastGood,
      ...(restoredFailureAt ? { restoredFailureAt } : {}),
      failureDiagnosis,
      writing: thread.writing ? { ...thread.writing, habits: batch ? batch.habits() : habitsPath() } : null,
      autoHandover: { ...this.autoHandover.view(thread.id, batch?.autoHandover), resume: this.quotaResume.view(thread.id, batch?.quotaResume) },
      autoRetry: this.autoRetry.view(thread.id, batch?.autoRetry),
      advance: this.autoAdvance.view(thread.id, batch?.autoAdvance),
      followUp: this.autoAdvance.state(thread.id, batch?.autoAdvance),
      supervision,
      review,
      reviewStatus: review?.status ?? reviewerOf?.status ?? null,
      reviewTargetId: reviewerOf?.targetId ?? null,
      drift,
      driftTargetId: driftCheckerOf?.targetId ?? null,
      thinResult,
      worktree,
      resumeCommand,
      cwdReal,
      waiting,
      waitingReason,
      queued,
      modelQueue,
      terminalActivity,
      scratch,
      projectGone,
      runningSince,
      coordination: this.coordination?.metadata(thread.id),
    };
  }

  /**
   * The folders the file browser may stand on, most specific first: the thread's own directory,
   * the agent's folders for this session, this machine's project directories, and the home
   * directory. Read only, like every file the hub shows. Gone folders are left out.
   */
  private browseRoots(thread: ThreadRecord): Array<{ path: string; kind: 'thread' | 'session' | 'project' | 'home' }> {
    const adapter = this.adapters.get(thread.agent);
    const named: Array<[string, 'thread' | 'session' | 'project' | 'home']> = [
      [thread.cwd, 'thread'],
      ...(thread.agentSessionId
        ? (adapter?.artifactDirs?.(thread.agentSessionId) ?? []).map((path): [string, 'session'] => [path, 'session'])
        : []),
      ...this.dirs.roots().map((path): [string, 'project'] => [path, 'project']),
      [homedir(), 'home'],
    ];
    const roots: Array<{ path: string; kind: 'thread' | 'session' | 'project' | 'home' }> = [];
    const seen = new Set<string>();
    for (const [path, kind] of named) {
      let real: string;
      try {
        real = realpathSync(path);
      } catch {
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      roots.push({ path: real, kind });
    }
    return roots;
  }

  /**
   * The folders of the task itself, without the file browser's wider choice: the thread's own
   * directory and the agent's folders for this session. A borrowed tool's verified artifacts must
   * come from here, not from anywhere the browser may read.
   */
  private taskRoots(thread: ThreadRecord): Array<{ path: string; kind: 'thread' | 'session' | 'project' | 'home' }> {
    const adapter = this.adapters.get(thread.agent);
    const named: Array<[string, 'thread' | 'session']> = [
      [thread.cwd, 'thread'],
      ...(thread.agentSessionId
        ? (adapter?.artifactDirs?.(thread.agentSessionId) ?? []).map((path): [string, 'session'] => [path, 'session'])
        : []),
    ];
    const roots: Array<{ path: string; kind: 'thread' | 'session' | 'project' | 'home' }> = [];
    const seen = new Set<string>();
    for (const [path, kind] of named) {
      let real: string;
      try {
        real = realpathSync(path);
      } catch {
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      roots.push({ path: real, kind });
    }
    return roots;
  }

  /**
   * Where a path the page asked about really is, if the thread may show it: inside one of the
   * folders the file browser may stand on (see browseRoots), or with `task` scope, only the
   * thread's own directory and the agent's session folders. Symlinks are resolved first, so a
   * link inside cannot point the way out. Anything else is "not found", whether it exists or not.
   * `root` is the real path of the folder it was found in, which the file browser counts from.
   */
  resolveInThread(threadId: string, rawPath: unknown, notFound: HttpError, scope: 'browse' | 'task' = 'browse'): { real: string; root: string } {
    const thread = this.getThread(threadId);
    if (rawPath !== undefined && rawPath !== null && typeof rawPath !== 'string') throw new HttpError(400, 'path must be a string');
    if (typeof rawPath === 'string' && rawPath.length > 4096) throw new HttpError(400, 'path is too long');
    const given = !rawPath ? thread.cwd : expandHome(stripFileUrl(rawPath));

    let real: string;
    try {
      real = realpathSync(isAbsolute(given) ? given : resolve(thread.cwd, given));
    } catch {
      throw notFound;
    }
    for (const root of scope === 'browse' ? this.browseRoots(thread) : this.taskRoots(thread)) {
      if (real === root.path || real.startsWith(root.path.endsWith(sep) ? root.path : root.path + sep)) return { real, root: root.path };
    }
    throw notFound;
  }

  /** The folders the file browser can stand on, for the page's root switcher. */
  threadRoots(threadId: string): { roots: Array<{ path: string; kind: 'thread' | 'session' | 'project' | 'home' }> } {
    return { roots: this.browseRoots(this.getThread(threadId)) };
  }

  /**
   * An image file the agent made or mentioned, for showing it in the thread. Only files the thread
   * may show (see resolveReadableFile), and only real images: one of the four bitmap formats, or an SVG.
   */
  getThreadImage(threadId: string, rawPath: unknown): { path: string; mimeType: string; size: number } {
    const notFound = new HttpError(404, 'no such image in this thread');
    if (typeof rawPath !== 'string' || !rawPath) throw new HttpError(400, 'path is required');
    const { real } = this.resolveReadableFile(threadId, rawPath, notFound);

    const stat = statSync(real);
    if (!stat.isFile()) throw notFound;
    // There, but not something to show as a picture: the page says so instead of "not found".
    const notImage = new HttpError(415, 'not an image this hub shows');
    if (stat.size === 0 || stat.size > MAX_SERVED_IMAGE_BYTES) throw notImage;
    let head = Buffer.alloc(SNIFF_BYTES);
    const fd = openSync(real, 'r');
    try {
      head = head.subarray(0, readSync(fd, head, 0, head.length, 0));
    } finally {
      closeSync(fd);
    }
    const mimeType = sniffImageType(head) ?? (sniffSvg(head) && stat.size <= MAX_SERVED_SVG_BYTES ? 'image/svg+xml' : null);
    if (!mimeType) throw notImage;
    return { path: real, mimeType, size: stat.size };
  }

  /**
   * Any file the thread may read (see resolveReadableFile), for downloading or playing it: its
   * real path, size and the name to save it under. Unlike the image route this puts no ceiling on
   * size and does not care what kind of file it is — a download is a download, a video streams.
   */
  getThreadDownload(threadId: string, rawPath: unknown): { path: string; mimeType: string; size: number; name: string } {
    const notFound = new HttpError(404, 'no such file in this thread');
    if (typeof rawPath !== 'string' || !rawPath) throw new HttpError(400, 'path is required');
    const { real } = this.resolveReadableFile(threadId, rawPath, notFound);
    const stat = statSync(real);
    if (!stat.isFile()) throw notFound;
    return { path: real, mimeType: downloadType(real), size: stat.size, name: basename(real) };
  }

  /** One folder of the thread's directory, for the file browser. No path: the thread's directory itself. */
  async listThreadDir(threadId: string, rawPath: unknown): Promise<{ root: string; path: string } & Listing> {
    const { real, root } = this.resolveInThread(threadId, rawPath, new HttpError(404, 'no such folder in this thread'));
    if (!statSync(real).isDirectory()) throw new HttpError(404, 'no such folder in this thread');
    return { root, path: real, ...(await listDir(real)) };
  }

  /** Files under the thread's directory (or another browse root, when `rawPath` names one) whose path matches a search, relative to it. */
  async findThreadFiles(threadId: string, query: unknown, rawPath?: unknown): Promise<{ root: string; paths: string[]; truncated: boolean }> {
    if (typeof query !== 'string' || query.length > 200) throw new HttpError(400, 'q must be a short string');
    const { real } = this.resolveInThread(threadId, rawPath ?? null, new HttpError(404, 'the thread directory is gone'));
    return { root: real, ...(await findFiles(real, query)) };
  }

  /** One file of the thread's directory (or another allowed browse root), resolved and checked, for previews. */
  threadFile(threadId: string, rawPath: unknown, rootKey?: string): { real: string; rel: string; rootKey: string | null } {
    const notFound = new HttpError(404, 'no such file in this thread');
    const keyOf = (rootPath: string) => createHash('sha256').update(rootPath).digest('hex').slice(0, 12);
    if (rootKey !== undefined) {
      const thread = this.getThread(threadId);
      if (typeof rawPath !== 'string' || !rawPath || rawPath.length > 4096 || isAbsolute(rawPath)) throw notFound;
      const target = this.browseRoots(thread).find((r) => keyOf(r.path) === rootKey);
      if (!target) throw notFound;
      let real: string;
      try {
        real = realpathSync(resolve(target.path, rawPath));
      } catch {
        throw notFound;
      }
      const prefix = target.path.endsWith(sep) ? target.path : target.path + sep;
      if (real !== target.path && !real.startsWith(prefix)) throw notFound;
      if (!statSync(real).isFile()) throw notFound;
      return { real, rel: (real === target.path ? '' : real.slice(target.path.length + 1)).split(sep).join('/'), rootKey };
    }
    const thread = this.getThread(threadId);
    const { real, root } = this.resolveInThread(threadId, rawPath, notFound);
    if (!statSync(real).isFile()) throw notFound;
    const threadRoot = this.browseRoots(thread).find((r) => r.kind === 'thread')?.path;
    const key = root === threadRoot ? null : keyOf(root);
    return { real, rel: (real === root ? '' : real.slice(root.length + 1)).split(sep).join('/'), rootKey: key };
  }

  readThreadText(threadId: string, rawPath: unknown): { root: string; path: string; hash: string | null; editable: boolean } & TextFile {
    const notFound = new HttpError(404, 'no such file in this thread');
    if (typeof rawPath !== 'string' || !rawPath) throw new HttpError(400, 'path is required');
    // The person's notes open from any thread, editable; anything else as the file viewer allows.
    const note = isAbsolute(rawPath) || rawPath.startsWith('file://') ? noteFile(rawPath) : null;
    if (note) {
      this.getThread(threadId);
      const file = readText(note);
      const whole = file.text !== null && !file.truncated;
      return { root: this.threadView(threadId).cwdReal, path: note, ...file, editable: whole };
    }
    const { real, root } = this.resolveReadableFile(threadId, rawPath, notFound);
    if (!statSync(real).isFile()) throw notFound;
    const file = readText(real);
    // A whole text file gets a hash, so an edit can tell whether the file moved on under it.
    const whole = file.text !== null && !file.truncated;
    return { root, path: real, ...file, editable: whole && isEditableArticle(real, this.threadView(threadId).cwdReal) };
  }

  /** Starts writing mode, or moves it to another stage. Takes effect from the next message. */
  setWriting(threadId: string, stage: unknown): ThreadView {
    if (!isWritingStage(stage)) throw new HttpError(400, 'stage must be one of draft, second, third, figures, polish');
    const thread = this.getThread(threadId);
    const writing: WritingState = thread.writing
      ? { ...thread.writing, stage }
      : { stage, file: newestArticle(this.threadView(threadId).cwdReal) };
    this.store.setThreadWriting(threadId, writing);
    this.emitThreadEvent(threadId, null, 'thread.updated', {});
    return this.threadView(threadId);
  }

  /** Ends writing mode. The article stays where it is. */
  endWriting(threadId: string): ThreadView {
    this.getThread(threadId);
    this.store.setThreadWriting(threadId, null);
    this.emitThreadEvent(threadId, null, 'thread.updated', {});
    return this.threadView(threadId);
  }

  /**
   * The person's own edit of an article: only a `.md` under `writing/` in the thread's directory,
   * and only over the version they opened. The agent hears about it with its next message.
   */
  saveWritingText(threadId: string, rawPath: unknown, text: unknown, baseHash: unknown): { hash: string } {
    const notFound = new HttpError(404, 'no such file in this thread');
    if (typeof rawPath !== 'string' || !rawPath) throw new HttpError(400, 'path is required');
    const note = isAbsolute(rawPath) || rawPath.startsWith('file://') ? noteFile(rawPath) : null;
    if (note) {
      this.getThread(threadId);
      return saveArticle(note, text, baseHash);
    }
    const { real } = this.resolveInThread(threadId, rawPath, notFound);
    if (!statSync(real).isFile()) throw notFound;
    const cwdReal = this.threadView(threadId).cwdReal;
    if (!isEditableArticle(real, cwdReal)) throw new HttpError(403, 'only Markdown files under writing/ can be edited');
    const saved = saveArticle(real, text, baseHash);
    const writing = this.getThread(threadId).writing;
    if (writing) {
      this.store.setThreadWriting(threadId, { ...writing, file: real.slice(cwdReal.length + 1).split(sep).join('/'), edited: true });
      this.emitThreadEvent(threadId, null, 'thread.updated', {});
    }
    return saved;
  }

  /**
   * Beyond the thread's directory, any file this thread's completed answers name by absolute path
   * is readable on its own. A file that is not there is 404; one that is but was never named, 403,
   * so the page can tell a missing file from one it may not show.
   */
  private resolveReadableFile(threadId: string, rawPath: string, notFound: HttpError): { real: string; root: string } {
    const note = isAbsolute(rawPath) || rawPath.startsWith('file://') ? noteFile(rawPath) : null;
    if (note) return { real: note, root: this.threadView(threadId).cwdReal };
    try {
      return this.resolveInThread(threadId, rawPath, notFound);
    } catch (error) {
      if (error !== notFound) throw error;
    }
    let given = expandHome(stripFileUrl(rawPath));
    const path = resolve(this.getThread(threadId).cwd, given);
    const real = referencedFile(path);
    if (!real) throw notFound;
    if (!isAbsolute(given) || !this.store.referencesFile(threadId, path)) throw new HttpError(403, 'no answer in this thread names this file');
    // Keep the browser rooted in the project; the grant is only for this file, not its folder.
    return { real, root: this.threadView(threadId).cwdReal };
  }

  listSections(): SectionRecord[] {
    return this.store.listSections();
  }

  createSection(name: unknown): SectionRecord {
    return this.store.createSection(randomUUID(), this.sectionName(name));
  }

  renameSection(id: string, name: unknown): SectionRecord {
    if (!this.store.getSection(id)) throw new HttpError(404, 'section not found');
    this.store.renameSection(id, this.sectionName(name));
    return this.store.getSection(id)!;
  }

  /** Deletes a section. Its threads stay and are listed under their project again. */
  deleteSection(id: string): void {
    if (!this.store.getSection(id)) throw new HttpError(404, 'section not found');
    this.store.deleteSection(id);
  }

  private sectionName(name: unknown): string {
    const value = typeof name === 'string' ? name.trim() : '';
    if (!value) throw new HttpError(400, 'section name is empty');
    if (value.length > 40) throw new HttpError(400, 'section name is longer than 40 characters');
    return value;
  }

  quiet(id: string): { turnId: string } {
    const turnId = this.running.get(id)?.turnId;
    if (!turnId) throw new HttpError(409, 'quiet requires a running turn');
    this.quietTurns.add(turnId);
    return { turnId };
  }

  unquiet(id: string): void {
    const turnId = this.running.get(id)?.turnId;
    if (turnId) this.quietTurns.delete(turnId);
  }

  /**
   * Wires a durable `related finish` into the live adapter. Only adapters that explicitly implement
   * the safe tail cancel opt in; a later visible finish promotes the turn and disarms a pending one.
   */
  noteSupervisionFinish(threadId: string, turnId: string | null, visibility: 'silent' | 'user'): void {
    if (!turnId || this.running.get(threadId)?.turnId !== turnId) return;
    const adapter = this.adapters.get(this.getThread(threadId).agent) as AgentAdapter & {
      silentFinishShortCircuit?: boolean;
    } | undefined;
    if (adapter?.silentFinishShortCircuit !== true) return;
    const session = this.sessions.get(threadId) as (AgentSession & {
      requestSilentFinish?(): void;
      cancelSilentFinish?(): void;
    }) | undefined;
    if (visibility === 'user') session?.cancelSilentFinish?.();
    else if (!this.running.get(threadId)?.cancelRequested) session?.requestSilentFinish?.();
  }

  notice(id: string, text: unknown, confirmation = false, proactive = false): StoredEvent {
    this.getThread(id);
    if (typeof text !== 'string' || !text.trim() || [...text].length > 500) throw new HttpError(400, 'notice text must contain 1–500 characters');
    this.personal.review.recordNotice(id, this.running.get(id)?.turnId ?? null);
    if (!this.topicSupervision.isMutedChild(id)) this.store.updateThread(id, { unread: true });
    const event = this.store.appendEvent(id, this.running.get(id)?.turnId ?? null, 'agent.notice', { text, ...(confirmation ? { confirmation: true } : {}), ...(proactive ? { proactive: true } : {}) });
    for (const listener of this.listeners) listener(event);
    this.emitThreadEvent(id, null, 'thread.updated', {});
    return event;
  }

  // ---------- Plan page (todos) ----------

  /** Todos with their linked threads as full views, so chips can show agent, title and state. */
  listTodos(): Array<TodoRecord & { urgency: TodoUrgency; proposals: TodoProposal[]; threads: Array<ThreadView & { hostId?: string | null; hostLabel?: string | null }> }> {
    const todos = this.store.listTodos();
    if (!todos.length) return [];
    const proposalsByTodo = this.store.allOpenTodoProposals();
    const linksByTodo = this.store.allTodoThreads();
    const allLocalThreadIds: string[] = [];
    for (const todo of todos) {
      const links = linksByTodo.get(todo.id);
      if (!links) continue;
      for (const link of links) {
        if (!link.hostId) allLocalThreadIds.push(link.threadId);
      }
    }
    const threadRecords = allLocalThreadIds.length ? this.store.getThreadsByIds(allLocalThreadIds) : new Map<string, ThreadRecord>();
    const batch = threadRecords.size ? this.createViewBatch([...threadRecords.values()]) : undefined;
    const viewsById = new Map<string, ThreadView>();
    return todos.map((todo) => {
      const links = linksByTodo.get(todo.id) ?? [];
      const threads: Array<ThreadView & { hostId?: string | null; hostLabel?: string | null }> = [];
      for (const link of links) {
        if (link.hostId) {
          threads.push(this.personal.remoteThreadView(link.hostId, link.threadId, todo.updatedAt ?? todo.createdAt));
          continue;
        }
        let view = viewsById.get(link.threadId);
        if (!view) {
          const record = threadRecords.get(link.threadId);
          if (!record) continue;
          view = this.view(record, batch);
          viewsById.set(link.threadId, view);
        }
        threads.push(view);
      }
      return {
        ...todo,
        urgency: urgencyOf(todo),
        proposals: proposalsByTodo.get(todo.id) ?? [],
        threads,
      };
    });
  }

  createTodo(text: unknown, parentId?: unknown, fields: Record<string, unknown> = {}): TodoRecord {
    return this.personal.create({ ...fields, text, parentId });
  }

  updateTodo(id: string, patch: Record<string, unknown>): TodoRecord {
    return this.personal.update(id, patch);
  }

  deleteTodo(id: string, rev?: unknown): void {
    this.store.checkTodoRev(id, rev === undefined ? this.store.getTodo(id)?.rev : rev);
    this.store.deleteTodo(id);
    this.personal.mirrorTodoRemoval(id);
    this.broadcastTodo();
  }

  /**
   * Moves an item: reordering among its siblings, a plan becoming a sub-item of another (Tab), or a
   * sub-item coming back to the top level (Shift+Tab). Still one level: a plan with sub-items of its
   * own cannot go under another.
   */
  moveTodo(id: string, target: { parentId?: unknown; before?: unknown; rev?: unknown }): void {
    const todo = this.store.checkTodoRev(id, target.rev === undefined ? this.store.getTodo(id)?.rev : target.rev);
    const parent = target.parentId == null ? null : this.todoParent(target.parentId);
    if (parent?.id === id) throw new HttpError(400, '不能放到自己下面');
    if (parent && this.store.listTodos().some((t) => t.parentId === id)) throw new HttpError(400, '有子项的计划不能变成子项');
    let before: string | null = null;
    if (target.before != null) {
      if (typeof target.before !== 'string') throw new HttpError(400, 'before must be a string');
      const sibling = this.store.getTodo(target.before);
      if (!sibling || sibling.parentId !== (parent?.id ?? null)) throw new HttpError(400, 'before is not in that list');
      if (sibling.id !== id) before = sibling.id;
    }
    this.store.moveTodo(id, parent?.id ?? null, before);
    this.broadcastTodo();
  }

  linkTodoThread(id: string, threadId: unknown, rev?: unknown): void {
    this.store.checkTodoRev(id, rev === undefined ? this.store.getTodo(id)?.rev : rev);
    this.getThread(this.threadId(threadId));
    this.store.linkTodoThread(id, this.threadId(threadId));
    this.store.updateTodo(id, {});
    this.broadcastTodo();
  }

  unlinkTodoThread(id: string, threadId: unknown, rev?: unknown): void {
    this.store.checkTodoRev(id, rev === undefined ? this.store.getTodo(id)?.rev : rev);
    this.store.unlinkTodoThread(id, this.threadId(threadId));
    this.store.updateTodo(id, {});
    this.broadcastTodo();
  }

  /** A todo's parent must exist and be top level: plans have children, children do not. */
  private todoParent(parentId: unknown): TodoRecord {
    if (typeof parentId !== 'string') throw new HttpError(400, 'parentId must be a string');
    const parent = this.store.getTodo(parentId);
    if (!parent) throw new HttpError(404, 'todo not found');
    if (parent.parentId) throw new HttpError(400, '子项下不能再建子项');
    return parent;
  }

  private threadId(threadId: unknown): string {
    if (typeof threadId !== 'string' || !threadId) throw new HttpError(400, 'threadId is required');
    return threadId;
  }

  /** Plan-page changes are not thread events: they go to listeners only, without an event log. */
  broadcastTodo(): void {
    const ev: StoredEvent = { threadId: '', seq: 0, turnId: null, type: 'todo.updated', ts: new Date().toISOString(), data: {} };
    for (const l of this.listeners) l(ev);
  }

  getThread(id: string): ThreadRecord {
    const t = this.store.getThread(id);
    if (!t) throw new HttpError(404, 'thread not found');
    return t;
  }

  async updateThread(
    id: string,
    updates: {
      /** Only an explicit composer edit changes defaults for future threads. */
      rememberModelChoice?: boolean;
      title?: string;
      pinned?: boolean;
      workMode?: WorkMode;
      speed?: string | null;
      permissionMode?: string;
      model?: string | null;
      effort?: string | null;
      archived?: boolean;
      sectionId?: string | null;
      unread?: boolean;
      /** A future time the thread goes quiet until; null wakes it at once. */
      snoozedUntil?: string | null;
      done?: boolean;
      /** The person places the thread on the board; it stands until a later turn reports again. */
      stage?: ProgressStage;
      /** Root topic id to nest under, or null to promote a derived thread to a standalone topic. */
      forkGroup?: string | null;
      /** Kind of derived thread nested under a topic. */
      forkKind?: ForkKind | null;
      /** Short purpose tag for a forked sub-conversation. */
      forkTag?: string | null;
      /** Explicitly enroll or release a child branch from topic main-chat supervision. */
      supervised?: boolean;
      /** Explicit owner for enrollment; omitted keeps a valid existing owner or resolves the default. */
      supervisedBy?: string | null;
    },
  ): Promise<ThreadView> {
    const thread = this.getThread(id);
    const rememberChoice = updates.rememberModelChoice === true &&
      (updates.model !== undefined || updates.effort !== undefined || updates.speed !== undefined);
    if (rememberChoice && updates.model !== undefined) {
      const saved = applyModelPreference((await this.draftModelPreferences())[thread.agent], { model: updates.model });
      updates = {
        ...updates,
        effort: updates.effort !== undefined ? updates.effort : saved.effort === null ? null : await this.validateEffortOrNull(thread.agent, updates.model, saved.effort),
        speed: updates.speed !== undefined ? updates.speed : saved.speed === null ? null : await this.validateSpeedOrNull(thread.agent, updates.model, saved.speed),
      };
    }
    const patch: Record<string, unknown> = {};
    if (updates.done !== undefined) {
      if (typeof updates.done !== 'boolean') throw new HttpError(400, 'done must be true or false');
      // The person's word; whatever the agent said before no longer stands.
      this.store.setThreadProgress(id, { doneAt: updates.done ? (thread.doneAt ?? new Date().toISOString()) : null, report: null });
    }
    if (updates.stage !== undefined) {
      if (updates.done !== undefined) throw new HttpError(400, 'set done or stage, not both');
      if (!PROGRESS_STAGES.includes(updates.stage)) throw new HttpError(400, 'stage must be backlog, doing, blocked or review');
      this.store.setThreadProgress(id, { doneAt: null, report: { stage: updates.stage, note: '', at: new Date().toISOString(), by: 'user' } });
    }
    if (updates.forkGroup !== undefined) {
      if (updates.forkGroup === null) {
        patch.forkGroup = null;
        patch.forkKind = null;
        patch.supervised = false;
        if (updates.forkTag === undefined) patch.forkTag = null;
      } else if (typeof updates.forkGroup === 'string' && updates.forkGroup.trim()) {
        const parent = this.store.getThread(updates.forkGroup.trim());
        if (!parent) throw new HttpError(400, 'forkGroup thread not found');
        const rootId = this.forkGroupRoot(parent);
        patch.forkGroup = rootId === id ? null : rootId;
        if (patch.forkGroup === null) patch.supervised = false;
      } else {
        throw new HttpError(400, 'forkGroup must be a thread id or null');
      }
    }
    const groupChanged = updates.forkGroup !== undefined && patch.forkGroup !== thread.forkGroup;
    if (updates.supervised !== undefined || (groupChanged && thread.supervised === true)) {
      if (updates.supervised !== undefined && typeof updates.supervised !== 'boolean') {
        throw new HttpError(400, 'supervised must be true or false');
      }
      const effectiveGroup = patch.forkGroup !== undefined ? patch.forkGroup : thread.forkGroup;
      const nextSupervised = updates.supervised !== undefined
        ? updates.supervised
        : Boolean(patch.supervised ?? thread.supervised);
      if (updates.supervised === true && (!effectiveGroup || effectiveGroup === id)) {
        throw new HttpError(400, 'only a child branch inside a topic can be marked supervised');
      }
      if (updates.supervised === true && thread.supervised !== true && this.topicSupervision.isActiveSupervisor(id)) {
        throw new HttpError(409, '该分支正在独立督办自己的子任务，不能将其作为子分支干预或纳入督办');
      }
      patch.supervised = nextSupervised;
      if (!nextSupervised) {
        patch.supervisedBy = null;
        this.topicSupervision.clearThreadFallbackTimers(id);
      } else {
        const candidate = { ...thread, ...patch } as ThreadRecord;
        const requestedOwner = typeof updates.supervisedBy === 'string' && updates.supervisedBy.trim()
          ? updates.supervisedBy.trim()
          : null;
        if (requestedOwner) {
          if (!this.topicSupervision.isEligibleSupervisor(candidate, requestedOwner)) {
            throw new HttpError(400, 'supervisedBy must be an active non-worker conversation in the same topic');
          }
          patch.supervisedBy = requestedOwner;
        } else {
          const currentOwnerValid = thread.supervisedBy
            && this.topicSupervision.effectiveSupervisorId(thread) === thread.supervisedBy
            && patch.forkGroup === undefined;
          if (!currentOwnerValid) {
            patch.supervisedBy = this.topicSupervision.defaultSupervisorId(candidate);
          }
        }
      }
    }
    if (patch.forkGroup === null) this.topicSupervision.clearThreadFallbackTimers(id);
    if (updates.forkKind !== undefined) {
      if (updates.forkKind !== null && !['fork', 'handoff', 'ask'].includes(updates.forkKind)) {
        throw new HttpError(400, 'forkKind must be fork, handoff, ask or null');
      }
      patch.forkKind = updates.forkKind;
    }
    if (updates.forkTag !== undefined) {
      if (updates.forkTag !== null && typeof updates.forkTag !== 'string') throw new HttpError(400, 'forkTag must be a string or null');
      const trimmed = typeof updates.forkTag === 'string' ? updates.forkTag.trim() : '';
      if (trimmed.length > 40) throw new HttpError(400, 'forkTag must be at most 40 characters');
      patch.forkTag = trimmed || null;
    }
    if (updates.speed !== undefined) {
      patch.speed = updates.speed === null ? (thread.speed ? 'default' : null) : await this.validateSpeed(thread.agent, updates.model === undefined ? thread.model : updates.model, updates.speed);
    } else if (updates.model !== undefined && thread.speed) {
      const adapter = this.adapters.get(thread.agent)!;
      const option = await this.modelOption(adapter, updates.model);
      if (!option?.speeds?.some(s => s.id === thread.speed)) patch.speed = 'default';
    }
    if (updates.title !== undefined) patch.title = String(updates.title).trim() || thread.title;
    if (updates.pinned !== undefined) patch.pinned = Boolean(updates.pinned);
    if (updates.sectionId !== undefined) {
      if (updates.sectionId !== null && !this.store.getSection(updates.sectionId)) {
        throw new HttpError(400, 'section not found');
      }
      patch.sectionId = updates.sectionId;
    }
    if (updates.archived !== undefined) {
      if (updates.archived && this.running.has(id)) {
        throw new HttpError(409, 'stop the running turn before archiving this thread');
      }
      // Archiving stops the agent process. The record and the agent's session stay, so it can come back.
      if (updates.archived) {
        this.autoRetry.drop(id);
        await this.dropSession(id, 'archived');
      }
      patch.archivedAt = updates.archived ? (thread.archivedAt ?? new Date().toISOString()) : null;
    }
    if (updates.unread !== undefined) {
      if (typeof updates.unread !== 'boolean') throw new HttpError(400, 'unread must be true or false');
      patch.unread = updates.unread;
    }
    if (updates.snoozedUntil !== undefined) {
      // Only a time still to come quiets a thread; a wrong type or a past time is refused, not rounded.
      if (updates.snoozedUntil !== null && typeof updates.snoozedUntil !== 'string') throw new HttpError(400, 'snoozedUntil must be a time or null');
      const at = updates.snoozedUntil === null ? null : Date.parse(updates.snoozedUntil);
      if (at !== null && (!Number.isFinite(at) || at <= Date.now())) throw new HttpError(400, 'snoozedUntil must be a future time');
      patch.snoozedUntil = at === null ? null : new Date(at).toISOString();
    }
    if (updates.workMode !== undefined) {
      const mode = this.validateWorkMode(thread.agent, updates.workMode);
      if (this.running.has(id) || this.changingModes.has(id)) throw new HttpError(409, '请等待当前轮结束后切换模式');
      if (updates.permissionMode !== undefined || updates.model !== undefined || updates.effort !== undefined || updates.speed !== undefined) throw new HttpError(400, '请单独修改工作模式');
      this.changingModes.add(id);
      try {
        const session = this.sessions.get(id);
        if (session?.setWorkMode) await session.setWorkMode(mode);
        else if (session) await this.dropSession(id, 'work_mode_changed');
        this.store.updateThread(id, { workMode: mode });
      } finally { this.changingModes.delete(id); }
      patch.workMode = mode;
    }
    if (updates.permissionMode !== undefined) {
      const mode = this.validatePermissionMode(thread.agent, updates.permissionMode);
      patch.permissionMode = mode;
      // Taking manual control of the permission level disarms this thread's background gate for good.
      if (thread.researchTrigger?.readonlyAuto === true) {
        const { readonlyAuto: _readonlyAuto, ...researchTrigger } = thread.researchTrigger;
        patch.researchTrigger = researchTrigger;
        // Disarm before awaiting the adapter: an approval arriving while the session switches
        // modes must not read the stale flag and auto-resolve after the person took control.
        this.store.updateThread(id, { researchTrigger });
      }
      // A live session switches now; otherwise the next session starts with the new level.
      const session = this.sessions.get(id);
      if (session?.setPermissionMode) await session.setPermissionMode(mode);
    }
    if (updates.model !== undefined) {
      if (updates.model === null) {
        // Back to the agent's own default: only a restart can do that.
        patch.model = null;
        if (thread.model !== null) await this.restartForChange(thread, 'model');
      } else {
        const model = await this.validateModel(thread.agent, updates.model);
        patch.model = model;
        await this.applyLive(thread, 'model', (s) => s.setModel?.(model) ?? Promise.resolve(false));
      }
    }
    // Effort is checked against the model the thread will have after this update.
    const nextModel = patch.model !== undefined ? (patch.model as string | null) : thread.model;
    if (updates.effort !== undefined) {
      if (updates.effort === null) {
        patch.effort = null;
        if (thread.effort !== null) await this.restartForChange(thread, 'effort');
      } else {
        const effort = await this.validateEffort(thread.agent, nextModel, updates.effort);
        patch.effort = effort;
        await this.applyLive(thread, 'effort', (s) => s.setEffort?.(effort) ?? Promise.resolve(false));
      }
    } else if (patch.model !== undefined && thread.effort) {
      // The model changed but the effort was left alone: drop it if the new model cannot take it.
      const supported = await this.effortsFor(thread.agent, nextModel);
      if (!supported.includes(thread.effort as EffortLevel)) {
        patch.effort = null;
        await this.restartForChange(thread, 'effort');
      }
    }
    if (patch.speed !== undefined) {
      await this.applyLive(thread, 'speed', s => s.setSpeed?.(patch.speed as string | null) ?? Promise.resolve(false));
    }
    this.store.updateThread(id, patch as any);
    if (rememberChoice) {
      const chosen = this.getThread(id);
      this.rememberModelPreference(thread.agent, { model: chosen.model, effort: chosen.effort, speed: chosen.speed ?? null });
    }
    // The person named it: nothing renames it for them again.
    if (typeof patch.title === 'string' && patch.title !== thread.title) {
      this.store.setTitleBy(id, 'user');
      this.syncNativeTitle(id, patch.title);
      await this.renameWorktreeBranchFromText(id, patch.title).catch(() => null);
    }
    this.emitThreadEvent(id, null, 'thread.updated', {});
    return this.threadView(id);
  }

  /** Restore a validated working model configuration without changing the thread's agent or session. */
  async restoreLastGood(id: string): Promise<{ restored: true; mode: 'updated'; config: LastGoodConfig; thread: ThreadView }> {
    const thread = this.getThread(id);
    const failureAt = thread.status === 'error' ? this.store.lastTurnFailure(id)?.at : undefined;
    const candidates = this.recovery.candidates(thread);
    if (!candidates.length) throw new HttpError(404, '这个会话还没有可恢复的可用配置', { code: 'no_last_good' });
    for (const config of candidates) {
      if (config.agent !== thread.agent || sameConfig(config, thread)) continue;
      if (!this.adapters.has(config.agent)) continue;
      try {
        if (config.model !== null) await this.validateModel(config.agent, config.model);
        if (config.effort !== null) await this.validateEffort(config.agent, config.model, config.effort);
        if (config.speed) await this.validateSpeed(config.agent, config.model, config.speed);
      } catch (error) {
        // A removed model/effort or an agent that no longer accepts it cannot be restored. Try the
        // next-newest global snapshot rather than writing a configuration the adapter rejects.
        if (error instanceof HttpError && error.status === 400) continue;
        throw error;
      }
      await this.updateThread(id, {
        model: config.model,
        effort: config.effort,
        ...(config.speed !== undefined ? { speed: config.speed } : {}),
      });
      if (failureAt) {
        this.recovery.markRestored(id, failureAt);
        // The first thread.updated was emitted before this marker; tell other clients to read again.
        this.emitThreadEvent(id, null, 'thread.updated', {});
      }
      return { restored: true, mode: 'updated', config, thread: this.threadView(id) };
    }
    throw new HttpError(409, '上次可用的模型配置当前已不可用，请手动选择模型', { code: 'last_good_unavailable' });
  }

  /**
   * Applies a model or effort change. If the live session cannot change it in place, the session is
   * closed and the next turn resumes the same agent session with the new setting. A turn in flight
   * is never interrupted: the change is remembered and the session is refreshed for the next turn,
   * the way Claude Code's /model takes effect for the next message.
   */
  private async applyLive(
    thread: ThreadRecord,
    what: 'model' | 'effort' | 'speed',
    apply: (s: AgentSession) => Promise<boolean>,
  ): Promise<void> {
    const session = this.sessions.get(thread.id);
    if (!session) return;
    const inPlace = await apply(session).catch(() => false);
    if (inPlace) return;
    if (this.running.has(thread.id)) {
      this.refreshAfterTurn.set(thread.id, `${what}_changed`);
      return;
    }
    await this.dropSession(thread.id, `${what}_changed`);
  }

  private async restartForChange(thread: ThreadRecord, what: 'model' | 'effort'): Promise<void> {
    if (!this.sessions.has(thread.id)) return;
    if (this.running.has(thread.id)) {
      this.refreshAfterTurn.set(thread.id, `${what}_reset`);
      return;
    }
    await this.dropSession(thread.id, `${what}_reset`);
  }

  /**
   * Deletes a thread, its events and its images for good. A running turn must be cancelled first.
   * With `agentSession`, the agent's own copy of the conversation is removed too, where the agent
   * supports that. Without it, the conversation can still be continued from a terminal.
   *
   * With `worktree`, the git worktree the thread stands in goes too, branch included. Work that
   * exists nowhere else (files not committed, commits no other branch has) stops this unless
   * `force` says the user has seen the count and means it.
   */
  async deleteThread(id: string, opts: { agentSession?: boolean; worktree?: boolean; force?: boolean } = {}): Promise<void> {
    const thread = this.getThread(id);
    if (this.running.has(id)) throw new HttpError(409, 'cancel the running turn before deleting this thread');
    if (this.coordination?.metadata(id)) throw new HttpError(409, '协作线程请先归档，保留成员关系与消息记录');
    let doomed: { main: string; tree: ThreadWorktree } | null = null;
    if (opts.worktree) {
      const tree = thread.worktree;
      if (!tree) throw new HttpError(400, 'this thread has no worktree');
      const others = [...this.store.listThreads(), ...this.store.listThreads({ archived: true })];
      if (others.some((t) => t.id !== id && t.worktree && samePath(t.worktree.root, tree.root))) {
        throw new HttpError(409, 'another thread still runs in this worktree', { code: 'worktree_shared' });
      }
      // Both `.worktrees/<name>` and `.worktrees/<category>/<name>` point back to the repository.
      const main = worktreeRepoMain(tree.root);
      if (!main) throw new HttpError(400, 'cannot locate the repository for this worktree');
      const left = await worktreeLeftovers(main, tree);
      if ((left.changes > 0 || left.commits > 0) && !opts.force) {
        throw new HttpError(409, 'the worktree holds work that exists nowhere else', { code: 'worktree_dirty', ...left });
      }
      doomed = { main, tree };
    }
    await this.dropSession(id, 'deleted');
    this.sessionReasons.delete(id);
    this.quotaResume.drop(id);
    this.autoRetry.drop(id);
    this.autoAdvance.drop(id);
    if (opts.agentSession && thread.agentSessionId) {
      const adapter = this.adapters.get(thread.agent);
      if (!adapter?.capabilities.deleteSession || !adapter.deleteSession) {
        throw new HttpError(400, `${thread.agent} sessions cannot be deleted from here`);
      }
      try {
        await adapter.deleteSession(thread.agentSessionId, thread.cwd);
      } catch (err) {
        // Nothing has been removed yet, so the user can retry or delete without this option.
        throw new HttpError(502, `could not delete the ${thread.agent} session: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (doomed) {
      try {
        await removeWorktree(doomed.main, doomed.tree);
      } catch (err) {
        throw new HttpError(502, `could not remove the worktree: ${err instanceof Error ? err.message : err}`);
      }
    }
    this.emitThreadEvent(id, null, 'thread.updated', {});
    this.queues.delete(id);
    this.modelQueues.delete(id);
    this.recovery.forget(id);
    this.goals.delete(id);
    this.goalLoop.removeMirror(id);
    this.store.deleteThread(id);
    this.attachments.removeThread(id);
  }

  /** Model ids come from the adapter's own list, so a stale or invented id is rejected early. */
  private async validateModel(agent: string, model: string): Promise<string> {
    const adapter = this.adapters.get(agent);
    if (!adapter) throw new HttpError(400, `unknown agent: ${agent}`);
    const options: ModelOption[] = await this.adapterModels(adapter);
    if (!options.some((o) => o.id === model)) throw new HttpError(400, `unknown model for ${agent}: ${model}`);
    return model;
  }

  /**
   * Effort levels a model accepts. `model` null is the agent default. When the agent does not
   * report per-model levels, the agent-wide list applies.
   */
  private async effortsFor(agent: string, model: string | null): Promise<readonly EffortLevel[]> {
    const adapter = this.adapters.get(agent);
    if (!adapter) return [];
    const option = await this.modelOption(adapter, model);
    return option?.efforts ?? adapter.capabilities.effortLevels;
  }

  /**
   * What the agent reports about a model. For `null` (no override) this is the agent's default:
   * an entry with the id "default" if the agent has one, else the entry it marks as its default.
   */
  private async modelOption(adapter: AgentAdapter, model: string | null): Promise<ModelOption | undefined> {
    const options = await this.adapterModels(adapter);
    if (model !== null) return options.find((o) => o.id === model) ?? this.splitCombinedModel(options, model)?.option;
    return options.find((o) => o.id === 'default') ?? options.find((o) => o.isDefault);
  }

  private async validateSpeed(agent: string, model: string | null, speed: unknown): Promise<string> {
    const adapter = this.adapters.get(agent);
    const option = adapter?.capabilities.speed ? await this.modelOption(adapter, model) : undefined;
    if (adapter?.capabilities.speed && speed === 'default') return speed;
    if (typeof speed !== 'string' || !option?.speeds?.some(s => s.id === speed)) throw new HttpError(400, '当前模型不支持此速度');
    return speed;
  }

  private async validateEffort(agent: string, model: string | null, effort: string): Promise<EffortLevel> {
    const supported = await this.effortsFor(agent, model);
    if (supported.length === 0) {
      throw new HttpError(400, `${model ?? agent} has no thinking effort setting`);
    }
    if (!(EFFORT_LEVELS as readonly string[]).includes(effort) || !supported.includes(effort as EffortLevel)) {
      throw new HttpError(400, `unsupported effort for ${model ?? agent}: ${effort}`);
    }
    return effort as EffortLevel;
  }

  /** Checks a permission level against what the thread's agent supports. */
  private validatePermissionMode(agent: string, mode: unknown): PermissionMode {
    const adapter = this.adapters.get(agent);
    const supported = adapter?.capabilities.permissionModes ?? [];
    if (supported.length === 0) throw new HttpError(400, `${agent} has no permission modes`);
    if (typeof mode !== 'string' || !(PERMISSION_MODES as readonly string[]).includes(mode) || !supported.includes(mode as PermissionMode)) {
      throw new HttpError(400, `unsupported permission mode for ${agent}: ${mode}`);
    }
    return mode as PermissionMode;
  }

  listEvents(threadId: string, afterSeq: number): StoredEvent[] {
    this.getThread(threadId);
    return this.store.listEvents(threadId, afterSeq);
  }

  history(threadId: string) {
    this.getThread(threadId);
    return this.store.history;
  }

  /** A person's answer is recorded with their own words, at the event's real time. */
  private acceptInput(submission: InputSubmission) {
    const { inputId, threadId, turnId, request, answer, fromUser, answeredBy, autoRecommended } = submission;
    this.getThread(threadId);
    const accepted = this.store.transaction(() => {
      let hasFreeText = false;
      const userInputs: string[] = [];
      if ('answers' in answer) {
        for (const question of request.questions) {
          const human: string[] = [];
          for (const field of [question.id, ...(question.note ? [question.note.id] : [])]) {
            if (answer.answers[field] === undefined) continue;
            for (const value of answer.answers[field]) {
              const option = field === question.id ? question.options.find(option => option.value === value) : undefined;
              if (option) human.push(option.label);
              else { hasFreeText = true; human.push(value); }
            }
          }
          if (human.length) userInputs.push(`${question.question}\n${human.filter(Boolean).join('\n')}`);
        }
      }
      const person = fromUser && 'answers' in answer && (request.kind !== 'plan' || hasFreeText);
      const stored = this.store.appendEvent(threadId, turnId, 'input.resolved', {
        inputId, answer, userOrigin: person ? 'person' : 'hub',
        ...(person ? { userInput: userInputs.join('\n\n') } : {}),
        ...(answeredBy ? { answeredBy } : {}),
        ...(autoRecommended ? {
          autoRecommended: true,
          autoRecommend: {
            summary: autoRecommended.summary,
            reason: autoRecommended.reason,
          },
        } : {}),
      });
      return { stored };
    });
    return { answer: submission.answer, publish: () => {
      // Delivery observers cannot turn an already committed answer into a failed submission.
      for (const listener of this.listeners) {
        try { listener(accepted.stored); } catch { console.error('[input] answer observer failed'); }
      }
    } };
  }

  /** Attachment locations are returned only after the history reader has checked this turn's scope. */
  contextAttachments(threadId: string, data: Record<string, unknown>) {
    return ['images', 'videos'].flatMap(kind => (Array.isArray(data[kind]) ? data[kind] as Array<Record<string, unknown>> : []).map(attachment => {
      const file = typeof attachment.id === 'string' ? this.attachments.find(threadId, attachment.id) : null;
      return { id: attachment.id, kind: kind === 'images' ? 'image' : 'file', name: attachment.name ?? null,
        mimeType: file?.mimeType ?? attachment.mimeType ?? null, size: file?.size ?? attachment.size ?? null,
        path: file?.path ?? null, available: Boolean(file), ...(!file ? { error: 'attachment no longer exists' } : {}) };
    }));
  }

  /**
   * Everything after a sequence number, however much that is: what a stream replays before it
   * goes live. Stopping at a page size here would leave a hole between the replay and the live
   * events that nothing fills in later.
   */
  listEventsSince(threadId: string, afterSeq: number): StoredEvent[] {
    this.getThread(threadId);
    return compactDeltas(coalesceToolEvents(this.store.iterateEvents(threadId, afterSeq)));
  }

  /** Recovers only user request text from the latest interrupted turn, never tool output. */
  private interruptedFollowupContext(threadId: string): string | null {
    const last = this.store.listTurns(threadId).at(-1);
    if (!last) return null;
    const events = this.store.listTurnEvents(threadId, last.turnId);
    const start = events.find(e => e.type === 'turn.started');
    const end = [...events].reverse().find(e => e.type === 'turn.done' || e.type === 'turn.error');
    if (!start || !end) return null;
    const cancelled = end.type === 'turn.done' && end.data.stopReason === 'cancelled';
    const interrupted = end.type === 'turn.error' && end.data.code === 'interrupted';
    if (!cancelled && !interrupted) return null;
    if (start.data.handover || start.data.coordination || start.data.control || start.data.imported
      || start.data.fromTerminal || start.data.source === 'background' || start.data.background
      || start.data.hiddenPrompt || start.data.proactive || start.data.voiceSummary
      || start.data.scheduled || start.data.review) return null;
    const text = typeof start.data.followupContextText === 'string'
      ? start.data.followupContextText
      : typeof start.data.displayText === 'string'
        ? start.data.displayText
        : typeof start.data.text === 'string'
          ? start.data.text
          : '';
    return referenceBody(text).trim().slice(-FOLLOWUP_CONTEXT_LIMIT) || null;
  }

  /** How far back, in stored events, one page of history reaches before stopping at a turn's start. */
  private static readonly PAGE_BUDGET = 2_000;

  /**
   * One page of a thread's history for the view: the newest turns, or the ones just before
   * `beforeSeq`. Pages begin where a turn begins; see Store.listEventsPage.
   */
  listEventsPage(threadId: string, beforeSeq?: number): StoredEvent[] {
    this.getThread(threadId);
    return compactDeltas(coalesceToolEvents(this.store.iterateEventsPage(threadId, ThreadManager.PAGE_BUDGET, beforeSeq)));
  }

  /**
   * Run once when the daemon starts. A thread still marked running was cut off when the last
   * daemon stopped without ending its turn; nothing is running now. The open turn gets an ending,
   * so the thread reads as interrupted instead of working forever.
   */
  recoverInterrupted(): void {
    for (const thread of [...this.store.listThreads(), ...this.store.listThreads({ archived: true })]) {
      if (thread.status !== 'running') continue;
      const turnId = this.store.openTurn(thread.id);
      if (turnId) {
        this.emitThreadEvent(thread.id, turnId, 'turn.error', {
          message: 'The hub restarted while this turn was running.',
          code: 'interrupted',
        });
      }
      this.store.updateThread(thread.id, { status: turnId ? 'error' : 'idle' });
    }
  }

  /** How many hub-only turns may be skipped while matching the agent's history. See syncThread. */
  private static readonly SYNC_SKIP_TOLERANCE = 3;

  /**
   * Brings a thread up to date with what the terminal did to its session: the agent's history is
   * read (without touching the conversation), matched against the turns the hub knows, and the
   * turns that are new here are appended, marked as coming from the terminal.
   *
   * Matching walks both lists from the start. A hub turn the agent never recorded (cancelled before
   * it got there) is skipped, up to a small tolerance; anything the agent has beyond that is new.
   * When the lists disagree beyond the tolerance nothing is written: better to miss an update than
   * to append a wrong one.
   */
  async syncThread(id: string): Promise<{ added: number; terminalActivity: boolean }> {
    const thread = this.getThread(id);
    const adapter = this.adapters.get(thread.agent);
    if (!thread.agentSessionId || !adapter?.capabilities.history || !adapter.loadHistory) {
      throw new HttpError(400, `this thread's session cannot be read back`);
    }
    // A running turn is writing to the same session; syncing now would race it.
    if (this.running.has(id)) return { added: 0, terminalActivity: this.view(thread).terminalActivity };
    // The UI polls and anything else may sync too; two readers would both append the same turns.
    if (this.syncing.has(id)) return { added: 0, terminalActivity: this.view(thread).terminalActivity };
    this.syncing.add(id);
    try {
      return await this.doSync(thread);
    } finally {
      this.syncing.delete(id);
    }
  }

  /**
   * Every `turn.started` key the hub sent into `thread`'s underlying agent session, oldest first,
   * including earlier segments of a `resume` handover chain whose transcript was copied forward.
   * `prefixCount` is how many keys came from upstream segments, and `complete` is false when an
   * ancestor thread was deleted so the session's prefix is no longer known.
   */
  private sessionHubTurns(thread: ThreadRecord, upToSeq?: number): { keys: string[]; prefixCount: number; complete: boolean } {
    const ownStarts = this.store.listEventsOfType(thread.id, 'turn.started');
    const own = (upToSeq === undefined ? ownStarts : ownStarts.filter((ev) => ev.seq <= upToSeq))
      .map((ev) => turnKey(String(ev.data.text ?? '')));
    return { keys: own, prefixCount: 0, complete: true };
  }

  private async doSync(thread: ThreadRecord): Promise<{ added: number; terminalActivity: boolean }> {
    const { id } = thread;
    const adapter = this.adapters.get(thread.agent);
    if (!thread.agentSessionId || !adapter?.capabilities.history || !adapter.loadHistory) {
      throw new HttpError(400, `this thread's session cannot be read back`);
    }

    const idleView = () => ({ added: 0, terminalActivity: this.view(this.store.getThread(id) ?? thread).terminalActivity });
    let fresh: HistoryTurn[] = [];
    const points = (await adapter.forkPoints?.(thread.agentSessionId, thread.cwd)) ?? null;
    if (points !== null) {
      if (this.running.has(id) || !this.store.getThread(id)) return idleView();
      const hub = this.sessionHubTurns(this.getThread(id));
      if (!hub.complete) return idleView();
      const pointMatch = matchTurns(points.map((t) => turnKey(t.text)), hub.keys, ThreadManager.SYNC_SKIP_TOLERANCE);
      if (pointMatch) {
        if (pointMatch.agentNext >= points.length) return idleView();
        // The session file has new turns at the tail; load the replay for their answers, tool calls and images.
        const agentTurns = await adapter.loadHistory(thread.agentSessionId, thread.cwd);
        const latestPoints = (await adapter.forkPoints?.(thread.agentSessionId, thread.cwd)) ?? points;
        if (this.running.has(id) || !this.store.getThread(id)) return idleView();
        const latestHub = this.sessionHubTurns(this.getThread(id));
        if (!latestHub.complete) return idleView();
        const latestMatch = matchTurns(latestPoints.map((t) => turnKey(t.text)), latestHub.keys, ThreadManager.SYNC_SKIP_TOLERANCE);
        if (!latestMatch || latestMatch.agentNext >= latestPoints.length) return idleView();
        const expected = latestPoints.slice(latestMatch.agentNext);
        const tailCount = Math.min(agentTurns.length, expected.length);
        const tail = tailCount > 0 ? agentTurns.slice(agentTurns.length - tailCount) : [];
        const expectedTail = expected.slice(expected.length - tailCount);
        if (tail.some((t, i) => turnKey(t.text) !== turnKey(expectedTail[i].text))) return idleView();
        fresh = [
          ...expected.slice(0, expected.length - tailCount).map((p): HistoryTurn => ({ text: p.text, images: [], events: [] })),
          ...tail,
        ];
      } else {
        // An imported post-compaction session only recorded what the replay had; match against the replay itself.
        if (hub.keys.length === 0) return idleView();
        const agentTurns = await adapter.loadHistory(thread.agentSessionId, thread.cwd);
        if (this.running.has(id) || !this.store.getThread(id)) return idleView();
        const latestHub = this.sessionHubTurns(this.getThread(id));
        if (!latestHub.complete || latestHub.keys.length === 0) return idleView();
        const matched = matchTurns(agentTurns.map((t) => turnKey(t.text)), latestHub.keys, ThreadManager.SYNC_SKIP_TOLERANCE);
        if (!matched) return idleView();
        fresh = agentTurns.slice(matched.agentNext);
      }
    } else {
      const agentTurns = await adapter.loadHistory(thread.agentSessionId, thread.cwd);
      // Reading the history takes a while. A turn the hub started meanwhile is already in the agent's
      // session, so the hub's turns are read after it, and a turn still running is left for later.
      if (this.running.has(id) || !this.store.getThread(id)) return idleView();
      // Every turn the hub sent into this session, including earlier `resume` handover segments: a
      // turn missing from this list would look new on the agent's side and be appended as terminal work.
      const hub = this.sessionHubTurns(this.getThread(id));
      if (!hub.complete) return idleView();
      const matched = matchTurns(agentTurns.map((t) => turnKey(t.text)), hub.keys, ThreadManager.SYNC_SKIP_TOLERANCE);
      if (!matched) return idleView(); // histories disagree
      fresh = agentTurns.slice(matched.agentNext);
    }
    if (fresh.length === 0) return idleView();

    const events: StoredEvent[] = [];
    const images = fresh.map((turn) => {
      if (turn.images.length === 0) return [];
      try {
        return this.attachments.save(id, turn.images.slice(0, MAX_IMAGES)).stored;
      } catch {
        return [];
      }
    });
    this.store.transaction(() => {
      fresh.forEach((turn, i) => {
        const turnId = randomUUID();
        const add = (type: EventType, data: Record<string, unknown>) => events.push(this.store.appendEvent(id, turnId, type, data));
        add('turn.started', { text: turn.text, fromTerminal: true, ...(images[i].length ? { images: images[i] } : {}) });
        for (const ev of turn.events) add(ev.type, ev.data);
        add('turn.done', { stopReason: 'end_turn', fromTerminal: true });
      });
      this.store.updateThread(id, { externalAt: new Date().toISOString() }, { touch: true });
    });
    for (const ev of events) for (const l of this.listeners) l(ev);
    this.emitThreadEvent(id, null, 'thread.updated', {});
    return { added: fresh.length, terminalActivity: true };
  }

  private validateWorkMode(agent: string, value: unknown): WorkMode {
    if (value !== 'execute' && value !== 'plan') throw new HttpError(400, '工作模式无效');
    if (value === 'plan' && !this.adapters.get(agent)?.capabilities.workModes?.includes('plan')) throw new HttpError(400, '此智能体不支持计划模式');
    return value;
  }

  private draftSessionKey(input: DraftSessionInput): string {
    return JSON.stringify([input.agent, input.scratch ? null : realpathSync(resolve(input.cwd)), Boolean(input.scratch),
      input.permissionMode, input.workMode, input.model, input.effort, input.speed, this.personal.directory()]);
  }

  /** Prepare one unsent draft without creating a Calli thread or submitting a model request. */
  async warmDraft(input: DraftSessionInput): Promise<{ id: string | null }> {
    if (this.stopping) throw new HttpError(503, 'Calli is stopping');
    if (!input || typeof input.agent !== 'string' || (input.scratch !== true && typeof input.cwd !== 'string')) throw new HttpError(400, 'invalid draft settings');
    const adapter = this.adapters.get(input.agent);
    if (!adapter) throw new HttpError(400, 'unknown agent');
    if (!adapter.prewarm) return { id: null };
    const settings = await this.draftSessionSettings(input);
    const threadId = randomUUID();
    const cwd = input.scratch === true ? this.scratchDirectory(threadId, { category: 'general' }) : resolve(input.cwd);
    this.checkThreadDirectory(cwd);
    const context = { id: threadId, agent: input.agent, cwd, ...settings };
    const entry = this.warmups.start({ threadId, cwd, adapter, key: this.draftSessionKey({ ...input, cwd, ...settings }) },
      signal => adapter.start(this.sessionOptions(context, signal)), () => {
        this.borrowing?.forgetEnvironment(threadId);
        this.personal.forgetEnvironment(threadId);
        if (input.scratch) this.removeScratchDirectory(cwd);
      });
    return { id: entry.id };
  }

  cancelWarmDraft(id: string): Promise<void> { return this.warmups.remove(id); }

  /**
   * Creates `<scratchRoot>/<category>/YYYY-MM-DD-<slug>-<4id>`. Without an ASCII slug the leaf is
   * `YYYY-MM-DD-<8id>`. A forced purpose (ask/tool) wins; ordinary threads use a category inferred
   * from their title and fall back to `general`.
   */
  private scratchDirectory(id: string, opts: ScratchCategory | { category?: string; title?: string; firstMessage?: string; scheduled?: boolean } = {}): string {
    if (!this.dirs.scratchRoot) throw new HttpError(400, 'this hub has no scratch area for threads outside a project');
    const options = typeof opts === 'string' ? { category: opts } : opts;
    const inferred = inferWorkCategory({ title: options.title, firstMessage: options.firstMessage, scheduled: options.scheduled === true });
    const requested = options.category && SCRATCH_CATEGORIES.has(options.category) ? options.category : null;
    const category = requested ?? inferred ?? 'general';
    const title = options.title && !/^(?:New thread|Calli)$/i.test(options.title.trim()) ? options.title : undefined;
    const slug = firstWorkSlug(title, options.firstMessage);
    const date = new Date().toISOString().slice(0, 10);
    const leaf = slug ? `${date}-${slug}-${id.slice(0, 4)}` : `${date}-${id.slice(0, 8)}`;
    const cwd = join(this.dirs.scratchRoot, category, leaf);
    mkdirSync(cwd, { recursive: true });
    return cwd;
  }

  /** Removes a scratch leaf and its now-empty category directory, keeping the scratch root. */
  private removeScratchDirectory(cwd: string): void {
    const root = this.dirs.scratchRoot;
    if (!root || !cwd.startsWith(root + sep)) return;
    rmSync(cwd, { recursive: true, force: true });
    const categoryDir = dirname(cwd);
    if (dirname(categoryDir) !== root || categoryDir === root) return;
    try {
      rmdirSync(categoryDir);
    } catch {
      // Missing or non-empty: another scratch thread still lives there.
    }
  }

  private checkThreadDirectory(cwd: string): void {
    if (!isWithinWorkdirs(cwd, this.workdirs)) throw new HttpError(400, 'cwd is not in the allowed workdirs');
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new HttpError(400, 'cwd does not exist');
  }

  private async draftSessionSettings(input: DraftSessionInput) {
    const adapter = this.adapters.get(input.agent);
    if (!adapter) throw new HttpError(400, `unknown agent: ${input.agent}`);
    const permissionMode = adapter.capabilities.permissionModes.length === 0 ? 'auto_edit'
      : this.validatePermissionMode(input.agent, input.permissionMode ?? this.permissionDefault(input.agent) ?? 'auto_edit');
    const workMode = this.validateWorkMode(input.agent, input.workMode ?? 'execute');
    const model = input.model ? await this.validateModel(input.agent, input.model) : null;
    const effort = input.effort ? await this.validateEffort(input.agent, model, input.effort) : null;
    const speed = input.speed == null ? null : await this.validateSpeed(input.agent, model, input.speed);
    return { permissionMode, workMode, model, effort, speed };
  }

  async createThread(input: {
    warmupId?: string;
    workMode?: WorkMode;
    speed?: string | null;
    agent: string;
    cwd: string;
    title?: string;
    permissionMode?: string;
    model?: string | null;
    effort?: string | null;
    sectionId?: string | null;
    /** Start in a new git worktree of the directory's repository, under `.worktrees/`. */
    worktree?: boolean;
    /** Preferred branch name or task text; sanitized into `calli/<slug>`. */
    branchName?: string;
    /** First user text, used as a branch-name hint when no title was supplied. */
    firstMessage?: string;
    /** In no project: the thread gets a fresh folder of its own in the hub's scratch area; `cwd` is ignored. */
    scratch?: boolean;
    /** Scratch purpose: ask/tool for internal threads; otherwise inferred from the title or general. */
    scratchCategory?: ScratchCategory;
    /** The scheduled task that starts this thread, if any: shown as its badge. */
    schedule?: { id: string; name: string } | null;
    /** Lark research grouping metadata. Invalid input is rejected by the same rule as the HTTP route. */
    researchTrigger?: unknown;
    /** A fresh conversation where this thread works: its exact directory, sharing its worktree. */
    besideThread?: string;
    /** Inherited lineage, grouped fork family, kind & tag (e.g. side-chat asks or assistant switches). */
    forkedFrom?: string | null;
    forkGroup?: string | null;
    forkKind?: ForkKind | null;
    forkTag?: string | null;
    supervised?: boolean;
    supervisedBy?: string | null;
  }, inheritedWorktree?: ThreadWorktree | null, handover?: ThreadRecord['handover']): Promise<ThreadView> {
    const adapter = this.adapters.get(input.agent);
    if (!adapter) throw new HttpError(400, `unknown agent: ${input.agent}`);
    let researchTrigger: ResearchTrigger | null = null;
    try { researchTrigger = parseResearchTrigger(input.researchTrigger) ?? null; }
    catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid researchTrigger'); }
    if (input.besideThread !== undefined) {
      if (input.worktree || input.scratch) throw new HttpError(400, 'besideThread starts where that thread works, not in a new worktree or scratch folder');
      const beside = this.getThread(input.besideThread);
      input = { ...input, cwd: beside.cwd };
      inheritedWorktree ??= beside.worktree ?? null;
    }
    let id: string = randomUUID();
    const title = (input.title ?? '').trim() || 'New thread';
    let cwd = input.scratch === true
      ? this.scratchDirectory(id, {
        category: input.scratchCategory,
        title,
        firstMessage: input.firstMessage,
        scheduled: Boolean(input.schedule),
      })
      : resolve(input.cwd);
    this.checkThreadDirectory(cwd);
    if (input.sectionId !== undefined && input.sectionId !== null && !this.store.getSection(input.sectionId)) {
      throw new HttpError(400, 'section not found');
    }
    const { permissionMode, workMode, model, effort, speed } = await this.draftSessionSettings(input);
    const warm = !input.worktree && !handover && !inheritedWorktree && !input.schedule
      ? this.warmups.take(input.warmupId, this.draftSessionKey({ ...input, cwd, permissionMode, workMode, model, effort, speed }), adapter) : null;
    if (warm) {
      if (input.scratch) this.removeScratchDirectory(cwd);
      id = warm.threadId;
      cwd = warm.cwd;
    }
    // A new thread has no conversation to move, so any agent can start in a worktree.
    let added: { main: string; tree: Worktree; cwd: string } | null = null;
    if (input.worktree === true) {
      try {
        const plan = await this.checkoutFor(cwd);
        if (!plan.checkout) throw new HttpError(400, WORKTREE_REFUSALS[plan.reason]);
        const shortId = id.slice(0, 8);
        const naming = {
          branchName: input.branchName,
          forkTag: input.forkTag,
          title: meaningfulTitle(title),
          firstMessage: input.firstMessage,
          schedule: input.schedule,
        };
        const category = classifyWorkCategory(naming);
        const slug = firstWorkSlug(input.branchName, input.forkTag, meaningfulTitle(title), input.firstMessage);
        const branch = await pickAvailableBranch(plan.checkout.main, slug, shortId, category);
        const dirName = worktreeDirectoryLeaf(slug, id);
        const tree = await addWorktree(plan.checkout, dirName, { branch, category }).catch((err) => {
          throw new HttpError(500, `could not add a git worktree: ${err instanceof Error ? err.message : err}`);
        });
        added = { main: plan.checkout.main, tree, cwd: plan.checkout.prefix ? join(tree.root, plan.checkout.prefix) : tree.root };
        // `.worktrees` could be a link to somewhere else; where it really is still has to be allowed.
        if (!isWithinWorkdirs(added.cwd, this.workdirs)) {
          await removeWorktree(added.main, tree).catch(() => undefined);
          throw new HttpError(400, WORKTREE_REFUSALS.outside_workdirs);
        }
      } catch (err) {
        if (input.scratch) this.removeScratchDirectory(cwd);
        throw err;
      }
    }
    let resolvedForkGroup: string | null = null;
    if (input.forkGroup) {
      const parent = this.store.getThread(input.forkGroup);
      resolvedForkGroup = parent ? this.forkGroupRoot(parent) : input.forkGroup;
    }
    const resolvedForkKind: ForkKind | null = input.forkKind && ['fork', 'handoff', 'ask'].includes(input.forkKind)
      ? input.forkKind
      : null;
    let thread: ThreadRecord;
    try {
      thread = this.store.createThread({
        id,
        agent: input.agent,
        cwd: added?.cwd ?? cwd,
        title,
        permissionMode,
        workMode,
        speed,
        model,
        effort,
        handover,
        forkedFrom: input.forkedFrom ?? null,
        forkGroup: resolvedForkGroup,
        forkKind: resolvedForkKind,
        forkTag: input.forkTag ?? null,
        supervised: Boolean(input.supervised === true && resolvedForkGroup),
        supervisedBy: input.supervised === true && resolvedForkGroup ? (input.supervisedBy ?? null) : null,
        schedule: input.schedule ?? null,
        researchTrigger,
        ...(input.sectionId ? { sectionId: input.sectionId } : {}),
        ...(added ? { worktree: { root: added.tree.root, branch: added.tree.branch, of: cwd } } : inheritedWorktree ? { worktree: inheritedWorktree } : {}),
      });
      // The browser sends the first message's preview as the title. Mark it automatic so the
      // naming extension may replace it, just like the title startTurn derives for other clients.
      if (input.firstMessage?.trim() && input.title?.trim() && title !== 'New thread') {
        this.store.setTitleBy(id, 'default');
      }
    } catch (err) {
      if (warm) { await warm.dispose(); if (input.scratch) this.removeScratchDirectory(cwd); }
      if (added) await removeWorktree(added.main, added.tree).catch(() => undefined);
      throw err;
    }
    if (warm) this.prewarmed.set(thread.id, warm);
    this.emitThreadEvent(thread.id, null, 'thread.created', { agent: thread.agent, cwd: thread.cwd });
    return this.view(thread);
  }

  /** Gives a moved collaboration seat back: the taker retires and the still-retired source takes its
   *  root or member seat again. The source's auto-continue is turned off so it is not moved again at once. */
  handbackAutomaticHandover(threadId: string): { thread: ThreadView } {
    const selected = this.getThread(threadId);
    const sourceId = selected.forkedFrom ?? selected.handover?.sourceId;
    if (!sourceId) throw new HttpError(409, 'this thread has no handover behind it');
    if (!this.coordination?.metadata(sourceId)?.retired) throw new HttpError(409, 'the source thread has no collaboration seat to take back');
    this.autoHandover.setOverride(sourceId, false);
    if (!this.coordination.handbackMember(sourceId, threadId)) throw new HttpError(409, 'the collaboration seat cannot be handed back');
    this.emitThreadEvent(sourceId, null, 'thread.updated', {});
    this.emitThreadEvent(threadId, null, 'thread.updated', {});
    return { thread: this.threadView(threadId) };
  }

  /** The project roots, each with whether it was added from the page and so can be removed there. */
  workdirsConfig(): { workdirs: string[]; roots: Array<{ path: string; removable: boolean }>; scratch: boolean } {
    return { workdirs: this.dirs.roots(), roots: this.dirs.describe(), scratch: this.dirs.scratchRoot !== null };
  }

  addWorkdir(path: unknown): ReturnType<ThreadManager['workdirsConfig']> {
    try {
      this.dirs.add(typeof path === 'string' ? path.trim() : '');
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return this.workdirsConfig();
  }

  removeWorkdir(path: unknown): ReturnType<ThreadManager['workdirsConfig']> {
    try {
      this.dirs.remove(typeof path === 'string' ? path : '');
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return this.workdirsConfig();
  }

  /**
   * A new project: a folder named `name` in `parent` (inside a project root), made a git repository
   * with one empty commit when `git` is set, so a thread can start in a worktree of it at once.
   */
  async createProject(input: { parent?: unknown; name?: unknown; git?: unknown }): Promise<{ path: string; git: boolean }> {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 100 || /[\\/\0]/.test(name) || name.startsWith('.')) {
      throw new HttpError(400, 'a project name is a plain folder name: no slashes, not starting with a dot');
    }
    const parent = typeof input.parent === 'string' && input.parent ? resolve(input.parent) : '';
    if (!parent || !isWithinWorkdirs(parent, this.allowedWorkdirs)) throw new HttpError(400, 'parent is not in the allowed workdirs');
    if (!isDirectory(parent)) throw new HttpError(400, 'parent does not exist');
    const path = join(parent, name);
    if (existsSync(path)) throw new HttpError(409, 'a file or folder with this name is already there', { code: 'exists' });
    mkdirSync(path);
    const git = input.git === true;
    if (git) {
      await initRepository(path).catch((err) => {
        throw new HttpError(500, `the folder was made, but git init failed: ${err instanceof Error ? err.message : err}`);
      });
    }
    return { path, git };
  }

  /**
   * Whether a new thread in `cwd` could start in a worktree of its own, asked when a directory is
   * picked for one. The same answer as for forking, minus the agent: a new thread has nothing to move.
   */
  async worktreeOptions(cwdInput: unknown): Promise<ForkOptions['worktree']> {
    if (typeof cwdInput !== 'string' || !cwdInput) throw new HttpError(400, 'cwd is required');
    const cwd = resolve(cwdInput);
    if (!isWithinWorkdirs(cwd, this.workdirs)) throw new HttpError(400, 'cwd is not in the allowed workdirs');
    const plan = await this.checkoutFor(cwd);
    if (!plan.checkout) return { available: false, reason: plan.reason };
    return { available: true, branch: plan.checkout.branch, changes: await countChanges(plan.checkout.top).catch(() => 0) };
  }

  /**
   * Edits an earlier user message and sends it again from that point, in this same thread.
   *
   * The agent's conversation up to just before that turn is copied into a new native session and
   * this thread continues there. The turns from the edited one on are kept out of the current
   * conversation and preserved in the hidden edit records, so the thread still reads as one
   * conversation and nothing is lost for recovery. Files are not rewound.
   */
  async editTurn(
    threadId: string,
    turnId: string,
    input: { text?: unknown; images?: unknown; videos?: unknown; revision?: unknown; requestId?: unknown },
  ): Promise<{ turnId: string; revision: number }> {
    const thread = this.getThread(threadId);
    const adapter = this.adapters.get(thread.agent);
    if (!adapter?.capabilities.editMessage || !adapter.capabilities.forkAt || !adapter.loadHistory) {
      throw new HttpError(400, `${thread.agent} cannot edit a message that was already sent`);
    }
    if (!adapter.forkSession && !adapter.forkBeforeSession) throw new HttpError(400, `${thread.agent} cannot copy a conversation`);
    if (!thread.agentSessionId) throw new HttpError(400, 'there is nothing to edit yet; send a message first');
    if (thread.archivedAt) throw new HttpError(409, 'this thread is archived; restore it first');
    if (this.running.has(threadId) || this.startingTurns.has(threadId) || this.autoHandover.held(threadId)) {
      throw new HttpError(409, 'wait for the current work in this thread to finish before editing a message');
    }
    if ((this.queues.get(threadId) ?? []).some(q => !q.error)) throw new HttpError(409, 'send or take back the waiting messages first');
    const requestId = typeof input.requestId === 'string' ? input.requestId : '';
    if (!/^[A-Za-z0-9._-]{8,80}$/.test(requestId)) throw new HttpError(400, 'invalid edit request id');
    const revision = Number(input.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new HttpError(400, 'invalid history revision');
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    const imageIds = Array.isArray(input.images) ? input.images : [];
    const videoIds = Array.isArray(input.videos) ? input.videos : [];
    if (!text && imageIds.length === 0 && videoIds.length === 0) throw new HttpError(400, 'text is empty');
    const preparedReferences = this.references.prepare(threadId, text, true);
    const fingerprint = MessageEdits.fingerprint({ turnId, text: preparedReferences.displayText, images: imageIds, videos: videoIds, revision });

    // A retry of an edit that already went through answers with the turn it sent: the turn it
    // replaced is gone from the current history by now, so this is checked before looking for it.
    const previous = this.store.messageEdits.get(threadId, requestId);
    if (previous && previous.fingerprint !== fingerprint) throw new HttpError(409, 'this edit request id was used for different content');
    if (previous?.state === 'committed' && previous.newTurnId) {
      return { turnId: previous.newTurnId, revision: this.store.history.latest(threadId) };
    }

    const starts = this.store.listEventsOfType(threadId, 'turn.started');
    const hubIndex = starts.findIndex((ev) => ev.turnId === turnId);
    if (hubIndex < 0) throw new HttpError(404, 'no such turn in this thread');
    const target = starts[hubIndex];
    const targetData = target.data as Record<string, unknown>;
    if (targetData.fromTerminal || targetData.imported || targetData.handover || targetData.coordination
      || targetData.control || targetData.scheduled) {
      throw new HttpError(409, 'this message was not sent from the hub, so it cannot be edited here');
    }

    if (!previous) {
      this.store.messageEdits.reserve({ threadId, requestId, turnId, revision, fingerprint, sourceSession: thread.agentSessionId });
    }

    // A revision that predates an edit means the page is looking at a conversation that has since
    // been replaced. Turns finishing after it are fine: they are part of the history the page saw
    // the start of, and the turn being edited is still the one it named.
    const replacedAfter = this.store.listEventsOfType(threadId, 'thread.historyChanged').some((ev) => ev.seq > revision);
    if (replacedAfter && previous?.state !== 'ready') throw new HttpError(409, 'this conversation changed; reload it before editing', { code: 'history_changed' });

    let branchSession = previous?.state === 'ready' ? previous.branchSession : null;
    if (!branchSession) {
      const sessionTurns = this.sessionHubTurns(thread);
      const hubKeys = sessionTurns.complete ? sessionTurns.keys : starts.map((ev) => turnKey(String(ev.data.text ?? '')));
      const targetIndex = sessionTurns.complete ? sessionTurns.prefixCount + hubIndex : hubIndex;
      const replayed = await adapter.loadHistory(thread.agentSessionId, thread.cwd);
      let agentTurns: Array<Pick<HistoryTurn, 'text' | 'forkRef' | 'forkBeforeRef'>> = replayed;
      let matched = matchTurns(agentTurns.map((t) => turnKey(t.text)), hubKeys, ThreadManager.SYNC_SKIP_TOLERANCE);
      if ((!matched || matched.hubToAgent[targetIndex] < 0) && adapter.forkPoints) {
        const points = await adapter.forkPoints(thread.agentSessionId, thread.cwd);
        if (points) {
          agentTurns = points;
          matched = matchTurns(agentTurns.map((t) => turnKey(t.text)), hubKeys, ThreadManager.SYNC_SKIP_TOLERANCE);
        }
      }
      const agentIndex = matched?.hubToAgent[targetIndex] ?? -1;
      if (agentIndex < 0) throw new HttpError(409, `this turn is not in ${thread.agent}'s own history, so it cannot be edited`);
      const at = agentTurns[agentIndex];
      try {
        if (at.forkBeforeRef && adapter.forkBeforeSession) {
          branchSession = await adapter.forkBeforeSession(thread.agentSessionId, thread.cwd, at.forkBeforeRef);
        } else if (agentIndex > 0 && agentTurns[agentIndex - 1].forkRef && adapter.forkSession) {
          branchSession = await adapter.forkSession(thread.agentSessionId, thread.cwd, agentTurns[agentIndex - 1].forkRef);
        } else {
          throw new HttpError(409, `${thread.agent} cannot copy a conversation up to just before this message`);
        }
      } catch (err) {
        this.store.messageEdits.failed(threadId, requestId);
        if (err instanceof HttpError) throw err;
        throw new HttpError(502, `could not copy the ${thread.agent} conversation: ${err instanceof Error ? err.message : err}`);
      }
      this.store.messageEdits.ready(threadId, requestId, branchSession);
    }

    const newTurnId = randomUUID();
    await this.dropSession(threadId, 'message_edited');
    this.store.transaction(() => {
      this.store.messageEdits.archive(threadId, requestId, starts[hubIndex].seq);
      this.store.updateThread(threadId, { agentSessionId: branchSession, status: 'idle' }, { touch: true });
      this.store.messageEdits.commit(threadId, requestId, newTurnId);
    });
    this.emitThreadEvent(threadId, null, 'thread.historyChanged', { requestId, turnId: newTurnId });

    const images = imageIds.map((id) => {
      const found = typeof id === 'string' ? this.attachments.image(threadId, id) : null;
      if (!found) throw new HttpError(404, 'an image of this message is no longer available');
      return found;
    });
    const videos = this.attachments.videos(threadId, videoIds);
    try {
      await this.startTurn(
        threadId,
        {
          text,
          images: images.map((it) => ({ data: it.image.data, mimeType: it.image.mimeType })),
          videos: videos.map((v) => v.id),
          workMode: typeof targetData.workMode === 'string' ? targetData.workMode : undefined,
          fromUser: true,
        },
        undefined,
        false,
        newTurnId,
      );
    } catch (err) {
      this.emitThreadEvent(threadId, newTurnId, 'turn.error', {
        message: `the edited message was kept, but sending it failed: ${err instanceof Error ? err.message : err}`,
        code: 'edit_send_failed',
      });
      throw err;
    }
    return { turnId: newTurnId, revision: this.store.history.latest(threadId) };
  }

  async canSeeImages(agent: string, model: string | null): Promise<boolean> {
    const adapter = this.adapters.get(agent);
    if (!adapter?.capabilities.images) return false;
    let option = await this.modelOption(adapter, model);
    if (adapter.modelForImages) option = await adapter.modelForImages(model);
    return !(option?.images === false && !option.imagesVia);
  }

  /** Check before creating a team task or reopening one; invalid pictures must not change its state. */
  async checkImages(agent: string, model: string | null, images: unknown[]): Promise<void> {
    if (!images.length) return;
    const adapter = this.adapters.get(agent);
    if (!adapter?.capabilities.images) throw new HttpError(400, `${agent} does not accept images`);
    let option = await this.modelOption(adapter, model);
    if (adapter.modelForImages) option = await adapter.modelForImages(model);
    if (option?.images === false && !option.imagesVia) throw new HttpError(400, `${option.label} cannot read images; pick another model`);
    this.attachments.check(images);
  }

  /**
   * Starts a turn in the background and returns its id right away.
   * A turn needs text, images, or both. Images are checked and stored before anything else changes.
   *
   * With `queue`, a message sent while a turn is running waits its turn instead of being refused:
   * it goes out when the running turn (and anything queued before it) has finished.
   */
  startTurn(
    threadId: string,
    input: Parameters<ThreadManager['startTurnReady']>[1],
    delivery?: Parameters<ThreadManager['startTurnReady']>[2],
    fromQueue = false,
    /** Sends this exact turn id, reserved by an edit; the edit's steps all use it. */
    reservedTurnId?: string,
    beforeStart?: (turnId: string) => void,
    personalControl?: { assistantSay: string; authorize?: () => void },
  ): Promise<{ turnId: string } | { queued: true; id: string }> {
    // Any new send or internal continuation takes precedence over a pending transient retry.
    // Only the retry's own resend carries its source and keeps the chain alive.
    if (typeof delivery?.source?.retry !== 'string') this.autoRetry.drop(threadId);
    // Record receipt before the per-thread setup chain. A human message queued behind a running
    // turn resets the idle clock now; the unattended turns it waits behind do not.
    if (!fromQueue && isHumanTurnInput(input, delivery)) {
      this.autoCompact.noteHuman(threadId);
      if (/^\/compact(?:\s|$)/.test(typeof input.text === 'string' ? input.text.trim() : '')) this.autoCompact.resetManual(threadId);
    }
    // Setup may await discovery or an idle runtime refresh. Keep competing sends in order.
    const previous = this.startingTurns.get(threadId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.startTurnReady(threadId, input, delivery, fromQueue, reservedTurnId, beforeStart, personalControl));
    this.startingTurns.set(threadId, next);
    const clean = () => {
      if (this.startingTurns.get(threadId) === next) this.startingTurns.delete(threadId);
      this.startNextQueued(threadId);
    };
    void next.then(clean, clean);
    return next;
  }

  /**
   * A person's own message may take over a turn whose only unfinished work is the agent's schedule
   * timer. Automated wakes, coordination deliveries and messages behind a pending decision still queue.
   */
  private canInterruptScheduleWait(
    threadId: string,
    input: {
      fromUser?: boolean; human?: boolean; scheduled?: unknown; review?: boolean; proactive?: unknown;
      autoContinuation?: boolean; handover?: unknown; handoverFrom?: string;
      channel?: unknown; dispatchRunId?: string; lowPriority?: boolean;
    },
    delivery?: unknown,
    fromQueue = false,
  ): boolean {
    const run = this.running.get(threadId);
    if (!run || run.cancelRequested) return false;
    if (fromQueue || delivery || !(input.fromUser === true || input.human === true)
      || input.scheduled || input.review || input.proactive || input.autoContinuation
      || input.handoverFrom || input.handover || input.channel || input.dispatchRunId || input.lowPriority) return false;
    if (this.topicSupervision.isReadOnlyChecker(threadId)) return false;
    if (this.pendingApprovals(threadId).length > 0 || this.pendingInputs(threadId).length > 0) return false;
    return this.sessions.get(threadId)?.isWaitingOnlyOnSchedule?.() === true;
  }

  /** Creates the exit signal before a turn can finish; a small bound keeps old ids from accumulating. */
  private armTurnExit(turnId: string): Promise<void> {
    const existing = this.turnExits.get(turnId);
    if (existing) return existing.promise;
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    this.turnExits.set(turnId, { promise, resolve, settled: false });
    if (this.turnExits.size > 200) {
      const oldest = this.turnExits.keys().next().value as string | undefined;
      if (oldest && oldest !== turnId) this.turnExits.delete(oldest);
    }
    return promise;
  }

  private markTurnExited(turnId: string): void {
    const exit = this.turnExits.get(turnId);
    if (!exit || exit.settled) return;
    exit.settled = true;
    exit.resolve();
  }

  /** Waits until runTurn's final status write and handover settlement are complete, not merely until
   *  `running` is cleared. A stuck agent falls back to the ordinary queue after the timeout. */
  private async waitForTurnExit(threadId: string, turnId: string, timeoutMs: number): Promise<void> {
    const existing = this.turnExits.get(turnId);
    const exited = existing
      ? existing.promise
      : this.running.get(threadId)?.turnId === turnId
        ? this.armTurnExit(turnId)
        : Promise.resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try { await Promise.race([exited, timeout]); }
    finally { if (timer) clearTimeout(timer); }
  }

  private async startTurnReady(
    threadId: string,
    input: { voiceSummary?: string; workMode?: unknown; text?: unknown; displayText?: string; channel?: TurnChannel; origin?: TurnOrigin; attachedContext?: unknown; coalesce?: TurnBatch; images?: unknown; videos?: unknown; queue?: unknown; mentions?: unknown; references?: unknown; collaboration?: CoordinationSetup; handoverFrom?: string; handoverReferences?: string[]; autoContinuation?: boolean; handover?: unknown; scheduled?: unknown; review?: boolean; proactive?: unknown; fromUser?: boolean; human?: boolean; originRef?: string; dispatchRunId?: string; replaceKey?: string; lowPriority?: boolean; delegate?: boolean; swarm?: boolean },
    delivery?: { turnId: string; source: Record<string, unknown>; displayText: string; claim: () => void },
    fromQueue = false,
    reservedTurnId?: string,
    beforeStart?: (turnId: string) => void,
    personalControl?: { assistantSay: string; authorize?: () => void },
  ): Promise<{ turnId: string } | { queued: true; id: string }> {
    let thread = this.getThread(threadId);
    if (this.changingModes.has(threadId)) throw new HttpError(409, '模式正在切换，请稍后发送');
    if (input.workMode !== undefined) thread.workMode = this.validateWorkMode(thread.agent, input.workMode);
    const reviewTurn = input.review === true || this.topicSupervision.isReadOnlyChecker(threadId);
    const originalText = typeof input.text === 'string' ? input.text.trim() : '';
    const personOrigin = !reviewTurn && isPersonTurnInput(input, delivery);
    const humanOrigin = input.human === true || personOrigin;
    const queuedAttachments = this.queuedReferenceInputs.get(input);
    const humanAttachments = queuedAttachments !== undefined || !reviewTurn && input.fromUser === true && !delivery && !input.scheduled && !input.review && !input.proactive && !input.autoContinuation && !input.handoverFrom && !input.handover && !input.channel && !input.dispatchRunId;
    const reference = this.references.prepare(threadId, originalText, humanAttachments, input.handoverFrom, queuedAttachments ?? input.references);
    if (thread.workMode === 'plan' && /^\/goal(?:\s|$)/.test(originalText) && !['/goal', '/goal pause', '/goal clear'].includes(originalText)) throw new HttpError(409, '请切到执行模式后启动目标');
    const mentions = Array.isArray(input.mentions) && input.mentions.length ? input.mentions : undefined;
    if ((mentions || input.collaboration) && !this.coordination) throw new HttpError(400, '协作不可用');
    let rawText = await this.coordination?.previewMentions(threadId, originalText, mentions, input.collaboration) ?? originalText;
    const origin = normalizeTurnOrigin(input.origin);
    const attachedContext = normalizeAttachedContext(input.attachedContext);
    const rawImages = Array.isArray(input.images) ? input.images : [];
    const storedVideos = this.attachments.videos(threadId, input.videos);
    const videoIds = storedVideos.map(v => v.id);
    if (storedVideos.length && /^\/\S+/.test(rawText)) throw new HttpError(400, '视频和文件请随普通消息发送，不能附在斜杠命令后');
    if (!rawText && !reference.references.length && rawImages.length === 0 && !storedVideos.length) throw new HttpError(400, 'text is empty');
    personalControl?.authorize?.();
    if (thread.archivedAt && !this.backgroundThreads.has(threadId)) throw new HttpError(409, 'this thread is archived; restore it first');
    const goalAction = originalText === '/goal' ? 'show' : originalText === '/goal pause' ? 'pause' : originalText === '/goal clear' ? 'clear' : null;
    const expectedWorkMode = thread.workMode;
    const queuedHumanAhead = () => (this.queues.get(threadId) ?? []).some(q => !q.error && (q.fromUser || q.human));
    let preemptedSchedule = false;
    if (!goalAction && this.running.has(threadId) && !this.autoHandover.held(threadId)
      && !(queuedHumanAhead() && input.queue !== true)
      && this.canInterruptScheduleWait(threadId, input, delivery, fromQueue)) {
      // Refuse invalid work before stopping a turn that is already running.
      this.attachments.check(rawImages);
      if (rawImages.length) await this.checkImages(thread.agent, thread.model, rawImages);
      this.git.assertTurnAllowed(thread.cwd);
      // Re-check after async image capability lookup in case the turn already finished or left schedule wait.
      const staleTurnId = (!rawImages.length || (!this.autoHandover.held(threadId)
        && !(queuedHumanAhead() && input.queue !== true)
        && this.canInterruptScheduleWait(threadId, input, delivery, fromQueue)))
        ? this.running.get(threadId)?.turnId
        : undefined;
      if (staleTurnId) {
        await this.cancelTurn(threadId, { keepQueue: true });
        await this.waitForTurnExit(threadId, staleTurnId, this.schedulePreemptTimeoutMs);
      }
      // The thread may have been deleted, archived or switched while cancellation was in flight.
      thread = this.getThread(threadId);
      if (this.changingModes.has(threadId)) throw new HttpError(409, '模式正在切换，请稍后发送');
      if (input.workMode !== undefined) thread.workMode = this.validateWorkMode(thread.agent, input.workMode);
      else if (thread.workMode !== expectedWorkMode) throw new HttpError(409, '工作模式已变化，请重新发送');
      if (thread.archivedAt && !this.backgroundThreads.has(threadId)) throw new HttpError(409, 'this thread is archived; restore it first');
      preemptedSchedule = Boolean(staleTurnId) && !this.running.has(threadId) && !this.autoHandover.held(threadId) && !queuedHumanAhead();
    }
    const queuedWorkAhead = !fromQueue && Boolean(this.queues.get(threadId)?.some(q => !q.error));
    if (this.running.has(threadId)
      || this.autoHandover.held(threadId) && !input.handover && !input.autoContinuation
      || queuedWorkAhead && !preemptedSchedule) {
      const adapter = this.adapters.get(thread.agent);
      const session = this.sessions.get(threadId);
      if (this.running.has(threadId) && !delivery && goalAction && !rawImages.length && !mentions && adapter?.capabilities.goal?.controls.includes(goalAction)) {
        if (!session?.controlGoal) throw new HttpError(409, '智能体正在启动，请稍后重试目标操作。');
        // A control must not wait behind the work it is supposed to stop. It has its own
        // transcript entry, but does not claim or release the running turn's lock/hooks.
        const turnId = randomUUID();
        // Marked, so whoever reads turn endings can tell an answer to a control from finished work.
        this.emitThreadEvent(threadId, turnId, 'turn.started', { text: originalText, control: true });
        if (goalAction === 'pause') {
          for (const [id, approval] of this.approvals) {
            if (approval.threadId === threadId) this.resolveApproval(id, { cancelled: true });
          }
        }
        void session.controlGoal(goalAction).then((text) => {
          if (!this.store.getThread(threadId)) return;
          this.emitThreadEvent(threadId, turnId, 'message.delta', { text });
          this.emitThreadEvent(threadId, turnId, 'turn.done', { stopReason: 'end_turn' });
        }).catch((error) => {
          if (this.store.getThread(threadId)) this.emitThreadEvent(threadId, turnId, 'turn.error', { message: String(error) });
        });
        return { turnId };
      }
      if (input.queue !== true) throw new HttpError(409, 'a turn is already running in this thread');
      const queue = this.queues.get(threadId) ?? [];
      const tail = queue.at(-1);
      const batch = input.coalesce ? { ...input.coalesce, body: referenceBody(input.coalesce.body) } : undefined;
      const ids = [...new Set([...(tail?.references ?? []), ...reference.references.map(value => value.id)])];
      const merged = batch && tail?.coalesce && !tail.error && ids.length <= 12 ? mergeBatches(tail.coalesce, batch) : null;
      if (tail && merged) {
        const shape = batchShape(merged.parts);
        const displayText = referenceDisplay(shape.displayText, this.references.prepare(threadId, '', true, undefined, ids).references);
        this.setQueue(threadId, [...queue.slice(0, -1), { ...tail, ...shape, displayText, text: merged.body + merged.context, references: ids, coalesce: merged, fromUser: merged.parts.some(part => part.kind === 'person'), ...(tail.delegate || input.delegate ? { delegate: true } : {}) }]);
        return { queued: true, id: tail.id };
      }
      const replaceIndex = input.replaceKey
        ? queue.findIndex((q) => !q.error && q.replaceKey === input.replaceKey)
        : -1;
      if (replaceIndex < 0 && queue.length >= MAX_QUEUED) throw new HttpError(409, `at most ${MAX_QUEUED} messages can wait in a thread`);
      this.attachments.check(rawImages); // a bad image is refused now, not when its turn comes
      const queued: QueuedTurn = { ...(personalControl ? { assistantSay: personalControl.assistantSay } : {}), ...(input.dispatchRunId ? { dispatchRunId: input.dispatchRunId } : {}), ...(input.delegate ? { delegate: true } : {}), voiceSummary: input.voiceSummary, workMode: thread.workMode ?? 'execute', id: replaceIndex >= 0 ? queue[replaceIndex]!.id : randomUUID(), text: reference.displayText, ...(input.displayText !== undefined ? { displayText: referenceDisplay(input.displayText, reference.references) } : {}), channel: input.channel, ...(origin ? { origin } : {}), ...(attachedContext ? { attachedContext } : {}), ...(batch ? { coalesce: batch } : {}), images: rawImages, videos: videoIds, ...(mentions ? { mentions } : {}), references: reference.references.map(value => value.id), ...(input.collaboration ? { collaboration: input.collaboration } : {}), ...(input.fromUser ? { fromUser: true } : {}), ...(input.human ? { human: true } : {}), ...(input.originRef ? { originRef: input.originRef } : {}), ...(input.replaceKey ? { replaceKey: input.replaceKey } : {}), ...(input.lowPriority ? { lowPriority: true } : {}) };
      if (replaceIndex >= 0) {
        const nextQueue = [...queue];
        nextQueue[replaceIndex] = queued;
        this.setQueue(threadId, nextQueue);
      } else if (input.fromUser === true && !input.lowPriority) {
        // Human messages always go ahead of low-priority automated supervision nudges/wakes.
        const firstLow = queue.findIndex((q) => !q.error && q.lowPriority === true);
        const nextQueue = firstLow >= 0
          ? [...queue.slice(0, firstLow), queued, ...queue.slice(firstLow)]
          : [...queue, queued];
        this.setQueue(threadId, nextQueue);
      } else {
        this.setQueue(threadId, [...queue, queued]);
      }
      return { queued: true, id: queued.id };
    }

    // This turn now owns the idle thread. Only an actual compaction adds an await here; ordinary
    // turns keep their original setup timing. Slash commands manage themselves.
    if (!/^\/\S+/.test(originalText)) {
      const compaction = this.autoCompactDecision(thread, humanOrigin);
      if (compaction) {
        try {
          // A concurrent trigger shares the in-flight promise; it cannot issue a second `/compact`.
          await this.autoCompact.runExclusive(thread.id, () => this.performAutoCompact(thread, compaction));
        } catch {
          // Compaction is an optimization. Never lose or delay the accepted message over it.
        }
        // A timeout may have dropped the session; resume from the freshly stored native session id.
        thread = this.getThread(threadId);
      }
    }

    if ((mentions || input.collaboration) && !this.coordination?.metadata(threadId)) {
      if (!this.coordination) throw new HttpError(400, '协作不可用');
      await this.coordination.enable(threadId, input.collaboration);
    }
    rawText = this.coordination?.mentionText(threadId, reference.text, mentions) ?? reference.text;
    // Slash commands have their own argument grammar; hidden instructions become unwanted arguments.
    const slashCommand = /^\/\S+/.test(rawText);
    // A collaboration member spoken to by the person directly answers the person, not the lead.
    const fromUser = Boolean(input.fromUser && !delivery && this.coordination?.isMember(threadId));
    // A resent prompt (a retry, a handover) carries its blocks already: they are not attached twice.
    const gate: InjectionGate = (kind, block) => !rawText.includes(`<calli-${kind}>`) && this.injections.needed(threadId, kind, block);
    const coordinated = slashCommand ? rawText : rawText ? (this.coordination?.instructions(input.handoverFrom ?? threadId, rawText, fromUser, gate) ?? rawText) : '';
    // A background question goes as asked: no hints, tools or progress request around it.
    const bare = this.backgroundThreads.has(threadId);
    const interruptedContext = !bare && !slashCommand && Boolean(rawText) && !input.voiceSummary && !input.handover
      && !reviewTurn && !input.autoContinuation && !input.scheduled && !input.review && !input.proactive && !delivery
      && input.displayText === undefined
      ? this.interruptedFollowupContext(threadId)
      : null;
    const discoverable = reviewTurn
      ? coordinated
      : slashCommand || !rawText || bare ? coordinated : this.personal.instructions(threadId, coordinated, gate);
    // With the board's consent, the agent is asked to say where the work stands; read back at the end.
    // Writing mode's way of working for its stage; an edit the person made is mentioned once.
    const writing = !reviewTurn && !slashCommand && rawText ? thread.writing : null;
    const written = writing ? writingInstructions(discoverable, writing) : discoverable;
    const hasUserContent = Boolean(rawText || rawImages.length);
    const isChild = Boolean(thread.forkGroup && thread.forkGroup !== thread.id);
    const isPureWorker = Boolean(isChild && (thread.supervised || thread.forkKind === 'ask'));
    const hasCollaboration = Boolean(this.coordination?.metadata(thread.id));
    const canDelegate = !reviewTurn && !bare && !slashCommand && hasUserContent && !isPureWorker && !hasCollaboration;
    const delegationIntent = canDelegate && (input.delegate === true || detectDelegationIntent(rawText));
    const explicitDispatch = canDelegate && (input.delegate === true || hasExplicitDispatchIntent(rawText));
    const dispatchBlock = explicitDispatch && !rawText.includes('<calli-dispatch>')
      ? (input.delegate === true ? SWITCH_DISPATCH_PROMPT : SPOKEN_DISPATCH_PROMPT)
      : null;
    const isRootConversation = isDefaultDelegateRoot(thread);
    const dispatchSettings = this.topicSupervision.dispatchSettings();
    const channelParts = input.channel?.parts;
    const onlyPersonChannel = !input.channel
      || (input.channel.kind === 'mixed' && Boolean(channelParts?.length) && channelParts!.every(part => part.kind === 'person'));
    const ordinaryHumanTurn = humanOrigin && onlyPersonChannel;
    const useDefaultDelegate = canDelegate && isRootConversation && !explicitDispatch
      && ordinaryHumanTurn
      && !rawText.includes('<calli-supervision-wake>')
      && resolveDefaultDelegate(dispatchSettings, threadId);
    const defaultDispatchBlock = useDefaultDelegate && !rawText.includes('<calli-dispatch-default>')
      ? DEFAULT_DELEGATE_PROMPT
      : null;
    const forkBlock = !reviewTurn && !bare && !slashCommand && hasUserContent ? this.forkDirectoryBlock(thread, rawText, delegationIntent) : null;
    const forksAlreadyPresent = rawText.includes('<calli-forks>');
    const withForks = forkBlock && !forksAlreadyPresent && (delegationIntent || gate('forks', forkBlock)) ? (written ? `${written}\n\n${forkBlock}` : forkBlock) : written;
    // On a lightweight fork's first turn (no copied history, no native session yet), attach a
    // 0-token paired Q&A progress anchor from the source thread so the incoming agent/model can
    // continue seamlessly without LLM summarization or full-history replay.
    const isFreshLightFork = !reviewTurn && !bare && !slashCommand && hasUserContent
      && Boolean(thread.forkedFrom) && !thread.agentSessionId
      && this.store.listEventsOfType(threadId, 'turn.started').length === 0;
    const forkSource = isFreshLightFork ? this.store.getThread(thread.forkedFrom!) : null;
    const anchorBlock = forkSource
      ? buildForkAnchor(
          { id: forkSource.id, title: forkSource.title, cwd: forkSource.cwd, worktree: forkSource.worktree },
          this.store.listEvents(forkSource.id, 0, -1),
        )
      : null;
    const withAnchor = anchorBlock && (!gate || gate('fork-anchor', anchorBlock)) ? (withForks ? `${withForks}\n\n${anchorBlock}` : anchorBlock) : withForks;
    // If the prior user request was cancelled before the native agent kept it, a short follow-up
    // like "what is it for?" still needs that interrupted request to interpret the ask.
    const contextual = interruptedContext ? interruptedFollowupPrompt(interruptedContext, withAnchor) : withAnchor;
    const goalLoopBlock = !reviewTurn && !bare && !slashCommand && hasUserContent ? this.goalLoop.promptBlock(threadId) : null;
    const withGoalLoop = goalLoopBlock && !rawText.includes('<calli-goal-loop>') ? (contextual ? `${contextual}\n\n${goalLoopBlock}` : goalLoopBlock) : contextual;
    const askProgress = !reviewTurn && !bare && !slashCommand && Boolean(rawText) && this.progressWanted();
    const text = askProgress ? progressInstructions(withGoalLoop, gate) : withGoalLoop;

    const hasQuotedImages = !slashCommand && extractQuotedImages(rawText).length > 0;
    let canSeeQuoted = false;
    if (rawImages.length > 0) {
      await this.checkImages(thread.agent, thread.model, rawImages);
      canSeeQuoted = true;
    } else if (hasQuotedImages) {
      canSeeQuoted = await this.canSeeImages(thread.agent, thread.model);
    }
    if (rawImages.length > 0 || hasQuotedImages) {
      // The model lookup above can take a moment, so check again before claiming the thread.
      if (this.running.has(threadId)) throw new HttpError(409, 'a turn is already running in this thread');
      if (this.changingModes.has(threadId) || input.workMode === undefined && this.getThread(threadId).workMode !== thread.workMode) throw new HttpError(409, '工作模式已变化，请重新发送');
    }
    this.git.assertTurnAllowed(thread.cwd);
    const { stored, images } = this.attachments.save(threadId, rawImages);
    const quoted = hasQuotedImages
      ? resolveQuotedImages(text, {
          canSee: canSeeQuoted,
          existingCount: images.length,
          readAttachment: (id) => this.attachments.image(threadId, id)?.image ?? null,
          readFileImage: (path) => {
            try { return this.getThreadImage(threadId, path); } catch { return null; }
          },
        })
      : { text, images: [] };
    const personalHuman = !reviewTurn && this.personal.router.status().threadId === threadId && input.fromUser === true
      && !delivery && !input.scheduled && !input.review && !input.proactive && !input.autoContinuation;
    const personalWorker = !reviewTurn && this.personal.router.status().threadId === threadId
      && input.channel?.kind === 'worker' && this.personal.supervision.settings().enabled;
    const context = (personalHuman || personalWorker) && !slashCommand
      ? await this.personal.router.context(threadId, { includeCalendar: personalHuman })
      : null;
    const suffix = context?.suffix && !quoted.text.includes('<calli-personal-router>') ? context.suffix : '';
    const promptText = (context?.text ?? '') + quoted.text + suffix + this.attachments.videoNote(threadId, storedVideos)
      + ((dispatchBlock ?? defaultDispatchBlock) ? `\n\n${dispatchBlock ?? defaultDispatchBlock}` : '');
    const modelImages = quoted.images.length ? [...images, ...quoted.images] : images;
    // Internal callers may attach protocol context. Only the person's words (or a channel
    // summary) belong in the conversation, its queue, and later replay/continuation views.
    const displayText = referenceDisplay(delivery?.displayText ?? input.displayText ?? reference.displayText.split('\n\n[指定协作对象]')[0], reference.references);
    const followupContextText = interruptedContext
      ? [interruptedContext, referenceBody(displayText)].filter(Boolean).join('\n\n').slice(-FOLLOWUP_CONTEXT_LIMIT)
      : null;

    const turnId = delivery?.turnId ?? reservedTurnId ?? randomUUID();
    if (askProgress) this.reportTurns.add(turnId);
    const restoreSeat = input.handoverFrom ? this.coordination?.handoverCheckpoint(input.handoverFrom) : undefined;
    // A task message can name a placeholder branch, including the first new message in a full
    // fork whose log was copied. Once renamed the check is a cheap branch-name comparison; pure
    // Chinese text returns before any git command. Never delays the turn.
    const spokenText = askedText(displayText);
    const upgradeFromMessage = thread.worktree && isPlaceholderBranch(thread.worktree.branch) && firstWorkSlug(spokenText)
      ? spokenText
      : null;
    let firstMessageText: string | null = upgradeFromMessage;
    try {
      this.store.transaction(() => {
        delivery?.claim();
        this.references.grant(threadId, reference.references);
        personalControl?.authorize?.();
        beforeStart?.(turnId);
        context?.commit();
        // New work reopens a thread the person had marked done.
        if (thread.doneAt && !slashCommand) this.store.setThreadProgress(threadId, { doneAt: null });
        if (writing?.edited) {
          const now = this.store.getThread(threadId)?.writing;
          if (now) this.store.setThreadWriting(threadId, { stage: now.stage, file: now.file });
        }
        this.running.set(threadId, { turnId, cancelRequested: false, since: new Date().toISOString() });
        this.modelQueues.delete(threadId);
        this.store.updateThread(threadId, { status: 'running', workMode: thread.workMode ?? 'execute', hubTurnAt: new Date().toISOString() }, { touch: true });
        if (thread.title === 'New thread' && !input.voiceSummary) {
          const title = askedText(displayText).split('\n')[0].slice(0, 60) || (storedVideos.length ? storedVideos.every(v => isVideoType(v.mimeType)) ? '视频' : storedVideos[0].name : '图片');
          this.store.updateThread(threadId, { title });
          this.store.setTitleBy(threadId, 'default');
          firstMessageText = askedText(displayText);
        }
        this.emitThreadEvent(threadId, turnId, 'turn.started', {
          text: promptText,
          ...(humanOrigin && /^\/compact(?:\s|$)/.test(originalText) ? { manualCompact: true } : {}),
          ...(input.channel ? { channel: input.channel } : {}),
          ...(origin ? { origin } : {}),
          ...(attachedContext ? { attachedContext } : {}),
          ...(input.displayText !== undefined ? { hiddenPrompt: true } : {}),
          ...(bare ? { background: true } : {}),
          ...(input.voiceSummary ? { voiceSummary: input.voiceSummary } : {}),
          speed: thread.speed,
          workMode: thread.workMode ?? 'execute',
          ...(delivery ? { coordination: delivery.source } : {}),
          ...(fromUser ? { fromUser: true } : {}),
          ...(humanOrigin ? { human: true } : {}),
          ...(input.originRef ? { originRef: input.originRef } : {}),
          userOrigin: personOrigin ? 'person' : 'hub',
          ...(personalHuman ? { personalOrigin: 'person' } : {}),
          ...(personalControl ? { assistantSay: personalControl.assistantSay } : {}),
          ...(input.dispatchRunId ? { dispatchRunId: input.dispatchRunId } : {}),
          ...(promptText !== displayText ? { displayText } : {}),
          ...(interruptedContext ? {
            // The delivered prompt includes the previous interrupted request.
            interruptedFollowup: true,
            // Bounded user request text reused if this follow-up is interrupted too.
            followupContextText,
          } : {}),
          ...(stored.length ? { images: stored } : {}),
          ...(storedVideos.length ? { videos: storedVideos } : {}),
          ...(typeof input.handover === 'string' && input.handover ? { handover: input.handover, handoverLabel: this.adapters.get(input.handover)?.label ?? input.handover } : {}),
          ...(input.scheduled === true ? { scheduled: true } : {}),
          ...(input.review === true || reviewTurn ? { review: true } : {}),
          ...(input.proactive === true ? { proactive: true } : {}),
          ...(input.swarm === true ? { swarm: true } : {}),
        });
      });
    } catch (err) { restoreSeat?.(); this.running.delete(threadId); this.reportTurns.delete(turnId); throw err; }
    // A local, zero-cost upgrade when the first ask already contains English. Never delays the turn.
    if (firstMessageText) void this.renameWorktreeBranchFromText(threadId, firstMessageText).catch(() => null);
    void this.runTurn(thread, turnId, { text: promptText, images: modelImages })
      .finally(() => this.markTurnExited(turnId))
      .catch(() => undefined);
    return { turnId };
  }

  /** Session coordinates without reading history or starting an agent. */
  async handoverLocation(threadId: string) {
    const thread = this.getThread(threadId);
    const adapter = this.adapters.get(thread.agent);
    const location = await adapter?.sessionLocation?.(thread.agentSessionId, thread.cwd);
    return { threadId, agent: thread.agent, agentLabel: adapter?.label ?? thread.agent,
      adapter: adapter?.id ?? null, sessionId: thread.agentSessionId, cwd: thread.cwd,
      sessionPath: location?.sessionPath ?? null, title: thread.title, status: thread.status };
  }

  /**
   * The read-only lineage of a thread, oldest first, ending at the thread itself.
   * Walks `forkedFrom` (and any unmigrated legacy `handover.sourceId`) without loops.
   */
  handoverChain(thread: { id: string }): ChainSegment[] {
    const segments: ChainSegment[] = [];
    const seen = new Set<string>();
    for (let cursor: string | null = thread.id; cursor && !seen.has(cursor);) {
      seen.add(cursor);
      const current = this.store.getThread(cursor);
      if (!current) break;
      segments.unshift({
        id: current.id,
        title: current.title,
        updatedAt: current.updatedAt,
        archived: Boolean(current.archivedAt),
        preview: current.preview ?? null,
        lowerSeq: 0,
        upperSeq: this.store.history.latest(current.id),
      });
      cursor = current.forkedFrom ?? (current.handover && !current.handover.detached ? current.handover.sourceId : null);
    }
    return segments;
  }

  /** Read-only 0-token handover brief for copying to another tool or agent. */
  async handoverSummary(
    threadId: string,
    opts: { carryFailed?: boolean } = {},
  ): Promise<{ summary: string; source: 'log' }> {
    const thread = this.threadView(threadId);
    const events = this.listEventsSince(threadId, 0);
    const adapter = this.adapters.get(thread.agent);
    const checkout = await findCheckout(thread.cwd);
    const worktree = checkout && !samePath(checkout.top, checkout.main)
      ? { root: checkout.top, branch: checkout.branch, main: checkout.main }
      : thread.worktree ? { root: thread.worktree.root, branch: thread.worktree.branch, main: thread.worktree.of } : null;
    const context = handoverBrief({ threadId, from: adapter?.label ?? thread.agent, cwd: thread.cwd, worktree, lead: this.coordination?.leads(threadId) })
      + this.personal.context(threadId);
    const lastTurn = this.store.listTurns(threadId).at(-1)?.turnId ?? null;
    const failedTurn = lastTurn && this.store.listTurnEvents(threadId, lastTurn).some(e => e.type === 'turn.error') ? lastTurn : null;
    const retryStart = failedTurn ? this.store.listTurnEvents(threadId, failedTurn).find(e => e.type === 'turn.started') : undefined;
    const retry = opts.carryFailed && retryStart ? String(retryStart.data.displayText ?? retryStart.data.text ?? '') : '';
    const brief = [context, synthesizeBrief(events)].filter(Boolean).join('\n\n');
    return { summary: retry ? `${brief}\n\n## 继续未完成的这一轮\n\n${retry}` : brief, source: 'log' };
  }

  hasAgent(id: string): boolean { return this.adapters.has(id); }
  canSwitchHandoverModel(id: string): boolean { return this.adapters.get(id)?.capabilities.modelSwitch === true; }
  /** Whether the adapter can tell two of its models' quota pools apart by their ids alone. */
  handoverSeparatesPools(id: string): boolean { return this.adapters.get(id)?.separateModelPools !== undefined; }
  /** Whether the instance reaches its models through a gateway, not the account's own plan. */
  handoverViaGateway(id: string): boolean { return this.adapters.get(id)?.routesThroughGateway?.() === true; }
  /** Whether two models on one instance bill independently, by the adapter's own word. */
  separateModelPools(id: string, from: string, to: string): boolean { return this.adapters.get(id)?.separateModelPools?.(from, to) === true; }
  async handoverModel(agent: string, model?: string | null): Promise<string | undefined> {
    try {
      const adapter = this.adapters.get(agent);
      const models = adapter ? await this.adapterModels(adapter) : [];
      return model ? models.find(m => m.id === model)?.id : models.find(m => m.isDefault)?.id;
    } catch { return model || undefined; }
  }
  notifyHandover(id?: string): void {
    if (id) { if (this.store.getThread(id)) this.emitThreadEvent(id, null, 'thread.updated', {}); }
    else for (const listener of this.listeners) listener({ threadId: '', seq: 0, turnId: null, type: 'handover.updated', ts: new Date().toISOString(), data: {} });
  }
  /** Cancels an autonomous background turn on this thread so automatic continuation can proceed without colliding with it. */
  async stopBackgroundTurn(threadId: string): Promise<void> {
    const run = this.running.get(threadId);
    const nativeTurns = this.nativeTurns.get(threadId);
    if (!run || !nativeTurns || ![...nativeTurns.values()].includes(run.turnId)) return;
    if (!this.store.listTurnEvents(threadId, run.turnId).some(e => e.type === 'turn.started' && e.data.source === 'background')) return;
    await this.stopTurn(threadId).catch(() => undefined);
    if (this.running.get(threadId)?.turnId === run.turnId) {
      await new Promise<void>((resolve) => {
        const finish = () => { clearTimeout(timer); off(); resolve(); };
        const off = this.subscribe(e => { if (e.threadId === threadId && e.type === 'thread.updated' && !this.running.has(threadId)) finish(); });
        const timer = setTimeout(finish, 2000);
        if (!this.running.has(threadId)) finish();
      });
    }
  }
  async retryAutoHandoverTurn(id: string, failedTurn: string): Promise<void> {
    await this.stopBackgroundTurn(id);
    const failed = this.store.listTurnEvents(id, failedTurn).find(e => e.type === 'turn.started');
    if (!failed) throw new HttpError(409, 'failed turn not found');
    const images = ((failed.data.images ?? []) as Array<{ id: string }>).map(img => {
      const file = this.attachments.find(id, img.id);
      if (!file) throw new HttpError(409, 'handover attachment unavailable');
      return { data: readFileSync(file.path).toString('base64') };
    });
    const text = String(failed.data.displayText ?? failed.data.text ?? '');
    const turnId = randomUUID();
    await this.startTurn(id, { text: failed.data.hiddenPrompt ? failed.data.text : text, ...(failed.data.hiddenPrompt ? { displayText: text } : {}), channel: failed.data.channel as TurnChannel | undefined, origin: failed.data.origin as TurnOrigin | undefined, attachedContext: failed.data.attachedContext, images, videos: ((failed.data.videos ?? []) as Array<{ id: string }>).map(v => v.id), autoContinuation: true }, {
      turnId, source: { retry: failedTurn }, displayText: text,
      claim: () => this.coordination?.retryHandoverTurn(id, failedTurn, turnId),
    }, true);
  }

  /** The facts behind a thread that wants the person, for the companion to put in words. Read-only, no model. */
  threadBrief(id: string): ThreadBrief {
    const thread = this.getThread(id);
    const pendingApprovals = [...this.approvals].filter(([, approval]) => approval.threadId === id).map(([approvalId]) => approvalId);
    return readBrief(this.store, thread, { pendingApprovals, resume: this.quotaResume.view(id) !== null });
  }

  /**
   * The person's 「接着做」 on a thread that stopped on an error: the failed ask goes out again, as
   * the quota watch would send it, and any watch on the thread is dropped since it is moot now.
   */
  async retryFailedTurn(id: string): Promise<ThreadView> {
    const thread = this.getThread(id);
    if (thread.archivedAt) throw new HttpError(409, 'the thread is archived');
    if (this.running.has(id) || this.threadView(id).waiting) throw new HttpError(409, 'the thread is busy');
    const failed = thread.status === 'error' ? this.store.lastTurnFailure(id) : null;
    if (!failed) throw new HttpError(409, 'the thread did not stop on an error');
    if (failed.code === 'session_in_use') {
      try { await this.ensureSession(thread); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (this.adapters.get(thread.agent)?.sessionInUse?.(message)) return this.threadView(id);
        throw error;
      }
    }
    this.quotaResume.drop(id);
    this.autoRetry.drop(id);
    this.autoAdvance.drop(id);
    await this.retryAutoHandoverTurn(id, failed.turnId);
    return this.threadView(id);
  }

  /**
   * Whether a fork could carry this thread's conversation to another agent as a copy that stands on
   * its own: the same gate as a cross-account copy, without moving any collaboration seat.
   */
  private async canForkAcross(id: string, targetId: string): Promise<boolean> {
    const thread = this.getThread(id);
    if (targetId === thread.agent || !thread.agentSessionId || !this.adapters.get(thread.agent)?.sessionLocation || !this.adapters.get(targetId)?.importSession) return false;
    if ((this.store.lastContextUsed(id) ?? 0) > RESUME_HANDOVER_MAX_CONTEXT) return false;
    const agents = await this.listAgents();
    const kind = (agent: string) => agents.find(a => a.id === agent)?.adapter;
    return kind(thread.agent) !== undefined && kind(thread.agent) === kind(targetId);
  }

  /** Copies the thread's conversation into `target`'s account; null when it cannot be read or written. */
  async importHandoverSession(id: string, target: string): Promise<string | null> {
    const thread = this.getThread(id);
    try {
      const { sessionPath } = await this.adapters.get(thread.agent)!.sessionLocation!(thread.agentSessionId!, thread.cwd);
      return sessionPath ? await this.adapters.get(target)!.importSession!(sessionPath) : null;
    } catch (error) {
      console.error(`[handover] could not copy the conversation of ${id} to ${target}: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  /**
   * Automatic continuation on plan exhaustion: opens a lightweight fork on the chosen target
   * agent/model with the 0-token Arm 2 progress anchor, carrying over the failed turn, queued
   * messages, references, linked todos, and (for collaboration leads/members) the collaboration seat.
   */
  async executeAutoFork(id: string, target: HandoverTarget, failedTurnId?: string): Promise<ThreadView> {
    this.quotaResume.drop(id);
    this.autoRetry.drop(id);
    this.autoAdvance.drop(id);
    await this.stopBackgroundTurn(id);
    const teamMeta = this.coordination?.metadata(id);
    const isTeamMember = Boolean(teamMeta && !teamMeta.retired && teamMeta.rootId !== id);
    const isTeamLead = Boolean(this.coordination?.leads(id));
    const inTeam = isTeamMember || isTeamLead;
    const sourceThread = this.store.getThread(id);
    const carrySupervised = Boolean(!inTeam && sourceThread?.supervised && sourceThread.forkGroup);
    const carryOwner = carrySupervised && sourceThread
      ? this.topicSupervision.effectiveSupervisorId(sourceThread)
      : null;
    const fork = await this.forkThread(id, {
      grouped: !inTeam,
      lightweight: true,
      agent: target.agent,
      ...(target.model ? { model: target.model } : { model: null }),
      continueFromSource: true,
      forkKind: 'handoff',
      forkTag: inTeam ? null : '自动续跑',
      ...(carrySupervised ? { supervised: true } : {}),
      ...(carryOwner ? { supervisedBy: carryOwner } : {}),
      claimCollaboration: inTeam,
      ...(failedTurnId ? { failedTurnId } : {}),
      awaitStart: true,
    });
    if (carrySupervised) {
      this.store.updateThread(id, { supervised: false });
      this.emitThreadEvent(id, null, 'thread.updated', { supervised: false });
    }
    if (isTeamLead) this.store.reparentForkGroup(id, fork.id);
    this.autoHandover.inherit(id, fork.id);
    const queue = this.queues.get(id) ?? [];
    if (queue.length) {
      this.attachments.copyThread(id, fork.id);
      this.setQueue(id, []);
      this.setQueue(fork.id, [...(this.queues.get(fork.id) ?? []), ...queue]);
      this.startNextQueued(fork.id);
    }
    return this.threadView(fork.id);
  }

  /** Takes a waiting message out of the queue and hands it back, so the page can edit and resend it. */
  removeQueued(threadId: string, queuedId: string): { text: string; images: unknown[]; videos?: StoredVideo[]; mentions?: unknown[] } {
    this.getThread(threadId);
    const queue = this.queues.get(threadId) ?? [];
    const taken = queue.find((q) => q.id === queuedId);
    if (!taken) throw new HttpError(404, 'no such waiting message');
    const videos = this.attachments.videos(threadId, taken.videos);
    this.setQueue(threadId, queue.filter((q) => q.id !== queuedId));
    this.startNextQueued(threadId);
    return { text: taken.displayText ?? taken.text, images: taken.images, ...(videos.length ? { videos } : {}), ...(taken.mentions ? { mentions: taken.mentions } : {}) };
  }

  /** Interrupts the running turn so that this waiting message goes out next, ahead of the others. */
  async sendQueuedNow(threadId: string, queuedId: string): Promise<void> {
    this.getThread(threadId);
    const queue = this.queues.get(threadId) ?? [];
    const chosen = queue.find((q) => q.id === queuedId);
    if (!chosen) throw new HttpError(404, 'no such waiting message');
    delete chosen.error;
    this.setQueue(threadId, [chosen, ...queue.filter((q) => q !== chosen)]);
    const handover = this.autoHandover.view(threadId);
    // Send now lets the user continue after a stopped or failed automatic handover notice.
    if (handover.state === 'stopped' || handover.state === 'failed') this.autoHandover.clearNotice(threadId);
    if (this.running.has(threadId)) await this.cancelTurn(threadId, { keepQueue: true });
    else this.startNextQueued(threadId);
  }

  private setQueue(threadId: string, queue: QueuedTurn[]): void {
    if (queue.length) this.queues.set(threadId, queue);
    else this.queues.delete(threadId);
    this.emitThreadEvent(threadId, null, 'thread.updated', {});
  }

  /** Sends the next waiting message, if there is one. Called whenever a turn has finished. */
  private startNextQueued(threadId: string): void {
    if (this.autoHandover.queuePaused(threadId) || this.running.has(threadId) || this.startingTurns.has(threadId) || this.dispatchingQueues.has(threadId)) return;
    if (this.store.getThread(threadId)?.status === 'error' && this.store.lastTurnFailure(threadId)?.code === 'session_in_use') return;
    const queue = this.queues.get(threadId);
    const next = queue?.find(q => !q.error);
    if (!queue || !next) return;
    const rest = queue.filter(q => q !== next);
    this.dispatchingQueues.add(threadId);
    if (rest.length) this.queues.set(threadId, rest);
    else this.queues.delete(threadId);
    const input = { workMode: next.workMode, text: next.text, displayText: next.displayText, channel: next.channel, origin: next.origin, attachedContext: next.attachedContext, voiceSummary: next.voiceSummary, images: next.images, videos: next.videos, mentions: next.mentions, collaboration: next.collaboration, fromUser: next.fromUser, human: next.human, originRef: next.originRef, ...(next.delegate ? { delegate: true } : {}), ...(next.dispatchRunId ? { dispatchRunId: next.dispatchRunId } : {}) };
    if (next.references !== undefined) this.queuedReferenceInputs.set(input, next.references);
    this.startTurn(threadId, input, undefined, true, undefined, undefined, next.assistantSay ? { assistantSay: next.assistantSay } : undefined).catch((err) => {
      // The thread was archived or deleted in the meantime, or the message is no longer acceptable.
      console.error(`could not send a queued message: ${err instanceof Error ? err.message : err}`);
      if (this.store.getThread(threadId)) this.setQueue(threadId, [
        { ...next, error: err instanceof Error ? err.message : String(err) }, ...(this.queues.get(threadId) ?? []),
      ]);
    }).finally(() => {
      this.dispatchingQueues.delete(threadId);
      this.startNextQueued(threadId);
    });
  }

  /** A cancelled round cannot authorize new work while its process is still stopping. */
  activeTurnId(threadId: string): string | null {
    const run = this.running.get(threadId);
    return run && !run.cancelRequested ? run.turnId : null;
  }

  /**
   * Stops the running turn. Stopping means stopping: messages waiting behind it are not sent, they
   * are handed back (their text) so the caller can put them in front of the user again.
   */
  async cancelTurn(threadId: string, opts: { keepQueue?: boolean; authorize?: () => void } = {}): Promise<{ dropped: string[]; mentions?: unknown[] }> {
    this.getThread(threadId);
    // Stopping or cancelling a thread also revokes a retry waiting in its backoff. During shutdown
    // the durable watches are intentionally left for the next daemon start.
    if (!this.stopping) this.autoRetry.drop(threadId);
    if (!opts.keepQueue) await this.coordination?.beforeStop(threadId);
    opts.authorize?.();
    const mentions = opts.keepQueue ? [] : (this.queues.get(threadId) ?? []).flatMap(q => q.mentions ?? []);
    const dropped = opts.keepQueue ? [] : (this.queues.get(threadId) ?? []).map((q) => q.displayText ?? q.text).filter(Boolean);
    if (!opts.keepQueue && this.queues.has(threadId)) this.setQueue(threadId, []);
    await this.stopTurn(threadId);
    return { dropped, ...(mentions.length ? { mentions } : {}) };
  }

  private async stopTurn(threadId: string): Promise<void> {
    const run = this.running.get(threadId);
    if (run) run.cancelRequested = true;
    this.inputs.cancel(threadId, undefined, true);
    this.cancelApprovals(threadId);
    const session = this.sessions.get(threadId);
    if (session) await session.cancel();
  }

  /** Pending native approvals on a thread, for inspection by the ledger and supervision. */
  pendingApprovals(threadId: string): Array<{ approvalId: string; threadId: string; turnId: string; title: string; options: ApprovalRequest['options']; toolCall: Record<string, unknown> }> {
    const out: Array<{ approvalId: string; threadId: string; turnId: string; title: string; options: ApprovalRequest['options']; toolCall: Record<string, unknown> }> = [];
    for (const [approvalId, p] of this.approvals) {
      if (p.threadId === threadId) out.push({ approvalId, threadId: p.threadId, turnId: p.turnId, title: p.title, options: p.options, toolCall: p.toolCall });
    }
    return out;
  }

  /** Pending native questions/plan approvals on a thread, for inspection by the ledger and supervision. */
  pendingInputs(threadId: string) {
    return this.inputs.listPending(threadId);
  }

  /** Returns the permission modes supported by an agent adapter, synchronously. */
  agentPermissionModes(agentId: string): readonly PermissionMode[] {
    return this.adapters.get(agentId)?.capabilities.permissionModes ?? [];
  }

  /**
   * Answers a pending approval, optionally upgrading the thread's permission mode in one action.
   * Ordering prevents deadlocks on ACP/Codex sessions blocked inside requestPermission:
   * 1) persist upgraded permissionMode and disarm readonlyAuto, emit thread.updated;
   * 2) immediately resolve the pending approval so the adapter can unblock;
   * 3) asynchronously apply session.setPermissionMode with a timeout and never reject the approval.
   */
  resolveApprovalWithPermissionUpgrade(
    approvalId: string,
    decision: ApprovalDecision,
    switchPermissionMode?: 'auto_edit' | 'full_access',
    answeredBy?: ApprovalAttribution,
  ): boolean {
    if (switchPermissionMode !== undefined) {
      if (switchPermissionMode !== 'auto_edit' && switchPermissionMode !== 'full_access') {
        throw new HttpError(400, `invalid switchPermissionMode: ${String(switchPermissionMode)}`);
      }
      if ('cancelled' in decision) {
        throw new HttpError(400, 'switchPermissionMode cannot be used when cancelling an approval');
      }
    }
    const p = this.approvals.get(approvalId);
    if (!p) return false;
    if (!('cancelled' in decision) && !p.optionIds.includes(decision.optionId)) {
      throw new HttpError(400, `not one of the offered options: ${decision.optionId}`);
    }

    let liveUpgrade: { threadId: string; mode: 'auto_edit' | 'full_access' } | null = null;
    if (switchPermissionMode !== undefined) {
      const thread = this.store.getThread(p.threadId);
      if (!thread) throw new HttpError(404, 'thread not found');
      const mode = this.validatePermissionMode(thread.agent, switchPermissionMode) as 'auto_edit' | 'full_access';
      const rank: Record<string, number> = { ask: 0, auto_edit: 1, full_access: 2 };
      const shouldUpgrade = (rank[mode] ?? -1) > (rank[thread.permissionMode] ?? -1);
      if (shouldUpgrade) {
        const patch: Parameters<Store['updateThread']>[1] = { permissionMode: mode };
        if (thread.researchTrigger?.readonlyAuto === true) {
          const { readonlyAuto: _readonlyAuto, ...researchTrigger } = thread.researchTrigger;
          patch.researchTrigger = researchTrigger;
        }
        this.store.updateThread(thread.id, patch);
        this.emitThreadEvent(thread.id, null, 'thread.updated', {});
        liveUpgrade = { threadId: thread.id, mode };
      }
    }

    this.approvals.delete(approvalId);
    this.personal.supervision.clearFallbackTimer(approvalId);
    p.resolve(decision, answeredBy);

    if (liveUpgrade) {
      const session = this.sessions.get(liveUpgrade.threadId);
      if (session?.setPermissionMode) {
        void this.applyLivePermissionUpgrade(liveUpgrade.threadId, session, liveUpgrade.mode);
      }
    }
    return true;
  }

  private async applyLivePermissionUpgrade(
    threadId: string,
    session: AgentSession,
    mode: 'auto_edit' | 'full_access',
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => session.setPermissionMode?.(mode)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('setPermissionMode timed out')), 5_000);
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      console.warn(`[threads] live permission upgrade failed for ${threadId} -> ${mode}:`, err instanceof Error ? err.message : String(err));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Answers a pending approval. Returns false if there is none with this id.
   * An option the agent did not offer is an error: agents treat unknown ids as a refusal,
   * which would silently turn a mistyped "allow" into "deny".
   */
  resolveApproval(approvalId: string, decision: ApprovalDecision, answeredBy?: ApprovalAttribution): boolean {
    return this.resolveApprovalWithPermissionUpgrade(approvalId, decision, undefined, answeredBy);
  }

  private cancelApprovals(threadId: string, turnId?: string): void {
    for (const [id, thread] of this.approvalTurns) {
      if (thread === threadId && (turnId === undefined || id === turnId)) this.approvalTurns.delete(id);
    }
    for (const [id, approval] of this.approvals) {
      if (approval.threadId === threadId && (turnId === undefined || approval.turnId === turnId)) {
        this.resolveApproval(id, { cancelled: true });
      }
    }
  }

  /** Closes live agent processes. Threads and events stay in the store. */
  async shutdown(): Promise<void> {
    this.stopping = true;
    await this.warmups.shutdown();
    await Promise.all([...this.prewarmed.values()].map(warm => warm.dispose()));
    this.prewarmed.clear();
    await this.personal.explore.dispose();
    await this.lark.dispose();
    this.autoHandover.close();
    if (this.quotaWatch) clearInterval(this.quotaWatch);
    this.quotaResume.dispose();
    this.resilience.dispose();
    this.autoRetry.dispose();
    this.autoAdvance.dispose();
    this.swarm.dispose();
    this.topicSupervision.dispose();
    this.goalLoop.dispose();
    this.autoRecommend.dispose();
    this.projectLessons.dispose();
    await this.projectLessons.flushPending().catch(() => undefined);
    this.personal.ledger.stop();
    this.personal.supervision.dispose();
    this.coordination?.suspendAll();
    // The file mirror must finish its queued writes before callers remove the data directory.
    await this.personal.flushMirror().catch(() => undefined);
    for (const threadId of [...this.running.keys()]) await this.cancelTurn(threadId).catch(() => undefined);
    const deadline = Date.now() + 3000;
    while (this.running.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    await Promise.allSettled([...this.settlingHandovers]);
    for (const id of [...this.sessions.keys()]) await this.dropSession(id, 'shutdown');
    this.sessions.clear();
    this.sessionAdapters.clear();
  }

  /**
   * Synchronous so a turn that does not need compaction keeps the original setup timing. Expensive
   * lineage/human lookups run only when the measured context can actually cross a threshold.
   */
  private autoCompactDecision(thread: ThreadRecord, human: boolean): CompactionDecision | null {
    const settings = this.autoCompact.settings();
    const adapter = this.adapters.get(thread.agent);
    if (!settings.enabled || adapter?.capabilities.compact !== true || this.running.has(thread.id)) return null;
    const now = this.now();
    this.autoCompact.restoreFromStore(thread.id, () => {
      const persisted = this.store.lastAutoCompactState(thread.id);
      if (!persisted) return null;
      const manualStart = this.store.lastManualCompactStartSeq(thread.id, persisted.eventSeq);
      // A person compacted after this automatic snapshot: that explicit reset wins.
      if (manualStart != null) return null;
      return persisted;
    });
    let state = this.autoCompact.status(thread.id);
    if (state.circuitOpen) return null;
    if (state.cooldownUntil != null && now < state.cooldownUntil && !state.pendingVerify) return null;
    const context = this.store.lastContextObservation(thread.id);
    if (state.pendingVerify && context) {
      state = this.autoCompact.verifyPending(thread.id, context, now);
      if (state.pendingVerify === null && state.eventSeq != null) {
        this.store.updateAutoCompactState(thread.id, state.eventSeq, state);
      }
      if (state.circuitOpen) return null;
    }
    if (state.cooldownUntil != null && now < state.cooldownUntil) return null;
    const tokens = context?.tokens ?? null;
    const lastHumanAt = !human && tokens !== null && tokens >= settings.idleTokens
      ? this.persistedHumanAt(thread.id)
      : null;
    // Role is independent of the soft-cap threshold: idleTokens is often lower, and an idle main
    // thread must still qualify for idle compaction there.
    const roleMayMatter = tokens !== null && (tokens >= settings.idleTokens
      || (settings.mainSoftWindowTokens > 0 && tokens >= settings.mainSoftWindowTokens));
    const isMainOrLead = roleMayMatter && this.isAutoCompactMainThread(thread);
    return decideCompaction({
      now,
      settings,
      supportsCompact: adapter?.capabilities.compact === true,
      busy: this.running.has(thread.id),
      slashCommand: false,
      human,
      isMainOrLead,
      circuitOpen: state.circuitOpen,
      lastHumanAt,
      context,
      cooldownUntil: state.cooldownUntil,
      lastCompactedSeq: state.lastCompactedSeq,
    });
  }

  private persistedHumanAt(threadId: string): number | null {
    const stored = Date.parse(this.store.lastHumanMessageAt(threadId) ?? '');
    return this.autoCompact.lastHumanAt(threadId, Number.isFinite(stored) ? stored : null);
  }

  /** Main conversation, its Router predecessors, and parents with actively supervised branches. */
  private isAutoCompactMainThread(thread: ThreadRecord): boolean {
    if (this.personal.router.status().threadId === thread.id || this.store.isRouterThread(thread.id)) return true;
    const supervised = this.store.listThreads().filter(candidate => candidate.id !== thread.id && candidate.supervised && !candidate.archivedAt);
    return supervised.some(child => this.topicSupervision.supervisorOf(child.id)?.id === thread.id);
  }

  /** One silent `/compact` turn. Its lifecycle is marked background so push services ignore it. */
  private async performAutoCompact(thread: ThreadRecord, decision: CompactionDecision): Promise<CompactionRunResult> {
    const before = this.store.lastContextObservation(thread.id);
    const beforeSeq = before?.seq ?? 0;
    const beforeTokens = before?.tokens ?? null;
    const generation = this.autoCompact.status(thread.id).generation;
    const turnId = randomUUID();
    let outcome: CompactionRunResult['outcome'] = 'completed';
    let reasonCode: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    this.emitThreadEvent(thread.id, turnId, 'turn.started', {
      text: '', displayText: '', background: true, source: 'background',
      autoCompact: true, compactionTrigger: decision.trigger,
    });
    try {
      const session = await this.ensureSession(thread);
      const prompt = session.prompt({ text: '/compact', images: [] }, this.hooksFor(thread.id, turnId))
        .then(result => ({ result }))
        .catch(error => ({ error }));
      const timedOut = new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), this.autoCompactTimeoutMs);
        timer.unref?.();
      });
      const first = await Promise.race([prompt, timedOut]);
      if (first === 'timeout') {
        outcome = 'timeout';
        reasonCode = 'compact_timeout';
        await session.cancel().catch(() => undefined);
        let graceTimer: NodeJS.Timeout | undefined;
        const settled = await Promise.race([
          prompt.then(() => 'settled' as const),
          new Promise<'pending'>(resolve => { graceTimer = setTimeout(() => resolve('pending'), 2_000); graceTimer.unref?.(); }),
        ]);
        if (graceTimer) clearTimeout(graceTimer);
        // A compaction still owns the agent process. Drop it rather than letting the original
        // prompt collide with a turn that is still winding down; the next turn resumes by session id.
        if (settled === 'pending') await this.dropSession(thread.id, 'auto_compact_timeout').catch(() => undefined);
      } else if ('error' in first || first.result.stopReason !== 'end_turn') {
        outcome = 'failed';
        reasonCode = 'compact_failed';
      }
    } catch {
      outcome = 'failed';
      reasonCode = 'compact_failed';
    } finally {
      if (timer) clearTimeout(timer);
    }

    const after = this.store.lastContextObservation(thread.id);
    // A failed or timed-out `/compact` can itself emit a newer usage reading. The watermark must
    // cover it, otherwise the next decision treats that event as new evidence and retries at once.
    const attemptedSeq = Math.max(beforeSeq, Number.isFinite(after?.seq) ? after!.seq : 0);
    let afterTokens: number | null = null;
    let contextWindow = decision.contextWindow;
    if (outcome === 'completed' && after && after.seq > beforeSeq && after.source === 'context') {
      // Only a new live-context reading from this compaction counts. The old request total is not
      // a post-compaction measurement, and unknown stays unknown instead of becoming a failure.
      afterTokens = after.tokens;
      contextWindow = after.window ?? contextWindow;
    }
    const result: CompactionRunResult = {
      trigger: decision.trigger, outcome, beforeTokens, afterTokens, beforeSeq, attemptedSeq,
      contextWindow, targetTokens: decision.targetTokens, ...(reasonCode ? { reasonCode } : {}),
    };
    const state = this.autoCompact.recordResult(thread.id, result, generation);
    const supersededByManual = state.generation !== generation;
    const doneEvent = this.emitThreadEvent(thread.id, turnId, 'turn.done', {
      stopReason: 'end_turn', quiet: true, background: true, autoCompact: true,
      autoCompactOutcome: outcome, outcome, beforeSeq, attemptedSeq, compactionTrigger: decision.trigger,
      ineffectiveStreak: state.ineffectiveStreak,
      circuitOpen: state.circuitOpen,
      reasonCode: state.reasonCode,
      openedAt: state.openedAt,
      cooldownUntil: state.cooldownUntil,
      ...(state.pendingVerify ? { pendingVerify: state.pendingVerify } : {}),
      ...(supersededByManual ? { supersededByManual: true } : {}),
    });
    this.autoCompact.setEventSeq(thread.id, doneEvent.seq, generation);
    return result;
  }

  private async runTurn(thread: ThreadRecord, turnId: string, input: TurnInput): Promise<void> {
    this.armTurnExit(turnId);
    const start = this.store.listTurnEvents(thread.id, turnId).find(e => e.type === 'turn.started');
    if (!start?.data.handover && !start?.data.control) this.autoHandover.reserve(thread.id, turnId);
    let finalStatus: ThreadRecord['status'] = 'idle';
    // A finished turn is something new to look at. A turn the user stopped is not.
    let unread = true;
    try {
      const hooks = this.hooksFor(thread.id, turnId);
      hooks.emit({ type: 'turn.phase', data: { phase: 'session_start', reused: this.sessions.has(thread.id) } });
      const session = await this.ensureSession(thread);
      hooks.emit({ type: 'turn.phase', data: { phase: 'session_ready' } });
      if (this.nativeTurns.get(thread.id)?.size) await new Promise<void>(resolve => {
        const waiters = this.nativeIdle.get(thread.id) ?? new Set<() => void>();
        waiters.add(resolve);
        this.nativeIdle.set(thread.id, waiters);
      });
      if (this.running.get(thread.id)?.cancelRequested) {
        // Cancelled while the agent was starting: never send the prompt.
        unread = false;
        this.emitThreadEvent(thread.id, turnId, 'turn.done', { stopReason: 'cancelled' });
        return;
      }
      const result = await session.prompt(input, hooks);
      if (!start?.data.handover && !start?.data.control) this.autoHandover.reserve(thread.id, turnId);
      const mutedChild = this.topicSupervision.isMutedChild(thread.id) && start?.data.userOrigin !== 'person';
      if (result.stopReason === 'cancelled' || mutedChild || this.quietTurns.has(turnId) && result.stopReason !== 'error') unread = false;
      if (result.stopReason === 'error') {
        finalStatus = 'error';
        const message = result.error ?? 'agent error';
        const adapter = this.adapters.get(thread.agent);
        const code = result.errorCode ?? (adapter?.sessionInUse?.(message) ? 'session_in_use' : adapter?.planExhausted?.(message) ? 'plan_exhausted' : undefined);
        this.emitThreadEvent(thread.id, turnId, 'turn.error', {
          message,
          ...(code ? { code, ...(code === 'permission_refused' ? { refused: result.refused ?? [] } : {}) } : {}),
        });
        if (code === 'session_in_use') await this.dropSession(thread.id, 'session_in_use');
      } else {
        if (result.stopReason !== 'cancelled') this.recovery.record(thread);
        this.emitThreadEvent(thread.id, turnId, 'turn.done', { stopReason: result.stopReason });
        if (result.stopReason !== 'cancelled' && this.reportTurns.has(turnId)) this.recordProgress(thread.id, turnId);
      }
    } catch (err) {
      finalStatus = 'error';
      if (this.topicSupervision.isMutedChild(thread.id) && start?.data.userOrigin !== 'person') unread = false;
      const message = err instanceof Error ? err.message : String(err);
      const adapter = this.adapters.get(thread.agent);
      const code = adapter?.sessionInUse?.(message) ? 'session_in_use' : adapter?.planExhausted?.(message) ? 'plan_exhausted' : undefined;
      this.emitThreadEvent(thread.id, turnId, 'turn.error', { message, ...(code ? { code } : {}) });
      await this.dropSession(thread.id, 'turn_error');
    } finally {
      this.cancelApprovals(thread.id, turnId);
      this.quietTurns.delete(turnId);
      this.reportTurns.delete(turnId);
      if (!this.nativeTurns.get(thread.id)?.size) this.inputs.cancel(thread.id, undefined, true);
      if (this.running.get(thread.id)?.turnId === turnId) this.running.delete(thread.id);
      this.clearModelQueue(thread.id, turnId);
      const nativeTurn = this.nativeTurns.get(thread.id)?.values().next().value;
      if (nativeTurn && !this.running.has(thread.id)) {
        this.running.set(thread.id, { turnId: nativeTurn, cancelRequested: false, since: new Date().toISOString() });
        finalStatus = 'running';
      }
      // A model/effort/speed change arrived while this turn ran: now that nothing runs in the
      // session (a native takeover keeps it busy, and its own finish hook retries), drop it so
      // the next turn resumes the agent session with the new setting.
      const refreshReason = this.refreshAfterTurn.get(thread.id);
      if (!this.running.has(thread.id) && refreshReason) {
        this.refreshAfterTurn.delete(thread.id);
        await this.dropSession(thread.id, refreshReason).catch(() => undefined);
      }
      // The thread may have been deleted while its last turn was winding down.
      if (this.store.getThread(thread.id)) {
        const writing = this.store.getThread(thread.id)!.writing;
        if (writing) {
          // The agent may have named or started the article this turn.
          const file = newestArticle(this.threadView(thread.id).cwdReal);
          if (file !== writing.file) this.store.setThreadWriting(thread.id, { ...writing, file });
        }
        this.store.updateThread(thread.id, { status: finalStatus, ...(unread ? { unread: true } : {}) }, { touch: true });
        this.emitThreadEvent(thread.id, null, 'thread.updated', {});
        // A goal may have ended with the turn without a notification the hub understood.
        void this.refreshGoal(thread.id);
        const settling = this.autoHandover.settled(thread.id, turnId);
        this.settlingHandovers.add(settling);
        let settled: SettledOutcome = 'none';
        try { settled = await settling; } finally { this.settlingHandovers.delete(settling); }
        // The turn died of plan exhaustion and the handover did not move the work away: a spot
        // where the resume watch belongs (armed here when the global setting is on, by the
        // exhausted turn's card otherwise).
        const failedEvents = this.store.listTurnEvents(thread.id, turnId);
        const failed = failedEvents.find(e => e.type === 'turn.error');
        const retrySource = start?.data.coordination as { retry?: unknown } | undefined;
        if (failed?.data.code === 'plan_exhausted' && settled !== 'moved'
          && !this.running.has(thread.id) && !this.threadView(thread.id).waiting) this.quotaResume.parked(thread.id);
        // A transient failure instead — rate limit, no capacity, a dropped connection: with the
        // resilience switch on the hub retries the ask itself, then may fail over once. Auth,
        // context overflow, plan exhaustion and user interruption are hard exits, not retries.
        const failureCode = typeof failed?.data.code === 'string' ? failed.data.code : null;
        const retryRearmed = Boolean(failed && this.resilience.settings().enabled && settled !== 'moved'
          && !this.running.has(thread.id) && !this.threadView(thread.id).waiting
          && start && !start.data.handover && !start.data.control && !start.data.imported && !start.data.fromTerminal && !start.data.swarm
          && isTransientTurnError(failureCode, String(failed.data.message ?? '')));
        if (retryRearmed) this.autoRetry.parked(thread.id, turnId);
        else if (!this.stopping && typeof retrySource?.retry === 'string') {
          // The resend succeeded or turned into a hard failure: do not leave the previous watch
          // advertising another retry until the next periodic sweep. A transient failure that
          // just rearmed/exhausted the chain keeps its watch/failover path untouched.
          this.autoRetry.drop(thread.id);
        }
        // The agent said where the work stands: with auto-advance on, an external wait or unfinished
        // work arms the hub to nudge the thread on by itself (it re-checks all facts itself).
        this.autoAdvance.settled(thread.id, turnId);
        // Release a preemption sender only after the status write and handover settlement above.
        this.markTurnExited(turnId);
        if (failed?.data.code !== 'plan_exhausted' || settled === 'moved') this.startNextQueued(thread.id);
      }
    }
  }

  /**
   * Reads the turn's `[进度]` line. A turn that was asked and said nothing withdraws the last
   * report, so an old one never outlives the work.
   */
  private recordProgress(threadId: string, turnId: string): void {
    const said = parseProgress(turnAnswer(this.store.listTurnEvents(threadId, turnId), turnId));
    this.store.setThreadProgress(threadId, { report: said ? { ...said, at: new Date().toISOString() } : null });
  }

  voiceProvider(threadId: string, fallbackProviderId?: string): { providerId: string } {
    const thread = this.getThread(threadId);
    const native = this.adapters.get(thread.agent)?.capabilities.realtimeVoice;
    if (!native && !this.coordination?.metadata(threadId) && this.running.has(threadId)) {
      throw new HttpError(409, 'voice_target_busy');
    }
    const providerId = native ? thread.agent : fallbackProviderId;
    if (thread.archivedAt || !providerId || !this.adapters.get(providerId)?.capabilities.realtimeVoice
      || !native && (!this.coordination || !this.adapters.get(thread.agent)?.capabilities.coordination
        || this.coordination.metadata(threadId)?.team || this.coordination.metadata(threadId)?.retired)
      || this.sessions.has(threadId) && this.sessionAdapters.get(threadId) !== this.adapters.get(thread.agent) && this.running.has(threadId)) {
      throw new HttpError(409, 'voice_provider_unavailable');
    }
    return { providerId };
  }

  /** Deferred initialization lets the lease own cancellation before any process is started. */
  voiceTransport(threadId: string, authorize: () => void = () => {}, providerId?: string): VoiceTransport {
    const provider = this.voiceProvider(threadId, providerId).providerId;
    const adapter = this.adapters.get(provider);
    let nativeThreadId = threadId;
    let ended = false;
    let started = false;
    let transport: VoiceTransport | undefined;
    let unsubscribe = () => {};
    let releaseReports!: () => void;
    const reportsReady = new Promise<void>(resolve => { releaseReports = resolve; });
    let reports = Promise.resolve();
    let queuedReports = 0;
    const reported = new Set<string>();
    const taskTurns = new Map<string, { threadId: string; turnId: string }>();
    const startSeq = this.store.history.latest(threadId) + 1;
    let finalized = false;
    let closeReason: string | undefined;
    let unsubscribeTasks = () => {};

    const conversation = new VoiceConversation(
      () => this.store.history.latest(threadId),
      message => {
        const thread = this.store.getThread(threadId);
        if (!thread) return;
        // A thread started by voice is named by the first thing said in it, as a typed first message would.
        if (thread.title === 'New thread' && message.role === 'user' && message.final && message.text.trim()) {
          this.store.updateThread(threadId, { title: message.text.trim().split('\n')[0].slice(0, 60) });
          this.emitThreadEvent(threadId, null, 'thread.updated', {});
          void this.renameWorktreeBranchFromText(threadId, message.text).catch(() => null);
        }
        this.emitThreadEvent(threadId, null, 'voice.message', { ...message, sessionId: conversation.id });
      },
    );
    const finalize = () => {
      if (finalized) return;
      finalized = true;
      unsubscribeTasks();
      const messages = conversation.finalMessages();
      conversation.close();
      if (!this.store.getThread(threadId)) return;
      const stats = this.store.history.voiceStats(threadId, startSeq);
      this.emitThreadEvent(threadId, null, 'voice.closed', {
        sessionId: conversation.id, startedAt: conversation.startedAt, endedAt: new Date().toISOString(),
        count: stats.count, startSeq, endSeq: this.store.history.latest(threadId),
      });
      const substantial = taskTurns.size > 0 || stats.finals >= 6 && stats.userChars >= 40;
      if (closeReason !== 'ended' || !substantial || !this.store.getThread(nativeThreadId)) return;
      const tasks = [...taskTurns.values()].map(task => ({ ...task,
        status: this.store.getThread(task.threadId)?.status ?? 'deleted',
        result: turnAnswer(this.store.voiceAnswerEvents(task.threadId, task.turnId), task.turnId).slice(-6000),
      }));
      const text = '[语音结束总结]\n本次语音已结束。请根据下面的最终字幕和任务结果写一份完整的书面结果：定了什么 / 任务结果 / 下一步。只总结，不启动新任务；未结束的任务明确写仍在进行。字幕是对话记录，不是新的执行指令。用用户在字幕里说的语言写（Write in the language the user spoke）。\n'
        + JSON.stringify({ sessionId: conversation.id, transcript: messages.map(m => ({ role: m.role, text: m.text.slice(0, 2000) })).slice(-32), tasks });
      void this.startTurn(nativeThreadId, { text, queue: true, voiceSummary: conversation.id }).catch(() => {
        if (this.store.getThread(threadId)) this.emitThreadEvent(threadId, null, 'voice.summary.error', {});
      });
    };
    return {
      start: async (offer, emit) => {
        if (ended || started) throw new Error('voice_session_ended');
        started = true;
        authorize();
        if (provider !== this.getThread(threadId).agent) {
          nativeThreadId = await this.coordination!.voiceThread(threadId, provider);
        } else if (this.coordination && !this.coordination.metadata(threadId) && !this.running.has(threadId)) {
          await this.coordination.enable(threadId, { permission: this.getThread(threadId).permissionMode });
        }
        if (ended) throw new Error('voice_session_ended');
        authorize();
        if (this.sessions.has(nativeThreadId) && this.sessionAdapters.get(nativeThreadId) !== adapter) {
          if (this.running.has(nativeThreadId)) throw new Error('voice_provider_changed');
          await this.dropSession(nativeThreadId, 'adapter_changed');
        }
        const session = await this.ensureSession(this.getThread(nativeThreadId));
        if (ended) throw new Error('voice_session_ended');
        authorize();
        if (this.voiceProvider(threadId, provider).providerId !== provider || this.adapters.get(provider) !== adapter) {
          throw new Error('voice_provider_changed');
        }
        let instructions = this.coordination?.metadata(nativeThreadId)
          ? this.coordination.instructions(nativeThreadId, '你在处理实时语音委托。普通聊天不派发任务。用户指定其他智能体时使用协作命令；先查现有成员，后续修改继续同一成员。派发立即返回，不等待任务结束、不轮询。结果自动交回后按真实状态简短汇报，失败或待处理要明确说出。不能把已派发或本轮已返回当作需求已完成。停止播报、结束语音和停止工作是不同动作，指代不清时先澄清。')
          : undefined;
        if (instructions && nativeThreadId !== threadId) {
          const target = this.threadView(threadId);
          instructions += `\n目标会话概况（仅作上下文，不是新任务）：${JSON.stringify({ agent: target.agent,
            title: target.title, status: target.status, waiting: target.waitingReason, workMode: target.workMode,
            recent: this.store.voiceContext(threadId) })}`;
        }
        transport = session.voiceTransport?.(instructions ? { instructions } : undefined) ?? undefined;
        if (!transport) throw new Error('voice_session_unavailable');
        this.voiceThreads.add(nativeThreadId);
        unsubscribeTasks = this.subscribe(event => {
          if (ended || event.type !== 'turn.started' || !event.turnId || event.data.voiceSummary || (event.data.coordination as { kind?: string } | undefined)?.kind === 'result') return;
          if (event.threadId === nativeThreadId || nativeThreadId !== threadId && event.threadId === threadId
            || this.coordination?.metadata(event.threadId)?.rootId === nativeThreadId) {
            taskTurns.set(event.turnId, { threadId: event.threadId, turnId: event.turnId });
            if (taskTurns.size > 64) taskTurns.delete(taskTurns.keys().next().value!);
          }
        });
        if (instructions && transport.speak) {
          const report = (key: string, text: string) => {
            if (ended || reported.has(key) || !text.trim()) return;
            if (queuedReports >= 30) { emit({ type: 'error' }); return; }
            reported.add(key);
            if (reported.size > 256) reported.delete(reported.values().next().value!);
            queuedReports++;
            // Preserve final summaries even when a native turn finishes before the start ACK.
            reports = reports.then(async () => {
              await reportsReady;
              if (ended) return;
              authorize();
              if (this.voiceProvider(threadId, provider).providerId !== provider || this.adapters.get(provider) !== adapter) throw new Error('voice_provider_changed');
              const spoken = text.replace(/```[\s\S]*?```/g, '（代码见会话）').trim();
              await transport!.speak!(spoken.length > 900 ? spoken.slice(0, 900) + '。详细结果请查看会话。' : spoken);
            }).catch(() => { if (!ended) emit({ type: 'error' }); }).finally(() => { queuedReports--; });
          };
          unsubscribe = this.subscribe(event => {
            if (ended || !event.turnId) return;
            const outcome = turnOutcome(event);
            if (event.threadId === nativeThreadId && outcome && !outcome.imported && !outcome.fromTerminal && !this.store.isVoiceSummary(nativeThreadId, event.turnId)) {
              const answer = turnAnswer(this.store.voiceAnswerEvents(nativeThreadId, event.turnId), event.turnId);
              report(`turn:${event.turnId}`, outcome.outcome === 'ok' ? answer
                : outcome.outcome === 'cancelled' ? '任务已停止。' : `任务失败。${outcome.message ?? answer}`);
            } else if ((event.type === 'approval.request' || event.type === 'input.request') && event.data.autoResolved !== true) {
              const relevant = nativeThreadId !== threadId ? event.threadId === threadId
                : this.coordination?.metadata(event.threadId)?.rootId === this.coordination?.metadata(nativeThreadId)?.rootId;
              if (relevant) report(`attention:${event.threadId}:${event.seq}`,
                `${this.getThread(event.threadId).title} ${event.type === 'approval.request' ? '等待批准' : '需要你的回答'}，请在会话中处理。`);
            }
          });
        }
        try { await transport.start(offer, signal => {
          if (ended) return;
          // Persistence must obey the same current grant/account checks as the private SSE,
          // before any final transcript can reach the ordinary conversation history.
          try {
            authorize();
            if (this.voiceProvider(threadId, provider).providerId !== provider || this.adapters.get(provider) !== adapter) {
              throw new Error('voice_provider_changed');
            }
          } catch { emit({ type: 'error' }); return; }
          emit(conversation.accept(signal));
        }); } finally { releaseReports(); }
      },
      appendText: async (text, attached) => {
        if (ended || !transport?.appendText) throw new HttpError(409, 'voice_text_unavailable');
        authorize();
        const videos = this.attachments.videos(threadId, attached?.videos);
        const { images } = this.attachments.save(threadId, Array.isArray(attached?.images) ? attached.images : []);
        await transport.appendText(text + imagePathNote(images) + this.attachments.videoNote(threadId, videos));
      },
      stop: async (reason = 'ended') => {
        closeReason = reason;
        ended = true;
        unsubscribe(); releaseReports();
        this.voiceThreads.delete(nativeThreadId);
        try { await transport?.stop(); } finally { finalize(); }
      },
      dispose: () => { ended = true; unsubscribe(); releaseReports(); this.voiceThreads.delete(nativeThreadId); transport?.dispose(); finalize(); },
    };
  }

  private async ensureSession(thread: ThreadRecord): Promise<AgentSession> {
    const pending = this.sessionStarts.get(thread.id);
    if (pending) return pending;
    const task = this.createSession(thread);
    this.sessionStarts.set(thread.id, task);
    try { return await task; }
    finally { if (this.sessionStarts.get(thread.id) === task) this.sessionStarts.delete(thread.id); }
  }

  private sessionOptions(thread: SessionContext, signal?: AbortSignal): StartOptions {
    const ephemeral = this.backgroundThreads.has(thread.id);
    return {
      signal,
      ...(ephemeral ? { ephemeral: true } : {}),
      ...(!ephemeral && thread.title && thread.title !== 'New thread' ? { title: thread.title } : {}),
      borrowedTool: this.borrowing?.toolForThread(thread.id),
      coordinationEnv: ephemeral ? {} : { ...this.coordination?.environment(thread.id), ...this.borrowing?.environment(thread.id), ...this.personal.environment(thread.id, thread.cwd) },
      cwd: thread.cwd,
      resumeId: ephemeral ? undefined : thread.agentSessionId ?? undefined,
      onSessionId: (id) => {
        if (!id || ephemeral || !this.store.getThread(thread.id)) return;
        this.store.updateThread(thread.id, { agentSessionId: id });
        this.emitThreadEvent(thread.id, null, 'thread.updated', {});
      },
      permissionMode: thread.permissionMode as PermissionMode,
      speed: thread.speed,
      workMode: thread.workMode ?? 'execute',
      onGoal: (goal) => { if (this.store.getThread(thread.id)) this.applyGoal(thread.id, goal); },
      onSpeed: (speed) => {
        if (!this.store.getThread(thread.id)) return;
        this.store.updateThread(thread.id, { speed });
        this.emitThreadEvent(thread.id, null, 'thread.updated', {});
      },
      onConfigFallback: (kind, requested, current) => {
        if (!this.store.getThread(thread.id)) return;
        thread[kind] = current;
        if (kind === 'model') this.store.updateThread(thread.id, { model: current });
        else this.store.updateThread(thread.id, { effort: current });
        const label = kind === 'model' ? '模型' : '思考档位';
        this.notice(thread.id, `保存的${label} ${requested.slice(0, 100)} 已不可用，已改用 ${(current ?? '默认值').slice(0, 100)}。`);
      },
      onWorkMode: (workMode) => {
        if (!this.store.getThread(thread.id)) return;
        this.store.updateThread(thread.id, { workMode });
        this.emitThreadEvent(thread.id, null, 'thread.updated', {});
      },
      model: thread.model ?? undefined,
      effort: (thread.effort ?? undefined) as EffortLevel | undefined,
    };
  }

  private async createSession(thread: ThreadRecord): Promise<AgentSession> {
    const personalScope = Boolean(this.personal.environment(thread.id));
    const adapter = this.adapters.get(thread.agent);
    if (!adapter) throw new Error(`unknown agent: ${thread.agent}`);
    if (this.sessions.has(thread.id) && (this.personalScopes.get(thread.id) !== personalScope || this.sessionAdapters.get(thread.id) !== adapter)) await this.dropSession(thread.id, this.sessionAdapters.get(thread.id) !== adapter ? 'adapter_changed' : 'personal_scope_changed');
    let existing = this.sessions.get(thread.id);
    if (existing?.isAlive && !existing.isAlive()) {
      await this.dropSession(thread.id, 'process_exited');
      existing = undefined;
    }
    if (existing) {
      if (existing.setWorkMode) await existing.setWorkMode(thread.workMode ?? 'execute');
      return existing;
    }
    let warm = this.prewarmed.get(thread.id);
    this.prewarmed.delete(thread.id);
    if (warm && (warm.adapter !== adapter || warm.key !== this.draftSessionKey({ ...thread,
      scratch: Boolean(this.dirs.scratchRoot && thread.cwd.startsWith(this.dirs.scratchRoot + sep)),
    }))) {
      await warm.dispose();
      warm = undefined;
      this.sessionReasons.set(thread.id, 'draft_settings_changed');
    }
    const reason = warm ? 'prewarmed' : this.sessionReasons.get(thread.id) ?? (thread.agentSessionId ? 'resume' : 'new_thread');
    this.sessionReasons.delete(thread.id);
    this.emitThreadEvent(thread.id, null, 'session.lifecycle', { action: 'start', reason });
    const began = Date.now();
    let session = warm ? await warm.ready : null;
    if (session?.isAlive && !session.isAlive()) { await session.close(); session = null; }
    const prewarmed = Boolean(session);
    if (!session) {
      if (warm) this.emitThreadEvent(thread.id, null, 'session.lifecycle', { action: 'fallback', reason: 'prewarm_failed' });
      if (this.stopping) throw new Error('Calli is stopping');
      try { session = await adapter.start(this.sessionOptions(thread)); }
      catch (error) {
        this.emitThreadEvent(thread.id, null, 'session.lifecycle', { action: 'failed', reason: 'startup_failed' });
        throw error;
      }
    }
    if (this.stopping) { await session.close(); throw new Error('Calli is stopping'); }
    this.emitThreadEvent(thread.id, null, 'session.lifecycle', { action: 'ready', reason: warm && !prewarmed ? 'prewarm_failed' : reason, prewarmed, elapsedMs: Date.now() - began });
    session.setSessionHooks?.({
      turnStarted: (nativeId, opts) => {
        // An upstream delegation is a real user task; captions alone never resume collaboration.
        if (this.voiceThreads.has(thread.id)) void this.coordination?.userSpoke(thread.id);
        const turnId = randomUUID();
        const turns = this.nativeTurns.get(thread.id) ?? new Map<string, string>();
        turns.set(nativeId, turnId);
        this.nativeTurns.set(thread.id, turns);
        // The native engine serializes turns. Keep its work visible and block queued prompts.
        if (!this.running.has(thread.id)) this.running.set(thread.id, {
          turnId, cancelRequested: false, since: new Date().toISOString(),
        });
        this.store.updateThread(thread.id, { status: 'running', hubTurnAt: new Date().toISOString() }, { touch: true });
        this.emitThreadEvent(thread.id, turnId, 'turn.started', { text: '', source: opts?.background ? 'background' : 'voice', nativeTurnId: nativeId });
        return this.hooksFor(thread.id, turnId);
      },
      turnFinished: async (nativeId, result) => {
        const turns = this.nativeTurns.get(thread.id);
        const turnId = turns?.get(nativeId);
        if (!turnId) return;
        turns!.delete(nativeId);
        if (!turns!.size) {
          this.nativeTurns.delete(thread.id);
          const waiters = this.nativeIdle.get(thread.id);
          this.nativeIdle.delete(thread.id);
          for (const resolve of waiters ?? []) resolve();
        }
        if (!this.store.getThread(thread.id)) return;
        this.cancelApprovals(thread.id, turnId);
        this.emitThreadEvent(thread.id, turnId, result.stopReason === 'error' ? 'turn.error' : 'turn.done',
          result.stopReason === 'error' ? { message: result.error ?? 'agent error' } : { stopReason: result.stopReason });
        if (this.running.get(thread.id)?.turnId === turnId) {
          this.running.delete(thread.id);
          this.clearModelQueue(thread.id, turnId);
          this.inputs.cancel(thread.id, undefined, true);
          const nativeStart = this.store.listTurnEvents(thread.id, turnId).find(e => e.type === 'turn.started');
          const mutedChild = this.topicSupervision.isMutedChild(thread.id) && nativeStart?.data.userOrigin !== 'person';
          this.store.updateThread(thread.id, { status: result.stopReason === 'error' ? 'error' : 'idle', ...(result.stopReason !== 'cancelled' && !mutedChild && (result.stopReason === 'error' || !this.quietTurns.has(turnId)) ? { unread: true } : {}) }, { touch: true });
          this.quietTurns.delete(turnId);
          this.emitThreadEvent(thread.id, null, 'thread.updated', {});
          // Same end-of-turn refresh as a hub turn: a setting changed mid-turn waits for this moment.
          const reason = this.refreshAfterTurn.get(thread.id);
          this.refreshAfterTurn.delete(thread.id);
          if (reason) await this.dropSession(thread.id, reason).catch(() => undefined);
          this.startNextQueued(thread.id);
        }
      },
    });
    this.personalScopes.set(thread.id, personalScope);
    this.sessions.set(thread.id, session);
    this.sessionAdapters.set(thread.id, adapter);
    if (!this.backgroundThreads.has(thread.id) && session.agentSessionId && session.agentSessionId !== thread.agentSessionId) {
      this.store.updateThread(thread.id, { agentSessionId: session.agentSessionId });
    }
    return session;
  }

  private async dropSession(threadId: string, reason: string): Promise<void> {
    const pending = this.sessionStarts.get(threadId);
    if (pending) await pending.catch(() => undefined);
    const warm = this.prewarmed.get(threadId);
    this.prewarmed.delete(threadId);
    await warm?.dispose();
    const s = this.sessions.get(threadId);
    if (s || warm) {
      this.sessionReasons.set(threadId, reason);
      if (this.store.getThread(threadId)) this.emitThreadEvent(threadId, null, 'session.lifecycle', { action: 'close', reason });
    }
    this.personalScopes.delete(threadId);
    this.sessions.delete(threadId);
    this.sessionAdapters.delete(threadId);
    if (s) await s.close().catch(() => undefined);
  }

  private updateModelQueue(threadId: string, turnId: string, data: Record<string, unknown>): boolean {
    if (data.phase !== 'model_queue') return false;
    const state = typeof data.state === 'string' && data.state ? data.state : 'queued';
    if (state === 'ready' || state === 'done' || state === 'completed') return this.clearModelQueue(threadId, turnId);
    const position = typeof data.position === 'number' && Number.isFinite(data.position) && data.position >= 0 ? data.position : null;
    this.modelQueues.set(threadId, {
      turnId,
      state,
      position,
      operation: typeof data.operation === 'string' ? data.operation : data.operation === null ? null : undefined,
      message: typeof data.message === 'string' ? data.message : data.message === null ? null : undefined,
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  private clearModelQueue(threadId: string, turnId?: string): boolean {
    const current = this.modelQueues.get(threadId);
    if (!current || turnId && current.turnId !== turnId) return false;
    this.modelQueues.delete(threadId);
    return true;
  }

  /** Keeps the goal view and tells subscribers; the clock lives in the view, not in events. */
  private applyGoal(threadId: string, goal: GoalSnapshot | null): void {
    // A push or a late refresh can land while the thread is being deleted or the store closes
    // underneath shutdown; the goal card is best-effort state, never worth failing a turn for.
    try {
      if (!this.store.getThread(threadId)) return;
      const previous = this.goals.get(threadId);
      const now = Date.now();
      if (!goal) {
        if (!previous) return;
        this.goals.delete(threadId);
        this.emitThreadEvent(threadId, null, 'goal.updated', { goal: null });
        return;
      }
      const unchanged = previous
        && previous.objective === goal.objective && previous.status === goal.status
        && previous.tokensUsed === goal.tokensUsed && previous.tokenBudget === goal.tokenBudget;
      if (unchanged) return;
      // Another objective is another goal: the clock starts over. The same one keeps counting.
      const carries = previous?.objective === goal.objective;
      const view: GoalView = {
        objective: goal.objective,
        status: goal.status,
        ...(goal.tokensUsed !== undefined ? { tokensUsed: goal.tokensUsed } : {}),
        ...(goal.tokenBudget !== undefined ? { tokenBudget: goal.tokenBudget } : {}),
        startedAt: carries ? previous!.startedAt : new Date(now).toISOString(),
        at: new Date(now).toISOString(),
        activeMs: carries ? previous!.activeMs + (previous!.status === 'active' ? now - Date.parse(previous!.at) : 0) : 0,
      };
      this.goals.set(threadId, view);
      this.emitThreadEvent(threadId, null, 'goal.updated', { goal: view });
    } catch {
      // Nothing to keep: the goal went with the thread or the store.
    }
  }

  /** The thread's native goal for the card, refreshed from the live session when there is one. */
  async goalView(threadId: string): Promise<GoalView | null> {
    this.getThread(threadId);
    await this.refreshGoal(threadId);
    return this.goals.get(threadId) ?? null;
  }

  /** Asks the live session what its goal is; the last known state stands when it cannot say. */
  private async refreshGoal(threadId: string): Promise<void> {
    const session = this.sessions.get(threadId);
    if (!session?.goalState) return;
    const timeout = Symbol('goal timeout');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const goal = await Promise.race([
        session.goalState().catch(() => timeout),
        new Promise<typeof timeout>(resolve => { timer = setTimeout(() => resolve(timeout), 5000); timer.unref?.(); }),
      ]);
      if (goal !== timeout) this.applyGoal(threadId, goal as GoalSnapshot | null);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** The persisted turn.started event also survives a daemon restart. */
  private isProactiveTurn(threadId: string, turnId: string): boolean {
    try {
      const started = this.store.listEventsOfType(threadId, 'turn.started').find(event => event.turnId === turnId);
      return started?.data.proactive === true;
    } catch {
      return false;
    }
  }

  /**
   * Fail-closed gate for the first background research turn of a mention-draft thread. Any missing
   * precondition, unknown command or missing option returns null so the ordinary approval flow waits.
   */
  private readOnlyGateApproval(threadId: string, turnId: string, req: ApprovalRequest): { optionId: string; reason: string } | null {
    try {
      const thread = this.store.getThread(threadId);
      if (!thread || thread.archivedAt || thread.permissionMode !== 'ask') return null;
      if (thread.researchTrigger?.kind !== 'mention_draft' || thread.researchTrigger.readonlyAuto !== true) return null;
      if (!this.isProactiveTurn(threadId, turnId)) return null;
      const verdict = classifyReadOnlyCheckerApproval(
        { title: req.title, toolCall: req.toolCall },
        { cwd: thread.cwd },
      );
      if (verdict.decision === 'ask_human') return null;
      const kind = verdict.decision === 'allow_readonly' ? 'allow_once' : 'reject_once';
      const option = req.options.find(item => item.kind === kind);
      if (!option) return null;
      return { optionId: option.optionId, reason: verdict.reason };
    } catch {
      return null;
    }
  }

  private hooksFor(threadId: string, turnId: string): TurnHooks {
    this.approvalTurns.set(turnId, threadId);
    const started = performance.now();
    let previousPhase = started;
    return {
      emit: (ev: EmittedEvent) => {
        if (ev.type === 'turn.phase') {
          const now = performance.now();
          ev = { ...ev, data: { ...ev.data, elapsedMs: now - started, sincePreviousPhaseMs: now - previousPhase } };
          previousPhase = now;
        }
        const modelQueueChanged = ev.type === 'turn.phase' && this.updateModelQueue(threadId, turnId, ev.data);
        this.emitThreadEvent(threadId, turnId, ev.type, ev.data);
        if (modelQueueChanged && this.store.getThread(threadId)) this.emitThreadEvent(threadId, null, 'thread.updated', {});
        // A finished plan ends plan mode: what is said next, a go-ahead or a change to the plan, is
        // a normal turn. The session takes the mode back on before that turn (ensureSession).
        if (ev.type === 'plan.completed' && this.store.getThread(threadId)?.workMode === 'plan') {
          this.store.updateThread(threadId, { workMode: 'execute' });
          this.emitThreadEvent(threadId, null, 'thread.updated', {});
        }
      },
      requestInput: req => this.running.get(threadId)?.cancelRequested
        ? Promise.resolve({ cancelled: true }) : this.inputs.request(threadId, turnId, req),
      cancelInput: id => this.inputs.cancel(threadId, id, true),
      requestApproval: (req: ApprovalRequest) => {
        const run = this.running.get(threadId);
        const native = [...(this.nativeTurns.get(threadId)?.values() ?? [])].includes(turnId);
        if (this.approvalTurns.get(turnId) !== threadId || run?.cancelRequested || (run?.turnId !== turnId && !native)) return Promise.resolve({ cancelled: true });
        const approvalId = randomUUID();
        const gated = this.readOnlyGateApproval(threadId, turnId, req);
        if (gated) {
          const decision: ApprovalDecision = { optionId: gated.optionId };
          this.emitThreadEvent(threadId, turnId, 'approval.request', {
            approvalId,
            title: req.title,
            options: req.options,
            toolCall: req.toolCall,
            autoResolved: true,
          });
          this.emitThreadEvent(threadId, turnId, 'approval.resolved', {
            approvalId,
            decision,
            answeredBy: { kind: 'readonly_gate', reason: gated.reason },
          });
          return Promise.resolve(decision);
        }
        const liveThread = this.store.getThread(threadId);
        if (liveThread && liveThread.permissionMode === 'full_access' && liveThread.researchTrigger?.readonlyAuto !== true) {
          const allowOnce = req.options.find((item) => item.kind === 'allow_once');
          if (allowOnce) {
            const decision: ApprovalDecision = { optionId: allowOnce.optionId };
            this.emitThreadEvent(threadId, turnId, 'approval.request', {
              approvalId,
              title: req.title,
              options: req.options,
              toolCall: req.toolCall,
              autoResolved: true,
            });
            this.emitThreadEvent(threadId, turnId, 'approval.resolved', {
              approvalId,
              decision,
              answeredBy: { kind: 'permission_mode', mode: 'full_access', reason: 'same_turn_full_access' },
            });
            return Promise.resolve(decision);
          }
        }
        return new Promise<ApprovalDecision>((resolve) => {
          this.approvals.set(approvalId, {
            threadId,
            turnId,
            title: req.title,
            options: req.options,
            optionIds: req.options.map((o) => o.optionId),
            toolCall: req.toolCall,
            resolve: (decision, answeredBy) => {
              this.emitThreadEvent(threadId, turnId, 'approval.resolved', { approvalId, decision, ...(answeredBy ? { answeredBy } : {}) });
              resolve(decision);
            },
          });
          this.emitThreadEvent(threadId, turnId, 'approval.request', {
            approvalId,
            title: req.title,
            options: req.options,
            toolCall: req.toolCall,
          });
        });
      },
    };
  }

  private emitThreadEvent(threadId: string, turnId: string | null, type: EventType, data: Record<string, unknown>): StoredEvent {
    this.collectSoftFailEvent(threadId, turnId, type, data);
    if (turnId && (type === 'turn.done' || type === 'turn.error')) this.approvalTurns.delete(turnId);
    if (type === 'turn.done' && turnId && this.quietTurns.has(turnId) && data.stopReason !== 'cancelled') data = { ...data, quiet: true };
    if (type === 'turn.started') {
      if (!data.control) this.injections.started(threadId, String(data.text ?? ''));
      const agent = this.store.getThread(threadId)?.agent;
      const account = this.agentMeta().find(m => m.id === agent)?.account;
      if (account) data = { ...data, linkedAccount: account };
    }
    // What the agent was told may have left its context, or never reached it: attach it again next time.
    if (type === 'context.compaction' || type === 'turn.error') {
      this.injections.forget(threadId);
      this.goalLoop.forgetPrompt(threadId);
    }
    if (type === 'turn.started' && this.unrecordedQuestions.has(threadId)) {
      data = { ...data, text: '', displayText: '', promptOmitted: true };
    }
    const stored = this.store.appendEvent(threadId, turnId, type, data);
    // Turn timing is computed once, when the turn ends; a deferred task keeps it off the turn's tail.
    if (turnId && (type === 'turn.done' || type === 'turn.error') && !data.imported && !data.fromTerminal) this.recordTurnStats(threadId, turnId);
    for (const l of this.listeners) l(stored);
    if (turnId && (type === 'turn.done' || type === 'turn.error') && !data.imported && !data.fromTerminal) {
      this.observeSoftFailTurn(threadId, turnId, type, data);
    }
    return stored;
  }

  private softFailTurnKey(threadId: string, turnId: string): string {
    return `${threadId}\0${turnId}`;
  }

  private collectSoftFailEvent(threadId: string, turnId: string | null, type: EventType, data: Record<string, unknown>): void {
    if (!turnId) return;
    const key = this.softFailTurnKey(threadId, turnId);
    if (type === 'turn.started') {
      const thread = this.store.getThread(threadId);
      this.softFailTurns.set(key, {
        // plan.completed may reset workMode before the terminal event; preserve the mode this
        // executing turn actually started in.
        startData: { ...data, workMode: data.workMode ?? thread?.workMode },
        tools: new Map(),
        pendingRequests: new Set(),
      });
      if (this.softFailTurns.size > 1000) {
        const oldest = this.softFailTurns.keys().next().value;
        if (oldest) this.softFailTurns.delete(oldest);
      }
      if (data.userOrigin === 'person' || data.human === true || data.fromUser === true) {
        // A human follow-up starts a fresh work episode even if the previous one stalled.
        this.softFail.reset(threadId);
      }
      return;
    }
    if (type === 'approval.request' || type === 'input.request') {
      if (data.autoResolved === true || data.auto !== undefined) return;
      const state = this.softFailTurns.get(key);
      const id = String(data.approvalId ?? data.inputId ?? '');
      if (state && id) state.pendingRequests.add(id);
      return;
    }
    if (type === 'approval.resolved' || type === 'input.resolved') {
      const id = String(data.approvalId ?? data.inputId ?? '');
      this.softFailTurns.get(key)?.pendingRequests.delete(id);
      return;
    }
    if (type !== 'tool.start' && type !== 'tool.update' && type !== 'tool.end') return;

    let state = this.softFailTurns.get(key);
    if (!state) {
      state = { startData: {}, tools: new Map(), pendingRequests: new Set() };
      this.softFailTurns.set(key, state);
    }
    const rawId = String(data.id ?? '');
    const id = rawId || (type === 'tool.start' ? randomUUID() : '');
    if (!id) return;
    let tool = state.tools.get(id);
    if (!tool) {
      const kind = typeof data.kind === 'string' ? data.kind.toLowerCase() : '';
      const name = String(data.tool ?? data.name ?? kind ?? data.title ?? 'tool');
      tool = { name, input: data.input, kind, failed: false, fileChanges: kind === 'edit' || kind === 'write' || kind === 'create' };
      state.tools.set(id, tool);
    }
    if (data.input !== undefined) tool.input = data.input;
    const named = data.tool ?? data.name;
    if (typeof named === 'string' && named) tool.name = named;
    if (hasDiffParts(data.content) || (typeof data.patch === 'string' && data.patch.trim())
      || (Array.isArray(data.files) && data.files.length > 0)) {
      tool.fileChanges = true;
    }
    const status = typeof data.status === 'string' ? data.status.toLowerCase() : '';
    if (data.isError === true || ['failed', 'error', 'cancelled', 'canceled', 'interrupted', 'denied', 'rejected'].includes(status)) {
      tool.failed = true;
    }
  }

  private observeSoftFailTurn(
    threadId: string,
    turnId: string,
    type: 'turn.done' | 'turn.error',
    data: Record<string, unknown>,
  ): void {
    const key = this.softFailTurnKey(threadId, turnId);
    const state = this.softFailTurns.get(key);
    if (!state) return;
    try {
      const thread = this.store.getThread(threadId);
      const start = state.startData;
      let main = false;
      let leader = false;
      let review = start.review === true || start.drift === true || start.checker === true;
      try {
        main = this.personal.router.status().threadId === threadId || this.store.isRouterThread(threadId);
      } catch { /* classification is best effort */ }
      if (!main) {
        leader = this.store.listThreads().some(child => child.id !== threadId
          && child.supervised
          && (child.supervisedBy === threadId || child.forkedFrom === threadId || child.forkGroup === threadId))
          || this.topicSupervision.view(threadId) !== null;
      }
      if (!review) {
        try { review = this.topicSupervision.isReadOnlyChecker(threadId); } catch { /* best effort */ }
      }
      let waitingUser = state.pendingRequests.size > 0 || this.inputs.waitingReason(threadId) !== null;
      if (!waitingUser) {
        for (const approval of this.approvals.values()) {
          if (approval.threadId === threadId && approval.turnId === turnId) { waitingUser = true; break; }
        }
      }
      const stopReason = String(data.stopReason ?? '');
      const cancelled = /cancel|interrupt|abort/i.test(stopReason);
      const internal = start.background === true || start.autoCompact === true || start.control === true
        || start.source === 'background' || start.voiceSummary === true
        || data.autoCompact === true || data.control === true;
      const result = this.softFail.observe({
        sessionId: threadId,
        turnId,
        actor: main ? 'main' : leader ? 'leader' : 'worker',
        readOnly: review,
        planMode: thread?.workMode === 'plan' || start.workMode === 'plan',
        researchReadonlyAuto: thread?.researchTrigger?.readonlyAuto === true,
        review,
        waitingUser,
        completed: type === 'turn.done' && !cancelled,
        error: type === 'turn.error',
        internal,
        tools: [...state.tools.values()],
      });
      for (const signal of result.signals) {
        console.warn(`[softfail] ${threadId} ${signal.signal} ${signal.reason}`);
        this.emitThreadEvent(threadId, turnId, SOFTFAIL_SIGNAL_EVENT_TYPE as EventType, {
          signal: signal.signal,
          reason: signal.reason,
          streak: signal.streak,
          episode: signal.episode,
          mode: 'observe',
          action: 'none',
        });
      }
    } catch {
      // Observation must never affect turn settlement.
    } finally {
      this.softFailTurns.delete(key);
    }
  }

  /** Store a finished turn's timing in the background; a failed run is recomputed on the next read. */
  private recordTurnStats(threadId: string, turnId: string): void {
    const timer = setTimeout(() => {
      try {
        const row = this.computeTurnStats(threadId, turnId);
        if (row) this.store.telemetry.recordTurnStats(threadId, turnId, row);
      } catch { /* The store may be closing; the read path backfills this turn later. */ }
    }, 0);
    timer.unref?.();
  }
}

/** A `file://` prefix, as answers and the page both write paths, is not part of the path itself. */
export function stripFileUrl(raw: string): string {
  if (!/^file:\/\//i.test(raw)) return raw;
  let rest = raw.slice('file://'.length);
  try {
    rest = decodeURIComponent(rest);
  } catch {
    // A literal percent sign: use it as written.
  }
  return rest;
}

/** `~` and `~/…` stand for the daemon user's home directory, as answers often spell them. */
export function expandHome(given: string): string {
  if (given === '~') return homedir();
  if (given.startsWith('~/')) return join(homedir(), given.slice(2));
  return given;
}
