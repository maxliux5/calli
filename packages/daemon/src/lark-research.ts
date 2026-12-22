import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { Store } from './store.js';
import type { ThreadManager } from './threads.js';
import type { PushService } from './push.js';
import type { StoredEvent } from './events.js';
import { isWithinWorkdirs } from './workdirs.js';
import { turnAnswer } from './coordination.js';
import { turnOutcome } from './lifecycle.js';
import {
  buildResearchPrompt,
  defaultSelfTriggerSettings,
  formatResearchDisplayText,
  researchContextTrigger,
  researchTriggerText,
  type LarkResearchContext,
  type LarkResearchImage,
  type LarkResearchStart,
} from './channels/lark-self-trigger.js';
import {
  resolveResearchRoute,
  type ResearchRoute,
  type ResearchRouteCache,
  type ResearchRouteHosts,
} from './lark-research-router.js';
import type { ResearchReplySource } from './lark/confirmed-reply.js';
import {
  buildMentionDraftPrompt,
  mentionDraftMetadata,
  type MentionDraftBriefMetadata,
  type LarkMentionDraftSettings,
  type MentionDraftPermissionMode,
} from './channels/lark-mention-draft.js';
import {
  deriveResearchTopicKey,
  researchChatId,
  researchSenderId,
  researchTopicKey,
  type ResearchTrigger,
  type ResearchTriggerKind,
} from './research-trigger.js';

const MAX_CARD_ANSWER_CHARS = 1800;
const DEFAULT_REMOTE_POLL_MS = 5_000;
const DEFAULT_REMOTE_TIMEOUT_MS = 30 * 60_000;
const MAX_REMOTE_INDEX_ENTRIES = 200;
export const MENTION_REUSE_WINDOW_MS = 2 * 60 * 60 * 1000;
export const REMOTE_RESEARCH_INDEX_KEY = 'larkResearchRemoteThreads';
const clip = (text: string, max: number) => [...text.trim()].slice(0, max).join('');

export interface ResearchReuseCandidate {
  threadId: string;
  hostId: string;
  hostLabel?: string;
  kind: ResearchTriggerKind;
  chatId?: string | null;
  topicKey?: string | null;
  senderId?: string | null;
  updatedAt: string | number;
  archivedAt?: string | null;
}

export interface ResearchReuseTarget {
  kind: ResearchTriggerKind;
  chatId?: string | null;
  topicKey?: string | null;
  senderId?: string | null;
}

export interface ResearchReuseMatch {
  candidate: ResearchReuseCandidate;
  reason: 'topic' | 'chat_sender_window';
}

function updatedAtMs(value: string | number): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Extract canonical reuse matching keys from a Lark research trigger context. */
export function researchTargetOf(context: LarkResearchContext): ResearchReuseTarget {
  return {
    kind: context.kind ?? 'self_trigger',
    chatId: researchChatId(context.trigger.chatId),
    topicKey: deriveResearchTopicKey(context.trigger),
    senderId: researchSenderId(context.trigger.senderId) ?? researchSenderId(context.trigger.sender),
  };
}

/**
 * Pure matching logic for reusing an existing unarchived `[调研]` thread:
 * 1) Strong match: same kind + same Lark topic/reply-chain key (no time cap), rejecting cross-chat conflicts.
 * 2) Window match: for `mention_draft`, same chatId + same senderId within `windowMs` (default 2h)
 *    without conflicting topic keys.
 */
export function findReusableResearchThread(
  candidates: readonly ResearchReuseCandidate[],
  target: ResearchReuseTarget,
  now = Date.now(),
  windowMs = MENTION_REUSE_WINDOW_MS,
): ResearchReuseMatch | null {
  const active = candidates.filter(candidate => !candidate.archivedAt && candidate.kind === target.kind);
  if (!active.length) return null;

  if (target.topicKey) {
    const topicMatches = active
      .filter(candidate => {
        if (candidate.topicKey !== target.topicKey) return false;
        if (target.chatId && candidate.chatId && candidate.chatId !== target.chatId) return false;
        return true;
      })
      .sort((a, b) => updatedAtMs(b.updatedAt) - updatedAtMs(a.updatedAt));
    if (topicMatches.length) return { candidate: topicMatches[0], reason: 'topic' };
  }

  if (target.kind === 'mention_draft' && !target.topicKey && target.chatId && target.senderId) {
    const windowMatches = active
      .filter(candidate => {
        if (candidate.chatId !== target.chatId || candidate.senderId !== target.senderId) return false;
        const ts = updatedAtMs(candidate.updatedAt);
        return ts > 0 && now - ts <= windowMs;
      })
      .sort((a, b) => updatedAtMs(b.updatedAt) - updatedAtMs(a.updatedAt));
    if (windowMatches.length) return { candidate: windowMatches[0], reason: 'chat_sender_window' };
  }

  return null;
}

function canReuseTarget(target: ResearchReuseTarget): boolean {
  return Boolean(target.topicKey || (target.kind === 'mention_draft' && target.chatId && target.senderId));
}

function isThreadUnavailableError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 404) return true;
  const message = error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase();
  if (status === 409 && message.includes('archived')) return true;
  return /\b404\b/.test(message) || message.includes('not found') || message.includes('archived') || message.includes('no such thread');
}

function researchReplySource(context: LarkResearchContext): ResearchReplySource | undefined {
  const trigger = context.trigger;
  if (!trigger.chatId) return undefined;
  return {
    chatId: trigger.chatId,
    chatName: trigger.chatName,
    replyToMessageId: trigger.id,
    sourceThreadId: trigger.threadId ?? null,
  };
}

function researchPushKey(context: LarkResearchContext, threadId: string, turnId: string): string {
  return `${context.kind === 'mention_draft' ? 'lark-mention-draft' : 'lark-self-trigger'}:${threadId}:${turnId}`;
}

