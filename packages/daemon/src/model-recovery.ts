import type { Store, ThreadRecord } from './store.js';

export const RECOVERY_CODES = [
  'model_unsupported',
  'not_logged_in',
  'auth_failed',
  'quota_exhausted',
  'gateway_error',
  'unknown',
] as const;

export type RecoveryCode = (typeof RECOVERY_CODES)[number];

export interface LastGoodConfig {
  agent: string;
  model: string | null;
  effort: string | null;
  speed?: string | null;
  at: string;
}

export interface FailureDiagnosis {
  code: RecoveryCode;
  agentLabel: string;
  title: string;
  hint: string;
  rawError: string;
  at: string;
  canRestoreLastGood: boolean;
}

export interface AttachedContextItem {
  label: string;
  kind?: string;
  text: string;
}

const LAST_GOOD_KEY = 'thread.model.lastGood.v1';
const MAX_THREADS = 512;
const REFRESH_MS = 60 * 60 * 1000;

const COPY: Record<RecoveryCode, { title: string; hint: string }> = {
  model_unsupported: {
    title: '模型未连接：当前模型不可用',
    hint: '模型名称有误，或该模型当前不可用，请换一个模型重试。',
  },
  not_logged_in: {
    title: '模型未连接：尚未登录',
    hint: '请先登录当前 Agent 的命令行或账号，再重试。',
  },
  auth_failed: {
    title: '模型未连接：Key 无效',
    hint: 'API Key 或 Token 无效、已过期，请更换后重试。',
  },
  quota_exhausted: {
    title: '模型额度已用完或已达限额',
    hint: '请检查账户额度、用量限制或稍后重试，也可以换一个模型。',
  },
  gateway_error: {
    title: '模型网关或连接暂时异常',
    hint: '请检查网络或网关状态，稍后重试。',
  },
  unknown: {
    title: '这一轮没有完成',
    hint: '请查看原始错误，或修复后重新发送。',
  },
};

function includesAny(value: string, patterns: RegExp[]): boolean {
  return patterns.some(pattern => pattern.test(value));
}

/** Classify provider and CLI failures without tying the result to one adapter. */
export function classifyTurnError(code: string | null | undefined, rawMessage: unknown): { code: RecoveryCode; title: string; hint: string } {
  const errorCode = String(code ?? '').toLowerCase();
  const message = String(rawMessage ?? '').slice(0, 12_000);
  const value = `${errorCode}\n${message}`.toLowerCase();
  let kind: RecoveryCode = 'unknown';

  if (includesAny(value, [
    /model[_ -]?(?:not[_ -]?found|unsupported|unavailable|invalid|route|not[_ -]?supported)/,
    /unsupported[_ -]?model/, /invalid[_ -]?model/, /unknown model/,
    /model[^\n]{0,100}?(?:is )?(?:not supported|not found|unavailable|invalid)/,
    /does not support (?:this|that) model/,
  ])) kind = 'model_unsupported';
  else if (includesAny(value, [/not[_ -]?logged[_ -]?in/, /login required/, /please (?:log|sign) in/, /authentication required/])) kind = 'not_logged_in';
  else if (includesAny(value, [/auth[_ -]?failed/, /authentication_error/, /invalid[_ -]?(?:api[_ -]?key|token)/, /(?:api[_ -]?key|token|credential)s?[^\n]{0,40}(?:invalid|expired|revoked)/, /\b401\b/, /unauthorized/])) kind = 'auth_failed';
  else if (includesAny(value, [/quota/, /insufficient[_ -]?(?:quota|credits|balance)/, /usage limit/, /credit balance/, /rate[_ -]?limit/, /too many requests/, /\b429\b/, /额度|限额|余额不足/])) kind = 'quota_exhausted';
  else if (includesAny(value, [/gateway/, /overloaded/, /temporarily unavailable/, /connection (?:reset|refused|closed|timed out)/, /network error/, /fetch failed/, /socket hang up/, /etimedout|econnreset|econnrefused/, /\b50[234]\b/])) kind = 'gateway_error';

  return { code: kind, ...COPY[kind] };
}

function comparableSpeed(value: string | null | undefined): string | null {
  return !value || value === 'default' ? null : value;
}

export function sameConfig(a: LastGoodConfig, b: Pick<ThreadRecord, 'agent' | 'model' | 'effort' | 'speed'>): boolean {
  return a.agent === b.agent && a.model === (b.model ?? null) && a.effort === (b.effort ?? null)
    && comparableSpeed(a.speed) === comparableSpeed(b.speed);
}

interface Book {
  threads: Record<string, LastGoodConfig>;
  restored: Record<string, string>;
}

function emptyBook(): Book { return { threads: {}, restored: {} }; }

/** Durable per-thread last-good model settings. Other threads provide the global fallback pool. */
export class ModelRecoveryStore {
  private book: Book | null = null;

  constructor(private readonly store: Store) {}

