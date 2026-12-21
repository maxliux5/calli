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
import type { ResearchTrigger } from './research-trigger.js';

const MAX_CARD_ANSWER_CHARS = 1800;
const DEFAULT_REMOTE_POLL_MS = 5_000;
const DEFAULT_REMOTE_TIMEOUT_MS = 30 * 60_000;
const clip = (text: string, max: number) => [...text.trim()].slice(0, max).join('');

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
type Job = { context: LarkResearchContext; threadId: string; turnId: string | null; settled: boolean };
type RemoteJob = Job & {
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
  if (readonlyAuto === true) {
    return trigger
      ? { ...trigger, readonlyAuto: true }
      : { phrase: '@提及调研', kind: 'mention_draft', readonlyAuto: true };
  }
  return trigger;
}
type RemoteThread = { id?: string; status?: string; waiting?: boolean; failure?: unknown };
type RemoteTurnStart = { turnId?: string; queued?: boolean; id?: string };

export interface LarkResearchCoordinatorOptions {
  remotePollIntervalMs?: number;
  remoteTimeoutMs?: number;
  now?: () => number;
  routeCache?: ResearchRouteCache;
}

/** Owns only the first turn of each visible research thread and its single completion card. */
export class LarkResearchCoordinator {
  private readonly jobs = new Map<string, Job>();
  private readonly remoteJobs = new Map<string, RemoteJob>();
  private readonly routeCache: ResearchRouteCache;
  private readonly options: Required<Pick<LarkResearchCoordinatorOptions, 'remotePollIntervalMs' | 'remoteTimeoutMs'>> & LarkResearchCoordinatorOptions;
  private hosts: ResearchRouteHosts | null;
  private readonly unsubscribe: () => void;
  private stopped = false;

  constructor(
    private readonly store: Pick<Store, 'listTurnEvents'>,
    private readonly manager: Manager,
    private readonly push: Pick<PushService, 'sendResearchBrief'>,
    private readonly onError?: (code: string) => void,
    hostsOrOptions?: ResearchRouteHosts | LarkResearchCoordinatorOptions,
    maybeOptions: LarkResearchCoordinatorOptions = {},
  ) {
    const hosts = hostsOrOptions && typeof (hostsOrOptions as ResearchRouteHosts).call === 'function'
      ? hostsOrOptions as ResearchRouteHosts
      : null;
    const options = hosts ? maybeOptions : (hostsOrOptions as LarkResearchCoordinatorOptions | undefined) ?? {};
    this.hosts = hosts;
    this.options = {
      ...options,
      remotePollIntervalMs: options.remotePollIntervalMs ?? DEFAULT_REMOTE_POLL_MS,
      remoteTimeoutMs: options.remoteTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS,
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
        return await this.startRemote(context, route, personal?.agent ?? null);
      } catch {
        const fallback: ResearchRoute = {
          ...this.localRoute(settings.cwd ?? null, route),
          fallbackNote: `原目标机器「${route.hostLabel}」当前离线/不可达，已自动回退本机调研`,
        };
        return this.startLocal(context, fallback, personal);
      }
    }
    return this.startLocal(context, route, personal);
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
    const thread = await this.manager.createThread({
      agent: agentId,
      cwd: configuredCwd ?? (useScratch ? '' : settings.directory),
      ...(useScratch ? { scratch: true } : {}),
      title: context.title,
      model,
      forkGroup: null,
      sectionId: null,
      researchTrigger: storedResearchTrigger(context, readonlyAuto),
      ...threadSafety,
    });
    const job: Job = { context, threadId: thread.id, turnId: null, settled: false };
    this.jobs.set(thread.id, job);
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
        proactive: true,
      }, undefined, false, undefined, turnId => { job.turnId = turnId; });
      if (!('turnId' in result)) throw new Error('research_start_failed');
      job.turnId = result.turnId;
      // A very fast turn can finish before startTurn resolves. Re-read its terminal event.
      this.recoverTerminal(job);
      return { threadId: thread.id, turnId: result.turnId };
    } catch (error) {
      this.jobs.delete(thread.id);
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
    const thread = await hosts.call<{ id?: string }>(hostId, 'POST', '/api/threads', {
      agent: agent.id,
      cwd,
      ...(useScratch ? { scratch: true } : {}),
      title: context.title,
      forkGroup: null,
      sectionId: null,
      researchTrigger: storedResearchTrigger(context, readonlyAuto),
      ...threadSafety,
    });
    if (!thread?.id) throw new Error('research_start_failed');

    const vision = agent.capabilities?.images === true;
    const images = vision ? context.images : [];
    const promptContext = { ...context, images };
    const result = await hosts.call<RemoteTurnStart>(hostId, 'POST', `/api/threads/${encodeURIComponent(thread.id)}/turns`, {
      text: context.kind === 'mention_draft'
        ? buildMentionDraftPrompt(promptContext)
        : buildResearchPrompt(promptContext, vision),
      ...researchTurnMetadata(promptContext, this.displayRoute(route)),
      ...(images.length ? { images: images.map(image => ({ data: image.data })) } : {}),
      proactive: true,
    });
    if (!result?.turnId) throw new Error('research_start_failed');

    const job: RemoteJob = {
      context,
      threadId: thread.id,
      turnId: result.turnId,
      settled: false,
      hostId,
      hostLabel: route.hostLabel,
      startedAt: this.now(),
      timer: null,
    };
    this.remoteJobs.set(this.remoteKey(hostId, thread.id), job);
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

  private onEvent(event: StoredEvent): void {
    if (this.stopped || !event.threadId) return;
    const job = this.jobs.get(event.threadId);
    if (!job || job.settled) return;
    if (job.turnId && event.turnId && event.turnId !== job.turnId) return;
    if (!job.turnId && event.turnId) job.turnId = event.turnId;
    if (!turnOutcome(event)) return;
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
    this.jobs.delete(job.threadId);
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
      this.remoteJobs.delete(this.remoteKey(job.hostId, job.threadId));
      this.noteError('research_turn_timeout');
      return;
    }
    try {
      const view = await this.hosts!.call<RemoteThread>(job.hostId, 'GET', `/api/threads/${encodeURIComponent(job.threadId)}`);
      if (job.settled || this.stopped) return;
      if (view.waiting === true || view.status === 'running') { this.scheduleRemote(job); return; }
      if (view.status === 'error') { this.failRemote(job); return; }
      if (view.status !== 'idle' && view.status !== 'done' && view.status !== 'completed') {
        this.scheduleRemote(job);
        return;
      }
      const events = await this.hosts!.call<StoredEvent[]>(
        job.hostId, 'GET', `/api/threads/${encodeURIComponent(job.threadId)}/events?all`,
      );
      if (job.settled || this.stopped) return;
      const rows = Array.isArray(events) ? events : [];
      const terminal = [...rows].reverse().find(event => event?.turnId === job.turnId && turnOutcome(event));
      if (!terminal) {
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
    this.remoteJobs.delete(this.remoteKey(job.hostId, job.threadId));
    this.noteError('research_turn_failed');
  }

  private completeRemote(job: RemoteJob, events: StoredEvent[]): void {
    if (job.settled) return;
    job.settled = true;
    this.clearRemoteTimer(job);
    this.remoteJobs.delete(this.remoteKey(job.hostId, job.threadId));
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
