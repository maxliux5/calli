import { StringDecoder } from 'node:string_decoder';
import type { StoredEvent } from './events.js';
import type { HostInfo, HostRegistry } from './hosts.js';

export interface RemoteHostEvent {
  hostId: string;
  hostLabel: string;
  event: StoredEvent;
}

export interface RemotePendingRequest {
  kind: 'approval' | 'question' | 'plan';
  requestId: string;
  hostId: string;
  hostLabel: string;
  threadId: string;
  turnId: string;
  title: string;
  options: Array<{ id: string; label: string; kind?: string }>;
  ts: string;
}

export interface RemoteThreadSummary {
  id: string;
  title: string;
  agent: string;
  cwd: string;
  status: string;
  archivedAt: string | null;
  doneAt?: string | null;
  updatedAt?: string;
  unread: boolean;
  snoozedUntil: string | null;
  waiting: boolean;
  waitingReason: 'approval' | 'question' | 'plan' | null;
  report?: { stage: string; note: string; at: string; by?: string; wait?: { what?: string } } | null;
  failure?: { message?: string } | null;
  worktree?: { of?: string } | null;
  model?: string | null;
  permissionMode?: string;
  [key: string]: unknown;
}

export interface CachedRemoteThread {
  hostId: string;
  hostLabel: string;
  thread: RemoteThreadSummary;
}

export interface RemoteEventBridgeOptions {
  /** Initial reconnect delay when a host SSE stream ends unexpectedly (default 1s). */
  retryMinMs?: number;
  /** Maximum reconnect backoff delay (default 30s). */
  retryMaxMs?: number;
  /** Cache TTL for remote thread summaries and event lists (default 15s). */
  cacheTtlMs?: number;
  /** Stream path on the remote node (default `/api/stream`). */
  streamPath?: string;
}

export interface ListRemoteThreadEventsOptions {
  after?: number;
  before?: number;
  tail?: boolean;
  all?: boolean;
  fresh?: boolean;
}

interface HostSubscription {
  hostId: string;
  label: string;
  abort: AbortController | null;
  retryTimer: NodeJS.Timeout | null;
  attempt: number;
  generation: number;
  active: boolean;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const INVALIDATE_EVENTS = new Set([
  'thread.updated',
  'turn.started',
  'turn.done',
  'turn.error',
  'turn.cancelled',
  'approval.request',
  'approval.resolved',
  'input.request',
  'input.resolved',
]);

const DEFAULT_RETRY_MIN_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 30_000;
const DEFAULT_CACHE_TTL_MS = 15_000;
const DEFAULT_REFRESH_DEBOUNCE_MS = 250;
const MAX_CACHE_ENTRIES = 500;

function cacheKey(hostId: string, threadId: string): string {
  return `${hostId}\0${threadId}`;
}

function isStoredEvent(value: unknown): value is StoredEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ev = value as Record<string, unknown>;
  return typeof ev.type === 'string' && typeof ev.threadId === 'string';
}

function extractPendingFromEvent(hostId: string, hostLabel: string, event: StoredEvent): RemotePendingRequest | null {
  if (event.type === 'approval.request') {
    if (event.data.autoResolved === true) return null;
    const requestId = typeof event.data.approvalId === 'string' ? event.data.approvalId : '';
    if (!requestId) return null;
    const rawOpts = Array.isArray(event.data.options) ? event.data.options : [];
    const options = rawOpts
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object' && !Array.isArray(o)))
      .map((o) => ({
        id: String(o.optionId ?? o.id ?? ''),
        label: String(o.name ?? o.label ?? ''),
        ...(typeof o.kind === 'string' ? { kind: o.kind } : {}),
      }))
      .filter((o) => o.id.length > 0);
    return {
      kind: 'approval',
      requestId,
      hostId,
      hostLabel,
      threadId: event.threadId,
      turnId: event.turnId ?? '',
      title: typeof event.data.title === 'string' ? event.data.title : '等待批准',
      options,
      ts: event.ts,
    };
  }
  if (event.type === 'input.request') {
    const requestId = typeof event.data.inputId === 'string' ? event.data.inputId : '';
    if (!requestId) return null;
    const kind = event.data.kind === 'plan' ? 'plan' : 'question';
    const questions = Array.isArray(event.data.questions) ? event.data.questions : [];
    const firstQ = questions[0] && typeof questions[0] === 'object' ? questions[0] as Record<string, unknown> : null;
    const rawOpts = Array.isArray(firstQ?.options) ? firstQ.options : [];
    const options = rawOpts
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object' && !Array.isArray(o)))
      .map((o) => ({
        id: String(o.value ?? o.label ?? ''),
        label: String(o.label ?? o.value ?? ''),
      }))
      .filter((o) => o.id.length > 0);
    const title = String(firstQ?.question ?? firstQ?.header ?? event.data.title ?? (kind === 'plan' ? '计划待确认' : '等待回答'));
    return {
      kind,
      requestId,
      hostId,
      hostLabel,
      threadId: event.threadId,
      turnId: event.turnId ?? '',
      title,
      options,
      ts: event.ts,
    };
  }
  return null;
}

