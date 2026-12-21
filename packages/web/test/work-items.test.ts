import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Thread, WorkItemKind, WorkItemsSnapshot, WorkItemState } from '../src/api';
import {
  deriveWorkItemsCounts,
  dockCountsFromWorkItems,
  isMissingWorkItemsEndpoint,
  parseWorkItemsSnapshot,
  topicFamilyCountView,
  type TopicFamilyBuckets,
} from '../src/supervision';

const item = (id: string, kind: WorkItemKind, state: WorkItemState, extra: Record<string, unknown> = {}) => ({
  id,
  kind,
  state,
  title: id,
  tag: null,
  agent: null,
  hostId: null,
  targetId: id,
  updatedAt: '2026-12-21T10:00:00.000Z',
  summary: null,
  pendingCount: 0,
  ...extra,
});

test('workItems parsing keeps valid rows, drops malformed/duplicate rows, and derives missing counts', () => {
  const parsed = parseWorkItemsSnapshot({
    ownerId: 'root',
    rootId: 'root',
    counts: { needsYou: 1, running: 1, failed: 0, done: 1, total: 3 },
    items: [
      item('b1', 'branch', 'needs_you'),
      item('b2', 'branch', 'running'),
      item('b3', 'branch', 'done'),
      item('b2', 'branch', 'running'),
      { ...item('bad', 'branch', 'running'), kind: 'unknown-kind' },
      { id: 'missing-state', kind: 'branch', title: 'x', updatedAt: '2026-12-21T10:00:00.000Z' },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.items.length, 3, 'duplicate and malformed rows never reach the dock');
  assert.deepEqual(parsed.counts, { needsYou: 1, running: 1, failed: 0, done: 1, total: 3 });

  const withoutCounts = parseWorkItemsSnapshot({
    ownerId: 'root',
    items: [item('b1', 'branch', 'needs_you'), item('r1', 'review', 'failed')],
  });
  assert.ok(withoutCounts);
  assert.equal(withoutCounts.rootId, 'root');
  assert.deepEqual(withoutCounts.counts, { needsYou: 1, running: 0, failed: 1, done: 0, total: 2 });
  assert.deepEqual(deriveWorkItemsCounts(withoutCounts.items), withoutCounts.counts);

  assert.equal(parseWorkItemsSnapshot(null), null);
  assert.equal(parseWorkItemsSnapshot({ ownerId: 'root' }), null);
  assert.equal(parseWorkItemsSnapshot({ items: [] }), null);
});

test('dock counts come from the server projection and keep the separately-rendered watch pill out of branch totals', () => {
  const snapshot: WorkItemsSnapshot = {
    ownerId: 'root',
    rootId: 'root',
    counts: { needsYou: 2, running: 4, failed: 1, done: 1, total: 8 },
    items: [
      item('n1', 'branch', 'needs_you'),
      item('n2', 'review', 'needs_you'),
      item('f1', 'branch', 'failed'),
      item('r1', 'branch', 'running'),
      item('r2', 'review', 'running'),
      item('r3', 'drift', 'running'),
      item('w1', 'watch', 'running', { targetId: 'root' }),
      item('d1', 'branch', 'done'),
    ],
  };

  const counts = dockCountsFromWorkItems(snapshot);
  assert.deepEqual(counts, {
    needsYou: 3,
    working: 3,
    done: 1,
    failed: 1,
    total: 7,
    source: 'server',
  }, 'failed joins Needs You; watch is not counted as a fourth branch pill');

  const local: TopicFamilyBuckets = {
    total: 3,
    needsYou: [{ id: 'n' } as Thread],
    working: [{ id: 'w1' } as Thread, { id: 'w2' } as Thread],
    done: [],
  };
  assert.deepEqual(topicFamilyCountView(local, null), {
    needsYou: 1,
    working: 2,
    done: 0,
    failed: 0,
    total: 3,
    source: 'local',
  });
  assert.equal(topicFamilyCountView(local, snapshot).source, 'server');
  assert.equal(topicFamilyCountView(local, undefined).source, 'local');
});

test('404 marks an old backend without the endpoint; other failures keep the current fallback silently', () => {
  assert.equal(isMissingWorkItemsEndpoint({ status: 404 }), true);
  assert.equal(isMissingWorkItemsEndpoint({ status: 500 }), false);
  assert.equal(isMissingWorkItemsEndpoint(new Error('network down')), false);
  assert.equal(isMissingWorkItemsEndpoint(null), false);
});
