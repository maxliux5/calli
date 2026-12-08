export const DISPATCH_PERMISSION_MODES = ['ask', 'auto_edit', 'full_access'] as const;
export type DispatchPermissionMode = (typeof DISPATCH_PERMISSION_MODES)[number];

export interface DispatchDefault {
  agent: string;
  model: string | null;
  effort: string | null;
  /** Null means follow the target agent's own default permission mode. */
  permissionMode: DispatchPermissionMode | null;
  /** When true, subsequent direct dispatches isolate work in a new git worktree by default. */
  worktree?: boolean;
  rememberedAt: string;
}

export interface DispatchDefaultsSettings {
  /** Per-conversation remembered direct-dispatch choices (highest priority). */
  threads: Record<string, DispatchDefault>;
  /** Machine-wide default execution target (Agent / Model / Effort / Permission). */
  global: DispatchDefault | null;
  /** When true and `global` is configured, dispatch directly without pausing on the choice card. */
  autoDispatch: boolean;
  /** Automatically supervise and auto-approve safe child requests on dispatched branches. */
  autoApprove: boolean;
}

export interface DispatchChoiceInput {
  agent: string;
  model?: string | null;
  effort?: string | null;
  permissionMode?: DispatchPermissionMode | null;
  worktree?: boolean;
}

export interface DispatchDefaultsPatch {
  global?: DispatchChoiceInput | null;
  autoDispatch?: boolean;
  autoApprove?: boolean;
  thread?: { threadId: string; choice: DispatchChoiceInput | null };
  clearThreadId?: string;
  resetGlobal?: boolean;
}

export interface ResolvedDispatchPolicy {
  choice: DispatchDefault;
  scope: 'thread' | 'global';
  /** True when the caller may dispatch directly without showing the choice card. */
  direct: boolean;
}

export const DISPATCH_DEFAULTS_KEY = 'topicDispatch.defaults';

const MAX_THREAD_DEFAULTS = 100;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

export function parseDispatchPermission(value: unknown): DispatchPermissionMode | null {
  return value === 'ask' || value === 'auto_edit' || value === 'full_access' ? value : null;
}

export function normalizeDispatchPermission(
  mode: DispatchPermissionMode | null | undefined,
  supported: readonly string[] | undefined,
  fallback?: string | null,
): DispatchPermissionMode | null {
  const list = (supported ?? []).filter((m): m is DispatchPermissionMode => parseDispatchPermission(m) !== null);
  if (!list.length) return null;
  if (mode && list.includes(mode)) return mode;
  const fb = parseDispatchPermission(fallback);
  if (fb && list.includes(fb)) return fb;
  if (list.includes('auto_edit')) return 'auto_edit';
  return list[0] ?? null;
}

function choice(raw: unknown): DispatchDefault | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const agent = text(value.agent, 200);
  if (!agent) return null;
  return {
    agent,
    model: text(value.model, 200),
    effort: text(value.effort, 40),
    permissionMode: parseDispatchPermission(value.permissionMode),
    ...(value.worktree === true ? { worktree: true } : {}),
    rememberedAt: text(value.rememberedAt, 80) ?? new Date(0).toISOString(),
  };
}

export function readDispatchDefaults(raw: unknown): DispatchDefaultsSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { threads: {}, global: null, autoDispatch: false, autoApprove: true };
  }
  const value = raw as Record<string, unknown>;
  const threads: Record<string, DispatchDefault> = {};
  if (value.threads && typeof value.threads === 'object' && !Array.isArray(value.threads)) {
    for (const [threadId, entry] of Object.entries(value.threads as Record<string, unknown>).slice(-MAX_THREAD_DEFAULTS)) {
      const parsed = choice(entry);
      const id = text(threadId, 200);
      if (id && !RESERVED_KEYS.has(id) && parsed) threads[id] = parsed;
    }
  }
  const global = choice(value.global);
  return {
    threads,
    global,
    autoDispatch: typeof value.autoDispatch === 'boolean' ? value.autoDispatch : Boolean(global),
    autoApprove: typeof value.autoApprove === 'boolean' ? value.autoApprove : true,
  };
}