/**
 * Maintains one persistent SSE subscription (`GET /api/stream`) per online remote node
 * through `HostRegistry`, fan-outs normalized events to local subscribers, and caches
 * lightweight remote thread metadata/event reads with automatic invalidation.
 */
export class RemoteEventBridge {
  private readonly listeners = new Set<(item: RemoteHostEvent) => void>();
  private readonly subs = new Map<string, HostSubscription>();
  private readonly threadCache = new Map<string, CacheEntry<RemoteThreadSummary>>();
  private readonly threadListCache = new Map<string, CacheEntry<RemoteThreadSummary[]>>();
  private readonly threadListSnapshot = new Map<string, RemoteThreadSummary[]>();
  private readonly eventsCache = new Map<string, CacheEntry<StoredEvent[]>>();
  private readonly pendingByKey = new Map<string, RemotePendingRequest>();
  private readonly refreshTimers = new Map<string, NodeJS.Timeout>();
  private readonly retryMinMs: number;
  private readonly retryMaxMs: number;
  private readonly cacheTtlMs: number;
  private readonly streamPath: string;
  private offStatus: (() => void) | null = null;
  private started = false;
  private disposed = false;

  constructor(
    private readonly hosts: HostRegistry,
    opts: RemoteEventBridgeOptions = {},
  ) {
    this.retryMinMs = opts.retryMinMs ?? DEFAULT_RETRY_MIN_MS;
    this.retryMaxMs = opts.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.streamPath = opts.streamPath ?? '/api/stream';
  }

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.offStatus = this.hosts.onStatusChange((host) => this.onHostStatus(host));
    for (const host of this.hosts.list()) {
      if (host.status === 'online') this.ensureConnected(host);
    }
  }

  subscribe(listener: (item: RemoteHostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async getThread(hostId: string, threadId: string, opts: { fresh?: boolean } = {}): Promise<RemoteThreadSummary> {
    const key = cacheKey(hostId, threadId);
    const now = Date.now();
    if (!opts.fresh) {
      const hit = this.threadCache.get(key);
      if (hit && hit.expiresAt > now) return hit.value;
    }
    const thread = await this.hosts.call<RemoteThreadSummary>(
      hostId,
      'GET',
      `/api/threads/${encodeURIComponent(threadId)}`,
    );
    this.setCache(this.threadCache, key, thread);
    return thread;
  }

  /** Fetches the remote node's thread list with TTL caching so callers never hammer the relay. */
  async listThreads(hostId: string, opts: { fresh?: boolean; archived?: boolean } = {}): Promise<RemoteThreadSummary[]> {
    const archived = opts.archived === true;
    const key = `${hostId}\0list:${archived ? '1' : '0'}`;
    const now = Date.now();
    if (!opts.fresh) {
      const hit = this.threadListCache.get(key);
      if (hit && hit.expiresAt > now) return hit.value;
    }
    const suffix = archived ? '?archived=1' : '';
    const rows = await this.hosts.call<RemoteThreadSummary[]>(hostId, 'GET', `/api/threads${suffix}`);
    const list = Array.isArray(rows) ? rows : [];
    this.setCache(this.threadListCache, key, list);
    if (!archived) this.threadListSnapshot.set(hostId, list);
    return list;
  }

  /** Refreshes thread list caches for all online remote nodes (obeys cache TTL unless `fresh`). */
  async refreshAllOnline(opts: { fresh?: boolean } = {}): Promise<void> {
    const online = this.hosts.list().filter((host) => host.status === 'online');
    await Promise.allSettled(online.map((host) => this.listThreads(host.id, opts)));
  }

  /** Synchronous view of cached threads for online remote nodes (or a specific host). */
  cachedThreads(hostId?: string): CachedRemoteThread[] {
    const out: CachedRemoteThread[] = [];
    const targetHosts = hostId
      ? [this.hosts.infoOf(hostId)].filter((h): h is HostInfo => Boolean(h))
      : this.hosts.list().filter((h) => h.status === 'online');
    for (const host of targetHosts) {
      const list = this.threadListSnapshot.get(host.id) ?? [];
      for (const thread of list) {
        out.push({ hostId: host.id, hostLabel: host.label, thread: this.withLivePending(host.id, thread) });
      }
    }
    return out;
  }

  /** Synchronous lookup of one cached remote thread (checks single-thread cache then list snapshot). */
  cachedThread(hostId: string, threadId: string): CachedRemoteThread | null {
    const info = this.hosts.infoOf(hostId);
    if (!info) return null;
    const hit = this.threadCache.get(cacheKey(hostId, threadId));
    if (hit) return { hostId, hostLabel: info.label, thread: this.withLivePending(hostId, hit.value) };
    const snap = this.threadListSnapshot.get(hostId)?.find((t) => t.id === threadId);
    if (snap) return { hostId, hostLabel: info.label, thread: this.withLivePending(hostId, snap) };
    return null;
  }

  /** Live pending approval/question/plan requests observed via SSE. */
  pendingRequests(hostId?: string, threadId?: string): RemotePendingRequest[] {
    const out: RemotePendingRequest[] = [];
    for (const req of this.pendingByKey.values()) {
      if (hostId && req.hostId !== hostId) continue;
      if (threadId && req.threadId !== threadId) continue;
      out.push(req);
    }
    return out;
  }

  async listThreadEvents(
    hostId: string,
    threadId: string,
    opts: ListRemoteThreadEventsOptions = {},
  ): Promise<StoredEvent[]> {
    const params = new URLSearchParams();
    if (opts.all) params.set('all', '1');
    else if (opts.tail) params.set('tail', '1');
    else if (opts.before && opts.before > 0) params.set('before', String(opts.before));
    else if (opts.after && opts.after > 0) params.set('after', String(opts.after));
    const suffix = params.toString() ? `?${params.toString()}` : '';
    const key = `${cacheKey(hostId, threadId)}\0${suffix}`;
    const now = Date.now();
    if (!opts.fresh) {
      const hit = this.eventsCache.get(key);
      if (hit && hit.expiresAt > now) return hit.value;
    }
    const events = await this.hosts.call<StoredEvent[]>(
      hostId,
      'GET',
      `/api/threads/${encodeURIComponent(threadId)}/events${suffix}`,
    );
    const list = Array.isArray(events) ? events : [];
    this.setCache(this.eventsCache, key, list);
    return list;
  }

  invalidateThread(hostId: string, threadId: string): void {
    const key = cacheKey(hostId, threadId);
    this.threadCache.delete(key);
    this.threadListCache.delete(`${hostId}\0list:0`);
    this.threadListCache.delete(`${hostId}\0list:1`);
    const prefix = `${key}\0`;
    for (const k of this.eventsCache.keys()) {
      if (k.startsWith(prefix)) this.eventsCache.delete(k);
    }
  }

  invalidateHost(hostId: string): void {
    const prefix = `${hostId}\0`;
    for (const k of this.threadCache.keys()) {
      if (k.startsWith(prefix)) this.threadCache.delete(k);
    }
    for (const k of this.threadListCache.keys()) {
      if (k.startsWith(prefix)) this.threadListCache.delete(k);
    }
    for (const k of this.eventsCache.keys()) {
      if (k.startsWith(prefix)) this.eventsCache.delete(k);
    }
    for (const [k, req] of this.pendingByKey) {
      if (req.hostId === hostId) this.pendingByKey.delete(k);
    }
    this.threadListSnapshot.delete(hostId);
    const timer = this.refreshTimers.get(hostId);
    if (timer) {
      clearTimeout(timer);
      this.refreshTimers.delete(hostId);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offStatus?.();
    this.offStatus = null;
    for (const sub of this.subs.values()) this.teardownSub(sub);
    for (const timer of this.refreshTimers.values()) clearTimeout(timer);
    this.refreshTimers.clear();
    this.subs.clear();
    this.listeners.clear();
    this.threadCache.clear();
    this.threadListCache.clear();
    this.threadListSnapshot.clear();
    this.eventsCache.clear();
    this.pendingByKey.clear();
  }

  private onHostStatus(host: HostInfo): void {
    if (this.disposed) return;
    if (host.status === 'online') {
      this.ensureConnected(host);
    } else {
      this.disconnect(host.id);
      this.invalidateHost(host.id);
    }
  }

  private ensureConnected(host: HostInfo): void {
    if (this.disposed) return;
    const existing = this.subs.get(host.id);
    if (existing) {
      existing.label = host.label;
      if (existing.active || existing.abort) return;
      if (existing.retryTimer) {
        clearTimeout(existing.retryTimer);
        existing.retryTimer = null;
      }
      existing.attempt = 0;
      void this.connect(existing);
      return;
    }
    const sub: HostSubscription = {
      hostId: host.id,
      label: host.label,
      abort: null,
      retryTimer: null,
      attempt: 0,
      generation: 0,
      active: false,
    };
    this.subs.set(host.id, sub);
    void this.connect(sub);
  }

  private disconnect(hostId: string): void {
    const sub = this.subs.get(hostId);
    if (!sub) return;
    this.teardownSub(sub);
    this.subs.delete(hostId);
  }

  private teardownSub(sub: HostSubscription): void {
    sub.generation++;
    sub.active = false;
    if (sub.retryTimer) {
      clearTimeout(sub.retryTimer);
      sub.retryTimer = null;
    }
    if (sub.abort) {
      const controller = sub.abort;
      sub.abort = null;
      controller.abort();
    }
  }

  private async connect(sub: HostSubscription): Promise<void> {
    if (this.disposed || this.subs.get(sub.hostId) !== sub) return;
    const currentInfo = this.hosts.infoOf(sub.hostId);
    if (!currentInfo || currentInfo.status !== 'online') {
      this.disconnect(sub.hostId);
      return;
    }
    sub.label = currentInfo.label;

    const generation = ++sub.generation;
    const abort = new AbortController();
    sub.abort = abort;
    sub.active = true;
    const isCurrent = () => !this.disposed && this.subs.get(sub.hostId) === sub && sub.generation === generation && !abort.signal.aborted;

    try {
      const res = await this.hosts.stream(sub.hostId, this.streamPath, abort.signal);
      if (!isCurrent()) {
        if ('destroy' in res.body && typeof res.body.destroy === 'function') res.body.destroy();
        return;
      }
      if (res.status >= 400) {
        if ('destroy' in res.body && typeof res.body.destroy === 'function') res.body.destroy();
        throw new Error(`HTTP ${res.status}`);
      }
      sub.attempt = 0;
      void this.listThreads(sub.hostId, { fresh: true }).catch(() => undefined);
      await this.consumeSse(sub, res.body, isCurrent);
    } catch {
      // Errors trigger backoff reconnect below if the host is still online and active.
    } finally {
      if (sub.generation === generation) {
        sub.active = false;
        sub.abort = null;
      }
    }

    if (!isCurrent()) return;
    this.scheduleReconnect(sub);
  }

  private async consumeSse(
    sub: HostSubscription,
    body: NodeJS.ReadableStream,
    isCurrent: () => boolean,
  ): Promise<void> {
    let buffer = '';
    const decoder = new StringDecoder('utf8');
    const flushLines = (raw: string) => {
      const lines = raw.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trimStart();
        if (!payload) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }
        if (!isStoredEvent(parsed)) continue;
        const event: StoredEvent = {
          threadId: parsed.threadId,
          seq: typeof parsed.seq === 'number' ? parsed.seq : 0,
          turnId: typeof parsed.turnId === 'string' ? parsed.turnId : null,
          type: parsed.type,
          ts: typeof parsed.ts === 'string' ? parsed.ts : new Date().toISOString(),
          data: parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data) ? parsed.data : {},
        };
        this.trackEventState(sub.hostId, sub.label, event);
        if (event.threadId && INVALIDATE_EVENTS.has(event.type)) {
          this.invalidateThread(sub.hostId, event.threadId);
          this.scheduleListRefresh(sub.hostId);
        }
        this.emitEvent({ hostId: sub.hostId, hostLabel: sub.label, event });
      }
    };

    try {
      for await (const chunk of body) {
        if (!isCurrent()) return;
        buffer += typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk as Uint8Array));
        if (buffer.includes('\n')) flushLines(buffer);
      }
      if (isCurrent()) {
        buffer += decoder.end();
        if (buffer.trim()) flushLines(`${buffer}\n`);
      }
    } finally {
      if ('destroy' in body && typeof body.destroy === 'function') body.destroy();
    }
  }

  private withLivePending(hostId: string, thread: RemoteThreadSummary): RemoteThreadSummary {
    const reqs = this.pendingRequests(hostId, thread.id);
    if (!reqs.length) return thread;
    const first = reqs[0]!;
    return { ...thread, waiting: true, waitingReason: first.kind };
  }

  private trackEventState(hostId: string, hostLabel: string, event: StoredEvent): void {
    const req = extractPendingFromEvent(hostId, hostLabel, event);
    if (req) {
      this.pendingByKey.set(`${hostId}\0${req.requestId}`, req);
      return;
    }
    if (event.type === 'approval.resolved') {
      const id = typeof event.data.approvalId === 'string' ? event.data.approvalId : '';
      if (id) this.pendingByKey.delete(`${hostId}\0${id}`);
      return;
    }
    if (event.type === 'input.resolved') {
      const id = typeof event.data.inputId === 'string' ? event.data.inputId : '';
      if (id) this.pendingByKey.delete(`${hostId}\0${id}`);
      return;
    }
    if (event.type === 'turn.done' || event.type === 'turn.error' || (event.type as string) === 'turn.cancelled') {
      for (const [k, item] of this.pendingByKey) {
        if (item.hostId === hostId && item.threadId === event.threadId && (!event.turnId || item.turnId === event.turnId)) {
          this.pendingByKey.delete(k);
        }
      }
      const snap = this.threadListSnapshot.get(hostId);
      if (snap) {
        this.threadListSnapshot.set(hostId, snap.map((t) =>
          t.id === event.threadId ? { ...t, status: event.type === 'turn.error' ? 'error' : 'idle', updatedAt: event.ts } : t));
      }
      return;
    }
    if (event.type === 'turn.started') {
      const snap = this.threadListSnapshot.get(hostId);
      if (snap) {
        this.threadListSnapshot.set(hostId, snap.map((t) =>
          t.id === event.threadId ? { ...t, status: 'running', updatedAt: event.ts } : t));
      }
    }
  }

  private scheduleListRefresh(hostId: string): void {
    if (this.disposed || this.refreshTimers.has(hostId)) return;
    const timer = setTimeout(() => {
      this.refreshTimers.delete(hostId);
      if (this.disposed) return;
      const info = this.hosts.infoOf(hostId);
      if (!info || info.status !== 'online') return;
      void this.listThreads(hostId, { fresh: true }).catch(() => undefined);
    }, DEFAULT_REFRESH_DEBOUNCE_MS);
    timer.unref?.();
    this.refreshTimers.set(hostId, timer);
  }

  private emitEvent(item: RemoteHostEvent): void {
    for (const listener of [...this.listeners]) {
      try { listener(item); } catch { /* listener errors must not break the SSE stream */ }
    }
  }

  private scheduleReconnect(sub: HostSubscription): void {
    if (this.disposed || this.subs.get(sub.hostId) !== sub || sub.retryTimer) return;
    const info = this.hosts.infoOf(sub.hostId);
    if (!info || info.status !== 'online') {
      this.disconnect(sub.hostId);
      return;
    }
    const delay = Math.min(this.retryMaxMs, this.retryMinMs * 2 ** Math.min(sub.attempt++, 10));
    const timer = setTimeout(() => {
      sub.retryTimer = null;
      void this.connect(sub);
    }, delay);
    timer.unref?.();
    sub.retryTimer = timer;
  }

  private setCache<T>(map: Map<string, CacheEntry<T>>, key: string, value: T): void {
    if (map.has(key)) map.delete(key);
    map.set(key, { value, expiresAt: Date.now() + this.cacheTtlMs });
    while (map.size > MAX_CACHE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
}
