import { LAST_BRIEF_KEY, type BriefKind, type PersonalBrief, type LastPersonalBrief } from './personal-brief.js';
import { execFile } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import type { PermissionOption, UserInputRequest } from './adapters/types.js';
import { turnAnswer } from './coordination.js';
import type { StoredEvent } from './events.js';
import { HttpError } from './errors.js';
import { attentionOf, turnOrigin, turnOutcome } from './lifecycle.js';
import type { Store } from './store.js';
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
  clipRunes,
  deskWebUrl,
  oneLine,
  redactSensitive,
  threadWebUrl,
  toCliCard as renderCliCard,
  type BuiltCard,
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
  type QuietHours,
} from './lark/policy.js';
import { SecretBox } from './lark/secret.js';

export type PushTransport = 'native' | 'cli';
export type DonePushMode = 'off' | 'long' | 'always';
export type { QuietHours } from './lark/policy.js';

export interface PushSettings {
  enabled: boolean;
  transport: PushTransport;
  appId: string;
  domain: string;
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
  configureNote: string | null;
}

interface OpenCardRecord {
  requestId: string;
  kind: 'approval' | 'question' | 'plan';
  threadId: string;
  turnId: string | null;
  messageId: string;
  chatId: string;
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
}

const SETTINGS_KEY = 'push';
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
type QueueItem = {
  record: PushRecord;
  body: string;
  card?: BuiltCard;
  settings: PushSettings;
  briefText?: string;
  openCardMeta?: Omit<OpenCardRecord, 'messageId' | 'chatId'>;
};

function defaultSettings(): PushSettings {
  return {
    enabled: false,
    transport: 'cli',
    appId: '',
    domain: 'feishu',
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
  };
}

