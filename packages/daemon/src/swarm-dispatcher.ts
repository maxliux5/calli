import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.js';
import { isTopicChild, type TopicSupervision } from './topic-supervision.js';
import { resolveDispatchPolicy } from './dispatch-defaults.js';
import type { Store } from './store.js';
import type { StoredEvent } from './events.js';
import type { ThreadManager } from './threads.js';

export const SWARM_SETTINGS_KEY = 'swarm.settings';
export const SWARM_TIERS = ['director', 'codeWorker', 'readWorker', 'reviewer'] as const;
export type SwarmTierName = (typeof SWARM_TIERS)[number];
export type SwarmMode = 'read' | 'write';
export type SwarmBreakerState = 'closed' | 'throttled' | 'halted';
export type SwarmTaskStatus = 'queued' | 'starting' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface SwarmTierTarget {
  agent?: string;
  model?: string;
  effort?: string;
}

export interface SwarmSettings {
  enabled: boolean;
  maxConcurrentRead: number;
  maxConcurrentWrite: number;
  maxTasksPerBatch: number;
  tiers: Partial<Record<SwarmTierName, SwarmTierTarget>>;
  circuitBreaker: {
    throttleOn429: boolean;
    haltOn403: boolean;
  };
}

export interface SwarmTaskInput {
  tag: string;
  prompt: string;
  tier?: SwarmTierName;
  mode: SwarmMode;
  worktree: boolean;
  doneWhen?: string;
  agent?: string;
  model?: string;
  effort?: string;
}

export interface SwarmTask extends Omit<SwarmTaskInput, 'agent' | 'model' | 'effort'> {
  id: string;
  status: SwarmTaskStatus;
  threadId: string | null;
  error: string | null;
  errorKind: '403' | '429' | 'other' | null;
  target: ResolvedSwarmTarget;
  agent: string | null;
  model: string | null;
  effort: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface SwarmBatch {
  id: string;
  ownerId: string;
  goal: string | null;
  status: 'running' | 'completed' | 'partial' | 'cancelled';
  breakerState: SwarmBreakerState;
  tasks: SwarmTask[];
  error: { kind: '403'; message: string; threadId: string | null } | null;
  lastTrip: { kind: '403' | '429'; message: string; threadId: string | null; at: string } | null;
  throttleUntil?: number;
  createdAt: string;
  updatedAt: string;
}

export interface SwarmBatchView extends SwarmBatch {
  total: number;
  queued: number;
  running: number;
  completed: number;
  counts: {
    total: number;
    queued: number;
    starting: number;
    running: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    completed: number;
  };
}

export interface ResolvedSwarmTarget {
  tier: SwarmTierName;
  agent?: string;
  model?: string;
  effort?: string;
}

const LIMITS = {
  maxConcurrentRead: [1, 8],
  maxConcurrentWrite: [1, 4],
  maxTasksPerBatch: [1, 12],
} as const;
const DEFAULT_THROTTLE_BACKOFF_MS = 2_000;
const MAX_RETAINED_BATCHES = 50;
const MAX_TERMINAL_EVENTS = 500;

function invalid(message: string): never {
  throw new HttpError(400, message);
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') invalid(`${field} must be a string`);
  const text = value.trim();
  if (text.length > max) invalid(`${field} exceeds ${max} characters`);
  return text || undefined;
}

function integerInRange(value: unknown, field: keyof typeof LIMITS): number {
  const [min, max] = LIMITS[field];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    invalid(`${field} must be an integer from ${min} to ${max}`);
  }
  return value;
}

