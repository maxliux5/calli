import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Api, ApiError, type Thread } from '../src/api';
import { clearHistoryCache, cachedHistoryPage } from '../src/history-cache';
import { historyPage, peekCachedPage, rememberPrefetchedPage, watchHistory, type HistoryPage } from '../src/history';
import { needsThreadPrefetch, PREFETCH_BATCH_LIMIT, selectPrefetchCandidates } from '../src/history-prefetch';
import type { StoredEvent } from '../src/timeline';

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
    clear: () => { data.clear(); },
  };
}

const makeThread = (id: string, overrides: Partial<Thread> = {}): Thread => ({
  id,
  title: id,
  preview: '',
  agent: 'pi',
  agentSessionId: `sess-${id}`,
  cwd: '/tmp/repo',
  cwdReal: '/tmp/repo',
  permissionMode: 'default',
  model: null,
  effort: null,
  status: 'idle',
  unread: false,
  pinned: false,
  archivedAt: null,
  sectionId: null,
  updatedAt: '2026-12-23T01:00:00.000Z',
  createdAt: '2026-12-23T00:00:00.000Z',
  ...overrides,
} as Thread);

const makeEvent = (threadId: string, seq: number, text = `msg ${seq}`, ts = '2026-12-23T01:00:00.000Z'): StoredEvent => ({
  threadId,
  turnId: `turn-${seq}`,
  seq,
  type: 'turn.started',
  ts,
  data: { text },
});

const previousStorage = (globalThis as { localStorage?: Storage }).localStorage;

beforeEach(() => {
  (globalThis as { localStorage?: unknown }).localStorage = memoryStorage();
  clearHistoryCache();
});

afterEach(() => {
  clearHistoryCache();
  (globalThis as { localStorage?: unknown }).localStorage = previousStorage;
});

test('selectPrefetchCandidates prioritizes unread (including fork sub-branches), excludes running/archived/external/selected, caps at 12', () => {
  const threads: Thread[] = [
    makeThread('running-unread', { status: 'running', unread: true, updatedAt: '2026-12-23T10:00:00.000Z' }),
    makeThread('archived-unread', { archivedAt: '2026-12-23T09:00:00.000Z', unread: true, updatedAt: '2026-12-23T09:59:00.000Z' }),
    makeThread('external-unread', { external: { agent: 'pi', sessionId: 'ext', cwd: '/tmp', title: 'ext', updatedAt: '2026-12-23T09:58:00.000Z' } as any, unread: true, updatedAt: '2026-12-23T09:58:00.000Z' }),
    makeThread('selected-unread', { unread: true, updatedAt: '2026-12-23T09:57:00.000Z' }),
    makeThread('unread-fork-branch', { unread: true, forkGroup: 'root-1', forkKind: 'fork', updatedAt: '2026-12-23T08:00:00.000Z' }),
    makeThread('unread-top', { unread: true, updatedAt: '2026-12-23T09:00:00.000Z' }),
    ...Array.from({ length: 14 }, (_, i) => makeThread(`read-${String(i).padStart(2, '0')}`, {
      unread: false,
      updatedAt: `2026-12-23T07:${String(i).padStart(2, '0')}:00.000Z`,
    })),
  ];

  const picked = selectPrefetchCandidates(threads, {
    selectedId: 'selected-unread',
    needsPrefetch: (thread) => thread.id !== 'read-13',
  });

  assert.equal(picked.length, PREFETCH_BATCH_LIMIT);
  assert.equal(picked[0].id, 'unread-top');
  assert.equal(picked[1].id, 'unread-fork-branch');
  // read-13 is skipped by needsPrefetch, so read-12 comes right after unread items.
  assert.equal(picked[2].id, 'read-12');
  assert.ok(!picked.some((t) => ['running-unread', 'archived-unread', 'external-unread', 'selected-unread', 'read-13'].includes(t.id)));
});