function draftMetadata(context: LarkResearchContext, answer: string): MentionDraftBriefMetadata | undefined {
  if (context.kind !== 'mention_draft') return undefined;
  const metadata = mentionDraftMetadata(context, answer);
  // No bounded draft means no reply source at all: a confirmation card must never fall back to the
  // full research answer and put its conclusion into the send box.
  return metadata.replyable ? metadata : undefined;
}

function researchTurnMetadata(context: LarkResearchContext, route?: Parameters<typeof formatResearchDisplayText>[1]) {
  return {
    displayText: researchTriggerText(context),
    origin: { kind: 'lark' as const },
    attachedContext: [{ kind: 'lark_research', label: '', text: formatResearchDisplayText(context, route) }],
  };
}
type Manager = Pick<ThreadManager, 'personal' | 'listAgents' | 'createThread' | 'canSeeImages' | 'checkImages' | 'startTurn' | 'subscribe'>
  & Partial<Pick<ThreadManager, 'workdirsConfig' | 'askOnce' | 'allowedWorkdirs'>> & {
    lark?: {
      settings?: () => { selfTriggers?: ReturnType<typeof defaultSelfTriggerSettings> };
      mentionDraftSettings?: () => Pick<LarkMentionDraftSettings, 'permissionMode'>;
    };
  };
type Job = {
  id: string;
  context: LarkResearchContext;
  threadId: string;
  turnId: string | null;
  queuedId: string | null;
  originRef: string;
  settled: boolean;
};
type RemoteJob = Job & {
  key: string;
  hostId: string;
  hostLabel: string;
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
};
type RemoteAgent = {
  id: string;
  available?: boolean;
  capabilities?: { images?: boolean; approvals?: boolean; permissionModes?: readonly string[]; workModes?: readonly string[] };
};
type PermissionCapability = { approvals?: boolean; permissionModes?: readonly string[]; workModes?: readonly string[] };
type ResearchStore = Pick<Store, 'listTurnEvents'>
  & Partial<Pick<Store, 'listThreads' | 'getThread' | 'hubSetting' | 'saveHubSetting'>>;
export type MentionThreadOptions = {
  permissionMode?: 'ask' | 'auto_edit' | 'full_access';
  workMode?: 'plan';
  readonlyAuto?: boolean;
};

/** Untrusted group input must never inherit the user's writable/full-access default. */
export function mentionResearchThreadOptions(
  agent: PermissionCapability,
  mode: MentionDraftPermissionMode = 'readonly_auto',
): MentionThreadOptions {
  const modes = agent.permissionModes ?? [];
  const ask = (): MentionThreadOptions => {
    if (modes.includes('ask')) return { permissionMode: 'ask' };
    // Agents without ask may use plan mode only when they also have no auto-edit mode to bypass it.
    if (agent.workModes?.includes('plan') && (modes.length === 0 || modes.includes('auto_edit'))) {
      return { workMode: 'plan', ...(modes.includes('auto_edit') ? { permissionMode: 'auto_edit' } : {}) };
    }
    throw new Error('research_permission_unavailable');
  };
  switch (mode) {
    case 'readonly_auto':
      if (modes.includes('ask')) return { permissionMode: 'ask', readonlyAuto: true };
      return ask();
    case 'ask':
      return ask();
    case 'auto_edit':
      if (modes.includes('auto_edit')) return { permissionMode: 'auto_edit' };
      // Unknown capabilities must not fall through to the thread's global default, which may be
      // full access. Only an explicitly advertised empty list can use the agent's own default.
      if (agent.permissionModes === undefined) throw new Error('research_permission_unavailable');
      if (modes.length === 0) {
        if (agent.approvals !== false) return {};
        if (agent.workModes?.includes('plan')) return { workMode: 'plan' };
        throw new Error('research_permission_unavailable');
      }
      if (modes.includes('ask')) return { permissionMode: 'ask' };
      throw new Error('research_permission_unavailable');
    case 'full_access':
      if (modes.includes('full_access')) return { permissionMode: 'full_access' };
      if (modes.length === 0) return {};
      if (modes.includes('auto_edit')) return { permissionMode: 'auto_edit' };
      if (modes.includes('ask')) return { permissionMode: 'ask' };
      throw new Error('research_permission_unavailable');
  }
}

function storedResearchTrigger(context: Parameters<typeof researchContextTrigger>[0], readonlyAuto: boolean | undefined): ResearchTrigger | null {
  const trigger = researchContextTrigger(context);
  if (trigger) {
    return readonlyAuto === true ? { ...trigger, readonlyAuto: true } : trigger;
  }
  if (readonlyAuto === true || context.kind === 'mention_draft') {
    const chatId = researchChatId(context.trigger.chatId);
    const topicKey = deriveResearchTopicKey(context.trigger);
    const senderId = researchSenderId(context.trigger.senderId) ?? researchSenderId(context.trigger.sender);
    return {
      phrase: '@提及调研',
      kind: 'mention_draft',
      ...(readonlyAuto === true ? { readonlyAuto: true } : {}),
      ...(chatId ? { chatId } : {}),
      ...(topicKey ? { topicKey } : {}),
      ...(senderId ? { senderId } : {}),
    };
  }
  return null;
}
type RemoteThread = {
  id?: string;
  status?: string;
  waiting?: boolean;
  failure?: unknown;
  archivedAt?: string | null;
  agent?: string | null;
  researchTrigger?: ResearchTrigger | null;
  updatedAt?: string;
};
type RemoteTurnStart = { turnId?: string; queued?: boolean; id?: string };