function stableIdempotencyKey(raw: string): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 44);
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
  private readonly digestMessageIds = new Set<string>();
  private hourly: number[] = [];
  private readonly records: PushRecord[] = [];
  private readonly startedAt: number;
  private readonly queue: QueueItem[] = [];
  private dropped = 0;
  private working = false;
  private stopped = false;
  private readonly abort = new AbortController();

  private nativeClient: LarkClient | null = null;
  private longConn: LarkLongConn | null = null;
  private longConnState: LongConnState = { connected: false, error: null, lastEventAt: null };
  private nativeSignature = '';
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
    this.registrar = new LarkRegistrar({
      fetchImpl: options.fetchImpl,
      accountsHost: options.accountsHost,
      timeoutMs: options.timeoutMs,
    });
    this.loadOpenCards();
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
    };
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

  private reconcileNativeConnection(): void {
    if (this.stopped) return;
    const s = this.settings();
    const shouldConnect = s.transport === 'native' && this.hasNativeCredentials(s) && (s.enabled || Boolean(this.pairing));
    if (!shouldConnect) {
      if (this.longConn) {
        this.longConn.stop();
        this.longConn = null;
      }
      this.longConnState = { connected: false, error: null, lastEventAt: this.longConnState.lastEventAt };
      return;
    }
    const prevSig = this.nativeSignature;
    const client = this.ensureNativeClient(s);
    if (!client) return;
    if (this.longConn && prevSig === this.nativeSignature) return;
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

  async saveCredentials(input: { appId?: unknown; appSecret?: unknown; domain?: unknown }): Promise<NativePushStatus> {
    const appId = typeof input.appId === 'string' ? input.appId.trim() : '';
    const rawSecret = typeof input.appSecret === 'string' ? input.appSecret.trim() : '';
    const domain = typeof input.domain === 'string' && input.domain.trim() ? input.domain.trim() : this.settings().domain;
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
    }
    this.cancelRegister();
    this.reconcileNativeConnection();
    return this.nativeStatus();
  }

  clearCredentials(): NativePushStatus {
    this.cancelRegister();
    this.pairing = null;
    this.clearOpenCards();
    this.store.saveHubSetting(SECRET_KEY, '');
    this.saveNativeMeta({ botName: '', botOpenId: '', chatId: '', configureNote: null });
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
    this.saveNativeMeta({ chatId: '' });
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
    for (const key of Object.keys(env)) {
      if (key === 'CALLI_TOKEN' || key.startsWith('CALLI_')) delete env[key];
    }
    return new Promise((resolve, reject) => {
      const child = execFile(
        executable,
        args,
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
  sendDecisionBrief(key: string, title: string, body: string, assistantThreadId: string | null, hostId?: string | null): PushRecord | null {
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
    const openUrl = threadWebUrl(settings.baseUrl, assistantThreadId, hostId) || deskWebUrl(settings.baseUrl);
    const card = buildDecisionBriefCard({
      title,
      body: bounded,
      openUrl,
      nowMs: now,
    });
    this.queue.push({ record, body: card.fallback, card, settings });
    void this.drain();
    return record;
  }

  /** A completed Lark-triggered research turn owns its own single result card. */
  sendResearchBrief(key: string, title: string, body: string, threadId: string, hostId?: string | null): PushRecord | null {
    const record = this.sendDecisionBrief(key, title, body, threadId, hostId);
    if (record?.result === 'queued') {
      this.lastThreadPush.set(threadId, this.now());
      this.cancelDoneTimer(threadId);
    }
    return record;
  }

  /** Sends one consolidated SuperAgent decision/review batch through the normal push pipeline. */
  sendSuperagentBatch(key: string, title: string, body: string, assistantThreadId: string | null): PushRecord | null {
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
    const fullBody = [
      `[Calli] 助手汇总 · ${title}`,
      `助手 · ${time}`,
      body,
      ...(settings.baseUrl ? [`打开助手：${settings.baseUrl}/#/desk`] : []),
    ].join('\n');
    const card = buildSuperagentBatchCard({
      title: `助手汇总 · ${title}`,
      body,
      openUrl: deskWebUrl(settings.baseUrl),
      nowMs: now,
    });
    this.queue.push({ record, body: fullBody, card, settings });
    void this.drain();
    return record;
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
    const openUrl = threadWebUrl(settings.baseUrl, input.threadId);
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

    if (ev.type === 'turn.started') {
      this.waits.delete(threadId);
      this.cancelDoneTimer(threadId);
      this.turnStarts.set(threadId, { turnId: ev.turnId, at: this.now() });
      return;
    }

    if (ev.type === 'approval.resolved' || ev.type === 'input.resolved') {
      const resolvedId = String(ev.data.approvalId ?? ev.data.inputId ?? '');
      this.waits.get(threadId)?.delete(resolvedId);
      this.manager.personal.supervision.clearFallbackTimer(resolvedId);
      this.manager.topicSupervision.clearFallbackTimer(resolvedId);
      if (resolvedId) void this.onInteractionResolved(resolvedId, ev);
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

    const settings = this.settings();
    if (!settings.enabled) return;

    if (ev.type === 'approval.request' || ev.type === 'input.request') {
      const requestId = String(ev.data.approvalId ?? ev.data.inputId ?? '');
      const pending = this.waits.get(threadId) ?? new Set<string>();
      const already = pending.size > 0;
      pending.add(requestId);
      this.waits.set(threadId, pending);
      if (!settings.waiting) return;
      const attention = attentionOf({
        waiting: true,
        waitingReason: ev.type === 'approval.request' ? 'approval' : ev.data.kind === 'plan' ? 'plan' : 'question',
        unread: false,
        status: 'running',
      });
      const kind = attention!.kind as 'approval' | 'question' | 'plan';
      const snoozed = this.store.getThread(threadId)?.snoozedUntil;
      if (snoozed && Date.parse(snoozed) > this.now()) return;
      // Check supervised child muting before per-thread dedupe so every pending child request arms its own fallback.
      if (this.manager.topicSupervision.shouldMuteRawPush(threadId, kind, ev)) return;
      if (already) return;
      if (this.manager.personal.supervision.shouldDeferRawPush(threadId, kind, ev)) return;
      this.enqueueInteraction(kind, threadId, ev, requestId);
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
    const answer = turnAnswer(this.store.listEvents(threadId, 0, -1), turnId, 12_000);
    if (this.isNativeMode(settings)) {
      const entry: DigestEntry = {
        threadId,
        threadTitle: thread.title || 'Calli',
        agent: thread.agent || 'Calli',
        durationMs,
        answer,
        openUrl: threadWebUrl(settings.baseUrl, threadId),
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
    const openUrl = threadWebUrl(settings.baseUrl, threadId);
    const card = buildAgentDoneCard({
      threadTitle: thread.title || 'Calli',
      agent: thread.agent || 'Calli',
      durationMs,
      time,
      nowMs: now,
      answer,
      openUrl,
      privacyMode: settings.privacyMode,
      // lark-cli has no inbound WebSocket listener, so replying to the card cannot continue the thread.
      canReply: false,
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
      const card = buildAgentDoneCard({
        threadTitle: entry.threadTitle,
        agent: entry.agent,
        durationMs: entry.durationMs,
        time: this.formatTime(now),
        nowMs: now,
        answer: entry.answer,
        openUrl: entry.openUrl,
        privacyMode: settings.privacyMode,
        canReply: true,
      });
      try {
        const sent = await this.sendCardWithFallback(client, settings.recipient, card, stableIdempotencyKey(`done:${key}`));
        d.messageId = sent.messageId;
        d.cardPostedAt = now;
        d.dirty = false;
        if (sent.chatId) this.saveNativeMeta({ chatId: sent.chatId });
        if (sent.messageId) this.store.feishuLink(sent.messageId, sent.chatId || null, entry.threadId);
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
        this.digestMessageIds.add(d.messageId);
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
      if (sent.messageId) this.digestMessageIds.add(sent.messageId);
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
      if (sent.messageId) this.digestMessageIds.add(sent.messageId);
    } catch { /* silent best effort */ }
  }

  // --- Interaction Enqueue & Cross-Surface Grey Sync ---

  private enqueueInteraction(
    kind: 'approval' | 'question' | 'plan',
    threadId: string,
    ev: StoredEvent,
    requestId: string,
  ): void {
    const settings = this.settings();
    const now = this.now();
    const thread = this.store.getThread(threadId);
    const threadTitle = thread?.title ?? 'Calli';
    const agent = thread?.agent ?? 'Calli';
    const time = this.formatTime(now);
    const openUrl = threadWebUrl(settings.baseUrl, threadId);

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
    else if (decision?.cancelled || answer?.cancelled || ev.data.reason === 'ended') outcome = '已结束';

    const grey = buildResolvedCard({
      threadTitle: card.threadTitle,
      kindLabel: card.kind === 'approval' ? '审批' : card.kind === 'plan' ? '计划' : '提问',
      askedSummary: s.privacyMode ? '' : card.askedSummary,
      outcome,
      openUrl: threadWebUrl(s.baseUrl, card.threadId),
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
    const openUrl = brief ? deskWebUrl(settings.baseUrl) : threadWebUrl(settings.baseUrl, threadId);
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
      card = buildTestCard({ time, nowMs: now, openUrl: settings.baseUrl, botName: this.nativeMeta().botName });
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
      return await client.sendMessage('open_id', recipient, 'interactive', card.json, idempotencyKey, this.abort.signal);
    } catch (err) {
      if (isCardRefused(err)) {
        return await client.sendMessage(
          'open_id',
          recipient,
          'text',
          JSON.stringify({ text: card.fallback }),
          stableIdempotencyKey(`fb:${idempotencyKey}`),
          this.abort.signal,
        );
      }
      throw err;
    }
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
        const { record, body, card, settings, briefText, openCardMeta } = item;

        if (this.isNativeMode(settings)) {
          if (openCardMeta && this.resolvedIds.has(openCardMeta.requestId)) {
            record.result = 'dropped';
            record.reason = 'already_resolved';
            continue;
          }
          const client = this.ensureNativeClient(settings);
          const recipient = settings.recipient;
          if (!client || !recipient) {
            record.result = 'failed';
            record.reason = !client ? 'bot_not_ready' : 'recipient_missing';
            continue;
          }
          const idem = stableIdempotencyKey(record.key);
          for (let attempt = 0; attempt < 3 && !this.stopped; attempt++) {
            try {
              const sent = card
                ? await this.sendCardWithFallback(client, recipient, card, idem)
                : await client.sendMessage('open_id', recipient, 'text', JSON.stringify({ text: body }), idem, this.abort.signal);
              if (sent.chatId) this.saveNativeMeta({ chatId: sent.chatId });
              if (openCardMeta && sent.messageId) {
                if (this.resolvedIds.has(openCardMeta.requestId)) {
                  const grey = buildResolvedCard({
                    threadTitle: openCardMeta.threadTitle,
                    kindLabel: openCardMeta.kind === 'approval' ? '审批' : openCardMeta.kind === 'plan' ? '计划' : '提问',
                    askedSummary: settings.privacyMode ? '' : openCardMeta.askedSummary,
                    outcome: '已处理',
                    openUrl: threadWebUrl(settings.baseUrl, openCardMeta.threadId),
                  });
                  await client.updateCard(sent.messageId, grey.json, this.abort.signal).catch(() => undefined);
                } else {
                  this.recordOpenCard({ ...openCardMeta, messageId: sent.messageId, chatId: sent.chatId });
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
            if (!markdownOnly && card) {
              const cliCard = toCliCard(card);
              const args = [
                'im', '+messages-send', '--as', 'bot', '--user-id', recipient,
                '--msg-type', 'interactive', '--content', '-', '--idempotency-key', idem,
              ];
              try {
                await this.runCli(args, cliCard.json);
              } catch (cardError) {
                markdownOnly = true;
                if (!card.fallback) throw cardError;
                await this.runCli([
                  'im', '+messages-send', '--as', 'bot', '--user-id', recipient,
                  '--markdown', '-', '--idempotency-key', idem,
                ], body || card.fallback);
              }
            } else {
              await this.runCli([
                'im', '+messages-send', '--as', 'bot', '--user-id', recipient,
                '--markdown', '-', '--idempotency-key', idem,
              ], body || card?.fallback || '');
            }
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

  private handleWsCardAction(payload: Record<string, unknown>): CardCallbackResponse | null {
    const parsed = parseCardAction(payload);
    if (!parsed) return { toast: { type: 'info', content: '卡片已过期' } };
    // Feishu carries an overflow entry's own value in action.option as a query string.
    if (parsed.value._menu === '1' && parsed.option) {
      for (const [key, value] of new URLSearchParams(parsed.option)) parsed.value[key] = value;
    }

    const s = this.settings();
    if (!s.recipient || parsed.operatorOpenId !== s.recipient) {
      return { toast: { type: 'warning', content: '仅绑定主人可操作此卡片' } };
    }

    const kind = parsed.value.a;
    const id = parsed.value.id ?? '';
    if (!id) return { toast: { type: 'info', content: '卡片已过期' } };

    const openCard = this.openCards.get(id);
    const threadId = openCard?.threadId ?? null;
    const threadTitle = openCard?.threadTitle ?? (threadId ? this.store.getThread(threadId)?.title : null) ?? 'Calli';
    const openUrl = threadWebUrl(s.baseUrl, threadId);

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
        const msg = err instanceof Error ? err.message : '处理失败';
        return { toast: { type: 'error', content: clipRunes(msg, 60) } };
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
        const msg = err instanceof Error ? err.message : '提交失败';
        return { toast: { type: 'error', content: clipRunes(msg, 60) } };
      }
    }

    return { toast: { type: 'info', content: '未知操作' } };
  }

  // --- Inbound DM Handling (Pairing, Text Reply to Question Card, Reply to Done Card) ---

  private async handleWsEvent(payload: Record<string, unknown>): Promise<void> {
    if (this.stopped) return;
    const msg = parseDmMessage(payload);
    if (!msg || !msg.text) return;
    if (!this.store.feishuSeen(msg.messageId)) return;

    const s = this.settings();
    const client = this.ensureNativeClient(s);
    if (!client) return;

    // 1. Active 6-digit pairing code flow.
    const activePair = this.activePairing();
    if (activePair && this.pairing) {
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

    // 2. Owner-only gate.
    if (!s.recipient || msg.senderOpenId !== s.recipient) {
      const last = this.nonOwnerNotified.get(msg.senderOpenId) ?? 0;
      if (this.now() - last >= NON_OWNER_COOLDOWN_MS) {
        this.nonOwnerNotified.set(msg.senderOpenId, this.now());
        try {
          await client.replyMessage(msg.messageId, 'text', JSON.stringify({ text: '此机器人仅服务于已绑定的主人。' }), stableIdempotencyKey(`deny:${msg.messageId}`), false, this.abort.signal);
        } catch { /* ignore */ }
      }
      return;
    }

    if (msg.chatId) this.saveNativeMeta({ chatId: msg.chatId });

    // 3. Reply under an open question/plan card -> answer it directly by index or text.
    const replyTarget = msg.parentId ?? msg.rootId;
    if (replyTarget) {
      const openCard = [...this.openCards.values()].find((c) => c.messageId === replyTarget && (c.kind === 'question' || c.kind === 'plan'));
      if (openCard) {
        const pending = this.manager.pendingInputs(openCard.threadId).find((p) => p.inputId === openCard.requestId);
        if (pending) {
          const matched = matchTextReplyToQuestion(msg.text, pending.request.questions);
          if (matched) {
            try {
              const ok = this.manager.inputs.answer(openCard.requestId, { answers: matched.answers }, true);
              if (ok) {
                void client.react(msg.messageId, 'DONE', this.abort.signal).catch(() => undefined);
                return;
              }
            } catch { /* fall through */ }
          }
        }
      }

      // 4. Reply under a sent Agent Done card (single thread) -> continue that thread!
      if (!this.digestMessageIds.has(replyTarget)) {
        const threadId = this.store.feishuThreadOf(replyTarget);
        if (threadId && this.store.getThread(threadId)) {
          this.store.feishuLink(msg.messageId, msg.chatId, threadId);
          void client.react(msg.messageId, 'OnIt', this.abort.signal).catch(() => undefined);
          try {
            await this.manager.startTurn(threadId, { text: msg.text, queue: true });
          } catch (err) {
            const reason = err instanceof Error ? err.message : 'failed';
            await client.replyMessage(
              msg.messageId,
              'text',
              JSON.stringify({ text: `[Calli] 没能继续该线程：${reason}` }),
              stableIdempotencyKey(`cont-err:${msg.messageId}`),
              false,
              this.abort.signal,
            ).catch(() => undefined);
          }
        }
      }
    }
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
        const grey = buildResolvedCard({
          threadTitle: card.threadTitle,
          kindLabel: card.kind === 'approval' ? '审批' : card.kind === 'plan' ? '计划' : '提问',
          askedSummary: s.privacyMode ? '' : card.askedSummary,
          outcome: '已结束',
          openUrl: threadWebUrl(s.baseUrl, card.threadId),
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
  }
}