test('rememberPrefetchedPage never downgrades a full first page and writes both memory and storage', () => {
  const api = { demo: false, host: null } as unknown as Api;
  const full: HistoryPage = {
    events: [makeEvent('t1', 1, 'old'), makeEvent('t1', 2, 'latest')],
    snapshotSeq: 10,
    nextCursor: 1,
    hasOlder: true,
  };
  const partialSame: HistoryPage = {
    events: [makeEvent('t1', 2, 'latest')],
    snapshotSeq: 10,
    nextCursor: 2,
    hasOlder: true,
    partialFirstPage: true,
  };
  const partialNewer: HistoryPage = {
    events: [makeEvent('t1', 3, 'brand new')],
    snapshotSeq: 15,
    nextCursor: 3,
    hasOlder: true,
    partialFirstPage: true,
  };

  assert.equal(rememberPrefetchedPage(api, 't1', partialSame), true);
  assert.equal(peekCachedPage(api, 't1')?.source, 'memory');
  assert.equal(cachedHistoryPage(null, 't1')?.partialFirstPage, true);

  // Full page replaces partial page at same snapshotSeq.
  assert.equal(rememberPrefetchedPage(api, 't1', full), true);
  assert.equal(peekCachedPage(api, 't1')?.page.partialFirstPage, undefined);

  // Partial page at equal or older snapshotSeq must NOT overwrite the full page.
  assert.equal(rememberPrefetchedPage(api, 't1', partialSame), false);
  assert.equal(rememberPrefetchedPage(api, 't1', { ...partialSame, snapshotSeq: 8 }), false);
  assert.equal(peekCachedPage(api, 't1')?.page.events.length, 2);

  // Strictly newer partial page updates the cache so newly completed reply opens instantly.
  assert.equal(rememberPrefetchedPage(api, 't1', partialNewer), true);
  assert.equal(peekCachedPage(api, 't1')?.page.snapshotSeq, 15);
  assert.equal(cachedHistoryPage(null, 't1')?.snapshotSeq, 15);
});

test('watchHistory renders partialFirstPage immediately, bypasses partial cache, and upgrades in background', async () => {
  const id = 'th-partial-upgrade';
  let fetches = 0;
  const partial: HistoryPage = {
    events: [makeEvent(id, 20, 'latest question')],
    snapshotSeq: 25,
    nextCursor: 20,
    hasOlder: true,
    partialFirstPage: true,
  };
  const full: HistoryPage = {
    events: [makeEvent(id, 10, 'earlier question'), makeEvent(id, 20, 'latest question')],
    snapshotSeq: 25,
    nextCursor: 10,
    hasOlder: true,
  };
  const api = {
    demo: false,
    host: null,
    historyPage: async (): Promise<HistoryPage> => {
      fetches++;
      return full;
    },
    stream: async (_path: string, _push: (ev: StoredEvent) => void, signal: AbortSignal) => {
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  } as unknown as Api;

  rememberPrefetchedPage(api, id, partial);

  // Direct historyPage() must bypass partialFirstPage cache to fetch full first page.
  const calls: string[] = [];
  const ctrl = new AbortController();
  await watchHistory(api, id, ctrl.signal, {
    page: (p) => {
      calls.push(`page:${p.events.length}:${Boolean(p.partialFirstPage)}`);
    },
    upgradePage: (p, prev) => {
      calls.push(`upgrade:${prev.events.length}->${p.events.length}`);
      ctrl.abort();
    },
    events: () => {},
    error: () => { ctrl.abort(); },
  });

  assert.equal(fetches, 1);
  assert.deepEqual(calls, ['page:1:true', 'upgrade:1->2']);
  // After upgrade, cache holds the complete first page so subsequent historyPage hits memory.
  assert.equal((await historyPage(api, id)).events.length, 2);
  assert.equal(fetches, 1);
});

test('needsThreadPrefetch checks cached event timestamp against thread updatedAt', () => {
  const api = { demo: false, host: null } as unknown as Api;
  const t = makeThread('th-fresh', { updatedAt: '2026-12-23T02:00:00.000Z' });
  assert.equal(needsThreadPrefetch(api, t), true);

  rememberPrefetchedPage(api, 'th-fresh', {
    events: [makeEvent('th-fresh', 1, 'old', '2026-12-23T01:00:00.000Z')],
    snapshotSeq: 1,
    nextCursor: null,
    hasOlder: false,
  });
  assert.equal(needsThreadPrefetch(api, t), true);

  rememberPrefetchedPage(api, 'th-fresh', {
    events: [makeEvent('th-fresh', 2, 'new', '2026-12-23T02:00:00.000Z')],
    snapshotSeq: 2,
    nextCursor: null,
    hasOlder: false,
  });
  assert.equal(needsThreadPrefetch(api, t), false);
});

test('Api.prefetchHistory degrades silently to empty pages on 404 from older daemon', async () => {
  const api = new Api('tok', 'http://127.0.0.1:1', null);
  (api as any).request = async () => {
    throw new ApiError('not found', {}, 404);
  };
  const result = await api.prefetchHistory(['t1', 't2']);
  assert.deepEqual(result, { pages: {} });
  assert.deepEqual(await api.prefetchHistory([]), { pages: {} });
});
