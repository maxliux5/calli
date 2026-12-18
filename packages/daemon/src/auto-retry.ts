import type { Store } from './store.js';
import type { ThreadManager } from './threads.js';
import { isTransientTurnError, readResilienceSettings, retryDelayMs } from './turn-resilience.js';

/**
 * Temporary-failure retries: a turn that died of rate limiting, missing capacity or a dropped
 * connection is resent with growing spacing while the resilience setting is on. Watches live in
 * hub settings so they survive restarts, and every firing verifies the thread's own last turn
 * first. A person sending new work, stopping the thread or archiving it drops the watch at once.
 */
export interface RetryWatch {
  agent: string;
  /** The turn whose ask is being resent; follows the chain as each attempt fails anew. */
  failedTurn: string;
  /** Automatic resends already made for this chain of failures. */
  attempts: number;
  nextAt: string;
  createdAt: string;
}
export interface RetryView { attempts: number; max: number; nextAt: string }

const RETRIES_KEY = 'retry.watches';
/** Legacy fixed spacing retained for callers/tests that inject their own schedule. */
export const RETRY_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000];
export const RETRY_MAX_ATTEMPTS = 3;
const MAX_AGE_MS = 2 * 3600_000;
const envNumber = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export class AutoRetry {
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private checking = false;
  /** Bumped whenever a watch is dropped, so an in-flight exhaustion lookup cannot fork afterwards. */
  private versions = new Map<string, number>();
  private exhausting = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly manager: ThreadManager,
    private readonly tickMs: number = envNumber('CALLI_RETRY_TICK_MS', 15_000),
    private readonly backoffMs?: number[],
    private readonly maxAttemptsOverride?: number,
  ) {}

  /** The daemon owns the loop; tests drive `check()` directly instead. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check().catch(() => undefined), this.tickMs);
    this.timer.unref?.();
  }

  dispose(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private watches(): Record<string, RetryWatch> { return this.store.hubSetting(RETRIES_KEY, {}); }
  private save(watches: Record<string, RetryWatch>): void { this.store.saveHubSetting(RETRIES_KEY, watches); }
  private maxAttempts(): number {
    return this.maxAttemptsOverride ?? readResilienceSettings(this.store).maxRetries;
  }
  private delayMs(attempts: number): number {
    if (this.backoffMs?.length) return this.backoffMs[Math.min(attempts, this.backoffMs.length - 1)];
    return retryDelayMs(readResilienceSettings(this.store).baseDelaySeconds, attempts);
  }

  /** Preloads retry watches (and retry cap only when non-empty) once for a batch of thread views. */
  viewSnapshot(): { watches: Record<string, RetryWatch>; max: number | null } {
    const watches = this.watches();
    return { watches, max: Object.keys(watches).length ? this.maxAttempts() : null };
  }

  view(id: string, snap?: { watches: Record<string, RetryWatch>; max: number | null }): RetryView | null {
    const w = (snap ? snap.watches : this.watches())[id];
    return w ? { attempts: w.attempts, max: snap?.max ?? this.maxAttempts(), nextAt: w.nextAt } : null;
  }

  private bump(id: string): number {
    const version = (this.versions.get(id) ?? 0) + 1;
    this.versions.set(id, version);
    return version;
  }

  drop(id: string): void {
    this.bump(id);
    const watches = this.watches();
    if (!watches[id]) return;
    delete watches[id];
    this.save(watches);
    this.manager.notifyHandover(id);
  }

  dropAll(): void {
    const watches = this.watches();
    let changed = false;
    for (const id of Object.keys(watches)) {
      this.bump(id);
      delete watches[id];
      changed = true;
    }
    if (changed) {
      this.save(watches);
      this.manager.notifyHandover();
    }
  }

  /**
   * Called where a turn settled on a transient failure and nothing else took over. `parked` stays
   * usable as a low-level test/supervision primitive; the turn-settlement path checks `enabled`.
   */
  parked(id: string, turnId: string): void {
    const thread = this.store.getThread(id);
    if (!thread || thread.archivedAt || this.closed) return;
    const watches = this.watches();
    const existing = watches[id];
    // A duplicated terminal event for the same failed turn must not postpone or count the chain.
    if (existing?.failedTurn === turnId) return;
    const attempts = existing?.attempts ?? 0;
    const age = existing ? Date.now() - Date.parse(existing.createdAt) : 0;
    if (existing && age > MAX_AGE_MS) { this.drop(id); return; }
    if (attempts >= this.maxAttempts()) {
      if (existing) delete watches[id];
      this.save(watches);
      this.manager.notifyHandover(id);
      void this.exhaust(id, turnId).catch(() => undefined);
      return;
    }
    watches[id] = {
      agent: thread.agent,
      failedTurn: turnId,
      attempts,
      nextAt: new Date(Date.now() + this.delayMs(attempts)).toISOString(),
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.save(watches);
    this.manager.notifyHandover(id);
  }

  /** One pass over due watches. The interval calls it; tests call it directly. */
  async check(): Promise<void> {
    if (this.closed || this.checking) return;
    const settings = readResilienceSettings(this.store);
    if (!settings.enabled && this.maxAttemptsOverride === undefined) {
      // Watches from an older always-on build must not sit visible but frozen under the new
      // default-off setting. Explicit disabling already dropped them; this covers the upgrade.
      if (Object.keys(this.watches()).length) this.dropAll();
      return;
    }
    const due = Object.entries(this.watches()).filter(([, w]) => Date.parse(w.nextAt) <= Date.now());
    if (!due.length) return;
    this.checking = true;
    try {
      for (const [id, watch] of due) {
        if (this.closed) return;
        const thread = this.store.getThread(id);
        if (!thread || thread.archivedAt || !this.manager.hasAgent(watch.agent)) { this.drop(id); continue; }
        const view = this.manager.threadView(id);
        if (view.status === 'running' || this.manager.isTurnStarting(id)) {
          // Our own resend at work: let it land. Anything else running means the person, a queue
          // release or another continuation moved the thread on; the retry is moot.
          const running = this.store.listTurns(id).at(-1)?.turnId ?? null;
          const started = running ? this.store.listTurnEvents(id, running).find(e => e.type === 'turn.started') : undefined;
          const source = started?.data.coordination as { retry?: unknown } | undefined;
          if (source && typeof source.retry === 'string' && source.retry === watch.failedTurn) this.postpone(id, Date.now() + 60_000);
          else if (!this.manager.isTurnStarting(id)) this.drop(id);
          continue;
        }
        // An approval or a question waits on the person; come back once it cleared.
        if (view.waiting) { this.postpone(id, Date.now() + 15 * 60_000); continue; }
        // Truth is the thread's own last turn: still the same transient failure, still retriable.
        const last = this.store.listTurns(id).at(-1)?.turnId ?? null;
        const events = last ? this.store.listTurnEvents(id, last) : [];
        const start = events.find(e => e.type === 'turn.started');
        const failed = events.find(e => e.type === 'turn.error');
        const ended = events.find(e => e.type === 'turn.done' || e.type === 'turn.error');
        const code = typeof failed?.data.code === 'string' ? failed.data.code : null;
        if (!start || !failed || !isTransientTurnError(code, String(failed.data.message ?? ''), ended?.data.stopReason as string | undefined)
          || start.data.handover || start.data.control || start.data.imported || start.data.fromTerminal || start.data.swarm) { this.drop(id); continue; }
        const current = this.watches()[id];
        if (!current || current.failedTurn !== last) continue;
        if (current.attempts >= this.maxAttempts()) {
          const watches = this.watches();
          delete watches[id];
          this.save(watches);
          await this.exhaust(id, last!);
          continue;
        }
        // Count this attempt and keep a safety next check before sending, so a daemon that dies
        // mid-turn leaves a watch that still fires rather than one stuck in the past.
        const watches = this.watches();
        const w = watches[id];
        if (!w) continue;
        w.attempts += 1;
        w.failedTurn = last!;
        w.nextAt = new Date(Date.now() + this.delayMs(w.attempts)).toISOString();
        this.save(watches);
        this.manager.recordTurnRetry(id, w.attempts, this.maxAttempts());
        try { await this.manager.retryAutoHandoverTurn(id, last!); }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.drop(id);
          try { this.manager.notice(id, `自动重试没有发出去：${message.slice(0, 200)}`); } catch { /* the thread went away */ }
        }
      }
    } finally { this.checking = false; }
  }

  /** Retries are spent: remove the watch first, then make at most one bounded failover attempt. */
  private async exhaust(id: string, failedTurn: string): Promise<void> {
    const key = `${id}:${failedTurn}`;
    if (this.exhausting.has(key)) return;
    this.exhausting.add(key);
    try {
      this.drop(id);
      if (this.closed || !readResilienceSettings(this.store).failoverOnExhausted) return;
      const version = this.versions.get(id) ?? 0;
      await this.manager.autoHandover.failoverTransient(id, failedTurn, () => this.closed || (this.versions.get(id) ?? 0) !== version);
    } finally {
      this.exhausting.delete(key);
    }
  }

  private postpone(id: string, at: number): void {
    const watches = this.watches();
    const w = watches[id];
    if (!w) return;
    const age = Date.now() - Date.parse(w.createdAt);
    if (age > MAX_AGE_MS) { this.drop(id); return; }
    w.nextAt = new Date(Math.max(at, Date.now() + 60_000)).toISOString();
    this.save(watches);
    this.manager.notifyHandover(id);
  }
}
