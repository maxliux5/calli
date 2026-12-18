import { HttpError } from './errors.js';
import { transientError } from './proactive-advance.js';
import type { Store } from './store.js';
import type { ThreadManager } from './threads.js';

/** Bounded automatic recovery for transient provider failures. */
export interface ResilienceSettings {
  enabled: boolean;
  maxRetries: 1 | 2 | 3;
  baseDelaySeconds: 10 | 15 | 30 | 60;
  failoverOnExhausted: boolean;
}

export const RESILIENCE_SETTINGS_KEY = 'resilience.settings';
export const DEFAULT_RESILIENCE_SETTINGS: ResilienceSettings = {
  enabled: false,
  maxRetries: 2,
  baseDelaySeconds: 15,
  failoverOnExhausted: true,
};

const MAX_RETRIES = new Set([1, 2, 3]);
const BASE_DELAY_SECONDS = new Set([10, 15, 30, 60]);
const SETTING_KEYS = new Set(['enabled', 'maxRetries', 'baseDelaySeconds', 'failoverOnExhausted']);
/** Explicit terminal failures must never be reclassified as transient by message wording. */
const NON_TRANSIENT_CODES = /^(?:interrupted|cancelled|canceled|plan_exhausted|context_overflow|permission_refused|permission_denied|unauthorized|forbidden|stalled_turn)$/i;

export function readResilienceSettings(store: Store): ResilienceSettings {
  const stored = store.hubSetting<Partial<ResilienceSettings> | null>(RESILIENCE_SETTINGS_KEY, null);
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return { ...DEFAULT_RESILIENCE_SETTINGS };
  return {
    enabled: stored.enabled === true,
    maxRetries: stored.maxRetries === 1 || stored.maxRetries === 3 ? stored.maxRetries : stored.maxRetries === 2 ? 2 : DEFAULT_RESILIENCE_SETTINGS.maxRetries,
    baseDelaySeconds: stored.baseDelaySeconds === 10 || stored.baseDelaySeconds === 30 || stored.baseDelaySeconds === 60
      ? stored.baseDelaySeconds
      : stored.baseDelaySeconds === 15 ? 15 : DEFAULT_RESILIENCE_SETTINGS.baseDelaySeconds,
    failoverOnExhausted: stored.failoverOnExhausted === false ? false : stored.failoverOnExhausted === true ? true : DEFAULT_RESILIENCE_SETTINGS.failoverOnExhausted,
  };
}

/** PUT accepts a full or partial object, but only the four documented fields and exact enum values. */
export function configureResilienceSettings(store: Store, input: unknown): ResilienceSettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'invalid resilience settings');
  const value = input as Record<string, unknown>;
  if (Object.keys(value).length === 0) throw new HttpError(400, 'no resilience settings provided');
  for (const key of Object.keys(value)) if (!SETTING_KEYS.has(key)) throw new HttpError(400, `unknown resilience setting: ${key}`);
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new HttpError(400, 'enabled must be boolean');
  if (value.failoverOnExhausted !== undefined && typeof value.failoverOnExhausted !== 'boolean') throw new HttpError(400, 'failoverOnExhausted must be boolean');
  if (value.maxRetries !== undefined && (typeof value.maxRetries !== 'number' || !MAX_RETRIES.has(value.maxRetries))) {
    throw new HttpError(400, 'maxRetries must be 1, 2 or 3');
  }
  if (value.baseDelaySeconds !== undefined && (typeof value.baseDelaySeconds !== 'number' || !BASE_DELAY_SECONDS.has(value.baseDelaySeconds))) {
    throw new HttpError(400, 'baseDelaySeconds must be 10, 15, 30 or 60');
  }
  const next: ResilienceSettings = {
    ...readResilienceSettings(store),
    ...(value.enabled !== undefined ? { enabled: value.enabled as boolean } : {}),
    ...(value.maxRetries !== undefined ? { maxRetries: value.maxRetries as ResilienceSettings['maxRetries'] } : {}),
    ...(value.baseDelaySeconds !== undefined ? { baseDelaySeconds: value.baseDelaySeconds as ResilienceSettings['baseDelaySeconds'] } : {}),
    ...(value.failoverOnExhausted !== undefined ? { failoverOnExhausted: value.failoverOnExhausted as boolean } : {}),
  };
  store.saveHubSetting(RESILIENCE_SETTINGS_KEY, next);
  return next;
}

