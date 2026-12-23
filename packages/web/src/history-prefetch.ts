import { useCallback, useEffect, useRef } from 'react';
import { Api, type Thread } from './api';
import { peekCachedPage, rememberPrefetchedPage } from './history';
import type { HostSource } from './sidebar';

export const PREFETCH_BATCH_LIMIT = 12;
export const REMOTE_PREFETCH_BATCH_LIMIT = 6;
const LIST_DEBOUNCE_MS = 500;
const IDLE_FALLBACK_MS = 120;
const HOVER_DEBOUNCE_MS = 100;

interface PrefetchState {
  updatedAtByThread: Map<string, string>;
  inFlight: Set<string>;
}

const prefetchStates = new WeakMap<Api, PrefetchState>();

function stateFor(api: Api): PrefetchState {
  let state = prefetchStates.get(api);
  if (!state) {
    state = { updatedAtByThread: new Map(), inFlight: new Set() };
    prefetchStates.set(api, state);
  }
  return state;
}

function maxEventTimestamp(events: Array<{ ts: string }>): number {
  let best = NaN;
  for (const ev of events) {
    const parsed = Date.parse(ev.ts);
    if (Number.isFinite(parsed) && (!Number.isFinite(best) || parsed > best)) best = parsed;
  }
  return best;
}

/** True when this completed thread has no cached page covering its current `updatedAt`. */
export function needsThreadPrefetch(api: Api, thread: Pick<Thread, 'id' | 'updatedAt'>): boolean {
  const state = stateFor(api);
  if (state.inFlight.has(thread.id)) return false;
  const cached = peekCachedPage(api, thread.id)?.page;
  const attempted = state.updatedAtByThread.get(thread.id);
  if (attempted === thread.updatedAt) return false;
  if (!cached) return true;
  const updatedMs = Date.parse(thread.updatedAt);
  const cachedMs = maxEventTimestamp(cached.events);
  if (Number.isFinite(updatedMs) && Number.isFinite(cachedMs) && cachedMs >= updatedMs) {
    return false;
  }
  return true;
}

export interface SelectPrefetchOptions {
  selectedId?: string | null;
  limit?: number;
  needsPrefetch?: (thread: Thread) => boolean;
}

/**
 * Picks completed, non-archived, non-external threads to prefetch in priority order:
 * 1) unread completed threads (both top-level and fork sub-branches), newest first;
 * 2) remaining recently updated completed threads, newest first.
 */
export function selectPrefetchCandidates(threads: Thread[], opts: SelectPrefetchOptions = {}): Thread[] {
  const limit = opts.limit ?? PREFETCH_BATCH_LIMIT;
  if (limit <= 0) return [];
  const needs = opts.needsPrefetch;
  const eligible = threads.filter((thread) => {
    if (thread.status === 'running') return false;
    if (thread.archivedAt || thread.external) return false;
    if (opts.selectedId && thread.id === opts.selectedId) return false;
    if (needs && !needs(thread)) return false;
    return true;
  });
  eligible.sort((a, b) => {
    const aUnread = a.unread ? 0 : 1;
    const bUnread = b.unread ? 0 : 1;
    if (aUnread !== bUnread) return aUnread - bUnread;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
    return a.id.localeCompare(b.id);
  });
  return eligible.slice(0, limit);
}

async function fetchBatch(api: Api, targets: Thread[], signal?: AbortSignal): Promise<void> {
  if (api.demo || targets.length === 0) return;
  const state = stateFor(api);
  const batch = targets.filter((thread) => !state.inFlight.has(thread.id));
  if (!batch.length) return;
  for (const thread of batch) state.inFlight.add(thread.id);
  try {
    const { pages } = await api.prefetchHistory(batch.map((thread) => thread.id), signal);
    if (signal?.aborted) return;
    for (const thread of batch) {
      const page = pages[thread.id];
      if (page) rememberPrefetchedPage(api, thread.id, page);
      state.updatedAtByThread.set(thread.id, thread.updatedAt);
    }
  } catch {
    // Background prefetch never surfaces errors to the user.
  } finally {
    for (const thread of batch) state.inFlight.delete(thread.id);
  }
}

const hoverTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Prefetch one completed thread on pointer intent (immediate on press, debounced on hover). */
export function prefetchThreadOnIntent(
  api: Api | null | undefined,
  thread: Thread | null | undefined,
  immediate = false,
): void {
  if (!api || api.demo || !thread) return;
  if (thread.status === 'running' || thread.archivedAt || thread.external) return;
  if (!needsThreadPrefetch(api, thread)) return;
  const key = `${api.host ?? ''}\u0000${thread.id}`;
  const prev = hoverTimers.get(key);
  if (prev !== undefined) {
    clearTimeout(prev);
    hoverTimers.delete(key);
  }
  if (immediate) {
    void fetchBatch(api, [thread]);
    return;
  }
  const timer = setTimeout(() => {
    hoverTimers.delete(key);
    if (needsThreadPrefetch(api, thread)) void fetchBatch(api, [thread]);
  }, HOVER_DEBOUNCE_MS);
  hoverTimers.set(key, timer);
}

/** Cancel a pending hover-intent prefetch when the pointer leaves before the debounce elapses. */
export function cancelThreadIntentPrefetch(api: Api | null | undefined, threadId: string | null | undefined): void {
  if (!api || !threadId) return;
  const key = `${api.host ?? ''}\u0000${threadId}`;
  const prev = hoverTimers.get(key);
  if (prev !== undefined) {
    clearTimeout(prev);
    hoverTimers.delete(key);
  }
}

function scheduleIdle(run: () => void): () => void {
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  const cic = (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
  if (typeof ric === 'function') {
    const id = ric(run, { timeout: 1000 });
    return () => { if (typeof cic === 'function') cic(id); };
  }
  const id = setTimeout(run, IDLE_FALLBACK_MS);
  return () => clearTimeout(id);
}

export type ThreadPrefetchHandler = (thread: Thread, hostId: string | null | undefined, mode: 'hover' | 'down' | 'leave') => void;

export interface CompletedThreadPrefetchParams {
  api: Api | null;
  threads: Thread[];
  selectedId: string | null;
  enabled: boolean;
  token: string;
  hostId: string | null;
  merging: boolean;
  elsewhere: HostSource[];
}

/**
 * Low-priority background prefetcher for completed/unread threads (including sub-branches and
 * online remote hosts in merged view). Returns an intent handler for sidebar row hover/press.
 */
export function useCompletedThreadPrefetch({
  api,
  threads,
  selectedId,
  enabled,
  token,
  hostId,
  merging,
  elsewhere,
}: CompletedThreadPrefetchParams): ThreadPrefetchHandler {
  const remoteApisRef = useRef<Map<string, Api>>(new Map());
  const remoteApiFor = useCallback((targetHostId: string | null): Api | null => {
    if (!token || !api || api.demo) return null;
    if (targetHostId === hostId) return api;
    const key = `${token}\u0000${targetHostId ?? ''}`;
    let cached = remoteApisRef.current.get(key);
    if (!cached) {
      cached = new Api(token, '', targetHostId);
      remoteApisRef.current.set(key, cached);
    }
    return cached;
  }, [api, hostId, token]);

  useEffect(() => {
    if (!enabled || !api || api.demo) return;
    const ctrl = new AbortController();
    let cancelIdle: (() => void) | undefined;
    const timer = setTimeout(() => {
      cancelIdle = scheduleIdle(() => {
        if (ctrl.signal.aborted) return;
        const primary = selectPrefetchCandidates(threads, {
          selectedId,
          limit: PREFETCH_BATCH_LIMIT,
          needsPrefetch: (thread) => needsThreadPrefetch(api, thread),
        });
        if (primary.length) void fetchBatch(api, primary, ctrl.signal);
        if (merging && token) {
          for (const source of elsewhere) {
            if (source.state !== 'live' && source.state !== 'cached') continue;
            const remoteApi = remoteApiFor(source.hostId);
            if (!remoteApi) continue;
            const candidates = selectPrefetchCandidates(source.threads, {
              selectedId: source.hostId === hostId ? selectedId : null,
              limit: REMOTE_PREFETCH_BATCH_LIMIT,
              needsPrefetch: (thread) => needsThreadPrefetch(remoteApi, thread),
            });
            if (candidates.length) void fetchBatch(remoteApi, candidates, ctrl.signal);
          }
        }
      });
    }, LIST_DEBOUNCE_MS);
    return () => {
      ctrl.abort();
      clearTimeout(timer);
      cancelIdle?.();
    };
  }, [api, threads, selectedId, enabled, merging, elsewhere, token, hostId, remoteApiFor]);

  return useCallback<ThreadPrefetchHandler>((thread, targetHostId, mode) => {
    const resolved = targetHostId === undefined ? hostId : targetHostId;
    const targetApi = remoteApiFor(resolved);
    if (!targetApi) return;
    if (mode === 'leave') cancelThreadIntentPrefetch(targetApi, thread.id);
    else prefetchThreadOnIntent(targetApi, thread, mode === 'down');
  }, [hostId, remoteApiFor]);
}