export interface LarkResearchCoordinatorOptions {
  remotePollIntervalMs?: number;
  remoteTimeoutMs?: number;
  reuseWindowMs?: number;
  now?: () => number;
  routeCache?: ResearchRouteCache;
}

/** Owns research thread creation/reuse and one completion card per research turn. */
export class LarkResearchCoordinator {
  private readonly jobs = new Map<string, Job[]>();
  private readonly remoteJobs = new Map<string, RemoteJob>();
  private readonly remoteIndex = new Map<string, ResearchReuseCandidate>();
  private readonly localTouch = new Map<string, number>();
  private remoteIndexLoaded = false;
  private jobSeq = 0;
  private readonly routeCache: ResearchRouteCache;
  private readonly options: Required<Pick<LarkResearchCoordinatorOptions, 'remotePollIntervalMs' | 'remoteTimeoutMs' | 'reuseWindowMs'>> & LarkResearchCoordinatorOptions;
  private hosts: ResearchRouteHosts | null;
  private readonly unsubscribe: () => void;
  private stopped = false;

  constructor(
    private readonly store: ResearchStore,
    private readonly manager: Manager,
    private readonly push: Pick<PushService, 'sendResearchBrief'>,
    private readonly onError?: (code: string) => void,
    hostsOrOptions?: ResearchRouteHosts | LarkResearchCoordinatorOptions,
    maybeOptions: LarkResearchCoordinatorOptions = {},
  ) {
    const hosts = hostsOrOptions && typeof (hostsOrOptions as ResearchRouteHosts).call === 'function'
      ? hostsOrOptions as ResearchRouteHosts
      : null;
    const options = hosts
      ? maybeOptions
      : (hostsOrOptions as LarkResearchCoordinatorOptions | undefined) ?? maybeOptions;
    this.hosts = hosts;
    this.options = {
      ...options,
      remotePollIntervalMs: options.remotePollIntervalMs ?? DEFAULT_REMOTE_POLL_MS,
      remoteTimeoutMs: options.remoteTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS,
      reuseWindowMs: options.reuseWindowMs ?? MENTION_REUSE_WINDOW_MS,
    };
    this.routeCache = options.routeCache ?? new Map();
    this.unsubscribe = manager.subscribe(event => {
      try { this.onEvent(event); }
      catch { this.noteError('research_push_failed'); }
    });
  }

  /** The registry is created after the coordinator in index.ts; attach it before Lark starts. */
  attachHosts(hosts: ResearchRouteHosts): void { this.hosts = hosts; }

  dispose(): void {
    this.stopped = true;
    this.unsubscribe();
    for (const job of this.remoteJobs.values()) this.clearRemoteTimer(job);
    this.remoteJobs.clear();
  }

  async start(context: LarkResearchContext): Promise<LarkResearchStart | null> {
    if (this.stopped) throw new Error('lark_disabled');
    const settings = this.manager.lark?.settings?.().selfTriggers ?? defaultSelfTriggerSettings();
    let personal: { agent?: string | null; model?: string | null; directory?: string | null } | null = null;
    try { personal = await this.manager.personal.resolvedSettings(); }
    catch { /* A reachable remote target does not depend on this machine's personal agent. */ }

    const target = researchTargetOf(context);
    let reuseFallbackNote: string | undefined;
    if (canReuseTarget(target)) {
      const reused = await this.tryReuse(context, target, personal);
      if (reused.started) return reused.started;
      reuseFallbackNote = reused.fallbackNote;
    }

    const route = await resolveResearchRoute({
      context,
      settings,
      hosts: this.hosts,
      manager: this.manager,
      localAgent: personal?.agent ?? null,
      cache: this.routeCache,
      ...(this.options.now ? { now: this.options.now } : {}),
    });

    if (route.hostId !== 'local') {
      try {
        const nextRoute = reuseFallbackNote && !route.fallbackNote ? { ...route, fallbackNote: reuseFallbackNote } : route;
        return await this.startRemote(context, nextRoute, personal?.agent ?? null);
      } catch {
        const fallback: ResearchRoute = {
          ...this.localRoute(settings.cwd ?? null, route),
          fallbackNote: `原目标机器「${route.hostLabel}」当前离线/不可达，已自动回退本机调研`,
        };
        return this.startLocal(context, fallback, personal);
      }
    }
    const localRoute = reuseFallbackNote && !route.fallbackNote ? { ...route, fallbackNote: reuseFallbackNote } : route;
    return this.startLocal(context, localRoute, personal);
  }

  private async tryReuse(
    context: LarkResearchContext,
    target: ResearchReuseTarget,
    personal: { agent?: string | null; model?: string | null; directory?: string | null } | null,
  ): Promise<{ started: LarkResearchStart | null; fallbackNote?: string }> {
    this.ensureRemoteIndexLoaded();
    const skipped = new Set<string>();
    let fallbackNote: string | undefined;

    for (let attempt = 0; attempt < 5; attempt++) {
      const candidates = this.knownReuseCandidates(skipped);
      const match = findReusableResearchThread(candidates, target, this.now(), this.options.reuseWindowMs);
      if (!match) break;
      const { candidate, reason } = match;
      const key = this.remoteKey(candidate.hostId, candidate.threadId);
      skipped.add(key);
      if (candidate.hostId === 'local') {
        const started = await this.continueLocal(context, candidate.threadId, personal, reason);
        if (started) return { started };
        this.localTouch.delete(candidate.threadId);
        continue;
      }
      const host = this.hosts?.list().find(item => item.id === candidate.hostId);
      if (!host || host.status !== 'online') {
        fallbackNote = `原复用线程所在机器「${candidate.hostLabel || host?.label || candidate.hostId}」当前离线/不可达，已新建调研线程`;
        continue;
      }
      const started = await this.continueRemote(context, candidate, host.label || candidate.hostLabel || host.id, reason);
      if (started) return { started };
    }

    // Fall back to scanning online remote nodes only when local + persisted index had no usable match.
    const onlineRemote = (this.hosts?.list() ?? []).filter(host => host.status === 'online');
    if (onlineRemote.length && this.hosts) {
      const discovered = await this.discoverRemoteReuseCandidates(onlineRemote, skipped);
      const match = findReusableResearchThread(discovered, target, this.now(), this.options.reuseWindowMs);
      if (match) {
        const { candidate, reason } = match;
        const started = await this.continueRemote(context, candidate, candidate.hostLabel || candidate.hostId, reason);
        if (started) return { started };
      }
    }

    return { started: null, ...(fallbackNote ? { fallbackNote } : {}) };
  }

