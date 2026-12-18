import { HttpError } from './errors.js';
import { pickRecommendedAnswers } from './topic-supervision.js';
import type { UserInputRequest } from './adapters/types.js';
import type { AutoRecommendAudit, AutoRecommendReason, PendingInputEntry } from './user-input.js';

/** Global policy for adopting explicitly recommended, non-redline question options. */
export const AUTO_RECOMMEND_SETTINGS_KEY = 'autoRecommend.settings';
export const AUTO_RECOMMEND_MODES = ['off', 'countdown', 'immediate'] as const;
export const AUTO_RECOMMEND_DELAYS = [30, 60, 180, 300] as const;

export type AutoRecommendMode = (typeof AUTO_RECOMMEND_MODES)[number];
export type AutoRecommendDelay = (typeof AUTO_RECOMMEND_DELAYS)[number];

export interface AutoRecommendSettings {
  mode: AutoRecommendMode;
  /** Countdown length in seconds; ignored in immediate and off modes. */
  delaySeconds: AutoRecommendDelay;
}

export const DEFAULT_AUTO_RECOMMEND_SETTINGS: AutoRecommendSettings = {
  mode: 'off',
  delaySeconds: 180,
};

/** What the pending queue and question card can show for one live request. */
export type AutoRecommendView =
  | { state: 'scheduled'; at: string; summary: string[]; mode: 'countdown' | 'immediate' }
  | { state: 'redline_blocked'; reason: string; category?: string }
  | { state: 'no_recommendation'; reason: string }
  | { state: 'cancelled' }
  | { state: 'excluded'; reason: string };

interface Store {
  hubSetting<T>(key: string, fallback: T): T;
  saveHubSetting(key: string, value: unknown): void;
}

interface Inputs {
  get(inputId: string): PendingInputEntry | undefined;
  allPending(): PendingInputEntry[];
  answer(
    inputId: string,
    body: unknown,
    fromUser?: boolean,
    answeredBy?: unknown,
    autoRecommended?: AutoRecommendAudit,
  ): boolean;
}

/** The small part of ThreadManager the engine needs; tests can supply a fake. */
export interface AutoRecommendHub {
  inputs: Inputs;
  topicSupervision: { isSupervisedBranch(threadId: string): boolean };
}

interface Entry {
  threadId: string;
  view: AutoRecommendView;
  timer: ReturnType<typeof setTimeout> | null;
}

interface Timing {
  /** Test override; production countdowns use seconds. */
  countdownMs?: (seconds: number) => number;
  /** Test override for the immediate-mode safety delay. */
  immediateMs?: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isDelay(value: unknown): value is AutoRecommendDelay {
  return typeof value === 'number' && (AUTO_RECOMMEND_DELAYS as readonly number[]).includes(value);
}

/** Stored values may predate a version or be corrupt: fall back field by field. */
export function readAutoRecommendSettings(value: unknown): AutoRecommendSettings {
  const raw = isObject(value) ? value : {};
  return {
    mode: AUTO_RECOMMEND_MODES.includes(raw.mode as AutoRecommendMode)
      ? raw.mode as AutoRecommendMode
      : DEFAULT_AUTO_RECOMMEND_SETTINGS.mode,
    delaySeconds: isDelay(raw.delaySeconds) ? raw.delaySeconds : DEFAULT_AUTO_RECOMMEND_SETTINGS.delaySeconds,
  };
}

/** Validates a PUT/PATCH. Invalid values are 400 instead of being silently replaced. */
export function parseAutoRecommendSettings(input: unknown, current: AutoRecommendSettings): AutoRecommendSettings {
  if (!isObject(input)) throw new HttpError(400, 'invalid auto-recommend settings');
  const next = { ...current };
  if (Object.hasOwn(input, 'mode')) {
    if (typeof input.mode !== 'string' || !AUTO_RECOMMEND_MODES.includes(input.mode as AutoRecommendMode)) {
      throw new HttpError(400, 'invalid auto-recommend mode');
    }
    next.mode = input.mode as AutoRecommendMode;
  }
  if (Object.hasOwn(input, 'delaySeconds')) {
    if (!isDelay(input.delaySeconds)) throw new HttpError(400, 'invalid auto-recommend delaySeconds');
    next.delaySeconds = input.delaySeconds;
  }
  return next;
}

/**
 * Answers ordinary recommended questions after a reversible delay. Supervised topic children
 * belong to TopicSupervision, dispatch cards stay human-only, and every submission re-runs the
 * same red-line classifier used by supervision.
 */
export class AutoRecommendEngine {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(threadId: string, requestId: string) => void>();
  private disposed = false;
  private readonly countdownMs: (seconds: number) => number;
  private readonly immediateMs: number;