/** Validates the complete public settings shape. Empty tier strings mean “inherit dispatch defaults”. */
export function parseSwarmSettings(raw: unknown, base?: SwarmSettings): SwarmSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('swarm settings must be an object');
  const value = raw as Record<string, unknown>;
  const settings: SwarmSettings = base
    ? { ...base, tiers: { ...base.tiers }, circuitBreaker: { ...base.circuitBreaker } }
    : defaultSwarmSettings();

  if (value.enabled !== undefined) {
    if (typeof value.enabled !== 'boolean') invalid('enabled must be a boolean');
    settings.enabled = value.enabled;
  }
  for (const key of Object.keys(LIMITS) as Array<keyof typeof LIMITS>) {
    if (value[key] !== undefined) settings[key] = integerInRange(value[key], key);
  }
  if (value.tiers !== undefined) {
    if (!value.tiers || typeof value.tiers !== 'object' || Array.isArray(value.tiers)) invalid('tiers must be an object');
    const tiers: SwarmSettings['tiers'] = {};
    for (const name of SWARM_TIERS) {
      const rawTier = (value.tiers as Record<string, unknown>)[name];
      if (rawTier === undefined) {
        if (settings.tiers[name]) tiers[name] = { ...settings.tiers[name] };
        continue;
      }
      if (!rawTier || typeof rawTier !== 'object' || Array.isArray(rawTier)) invalid(`tiers.${name} must be an object`);
      const tier = rawTier as Record<string, unknown>;
      const agent = optionalText(tier.agent, `tiers.${name}.agent`, 200);
      const model = optionalText(tier.model, `tiers.${name}.model`, 200);
      const effort = optionalText(tier.effort, `tiers.${name}.effort`, 40);
      tiers[name] = { ...(agent ? { agent } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    }
    settings.tiers = tiers;
  }
  if (value.circuitBreaker !== undefined) {
    if (!value.circuitBreaker || typeof value.circuitBreaker !== 'object' || Array.isArray(value.circuitBreaker)) {
      invalid('circuitBreaker must be an object');
    }
    const breaker = value.circuitBreaker as Record<string, unknown>;
    for (const key of ['throttleOn429', 'haltOn403'] as const) {
      if (breaker[key] !== undefined) {
        if (typeof breaker[key] !== 'boolean') invalid(`circuitBreaker.${key} must be a boolean`);
        settings.circuitBreaker[key] = breaker[key];
      }
    }
  }
  return settings;
}

export function defaultSwarmSettings(): SwarmSettings {
  return {
    enabled: true,
    maxConcurrentRead: 4,
    maxConcurrentWrite: 3,
    maxTasksPerBatch: 8,
    tiers: {},
    circuitBreaker: { throttleOn429: true, haltOn403: true },
  };
}

export function readSwarmSettings(store: Store): SwarmSettings {
  const fallback = defaultSwarmSettings();
  const raw = store.hubSetting<unknown>(SWARM_SETTINGS_KEY, fallback);
  try {
    return parseSwarmSettings(raw);
  } catch {
    return fallback;
  }
}

/** Explicit task fields win over the selected role; empty role fields inherit ordinary dispatch. */
export function resolveSwarmTarget(
  task: Pick<SwarmTaskInput, 'tier' | 'mode'> & { agent?: string | null; model?: string | null; effort?: string | null },
  settings: SwarmSettings,
): ResolvedSwarmTarget {
  const tierName = task.tier ?? (task.mode === 'write' ? 'codeWorker' : 'readWorker');
  const tier = settings.tiers[tierName] ?? {};
  return {
    tier: tierName,
    agent: task.agent || tier.agent,
    model: task.model || tier.model,
    effort: task.effort || tier.effort,
  };
}

export function classifySwarmError(message: unknown, status?: number): '403' | '429' | 'other' {
  const text = String(message ?? '');
  if (status === 403 || /\b403\b|access\s+denied|account\s+banned|\bforbidden\b/i.test(text)) return '403';
  if (status === 429 || /\b429\b|rate[ -]?limit|too\s+many\s+requests/i.test(text)) return '429';
  return 'other';
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function promptFor(goal: string | null, task: Pick<SwarmTaskInput, 'prompt' | 'doneWhen'>): string {
  const boundary = 'Swarm boundary: execute only this task. Do not spawn or supervise child branches; do not modify unrelated work. Finish with verifiable evidence and a [进度] 待验收：... status line.';
  const objective = goal ? `Overall goal:\n${goal}\n\n` : '';
  const done = task.doneWhen ? `\n\nAcceptance evidence:\n${task.doneWhen}` : '';
  return `${objective}${task.prompt}${done}\n\n${boundary}`;
}

interface TerminalEvent {
  type: 'done' | 'error';
  message: string;
  stopReason: string | null;
}

export class SwarmDispatcher {
  private readonly batches = new Map<string, SwarmBatch>();
  private readonly byThread = new Map<string, { batchId: string; taskId: string }>();
  private readonly terminals = new Map<string, TerminalEvent>();
  private readonly pumping = new Set<string>();
  private readonly pumpAgain = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly unsubscribe: () => void;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly manager: ThreadManager,
    private readonly supervision: TopicSupervision,
    private readonly throttleBackoffMs = DEFAULT_THROTTLE_BACKOFF_MS,
  ) {
    this.unsubscribe = manager.subscribe(event => this.onEvent(event));
  }

  settings(): SwarmSettings {
    return readSwarmSettings(this.store);
  }

  saveSettings(raw: unknown): SwarmSettings {
    const next = parseSwarmSettings(raw, this.settings());
    this.store.saveHubSetting(SWARM_SETTINGS_KEY, next);
    if (next.enabled) {
      for (const batch of this.batches.values()) {
        if (batch.ownerId) this.requestPump(batch);
      }
    }
    return next;
  }

  /** Creates a batch after all cheap validation, then fills the available concurrency slots. */
  async create(owner: string, raw: unknown): Promise<SwarmBatchView> {
    const thread = this.manager.getThread(owner);
    if (isTopicChild(thread)) {
      throw new HttpError(409, 'any topic child branch cannot start a swarm or nested child branches');
    }
    this.supervision.assertIsTopicSupervisor(owner);
    const settings = this.settings();
    if (!settings.enabled) throw new HttpError(409, 'swarm execution is disabled in settings');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('swarm request must be an object');
    const body = raw as Record<string, unknown>;
    if (!Array.isArray(body.tasks)) invalid('tasks must be an array');
    if (body.tasks.length > settings.maxTasksPerBatch) {
      throw new HttpError(400, `tasks exceeds maxTasksPerBatch (${settings.maxTasksPerBatch})`);
    }
    if (!body.tasks.length) invalid('tasks must not be empty');
    const goal = optionalText(body.goal, 'goal', 4000) ?? null;
    const now = new Date().toISOString();
    const tasks = body.tasks.map((entry, index) => this.parseTask(entry, index, now, settings));
    for (const [index, task] of tasks.entries()) {
      if (promptFor(goal, task).length > 16_000) {
        invalid(`tasks[${index}].prompt exceeds 16000 characters after goal, acceptance criteria and swarm boundary are added`);
      }
    }
    await this.preflightAgents(owner, thread.agent, tasks);
    const batch: SwarmBatch = {
      id: `swarm-${randomUUID()}`,
      ownerId: owner,
      goal,
      status: 'running',
      breakerState: 'closed',
      tasks,
      error: null,
      lastTrip: null,
      createdAt: now,
      updatedAt: now,
    };
    this.batches.set(batch.id, batch);
    this.prune(owner);
    await this.pumpOwner(owner);
    return this.view(batch);
  }

  /** Resolves targets before accepting a batch, so a missing agent cannot fail every queued task later. */
  private async preflightAgents(owner: string, ownerAgent: string, tasks: SwarmTask[]): Promise<void> {
    const agents = await this.manager.listAgents();
    const available = agents.filter(agent => agent.available);
    const visible = available.filter(agent => !agent.hidden);
    const candidates = visible.length ? visible : available;
    const availableIds = new Set(available.map(agent => agent.id));
    const candidateIds = new Set(candidates.map(agent => agent.id));
    const policy = resolveDispatchPolicy(this.supervision.dispatchSettings(), owner);
    const hasUsablePolicy = Boolean(policy && candidateIds.has(policy.choice.agent));
    const hasSingleCandidate = candidates.length === 1;
    const ownerAvailable = availableIds.has(ownerAgent);

    for (const [index, task] of tasks.entries()) {
      const requested = task.target.agent;
      if (requested) {
        if (!availableIds.has(requested)) invalid(`tasks[${index}].agent is not available: ${requested}`);
        continue;
      }
      // spawn() applies a usable dispatch default or its sole candidate. Otherwise use the
      // topic's own agent instead of dropping an unattended batch into the interactive picker.
      if (hasUsablePolicy || hasSingleCandidate) continue;
      if (ownerAvailable) {
        task.target.agent = ownerAgent;
        continue;
      }
      invalid(`tasks[${index}] has no available agent; configure a swarm agent or dispatch default`);
    }
  }

  private parseTask(raw: unknown, index: number, now: string, settings: SwarmSettings): SwarmTask {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(`tasks[${index}] must be an object`);
    const value = raw as Record<string, unknown>;
    const tag = optionalText(value.tag, `tasks[${index}].tag`, 80);
    const prompt = optionalText(value.prompt, `tasks[${index}].prompt`, 16_000);
    if (!tag) invalid(`tasks[${index}].tag is required`);
    if (!prompt) invalid(`tasks[${index}].prompt is required`);
    const mode = value.mode === undefined ? 'read' : value.mode;
    if (mode !== 'read' && mode !== 'write') invalid(`tasks[${index}].mode must be read or write`);
    const tier = value.tier === undefined ? undefined : value.tier;
    if (tier !== undefined && !SWARM_TIERS.includes(tier as SwarmTierName)) {
      invalid(`tasks[${index}].tier is invalid`);
    }
    if (value.worktree !== undefined && typeof value.worktree !== 'boolean') {
      invalid(`tasks[${index}].worktree must be a boolean`);
    }
    if (value.doneWhen !== undefined && typeof value.doneWhen !== 'string') {
      invalid(`tasks[${index}].doneWhen must be a string`);
    }
    const doneWhen = optionalText(value.doneWhen, `tasks[${index}].doneWhen`, 1000);
    const agent = optionalText(value.agent, `tasks[${index}].agent`, 200);
    const model = optionalText(value.model, `tasks[${index}].model`, 200);
    const effort = optionalText(value.effort, `tasks[${index}].effort`, 40);
    return {
      id: `task-${index + 1}`,
      tag,
      prompt,
      mode,
      ...(tier ? { tier: tier as SwarmTierName } : {}),
      // Write tasks are isolated by default; an explicit false remains an intentional override.
      worktree: value.worktree === undefined ? mode === 'write' : value.worktree,
      ...(doneWhen ? { doneWhen } : {}),
      ...(agent ? { agent } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      status: 'queued',
      threadId: null,
      error: null,
      errorKind: null,
      target: resolveSwarmTarget({ mode, ...(tier ? { tier: tier as SwarmTierName } : {}), ...(agent ? { agent } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) }, settings),
      agent: null,
      model: null,
      effort: null,
      createdAt: now,
      startedAt: null,
      endedAt: null,
    };
  }

  /** All retained batches for one topic, newest first. */
  list(owner: string): { batches: SwarmBatchView[]; active: SwarmBatchView[] } {
    this.manager.getThread(owner);
    const batches = [...this.batches.values()]
      .filter(batch => batch.ownerId === owner)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(batch => this.view(batch));
    return { batches, active: batches.filter(batch => this.isActive(batch)) };
  }

  get(owner: string, batchId: string): SwarmBatchView {
    this.manager.getThread(owner);
    return this.view(this.requireBatch(owner, batchId));
  }

  async cancelQueued(owner: string, batchId: string): Promise<SwarmBatchView> {
    this.supervision.assertIsTopicSupervisor(owner);
    const batch = this.requireBatch(owner, batchId);
    const now = new Date().toISOString();
    for (const task of batch.tasks) {
      if (task.status !== 'queued') continue;
      task.status = 'cancelled';
      task.endedAt = now;
    }
    this.clearThrottleTimer(batch.id);
    this.refreshBatch(batch);
    await this.pumpOwner(owner);
    return this.view(batch);
  }

  async resetBreaker(owner: string, batchId: string): Promise<SwarmBatchView> {
    this.supervision.assertIsTopicSupervisor(owner);
    const batch = this.requireBatch(owner, batchId);
    this.clearThrottleTimer(batch.id);
    batch.breakerState = 'closed';
    batch.error = null;
    this.refreshBatch(batch);
    await this.pumpOwner(owner);
    return this.view(batch);
  }

  dispose(): void {
    this.closed = true;
    this.unsubscribe();
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const timer of this.recoveryTimers.values()) clearTimeout(timer);
    this.timers.clear();
    this.recoveryTimers.clear();
  }

  private requireBatch(owner: string, batchId: string): SwarmBatch {
    const batch = this.batches.get(batchId);
    if (!batch || batch.ownerId !== owner) throw new HttpError(404, 'swarm batch not found');
    return batch;
  }

  private isActive(batch: SwarmBatch): boolean {
    return batch.tasks.some(task => task.status === 'queued' || task.status === 'starting' || task.status === 'running');
  }

  private view(batch: SwarmBatch): SwarmBatchView {
    this.refreshBatch(batch);
    const tasks = batch.tasks;
    const queued = tasks.filter(task => task.status === 'queued').length;
    const starting = tasks.filter(task => task.status === 'starting').length;
    const running = tasks.filter(task => task.status === 'running').length + starting;
    const succeeded = tasks.filter(task => task.status === 'succeeded').length;
    const failed = tasks.filter(task => task.status === 'failed').length;
    const cancelled = tasks.filter(task => task.status === 'cancelled').length;
    const completed = succeeded + failed + cancelled;
    return {
      ...structuredClone(batch),
      total: tasks.length,
      queued,
      running,
      completed,
      counts: { total: tasks.length, queued, starting, running, succeeded, failed, cancelled, completed },
    };
  }

  private refreshBatch(batch: SwarmBatch): void {
    const now = new Date().toISOString();
    if (!this.isActive(batch)) {
      const failed = batch.tasks.some(task => task.status === 'failed');
      const cancelled = batch.tasks.some(task => task.status === 'cancelled');
      batch.status = failed ? 'partial' : cancelled ? 'cancelled' : 'completed';
    } else {
      batch.status = 'running';
    }
    batch.updatedAt = now;
  }

  private requestPump(batch: SwarmBatch): void {
    if (this.closed) return;
    if (this.pumping.has(batch.id)) {
      this.pumpAgain.add(batch.id);
      return;
    }
    void this.pump(batch).catch(() => undefined);
  }

  private async pumpOwner(owner: string): Promise<void> {
    const batches = [...this.batches.values()].filter(batch => batch.ownerId === owner);
    await Promise.all(batches.map(batch => this.pump(batch)));
  }

  private async pump(batch: SwarmBatch): Promise<void> {
    if (this.closed || this.pumping.has(batch.id)) {
      if (this.pumping.has(batch.id)) this.pumpAgain.add(batch.id);
      return;
    }
    this.pumping.add(batch.id);
    try {
      let failedLaunch = false;
      do {
        this.pumpAgain.delete(batch.id);
        failedLaunch = false;
        if (batch.breakerState === 'halted') break;
        if (!this.isActive(batch)) break;
        if (batch.breakerState === 'throttled') {
          const remaining = (batch.throttleUntil ?? 0) - Date.now();
          if (remaining > 0) {
            this.scheduleThrottle(batch, remaining);
            break;
          }
          batch.throttleUntil = undefined;
        }

        const settings = this.settings();
        const ownerBatches = [...this.batches.values()].filter(other => other.ownerId === batch.ownerId);
        const active = ownerBatches.flatMap(other => other.tasks).filter(task => task.status === 'starting' || task.status === 'running');
        const totalLimit = settings.maxConcurrentRead + settings.maxConcurrentWrite;
        const activeRead = active.filter(task => task.mode === 'read').length;
        const activeWrite = active.filter(task => task.mode === 'write').length;
        const activeTotal = active.length;
        const launches: Array<Promise<boolean>> = [];
        const planned: SwarmTask[] = [];

        for (const task of batch.tasks) {
          if (task.status !== 'queued') continue;
          if (activeTotal + planned.length >= totalLimit) break;
          const modeActive = task.mode === 'read'
            ? activeRead + planned.filter(item => item.mode === 'read').length
            : activeWrite + planned.filter(item => item.mode === 'write').length;
          const modeLimit = batch.breakerState === 'throttled'
            ? 1
            : task.mode === 'read' ? settings.maxConcurrentRead : settings.maxConcurrentWrite;
          if (modeActive >= modeLimit) continue;
          task.status = 'starting';
          task.startedAt = new Date().toISOString();
          planned.push(task);
          this.refreshBatch(batch);
          launches.push(this.launch(batch, task));
        }
        if (!launches.length) break;
        const results = await Promise.all(launches);
        failedLaunch = results.some(ok => !ok);
      } while (failedLaunch || this.pumpAgain.has(batch.id));
      this.refreshBatch(batch);
      this.manager.notifyCoordination(batch.ownerId);
    } finally {
      this.pumping.delete(batch.id);
      if (this.pumpAgain.has(batch.id)) {
        this.pumpAgain.delete(batch.id);
        this.requestPump(batch);
      }
    }
  }

  private async launch(batch: SwarmBatch, task: SwarmTask): Promise<boolean> {
    const target = task.target;
    try {
      const spawned = await this.supervision.spawn(batch.ownerId, {
        text: promptFor(batch.goal, task),
        tag: task.tag,
        ...(task.doneWhen ? { doneWhen: task.doneWhen } : {}),
        worktree: task.worktree,
        ...(target.agent ? { agent: target.agent } : {}),
        ...(target.model ? { model: target.model } : {}),
        ...(target.effort ? { effort: target.effort } : {}),
        swarm: true,
      });
      const threadId = String(spawned.id ?? '');
      if (!threadId) throw new Error('swarm spawn returned no thread id');
      task.threadId = threadId;
      task.agent = typeof spawned.agent === 'string' ? spawned.agent : target.agent ?? null;
      task.model = typeof spawned.model === 'string' ? spawned.model : target.model ?? null;
      task.effort = typeof spawned.effort === 'string' ? spawned.effort : target.effort ?? null;
      task.status = 'running';
      this.byThread.set(threadId, { batchId: batch.id, taskId: task.id });
      const early = this.terminals.get(threadId);
      if (early) this.settleFromTerminal(batch, task, early);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = error instanceof HttpError ? error.status : undefined;
      this.failTask(batch, task, message, classifySwarmError(message, status));
      return false;
    }
  }

  private failTask(batch: SwarmBatch, task: SwarmTask, message: string, kind: '403' | '429' | 'other'): void {
    task.status = 'failed';
    task.error = clip(message, 800);
    task.errorKind = kind;
    task.endedAt = new Date().toISOString();
    this.tripBreaker(batch, task, kind, message);
  }

  private tripBreaker(batch: SwarmBatch, task: SwarmTask, kind: '403' | '429' | 'other', message: string): void {
    const settings = this.settings();
    const at = new Date().toISOString();
    if (kind === '403' && settings.circuitBreaker.haltOn403) {
      batch.breakerState = 'halted';
      batch.error = { kind: '403', message: clip(message, 800), threadId: task.threadId };
      batch.lastTrip = { kind, message: clip(message, 800), threadId: task.threadId, at };
      this.clearThrottleTimer(batch.id);
      return;
    }
    if (kind === '429' && settings.circuitBreaker.throttleOn429) {
      this.clearThrottleTimer(batch.id);
      batch.breakerState = 'throttled';
      batch.throttleUntil = Date.now() + this.throttleBackoffMs;
      batch.lastTrip = { kind, message: clip(message, 800), threadId: task.threadId, at };
      this.scheduleThrottle(batch, this.throttleBackoffMs);
      this.scheduleRecovery(batch, Math.max(10_000, this.throttleBackoffMs * 8));
    }
  }

  private scheduleThrottle(batch: SwarmBatch, delay: number): void {
    if (this.timers.has(batch.id) || batch.breakerState !== 'throttled') return;
    const timer = setTimeout(() => {
      this.timers.delete(batch.id);
      if (this.closed || batch.breakerState !== 'throttled') return;
      if ((batch.throttleUntil ?? 0) > Date.now()) {
        this.scheduleThrottle(batch, batch.throttleUntil! - Date.now());
        return;
      }
      // The short backoff has elapsed. Keep the batch at one slot until the longer recovery
      // timer fires, but let its next queued task through.
      batch.throttleUntil = undefined;
      this.requestPump(batch);
    }, Math.max(0, delay));
    timer.unref?.();
    this.timers.set(batch.id, timer);
  }

  private scheduleRecovery(batch: SwarmBatch, delay: number): void {
    if (this.recoveryTimers.has(batch.id)) clearTimeout(this.recoveryTimers.get(batch.id));
    const timer = setTimeout(() => {
      this.recoveryTimers.delete(batch.id);
      if (this.closed || batch.breakerState !== 'throttled') return;
      batch.breakerState = 'closed';
      batch.throttleUntil = undefined;
      this.requestPump(batch);
    }, delay);
    timer.unref?.();
    this.recoveryTimers.set(batch.id, timer);
  }

  private clearThrottleTimer(batchId: string): void {
    const timer = this.timers.get(batchId);
    if (timer) clearTimeout(timer);
    this.timers.delete(batchId);
    const recovery = this.recoveryTimers.get(batchId);
    if (recovery) clearTimeout(recovery);
    this.recoveryTimers.delete(batchId);
    const batch = this.batches.get(batchId);
    if (batch) batch.throttleUntil = undefined;
  }

  private onEvent(event: StoredEvent): void {
    if (this.closed || !event.threadId) return;
    if (event.type !== 'turn.done' && event.type !== 'turn.error') return;
    const thread = this.store.getThread(event.threadId);
    if (!thread || (!thread.supervised && !isTopicChild(thread))) return;
    const terminal: TerminalEvent = {
      type: event.type === 'turn.error' ? 'error' : 'done',
      message: typeof event.data.message === 'string' ? event.data.message : '',
      stopReason: typeof event.data.stopReason === 'string' ? event.data.stopReason : null,
    };
    this.terminals.set(event.threadId, terminal);
    if (this.terminals.size > MAX_TERMINAL_EVENTS) {
      const oldest = this.terminals.keys().next().value;
      if (oldest) this.terminals.delete(oldest);
    }
    const binding = this.byThread.get(event.threadId);
    if (!binding) return;
    const batch = this.batches.get(binding.batchId);
    const task = batch?.tasks.find(item => item.id === binding.taskId);
    if (!batch || !task || (task.status !== 'running' && task.status !== 'starting')) return;
    // A question/approval turn can end while the branch still waits for an answer. Its final
    // terminal event comes after the safe answer and follow-up turn.
    if (event.type === 'turn.done' && this.manager.threadView(event.threadId).waiting) return;
    this.settleFromTerminal(batch, task, terminal);
  }

  private settleFromTerminal(batch: SwarmBatch, task: SwarmTask, terminal: TerminalEvent): void {
    if (task.status !== 'running' && task.status !== 'starting') return;
    const now = new Date().toISOString();
    task.endedAt = now;
    if (terminal.type === 'error') {
      const kind = classifySwarmError(terminal.message);
      this.failTask(batch, task, terminal.message || 'agent turn failed', kind);
    } else if (terminal.stopReason === 'cancelled') {
      task.status = 'cancelled';
    } else {
      task.status = 'succeeded';
    }
    this.refreshBatch(batch);
    this.manager.notifyCoordination(batch.ownerId);
    this.requestPump(batch);
  }

  private prune(owner: string): void {
    const owned = [...this.batches.values()]
      .filter(batch => batch.ownerId === owner)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const old of owned.slice(MAX_RETAINED_BATCHES)) {
      if (!this.isActive(old)) this.batches.delete(old.id);
    }
  }
}