export function resolveDispatchPolicy(
  settings: DispatchDefaultsSettings,
  ownerId: string,
): ResolvedDispatchPolicy | null {
  const threadChoice = settings.threads[ownerId];
  if (threadChoice) return { choice: threadChoice, scope: 'thread', direct: true };
  if (settings.global) return { choice: settings.global, scope: 'global', direct: settings.autoDispatch };
  return null;
}

function setThreadEntry(
  current: Record<string, DispatchDefault>,
  ownerId: string,
  entry: DispatchDefault,
): Record<string, DispatchDefault> {
  const id = text(ownerId, 200);
  if (!id || RESERVED_KEYS.has(id)) return current;
  const threads: Record<string, DispatchDefault> = {};
  for (const [k, v] of Object.entries(current)) {
    if (k !== id) threads[k] = v;
  }
  threads[id] = entry;
  const ids = Object.keys(threads);
  if (ids.length > MAX_THREAD_DEFAULTS) {
    for (const stale of ids.slice(0, ids.length - MAX_THREAD_DEFAULTS)) delete threads[stale];
  }
  return threads;
}

/** Remembers a card choice. `once` intentionally leaves the settings untouched. */
export function rememberDispatchDefault(
  current: DispatchDefaultsSettings,
  scope: 'thread' | 'global' | 'once',
  ownerId: string,
  value: Omit<DispatchDefault, 'rememberedAt'>,
  now = new Date().toISOString(),
): DispatchDefaultsSettings {
  if (scope === 'once') return current;
  const remembered: DispatchDefault = {
    agent: value.agent,
    model: value.model ?? null,
    effort: value.effort ?? null,
    permissionMode: parseDispatchPermission(value.permissionMode),
    ...(value.worktree === true ? { worktree: true } : {}),
    rememberedAt: now,
  };
  if (scope === 'global') {
    const threads = { ...current.threads };
    if (Object.hasOwn(threads, ownerId)) delete threads[ownerId];
    return { ...current, threads, global: remembered, autoDispatch: true };
  }
  return { ...current, threads: setThreadEntry(current.threads, ownerId, remembered) };
}

/** Applies an incremental settings patch from the Settings UI or API. */
export function patchDispatchDefaults(
  current: DispatchDefaultsSettings,
  patch: DispatchDefaultsPatch,
  now = new Date().toISOString(),
): DispatchDefaultsSettings {
  let global = current.global;
  let autoDispatch = current.autoDispatch;
  let autoApprove = current.autoApprove;
  let threads = { ...current.threads };

  if (patch.resetGlobal === true) {
    global = null;
    autoDispatch = false;
  }

  if (patch.global !== undefined) {
    if (patch.global === null) {
      global = null;
    } else {
      const agent = text(patch.global.agent, 200);
      if (agent) {
        global = {
          agent,
          model: text(patch.global.model, 200),
          effort: text(patch.global.effort, 40),
          permissionMode: parseDispatchPermission(patch.global.permissionMode),
          ...(patch.global.worktree === true ? { worktree: true } : {}),
          rememberedAt: now,
        };
      }
    }
  }

  if (patch.autoDispatch !== undefined) {
    autoDispatch = patch.autoDispatch === true;
  }
  if (patch.autoApprove !== undefined) {
    autoApprove = patch.autoApprove === true;
  }

  if (patch.clearThreadId) {
    const id = text(patch.clearThreadId, 200);
    if (id && Object.hasOwn(threads, id)) delete threads[id];
  }

  if (patch.thread) {
    const id = text(patch.thread.threadId, 200);
    if (id && !RESERVED_KEYS.has(id)) {
      if (patch.thread.choice === null) {
        delete threads[id];
      } else {
        const agent = text(patch.thread.choice.agent, 200);
        if (agent) {
          threads = setThreadEntry(threads, id, {
            agent,
            model: text(patch.thread.choice.model, 200),
            effort: text(patch.thread.choice.effort, 40),
            permissionMode: parseDispatchPermission(patch.thread.choice.permissionMode),
            ...(patch.thread.choice.worktree === true ? { worktree: true } : {}),
            rememberedAt: now,
          });
        }
      }
    }
  }

  return { threads, global, autoDispatch, autoApprove };
}