  constructor(
    private readonly store: Store,
    private readonly manager: AutoRecommendHub,
    timing: Timing = {},
  ) {
    this.countdownMs = timing.countdownMs ?? ((seconds) => seconds * 1000);
    this.immediateMs = timing.immediateMs ?? 1500;
  }

  settings(): AutoRecommendSettings {
    return readAutoRecommendSettings(this.store.hubSetting<unknown>(AUTO_RECOMMEND_SETTINGS_KEY, {}));
  }

  saveSettings(input: unknown): AutoRecommendSettings {
    const current = this.settings();
    const next = parseAutoRecommendSettings(input, current);
    if (next.mode === current.mode && next.delaySeconds === current.delaySeconds) return next;
    this.store.saveHubSetting(AUTO_RECOMMEND_SETTINGS_KEY, next);

    if (next.mode === 'off') {
      for (const [requestId, entry] of this.entries) {
        this.clearTimer(entry);
        this.entries.delete(requestId);
        this.changed(entry.threadId, requestId);
      }
      return next;
    }

    // Apply the new mode/delay to cards that are still waiting. A card whose timer this person
    // explicitly cancelled stays cancelled; blocked and ambiguous evaluations never become safe
    // merely because the countdown length changed.
    const live = new Set<string>();
    for (const pending of this.manager.inputs.allPending()) {
      live.add(pending.inputId);
      const existing = this.entries.get(pending.inputId);
      if (existing?.view.state === 'cancelled'
        || existing?.view.state === 'redline_blocked'
        || existing?.view.state === 'no_recommendation'
        || existing?.view.state === 'excluded') continue;
      this.evaluate(pending);
    }
    for (const requestId of [...this.entries.keys()]) {
      if (!live.has(requestId)) this.entries.delete(requestId);
    }
    return next;
  }

