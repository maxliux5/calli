import { LAST_BRIEF_KEY, type BriefKind, type PersonalBrief, type LastPersonalBrief } from './personal-brief.js';
import { execFile } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import type { PermissionOption, UserInputRequest } from './adapters/types.js';
import { turnAnswer } from './coordination.js';
import type { StoredEvent } from './events.js';
import { HttpError } from './errors.js';
import { attentionOf, turnOrigin, turnOutcome } from './lifecycle.js';
import type { FeishuLinkInfo, LarkCardDecision, Store } from './store.js';
import { parseProgress } from './progress-report.js';
import type { MentionDraftBriefMetadata } from './channels/lark-mention-draft.js';
import type { ThreadManager } from './threads.js';
import {
  buildAgentDigestCard,
  buildAgentDoneCard,
  buildApprovalCard,
  buildBriefCard,
  buildDecisionBriefCard,
  buildFailureCard,
  buildInputCard,
  buildNoticeCard,
  buildResolvedCard,
  buildSuperagentBatchCard,
  buildTestCard,
  callbackButton,
  CardBuilder,
  clipRunes,
  deskWebUrl,
  oneLine,
  pageButton,
  redactSensitive,
  resolveEffectiveBaseUrl,
  threadWebUrl,
  toCliCard as renderCliCard,
  type BuiltCard,
  type CardDecisionControls,
  type DigestEntry,
} from './lark/card.js';
import {
  consoleUrlForDomain,
  isCardRefused,
  isMessageGone,
  isRateLimited,
  LarkApiError,
  LarkClient,
  LarkLongConn,
  LarkRegistrar,
  extractSentMessageId,
  type CardCallbackResponse,
  type LongConnState,
} from './lark/client.js';
import {
  defaultQuietHours,
  isQuietNow,
  isValidQuietHours,
  matchTextReplyToQuestion,
  parseCardAction,
  parseDmMessage,
  parseSlashCommand,
  type ParsedCardAction,
  type ParsedDmMessage,
  type QuietHours,
} from './lark/policy.js';
import { SecretBox } from './lark/secret.js';
import type { OwnerCardUrlSigner } from './card-auth.js';
import { larkCliProfile, readLarkCliProfiles, type LarkCliProfiles } from './lark/cli-profiles.js';
import {
  commandRouteKey,
  normalizeCommandThreads,
  parseCommandInvocation,
  type CommandThreadRule,
  type ParsedCommandInvocation,
} from './lark/command-threads.js';
import {
  ConfirmedReplyService,
  confirmedReplyStatusCard,
  withConfirmedReplyControls,
  type ConfirmedReplyExec,
  type ConfirmedReplyHostRegistry,
  type ConfirmedReplyRecord,
  type ConfirmedReplySettings,
  type ResearchReplySource,
} from './lark/confirmed-reply.js';

export { resolveEffectiveBaseUrl };

export type PushTransport = 'native' | 'cli';
export type DonePushMode = 'off' | 'long' | 'always';
export type { QuietHours } from './lark/policy.js';

export interface PushSettings {
  enabled: boolean;
  transport: PushTransport;
  appId: string;
  domain: string;
  /** Optional lark-cli profile used by the legacy transport (for example `calli`). */
  cliProfile: string;
  recipient: string;
  baseUrl: string;
  waiting: boolean;
  failure: boolean;
  notice: boolean;
  scheduled: boolean;
  done: DonePushMode;
  longTurnSeconds: number;
  doneDelaySeconds: number;
  nudgeMinutes: number;
  quietHours: QuietHours;
  privacyMode: boolean;
  commandThreads: CommandThreadRule[];
}

export type PushKind =
  | 'approval'
  | 'question'
  | 'plan'
  | 'failure'
  | 'notice'
  | 'scheduled'
  | 'confirmation'
  | 'test'
  | 'snooze'
  | 'done'
  | BriefKind;

export interface PushRecord {
  key: string;
  at: string;
  kind: PushKind;
  threadId: string | null;
  title: string;
  result: 'queued' | 'sent' | 'failed' | 'dropped';
  reason: string | null;
}

export interface RegisterState {
  state: 'idle' | 'waiting' | 'done' | 'failed';
  url: string | null;
  reason: string | null;
}

export interface PairingState {
  code: string;
  expiresAt: string;
}

export interface NativePushStatus {
  configured: boolean;
  hasSecret: boolean;
  appId: string;
  domain: string;
  botName: string;
  connected: boolean;
  error: string | null;
  lastEventAt: string | null;
  paired: boolean;
  register: RegisterState;
  pairing: PairingState | null;
  configureNote: string | null;
  consoleUrl: string;
}

interface NativeMeta {
  botName: string;
  botOpenId: string;
  chatId: string;
  /** Explicit p2p destination; `chatId` alone may later point at a group topic. */
  ownerP2pChatId?: string;
  configureNote: string | null;
}

interface OpenCardRecord {
  requestId: string;
  kind: 'approval' | 'question' | 'plan';
  threadId: string;
  turnId: string | null;
  messageId: string;
  chatId: string;
  /** False for a group topic: its cards must never carry an owner ticket. */
  ownerP2p?: boolean;
  threadTitle: string;
  askedSummary: string;
  nudgeTool?: string;
  createdAt: number;
  nudgedAt?: number;
  nudgeSkippedAt?: number;
  nudgeTries?: number;
  nudgeTriedAt?: number;
}

interface DigestWindowState {
  openedAt: number;
  cardPostedAt: number;
  total: number;
  messageId: string;
  entries: DigestEntry[];
  dirty: boolean;
  flushTimer: NodeJS.Timeout | null;
}

export interface PushDecisionAction {
  kind: 'proactive' | 'thread';
  /** Proactive run id, or the thread that should receive the confirmation. */
  targetId: string;
  options?: Array<{ id: string; label: string }>;
  recommendedId?: string;
  /** Batch recommendation retained for audit/display, never appended to the turn prompt. */
  recommendation?: string;
  /** Exact instruction persisted server-side; never taken from the button payload. */
  instruction?: string;
  threadTitle?: string;
  kindLabel?: string;
  askedSummary?: string;
  /** Where 打开会话 points; defaults to a thread action's target. */
  openThreadId?: string | null;
  hostId?: string | null;
}

export interface SuperagentBatchDecision {
  /** Set only when every actionable item belongs to one worker thread. */
  threadId?: string | null;
  routerId?: string | null;
  recommendation?: string;
  kind: 'needs_user' | 'review' | 'batch';
}

export interface PushServiceOptions {
  executable?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  retryMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
  accountsHost?: string;
  consoleUrl?: string;
  nudgeSweepMs?: number;
  digestWindowMs?: number;
  digestRenotifyMs?: number;
  handshakeTimeoutMs?: number;
  wsMinBackoffMs?: number;
  registerPollMs?: number;
  larkConfigPath?: string;
  /** Test/embedding seam for the explicitly confirmed identity executor. */
  confirmedReply?: {
    hosts?: ConfirmedReplyHostRegistry;
    localExec?: ConfirmedReplyExec;
    remoteExec?: ConfirmedReplyExec;
  };
  /** Called when the native event consumer starts/stops so legacy consumers can yield or resume. */
  onConsumerChange?: () => void;
  /** Adds a short-lived owner session ticket to same-origin links in private owner chats only. */
  signOwnerUrl?: OwnerCardUrlSigner;
}

const SETTINGS_KEY = 'push';
export const LEGACY_OWNER_SETTINGS_KEY = 'feishu';
const SECRET_KEY = 'push.nativeSecret';
const META_KEY = 'push.nativeMeta';
const OPEN_CARDS_KEY = 'push.openCards';

const MAX_OPEN_CARDS = 100;
const OPEN_CARD_TTL_MS = 7 * 86_400_000;
const NUDGE_OLDEST_MS = 24 * 3_600_000;
const NUDGE_RETRY_WINDOW_MS = 3_600_000;
const NUDGE_MAX_TRIES = 3;
const DIGEST_MAX_ENTRIES = 8;
const PAIRING_TTL_MS = 10 * 60_000;
const PAIRING_MAX_ATTEMPTS = 5;
const NON_OWNER_COOLDOWN_MS = 10 * 60_000;
const TURN_ROUTE_RETAIN_MS = 10 * 60_000;
const MAX_TURN_ROUTES = 1000;
const DECISION_HANDLED_ELSEWHERE = '该决策已在其他入口处理';
const DECISION_ENDED = '该决策已结束';
const DECISION_TARGET_MISSING = '目标已不存在，决策已失效';

class PermanentDecisionTargetError extends Error {}

const labels: Record<PushKind, string> = {
  approval: '等你批准',
  question: '等你回答',
  plan: '计划待确认',
  failure: '一轮失败',
  notice: '通知你',
  scheduled: '定时任务完成',
  confirmation: '待你确认',
  test: '测试推送',
  snooze: '稍后提醒到了',
  done: '任务已完成',
  morning: '早报',
  evening: '晚报',
};

type Identity = { cli: boolean; botReady: boolean; recipient: string; reason: string | null };
type ReplyTarget = { messageId: string; chatId: string; inThread: boolean; ownerP2p: boolean };
interface FeishuTurnRoute extends ReplyTarget {
  routeId: string;
  appId: string;
  threadId: string;
  turnId: string | null;
  queueId: string | null;
  finishedAt: number | null;
  finalSent: boolean;
  sentRequests: Set<string>;
  createdAt: number;
}
export interface UnifiedFeishuStatus {
  unifiedMode: boolean;
  activeEventConsumer: 'push-native' | 'feishu-chat' | 'none';
  defaultThreadId: string | null;
  conflictWarning: string | null;
  /** Address currently used in card links; the stored baseUrl itself may stay empty. */
  resolvedBaseUrl: string;
}
type QueueItem = {
  record: PushRecord;
  body: string;
  card?: BuiltCard;
  settings: PushSettings;
  briefText?: string;
  openCardMeta?: Omit<OpenCardRecord, 'messageId' | 'chatId'>;
  /** When set, this card carries a separate explicit-owner action for an identity reply. */
  confirmedDraftId?: string;
  /** When set, this card is a reply to the exact Feishu message that started the turn. */
  replyTo?: ReplyTarget;
  /** Source and extracted draft for a mention-initiated research card; consumed by explicit-reply UI. */
  research?: MentionDraftBriefMetadata;
};

function defaultSettings(): PushSettings {
  return {
    enabled: false,
    transport: 'cli',
    appId: '',
    domain: 'feishu',
    cliProfile: '',
    recipient: '',
    baseUrl: '',
    waiting: true,
    failure: true,
    notice: true,
    scheduled: false,
    done: 'long',
    longTurnSeconds: 60,
    doneDelaySeconds: 60,
    nudgeMinutes: 60,
    quietHours: defaultQuietHours(),
    privacyMode: false,
    commandThreads: [],
  };
}

function stableIdempotencyKey(raw: string): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 44);
}

export function turnToolCount(events: StoredEvent[], turnId: string | null): number {
  if (!turnId) return 0;
  return events.filter(event => event.type === 'tool.start' && event.turnId === turnId).length;
}

/** Renders a notification for lark-cli without WebSocket-only controls. */
export function toCliCard(card: BuiltCard, openUrl?: string): BuiltCard {
  return renderCliCard(card, openUrl);
}

