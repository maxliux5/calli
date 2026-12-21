import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { AttachmentStore } from '../src/attachments.js';
import { createHttpServer } from '../src/http.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import {
  projectWorkItems,
  type WorkItemThreadFact,
} from '../src/work-items.js';

function fact(id: string, patch: Partial<WorkItemThreadFact> = {}): WorkItemThreadFact {
  return {
    id,
    title: id,
    status: 'idle',
    done: false,
    archived: false,
    supervised: true,
    supervisedBy: 'root',
    pending: [],
    ...patch,
  };
}

test('projection deduplicates reviewer/checker rows and derives exact mixed-state counts', () => {
  const threads: WorkItemThreadFact[] = [
    fact('b-run', { status: 'running', updatedAt: '2026-12-21T10:00:00.000Z' }),
    fact('b-wait', {
      updatedAt: '2026-12-21T11:00:00.000Z',
      waiting: 'question',
      pending: [{ requestId: 'q1' }],
    }),
    fact('b-fail', { updatedAt: '2026-12-21T12:00:00.000Z', lastError: 'build failed' }),
    fact('b-done', { updatedAt: '2026-12-21T13:00:00.000Z', done: true }),
    fact('b-review', {
      updatedAt: '2026-12-21T09:00:00.000Z',
      done: true,
      review: {
        status: 'running',
        updatedAt: '2026-12-21T14:00:00.000Z',
        reviewerThreadId: 'reviewer-1',
      },
    }),
    fact('reviewer-1', {
      updatedAt: '2026-12-21T14:00:00.000Z',
      reviewTargetId: 'b-review',
    }),
    fact('b-drift', {
      updatedAt: '2026-12-21T08:00:00.000Z',
      done: true,
      drift: {
        status: 'done',
        verdict: 'aligned',
        checkedAt: '2026-12-21T15:00:00.000Z',
        checkerThreadId: 'checker-1',
      },
    }),
    fact('checker-1', {
      updatedAt: '2026-12-21T15:00:00.000Z',
      driftTargetId: 'b-drift',
    }),
    fact('b-other-owner', { supervisedBy: 'handoff-a', status: 'running' }),
    fact('b-manual', { supervised: false, status: 'running' }),
    fact('b-archived', { archived: true, status: 'running' }),
    // Defensive duplicate from merged related listings.
    fact('b-run', { status: 'running', title: 'duplicate row', updatedAt: '2026-12-21T10:00:00.000Z' }),
  ];

  const snapshot = projectWorkItems({
    ownerId: 'root',
    rootId: 'root',
    threads,
    watch: { active: true, mode: 'loop', goal: '盯着回归' },
    ownerUpdatedAt: '2026-12-21T16:00:00.000Z',
  });

  assert.deepEqual(snapshot.counts, {
    needsYou: 1,
    running: 3,
    failed: 1,
    done: 4,
    total: 9,
  });
  assert.equal(new Set(snapshot.items.map((item) => `${item.kind}:${item.id}`)).size, snapshot.items.length, 'zero duplicate identities');
  assert.equal(snapshot.items.filter((item) => item.kind === 'branch').length, 6, 'reviewer and checker are not branch items');
  assert.equal(snapshot.items.filter((item) => item.kind === 'review').length, 1);
  assert.equal(snapshot.items.filter((item) => item.kind === 'drift').length, 1);
  assert.equal(snapshot.items.filter((item) => item.kind === 'watch').length, 1);
  assert.equal(snapshot.items.find((item) => item.targetId === 'b-wait')?.pendingCount, 1);
  assert.equal(snapshot.items.find((item) => item.kind === 'watch')?.targetId, 'root');

  assert.deepEqual(snapshot.items.map((item) => item.state), [
    'needs_you',
    'running', 'running', 'running',
    'failed',
    'done', 'done', 'done', 'done',
  ]);
  assert.deepEqual(
    snapshot.items.filter((item) => item.state === 'running').map((item) => item.kind),
    ['watch', 'review', 'branch'],
    'running rows are newest first within the state rank',
  );

  const handoff = projectWorkItems({ ownerId: 'handoff-a', rootId: 'root', threads });
  assert.deepEqual(handoff.counts, { needsYou: 0, running: 1, failed: 0, done: 0, total: 1 });
  assert.deepEqual(handoff.items.map((item) => item.targetId), ['b-other-owner']);
});

test('review and drift outcomes map into the four shared states; inactive watch is not inventory', () => {
  const cases = [
    { kind: 'review', status: 'running', expected: 'running' },
    { kind: 'review', status: 'passed', expected: 'done' },
    { kind: 'review', status: 'changes_requested', expected: 'needs_you' },
    { kind: 'review', status: 'inconclusive', expected: 'failed' },
    { kind: 'drift', status: 'running', expected: 'running' },
    { kind: 'drift', status: 'done', verdict: 'aligned', expected: 'done' },
    { kind: 'drift', status: 'done', verdict: 'drifted', expected: 'needs_you' },
    { kind: 'drift', status: 'done', verdict: 'stop', expected: 'failed' },
    { kind: 'drift', status: 'inconclusive', expected: 'failed' },
  ] as const;

  for (const entry of cases) {
    const thread = fact(`target-${entry.kind}-${entry.status}-${'verdict' in entry ? entry.verdict : ''}`, {
      done: true,
      ...(entry.kind === 'review'
        ? { review: { status: entry.status, summary: 'check summary' } }
        : {
            drift: {
              status: entry.status,
              ...('verdict' in entry && entry.verdict ? { verdict: entry.verdict } : {}),
            },
          }),
    });
    const snapshot = projectWorkItems({
      ownerId: 'root',
      threads: [thread],
      watch: { active: false, mode: 'watch' },
    });
    const item = snapshot.items.find((candidate) => candidate.kind === entry.kind);
    assert.equal(item?.state, entry.expected, `${entry.kind}/${entry.status} should map to ${entry.expected}`);
  }
});