  subscribe(listener: (threadId: string, requestId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  status(requestId: string): AutoRecommendView | null {
    return this.entries.get(requestId)?.view ?? null;
  }

  /** Called by UserInputs as soon as a new live question is registered. */
  onRequest(pending: PendingInputEntry): void {
    if (this.disposed || this.settings().mode === 'off') return;
    this.evaluate(pending);
  }

  /** A human answer, thread stop or cancellation retired the question. */
  onSettled(requestId: string): void {
    const entry = this.entries.get(requestId);
    if (entry) this.clearTimer(entry);
    this.entries.delete(requestId);
  }

  /** POST cancel: stop this card's timer and leave the question for the person. */
  cancel(requestId: string): AutoRecommendView {
    const pending = this.manager.inputs.get(requestId);
    if (!pending) throw new HttpError(404, '问题已结束或已经回答');
    const entry = this.entries.get(requestId);
    if (entry) this.clearTimer(entry);
    const view: AutoRecommendView = { state: 'cancelled' };
    this.entries.set(requestId, { threadId: pending.threadId, view, timer: null });
    this.changed(pending.threadId, requestId);
    return view;
  }

  /** POST apply: the person explicitly asks to adopt the recommendation now. */
  apply(requestId: string): { summary: string[] } {
    const pending = this.requirePending(requestId);
    this.assertNotExcluded(pending);
    const picked = this.pickOrThrow(pending.request);
    const resolved = this.submit(pending, picked.answers, picked.summary, 'manual');
    if (!resolved) throw new HttpError(404, '问题已结束或已经回答');
    return { summary: picked.summary };
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) this.clearTimer(entry);
    this.entries.clear();
    this.listeners.clear();
  }

  private requirePending(requestId: string): PendingInputEntry {
    const pending = this.manager.inputs.get(requestId);
    if (!pending) throw new HttpError(404, '问题已结束或已经回答');
    return pending;
  }

  private assertNotExcluded(pending: PendingInputEntry): void {
    if (pending.request.id?.startsWith('dispatch-') || pending.request.dispatch) {
      throw new HttpError(403, '派发选择卡需由用户本人确认，不能自动代答');
    }
    if (this.manager.topicSupervision.isSupervisedBranch(pending.threadId)) {
      throw new HttpError(409, '该问题由话题督办接管');
    }
  }

  private pickOrThrow(request: UserInputRequest): { answers: Record<string, string[]>; summary: string[] } {
    const picked = pickRecommendedAnswers(request, { explicitOnly: true });
    if ('error' in picked) throw new HttpError(picked.redline ? 403 : 400, picked.error);
    return picked;
  }

  private evaluate(pending: PendingInputEntry): void {
    const requestId = pending.inputId;
    const previous = this.entries.get(requestId);
    if (previous) this.clearTimer(previous);

    if (pending.request.id?.startsWith('dispatch-') || pending.request.dispatch) {
      this.setView(pending, { state: 'excluded', reason: 'dispatch' }, false);
      return;
    }
    if (this.manager.topicSupervision.isSupervisedBranch(pending.threadId)) {
      this.setView(pending, { state: 'excluded', reason: 'supervised' }, false);
      return;
    }

    const picked = pickRecommendedAnswers(pending.request, { explicitOnly: true });
    if ('error' in picked) {
      if (picked.redline) {
        this.setView(pending, {
          state: 'redline_blocked',
          reason: picked.redlineLabel ?? picked.error,
          ...(picked.redlineCategory ? { category: picked.redlineCategory } : {}),
        }, true);
      } else {
        // No unique explicit recommendation: stay out of the way and let the person choose.
        this.setView(pending, { state: 'no_recommendation', reason: picked.error }, false);
      }
      return;
    }

    const settings = this.settings();
    if (settings.mode === 'off') {
      this.entries.delete(requestId);
      return;
    }
    const mode = settings.mode;
    const delay = mode === 'immediate' ? this.immediateMs : this.countdownMs(settings.delaySeconds);
    const at = new Date(Date.now() + delay).toISOString();
    const view: AutoRecommendView = { state: 'scheduled', at, summary: picked.summary, mode };
    const entry: Entry = { threadId: pending.threadId, view, timer: null };
    entry.timer = setTimeout(() => this.fire(requestId), Math.max(0, delay));
    // A countdown must not keep an otherwise idle test/daemon process alive.
    entry.timer.unref?.();
    this.entries.set(requestId, entry);
    this.changed(pending.threadId, requestId);
  }

  private fire(requestId: string): void {
    const entry = this.entries.get(requestId);
    if (!entry || entry.view.state !== 'scheduled') return;
    entry.timer = null;
    if (this.disposed || this.settings().mode === 'off') {
      this.entries.delete(requestId);
      return;
    }
    const pending = this.manager.inputs.get(requestId);
    if (!pending) {
      this.entries.delete(requestId);
      return;
    }
    // Re-check ownership and red lines at submission time: supervision may have taken over and
    // settings may have changed while the timer was waiting.
    if (pending.request.id?.startsWith('dispatch-') || pending.request.dispatch
      || this.manager.topicSupervision.isSupervisedBranch(pending.threadId)) {
      this.setView(pending, { state: 'excluded', reason: 'ownership_changed' }, true);
      return;
    }
    const picked = pickRecommendedAnswers(pending.request, { explicitOnly: true });
    if ('error' in picked) {
      if (picked.redline) {
        this.setView(pending, {
          state: 'redline_blocked',
          reason: picked.redlineLabel ?? picked.error,
          ...(picked.redlineCategory ? { category: picked.redlineCategory } : {}),
        }, true);
      } else {
        this.setView(pending, { state: 'no_recommendation', reason: picked.error }, true);
      }
      return;
    }
    const reason: AutoRecommendReason = entry.view.mode === 'immediate' ? 'immediate' : 'countdown';
    this.submit(pending, picked.answers, picked.summary, reason);
  }

  private submit(
    pending: PendingInputEntry,
    answers: Record<string, string[]>,
    summary: string[],
    reason: AutoRecommendReason,
  ): boolean {
    try {
      return this.manager.inputs.answer(pending.inputId, { answers }, false, undefined, { summary, reason });
    } catch (error) {
      if (reason === 'manual') throw error;
      // A concurrent human answer can retire the card between the check and submit. Anything else
      // stays pending and visible rather than retrying blindly.
      if (error instanceof HttpError && error.status === 404) return false;
      const view: AutoRecommendView = {
        state: 'no_recommendation',
        reason: error instanceof Error ? error.message : String(error),
      };
      this.setView(pending, view, true);
      return false;
    }
  }

  private setView(pending: PendingInputEntry, view: AutoRecommendView, notify: boolean): void {
    const previous = this.entries.get(pending.inputId);
    if (previous) this.clearTimer(previous);
    this.entries.set(pending.inputId, { threadId: pending.threadId, view, timer: null });
    if (notify) this.changed(pending.threadId, pending.inputId);
  }

  private clearTimer(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
  }

  private changed(threadId: string, requestId: string): void {
    for (const listener of this.listeners) {
      try { listener(threadId, requestId); } catch { /* one browser must not stop other updates */ }
    }
  }
}
