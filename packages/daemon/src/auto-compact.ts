import { HttpError } from './errors.js';

/** Global, reversible policy for automatic context compaction. */
export const COMPACTION_SETTINGS_KEY = 'compaction.settings';

export interface CompactionSettings {
  /** Master switch. When false, no automatic compaction is started. */
  enabled: boolean;
  /** Soft cap for the main conversation and supervision leads. 0 follows the native window. */
  mainSoftWindowTokens: number;
  /** A thread must have been idle for at least this many minutes before unattended delivery. */
  idleMinutes: number;
  /** Minimum measured context for idle unattended compaction. */
  idleTokens: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  enabled: true,
  mainSoftWindowTokens: 400_000,
  idleMinutes: 30,
  idleTokens: 300_000,
};

/** Failed, timed out or ineffective attempts wait at least this long before another try. */
export const COMPACTION_FAILURE_COOLDOWN_MS = 10 * 60_000;

/** Agy and similar agents can legitimately spend 30–60 seconds inside `/compact`. */
export const AUTO_COMPACT_TIMEOUT_MS = 90_000;

export const COMPACTION_LIMITS = {
  mainSoftWindowTokens: { min: 100_000, max: 10_000_000, allowZero: true },
  idleMinutes: { min: 1, max: 1_440, allowZero: false },
  idleTokens: { min: 50_000, max: 10_000_000, allowZero: false },
} as const;

/** A measured current context, never a cumulative billing total. */
export interface ContextObservation {
  seq: number;
  at: string;
  /** Null is an explicit "unknown now", not zero. */
  tokens: number | null;
  /** Native context-window size when the adapter reported one. */
  window: number | null;
  source: 'context' | 'request';
}

export type CompactionTrigger = 'idle-unattended' | 'main-soft-limit';

export interface CompactionDecision {
  trigger: CompactionTrigger;
  /** The configured threshold that triggered this attempt. */
  targetTokens: number;
  contextTokens: number;
  contextWindow: number | null;
}

export interface CompactionDecisionInput {
  now: number;
  settings: CompactionSettings;
  supportsCompact: boolean;
  /** A turn is running or starting; never compact concurrently with it. */
  busy: boolean;
  slashCommand: boolean;
  /** True only for a message received from the person. */
  human: boolean;
  isMainOrLead: boolean;
  circuitOpen: boolean;
  /** Null when no human message is known: idle compaction stays conservative. */
  lastHumanAt: number | null;
  context: ContextObservation | null;
  /** Epoch milliseconds; another attempt is forbidden until this time. */
  cooldownUntil?: number | null;
  /** Context sequence of the latest compaction attempt, durable across restarts. */
  lastCompactedSeq?: number | null;
}

export interface CompactionRunResult {
  trigger: CompactionTrigger;
  outcome: 'completed' | 'failed' | 'timeout';
  beforeTokens: number | null;
  afterTokens: number | null;
  contextWindow: number | null;
  targetTokens: number;
  /** Sequence of the context observation this attempt was based on. */
  beforeSeq?: number | null;
  reasonCode?: string;
}

export interface ThreadCompactionState {
  lastHumanAt: number | null;
  ineffectiveStreak: number;
  circuitOpen: boolean;
  reasonCode: string | null;
  openedAt: string | null;
  cooldownUntil: number | null;
  lastCompactedSeq: number | null;
  lastRun: (Omit<CompactionRunResult, 'reasonCode'> & { at: string; reasonCode: string | null }) | null;
}

export interface CompactionSettingsStore {
  hubSetting<T>(key: string, fallback: T): T;
  saveHubSetting(key: string, value: unknown): void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validInteger(value: unknown, min: number, max: number, allowZero: boolean): value is number {
  return typeof value === 'number' && Number.isInteger(value)
    && (allowZero && value === 0 || value >= min && value <= max);
}

/** Stored values may be from an older version or manually corrupted: fall back field by field. */
export function readCompactionSettings(value: unknown): CompactionSettings {
  const raw = isObject(value) ? value : {};
  const fallback = DEFAULT_COMPACTION_SETTINGS;
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : fallback.enabled,
    mainSoftWindowTokens: validInteger(raw.mainSoftWindowTokens, COMPACTION_LIMITS.mainSoftWindowTokens.min,
      COMPACTION_LIMITS.mainSoftWindowTokens.max, true) ? raw.mainSoftWindowTokens : fallback.mainSoftWindowTokens,
    idleMinutes: validInteger(raw.idleMinutes, COMPACTION_LIMITS.idleMinutes.min,
      COMPACTION_LIMITS.idleMinutes.max, false) ? raw.idleMinutes : fallback.idleMinutes,
    idleTokens: validInteger(raw.idleTokens, COMPACTION_LIMITS.idleTokens.min,
      COMPACTION_LIMITS.idleTokens.max, false) ? raw.idleTokens : fallback.idleTokens,
  };
}