test('HTTP work-items shares related projection, enforces auth/404, and isolates parallel handoff owners', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'calli-work-items-'));
  const store = new Store(join(dir, 'data'));
  const manager = new ThreadManager(store, new Map(), [dir], new AttachmentStore(join(dir, 'attachments')));
  const server = createHttpServer({ manager, token: 'wi-token', webDir: null, version: 'test' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const seed = (id: string, patch: Record<string, unknown> = {}) => store.createThread({
    id,
    agent: 'fake',
    cwd: dir,
    title: id,
    permissionMode: 'ask',
    model: null,
    effort: null,
    handover: null,
    forkedFrom: null,
    forkGroup: null,
    forkKind: null,
    forkTag: null,
    supervised: false,
    ...patch,
  } as Parameters<Store['createThread']>[0]);

  seed('root', { title: 'root' });
  seed('handoff-a', { forkGroup: 'root', forkedFrom: 'root', forkKind: 'handoff' });
  seed('handoff-b', { forkGroup: 'root', forkedFrom: 'root', forkKind: 'handoff' });
  seed('worker-root', {
    forkGroup: 'root', forkedFrom: 'root', forkKind: 'fork', supervised: true, supervisedBy: 'root',
  });
  seed('worker-a', {
    forkGroup: 'root', forkedFrom: 'handoff-a', forkKind: 'fork', supervised: true, supervisedBy: 'handoff-a',
  });
  seed('worker-b', {
    forkGroup: 'root', forkedFrom: 'handoff-b', forkKind: 'fork', supervised: true, supervisedBy: 'handoff-b',
  });
  seed('reviewer-a', {
    forkGroup: 'root', forkedFrom: 'handoff-a', forkKind: 'fork', forkTag: '盲审',
    supervised: true, supervisedBy: 'handoff-a',
  });
  seed('checker-b', {
    forkGroup: 'root', forkedFrom: 'handoff-b', forkKind: 'fork', forkTag: '漂移检查',
    supervised: true, supervisedBy: 'handoff-b',
  });
  const at = '2026-12-21T16:30:00.000Z';
  store.saveHubSetting('topicSupervision.reviews', {
    'worker-a': {
      status: 'running',
      reviewerThreadId: 'reviewer-a',
      ownerId: 'handoff-a',
      targetId: 'worker-a',
      reviewTargetId: 'worker-a',
      updatedAt: at,
      p0Count: null,
      p1Count: null,
      summary: null,
      checks: null,
      uiRequired: false,
      permissionGate: 'none',
      autoApprove: false,
      reviewerThreadIds: ['reviewer-a'],
    },
  });
  store.saveHubSetting('topicSupervision.drifts', {
    'worker-b': {
      status: 'done',
      verdict: 'aligned',
      score: 'on_track',
      summary: 'aligned',
      gaps: [],
      nextAction: 'accept',
      checkerThreadId: 'checker-b',
      ownerId: 'handoff-b',
      targetId: 'worker-b',
      checkedAt: at,
      updatedAt: at,
      permissionGate: 'none',
      autoApprove: false,
      checkerThreadIds: ['checker-b'],
    },
  });
  manager.topicSupervision.watch('root', { mode: 'on', goal: 'root patrol' });

  const request = async (path: string, token: string | null = 'wi-token', method = 'GET') => {
    const res = await fetch(base + path, {
      method,
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };

  try {
    assert.equal((await request('/api/threads/root/work-items', null)).status, 401);
    assert.equal((await request('/api/threads/root/related', null)).status, 401);
    assert.equal((await request('/api/threads/missing/work-items')).status, 404);
    assert.equal((await request('/api/threads/root/work-items', 'wi-token', 'POST')).status, 404);

    const root = await request('/api/threads/root/work-items');
    assert.equal(root.status, 200);
    assert.equal(root.body.ownerId, 'root');
    assert.deepEqual(root.body.items.map((item: any) => item.targetId).sort(), ['root', 'worker-root']);
    assert.deepEqual(root.body.counts, { needsYou: 0, running: 2, failed: 0, done: 0, total: 2 });

    const related = await request('/api/threads/root/related');
    assert.equal(related.status, 200);
    assert.deepEqual(related.body.workItems, root.body, 'related embeds exactly the same projection');

    const a = await request('/api/threads/handoff-a/work-items');
    assert.equal(a.status, 200);
    assert.deepEqual(a.body.items.map((item: any) => [item.kind, item.targetId]).sort(), [
      ['branch', 'worker-a'],
      ['review', 'worker-a'],
    ]);
    assert.equal(a.body.counts.total, 2);
    assert.ok(!a.body.items.some((item: any) => item.targetId === 'reviewer-a'), 'reviewer row is not a second branch');

    const b = await request('/api/threads/handoff-b/work-items');
    assert.deepEqual(b.body.items.map((item: any) => [item.kind, item.targetId]).sort(), [
      ['branch', 'worker-b'],
      ['drift', 'worker-b'],
    ]);
    assert.equal(b.body.counts.total, 2);
    assert.ok(!b.body.items.some((item: any) => item.targetId === 'checker-b'), 'checker row is not a second branch');

    assert.deepEqual(
      manager.topicSupervision.workItems('handoff-a'),
      a.body,
      'HTTP and in-process/CLI projection use one function',
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await manager.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