/** One conservative classifier for every retry path: reuse the wording rules, then hard-code exits. */
export function isTransientTurnError(code: string | null | undefined, text: string, stopReason?: string | null): boolean {
  if (stopReason === 'cancelled' || stopReason === 'canceled') return false;
  if (code && NON_TRANSIENT_CODES.test(code)) return false;
  if (/\b(?:stopped|cancelled|canceled)\s+by\s+(?:the\s+)?user\b/i.test(text)) return false;
  return transientError(code ?? null, text);
}

/** Exponential spacing with a two-minute ceiling: base, 2x, 4x, … */
export function retryDelayMs(baseSeconds: number, attempts: number): number {
  return Math.min(120_000, baseSeconds * 1000 * 2 ** Math.max(0, attempts));
}

/**
 * Detects only turns whose execution is already gone. A live run, a pending approval/question and
 * a freshly updated thread are never touched, so a long model thought or a person deciding stays
 * exactly as it was. The repair itself lives on ThreadManager and re-checks these facts atomically
 * enough for a periodic pass.
 */
export class StalledTurnWatchdog {
  private timer: ReturnType<typeof setInterval> | null = null;
  private checking = false;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly manager: ThreadManager,
    private readonly options: { tickMs?: number; orphanGraceMs?: number; now?: () => number } = {},
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check().catch(() => undefined), this.options.tickMs ?? 60_000);
    this.timer.unref?.();
  }

  dispose(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One sweep; returns the number of stale thread projections repaired. */
  async check(): Promise<number> {
    if (this.closed || this.checking) return 0;
    this.checking = true;
    let repaired = 0;
    try {
      const now = this.options.now?.() ?? Date.now();
      const grace = this.options.orphanGraceMs ?? 90_000;
      for (const thread of this.store.listThreads()) {
        if (thread.status !== 'running' || this.manager.hasActiveTurn(thread.id) || this.manager.isTurnStarting(thread.id)) continue;
        const view = this.manager.threadView(thread.id);
        if (view.waiting || view.queued.length > 0) continue;
        const turns = this.store.listTurns(thread.id);
        const last = turns.at(-1);
        const events = last ? this.store.listTurnEvents(thread.id, last.turnId) : [];
        const lastEventAt = Date.parse(events.at(-1)?.ts ?? thread.updatedAt);
        const updatedAt = Date.parse(thread.updatedAt);
        const latest = Math.max(Number.isFinite(lastEventAt) ? lastEventAt : 0, Number.isFinite(updatedAt) ? updatedAt : 0);
        if (now - latest < grace) continue;
        if (await this.manager.repairStalledTurn(thread.id)) repaired += 1;
      }
      return repaired;
    } finally {
      this.checking = false;
    }
  }
}

/** Owns persistence and the watchdog; retry scheduling remains in AutoRetry. */
export class TurnResilience {
  readonly watchdog: StalledTurnWatchdog;

  constructor(private readonly store: Store, private readonly manager: ThreadManager) {
    this.watchdog = new StalledTurnWatchdog(store, manager);
  }

  settings(): ResilienceSettings { return readResilienceSettings(this.store); }

  configure(input: unknown): ResilienceSettings {
    const next = configureResilienceSettings(this.store, input);
    if (!next.enabled) this.manager.autoRetry.dropAll();
    this.manager.notifyHandover();
    return next;
  }

  start(): void { this.watchdog.start(); }

  dispose(): void { this.watchdog.dispose(); }
}