/** Validates a PATCH/PUT. Invalid values are HTTP 400 rather than silently replaced. */
export function parseCompactionSettings(input: unknown, current: CompactionSettings): CompactionSettings {
  if (!isObject(input)) throw new HttpError(400, 'invalid compaction settings');
  const next: CompactionSettings = { ...current };
  if (Object.hasOwn(input, 'enabled')) {
    if (typeof input.enabled !== 'boolean') throw new HttpError(400, 'invalid compaction enabled');
    next.enabled = input.enabled;
  }
  for (const key of ['mainSoftWindowTokens', 'idleMinutes', 'idleTokens'] as const) {
    if (!Object.hasOwn(input, key)) continue;
    const range = COMPACTION_LIMITS[key];
    if (!validInteger(input[key], range.min, range.max, range.allowZero)) {
      throw new HttpError(400, `invalid ${key}`);
    }
    next[key] = input[key];
  }
  return next;
}

/**
 * Both limits must be reached for idle delivery compaction. Main/lead soft-cap compaction does
 * not depend on idle time or on whether the next message is from a person.
 */
export function decideCompaction(input: CompactionDecisionInput): CompactionDecision | null {
  const { settings, context } = input;
  if (!settings.enabled || !input.supportsCompact || input.busy || input.slashCommand || input.circuitOpen) return null;
  if (input.cooldownUntil != null && input.now < input.cooldownUntil) return null;
  const tokens = context?.tokens;
  // Unknown is not zero: a missing measurement can never justify spending a compaction.
  if (!context || tokens == null || !Number.isFinite(tokens) || tokens < 0) return null;
  // A failed or inconclusive attempt must not repeatedly act on the same stale reading.
  if (input.lastCompactedSeq != null && context.seq <= input.lastCompactedSeq) return null;

  if (!input.human && input.lastHumanAt !== null && Number.isFinite(input.lastHumanAt)
    && input.now - input.lastHumanAt >= settings.idleMinutes * 60_000
    && tokens >= settings.idleTokens) {
    return { trigger: 'idle-unattended', targetTokens: settings.idleTokens, contextTokens: tokens, contextWindow: context.window };
  }
  if (input.isMainOrLead && settings.mainSoftWindowTokens > 0 && tokens >= settings.mainSoftWindowTokens) {
    return { trigger: 'main-soft-limit', targetTokens: settings.mainSoftWindowTokens, contextTokens: tokens, contextWindow: context.window };
  }
  return null;
}

/**
 * The comparison uses the smaller of the configured target and the native window. A 400k soft cap
 * on a 1M model therefore judges the 400k goal; a 400k cap on a 200k window judges the real window.
 */
export function effectiveCompactionLimit(targetTokens: number, contextWindow: number | null): number {
  return contextWindow !== null && Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.min(targetTokens, contextWindow)
    : targetTokens;
}

/** Less than 90% of the limit means the compaction made room. */
export function compactionMadeRoom(afterTokens: number | null, limitTokens: number): boolean {
  return afterTokens !== null && Number.isFinite(afterTokens) && afterTokens >= 0
    && afterTokens < limitTokens * 0.9;
}

/** Two consecutive attempts that leave at least 90% of the limit occupied open the circuit. */
export const INEFFECTIVE_COMPACTION_LIMIT = 2;
export const COMPACTION_LOOP_REASON = 'compaction_loop_detected';

export class AutoCompactGovernor {
  private readonly states = new Map<string, ThreadCompactionState>();
  private readonly inFlight = new Map<string, Promise<CompactionRunResult>>();
  /** Persisted baselines are restored once per thread; a manual reset counts as that decision. */
  private readonly checkedPersistedSeq = new Set<string>();

  constructor(
    private readonly store: CompactionSettingsStore,
    private readonly now: () => number = Date.now,
  ) {}

  settings(): CompactionSettings {
    return readCompactionSettings(this.store.hubSetting<unknown>(COMPACTION_SETTINGS_KEY, null));
  }

  saveSettings(input: unknown): CompactionSettings {
    const next = parseCompactionSettings(input, this.settings());
    this.store.saveHubSetting(COMPACTION_SETTINGS_KEY, next);
    return next;
  }

