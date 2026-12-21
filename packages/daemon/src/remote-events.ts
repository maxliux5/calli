import type { StoredEvent } from './events.js';
import type { HostInfo, HostRegistry } from './hosts.js';

export interface RemoteHostEvent {
  hostId: string;
  hostLabel: string;
  event: StoredEvent;
}

export interface RemoteThreadSummary {
  id: string;
  title: string;
  agent: string;
  cwd: string;
  status: string;
  archivedAt: string | null;
  unread: boolean;
  snoozedUntil: string | null;
  waiting: boolean;
  waitingReason: 'approval' | 'question' | 'plan' | null;
  [key: string]: unknown;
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
const MAX_CACHE_ENTRIES = 500;

function cacheKey(hostId: string, threadId: string): string {
  return `${hostId}\0${threadId}`;
}

function isStoredEvent(value: unknown): value is StoredEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ev = value as Record<string, unknown>;
  return typeof ev.type === 'string' && typeof ev.threadId === 'string';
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
  private readonly eventsCache = new Map<string, CacheEntry<StoredEvent[]>>();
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
    for (const k of this.eventsCache.keys()) {
      if (k.startsWith(prefix)) this.eventsCache.delete(k);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offStatus?.();
    this.offStatus = null;
    for (const sub of this.subs.values()) this.teardownSub(sub);
    this.subs.clear();
    this.listeners.clear();
    this.threadCache.clear();
    this.eventsCache.clear();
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
        if (event.threadId && INVALIDATE_EVENTS.has(event.type)) {
          this.invalidateThread(sub.hostId, event.threadId);
        }
        this.emitEvent({ hostId: sub.hostId, hostLabel: sub.label, event });
      }
    };

    try {
      for await (const chunk of body) {
        if (!isCurrent()) return;
        buffer += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
        if (buffer.includes('\n')) flushLines(buffer);
      }
      if (isCurrent() && buffer.trim()) flushLines(`${buffer}\n`);
    } finally {
      if ('destroy' in body && typeof body.destroy === 'function') body.destroy();
    }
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