function isSafeDomainInput(domain: string): boolean {
  const trimmed = domain.trim();
  if (!trimmed || trimmed === 'feishu' || trimmed === 'lark') return true;
  try {
    const u = new URL(trimmed);
    return (u.protocol === 'https:' || u.protocol === 'http:') && Boolean(u.host) && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

/**
 * Unified Calli notification engine.
 * Supports Persona-grade native Feishu Open Platform Card 2.0 notifications (bidirectional
 * interactive approval/question/plan cards, cross-surface grey sync, delayed long-turn completion
 * with 30-minute digest coalescing, reply-to-continue, unanswered card nudges, and quiet hours),
 * while keeping legacy `lark-cli` push compatibility intact.
 */
export class PushService {
  private readonly off: () => void;
  private readonly secretBox: SecretBox;
  private readonly registrar: LarkRegistrar;
  private readonly waits = new Map<string, Set<string>>();
  private readonly notices = new Map<string, number>();
  private readonly sentKeys = new Set<string>();
  private readonly turnStarts = new Map<string, { turnId: string | null; at: number }>();
  private readonly doneTimers = new Map<string, NodeJS.Timeout>();
  private readonly lastThreadPush = new Map<string, number>();
  private readonly inlineResolved = new Set<string>();
  private readonly resolvedIds = new Set<string>();
  private readonly nonOwnerNotified = new Map<string, number>();
  private readonly openCards = new Map<string, OpenCardRecord>();
  /** Inbound message id -> exact reply destination, retained until restart for duplicate events. */
  private readonly inboundRoutes = new Map<string, FeishuTurnRoute>();
  private readonly turnRoutes = new Map<string, FeishuTurnRoute>();
  private readonly routeSweepTimers = new Map<string, NodeJS.Timeout>();
  private defaultThreadPromise: Promise<string | null> | null = null;
  private nativeConsumer = false;
  private consumerListener: (() => void) | null = null;
  private hourly: number[] = [];
  private readonly records: PushRecord[] = [];
  private readonly startedAt: number;
  private readonly queue: QueueItem[] = [];
  private dropped = 0;
  private working = false;
  private stopped = false;
  private readonly abort = new AbortController();
  readonly confirmedReplies: ConfirmedReplyService;
  private readonly confirmedReplyTasks = new Map<string, Promise<void>>();

  private nativeClient: LarkClient | null = null;
  private longConn: LarkLongConn | null = null;
  private longConnState: LongConnState = { connected: false, error: null, lastEventAt: null };
  private nativeSignature = '';
  private readonly ownerP2pChats = new Set<string>();
  private registerState: RegisterState = { state: 'idle', url: null, reason: null };
  private registerTimer: NodeJS.Timeout | null = null;
  private registerAbort: AbortController | null = null;
  private pairing: { code: string; expiresAt: number; attempts: number } | null = null;
  private nudgeTimer: NodeJS.Timeout | null = null;
  private digestChain: Promise<void> = Promise.resolve();
  private digest: DigestWindowState = {
    openedAt: 0,
    cardPostedAt: 0,
    total: 0,
    messageId: '',
    entries: [],
    dirty: false,
    flushTimer: null,
  };

  constructor(
    private readonly store: Store,
    private readonly manager: ThreadManager,
    private readonly options: PushServiceOptions = {},
  ) {
    this.startedAt = this.now();
    this.secretBox = new SecretBox(store.dataDir);
    this.confirmedReplies = new ConfirmedReplyService(store, options.confirmedReply);
    this.registrar = new LarkRegistrar({
      fetchImpl: options.fetchImpl,
      accountsHost: options.accountsHost,
      timeoutMs: options.timeoutMs,
    });
    this.loadOpenCards();
    const ownerP2pChatId = this.nativeMeta().ownerP2pChatId;
    if (ownerP2pChatId) this.ownerP2pChats.add(ownerP2pChatId);
    this.store.resetClaimedLarkPending();
    this.off = manager.subscribe((e) => this.onEvent(e));
    manager.topicSupervision.attachPush(this);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private digestWindowMs(): number {
    return this.options.digestWindowMs ?? 30 * 60_000;
  }

  private digestRenotifyMs(): number {
    return this.options.digestRenotifyMs ?? 10 * 60_000;
  }

  private settings(): PushSettings {
    const raw = this.store.hubSetting<Partial<PushSettings>>(SETTINGS_KEY, {});
    const base = defaultSettings();
    const quiet = raw.quietHours && typeof raw.quietHours === 'object'
      ? { ...base.quietHours, ...raw.quietHours }
      : base.quietHours;
    return {
      ...base,
      ...raw,
      quietHours: quiet,
      commandThreads: Array.isArray(raw.commandThreads)
        ? normalizeCommandThreads(raw.commandThreads)
        : base.commandThreads,
    };
  }

  private effectiveBaseUrl(settings: PushSettings): string {
    return resolveEffectiveBaseUrl(settings.baseUrl, this.options.env ?? process.env);
  }

  /** Owner notifications are direct messages by default; group replies opt out explicitly. */
  private signedOwnerUrl(openUrl: string, baseUrl: string, ownerP2p = true): string {
    if (!ownerP2p || !openUrl) return openUrl;
    return this.options.signOwnerUrl?.(openUrl, baseUrl) ?? openUrl;
  }

  private rememberP2pChat(chatId: string | undefined): void {
    if (!chatId) return;
    this.ownerP2pChats.add(chatId);
    if (this.nativeMeta().ownerP2pChatId !== chatId) this.saveNativeMeta({ ownerP2pChatId: chatId });
  }

  private knownOwnerP2pChat(chatId: string | undefined): boolean {
    return Boolean(chatId && this.ownerP2pChats.has(chatId));
  }

  private confirmedStatusCard(row: ConfirmedReplyRecord, settings = this.settings(), ownerP2p = false): BuiltCard {
    const baseUrl = this.effectiveBaseUrl(settings);
    const openUrl = this.signedOwnerUrl(threadWebUrl(baseUrl, row.thread_id), baseUrl, ownerP2p);
    return confirmedReplyStatusCard(row, undefined, openUrl);
  }

  attachConfirmedReplyHosts(hosts: ConfirmedReplyHostRegistry): void {
    this.confirmedReplies.attachHosts(hosts);
  }

  confirmedReplyView(): ConfirmedReplySettings & {
    hosts: Array<{ id: string; label: string; status: string }>;
    records: ReturnType<ConfirmedReplyService['list']>;
  } {
    const appId = this.settings().appId;
    return {
      ...this.confirmedReplies.settings(),
      hosts: this.confirmedReplies.hosts().filter(host => host.status === 'online'),
      records: this.confirmedReplies.list(appId),
    };
  }

  putConfirmedReplySettings(input: unknown): ConfirmedReplySettings {
    return this.confirmedReplies.putSettings(input);
  }

  cancelConfirmedReply(draftId: string): ConfirmedReplyRecord {
    const appId = this.settings().appId;
    const current = this.confirmedReplies.get(draftId, appId);
    if (!current) throw new HttpError(404, 'confirmed reply not found');
    if (current.status === 'cancelled') return current;
    const next = this.confirmedReplies.cancel(draftId, appId);
    if (!next || next.status !== 'cancelled') throw new HttpError(409, 'this reply can no longer be cancelled');
    return next;
  }

  /** Explicit revision interface for a pending/failed research reply. Old card hashes stop working. */
  async reviseConfirmedReplyDraft(draftId: string, text: unknown): Promise<{ draftId: string; status: string; cardUpdated: boolean }> {
    const appId = this.settings().appId;
    if (!this.confirmedReplies.get(draftId, appId)) throw new HttpError(404, 'confirmed reply not found');
    const updated = this.confirmedReplies.updateText(draftId, appId, text);
    if (!updated) throw new HttpError(409, 'this reply can no longer be revised');
    let cardUpdated = false;
    if (updated.card_message_id && this.isNativeMode()) {
      const client = this.ensureNativeClient();
      if (client) {
        try {
          await client.updateCard(updated.card_message_id, this.confirmedStatusCard(updated).json, this.abort.signal);
          cardUpdated = true;
        } catch {
          // The old card's revision hash no longer matches, so its confirm button cannot send stale text.
        }
      }
    }
    return { draftId, status: updated.status, cardUpdated };
  }

  /** Wait for in-flight executor/card updates in tests and controlled shutdown paths. */
  async flushConfirmedReplies(): Promise<void> {
    while (this.confirmedReplyTasks.size) {
      await Promise.allSettled([...this.confirmedReplyTasks.values()]);
    }
  }

  private nativeMeta(): NativeMeta {
    return this.store.hubSetting<NativeMeta>(META_KEY, {
      botName: '',
      botOpenId: '',
      chatId: '',
      configureNote: null,
    });
  }

  private saveNativeMeta(patch: Partial<NativeMeta>): NativeMeta {
    const next = { ...this.nativeMeta(), ...patch };
    this.store.saveHubSetting(META_KEY, next);
    return next;
  }

  private sealedSecret(): string {
    return this.store.hubSetting<string>(SECRET_KEY, '');
  }

  private unsealedSecret(): string {
    return this.secretBox.unseal(this.sealedSecret());
  }

  private hasNativeCredentials(s = this.settings()): boolean {
    return Boolean(s.appId.trim() && this.unsealedSecret());
  }

  private isNativeMode(s = this.settings()): boolean {
    return s.transport === 'native';
  }

  /** Starts the native long connection (if configured & enabled) and the unanswered-card nudge sweep. */
  start(): void {
    if (this.stopped) return;
    this.reconcileNativeConnection();
    if (!this.nudgeTimer) {
      const interval = this.options.nudgeSweepMs ?? 60_000;
      this.nudgeTimer = setInterval(() => {
        void this.nudgeSweep();
        this.sweepPendingRoutes();
      }, interval);
      this.nudgeTimer.unref?.();
    }
  }

  private ensureNativeClient(s = this.settings()): LarkClient | null {
    const secret = this.unsealedSecret();
    if (!s.appId.trim() || !secret) return null;
    const sig = `${s.appId}|${s.domain}|${createHash('sha256').update(secret).digest('hex').slice(0, 12)}`;
    if (this.nativeClient && this.nativeSignature === sig) return this.nativeClient;
    this.nativeSignature = sig;
    this.nativeClient = new LarkClient(s.appId.trim(), secret, s.domain, {
      timeoutMs: this.options.timeoutMs ?? 20_000,
      fetchImpl: this.options.fetchImpl,
      consoleUrl: this.options.consoleUrl,
      retryBackoffMs: this.options.retryMs !== undefined ? [this.options.retryMs, this.options.retryMs * 2] : undefined,
    });
    return this.nativeClient;
  }

  private markNativeConsumer(active: boolean): void {
    if (this.nativeConsumer === active) return;
    this.nativeConsumer = active;
    this.consumerListener?.();
  }

  /** Legacy chat/event consumers consult this before opening another connection for the same app. */
  onConsumerChange(listener: (() => void) | null): void {
    this.consumerListener = listener;
  }

  isNativeEventConsumer(): boolean {
    return this.nativeConsumer && !this.stopped;
  }

  nativeAppId(): string {
    return this.settings().appId.trim();
  }

  handlesAppId(appId: string | null | undefined): boolean {
    const ours = this.nativeAppId();
    return this.isNativeEventConsumer() && Boolean(appId) && Boolean(ours) && appId === ours;
  }

  managesCliProfile(profileName: string): boolean {
    if (!this.isNativeEventConsumer()) return false;
    const profile = larkCliProfile(profileName, this.options.larkConfigPath);
    return Boolean(profile && this.handlesAppId(profile.appId));
  }

  larkProfiles(): LarkCliProfiles {
    return readLarkCliProfiles(this.options.larkConfigPath);
  }

  defaultThreadId(): string | null {
    const appId = this.nativeAppId();
    try {
      const routerId = this.manager.personal.router.status().threadId;
      if (routerId) return routerId;
    } catch { /* personal router is optional in lightweight test harnesses */ }
    return appId ? this.store.larkDefaultThread(appId) : null;
  }

  unifiedStatus(): UnifiedFeishuStatus {
    const s = this.settings();
    const legacy = this.store.hubSetting<{ enabled?: boolean }>('feishu', {});
    const warning = this.longConnState.error && /busy|another event|occupied|conflict/i.test(this.longConnState.error)
      ? this.longConnState.error
      : null;
    return {
      unifiedMode: this.isNativeEventConsumer(),
      activeEventConsumer: this.isNativeEventConsumer() ? 'push-native' : legacy.enabled ? 'feishu-chat' : 'none',
      defaultThreadId: this.defaultThreadId(),
      conflictWarning: warning,
      resolvedBaseUrl: this.effectiveBaseUrl(s),
    };
  }

  /** Lightweight connection snapshot: unlike status(), it never invokes the legacy CLI. */
  connectionStatus() {
    const s = this.settings();
    return {
      ...this.unifiedStatus(),
      native: this.nativeStatus(),
      inQuietHours: isQuietNow(s.quietHours, new Date(this.now())),
      latestRecord: this.records[0] ? { ...this.records[0] } : null,
    };
  }

  private reconcileNativeConnection(): void {
    if (this.stopped) return;
    const s = this.settings();
    const shouldConnect = s.transport === 'native' && this.hasNativeCredentials(s) && (s.enabled || Boolean(this.pairing));
    if (!shouldConnect) {
      if (this.longConn) {
        this.longConn.stop();
        this.longConn = null;
      }
      this.markNativeConsumer(false);
      this.longConnState = { connected: false, error: null, lastEventAt: this.longConnState.lastEventAt };
      return;
    }
    const prevSig = this.nativeSignature;
    const client = this.ensureNativeClient(s);
    if (!client) { this.markNativeConsumer(false); return; }
    this.markNativeConsumer(true);
    if (this.longConn && prevSig === this.nativeSignature) return;
    // The app identity can change while the consumer stays active; legacy consumers must re-check.
    if (prevSig && prevSig !== this.nativeSignature) this.consumerListener?.();
    this.longConn?.stop();
    this.longConn = new LarkLongConn(client, {
      handshakeTimeoutMs: this.options.handshakeTimeoutMs ?? 15_000,
      minBackoffMs: this.options.wsMinBackoffMs ?? 2_000,
      fetchImpl: this.options.fetchImpl,
      onStateChange: (st) => { this.longConnState = st; },
      onEvent: (payload) => this.handleWsEvent(payload),
      onCard: (payload) => this.handleWsCardAction(payload),
    });
    this.longConn.start();
  }

  // --- Settings & Status ---

  async getSettings(): Promise<PushSettings> {
    const settings = this.settings();
    if (settings.transport === 'cli' && !settings.recipient) {
      return { ...settings, recipient: (await this.cliIdentity()).recipient };
    }
    return settings;
  }

  putSettings(input: Record<string, unknown>): PushSettings {
    const prev = this.settings();
    const next: PushSettings = { ...prev, quietHours: { ...prev.quietHours } };
    for (const key of ['enabled', 'waiting', 'failure', 'notice', 'scheduled', 'privacyMode'] as const) {
      if (input[key] !== undefined) {
        if (typeof input[key] !== 'boolean') throw new HttpError(400, `${key} must be a boolean`);
        next[key] = input[key];
      }
    }
    if (input.transport !== undefined) {
      if (input.transport !== 'native' && input.transport !== 'cli') throw new HttpError(400, 'transport must be native or cli');
      next.transport = input.transport;
    }
    if (input.done !== undefined) {
      if (input.done !== 'off' && input.done !== 'long' && input.done !== 'always') throw new HttpError(400, 'done must be off, long, or always');
      next.done = input.done;
    }
    if (input.longTurnSeconds !== undefined) {
      const n = Number(input.longTurnSeconds);
      if (!Number.isInteger(n) || n < 0 || n > 86400) throw new HttpError(400, 'longTurnSeconds must be an integer 0..86400');
      next.longTurnSeconds = n;
    }
    if (input.doneDelaySeconds !== undefined) {
      const n = Number(input.doneDelaySeconds);
      if (!Number.isInteger(n) || n < 0 || n > 3600) throw new HttpError(400, 'doneDelaySeconds must be an integer 0..3600');
      next.doneDelaySeconds = n;
    }
    if (input.nudgeMinutes !== undefined) {
      const n = Number(input.nudgeMinutes);
      if (!Number.isInteger(n) || n < 0 || n > 8640) throw new HttpError(400, 'nudgeMinutes must be an integer 0..8640');
      next.nudgeMinutes = n;
    }
    if (input.quietHours !== undefined) {
      if (!input.quietHours || typeof input.quietHours !== 'object' || Array.isArray(input.quietHours)) {
        throw new HttpError(400, 'quietHours must be an object');
      }
      const q = { ...next.quietHours, ...(input.quietHours as Partial<QuietHours>) };
      if (!isValidQuietHours(q)) throw new HttpError(400, 'invalid quietHours');
      next.quietHours = q;
    }
    if (input.domain !== undefined) {
      if (typeof input.domain !== 'string' || !isSafeDomainInput(input.domain)) throw new HttpError(400, 'invalid domain');
      next.domain = input.domain.trim() || 'feishu';
    }
    for (const key of ['recipient', 'baseUrl'] as const) {
      if (input[key] !== undefined) {
        if (typeof input[key] !== 'string' || input[key].length > 2000) throw new HttpError(400, `${key} must be a string`);
        next[key] = input[key].trim();
      }
    }
    if (input.cliProfile !== undefined) {
      if (typeof input.cliProfile !== 'string' || !/^[\w-]{0,64}$/.test(input.cliProfile.trim())) {
        throw new HttpError(400, 'invalid cliProfile');
      }
      next.cliProfile = input.cliProfile.trim();
    }
    if (input.commandThreads !== undefined) {
      next.commandThreads = normalizeCommandThreads(input.commandThreads);
    }
    if (next.recipient && !/^[\w-]+$/.test(next.recipient)) throw new HttpError(400, 'invalid recipient');
    if (next.baseUrl) {
      let url: URL;
      try { url = new URL(next.baseUrl); } catch { throw new HttpError(400, 'invalid Calli address'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new HttpError(400, 'Calli address must be an HTTP(S) address without credentials, query or hash');
      }
      next.baseUrl = url.href.replace(/\/$/, '');
    }
    this.store.saveHubSetting(SETTINGS_KEY, next);
    this.reconcileNativeConnection();
    return next;
  }

  // --- Native Credentials, One-click QR Registration, and 6-digit Pairing ---

  async saveCredentials(input: { appId?: unknown; appSecret?: unknown; domain?: unknown; brand?: unknown }): Promise<NativePushStatus> {
    const appId = typeof input.appId === 'string' ? input.appId.trim() : '';
    const rawSecret = typeof input.appSecret === 'string' ? input.appSecret.trim() : '';
    const domainInput = typeof input.domain === 'string' && input.domain.trim()
      ? input.domain
      : typeof input.brand === 'string' && input.brand.trim() ? input.brand : this.settings().domain;
    const domain = domainInput.trim();
    if (!appId || appId.length > 128 || /\s/.test(appId)) throw new HttpError(400, 'invalid appId');
    if (!isSafeDomainInput(domain)) throw new HttpError(400, 'invalid domain');

    const prev = this.settings();
    const sameApp = prev.appId === appId && prev.domain === domain;
    const secret = rawSecret || (sameApp ? this.unsealedSecret() : '');
    if (!secret) throw new HttpError(400, 'appSecret is required');

    const candidate = new LarkClient(appId, secret, domain, {
      timeoutMs: this.options.timeoutMs ?? 20_000,
      fetchImpl: this.options.fetchImpl,
      consoleUrl: this.options.consoleUrl,
    });
    let info: { openId: string; appName: string };
    try {
      info = await candidate.botInfo(this.abort.signal);
    } catch (err) {
      throw new HttpError(400, err instanceof LarkApiError ? `凭证验证失败（${err.code || err.httpStatus}）` : '无法连接飞书验证应用凭证');
    }

    const report = await candidate.autoConfigure(this.abort.signal);
    const configureNote = report.skipped || (report.configured && report.published) ? null : report.issue;

    const appChanged = prev.appId !== '' && prev.appId !== appId;
    this.store.saveHubSetting(SECRET_KEY, this.secretBox.seal(secret));
    this.saveNativeMeta({
      botName: info.appName,
      botOpenId: info.openId,
      ...(appChanged ? { chatId: '' } : {}),
      configureNote,
    });
    const next: PushSettings = {
      ...prev,
      transport: 'native',
      enabled: true,
      appId,
      domain,
      ...(appChanged ? { recipient: '' } : {}),
    };
    this.store.saveHubSetting(SETTINGS_KEY, next);
    if (appChanged) {
      this.pairing = null;
      this.clearOpenCards();
      this.resetForAppChange();
    }
    this.cancelRegister();
    this.reconcileNativeConnection();
    return this.nativeStatus();
  }

  clearCredentials(): NativePushStatus {
    this.cancelRegister();
    this.pairing = null;
    this.clearOpenCards();
    this.resetForAppChange();
    this.store.saveHubSetting(SECRET_KEY, '');
    this.saveNativeMeta({ botName: '', botOpenId: '', chatId: '', ownerP2pChatId: '', configureNote: null });
    const prev = this.settings();
    this.store.saveHubSetting(SETTINGS_KEY, { ...prev, appId: '', recipient: '', enabled: false });
    this.nativeClient = null;
    this.nativeSignature = '';
    this.reconcileNativeConnection();
    return this.nativeStatus();
  }

  async startRegister(domainInput?: string): Promise<NativePushStatus> {
    const domain = domainInput && isSafeDomainInput(domainInput) ? domainInput.trim() : this.settings().domain || 'feishu';
    if (this.registerState.state === 'waiting' && this.registerState.url) {
      return this.nativeStatus();
    }
    this.cancelRegister();
    this.registerAbort = new AbortController();
    let challenge;
    try {
      challenge = await this.registrar.begin(domain, 'Calli', this.registerAbort.signal);
    } catch (err) {
      this.registerState = { state: 'failed', url: null, reason: err instanceof Error ? err.message : 'registration_failed' };
      return this.nativeStatus();
    }
    this.registerState = { state: 'waiting', url: challenge.url, reason: null };
    const deadline = this.now() + challenge.expiresIn * 1000;
    const pollInterval = this.options.registerPollMs ?? Math.max(challenge.interval * 1000, 2000);
    this.scheduleRegisterPoll(domain, challenge.deviceCode, deadline, pollInterval);
    return this.nativeStatus();
  }

  private scheduleRegisterPoll(domain: string, deviceCode: string, deadline: number, intervalMs: number): void {
    if (this.stopped || this.registerState.state !== 'waiting') return;
    this.registerTimer = setTimeout(() => {
      this.registerTimer = null;
      void this.pollRegisterOnce(domain, deviceCode, deadline, intervalMs);
    }, intervalMs);
    this.registerTimer.unref?.();
  }

  private async pollRegisterOnce(domain: string, deviceCode: string, deadline: number, intervalMs: number): Promise<void> {
    if (this.stopped || this.registerState.state !== 'waiting') return;
    if (this.now() >= deadline) {
      this.registerState = { state: 'failed', url: null, reason: 'expired' };
      return;
    }
    try {
      const res = await this.registrar.poll(domain, deviceCode, this.registerAbort?.signal);
      if (this.registerState.state !== 'waiting') return;
      if (res.status === 'pending') {
        this.scheduleRegisterPoll(domain, deviceCode, deadline, intervalMs);
        return;
      }
      if (res.status === 'slow_down') {
        this.scheduleRegisterPoll(domain, deviceCode, deadline, intervalMs + 2000);
        return;
      }
      if (res.status !== 'done') {
        this.registerState = { state: 'failed', url: null, reason: res.error || res.status };
        return;
      }
      const targetDomain = res.brand === 'lark' ? 'lark' : domain;
      const client = new LarkClient(res.appId, res.appSecret, targetDomain, {
        timeoutMs: this.options.timeoutMs ?? 20_000,
        fetchImpl: this.options.fetchImpl,
        consoleUrl: this.options.consoleUrl,
      });
      let botName = 'Calli';
      let botOpenId = '';
      try {
        const info = await client.botInfo(this.abort.signal);
        if (info.appName) botName = info.appName;
        botOpenId = info.openId;
      } catch { /* best effort */ }
      const report = await client.autoConfigure(this.abort.signal);
      let chatId = '';
      try {
        const greet = await client.sendMessage(
          'open_id',
          res.openId,
          'text',
          JSON.stringify({ text: 'Calli 飞书通知机器人已创建并配对成功。后续审批、提问与长任务完成将在这里通知你。' }),
          stableIdempotencyKey(`greet:${res.appId}:${res.openId}`),
          this.abort.signal,
        );
        chatId = greet.chatId;
      } catch { /* greeting is best effort */ }

      this.store.saveHubSetting(SECRET_KEY, this.secretBox.seal(res.appSecret));
      this.saveNativeMeta({
        botName,
        botOpenId,
        chatId,
        configureNote: report.skipped || (report.configured && report.published) ? null : report.issue,
      });
      const prev = this.settings();
      if (prev.appId !== res.appId) this.resetForAppChange();
      this.store.saveHubSetting(SETTINGS_KEY, {
        ...prev,
        enabled: true,
        transport: 'native',
        appId: res.appId,
        domain: targetDomain,
        recipient: res.openId,
      });
      this.pairing = null;
      this.registerState = { state: 'done', url: null, reason: null };
      this.reconcileNativeConnection();
    } catch (err) {
      if (this.registerState.state === 'waiting') {
        // Transient poll failure keeps polling until deadline.
        if (this.now() < deadline && !this.registerAbort?.signal.aborted) {
          this.scheduleRegisterPoll(domain, deviceCode, deadline, Math.min(intervalMs * 2, 15_000));
        } else {
          this.registerState = { state: 'failed', url: null, reason: err instanceof Error ? err.message : 'poll_failed' };
        }
      }
    }
  }

  cancelRegister(): NativePushStatus {
    if (this.registerTimer) {
      clearTimeout(this.registerTimer);
      this.registerTimer = null;
    }
    this.registerAbort?.abort();
    this.registerAbort = null;
    if (this.registerState.state === 'waiting') {
      this.registerState = { state: 'idle', url: null, reason: null };
    }
    return this.nativeStatus();
  }

  startPairing(): NativePushStatus {
    const s = this.settings();
    if (!this.hasNativeCredentials(s)) {
      throw new HttpError(409, 'configure app credentials first');
    }
    const code = String(randomInt(100000, 1000000));
    this.pairing = { code, expiresAt: this.now() + PAIRING_TTL_MS, attempts: 0 };
    this.reconcileNativeConnection();
    return this.nativeStatus();
  }

  unpair(): NativePushStatus {
    this.pairing = null;
    this.clearOpenCards();
    const prev = this.settings();
    this.store.saveHubSetting(SETTINGS_KEY, { ...prev, recipient: '' });
    // Native authorization used to fall back to this legacy owner. Revoking the native pairing
    // must revoke that identity too, otherwise the UI could show "unpaired" while access survived.
    const legacy = this.store.hubSetting<Record<string, unknown>>('feishu', {});
    if (typeof legacy.owner === 'string' && legacy.owner) {
      this.store.saveHubSetting('feishu', { ...legacy, owner: '' });
    }
    this.saveNativeMeta({ chatId: '', ownerP2pChatId: '' });
    this.reconcileNativeConnection();
    return this.nativeStatus();
  }

  private activePairing(): PairingState | null {
    if (!this.pairing) return null;
    if (this.now() >= this.pairing.expiresAt) {
      this.pairing = null;
      return null;
    }
    return { code: this.pairing.code, expiresAt: new Date(this.pairing.expiresAt).toISOString() };
  }

  nativeStatus(): NativePushStatus {
    const s = this.settings();
    const meta = this.nativeMeta();
    const hasSecret = Boolean(this.unsealedSecret());
    const configured = Boolean(s.appId.trim() && hasSecret);
    return {
      configured,
      hasSecret,
      appId: s.appId,
      domain: s.domain,
      botName: meta.botName,
      connected: this.longConnState.connected,
      error: this.longConnState.error,
      lastEventAt: this.longConnState.lastEventAt,
      paired: Boolean(configured && s.recipient),
      register: { ...this.registerState },
      pairing: this.activePairing(),
      configureNote: meta.configureNote,
      consoleUrl: consoleUrlForDomain(s.domain),
    };
  }

  // --- Legacy lark-cli transport ---

  private runCli(args: string[], input = ''): Promise<string> {
    const env = { ...(this.options.env ?? process.env) };
    const executable = this.options.executable ?? env.CALLI_LARK_CLI ?? 'lark-cli';
    const profile = this.settings().cliProfile;
    const fullArgs = profile && profile !== 'default' ? ['--profile', profile, ...args] : args;
    for (const key of Object.keys(env)) {
      if (key === 'CALLI_TOKEN' || key.startsWith('CALLI_')) delete env[key];
    }
    return new Promise((resolve, reject) => {
      const child = execFile(
        executable,
        fullArgs,
        { env, timeout: this.options.timeoutMs ?? 15000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, signal: this.abort.signal },
        (error, stdout) => {
          // Never expose CLI output or the execFile error message: either may contain credentials.
          if (error) reject(new Error((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'cli_missing' : error.killed ? 'timeout' : 'cli_failed'));
          else resolve(stdout);
        },
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    });
  }

  private async cliIdentity(): Promise<Identity> {
    try {
      const value = JSON.parse(await this.runCli(['auth', 'status']));
      const bot = value.identities?.bot;
      const user = value.identities?.user;
      const botReady = bot?.available === true && bot?.verified !== false;
      return {
        cli: true,
        botReady,
        recipient: user?.available === true && typeof user.openId === 'string' ? user.openId : '',
        reason: botReady ? null : 'bot_not_ready',
      };
    } catch (e) {
      const reason = e instanceof SyntaxError ? 'invalid_status' : (e as Error).message;
      return { cli: reason !== 'cli_missing', botReady: false, recipient: '', reason };
    }
  }

  async identity(): Promise<Identity> {
    const s = this.settings();
    if (this.isNativeMode(s)) {
      const configured = this.hasNativeCredentials(s);
      return {
        cli: true,
        botReady: configured && Boolean(s.recipient),
        recipient: s.recipient,
        reason: !configured ? 'bot_not_ready' : !s.recipient ? 'recipient_missing' : null,
      };
    }
    return this.cliIdentity();
  }

  async status(summary = false) {
    const s = this.settings();
    const id = await this.identity();
    return {
      ...id,
      ...this.unifiedStatus(),
      transport: s.transport,
      native: this.nativeStatus(),
      openCards: this.openCards.size,
      inQuietHours: isQuietNow(s.quietHours, new Date(this.now())),
      records: (summary ? this.records.slice(0, 1) : this.records).map((r) => ({ ...r })),
      dropped: this.dropped,
    };
  }

  test(): PushRecord {
    return this.enqueue('test', null, randomUUID());
  }

  /** A snooze the person set has run out: they asked to be reminded, so the master switch is the only gate. */
  snoozeWake(threadId: string, wokeFrom: string): PushRecord | null {
    if (this.stopped || !this.settings().enabled) return null;
    return this.enqueue('snooze', threadId, `${threadId}:snooze:${wokeFrom}`);
  }

  /** A deterministic digest is a hub message, not an agent notice. Respect the push master switch. */
  brief(kind: BriefKind, brief: PersonalBrief, key: string): PushRecord | null {
    if (this.stopped || !this.settings().enabled) return null;
    return this.enqueue(kind, null, key, undefined, brief);
  }

  /** Whether a real push for this thread succeeded since `sinceMs`. */
  hasSentPush(threadId: string, sinceMs = 0): boolean {
    return this.records.some((r) => r.threadId === threadId && r.result === 'sent' && Date.parse(r.at) >= sinceMs);
  }

  /** The retained in-memory push log. Older process history does not exist after a restart. */
  northStarHistory() {
    return {
      startedAt: new Date(this.startedAt).toISOString(),
      limit: 20,
      records: this.records.map(({ at, kind, threadId, result }) => ({ at, kind, threadId, result })),
    };
  }

  /** Sends a rich structured DecisionBrief (up to 2,000 chars) through the normal push pipeline. */
  sendDecisionBrief(
    key: string,
    title: string,
    body: string,
    assistantThreadId: string | null,
    hostId?: string | null,
    replyTarget?: ResearchReplySource | MentionDraftBriefMetadata,
    decision?: PushDecisionAction,
  ): PushRecord | null {
    if (this.stopped || !this.settings().enabled) return null;
    const settings = this.settings(), now = this.now();
    const record: PushRecord = { key, at: new Date(now).toISOString(), kind: 'notice', threadId: assistantThreadId, title, result: 'queued', reason: null };
    this.records.unshift(record);
    this.records.splice(20);
    if (!this.consumeHourlyBudget(now)) {
      record.result = 'dropped'; record.reason = 'hourly_rate_limit'; this.dropped++;
      console.warn('[push] hourly_rate_limit');
      return record;
    }
    const bounded = [...body.trim()].slice(0, 2000).join('');
    const baseUrl = this.effectiveBaseUrl(settings);
    const openUrl = this.signedOwnerUrl(
      (assistantThreadId ? threadWebUrl(baseUrl, assistantThreadId, hostId) : '') || deskWebUrl(baseUrl),
      baseUrl,
    );
    // Research replies own a separate explicit-identity confirmation flow. Never mix the generic
    // allow/continue action into a card that can carry cr_confirm.
    const decisionControls = decision && !replyTarget
      ? this.prepareCardDecision(settings, key, decision)
      : undefined;
    let card = buildDecisionBriefCard({
      title,
      body: bounded,
      openUrl,
      nowMs: now,
      decision: decisionControls,
    });
    const research = replyTarget && 'sourceChatId' in replyTarget ? replyTarget : undefined;
    const replyableResearch = research?.replyable ? research : undefined;
    const replySource: ResearchReplySource | undefined = research
      ? (replyableResearch && replyableResearch.chatId && replyableResearch.draftReply
        ? {
          chatId: replyableResearch.chatId,
          chatName: replyableResearch.chatName,
          replyToMessageId: replyableResearch.replyToMessageId,
          sourceThreadId: replyableResearch.sourceThreadId,
        }
        : undefined)
      : replyTarget;
    const replyText = research ? replyableResearch?.draftReply ?? null : body;
    let confirmedDraftId: string | undefined;
    if (replySource && replyText && settings.appId && settings.recipient && this.isNativeMode(settings)
      && this.confirmedReplies.settings().enabled) {
      try {
        const draft = this.confirmedReplies.create({
          ...replySource,
          appId: settings.appId,
          threadId: assistantThreadId ?? '',
          text: replyText,
        });
        if (draft) {
          card = withConfirmedReplyControls(card, draft);
          confirmedDraftId = draft.draft_id;
        }
      } catch {
        // A confirmation-storage failure must not suppress the read-only research result.
        confirmedDraftId = undefined;
      }
    }
    this.queue.push({ record, body: card.fallback, card, settings, confirmedDraftId, research: replyableResearch });
    void this.drain();
    return record;
  }

  /** A completed Lark-triggered research turn owns its own single result card. */
  sendResearchBrief(
    key: string,
    title: string,
    body: string,
    threadId: string,
    hostId?: string | null,
    replyTarget?: ResearchReplySource | MentionDraftBriefMetadata,
  ): PushRecord | null {
    const record = this.sendDecisionBrief(key, title, body, threadId, hostId, replyTarget);
    if (record?.result === 'queued') {
      this.lastThreadPush.set(threadId, this.now());
      this.cancelDoneTimer(threadId);
    }
    return record;
  }

  /** Sends one consolidated SuperAgent decision/review batch through the normal push pipeline. */
  sendSuperagentBatch(
    key: string,
    title: string,
    body: string,
    assistantThreadId: string | null,
    decision?: SuperagentBatchDecision,
  ): PushRecord | null {
    if (this.stopped || !this.settings().enabled) return null;
    const settings = this.settings(), now = this.now();
    const record: PushRecord = { key, at: new Date(now).toISOString(), kind: 'notice', threadId: assistantThreadId, title, result: 'queued', reason: null };
    this.records.unshift(record);
    this.records.splice(20);
    if (!this.consumeHourlyBudget(now)) {
      record.result = 'dropped'; record.reason = 'hourly_rate_limit'; this.dropped++;
      console.warn('[push] hourly_rate_limit');
      return record;
    }
    const time = this.formatTime(now);
    const baseUrl = this.effectiveBaseUrl(settings);
    const singleThreadId = decision?.threadId?.trim();
    const openUrl = this.signedOwnerUrl(
      (singleThreadId ? threadWebUrl(baseUrl, singleThreadId) : '') || deskWebUrl(baseUrl),
      baseUrl,
    );
    const openLabel = openUrl.includes('#/thread/') ? '打开会话' : '打开助手';
    const fullBody = [
      `[Calli] 助手汇总 · ${title}`,
      `助手 · ${time}`,
      body,
      ...(openUrl ? [`${openLabel}：${openUrl}`] : []),
    ].join('\n');
    const actionableDecision = decision?.kind === 'needs_user' ? undefined : decision;
    const targetId = actionableDecision
      ? (actionableDecision.threadId || actionableDecision.routerId || assistantThreadId || '')
      : '';
    const decisionAction: PushDecisionAction | undefined = targetId ? {
      kind: 'thread',
      targetId,
      recommendation: actionableDecision?.recommendation,
      // Deliberately fixed: batch detail/recommendation text is report material, not a new prompt.
      instruction: '已确认，请继续推进。',
      threadTitle: title,
      kindLabel: actionableDecision?.kind === 'review' ? '待验收' : '待决汇总',
      askedSummary: body,
      openThreadId: targetId,
    } : undefined;
    const card = buildSuperagentBatchCard({
      title: `助手汇总 · ${title}`,
      body,
      openUrl,
      nowMs: now,
      decision: decisionAction ? this.prepareCardDecision(settings, key, decisionAction) : undefined,
    });
    this.queue.push({ record, body: fullBody, card, settings });
    void this.drain();
    return record;
  }

  /** Persists the action before the card is sent, so callbacks survive a daemon restart. */
  private prepareCardDecision(
    settings: PushSettings,
    decisionKey: string,
    input: PushDecisionAction,
  ): CardDecisionControls | undefined {
    const targetId = input.targetId.trim();
    if (!targetId) return undefined;
    const seen = new Set<string>();
    const options = (input.options ?? [])
      .slice(0, 8)
      .map((option) => ({ id: clipRunes(option.id.trim(), 64), label: clipRunes(redactSensitive(oneLine(option.label)), 32) }))
      .filter((option) => {
        if (!option.id || !option.label || seen.has(option.id)) return false;
        seen.add(option.id);
        return true;
      });
    if (input.recommendedId) {
      const index = options.findIndex((option) => option.id === input.recommendedId);
      if (index > 0) options.unshift(...options.splice(index, 1));
    }
    const row = this.store.ensureLarkCardDecision({
      appId: settings.appId,
      decisionKey,
      kind: input.kind,
      targetId,
      payload: {
        instruction: clipRunes(redactSensitive(input.instruction?.trim() ?? ''), 1000),
        recommendation: clipRunes(redactSensitive(input.recommendation?.trim() ?? ''), 500),
        threadTitle: clipRunes(oneLine(redactSensitive(input.threadTitle ?? '')), 80),
        kindLabel: clipRunes(oneLine(input.kindLabel ?? ''), 12),
        askedSummary: settings.privacyMode ? '' : clipRunes(redactSensitive(input.askedSummary ?? ''), 400),
        openThreadId: input.openThreadId === undefined
          ? (input.kind === 'thread' ? targetId : null)
          : input.openThreadId,
        hostId: input.hostId ?? null,
        options,
      },
    });
    return this.cardDecisionControls(row);
  }

  private cardDecisionControls(row: LarkCardDecision): CardDecisionControls {
    const options = this.cardDecisionOptions(row);
    if (!options.length) return { id: row.decisionId };
    return {
      id: row.decisionId,
      options: options.map((option, index) => ({
        choice: option.id,
        label: options.length === 1
          ? '确定'
          : index === 0
            ? `确定：${clipRunes(option.label, 12)}`
            : clipRunes(option.label, 16),
        primary: index === 0,
      })),
    };
  }

  private cardDecisionOptions(row: LarkCardDecision): Array<{ id: string; label: string }> {
    const raw = row.payload.options;
    if (!Array.isArray(raw)) return [];
    const options: Array<{ id: string; label: string }> = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const value = item as Record<string, unknown>;
      if (typeof value.id === 'string' && typeof value.label === 'string') {
        options.push({ id: value.id, label: value.label });
      }
    }
    return options;
  }

  /** AgentDone only gains an allow action when the answer explicitly reports it needs the owner. */
  private agentDoneDecision(
    settings: PushSettings,
    key: string,
    threadId: string,
    threadTitle: string,
    answer: string,
  ): { needsDecision: boolean; controls?: CardDecisionControls } {
    const progress = parseProgress(answer);
    const tail = answer.slice(-1200);
    const explicit = /需要你(?:拍板|决定|确认|选择|批准)|等待你(?:拍板|决定|确认|选择|批准)|待你(?:拍板|决定|确认|选择|批准)|等你(?:拍板|决定|确认|选择|批准)|请你(?:拍板|决定|确认|选择|批准)/.exec(tail);
    if (progress?.stage !== 'blocked' && !explicit) return { needsDecision: false };
    const note = progress?.stage === 'blocked' ? progress.note : explicit?.[0] ?? '';
    const controls = this.prepareCardDecision(settings, key, {
      kind: 'thread',
      targetId: threadId,
      threadTitle,
      kindLabel: '需要你',
      askedSummary: answer,
      openThreadId: threadId,
      instruction: settings.privacyMode
        ? '已确认，请继续推进。'
        : `已确认，请按你刚才的建议继续推进。${note ? `需要你处理的事项：${clipRunes(note, 200)}` : ''}`,
    });
    return { needsDecision: true, controls };
  }

  private resolvedDecisionCard(row: LarkCardDecision, settings: PushSettings, ownerP2p = false): BuiltCard {
    const payload = row.payload;
    const options = this.cardDecisionOptions(row);
    const selected = options.find((option) => option.id === row.choice);
    const cancelled = row.status === 'cancelled';
    let outcome = cancelled
      ? '已取消'
      : `已允许${selected ? ` · ${selected.label}` : ''}`;
    let mark: '✓' | '—' = '✓';
    if (row.result === DECISION_HANDLED_ELSEWHERE) outcome = '已处理';
    else if (row.result === DECISION_ENDED) outcome = '已结束';
    else if (row.result === DECISION_TARGET_MISSING) {
      outcome = '已失效';
      mark = '—';
    }
    const storedOpenThread = typeof payload.openThreadId === 'string' ? payload.openThreadId : null;
    const openThreadId = storedOpenThread ?? (row.kind === 'thread' ? row.targetId : null);
    const hostId = typeof payload.hostId === 'string' ? payload.hostId : null;
    const threadTitle = typeof payload.threadTitle === 'string' && payload.threadTitle
      ? payload.threadTitle
      : (openThreadId ? this.store.getThread(openThreadId)?.title : '') ?? 'Calli';
    const baseUrl = this.effectiveBaseUrl(settings);
    const unsignedUrl = (openThreadId
      ? threadWebUrl(baseUrl, openThreadId, hostId)
      : deskWebUrl(baseUrl)) || deskWebUrl(baseUrl);
    const openUrl = this.signedOwnerUrl(unsignedUrl, baseUrl, ownerP2p);
    return buildResolvedCard({
      threadTitle: threadTitle || 'Calli',
      kindLabel: typeof payload.kindLabel === 'string' && payload.kindLabel
        ? payload.kindLabel
        : row.kind === 'proactive' ? '调查决策' : '待决事项',
      askedSummary: settings.privacyMode || typeof payload.askedSummary !== 'string' ? '' : payload.askedSummary,
      outcome,
      mark,
      statusNote: row.result ?? (cancelled ? '未启动执行' : '已开始运行'),
      openUrl,
    });
  }

  /** Sends ONE consolidated push from a topic root after supervising/summarizing its muted child branches. */
  sendTopicSupervision(input: {
    key: string;
    threadId: string;
    kind: 'summary' | 'needs_user' | 'fallback';
    summary: string;
  }): PushRecord | null {
    if (this.stopped) return null;
    const settings = this.settings();
    if (!settings.enabled) return null;
    if (input.kind === 'fallback' && !settings.waiting) return null;
    if (input.kind === 'needs_user' && !settings.waiting && !settings.notice) return null;
    if (input.kind === 'summary' && !settings.notice) return null;
    const now = this.now();
    const thread = this.store.getThread(input.threadId);
    if (thread?.snoozedUntil && Date.parse(thread.snoozedUntil) > now) return null;
    if (this.sentKeys.has(input.key)) return null;
    this.sentKeys.add(input.key);
    if (this.sentKeys.size > 500) {
      const oldest = this.sentKeys.values().next().value;
      if (oldest !== undefined) this.sentKeys.delete(oldest);
    }
    const recordKind: PushKind = input.kind === 'summary' ? 'notice' : 'confirmation';
    const record: PushRecord = {
      key: input.key,
      at: new Date(now).toISOString(),
      kind: recordKind,
      threadId: input.threadId,
      title: thread?.title ?? 'Calli',
      result: 'queued',
      reason: null,
    };
    this.records.unshift(record);
    this.records.splice(20);
    if (!this.consumeHourlyBudget(now)) {
      record.result = 'dropped';
      record.reason = 'hourly_rate_limit';
      this.dropped++;
      console.warn('[push] hourly_rate_limit');
      return record;
    }
    const time = this.formatTime(now);
    const label = input.kind === 'summary' ? '督办完成' : '督办待你处理';
    const clipped = [...input.summary.trim()].slice(0, 500).join('');
    const baseUrl = this.effectiveBaseUrl(settings);
    const openUrl = this.signedOwnerUrl(threadWebUrl(baseUrl, input.threadId), baseUrl);
    const body = [
      `[Calli] ${label} · ${record.title}`,
      `${thread?.agent ?? 'Calli'} · ${time}`,
      ...(clipped ? [clipped] : []),
      ...(openUrl ? [`打开：${openUrl}`] : []),
    ].join('\n');
    const card = buildNoticeCard({
      title: record.title,
      tagLabel: label,
      subtitle: thread?.agent ?? 'Calli',
      body: clipped || `${label}。`,
      openUrl,
      nowMs: now,
      urgent: input.kind !== 'summary',
    });
    this.lastThreadPush.set(input.threadId, now);
    this.cancelDoneTimer(input.threadId);
    this.queue.push({ record, body, card, settings });
    void this.drain();
    return record;
  }

  private consumeHourlyBudget(now: number): boolean {
    this.hourly = this.hourly.filter((t) => now - t < 3_600_000);
    if (this.hourly.length >= 30) return false;
    this.hourly.push(now);
    return true;
  }

  private formatTime(ms: number): string {
    return new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }

  // --- Event Subscription ---

  private onEvent(ev: StoredEvent): void {
    if (!ev.threadId || this.stopped) return;
    const threadId = ev.threadId;

    if (ev.type === 'thread.updated') {
      this.scheduleRouteSweep(threadId);
      return;
    }

    // The read-only gate emits a request/resolved pair for the timeline, but it is not waiting for a person.
    if (ev.type === 'approval.request' && ev.data.autoResolved === true) return;

    if (ev.type === 'turn.started') {
      this.waits.delete(threadId);
      this.cancelDoneTimer(threadId);
      const originRef = String(ev.data.originRef ?? '');
      // Only an explicit originRef may claim a Feishu receipt. Guessing from text can bind a
      // same-text web turn that happens to leave the queue first.
      const inbound = originRef ? this.inboundRoutes.get(originRef) : undefined;
      if (inbound) {
        inbound.turnId = ev.turnId;
        inbound.queueId = null;
        if (ev.turnId) this.turnRoutes.set(ev.turnId, inbound);
      }
      this.turnStarts.set(threadId, { turnId: ev.turnId, at: this.now() });
      return;
    }

    if (ev.type === 'approval.resolved' || ev.type === 'input.resolved') {
      const resolvedId = String(ev.data.approvalId ?? ev.data.inputId ?? '');
      this.waits.get(threadId)?.delete(resolvedId);
      this.manager.personal.supervision.clearFallbackTimer(resolvedId);
      this.manager.topicSupervision.clearFallbackTimer(resolvedId);
      const answeredBy = ev.data.answeredBy as { kind?: string } | undefined;
      const gateWithoutCard = ev.type === 'approval.resolved'
        && answeredBy?.kind === 'readonly_gate' && !this.openCards.has(resolvedId);
      // Gate events have no Feishu card. Recording their ids would only evict real resolutions.
      if (resolvedId && !gateWithoutCard) void this.onInteractionResolved(resolvedId, ev);
      return;
    }

    const end = turnOutcome(ev);
    if (end) {
      this.waits.delete(threadId);
      this.manager.topicSupervision.clearThreadFallbackTimers(threadId);
    }

    if (!end && !['approval.request', 'input.request', 'agent.notice'].includes(ev.type)) return;

    // Auto-resolved input requests (e.g. full-access plan confirmation) never ask the user.
    if (ev.type === 'input.request' && ev.data.auto) return;

    const started = ev.turnId ? this.store.listEventsOfType(threadId, 'turn.started').find((e) => e.turnId === ev.turnId) : undefined;
    if (started?.data.background) return;
    const proactive = started?.data.proactive === true || ev.data.proactive === true;
    const origin = turnOrigin(started ?? { data: ev.data });
    if (origin.imported || origin.fromTerminal || origin.control || ev.data.imported || ev.data.fromTerminal || end?.imported || end?.fromTerminal) return;

    // A turn started by a Feishu message owns its result receipt. This bypasses done=off, read
    // state, quiet hours and the ordinary digest so the answer always reaches the original message.
    const unifiedRoute = ev.turnId ? this.turnRoutes.get(ev.turnId) : undefined;
    if (end && unifiedRoute) {
      unifiedRoute.finishedAt = this.now();
      this.pruneRouteState();
      void this.deliverUnifiedTurnEnd(ev, end, unifiedRoute);
      return;
    }

    const settings = this.settings();
    if (!settings.enabled && !unifiedRoute) return;

    if (ev.type === 'approval.request' || ev.type === 'input.request') {
      const requestId = String(ev.data.approvalId ?? ev.data.inputId ?? '');
      const pending = this.waits.get(threadId) ?? new Set<string>();
      const already = pending.size > 0;
      pending.add(requestId);
      this.waits.set(threadId, pending);
      if (!settings.waiting && !unifiedRoute) return;
      const attention = attentionOf({
        waiting: true,
        waitingReason: ev.type === 'approval.request' ? 'approval' : ev.data.kind === 'plan' ? 'plan' : 'question',
        unread: false,
        status: 'running',
      });
      const kind = attention!.kind as 'approval' | 'question' | 'plan';
      const snoozed = this.store.getThread(threadId)?.snoozedUntil;
      if (snoozed && Date.parse(snoozed) > this.now() && !unifiedRoute) return;
      // Check supervised child muting before per-thread dedupe so every pending child request arms its own fallback.
      if (!unifiedRoute && this.manager.topicSupervision.shouldMuteRawPush(threadId, kind, ev)) return;
      if (already && !unifiedRoute) return;
      if (!unifiedRoute && this.manager.personal.supervision.shouldDeferRawPush(threadId, kind, ev)) return;
      if (unifiedRoute) {
        if (!requestId || !unifiedRoute.sentRequests.has(requestId)) {
          if (requestId) unifiedRoute.sentRequests.add(requestId);
          this.enqueueInteraction(kind, threadId, ev, requestId, unifiedRoute);
        }
      } else {
        this.enqueueInteraction(kind, threadId, ev, requestId);
      }
      return;
    }

    if (end?.outcome === 'error' && settings.failure && origin.initiator !== 'coordination') {
      if (this.manager.topicSupervision.shouldMuteRawPush(threadId, 'failure', ev)) return;
      if (this.manager.personal.supervision.shouldDeferRawPush(threadId, 'failure', ev)) return;
      this.enqueue('failure', threadId, `${threadId}:${ev.seq}`, undefined, undefined, end.message ?? '');
      return;
    }

    if (!proactive && end?.outcome === 'ok' && started?.data.review !== true && ev.data.quiet !== true && settings.scheduled && origin.initiator === 'schedule') {
      const snoozed = this.store.getThread(threadId)?.snoozedUntil;
      if (snoozed && Date.parse(snoozed) > this.now()) return;
      if (this.manager.topicSupervision.shouldMuteRawPush(threadId, 'scheduled', ev)) return;
      this.enqueue('scheduled', threadId, `${threadId}:${ev.seq}`);
      return;
    }

    if (ev.type === 'agent.notice' && settings.notice && !proactive) {
      const kind: PushKind = ev.data.confirmation ? 'confirmation' : 'notice';
      const snoozed = this.store.getThread(threadId)?.snoozedUntil;
      if (snoozed && Date.parse(snoozed) > this.now()) return;
      if (this.manager.topicSupervision.shouldMuteRawPush(threadId, kind, ev)) return;
      if (this.manager.personal.supervision.shouldDeferRawPush(threadId, kind, ev)) return;
      this.manager.topicSupervision.noteSupervisorPushed(threadId, ev.turnId);
      this.lastThreadPush.set(threadId, this.now());
      this.enqueue(kind, threadId, `${threadId}:${ev.seq}`, String(ev.data.text ?? ''));
      return;
    }

    // Long-turn / normal completion push (Persona AgentDone + 30-min digest window).
    if (
      end?.outcome === 'ok'
      && settings.done !== 'off'
      && !proactive
      && ev.data.quiet !== true
      && started?.data.review !== true
      && origin.initiator !== 'schedule'
      && origin.initiator !== 'coordination'
    ) {
      this.scheduleDoneCheck(threadId, ev, started);
    }
  }

  private scheduleDoneCheck(threadId: string, ev: StoredEvent, started?: StoredEvent): void {
    const settings = this.settings();
    const snoozed = this.store.getThread(threadId)?.snoozedUntil;
    if (snoozed && Date.parse(snoozed) > this.now()) return;
    if (this.manager.topicSupervision.shouldMuteRawPush(threadId, 'done', ev)) return;
    if (this.manager.personal.supervision.shouldDeferRawPush(threadId, 'notice', ev)) return;

    const tracked = this.turnStarts.get(threadId);
    const startMs = tracked && (!ev.turnId || !tracked.turnId || tracked.turnId === ev.turnId)
      ? tracked.at
      : (started?.ts ? Date.parse(started.ts) : this.now());
    const durationMs = Math.max(0, this.now() - startMs);
    if (settings.done === 'long' && durationMs < settings.longTurnSeconds * 1000) return;

    // Skip if agent.notice already paged the owner for this thread moments ago.
    const lastPush = this.lastThreadPush.get(threadId);
    if (lastPush !== undefined && this.now() - lastPush < 3 * 60_000) return;

    this.cancelDoneTimer(threadId);
    const delayMs = settings.doneDelaySeconds * 1000;
    const run = () => {
      this.doneTimers.delete(threadId);
      this.settleDone(threadId, ev.turnId, ev.seq, durationMs);
    };
    if (delayMs <= 0) {
      run();
      return;
    }
    const timer = setTimeout(run, delayMs);
    timer.unref?.();
    this.doneTimers.set(threadId, timer);
  }

  private cancelDoneTimer(threadId: string): void {
    const t = this.doneTimers.get(threadId);
    if (t) {
      clearTimeout(t);
      this.doneTimers.delete(threadId);
    }
  }

  private settleDone(threadId: string, turnId: string | null, seq: number, durationMs: number): void {
    if (this.stopped) return;
    const settings = this.settings();
    if (!settings.enabled || settings.done === 'off') return;
    const thread = this.store.getThread(threadId);
    if (!thread || thread.archivedAt || thread.status === 'running') return;
    // If the person already opened and read this thread on the web, suppress the push.
    if (!thread.unread) return;
    if (isQuietNow(settings.quietHours, new Date(this.now()))) return;
    if (this.manager.topicSupervision.isSupervisedBranch(threadId)) return;

    const now = this.now();
    const events = this.store.listEvents(threadId, 0, -1);
    const answer = turnAnswer(events, turnId, 12_000);
    const toolCount = turnToolCount(events, turnId);
    if (this.isNativeMode(settings)) {
      const baseUrl = this.effectiveBaseUrl(settings);
      const entry: DigestEntry = {
        threadId,
        threadTitle: thread.title || 'Calli',
        agent: thread.agent || 'Calli',
        durationMs,
        answer,
        openUrl: this.signedOwnerUrl(threadWebUrl(baseUrl, threadId), baseUrl),
        toolCount,
        atMs: now,
      };
      this.digestChain = this.digestChain
        .catch(() => undefined)
        .then(() => this.deliverAgentDoneNative(entry, `${threadId}:${seq}`, settings));
      return;
    }

    // CLI completion uses the same AgentDone card; drain removes callback-only controls.
    const key = `${threadId}:${seq}`;
    const record: PushRecord = { key, at: new Date(now).toISOString(), kind: 'done', threadId, title: thread.title || 'Calli', result: 'queued', reason: null };
    this.records.unshift(record);
    this.records.splice(20);
    if (!this.consumeHourlyBudget(now)) {
      record.result = 'dropped'; record.reason = 'hourly_rate_limit'; this.dropped++;
      return;
    }
    const time = this.formatTime(now);
    const doneBaseUrl = this.effectiveBaseUrl(settings);
    const openUrl = this.signedOwnerUrl(threadWebUrl(doneBaseUrl, threadId), doneBaseUrl);
    const decision = this.agentDoneDecision(settings, key, threadId, thread.title || 'Calli', answer);
    const card = buildAgentDoneCard({
      threadTitle: thread.title || 'Calli',
      agent: thread.agent || 'Calli',
      durationMs,
      time,
      nowMs: now,
      answer,
      openUrl,
      toolCount,
      privacyMode: settings.privacyMode,
      // lark-cli has no inbound WebSocket listener, so replying to the card cannot continue the thread.
      canReply: false,
      needsDecision: decision.needsDecision,
      decision: decision.controls,
    });
    this.queue.push({ record, body: card.fallback, card, settings });
    void this.drain();
  }

  // --- 30-Minute Agent Done Digest Window (Persona agent_digest.go) ---

  private async deliverAgentDoneNative(entry: DigestEntry, key: string, settings: PushSettings): Promise<void> {
    if (this.stopped) return;
    const now = this.now();
    const record: PushRecord = { key, at: new Date(now).toISOString(), kind: 'done', threadId: entry.threadId, title: entry.threadTitle, result: 'queued', reason: null };
    this.records.unshift(record);
    this.records.splice(20);
    if (!this.consumeHourlyBudget(now)) {
      record.result = 'dropped'; record.reason = 'hourly_rate_limit'; this.dropped++;
      return;
    }

    const client = this.ensureNativeClient(settings);
    if (!client || !settings.recipient) {
      record.result = 'failed'; record.reason = !client ? 'bot_not_ready' : 'recipient_missing';
      return;
    }

    const decision = this.agentDoneDecision(settings, key, entry.threadId, entry.threadTitle, entry.answer);
    const doneCard = () => buildAgentDoneCard({
      threadTitle: entry.threadTitle,
      agent: entry.agent,
      durationMs: entry.durationMs,
      time: this.formatTime(now),
      nowMs: now,
      answer: entry.answer,
      openUrl: entry.openUrl,
      toolCount: entry.toolCount,
      privacyMode: settings.privacyMode,
      canReply: true,
      needsDecision: decision.needsDecision,
      decision: decision.controls,
    });

    if (decision.needsDecision) {
      // This card owns durable action buttons. Never store its message id in the digest window:
      // a later ordinary completion must not replace it with a digest update.
      try {
        const sent = await this.sendCardWithFallback(client, settings.recipient, doneCard(), stableIdempotencyKey(`done:${key}`));
        if (sent.chatId) this.saveNativeMeta({ chatId: sent.chatId });
        if (sent.messageId) this.store.larkLink(sent.messageId, sent.chatId || null, entry.threadId, { appId: settings.appId });
        record.result = 'sent'; record.reason = null;
      } catch (err) {
        record.result = 'failed'; record.reason = this.errorReason(err);
      }
      return;
    }

    const d = this.digest;
    if (!d.openedAt || now - d.openedAt >= this.digestWindowMs()) {
      if (d.flushTimer) { clearTimeout(d.flushTimer); d.flushTimer = null; }
      d.openedAt = now;
      d.cardPostedAt = 0;
      d.total = 0;
      d.messageId = '';
      d.entries = [];
      d.dirty = false;
    }

    d.total++;
    d.dirty = true;
    if (d.entries.length < DIGEST_MAX_ENTRIES) {
      d.entries.push(entry);
    } else {
      d.entries.shift();
      d.entries.push(entry);
    }
    const windowOpened = d.openedAt;

    if (d.total === 1) {
      const card = doneCard();
      try {
        const sent = await this.sendCardWithFallback(client, settings.recipient, card, stableIdempotencyKey(`done:${key}`));
        d.messageId = sent.messageId;
        d.cardPostedAt = now;
        d.dirty = false;
        if (sent.chatId) this.saveNativeMeta({ chatId: sent.chatId });
        if (sent.messageId) this.store.larkLink(sent.messageId, sent.chatId || null, entry.threadId, { appId: settings.appId });
        record.result = 'sent'; record.reason = null;
        this.armDigestFlush(windowOpened, sent.messageId);
      } catch (err) {
        record.result = 'failed'; record.reason = this.errorReason(err);
      }
      return;
    }

    const digestCard = buildAgentDigestCard({
      entries: [...d.entries],
      total: d.total,
      privacyMode: settings.privacyMode,
      nowMs: now,
    });

    const mustPostFresh = !d.messageId || !d.cardPostedAt || now - d.cardPostedAt >= this.digestRenotifyMs();
    if (!mustPostFresh) {
      try {
        await client.updateCard(d.messageId, digestCard.json, this.abort.signal);
        this.store.larkMarkMulti(d.messageId, settings.appId);
        record.result = 'sent'; record.reason = null;
        this.armDigestFlush(windowOpened, d.messageId);
        return;
      } catch (err) {
        if (isRateLimited(err)) {
          record.result = 'failed'; record.reason = 'rate_limit';
          this.armDigestFlush(windowOpened, d.messageId);
          return;
        }
        if (isMessageGone(err)) {
          d.messageId = '';
          d.cardPostedAt = 0;
        }
      }
    }

    try {
      const sent = await this.sendCardWithFallback(client, settings.recipient, digestCard, stableIdempotencyKey(`digest:${key}:${d.total}`));
      d.messageId = sent.messageId;
      d.cardPostedAt = now;
      d.dirty = false;
      if (sent.messageId) {
        this.store.larkLink(sent.messageId, sent.chatId || null, d.entries[0]?.threadId ?? '', { appId: settings.appId, kind: 'multi' });
      }
      record.result = 'sent'; record.reason = null;
      this.armDigestFlush(windowOpened, sent.messageId);
    } catch (err) {
      record.result = 'failed'; record.reason = this.errorReason(err);
    }
  }

  private armDigestFlush(windowOpened: number, messageId: string): void {
    const d = this.digest;
    if (d.flushTimer) { clearTimeout(d.flushTimer); d.flushTimer = null; }
    if (!messageId || this.stopped) return;
    d.flushTimer = setTimeout(() => {
      d.flushTimer = null;
      this.digestChain = this.digestChain
        .catch(() => undefined)
        .then(() => this.flushDigest(windowOpened, messageId));
    }, this.digestRenotifyMs());
    d.flushTimer.unref?.();
  }

  private async flushDigest(windowOpened: number, messageId: string): Promise<void> {
    if (this.stopped) return;
    const d = this.digest;
    if (d.openedAt !== windowOpened || d.messageId !== messageId || !d.dirty || d.entries.length === 0) return;
    const settings = this.settings();
    if (!settings.enabled || !this.isNativeMode(settings)) return;
    if (isQuietNow(settings.quietHours, new Date(this.now()))) return;
    const client = this.ensureNativeClient(settings);
    if (!client || !settings.recipient) return;

    const card = buildAgentDigestCard({
      entries: [...d.entries],
      total: d.total,
      privacyMode: settings.privacyMode,
      nowMs: this.now(),
    });
    try {
      const sent = await this.sendCardWithFallback(
        client,
        settings.recipient,
        card,
        stableIdempotencyKey(`digest-flush:${windowOpened}:${d.total}`),
      );
      d.messageId = sent.messageId;
      d.cardPostedAt = this.now();
      d.dirty = false;
      if (sent.messageId) {
        this.store.larkLink(sent.messageId, sent.chatId || null, d.entries[0]?.threadId ?? '', { appId: settings.appId, kind: 'multi' });
      }
    } catch { /* silent best effort */ }
  }

  // --- Interaction Enqueue & Cross-Surface Grey Sync ---

  private enqueueInteraction(
    kind: 'approval' | 'question' | 'plan',
    threadId: string,
    ev: StoredEvent,
    requestId: string,
    route?: FeishuTurnRoute,
  ): void {
    const settings = this.settings();
    const now = this.now();
    const thread = this.store.getThread(threadId);
    const threadTitle = thread?.title ?? 'Calli';
    const agent = thread?.agent ?? 'Calli';
    const time = this.formatTime(now);
    const ownerP2p = route?.ownerP2p ?? true;
    const interactionBaseUrl = this.effectiveBaseUrl(settings);
    const openUrl = this.signedOwnerUrl(threadWebUrl(interactionBaseUrl, threadId), interactionBaseUrl, ownerP2p);

    const key = `${threadId}:${ev.seq}`;
    const record: PushRecord = { key, at: new Date(now).toISOString(), kind, threadId, title: threadTitle, result: 'queued', reason: null };
    this.records.unshift(record);
    this.records.splice(20);
    if (!this.consumeHourlyBudget(now)) {
      record.result = 'dropped'; record.reason = 'hourly_rate_limit'; this.dropped++;
      console.warn('[push] hourly_rate_limit');
      return;
    }

    let card: BuiltCard;
    let askedSummary = '';
    let nudgeTool = '';

    if (kind === 'approval') {
      const toolTitle = String(ev.data.title ?? '');
      const options = Array.isArray(ev.data.options) ? (ev.data.options as PermissionOption[]) : [];
      const toolCall = (ev.data.toolCall && typeof ev.data.toolCall === 'object' ? ev.data.toolCall : {}) as Record<string, unknown>;
      askedSummary = settings.privacyMode ? '' : toolTitle;
      nudgeTool = toolTitle;
      card = buildApprovalCard({
        approvalId: requestId,
        threadId,
        threadTitle,
        agent,
        time,
        toolTitle,
        options,
        toolCall,
        openUrl,
        privacyMode: settings.privacyMode,
      });
    } else {
      const req: UserInputRequest = {
        id: typeof ev.data.id === 'string' ? ev.data.id : undefined,
        title: String(ev.data.title ?? ''),
        kind: kind === 'plan' ? 'plan' : 'question',
        plan: typeof ev.data.plan === 'string' ? ev.data.plan : undefined,
        questions: Array.isArray(ev.data.questions) ? (ev.data.questions as UserInputRequest['questions']) : [],
        dispatch: ev.data.dispatch as UserInputRequest['dispatch'],
      };
      askedSummary = settings.privacyMode
        ? ''
        : (kind === 'plan' ? (req.plan ?? req.title) : (req.questions[0]?.question ?? req.title));
      card = buildInputCard({
        inputId: requestId,
        threadId,
        threadTitle,
        agent,
        time,
        request: req,
        openUrl,
        privacyMode: settings.privacyMode,
      });
    }

    const body = [
      `[Calli] ${labels[kind]} · ${threadTitle}`,
      `${agent} · ${time}`,
      ...(openUrl ? [`打开：${openUrl}`] : []),
    ].join('\n');

    this.queue.push({
      record,
      body,
      card,
      settings,
      openCardMeta: requestId
        ? {
            requestId,
            kind,
            threadId,
            turnId: ev.turnId,
            threadTitle,
            askedSummary: clipRunes(oneLine(redactSensitive(askedSummary)), 120),
            ...(nudgeTool ? { nudgeTool: clipRunes(oneLine(nudgeTool), 60) } : {}),
            createdAt: now,
          }
        : undefined,
    });
    if (route) {
      this.queue[this.queue.length - 1]!.replyTo = {
        messageId: route.messageId, chatId: route.chatId, inThread: route.inThread, ownerP2p: route.ownerP2p,
      };
    }
    void this.drain();
  }

  private async onInteractionResolved(requestId: string, ev: StoredEvent): Promise<void> {
    this.resolvedIds.add(requestId);
    if (this.resolvedIds.size > 200) this.resolvedIds.delete(this.resolvedIds.values().next().value!);
    const inline = this.inlineResolved.delete(requestId);
    const card = this.openCards.get(requestId);
    if (!card) return;
    this.openCards.delete(requestId);
    this.saveOpenCards();
    if (inline || !card.messageId) return;

    const s = this.settings();
    if (!this.isNativeMode(s)) return;
    const client = this.ensureNativeClient(s);
    if (!client) return;

    const answeredBy = ev.data.answeredBy as { kind?: string } | undefined;
    const decision = ev.data.decision as { cancelled?: boolean; optionId?: string } | undefined;
    const answer = ev.data.answer as { cancelled?: boolean } | undefined;
    let outcome = '已在网页端处理';
    if (answeredBy?.kind === 'supervisor') outcome = '已由主对话代处理';
    else if (answeredBy?.kind === 'readonly_gate') outcome = '已由只读规则自动处理';
    else if (decision?.cancelled || answer?.cancelled || ev.data.reason === 'ended') outcome = '已结束';

    const resolvedBaseUrl = this.effectiveBaseUrl(s);
    const grey = buildResolvedCard({
      threadTitle: card.threadTitle,
      kindLabel: card.kind === 'approval' ? '审批' : card.kind === 'plan' ? '计划' : '提问',
      askedSummary: s.privacyMode ? '' : card.askedSummary,
      outcome,
      openUrl: this.signedOwnerUrl(
        threadWebUrl(resolvedBaseUrl, card.threadId), resolvedBaseUrl, card.ownerP2p === true,
      ),
    });
    try {
      await client.updateCard(card.messageId, grey.json, this.abort.signal);
    } catch { /* best effort */ }
  }

  // --- General Enqueue & Drain ---

  private enqueue(
    kind: PushKind,
    threadId: string | null,
    key: string,
    notice?: string,
    brief?: PersonalBrief,
    errorMessage?: string,
  ): PushRecord {
    const settings = this.settings(), now = this.now();
    const thread = threadId ? this.store.getThread(threadId) : null;
    const record: PushRecord = {
      key,
      at: new Date(now).toISOString(),
      kind,
      threadId,
      title: brief?.title ?? thread?.title ?? 'Calli',
      result: 'queued',
      reason: null,
    };
    this.records.unshift(record);
    this.records.splice(20);
    for (const [id, at] of this.notices) if (now - at >= 60_000) this.notices.delete(id);
    this.hourly = this.hourly.filter((t) => now - t < 3_600_000);
    const last = threadId ? this.notices.get(threadId) : undefined;
    const reason = kind === 'notice' && last !== undefined && now - last < 60_000
      ? 'notice_rate_limit'
      : this.hourly.length >= 30
        ? 'hourly_rate_limit'
        : null;
    if (reason) {
      record.result = 'dropped'; record.reason = reason; this.dropped++;
      console.warn(`[push] ${reason}`);
      return record;
    }
    this.hourly.push(now);
    if (kind === 'notice' && threadId) this.notices.set(threadId, now);

    const time = this.formatTime(now);
    const enqueueBaseUrl = this.effectiveBaseUrl(settings);
    const openUrl = this.signedOwnerUrl(
      brief ? deskWebUrl(enqueueBaseUrl) : threadWebUrl(enqueueBaseUrl, threadId),
      enqueueBaseUrl,
    );
    const body = brief
      ? [`[Calli] ${brief.title}`, brief.text, ...(openUrl ? [`打开：${openUrl}`] : [])].join('\n')
      : [
          `[Calli] ${labels[kind]} · ${record.title}`,
          `${thread?.agent ?? 'Calli'} · ${time}`,
          ...(notice !== undefined ? [`来自 agent：${notice}`] : []),
          ...(openUrl && threadId ? [`打开：${openUrl}`] : []),
        ].join('\n');

    let card: BuiltCard;
    if (kind === 'test') {
      card = buildTestCard({ time, nowMs: now, openUrl, botName: this.nativeMeta().botName });
    } else if (kind === 'failure') {
      card = buildFailureCard({
        threadTitle: record.title,
        agent: thread?.agent ?? 'Calli',
        time,
        nowMs: now,
        errorMessage: errorMessage ?? '',
        openUrl,
        privacyMode: settings.privacyMode,
      });
    } else if (brief) {
      card = buildBriefCard({
        kind: kind === 'evening' ? 'evening' : 'morning',
        title: brief.title,
        lines: brief.lines,
        text: brief.text,
        time,
        nowMs: now,
        openUrl,
      });
    } else {
      card = buildNoticeCard({
        title: record.title,
        tagLabel: labels[kind],
        subtitle: thread?.agent ?? 'Calli',
        body: notice !== undefined ? `来自 agent：${notice}` : `${labels[kind]}。`,
        openUrl,
        nowMs: now,
        urgent: kind === 'confirmation',
      });
    }

    this.queue.push({
      record,
      body,
      card,
      settings,
      ...(brief ? { briefText: `${brief.title}\n${brief.text}` } : {}),
    });
    void this.drain();
    return record;
  }

  private async sendCardWithFallback(
    client: LarkClient,
    recipient: string,
    card: BuiltCard,
    idempotencyKey: string,
  ): Promise<{ messageId: string; chatId: string }> {
    try {
      const sent = await client.sendMessage('open_id', recipient, 'interactive', card.json, idempotencyKey, this.abort.signal);
      this.rememberP2pChat(sent.chatId);
      return sent;
    } catch (err) {
      if (isCardRefused(err)) {
        const sent = await client.sendMessage(
          'open_id',
          recipient,
          'text',
          JSON.stringify({ text: card.fallback }),
          stableIdempotencyKey(`fb:${idempotencyKey}`),
          this.abort.signal,
        );
        this.rememberP2pChat(sent.chatId);
        return sent;
      }
      throw err;
    }
  }

  private async sendCardReplyWithFallback(
    client: LarkClient,
    messageId: string,
    card: BuiltCard,
    idempotencyKey: string,
    inThread: boolean,
  ): Promise<{ messageId: string; chatId: string }> {
    try {
      return await client.replyMessage(messageId, 'interactive', card.json, idempotencyKey, inThread, this.abort.signal);
    } catch (err) {
      if (isCardRefused(err)) {
        return await client.replyMessage(
          messageId,
          'text',
          JSON.stringify({ text: card.fallback }),
          stableIdempotencyKey(`fb:${idempotencyKey}`),
          inThread,
          this.abort.signal,
        );
      }
      throw err;
    }
  }

  private async handleConfirmedReplyAction(
    parsed: ParsedCardAction,
    s: PushSettings,
    kind: string,
    draftId: string,
  ): Promise<CardCallbackResponse> {
    if (!draftId) return { toast: { type: 'info', content: '确认请求已过期' } };
    const ownerP2p = this.knownOwnerP2pChat(parsed.chatId);
    const existing = this.confirmedReplies.get(draftId, s.appId);
    if (!existing) return { toast: { type: 'info', content: '草稿已过期，请重新发起调研' } };
    if (existing.card_message_id && parsed.messageId && existing.card_message_id !== parsed.messageId) {
      return { toast: { type: 'warning', content: '确认卡片与草稿不匹配' } };
    }

    if (kind === 'cr_cancel') {
      if (existing.status === 'pending' || existing.status === 'failed') {
        const cancelled = this.confirmedReplies.cancel(draftId, s.appId);
        if (cancelled) {
          return { toast: { type: 'success', content: '已取消回发' }, card: { type: 'raw', data: this.confirmedStatusCard(cancelled, s, ownerP2p).raw } };
        }
      }
      const current = this.confirmedReplies.get(draftId, s.appId) ?? existing;
      const already = current.status === 'cancelled';
      return {
        toast: { type: already ? 'info' : 'warning', content: already ? '已经取消回发' : '当前状态不能取消' },
        card: { type: 'raw', data: this.confirmedStatusCard(current, s, ownerP2p).raw },
      };
    }

    if (existing.status !== 'pending' && existing.status !== 'failed') {
      const content = existing.status === 'sent' ? '已经回复过原群，不会重复发送'
        : existing.status === 'uncertain' ? '结果不确定，草稿已锁定，请先核查原群'
          : existing.status === 'cancelled' ? '已取消回发' : '正在处理，请勿重复点击';
      return { toast: { type: 'info', content }, card: { type: 'raw', data: this.confirmedStatusCard(existing, s, ownerP2p).raw } };
    }
    if (parsed.value.rev && parsed.value.rev !== existing.text_hash) {
      return {
        toast: { type: 'warning', content: '正文已更新，请核对新卡片后再确认' },
        card: { type: 'raw', data: this.confirmedStatusCard(existing, s, ownerP2p).raw },
      };
    }

    // The compare-and-swap happens before any await. Concurrent callbacks therefore have exactly
    // one winner, even when Feishu retries the same action several times.
    const claimed = this.confirmedReplies.claim(draftId, s.appId, parsed.value.rev || undefined);
    if (!claimed) {
      const current = this.confirmedReplies.get(draftId, s.appId) ?? existing;
      return {
        toast: { type: 'info', content: '正文或状态已变化，请核对当前卡片' },
        card: { type: 'raw', data: this.confirmedStatusCard(current, s, ownerP2p).raw },
      };
    }
    if (parsed.messageId) this.confirmedReplies.attachCardMessage(draftId, s.appId, parsed.messageId);
    const cardMessageId = claimed.card_message_id || parsed.messageId;
    const task = this.runConfirmedReply(claimed, s, cardMessageId, ownerP2p);
    const tracked = task.finally(() => {
      if (this.confirmedReplyTasks.get(draftId) === tracked) this.confirmedReplyTasks.delete(draftId);
    });
    this.confirmedReplyTasks.set(draftId, tracked);
    return {
      toast: { type: 'success', content: '已确认，正在以你的身份回发' },
      card: { type: 'raw', data: this.confirmedStatusCard(claimed, s, ownerP2p).raw },
    };
  }

  private async runConfirmedReply(row: ConfirmedReplyRecord, s: PushSettings, messageId: string, ownerP2p: boolean): Promise<void> {
    try {
      await this.confirmedReplies.execute(row);
    } catch {
      this.confirmedReplies.markUncertain(row.draft_id, row.app_id, 'invalid_response');
    }
    const current = this.confirmedReplies.get(row.draft_id, row.app_id);
    if (!current || !messageId || !this.isNativeMode(s)) return;
    const client = this.ensureNativeClient(s);
    if (!client) return;
    try {
      await client.updateCard(messageId, this.confirmedStatusCard(current, s, ownerP2p).json, this.abort.signal);
    } catch {
      // The durable status and audit API remain correct even when Feishu card refresh fails.
    }
  }

  /**
   * Final receipt for a Feishu-started turn. This is deliberately independent of the ordinary
   * completion gates: an explicit human message always gets one answer under that same message.
   */
  private async deliverUnifiedTurnEnd(
    ev: StoredEvent,
    end: NonNullable<ReturnType<typeof turnOutcome>>,
    route: FeishuTurnRoute,
  ): Promise<void> {
    if (route.finalSent || this.stopped) return;
    route.finalSent = true;
    const settings = this.settings();
    const client = this.ensureNativeClient(settings);
    if (!client) { route.finalSent = false; return; }
    const thread = this.store.getThread(route.threadId);
    const now = this.now();
    const started = ev.turnId
      ? this.store.listEventsOfType(route.threadId, 'turn.started').find(e => e.turnId === ev.turnId)
      : undefined;
    const startMs = started?.ts ? Date.parse(started.ts) : route.createdAt;
    const durationMs = Math.max(0, now - (Number.isFinite(startMs) ? startMs : route.createdAt));
    const turnBaseUrl = this.effectiveBaseUrl(settings);
    const openUrl = this.signedOwnerUrl(threadWebUrl(turnBaseUrl, route.threadId), turnBaseUrl, route.ownerP2p);
    const title = thread?.title || 'Calli';
    const agent = thread?.agent || 'Calli';
    const key = `feishu-turn:${ev.turnId ?? route.routeId}:${ev.seq}`;
    let card: BuiltCard;
    let kind: PushKind = 'done';
    if (end.outcome === 'ok') {
      const events = this.store.listEvents(route.threadId, 0, -1);
      const answer = turnAnswer(events, ev.turnId, 12_000) || '（没有文字回答）';
      const decision = this.agentDoneDecision(settings, key, route.threadId, title, answer);
      card = buildAgentDoneCard({
        threadTitle: title,
        agent,
        durationMs,
        time: this.formatTime(now),
        nowMs: now,
        answer,
        openUrl,
        toolCount: turnToolCount(events, ev.turnId),
        privacyMode: settings.privacyMode,
        canReply: true,
        needsDecision: decision.needsDecision,
        decision: decision.controls,
      });
    } else if (end.outcome === 'cancelled') {
      kind = 'confirmation';
      card = buildNoticeCard({
        title,
        tagLabel: '已停止',
        subtitle: agent,
        body: '这一轮已停止。可以直接回复这条消息继续。',
        openUrl,
        nowMs: now,
      });
    } else {
      kind = 'failure';
      card = buildFailureCard({
        threadTitle: title,
        agent,
        time: this.formatTime(now),
        nowMs: now,
        errorMessage: end.message ? String(end.message).slice(0, 500) : '',
        openUrl,
        privacyMode: settings.privacyMode,
      });
    }

    const record: PushRecord = {
      key, at: new Date(now).toISOString(), kind, threadId: route.threadId,
      title, result: 'queued', reason: null,
    };
    this.records.unshift(record);
    this.records.splice(20);

    const idem = stableIdempotencyKey(key);
    for (let attempt = 0; attempt < 3 && !this.stopped; attempt++) {
      try {
        const sent = await this.sendCardReplyWithFallback(client, route.messageId, card, idem, route.inThread);
        const chatId = sent.chatId || route.chatId;
        if (chatId) this.saveNativeMeta({ chatId });
        if (sent.messageId) {
          this.store.larkLink(sent.messageId, chatId || null, route.threadId, { appId: route.appId });
        }
        record.result = 'sent'; record.reason = null;
        this.lastThreadPush.set(route.threadId, now);
        void client.react(route.messageId, 'DONE', this.abort.signal).catch(() => undefined);
        return;
      } catch (err) {
        record.result = attempt === 2 ? 'failed' : 'queued';
        record.reason = this.errorReason(err);
        if (attempt < 2) await this.waitRetry(attempt);
      }
    }
    route.finalSent = false;
  }

  /** Detailed failures stay in the local daemon log; Feishu gets a stable, generic message. */
  private logTurnFailure(context: string, err: unknown): void {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`[lark] ${context}: ${redactSensitive(detail).slice(0, 500)}`);
  }

  private safeFailureBody(): string {
    return '请稍后重试，或回到 Calli 查看当前状态。';
  }

  private safeActionToast(): CardCallbackResponse {
    return { toast: { type: 'error', content: '操作未完成，请稍后重试或到 Calli 查看' } };
  }

  private errorReason(err: unknown): string {
    if (err instanceof LarkApiError) {
      if (isRateLimited(err)) return 'rate_limit';
      return `api_${err.code || err.httpStatus}`;
    }
    const msg = err instanceof Error ? err.message : 'send_failed';
    if (msg === 'timeout' || msg === 'cli_missing' || msg === 'cli_failed' || msg === 'bot_not_ready' || msg === 'recipient_missing') {
      return msg;
    }
    return 'send_failed';
  }

  private async drain(): Promise<void> {
    if (this.working || this.stopped) return;
    this.working = true;
    try {
      while (this.queue.length && !this.stopped) {
        const item = this.queue.shift()!;
        const { record, body, card, settings, briefText, openCardMeta, replyTo, confirmedDraftId } = item;

        if (this.isNativeMode(settings)) {
          if (openCardMeta && this.resolvedIds.has(openCardMeta.requestId)) {
            record.result = 'dropped';
            record.reason = 'already_resolved';
            continue;
          }
          const client = this.ensureNativeClient(settings);
          const recipient = settings.recipient;
          if (!client || (!recipient && !replyTo)) {
            record.result = 'failed';
            record.reason = !client ? 'bot_not_ready' : 'recipient_missing';
            continue;
          }
          const idem = stableIdempotencyKey(record.key);
          for (let attempt = 0; attempt < 3 && !this.stopped; attempt++) {
            try {
              const sent = card
                ? replyTo
                  ? await this.sendCardReplyWithFallback(client, replyTo.messageId, card, idem, replyTo.inThread)
                  : await this.sendCardWithFallback(client, recipient, card, idem)
                : replyTo
                  ? await client.replyMessage(replyTo.messageId, 'text', JSON.stringify({ text: body }), idem, replyTo.inThread, this.abort.signal)
                  : await client.sendMessage('open_id', recipient, 'text', JSON.stringify({ text: body }), idem, this.abort.signal);
              const chatId = sent.chatId || replyTo?.chatId || '';
              if (chatId) this.saveNativeMeta({ chatId });
              if (sent.messageId && record.threadId) {
                this.store.larkLink(sent.messageId, chatId || null, record.threadId, { appId: settings.appId });
              }
              if (sent.messageId && confirmedDraftId) {
                this.confirmedReplies.attachCardMessage(confirmedDraftId, settings.appId, sent.messageId);
              }
              if (openCardMeta && sent.messageId) {
                const ownerP2p = replyTo?.ownerP2p ?? true;
                if (this.resolvedIds.has(openCardMeta.requestId)) {
                  const immediateBaseUrl = this.effectiveBaseUrl(settings);
                  const grey = buildResolvedCard({
                    threadTitle: openCardMeta.threadTitle,
                    kindLabel: openCardMeta.kind === 'approval' ? '审批' : openCardMeta.kind === 'plan' ? '计划' : '提问',
                    askedSummary: settings.privacyMode ? '' : openCardMeta.askedSummary,
                    outcome: '已处理',
                    openUrl: this.signedOwnerUrl(
                      threadWebUrl(immediateBaseUrl, openCardMeta.threadId), immediateBaseUrl, ownerP2p,
                    ),
                  });
                  await client.updateCard(sent.messageId, grey.json, this.abort.signal).catch(() => undefined);
                } else {
                  this.recordOpenCard({ ...openCardMeta, messageId: sent.messageId, chatId, ownerP2p });
                }
              }
              if (briefText !== undefined && (record.kind === 'morning' || record.kind === 'evening')) {
                const last = this.store.hubSetting<Partial<Record<BriefKind, LastPersonalBrief>>>(LAST_BRIEF_KEY, {});
                this.store.saveHubSetting(LAST_BRIEF_KEY, { ...last, [record.kind]: { text: briefText, sentAt: new Date(this.now()).toISOString() } });
              }
              record.result = 'sent'; record.reason = null;
              break;
            } catch (e) {
              record.result = attempt === 2 ? 'failed' : 'queued';
              record.reason = this.errorReason(e);
              if (attempt < 2) await this.waitRetry(attempt);
            }
          }
          continue;
        }

        // Legacy lark-cli path: the same Card 2.0 JSON over stdin, with a Markdown fallback.
        const identity = await this.cliIdentity();
        const recipient = settings.recipient || identity.recipient;
        if (!identity.botReady || !recipient) {
          record.result = 'failed'; record.reason = identity.reason ?? 'recipient_missing';
          continue;
        }
        const idem = stableIdempotencyKey(record.key);
        let markdownOnly = !card;
        for (let attempt = 0; attempt < 3 && !this.stopped; attempt++) {
          try {
            let output = '';
            if (!markdownOnly && card) {
              const cliCard = toCliCard(card);
              const args = [
                'im', '+messages-send', '--as', 'bot', '--user-id', recipient,
                '--msg-type', 'interactive', '--content', '-', '--idempotency-key', idem,
              ];
              try {
                output = await this.runCli(args, cliCard.json);
              } catch (cardError) {
                markdownOnly = true;
                if (!card.fallback) throw cardError;
                output = await this.runCli([
                  'im', '+messages-send', '--as', 'bot', '--user-id', recipient,
                  '--markdown', '-', '--idempotency-key', idem,
                ], body || card.fallback);
              }
            } else {
              output = await this.runCli([
                'im', '+messages-send', '--as', 'bot', '--user-id', recipient,
                '--markdown', '-', '--idempotency-key', idem,
              ], body || card?.fallback || '');
            }
            const sentId = extractSentMessageId(output);
            if (sentId && record.threadId) this.store.larkLink(sentId, null, record.threadId);
            if (briefText !== undefined && (record.kind === 'morning' || record.kind === 'evening')) {
              const last = this.store.hubSetting<Partial<Record<BriefKind, LastPersonalBrief>>>(LAST_BRIEF_KEY, {});
              this.store.saveHubSetting(LAST_BRIEF_KEY, { ...last, [record.kind]: { text: briefText, sentAt: new Date(this.now()).toISOString() } });
            }
            record.result = 'sent'; record.reason = null;
            break;
          } catch (e) {
            record.result = attempt === 2 ? 'failed' : 'queued'; record.reason = (e as Error).message;
            if (attempt < 2) await this.waitRetry(attempt);
          }
        }
      }
    } finally {
      this.working = false;
    }
  }

  private waitRetry(attempt: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.abort.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, (this.options.retryMs ?? 1000) * (attempt + 1));
      timer.unref?.();
      if (this.stopped) done();
      else this.abort.signal.addEventListener('abort', done, { once: true });
    });
  }

  // --- Interactive Card Callbacks (3s inline response over WebSocket) ---

  // --- Persisted one-click decisions (Proactive / SuperAgent / needs-you AgentDone) ---

  private async handleCardDecisionAction(
    parsed: ParsedCardAction,
    settings: PushSettings,
    decisionId: string,
  ): Promise<CardCallbackResponse> {
    const choice = String(parsed.value.choice ?? parsed.value.opt ?? 'ok').slice(0, 64);
    const existing = this.store.getLarkCardDecision(decisionId, settings.appId);
    if (!existing) return { toast: { type: 'info', content: '卡片已过期，请到 Calli 处理' } };
    if (existing.status === 'allowed' || existing.status === 'cancelled') {
      const card = this.resolvedDecisionCard(existing, settings, this.knownOwnerP2pChat(parsed.chatId));
      return {
        toast: {
          type: 'info',
          content: existing.result === DECISION_TARGET_MISSING ? '该决策已失效' : '已处理过，不会重复执行',
        },
        card: { type: 'raw', data: card.raw },
      };
    }
    if (existing.status === 'executing') {
      return { toast: { type: 'info', content: '正在执行，不会重复启动' } };
    }

    const claim = this.store.claimLarkCardDecision(decisionId, settings.appId, choice, this.now());
    if (claim.outcome === 'missing') {
      return { toast: { type: 'info', content: '卡片已过期，请到 Calli 处理' } };
    }
    if (claim.outcome === 'already') {
      if (claim.row.status === 'allowed' || claim.row.status === 'cancelled') {
        const card = this.resolvedDecisionCard(claim.row, settings, this.knownOwnerP2pChat(parsed.chatId));
        return {
          toast: {
            type: 'info',
            content: claim.row.result === DECISION_TARGET_MISSING ? '该决策已失效' : '已处理过，不会重复执行',
          },
          card: { type: 'raw', data: card.raw },
        };
      }
      return { toast: { type: 'info', content: '正在执行，不会重复启动' } };
    }

    let result: { status: 'allowed' | 'cancelled'; note: string; toast?: string };
    try {
      result = await this.executeCardDecision(claim.row, choice);
    } catch (err) {
      if (err instanceof PermanentDecisionTargetError) {
        let row: LarkCardDecision | null = null;
        try {
          row = this.store.completeLarkCardDecision(
            decisionId, settings.appId, 'cancelled', DECISION_TARGET_MISSING, this.now(),
          );
        } catch (completionErr) {
          this.logTurnFailure('missing decision target completion failed', completionErr);
        }
        if (row && row.status === 'cancelled') {
          const card = this.resolvedDecisionCard(row, settings, this.knownOwnerP2pChat(parsed.chatId));
          void this.patchDecisionCard(parsed.messageId, card, settings);
          return {
            toast: { type: 'info', content: '目标已不存在，该决策已失效' },
            card: { type: 'raw', data: card.raw },
          };
        }
        return { toast: { type: 'info', content: '目标已不存在，该决策已失效' } };
      }
      // No side effect succeeded for ordinary launch failures, so a retry is safe.
      this.store.releaseLarkCardDecision(decisionId, settings.appId, this.now());
      this.logTurnFailure('card decision action failed', err);
      return { toast: { type: 'error', content: '启动失败，请重试；卡片尚未标记为已允许' } };
    }

    // The turn/dismiss side effect has succeeded. Never roll back to pending here: a database or
    // rendering failure after this point could otherwise start the same action a second time.
    try {
      const row = this.store.completeLarkCardDecision(
        decisionId, settings.appId, result.status, result.note, this.now(),
      );
      if (!row || row.status === 'executing') throw new Error('decision completion was not persisted');
      const card = this.resolvedDecisionCard(row, settings, this.knownOwnerP2pChat(parsed.chatId));
      // The callback response updates the card inline. This second best-effort patch covers the
      // case where execution exceeded Feishu's 2.8s callback window and the ack had already timed out.
      void this.patchDecisionCard(parsed.messageId, card, settings);
      return {
        toast: {
          type: result.status === 'cancelled' || result.toast ? 'info' : 'success',
          content: result.toast
            ?? (result.status === 'cancelled' ? '已取消，未启动执行' : `已允许，${result.note}`),
        },
        card: { type: 'raw', data: card.raw },
      };
    } catch (err) {
      this.logTurnFailure('card decision completion failed after side effect', err);
      return { toast: { type: 'info', content: '操作已执行，但卡片状态刷新失败；请勿重复点击' } };
    }
  }

  private async executeCardDecision(
    row: LarkCardDecision,
    choice: string,
  ): Promise<{ status: 'allowed' | 'cancelled'; note: string; toast?: string }> {
    if (row.kind === 'proactive') {
      return this.executeProactiveDecision(row, choice);
    }
    if (choice === 'cancel') return { status: 'cancelled', note: '未启动执行' };

    const threadId = row.targetId;
    const thread = this.store.getThread(threadId);
    if (!thread) throw new PermanentDecisionTargetError('decision target thread is missing');
    if (thread.archivedAt) await this.manager.updateThread(threadId, { archived: false });
    const storedInstruction = row.payload.instruction;
    const instruction = typeof storedInstruction === 'string' && storedInstruction.trim()
      ? storedInstruction
      : '已确认，请继续推进。';
    const result = await this.manager.startTurn(threadId, {
      text: instruction,
      fromUser: true,
      human: true,
      queue: true,
    });
    return {
      status: 'allowed',
      note: 'queued' in result && result.queued ? '已排队等待运行' : '已开始运行',
    };
  }

  private async executeProactiveDecision(
    row: LarkCardDecision,
    choice: string,
  ): Promise<{ status: 'allowed' | 'cancelled'; note: string; toast?: string }> {
    const proactive = this.manager.personal.proactive;
    const run = proactive.runs().find((candidate) => candidate.id === row.targetId);
    if (!run) throw new PermanentDecisionTargetError('proactive run is missing');
    const active = run.status === 'asking' || run.status === 'waiting';

    if (choice === 'cancel') {
      if (active) {
        await proactive.dismiss(run.id);
        return { status: 'cancelled', note: '未启动执行' };
      }
      if (run.status === 'discarded') return { status: 'cancelled', note: '未启动执行' };
      if (['answered', 'continued', 'closed'].includes(run.status)) {
        return { status: 'cancelled', note: DECISION_HANDLED_ELSEWHERE, toast: DECISION_HANDLED_ELSEWHERE };
      }
      return { status: 'cancelled', note: DECISION_ENDED, toast: DECISION_ENDED };
    }

    if (!active) {
      if (['answered', 'continued', 'closed'].includes(run.status)) {
        return { status: 'allowed', note: DECISION_HANDLED_ELSEWHERE, toast: DECISION_HANDLED_ELSEWHERE };
      }
      return { status: 'cancelled', note: DECISION_ENDED, toast: DECISION_ENDED };
    }

    const options = this.cardDecisionOptions(row);
    let answer = choice;
    if (choice === 'ok') answer = options[0]?.id ?? run.brief?.recommendedId ?? '按推荐方案继续推进';
    else if (!options.some((option) => option.id === answer)) {
      const index = Number(choice);
      if (Number.isInteger(index) && index >= 0 && index < options.length) answer = options[index]!.id;
      else throw new Error('invalid proactive option');
    }
    await proactive.answer(run.id, answer);
    return { status: 'allowed', note: '已开始运行' };
  }

  private async patchDecisionCard(messageId: string, card: BuiltCard, settings: PushSettings): Promise<void> {
    if (!messageId || !this.isNativeMode(settings) || this.stopped) return;
    try {
      const client = this.ensureNativeClient(settings);
      if (client) await client.updateCard(messageId, card.json, this.abort.signal);
    } catch {
      // The durable decision and the inline callback response are authoritative; a failed patch
      // can be repaired by the next idempotent click.
    }
  }

  private async handleWsCardAction(payload: Record<string, unknown>): Promise<CardCallbackResponse | null> {
    const parsed = parseCardAction(payload);
    if (!parsed) return { toast: { type: 'info', content: '卡片已过期' } };
    // Feishu carries an overflow entry's own value in action.option as a query string.
    if (parsed.value._menu === '1' && parsed.option) {
      for (const [key, value] of new URLSearchParams(parsed.option)) parsed.value[key] = value;
    }

    const s = this.settings();
    const kind = parsed.value.a;
    const id = parsed.value.id ?? '';

    // This is a separate human-intent gate, not an approval/input action. Only the exact bound
    // recipient may click it; the legacy second owner identity is deliberately not accepted.
    if (kind === 'cr_confirm' || kind === 'cr_cancel') {
      if (!s.recipient || parsed.operatorOpenId !== s.recipient) {
        return { toast: { type: 'warning', content: '仅绑定主人本人可执行此操作' } };
      }
      return this.handleConfirmedReplyAction(parsed, s, kind, id);
    }

    if (!this.authorizedOwners(s).has(parsed.operatorOpenId)) {
      return { toast: { type: 'warning', content: '仅绑定主人可操作此卡片' } };
    }

    if (!id) return { toast: { type: 'info', content: '卡片已过期' } };

    if (kind === 'cd') {
      return this.handleCardDecisionAction(parsed, s, id);
    }

    const openCard = this.openCards.get(id);
    const threadId = openCard?.threadId ?? (kind === 'resume' ? id : null);
    const threadTitle = openCard?.threadTitle ?? (threadId ? this.store.getThread(threadId)?.title : null) ?? 'Calli';
    const callbackBaseUrl = this.effectiveBaseUrl(s);
    const openUrl = this.signedOwnerUrl(
      threadWebUrl(callbackBaseUrl, threadId), callbackBaseUrl, this.knownOwnerP2pChat(parsed.chatId),
    );

    const greyResponse = (toastType: 'success' | 'info', toastText: string, kindLabel: string, outcome: string): CardCallbackResponse => {
      const card = buildResolvedCard({
        threadTitle,
        kindLabel,
        askedSummary: s.privacyMode ? '' : (openCard?.askedSummary ?? ''),
        outcome,
        openUrl,
      });
      return { toast: { type: toastType, content: toastText }, card: { type: 'raw', data: card.raw } };
    };

    if (kind === 'resume') {
      if (!threadId) return { toast: { type: 'error', content: '线程已过期' } };
      const thread = this.store.getThread(threadId);
      if (!thread) return { toast: { type: 'error', content: '原线程已删除' } };
      const messageId = parsed.value.mid ?? '';
      if (!messageId) {
        // Very old cards without a pending payload can still restore the thread once.
        try {
          await this.manager.updateThread(threadId, { archived: false });
        } catch (err) {
          this.logTurnFailure('resume without pending payload failed', err);
          return this.safeActionToast();
        }
        return greyResponse('success', '已恢复', '线程', '已恢复');
      }

      const claim = this.store.claimLarkPending(messageId, s.appId);
      if (claim.outcome === 'missing') {
        return greyResponse('info', '恢复请求已过期，请重新发送消息', '线程', '请重新发送这条消息');
      }
      if (claim.outcome === 'already') {
        const done = claim.status === 'done';
        return greyResponse(
          'info',
          done ? '已经处理过了' : '正在继续处理，请勿重复点击',
          '线程',
          done ? '已恢复，消息已投递' : '正在继续处理',
        );
      }
      const pending = claim.pending;
      if (pending.threadId !== threadId) {
        this.store.releaseLarkPending(messageId, s.appId);
        return { toast: { type: 'error', content: '恢复请求与线程不匹配' } };
      }

      try {
        await this.manager.updateThread(threadId, { archived: false });
      } catch (err) {
        this.store.releaseLarkPending(messageId, s.appId);
        this.logTurnFailure('resume unarchive failed', err);
        return this.safeActionToast();
      }

      const pendingMsg: ParsedDmMessage = {
        messageId: pending.messageId,
        chatId: pending.chatId,
        chatType: pending.replyInThread ? 'group' : 'p2p',
        threadId: pending.replyInThread ? 'pending-topic' : null,
        senderOpenId: pending.senderOpenId,
        parentId: null,
        rootId: null,
        messageType: 'text',
        text: pending.text,
      };
      const route = this.createRoute(pendingMsg, threadId);
      route.inThread = pending.replyInThread;
      void this.launchRoute(route, pending.text)
        .then(() => this.store.completeLarkPending(pending.messageId, s.appId))
        .catch(async (err) => {
          this.dropRoute(route);
          this.store.releaseLarkPending(pending.messageId, s.appId);
          this.logTurnFailure('resume turn start failed', err);
          await this.replySystemCard(pendingMsg, '没能继续该线程', this.safeFailureBody(), { key: 'resume-error', tone: 'warning', threadId });
        });
      return greyResponse('success', '已恢复，正在继续', '线程', '已恢复，正在继续处理');
    }

    if (kind === 'ap') {
      const optionId = parsed.value.opt ?? '';
      const optionName = parsed.value.name || optionId || '已处理';
      if (!optionId) return { toast: { type: 'error', content: '缺少选项标识' } };

      this.inlineResolved.add(id);
      try {
        const ok = this.manager.resolveApproval(id, { optionId });
        this.openCards.delete(id);
        this.saveOpenCards();
        if (!ok) {
          this.inlineResolved.delete(id);
          return greyResponse('info', '已经处理过了', '审批', '已处理');
        }
        return greyResponse('success', `已选择：${optionName}`, '审批', `已选择：${optionName}`);
      } catch (err) {
        this.inlineResolved.delete(id);
        this.logTurnFailure('approval callback failed', err);
        return this.safeActionToast();
      }
    }

    if (kind === 'in') {
      const kindLabel = openCard?.kind === 'plan' ? '计划' : '提问';
      if (parsed.value.dismiss === '1') {
        this.inlineResolved.add(id);
        const ok = this.manager.inputs.answer(id, { cancelled: true }, true);
        this.openCards.delete(id);
        this.saveOpenCards();
        if (!ok) {
          this.inlineResolved.delete(id);
          return greyResponse('info', '已经处理过了', kindLabel, '已结束');
        }
        return greyResponse('info', '已取消', kindLabel, '已取消');
      }

      const pending = threadId
        ? this.manager.pendingInputs(threadId).find((p) => p.inputId === id)
        : undefined;

      let answerBody: { answers: Record<string, string[]> };
      let summary = '';

      if (parsed.value.form === '1') {
        if (!pending) {
          this.openCards.delete(id);
          this.saveOpenCards();
          return greyResponse('info', '已经处理过了', kindLabel, '已处理');
        }
        const answers: Record<string, string[]> = {};
        const summaryParts: string[] = [];
        for (let i = 0; i < pending.request.questions.length; i++) {
          const q = pending.request.questions[i];
          const sel = parsed.formValue[`q${i}`];
          const txt = typeof parsed.formValue[`t${i}`] === 'string' ? parsed.formValue[`t${i}`] as string : '';
          const trimmed = txt.trim();
          const picked: string[] = [];
          if (Array.isArray(sel)) {
            for (const v of sel) if (typeof v === 'string' && v.trim()) picked.push(v.trim());
          } else if (typeof sel === 'string' && sel.trim()) {
            picked.push(sel.trim());
          }
          if (picked.length) {
            answers[q.id] = picked;
            if (trimmed && q.note) answers[q.note.id] = [trimmed];
            summaryParts.push(picked.join('、'));
          } else if (trimmed) {
            if (q.note && !q.freeText) {
              answers[q.id] = [];
              answers[q.note.id] = [trimmed];
            } else {
              answers[q.id] = [trimmed];
            }
            summaryParts.push(trimmed);
          } else if (q.required !== false) {
            return { toast: { type: 'warning', content: '请先回答所有必填问题' } };
          }
        }
        answerBody = { answers };
        summary = summaryParts.join('；');
      } else if (parsed.value.free === '1') {
        const qid = parsed.value.qid ?? '';
        const text = typeof parsed.formValue.text === 'string' ? parsed.formValue.text.trim() : '';
        if (!text) return { toast: { type: 'warning', content: '请先输入内容' } };
        const q = pending?.request.questions.find((item) => item.id === qid);
        if (q?.note && !q.freeText) {
          answerBody = { answers: { [qid]: [], [q.note.id]: [text] } };
        } else {
          answerBody = { answers: { [qid]: [text] } };
        }
        summary = text;
      } else {
        const qid = parsed.value.qid ?? '';
        const val = parsed.value.v ?? '';
        if (!qid || !val) return { toast: { type: 'error', content: '无效的选项' } };
        answerBody = { answers: { [qid]: [val] } };
        summary = parsed.value.lbl || val;
      }

      this.inlineResolved.add(id);
      try {
        const ok = this.manager.inputs.answer(id, answerBody, true);
        this.openCards.delete(id);
        this.saveOpenCards();
        if (!ok) {
          this.inlineResolved.delete(id);
          return greyResponse('info', '已经处理过了', kindLabel, '已处理');
        }
        const label = clipRunes(summary || '已提交', 60);
        return greyResponse('success', `已回答：${label}`, kindLabel, `已回答：${label}`);
      } catch (err) {
        this.inlineResolved.delete(id);
        this.logTurnFailure('input callback failed', err);
        return this.safeActionToast();
      }
    }

    return { toast: { type: 'info', content: '未知操作' } };
  }

  // --- Inbound Message Routing (owner gate, slash commands, cards, topics, default main) ---

  private legacyFeishuSettings(): { owner?: string; agent?: string; cwd?: string } {
    return this.store.hubSetting<{ owner?: string; agent?: string; cwd?: string }>(LEGACY_OWNER_SETTINGS_KEY, {});
  }

  private authorizedOwners(s: PushSettings): Set<string> {
    // Native WS messages and card actions have one explicit source of truth. The legacy chat
    // owner is only a migration input shown in the UI, never a silent authorization fallback.
    return new Set(s.recipient ? [s.recipient] : []);
  }

  private pruneRouteState(): void {
    const now = this.now();
    for (const [turnId, route] of this.turnRoutes) {
      if (route.finishedAt && now - route.finishedAt > TURN_ROUTE_RETAIN_MS) this.turnRoutes.delete(turnId);
    }
    if (this.turnRoutes.size > MAX_TURN_ROUTES) {
      for (const [turnId, route] of this.turnRoutes) {
        if (this.turnRoutes.size <= MAX_TURN_ROUTES) break;
        if (route.finishedAt) this.turnRoutes.delete(turnId);
      }
      for (const turnId of this.turnRoutes.keys()) {
        if (this.turnRoutes.size <= MAX_TURN_ROUTES) break;
        this.turnRoutes.delete(turnId);
      }
    }
  }

  private dropRoute(route: FeishuTurnRoute): void {
    this.inboundRoutes.delete(route.routeId);
    if (route.turnId) this.turnRoutes.delete(route.turnId);
  }

  /** Releases queued receipts whose Web queue item was cancelled or failed before a turn started. */
  private sweepPendingRoutes(threadId?: string): void {
    if (this.stopped) return;
    for (const route of [...this.inboundRoutes.values()]) {
      if (route.turnId || !route.queueId || (threadId && route.threadId !== threadId)) continue;
      let view;
      try { view = this.manager.threadView(route.threadId); } catch { this.dropRoute(route); continue; }
      const queued = view.queued.find(item => item.id === route.queueId);
      if (queued?.error) { this.dropRoute(route); continue; }
      if (!queued && !this.manager.isTurnStarting(route.threadId)
        && !this.manager.activeTurnId(route.threadId) && !view.runningSince) {
        this.dropRoute(route);
      }
    }
    this.pruneRouteState();
  }

  private scheduleRouteSweep(threadId: string): void {
    if (this.stopped) return;
    const previous = this.routeSweepTimers.get(threadId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.routeSweepTimers.delete(threadId);
      this.sweepPendingRoutes(threadId);
    }, 75);
    timer.unref?.();
    this.routeSweepTimers.set(threadId, timer);
  }

  private clearInFlightRouteState(): void {
    for (const timer of this.routeSweepTimers.values()) clearTimeout(timer);
    this.routeSweepTimers.clear();
    this.inboundRoutes.clear();
    this.turnRoutes.clear();
  }

  private resetDigestState(): void {
    if (this.digest.flushTimer) clearTimeout(this.digest.flushTimer);
    this.digest = {
      openedAt: 0, cardPostedAt: 0, total: 0, messageId: '', entries: [], dirty: false, flushTimer: null,
    };
  }

  private resetForAppChange(): void {
    this.clearInFlightRouteState();
    this.resetDigestState();
    this.ownerP2pChats.clear();
    if (this.nativeMeta().ownerP2pChatId) this.saveNativeMeta({ ownerP2pChatId: '' });
  }

  private createRoute(msg: ParsedDmMessage, threadId: string): FeishuTurnRoute {
    const appId = this.nativeAppId();
    const route: FeishuTurnRoute = {
      routeId: msg.messageId,
      appId,
      threadId,
      messageId: msg.messageId,
      chatId: msg.chatId,
      inThread: msg.chatType === 'group' && Boolean(msg.threadId),
      ownerP2p: msg.chatType === 'p2p',
      turnId: null,
      queueId: null,
      finishedAt: null,
      finalSent: false,
      sentRequests: new Set(),
      createdAt: this.now(),
    };
    this.inboundRoutes.set(route.routeId, route);
    if (this.inboundRoutes.size > 500) {
      const oldest = this.inboundRoutes.keys().next().value;
      if (oldest) this.inboundRoutes.delete(oldest);
    }
    return route;
  }

  /** A text answer to a question card belongs to the turn that asked it; retarget the one receipt. */
  private bindQuestionAnswerRoute(msg: ParsedDmMessage, threadId: string, turnId: string | null): void {
    const actualTurn = turnId ?? this.manager.activeTurnId(threadId);
    let route = actualTurn ? this.turnRoutes.get(actualTurn) : undefined;
    if (!route) {
      route = this.createRoute(msg, threadId);
      route.turnId = actualTurn;
      if (actualTurn) this.turnRoutes.set(actualTurn, route);
    }
    route.messageId = msg.messageId;
    route.chatId = msg.chatId;
    route.inThread = msg.chatType === 'group' && Boolean(msg.threadId);
    route.ownerP2p = msg.chatType === 'p2p';
  }

  private async launchRoute(route: FeishuTurnRoute, text: string): Promise<void> {
    const isRouter = this.manager.personal.router.status().threadId === route.threadId;
    const result = await this.manager.startTurn(route.threadId, {
      text,
      human: true,
      queue: true,
      origin: { kind: 'lark' },
      originRef: route.routeId,
      ...(isRouter ? { fromUser: true } : {}),
    });
    if ('turnId' in result) {
      route.turnId = result.turnId;
      this.turnRoutes.set(result.turnId, route);
    } else {
      route.queueId = result.id;
    }
  }

  private async replySystemCard(
    msg: ParsedDmMessage,
    title: string,
    body: string,
    opts: { key: string; tone?: 'info' | 'warning'; tag?: string; threadId?: string; action?: { label: string; value: Record<string, unknown> }; openUrl?: string } = { key: 'notice' },
  ): Promise<void> {
    const s = this.settings();
    const client = this.ensureNativeClient(s);
    if (!client) return;
    const safeBody = redactSensitive(body);
    const card = new CardBuilder(title, opts.tone === 'warning' ? 'orange' : 'blue', title)
      .tag(opts.tag ?? 'Calli', 'neutral')
      .markdown(safeBody);
    if (opts.action) card.buttons(callbackButton(opts.action.label, 'primary', opts.action.value));
    const systemBaseUrl = this.effectiveBaseUrl(s);
    const ownerP2p = msg.chatType === 'p2p';
    const openUrl = this.signedOwnerUrl(
      opts.openUrl ?? (opts.threadId ? threadWebUrl(systemBaseUrl, opts.threadId) : ''),
      systemBaseUrl,
      ownerP2p,
    );
    if (openUrl) {
      const open = pageButton('打开会话', openUrl, 'default');
      if (open) card.appendToLinks(open);
    }
    const built = card.build(safeBody);
    const idem = stableIdempotencyKey(`system:${opts.key}:${msg.messageId}`);
    try {
      const sent = await this.sendCardReplyWithFallback(
        client, msg.messageId, built, idem, msg.chatType === 'group' && Boolean(msg.threadId),
      );
      if (sent.messageId && opts.threadId) {
        this.store.larkLink(sent.messageId, sent.chatId || msg.chatId, opts.threadId, { appId: this.nativeAppId() });
      }
    } catch { /* best effort user-facing notice */ }
  }

  private async resolveTurnConfig(): Promise<{ agent: string; cwd: string } | null> {
    const legacy = this.legacyFeishuSettings();
    if (legacy.agent && legacy.cwd && this.manager.hasAgent(legacy.agent)) {
      return { agent: legacy.agent, cwd: legacy.cwd };
    }
    try {
      const settings = await this.manager.personal.resolvedSettings();
      if (settings.agent && settings.directory && this.manager.hasAgent(settings.agent)) {
        return { agent: settings.agent, cwd: settings.directory };
      }
    } catch { /* no personal agent configured */ }
    const routerId = this.manager.personal.router.status().threadId;
    const routerThread = routerId ? this.store.getThread(routerId) : null;
    return routerThread ? { agent: routerThread.agent, cwd: routerThread.cwd } : null;
  }

  /** Personal Router main conversation first; otherwise one durable per-app default thread. */
  private async resolveDefaultThread(): Promise<string | null> {
    if (this.defaultThreadPromise) return this.defaultThreadPromise;
    this.defaultThreadPromise = (async () => {
      const appId = this.nativeAppId();
      try {
        const routerId = await this.manager.personal.router.ensureThread();
        if (routerId && this.store.getThread(routerId)) {
          this.store.saveLarkDefaultThread(appId, routerId);
          return routerId;
        }
      } catch { /* fall back to the durable Feishu default */ }

      const stored = this.store.larkDefaultThread(appId);
      if (stored && this.store.getThread(stored)) return stored;
      const config = await this.resolveTurnConfig();
      if (!config) return null;
      const created = await this.manager.createThread({ ...config, title: '飞书主对话' });
      this.store.saveLarkDefaultThread(appId, created.id);
      return created.id;
    })().finally(() => { this.defaultThreadPromise = null; });
    return this.defaultThreadPromise;
  }

  private async routeToThread(msg: ParsedDmMessage, threadId: string, text = msg.text): Promise<void> {
    const appId = this.nativeAppId();
    this.store.larkLink(msg.messageId, msg.chatId, threadId, { appId });
    const thread = this.store.getThread(threadId);
    if (!thread) {
      // A deleted target must not keep a group topic permanently bound to a dead thread.
      if (msg.chatType === 'group' && msg.threadId) this.store.larkUnbindTopic(appId, msg.chatId, msg.threadId);
      await this.replySystemCard(msg, '原线程已删除', '这条消息没有转投其他会话。你可以直接发消息进入默认主对话，或发送 `/new` 新开一个线程。', {
        key: 'deleted', tone: 'warning', tag: '线程已删除',
      });
      return;
    }
    if (msg.chatType === 'group' && msg.threadId) {
      this.store.larkBindTopic(appId, msg.chatId, msg.threadId, threadId);
    }
    if (thread.archivedAt) {
      this.store.saveLarkPending({
        messageId: msg.messageId, appId, chatId: msg.chatId, threadId,
        senderOpenId: msg.senderOpenId, text, replyInThread: msg.chatType === 'group' && Boolean(msg.threadId),
      });
      await this.replySystemCard(msg, '原线程已归档', '消息已保留。恢复线程后会继续处理这一条。', {
        key: 'archived', tone: 'warning', tag: '已归档', threadId,
        action: { label: '恢复并继续', value: { a: 'resume', id: threadId, mid: msg.messageId } },
      });
      return;
    }

    const route = this.createRoute(msg, threadId);
    const client = this.ensureNativeClient(this.settings());
    void client?.react(msg.messageId, 'OnIt', this.abort.signal).catch(() => undefined);
    try {
      await this.launchRoute(route, text);
    } catch (err) {
      this.dropRoute(route);
      this.logTurnFailure('feishu turn start failed', err);
      await this.replySystemCard(msg, '没能开始这一轮', this.safeFailureBody(), { key: 'start-error', tone: 'warning', threadId });
    }
  }

  private async handleSlashCommand(msg: ParsedDmMessage, command: { command: 'new' | 'main'; rest: string }): Promise<void> {
    const appId = this.nativeAppId();
    let threadId: string | null = null;
    if (command.command === 'new') {
      const config = await this.resolveTurnConfig();
      if (!config) {
        await this.replySystemCard(msg, '还不能新开线程', '请先在 Calli 的飞书设置中选择 agent 和工作目录。', { key: 'no-config', tone: 'warning' });
        return;
      }
      const created = await this.manager.createThread({
        ...config,
        title: command.rest.replace(/\s+/g, ' ').slice(0, 40) || '飞书新对话',
      });
      threadId = created.id;
    } else {
      threadId = await this.resolveDefaultThread();
    }
    if (!threadId) {
      await this.replySystemCard(msg, '默认主对话不可用', '请先在 Calli 的飞书设置中选择 agent 和工作目录。', { key: 'no-main', tone: 'warning' });
      return;
    }

    if (command.rest) {
      await this.routeToThread(msg, threadId, command.rest);
      return;
    }
    this.store.larkLink(msg.messageId, msg.chatId, threadId, { appId });
    if (msg.chatType === 'group' && msg.threadId) this.store.larkBindTopic(appId, msg.chatId, msg.threadId, threadId);
    void this.ensureNativeClient(this.settings())?.react(msg.messageId, 'DONE', this.abort.signal).catch(() => undefined);
    const thread = this.store.getThread(threadId);
    await this.replySystemCard(
      msg,
      command.command === 'new' ? '已新开线程' : '已回到默认主对话',
      command.command === 'new' ? '直接回复这张卡片或在原消息下继续，即可接着这个线程聊。' : '接下来在这个话题里的消息会进入默认主对话。',
      {
        key: `slash-${command.command}`, tag: command.command === 'new' ? '新线程' : '主对话', threadId,
        openUrl: threadWebUrl(this.effectiveBaseUrl(this.settings()), threadId),
      },
    );
    if (thread?.archivedAt) {
      // The command itself has no user text to replay; the resume action remains available on future messages.
      return;
    }
  }

  private async sendCommandAck(msg: ParsedDmMessage, threadId: string, text: string): Promise<void> {
    const client = this.ensureNativeClient(this.settings());
    if (!client) return;
    const inThread = msg.chatType === 'group' && Boolean(msg.threadId);
    try {
      const sent = await client.replyMessage(
        msg.messageId, 'text', JSON.stringify({ text }),
        stableIdempotencyKey(`command-ack:${msg.messageId}`), inThread, this.abort.signal,
      );
      if (sent.messageId) this.store.larkLink(sent.messageId, sent.chatId || msg.chatId, threadId, { appId: this.nativeAppId() });
    } catch { /* an acknowledgement is best effort and never blocks the turn */ }
  }

  /** Custom slash commands own an independent durable conversation scope. */
  private async handleCommandThread(msg: ParsedDmMessage, invocation: ParsedCommandInvocation): Promise<void> {
    const { rule, text, reset } = invocation;
    const appId = this.nativeAppId();
    const durable = rule.mode !== 'per_message';
    const routeKey = commandRouteKey(rule, msg.chatId);
    let threadId: string | null = null;

    if (durable && !reset) {
      const session = this.store.larkCommandSession(appId, routeKey);
      if (session && this.store.getThread(session.threadId)
        && (session.expiresAt === null || session.expiresAt > this.now())) {
        threadId = session.threadId;
      }
    }

    if (!threadId) {
      const config = await this.resolveTurnConfig();
      if (!config) {
        await this.replySystemCard(msg, '还不能开始命令对话', '请先在 Calli 的飞书设置中选择 agent 和工作目录。', { key: 'no-command-config', tone: 'warning' });
        return;
      }
      const title = `${rule.command}${text ? ` ${text}` : ''}`.replace(/\s+/g, ' ').slice(0, 40);
      const created = await this.manager.createThread({ ...config, title });
      threadId = created.id;
      if (durable) {
        const createdAt = this.now();
        this.store.saveLarkCommandSession({
          appId, routeKey, threadId, command: rule.command, createdAt,
          expiresAt: rule.mode === 'per_chat_ttl' ? createdAt + rule.ttlHours * 3_600_000 : null,
        });
      }
    }

    if (!text) {
      this.store.larkLink(msg.messageId, msg.chatId, threadId, { appId });
      if (msg.chatType === 'group' && msg.threadId) this.store.larkBindTopic(appId, msg.chatId, msg.threadId, threadId);
      void this.ensureNativeClient(this.settings())?.react(msg.messageId, 'DONE', this.abort.signal).catch(() => undefined);
      await this.replySystemCard(msg, '命令对话已就绪', '直接回复这张卡片或在原消息下继续，即可接着这个会话聊。', {
        key: `command-ready:${rule.command}`, tag: rule.command, threadId,
        openUrl: threadWebUrl(this.effectiveBaseUrl(this.settings()), threadId),
      });
      return;
    }

    if (rule.ackText) await this.sendCommandAck(msg, threadId, rule.ackText);
    await this.routeToThread(msg, threadId, text);
  }

  private async handleWsEvent(payload: Record<string, unknown>): Promise<void> {
    if (this.stopped) return;
    const msg = parseDmMessage(payload);
    if (!msg || !msg.text) return;
    if (!this.store.larkSeen(msg.messageId)) return;

    const s = this.settings();
    const client = this.ensureNativeClient(s);
    if (!client) return;

    // 1. Active 6-digit pairing code flow (private chat only).
    const activePair = this.activePairing();
    if (activePair && this.pairing && msg.chatType === 'p2p') {
      if (msg.text === this.pairing.code) {
        this.pairing = null;
        this.store.saveHubSetting(SETTINGS_KEY, { ...s, recipient: msg.senderOpenId, enabled: true });
        this.saveNativeMeta({ chatId: msg.chatId });
        try {
          await client.replyMessage(
            msg.messageId,
            'text',
            JSON.stringify({ text: '配对成功！后续 Calli 通知将发到这里，你可以直接点击卡片审批或回复卡片继续对话。' }),
            stableIdempotencyKey(`paired:${msg.messageId}`),
            false,
            this.abort.signal,
          );
        } catch { /* best effort */ }
        this.reconcileNativeConnection();
        return;
      }
      if (/^\d{6}$/.test(msg.text)) {
        this.pairing.attempts++;
        if (this.pairing.attempts >= PAIRING_MAX_ATTEMPTS) {
          this.pairing = null;
          try {
            await client.replyMessage(msg.messageId, 'text', JSON.stringify({ text: '配对码尝试次数过多已失效，请在 Calli 中重新生成。' }), stableIdempotencyKey(`pairfail:${msg.messageId}`), false, this.abort.signal);
          } catch { /* ignore */ }
        } else {
          try {
            await client.replyMessage(msg.messageId, 'text', JSON.stringify({ text: '配对码不正确，请检查后重试。' }), stableIdempotencyKey(`pairbad:${msg.messageId}`), false, this.abort.signal);
          } catch { /* ignore */ }
        }
        return;
      }
    }

    // 2. Owner-only gate. Group traffic never gets a denial reply.
    if (!this.authorizedOwners(s).has(msg.senderOpenId)) {
      if (msg.chatType === 'group') return;
      const last = this.nonOwnerNotified.get(msg.senderOpenId) ?? 0;
      if (this.now() - last >= NON_OWNER_COOLDOWN_MS) {
        this.nonOwnerNotified.set(msg.senderOpenId, this.now());
        try {
          await client.replyMessage(msg.messageId, 'text', JSON.stringify({ text: '此机器人仅服务于已绑定的主人。' }), stableIdempotencyKey(`deny:${msg.messageId}`), false, this.abort.signal);
        } catch { /* ignore */ }
      }
      return;
    }

    if (msg.chatType === 'p2p') this.rememberP2pChat(msg.chatId);
    if (msg.chatId) this.saveNativeMeta({ chatId: msg.chatId });
    const appId = this.nativeAppId();

    // 3. Slash commands ignore any quoted card and establish their own target.
    const command = parseSlashCommand(msg.text);
    if (command) {
      await this.handleSlashCommand(msg, command);
      return;
    }

    const quotedTargets = [...new Set([msg.parentId, msg.rootId].filter((id): id is string => Boolean(id)))];

    // 4. Text answer under a single open question/plan card. Parent is tried before root.
    for (const target of quotedTargets) {
      const openCard = [...this.openCards.values()].find(c => c.messageId === target && (c.kind === 'question' || c.kind === 'plan'));
      if (!openCard) continue;
      const pending = this.manager.pendingInputs(openCard.threadId).find(p => p.inputId === openCard.requestId);
      if (!pending) continue;
      const matched = matchTextReplyToQuestion(msg.text, pending.request.questions);
      if (!matched) continue;
      try {
        const ok = this.manager.inputs.answer(openCard.requestId, { answers: matched.answers }, true);
        if (ok) {
          this.store.larkLink(msg.messageId, msg.chatId, openCard.threadId, { appId });
          if (msg.chatType === 'group' && msg.threadId) this.store.larkBindTopic(appId, msg.chatId, msg.threadId, openCard.threadId);
          this.bindQuestionAnswerRoute(msg, openCard.threadId, openCard.turnId);
          void client.react(msg.messageId, 'DONE', this.abort.signal).catch(() => undefined);
          return;
        }
      } catch { /* fall through to ordinary card/thread routing */ }
    }

    // 4.5 Custom command threads come after question-card answers and before quoted/default routes.
    const invocation = parseCommandInvocation(msg.text, s.commandThreads);
    if (invocation) {
      await this.handleCommandThread(msg, invocation);
      return;
    }

    // 5. Quoted single-thread card: parent_id first, then root_id. The first link hit wins.
    let link: FeishuLinkInfo | null = null;
    for (const target of quotedTargets) {
      const found = this.store.larkLinkInfo(target, appId);
      if (found) { link = found; break; }
    }
    if (link) {
      if (link.kind === 'multi') {
        await this.replySystemCard(msg, '这是多条任务的汇总卡', '汇总卡不能直接续聊。请回复其中某一条任务的单张卡片，或直接发消息到默认主对话说明。', {
          key: 'multi', tone: 'warning', tag: '汇总卡',
        });
        return;
      }
      await this.routeToThread(msg, link.threadId);
      return;
    }

    // 6. A bound group topic continues its exact thread; unbound group traffic stays ignored.
    if (msg.chatType === 'group') {
      if (!msg.threadId) return;
      const topicThread = this.store.larkTopicThread(appId, msg.chatId, msg.threadId);
      if (topicThread) await this.routeToThread(msg, topicThread);
      return;
    }

    // 7. Private chat fallback: the explicit durable main conversation, never a new thread per message.
    const defaultThreadId = await this.resolveDefaultThread();
    if (!defaultThreadId) {
      await this.replySystemCard(msg, '还没有可用的主对话', '请先在 Calli 的飞书设置中选择 agent 和工作目录。', { key: 'no-default', tone: 'warning' });
      return;
    }
    await this.routeToThread(msg, defaultThreadId);
  }

  // --- Open Cards Persistence & Unanswered Card Nudge (Persona nudge.go) ---

  private loadOpenCards(): void {
    const saved = this.store.hubSetting<OpenCardRecord[]>(OPEN_CARDS_KEY, []);
    const cutoff = this.now() - OPEN_CARD_TTL_MS;
    for (const c of saved) {
      if (c && typeof c.requestId === 'string' && c.createdAt >= cutoff) {
        this.openCards.set(c.requestId, c);
      }
    }
  }

  private saveOpenCards(): void {
    const cutoff = this.now() - OPEN_CARD_TTL_MS;
    const list = [...this.openCards.values()]
      .filter((c) => c.createdAt >= cutoff)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_OPEN_CARDS);
    this.openCards.clear();
    for (const c of list) this.openCards.set(c.requestId, c);
    this.store.saveHubSetting(OPEN_CARDS_KEY, list);
  }

  private recordOpenCard(card: OpenCardRecord): void {
    this.openCards.set(card.requestId, card);
    this.saveOpenCards();
  }

  private clearOpenCards(): void {
    this.openCards.clear();
    this.store.saveHubSetting(OPEN_CARDS_KEY, []);
  }

  /** Sweeps open interactive cards and replies with one gentle reminder for those waiting past `nudgeMinutes`. */
  async nudgeSweep(): Promise<number> {
    if (this.stopped || this.openCards.size === 0) return 0;
    const s = this.settings();
    if (!s.enabled || !this.isNativeMode(s) || s.nudgeMinutes <= 0) return 0;
    const client = this.ensureNativeClient(s);
    if (!client || !s.recipient) return 0;
    if (isQuietNow(s.quietHours, new Date(this.now()))) return 0;

    const afterMs = s.nudgeMinutes * 60_000;
    const now = this.now();
    const sorted = [...this.openCards.values()].sort((a, b) => a.createdAt - b.createdAt);
    let nudgedCount = 0;

    for (const card of sorted) {
      if (this.stopped) break;
      const stillPending = card.kind === 'approval'
        ? this.manager.pendingApprovals(card.threadId).some((a) => a.approvalId === card.requestId)
        : this.manager.pendingInputs(card.threadId).some((i) => i.inputId === card.requestId);

      if (!stillPending) {
        this.openCards.delete(card.requestId);
        this.saveOpenCards();
        const nudgeBaseUrl = this.effectiveBaseUrl(s);
        const grey = buildResolvedCard({
          threadTitle: card.threadTitle,
          kindLabel: card.kind === 'approval' ? '审批' : card.kind === 'plan' ? '计划' : '提问',
          askedSummary: s.privacyMode ? '' : card.askedSummary,
          outcome: '已结束',
          openUrl: this.signedOwnerUrl(
            threadWebUrl(nudgeBaseUrl, card.threadId), nudgeBaseUrl, card.ownerP2p === true,
          ),
        });
        await client.updateCard(card.messageId, grey.json, this.abort.signal).catch(() => undefined);
        continue;
      }

      if (card.nudgedAt || card.nudgeSkippedAt || !card.messageId) continue;
      const age = now - card.createdAt;
      if (age < afterMs) continue;
      if (age > afterMs + NUDGE_OLDEST_MS) {
        card.nudgeSkippedAt = now;
        this.saveOpenCards();
        continue;
      }
      if (card.nudgeTriedAt && now - card.nudgeTriedAt > NUDGE_RETRY_WINDOW_MS) {
        card.nudgeSkippedAt = now;
        this.saveOpenCards();
        continue;
      }

      // Mark before sending so a crash never doubles a nudge.
      if (!card.nudgeTriedAt) card.nudgeTriedAt = now;
      card.nudgeTries = (card.nudgeTries ?? 0) + 1;
      card.nudgedAt = now;
      this.saveOpenCards();

      let text: string;
      if (s.privacyMode) {
        text = `还在等你处理：${card.threadTitle}`;
      } else if (card.kind === 'approval') {
        text = card.nudgeTool ? `还在等你：是否允许 ${card.nudgeTool}` : `还在等你批准：${card.threadTitle}`;
      } else if (card.askedSummary) {
        text = `还在等你：${clipRunes(card.askedSummary, 100)}`;
      } else {
        text = `还在等你回复：${card.threadTitle}`;
      }

      try {
        await client.replyMessage(
          card.messageId,
          'text',
          JSON.stringify({ text }),
          stableIdempotencyKey(`nudge:${card.requestId}`),
          false,
          this.abort.signal,
        );
        nudgedCount++;
      } catch (err) {
        card.nudgedAt = undefined;
        if (isMessageGone(err) || (card.nudgeTries ?? 0) >= NUDGE_MAX_TRIES) {
          card.nudgeSkippedAt = this.now();
        }
        this.saveOpenCards();
      }
    }
    return nudgedCount;
  }

  dispose(): void {
    this.stopped = true;
    this.nativeConsumer = false;
    this.off();
    this.manager.topicSupervision.detachPush(this);
    this.queue.length = 0;
    this.abort.abort();
    this.cancelRegister();
    this.longConn?.stop();
    this.longConn = null;
    if (this.nudgeTimer) { clearInterval(this.nudgeTimer); this.nudgeTimer = null; }
    for (const timer of this.doneTimers.values()) clearTimeout(timer);
    this.doneTimers.clear();
    if (this.digest.flushTimer) { clearTimeout(this.digest.flushTimer); this.digest.flushTimer = null; }
    for (const timer of this.routeSweepTimers.values()) clearTimeout(timer);
    this.routeSweepTimers.clear();
  }
}