  private state(threadId: string): ThreadCompactionState {
    let state = this.states.get(threadId);
    if (!state) {
      state = {
        lastHumanAt: null, ineffectiveStreak: 0, circuitOpen: false,
        reasonCode: null, openedAt: null, cooldownUntil: null, lastCompactedSeq: null, lastRun: null,
      };
      this.states.set(threadId, state);
    }
    return state;
  }

  /** Receipt time, not turn-delivery time: queued and unattended work must not move this clock. */
  noteHuman(threadId: string, at = this.now()): void {
    this.state(threadId).lastHumanAt = at;
  }

  lastHumanAt(threadId: string, persisted: number | null): number | null {
    return this.state(threadId).lastHumanAt ?? persisted;
  }

  status(threadId: string): ThreadCompactionState {
    return { ...this.state(threadId), lastRun: this.state(threadId).lastRun ? { ...this.state(threadId).lastRun! } : null };
  }

  /**
   * On the first decision after a restart, recover the durable attempt baseline. `resetManual`
   * marks the thread checked so an older persisted baseline cannot undo that explicit reset.
   */
  effectiveLastCompactedSeq(
    threadId: string,
    persistedBeforeSeq: number | null | (() => number | null),
  ): number | null {
    const state = this.state(threadId);
    if (!this.checkedPersistedSeq.has(threadId)) {
      this.checkedPersistedSeq.add(threadId);
      if (state.lastCompactedSeq == null) {
        const persisted = typeof persistedBeforeSeq === 'function' ? persistedBeforeSeq() : persistedBeforeSeq;
        if (persisted != null) state.lastCompactedSeq = persisted;
      }
    }
    return state.lastCompactedSeq;
  }

  /** A person explicitly compacts or otherwise resets the conversation: the loop latch starts over. */
  resetManual(threadId: string): void {
    const state = this.state(threadId);
    state.ineffectiveStreak = 0;
    state.circuitOpen = false;
    state.reasonCode = null;
    state.openedAt = null;
    state.cooldownUntil = null;
    state.lastCompactedSeq = null;
    this.checkedPersistedSeq.add(threadId);
  }

  isRunning(threadId: string): boolean {
    return this.inFlight.has(threadId);
  }

  /** Concurrent triggers share one compaction; the second never issues another `/compact`. */
  runExclusive(threadId: string, run: () => Promise<CompactionRunResult>): Promise<CompactionRunResult> {
    const existing = this.inFlight.get(threadId);
    if (existing) return existing;
    const task = run().finally(() => {
      if (this.inFlight.get(threadId) === task) this.inFlight.delete(threadId);
    });
    this.inFlight.set(threadId, task);
    return task;
  }

  recordResult(threadId: string, result: CompactionRunResult): ThreadCompactionState {
    const state = this.state(threadId);
    const nowMs = this.now();
    const at = new Date(nowMs).toISOString();
    let reasonCode: string | null = null;
    const rememberBeforeSeq = () => {
      if (result.beforeSeq != null) {
        state.lastCompactedSeq = Math.max(state.lastCompactedSeq ?? 0, result.beforeSeq);
      }
    };
    const openLoopIfNeeded = () => {
      if (state.ineffectiveStreak < INEFFECTIVE_COMPACTION_LIMIT) return;
      state.circuitOpen = true;
      state.reasonCode = COMPACTION_LOOP_REASON;
      state.openedAt = at;
      reasonCode = COMPACTION_LOOP_REASON;
    };

    if (result.outcome === 'timeout' || result.outcome === 'failed') {
      state.ineffectiveStreak += 1;
      state.cooldownUntil = nowMs + COMPACTION_FAILURE_COOLDOWN_MS;
      rememberBeforeSeq();
      openLoopIfNeeded();
    } else if (result.outcome === 'completed' && result.afterTokens !== null) {
      const limit = effectiveCompactionLimit(result.targetTokens, result.contextWindow);
      if (compactionMadeRoom(result.afterTokens, limit)) {
        state.ineffectiveStreak = 0;
        state.circuitOpen = false;
        state.reasonCode = null;
        state.openedAt = null;
        state.cooldownUntil = null;
        rememberBeforeSeq();
      } else {
        state.ineffectiveStreak += 1;
        state.cooldownUntil = nowMs + COMPACTION_FAILURE_COOLDOWN_MS;
        rememberBeforeSeq();
        openLoopIfNeeded();
      }
    } else if (result.outcome === 'completed') {
      // No fresh usage reading yet: unknown is not failure, but the same stale reading must not
      // immediately spend another `/compact`.
      rememberBeforeSeq();
    }
    state.lastRun = { ...result, at, reasonCode: reasonCode ?? result.reasonCode ?? null };
    return { ...state };
  }
}