  private knownReuseCandidates(skipped: ReadonlySet<string>): ResearchReuseCandidate[] {
    const out: ResearchReuseCandidate[] = [];
    const localThreads = this.store.listThreads?.() ?? [];
    for (const thread of localThreads) {
      if (thread.archivedAt || !thread.researchTrigger) continue;
      if (skipped.has(this.remoteKey('local', thread.id))) continue;
      const touched = this.localTouch.get(thread.id) ?? 0;
      const updatedMs = Math.max(updatedAtMs(thread.updatedAt), touched);
      const candidate = this.candidateFromTrigger(thread.id, 'local', '本机', thread.researchTrigger, updatedMs);
      if (candidate) out.push(candidate);
    }
    for (const candidate of this.remoteIndex.values()) {
      if (candidate.archivedAt) continue;
      if (skipped.has(this.remoteKey(candidate.hostId, candidate.threadId))) continue;
      out.push(candidate);
    }
    return out;
  }

  private async discoverRemoteReuseCandidates(
    hosts: ReadonlyArray<{ id: string; label: string }>,
    skipped: ReadonlySet<string>,
  ): Promise<ResearchReuseCandidate[]> {
    const registry = this.hosts;
    if (!registry) return [];
    const groups = await Promise.all(hosts.map(async host => {
      try {
        const rows = await registry.call<RemoteThread[]>(host.id, 'GET', '/api/threads');
        if (!Array.isArray(rows)) return [];
        const found: ResearchReuseCandidate[] = [];
        for (const row of rows) {
          if (!row?.id || row.archivedAt || !row.researchTrigger) continue;
          if (skipped.has(this.remoteKey(host.id, row.id))) continue;
          const candidate = this.candidateFromTrigger(row.id, host.id, host.label || host.id, row.researchTrigger, row.updatedAt ?? 0);
          if (candidate) found.push(candidate);
        }
        return found;
      } catch {
        return [];
      }
    }));
    return groups.flat();
  }

  private candidateFromTrigger(
    threadId: string,
    hostId: string,
    hostLabel: string,
    trigger: ResearchTrigger,
    updatedAt: string | number,
  ): ResearchReuseCandidate | null {
    const kind: ResearchTriggerKind = trigger.kind === 'mention_draft' ? 'mention_draft' : 'self_trigger';
    const chatId = researchChatId(trigger.chatId);
    const topicKey = researchTopicKey(trigger.topicKey);
    const senderId = researchSenderId(trigger.senderId);
    if (!chatId && !topicKey && !senderId) return null;
    return {
      threadId,
      hostId,
      hostLabel,
      kind,
      ...(chatId ? { chatId } : {}),
      ...(topicKey ? { topicKey } : {}),
      ...(senderId ? { senderId } : {}),
      updatedAt,
    };
  }

  private ensureRemoteIndexLoaded(): void {
    if (this.remoteIndexLoaded) return;
    this.remoteIndexLoaded = true;
    try {
      const saved = this.store.hubSetting?.<unknown>(REMOTE_RESEARCH_INDEX_KEY, []);
      if (!Array.isArray(saved)) return;
      for (const item of saved) {
        if (!item || typeof item !== 'object') continue;
        const row = item as Partial<ResearchReuseCandidate>;
        if (typeof row.threadId !== 'string' || !row.threadId) continue;
        if (typeof row.hostId !== 'string' || !row.hostId || row.hostId === 'local') continue;
        const kind: ResearchTriggerKind = row.kind === 'mention_draft' ? 'mention_draft' : 'self_trigger';
        const chatId = researchChatId(row.chatId);
        const topicKey = researchTopicKey(row.topicKey);
        const senderId = researchSenderId(row.senderId);
        const updatedAt = typeof row.updatedAt === 'string' || typeof row.updatedAt === 'number' ? row.updatedAt : 0;
        if (!chatId && !topicKey && !senderId) continue;
        this.remoteIndex.set(this.remoteKey(row.hostId, row.threadId), {
          threadId: row.threadId,
          hostId: row.hostId,
          ...(typeof row.hostLabel === 'string' && row.hostLabel ? { hostLabel: row.hostLabel } : {}),
          kind,
          ...(chatId ? { chatId } : {}),
          ...(topicKey ? { topicKey } : {}),
          ...(senderId ? { senderId } : {}),
          updatedAt,
        });
      }
    } catch { /* Corrupted index degrades to fresh thread creation. */ }
  }