  private read(): Book {
    if (this.book) return this.book;
    try {
      const value = this.store.hubSetting<Partial<Book>>(LAST_GOOD_KEY, {});
      const threads = value && typeof value.threads === 'object' && value.threads ? value.threads : {};
      const restoredValue = value && typeof value.restored === 'object' && value.restored ? value.restored : {};
      const valid: Record<string, LastGoodConfig> = {};
      for (const [id, candidate] of Object.entries(threads)) {
        if (!candidate || typeof candidate !== 'object') continue;
        const item = candidate as LastGoodConfig;
        if (typeof item.agent === 'string' && typeof item.at === 'string'
          && (item.model === null || typeof item.model === 'string')
          && (item.effort === null || typeof item.effort === 'string')) valid[id] = item;
      }
      const restored: Record<string, string> = {};
      for (const [id, at] of Object.entries(restoredValue)) if (typeof at === 'string') restored[id] = at;
      this.book = { threads: valid, restored };
    } catch {
      this.book = emptyBook();
    }
    return this.book;
  }

  get(threadId: string): LastGoodConfig | null {
    return this.read().threads[threadId] ?? null;
  }

  restoredFailureAt(threadId: string): string | null {
    return this.read().restored[threadId] ?? null;
  }

  markRestored(threadId: string, failureAt: string): void {
    const current = this.read();
    const next: Book = {
      threads: { ...current.threads },
      restored: { ...current.restored, [threadId]: failureAt },
    };
    try {
      this.store.saveHubSetting(LAST_GOOD_KEY, next);
      this.book = next;
    } catch {
      // The restored configuration is already written; keep the in-memory suppression for this process.
      this.book = next;
    }
  }

  /** The thread's own snapshot first, then the newest usable snapshot from every other thread. */
  candidates(thread: Pick<ThreadRecord, 'id' | 'agent' | 'model' | 'effort' | 'speed'>): LastGoodConfig[] {
    const book = this.read();
    const own = book.threads[thread.id];
    const global = Object.entries(book.threads)
      .filter(([id, config]) => id !== thread.id && config.agent === thread.agent)
      .sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at))
      .map(([, config]) => config);
    return [...(own ? [own] : []), ...global];
  }

  canRestore(thread: Pick<ThreadRecord, 'id' | 'agent' | 'model' | 'effort' | 'speed'>): boolean {
    return this.candidates(thread).some(config => config.agent === thread.agent && !sameConfig(config, thread));
  }

  /** Persist after a successful turn. Identical settings are refreshed at most once an hour. */
  record(thread: Pick<ThreadRecord, 'id' | 'agent' | 'model' | 'effort' | 'speed'>, at = new Date().toISOString()): void {
    const book = this.read();
    const previous = book.threads[thread.id];
    if (previous && sameConfig(previous, thread) && Date.parse(at) - Date.parse(previous.at) < REFRESH_MS) return;
    this.put(thread.id, {
      agent: thread.agent,
      model: thread.model ?? null,
      effort: thread.effort ?? null,
      speed: thread.speed ?? null,
      at,
    });
  }

  /** Explicit write used by tests and migrations; normal turns go through record(). */
  put(threadId: string, config: LastGoodConfig): void {
    const current = this.read();
    const next: Book = { threads: { ...current.threads, [threadId]: config }, restored: { ...current.restored } };
    const ids = Object.entries(next.threads)
      .sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at))
      .map(([id]) => id);
    for (const id of ids.slice(MAX_THREADS)) { delete next.threads[id]; delete next.restored[id]; }
    try {
      this.store.saveHubSetting(LAST_GOOD_KEY, next);
      this.book = next;
    } catch {
      // A settings write failure must not fail an otherwise successful turn.
    }
  }

  forget(threadId: string): void {
    const current = this.read();
    if (!current.threads[threadId] && !current.restored[threadId]) return;
    const next: Book = { threads: { ...current.threads }, restored: { ...current.restored } };
    delete next.threads[threadId];
    delete next.restored[threadId];
    try {
      this.store.saveHubSetting(LAST_GOOD_KEY, next);
      this.book = next;
    } catch { /* Keep the in-memory snapshot when persistence is unavailable. */ }
  }
}

export function normalizeAttachedContext(value: unknown): AttachedContextItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.slice(0, 12).flatMap((entry): AttachedContextItem[] => {
    if (!entry || typeof entry !== 'object') return [];
    const row = entry as { label?: unknown; kind?: unknown; text?: unknown };
    if (typeof row.label !== 'string' || typeof row.text !== 'string') return [];
    const label = row.label.trim().slice(0, 120);
    const kind = typeof row.kind === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(row.kind) ? row.kind : undefined;
    const text = row.text.trim().slice(0, 12_000);
    return text && (label || kind) ? [{ label, ...(kind ? { kind } : {}), text }] : [];
  });
  return items.length ? items : undefined;
}