  private recordRemoteIndex(
    hostId: string,
    hostLabel: string,
    threadId: string,
    context: LarkResearchContext,
    trigger: ResearchTrigger | null,
  ): void {
    this.ensureRemoteIndexLoaded();
    const fallbackTarget = researchTargetOf(context);
    const kind: ResearchTriggerKind = trigger?.kind ?? fallbackTarget.kind;
    const chatId = researchChatId(trigger?.chatId ?? fallbackTarget.chatId);
    const topicKey = researchTopicKey(trigger?.topicKey ?? fallbackTarget.topicKey);
    const senderId = researchSenderId(trigger?.senderId ?? fallbackTarget.senderId);
    if (!chatId && !topicKey && !senderId) return;
    this.remoteIndex.set(this.remoteKey(hostId, threadId), {
      threadId,
      hostId,
      hostLabel,
      kind,
      ...(chatId ? { chatId } : {}),
      ...(topicKey ? { topicKey } : {}),
      ...(senderId ? { senderId } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    });
    this.saveRemoteIndex();
  }

  private removeRemoteIndex(hostId: string, threadId: string): void {
    this.ensureRemoteIndexLoaded();
    if (this.remoteIndex.delete(this.remoteKey(hostId, threadId))) {
      this.saveRemoteIndex();
    }
  }

  private saveRemoteIndex(): void {
    if (!this.store.saveHubSetting) return;
    const entries = [...this.remoteIndex.values()]
      .sort((a, b) => updatedAtMs(b.updatedAt) - updatedAtMs(a.updatedAt))
      .slice(0, MAX_REMOTE_INDEX_ENTRIES);
    this.remoteIndex.clear();
    for (const entry of entries) {
      this.remoteIndex.set(this.remoteKey(entry.hostId, entry.threadId), entry);
    }
    try { this.store.saveHubSetting(REMOTE_RESEARCH_INDEX_KEY, entries); }
    catch { /* Persistence errors must not block research execution. */ }
  }

  private originRef(context: LarkResearchContext): string {
    const id = context.trigger.id?.trim();
    if (id) return `lark-research:${id}`;
    return `lark-research:${this.now()}-${++this.jobSeq}`;
  }

  private addLocalJob(job: Job): void {
    const list = this.jobs.get(job.threadId) ?? [];
    list.push(job);
    this.jobs.set(job.threadId, list);
  }

  private removeLocalJob(job: Job): void {
    const list = this.jobs.get(job.threadId);
    if (!list) return;
    const next = list.filter(item => item !== job);
    if (next.length) this.jobs.set(job.threadId, next);
    else this.jobs.delete(job.threadId);
  }

  private reuseRoute(hostId: string, hostLabel: string, reason: 'topic' | 'chat_sender_window'): ResearchRoute {
    return {
      hostId,
      hostLabel,
      cwd: null,
      agent: null,
      reason: reason === 'topic' ? '复用同一飞书话题线程' : '复用同群同人 2h 内线程',
    };
  }

  private async continueLocal(
    context: LarkResearchContext,
    threadId: string,
    settings: { agent?: string | null; model?: string | null; directory?: string | null } | null,
    reason: 'topic' | 'chat_sender_window',
  ): Promise<LarkResearchStart | null> {
    const existing = this.store.getThread?.(threadId);
    if (this.store.getThread && (!existing || existing.archivedAt)) return null;
    const agentId = existing?.agent ?? settings?.agent ?? null;
    const model = existing?.model ?? settings?.model ?? null;
    const originRef = this.originRef(context);
    const job: Job = {
      id: `local-${++this.jobSeq}`,
      context,
      threadId,
      turnId: null,
      queuedId: null,
      originRef,
      settled: false,
    };
    this.addLocalJob(job);
    try {
      let modelSupportsImages = false;
      if (agentId && context.imageCount > 0) {
        try { modelSupportsImages = await this.manager.canSeeImages(agentId, model); }
        catch { modelSupportsImages = false; }
      }
      const images: LarkResearchImage[] = [];
      if (agentId && modelSupportsImages) {
        for (const image of context.images) {
          try {
            await this.manager.checkImages(agentId, model, [{ data: image.data }]);
            images.push(image);
          } catch { /* Skip an invalid picture without blocking the textual investigation. */ }
        }
      }
      const promptContext = { ...context, images };
      const route = this.reuseRoute('local', '本机', reason);
      const result = await this.manager.startTurn(threadId, {
        text: context.kind === 'mention_draft'
          ? buildMentionDraftPrompt(promptContext, { followUp: true })
          : buildResearchPrompt(promptContext, modelSupportsImages, { followUp: true }),
        ...researchTurnMetadata(promptContext, this.displayRoute(route)),
        ...(images.length ? { images: images.map(image => ({ data: image.data })) } : {}),
        queue: true,
        originRef,
        proactive: true,
      }, undefined, false, undefined, turnId => { job.turnId = turnId; });
      this.localTouch.set(threadId, this.now());
      if ('turnId' in result) {
        job.turnId = result.turnId;
        this.recoverTerminal(job);
        return { threadId, turnId: result.turnId, reused: true, hostId: 'local' };
      }
      if ('queued' in result && result.queued) {
        job.queuedId = result.id;
        return { threadId, turnId: '', reused: true, queued: true, queuedId: result.id, hostId: 'local' };
      }
      throw new Error('research_start_failed');
    } catch (error) {
      this.removeLocalJob(job);
      if (isThreadUnavailableError(error)) return null;
      if (error instanceof Error && /^(?:personal|research|lark)_[a-z_]+$/.test(error.message)) throw error;
      throw new Error('research_start_failed');
    }
  }

  private async continueRemote(
    context: LarkResearchContext,
    candidate: ResearchReuseCandidate,
    hostLabel: string,
    reason: 'topic' | 'chat_sender_window',
  ): Promise<LarkResearchStart | null> {
    const hosts = this.hosts;
    if (!hosts) return null;
    const { hostId, threadId } = candidate;
    let view: RemoteThread;
    try {
      view = await hosts.call<RemoteThread>(hostId, 'GET', `/api/threads/${encodeURIComponent(threadId)}`);
    } catch (error) {
      if (isThreadUnavailableError(error)) this.removeRemoteIndex(hostId, threadId);
      return null;
    }
    if (!view || view.archivedAt) {
      this.removeRemoteIndex(hostId, threadId);
      return null;
    }

    let vision = false;
    if (context.imageCount > 0 && view.agent) {
      try {
        const agents = await hosts.call<RemoteAgent[]>(hostId, 'GET', '/api/agents');
        const matched = Array.isArray(agents) ? agents.find(agent => agent?.id === view.agent) : undefined;
        vision = matched?.capabilities?.images === true;
      } catch { vision = false; }
    }
    const images = vision ? context.images : [];
    const promptContext = { ...context, images };
    const route = this.reuseRoute(hostId, hostLabel, reason);
    const originRef = this.originRef(context);
    let result: RemoteTurnStart;
    try {
      result = await hosts.call<RemoteTurnStart>(hostId, 'POST', `/api/threads/${encodeURIComponent(threadId)}/turns`, {
        text: context.kind === 'mention_draft'
          ? buildMentionDraftPrompt(promptContext, { followUp: true })
          : buildResearchPrompt(promptContext, vision, { followUp: true }),
        ...researchTurnMetadata(promptContext, this.displayRoute(route)),
        ...(images.length ? { images: images.map(image => ({ data: image.data })) } : {}),
        queue: true,
        originRef,
        proactive: true,
      });
    } catch (error) {
      if (isThreadUnavailableError(error)) this.removeRemoteIndex(hostId, threadId);
      return null;
    }
    if (!result?.turnId && !result?.queued) return null;

    this.recordRemoteIndex(hostId, hostLabel, threadId, context, view.researchTrigger ?? null);
    const id = `remote-${++this.jobSeq}`;
    const job: RemoteJob = {
      id,
      key: `${hostId}\0${threadId}\0${id}`,
      context,
      threadId,
      turnId: result.turnId ?? null,
      queuedId: result.queued ? (result.id ?? null) : null,
      originRef,
      settled: false,
      hostId,
      hostLabel,
      startedAt: this.now(),
      timer: null,
    };
    this.remoteJobs.set(job.key, job);
    void this.pollRemote(job);
    return {
      threadId,
      turnId: result.turnId ?? '',
      reused: true,
      hostId,
      ...(result.queued ? { queued: true, ...(result.id ? { queuedId: result.id } : {}) } : {}),
    };
  }

  private localRoute(cwd: string | null, route: ResearchRoute): ResearchRoute {
    return { hostId: 'local', hostLabel: '本机', cwd, agent: null, reason: route.reason };
  }

  private async startLocal(
    context: LarkResearchContext,
    route: ResearchRoute,
    settings: { agent?: string | null; model?: string | null; directory?: string | null } | null,
  ): Promise<LarkResearchStart> {
    if (!settings?.agent || !settings.directory) throw new Error('personal_agent_unavailable');
    const agents = await this.manager.listAgents();
    const selected = (route.agent && agents.find(item => item.id === route.agent && item.available !== false))
      || agents.find(item => item.id === settings.agent && item.available !== false);
    if (!selected) throw new Error('personal_agent_unavailable');
    const agentId = selected.id;
    const model = route.agent && route.agent !== settings.agent ? null : settings.model ?? null;
    const safety: MentionThreadOptions = context.kind === 'mention_draft'
      ? mentionResearchThreadOptions(selected.capabilities, this.mentionPermissionMode())
      : {};
    const { readonlyAuto, ...threadSafety } = safety;
    // A remote path must not be handed to the local daemon after an offline fallback.
    const configuredCwd = route.fallbackNote ? this.usableLocalCwd(route.cwd) : route.cwd;
    const useScratch = !configuredCwd && Boolean(this.manager.workdirsConfig?.().scratch);
    const researchTrigger = storedResearchTrigger(context, readonlyAuto);
    const thread = await this.manager.createThread({
      agent: agentId,
      cwd: configuredCwd ?? (useScratch ? '' : settings.directory),
      ...(useScratch ? { scratch: true } : {}),
      title: context.title,
      model,
      forkGroup: null,
      sectionId: null,
      researchTrigger,
      ...threadSafety,
    });
    const originRef = this.originRef(context);
    const job: Job = {
      id: `local-${++this.jobSeq}`,
      context,
      threadId: thread.id,
      turnId: null,
      queuedId: null,
      originRef,
      settled: false,
    };
    this.addLocalJob(job);
    try {
      let modelSupportsImages = false;
      if (context.imageCount > 0) {
        try { modelSupportsImages = await this.manager.canSeeImages(agentId, model); }
        catch { modelSupportsImages = false; }
      }
      const images: LarkResearchImage[] = [];
      if (modelSupportsImages) {
        for (const image of context.images) {
          try {
            await this.manager.checkImages(agentId, model, [{ data: image.data }]);
            images.push(image);
          } catch { /* Skip an invalid picture without blocking the textual investigation. */ }
        }
      }
      const promptContext = { ...context, images };
      const result = await this.manager.startTurn(thread.id, {
        text: context.kind === 'mention_draft'
          ? buildMentionDraftPrompt(promptContext)
          : buildResearchPrompt(promptContext, modelSupportsImages),
        ...researchTurnMetadata(promptContext, this.displayRoute(route)),
        ...(images.length ? { images: images.map(image => ({ data: image.data })) } : {}),
        originRef,
        proactive: true,
      }, undefined, false, undefined, turnId => { job.turnId = turnId; });
      if (!('turnId' in result)) throw new Error('research_start_failed');
      job.turnId = result.turnId;
      this.localTouch.set(thread.id, this.now());
      // A very fast turn can finish before startTurn resolves. Re-read its terminal event.
      this.recoverTerminal(job);
      return { threadId: thread.id, turnId: result.turnId };
    } catch (error) {
      this.removeLocalJob(job);
      if (error instanceof Error && /^(?:personal|research|lark)_[a-z_]+$/.test(error.message)) throw error;
      throw new Error('research_start_failed');
    }
  }

  private async startRemote(context: LarkResearchContext, route: ResearchRoute, localAgent: string | null): Promise<LarkResearchStart> {
    const hosts = this.hosts;
    if (!hosts || route.hostId === 'local') throw new Error('research_host_unavailable');
    const hostId = route.hostId;
    const agents = await hosts.call<RemoteAgent[]>(hostId, 'GET', '/api/agents');
    const available = Array.isArray(agents) ? agents.filter(agent => agent && agent.available !== false) : [];
    const agent = (route.agent && available.find(item => item.id === route.agent))
      || (localAgent && available.find(item => item.id === localAgent))
      || available[0];
    if (!agent) throw new Error('personal_agent_unavailable');

    const config = await hosts.call<{ workdirs?: string[]; scratch?: boolean }>(hostId, 'GET', '/api/config').catch(() => null);
    let cwd = route.cwd;
    let useScratch = false;
    if (!cwd) {
      if (config?.scratch) { cwd = ''; useScratch = true; }
      else cwd = config?.workdirs?.find(path => typeof path === 'string' && path.length > 0) ?? null;
    }
    if (cwd === null) throw new Error('research_directory_unavailable');

    const safety: MentionThreadOptions = context.kind === 'mention_draft'
      ? mentionResearchThreadOptions(agent.capabilities ?? {}, this.mentionPermissionMode())
      : {};
    const { readonlyAuto, ...threadSafety } = safety;
    const researchTrigger = storedResearchTrigger(context, readonlyAuto);
    const thread = await hosts.call<{ id?: string }>(hostId, 'POST', '/api/threads', {
      agent: agent.id,
      cwd,
      ...(useScratch ? { scratch: true } : {}),
      title: context.title,
      forkGroup: null,
      sectionId: null,
      researchTrigger,
      ...threadSafety,
    });
    if (!thread?.id) throw new Error('research_start_failed');

    const vision = agent.capabilities?.images === true;
    const images = vision ? context.images : [];
    const promptContext = { ...context, images };
    const originRef = this.originRef(context);
    const result = await hosts.call<RemoteTurnStart>(hostId, 'POST', `/api/threads/${encodeURIComponent(thread.id)}/turns`, {
      text: context.kind === 'mention_draft'
        ? buildMentionDraftPrompt(promptContext)
        : buildResearchPrompt(promptContext, vision),
      ...researchTurnMetadata(promptContext, this.displayRoute(route)),
      ...(images.length ? { images: images.map(image => ({ data: image.data })) } : {}),
      originRef,
      proactive: true,
    });
    if (!result?.turnId) throw new Error('research_start_failed');

    this.recordRemoteIndex(hostId, route.hostLabel, thread.id, context, researchTrigger);
    const id = `remote-${++this.jobSeq}`;
    const job: RemoteJob = {
      id,
      key: `${hostId}\0${thread.id}\0${id}`,
      context,
      threadId: thread.id,
      turnId: result.turnId,
      queuedId: null,
      originRef,
      settled: false,
      hostId,
      hostLabel: route.hostLabel,
      startedAt: this.now(),
      timer: null,
    };
    this.remoteJobs.set(job.key, job);
    void this.pollRemote(job);
    return { threadId: thread.id, turnId: result.turnId };
  }

  private displayRoute(route: ResearchRoute) {
    return { hostLabel: route.hostLabel, reason: route.reason, ...(route.fallbackNote ? { fallbackNote: route.fallbackNote } : {}) };
  }

  private usableLocalCwd(cwd: string | null): string | null {
    if (!cwd) return null;
    const allowed = this.manager.allowedWorkdirs;
    if (!allowed) return cwd;
    if (!isAbsolute(cwd) || !isWithinWorkdirs(resolve(cwd), allowed)) return null;
    try {
      const target = resolve(cwd);
      return existsSync(target) && statSync(target).isDirectory() ? target : null;
    } catch { return null; }
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }
  private mentionPermissionMode(): MentionDraftPermissionMode {
    return this.manager.lark?.mentionDraftSettings?.().permissionMode ?? 'readonly_auto';
  }
  private remoteKey(hostId: string, threadId: string): string { return `${hostId}\0${threadId}`; }

  private hasSiblingRemoteJob(job: RemoteJob): boolean {
    for (const other of this.remoteJobs.values()) {
      if (other !== job && !other.settled && other.hostId === job.hostId && other.threadId === job.threadId) return true;
    }
    return false;
  }

  private onEvent(event: StoredEvent): void {
    if (this.stopped || !event.threadId) return;
    const list = this.jobs.get(event.threadId);
    if (!list?.length) return;
    const active = list.filter(job => !job.settled);
    if (!active.length) return;

    if (event.type === 'turn.started' && event.turnId) {
      if (active.some(job => job.turnId === event.turnId)) return;
      const eventOriginRef = typeof event.data?.originRef === 'string' ? event.data.originRef : null;
      const matched = (eventOriginRef
        ? active.find(job => !job.turnId && job.originRef === eventOriginRef)
        : undefined)
        ?? active.find(job => !job.turnId);
      if (matched) matched.turnId = event.turnId;
      return;
    }

    if (!turnOutcome(event)) return;
    let job = event.turnId ? active.find(item => item.turnId === event.turnId) : undefined;
    if (!job) {
      if (event.turnId && active.some(item => item.turnId && item.turnId !== event.turnId) && !active.some(item => !item.turnId)) {
        return;
      }
      job = active.find(item => !item.turnId);
      if (job && event.turnId) job.turnId = event.turnId;
    }
    if (!job) return;
    this.settleLocal(job, event);
  }

  private recoverTerminal(job: Job): void {
    if (!job.turnId) return;
    try {
      const events = this.store.listTurnEvents(job.threadId, job.turnId);
      const terminal = [...events].reverse().find(event => event.turnId === job.turnId && turnOutcome(event));
      if (terminal) this.settleLocal(job, terminal);
    } catch { this.noteError('research_push_failed'); }
  }

  private noteError(code: string): void {
    try { this.onError?.(code); } catch { /* Status reporting must never break turn delivery. */ }
  }

  private settleLocal(job: Job, event: StoredEvent): void {
    if (job.settled) return;
    const outcome = turnOutcome(event);
    if (!outcome) return;
    job.settled = true;
    this.removeLocalJob(job);
    if (outcome.outcome !== 'ok') {
      if (outcome.outcome === 'error' || outcome.outcome === 'interrupted') this.noteError('research_turn_failed');
      return;
    }
    const turnId = job.turnId;
    if (!turnId) return;
    const events = this.store.listTurnEvents(job.threadId, turnId);
    const fullAnswer = turnAnswer(events, turnId, Number.MAX_SAFE_INTEGER);
    const answer = clip(fullAnswer, MAX_CARD_ANSWER_CHARS)
      || '调研已完成，打开线程查看结论与依据。';
    const metadata = draftMetadata(job.context, fullAnswer);
    const key = researchPushKey(job.context, job.threadId, turnId);
    try {
      const target = job.context.kind === 'mention_draft' ? metadata : researchReplySource(job.context);
      if (target) this.push.sendResearchBrief(key, job.context.title, answer, job.threadId, null, target);
      else this.push.sendResearchBrief(key, job.context.title, answer, job.threadId);
    } catch { this.noteError('research_push_failed'); }
  }

  private scheduleRemote(job: RemoteJob): void {
    if (job.settled || this.stopped) return;
    this.clearRemoteTimer(job);
    job.timer = setTimeout(() => { void this.pollRemote(job); }, this.options.remotePollIntervalMs);
    job.timer.unref?.();
  }

  private clearRemoteTimer(job: RemoteJob): void {
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
  }

  private async pollRemote(job: RemoteJob): Promise<void> {
    if (job.settled || this.stopped) return;
    this.clearRemoteTimer(job);
    if (this.now() - job.startedAt >= this.options.remoteTimeoutMs) {
      job.settled = true;
      this.remoteJobs.delete(job.key);
      this.noteError('research_turn_timeout');
      return;
    }
    try {
      const view = await this.hosts!.call<RemoteThread>(job.hostId, 'GET', `/api/threads/${encodeURIComponent(job.threadId)}`);
      if (job.settled || this.stopped) return;
      const siblings = this.hasSiblingRemoteJob(job);
      if (job.turnId && (view.waiting === true || view.status === 'running') && !siblings) {
        this.scheduleRemote(job);
        return;
      }
      if (view.status === 'error' && !siblings) {
        this.failRemote(job);
        return;
      }
      if (job.turnId && view.status !== 'error' && view.status !== 'idle' && view.status !== 'done' && view.status !== 'completed' && !siblings) {
        this.scheduleRemote(job);
        return;
      }
      const events = await this.hosts!.call<StoredEvent[]>(
        job.hostId, 'GET', `/api/threads/${encodeURIComponent(job.threadId)}/events?all`,
      );
      if (job.settled || this.stopped) return;
      const rows = Array.isArray(events) ? events : [];
      if (!job.turnId) {
        const started = rows.find(event =>
          event?.type === 'turn.started'
          && typeof event.turnId === 'string'
          && event.turnId.length > 0
          && event.data?.originRef === job.originRef);
        if (!started?.turnId) {
          this.scheduleRemote(job);
          return;
        }
        job.turnId = started.turnId;
      }
      const terminal = [...rows].reverse().find(event => event?.turnId === job.turnId && turnOutcome(event));
      if (!terminal) {
        if (view.status === 'error' && !siblings) { this.failRemote(job); return; }
        // A briefly idle view can race the first stored turn events. Never send an empty success card.
        this.scheduleRemote(job);
        return;
      }
      const outcome = turnOutcome(terminal);
      if (outcome && outcome.outcome !== 'ok') { this.failRemote(job); return; }
      this.completeRemote(job, rows);
    } catch {
      // A relay blip is retried until the bounded tracking window expires.
      this.scheduleRemote(job);
    }
  }

  private failRemote(job: RemoteJob): void {
    if (job.settled) return;
    job.settled = true;
    this.clearRemoteTimer(job);
    this.remoteJobs.delete(job.key);
    this.noteError('research_turn_failed');
  }

  private completeRemote(job: RemoteJob, events: StoredEvent[]): void {
    if (job.settled) return;
    job.settled = true;
    this.clearRemoteTimer(job);
    this.remoteJobs.delete(job.key);
    if (!job.turnId) return;
    const fullAnswer = turnAnswer(events, job.turnId, Number.MAX_SAFE_INTEGER);
    const answer = clip(fullAnswer, MAX_CARD_ANSWER_CHARS)
      || '调研已完成，打开远端线程查看结论与依据。';
    const metadata = draftMetadata(job.context, fullAnswer);
    const key = researchPushKey(job.context, job.threadId, job.turnId);
    try {
      const target = job.context.kind === 'mention_draft' ? metadata : researchReplySource(job.context);
      if (target) this.push.sendResearchBrief(key, job.context.title, answer, job.threadId, job.hostId, target);
      else this.push.sendResearchBrief(key, job.context.title, answer, job.threadId, job.hostId);
    } catch { this.noteError('research_push_failed'); }
  }
}
