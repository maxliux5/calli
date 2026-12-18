import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import { AttachmentStore } from '../src/attachments.js';
import { AgyAdapter } from '../src/adapters/agy.js';
import type { ModelOption } from '../src/adapters/types.js';
import { createHttpServer } from '../src/http.js';
import { isTransientTurnError, retryDelayMs, StalledTurnWatchdog } from '../src/turn-resilience.js';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const wait = async (check: () => unknown, timeout = 10_000) => {
  const end = Date.now() + timeout;
  while (!check()) { if (Date.now() > end) throw new Error('timed out waiting for condition'); await new Promise(r => setTimeout(r, 10)); }
};

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'calli-resilience-test-'));
  const store = new Store(dir);
  const quota = join(dir, 'agy.json');
  writeFileSync(quota, '{}');
  const adapter = new AgyAdapter([process.execPath, join(fixtures, 'fake-agy.mjs')], { FAKE_HANDOVER_QUOTA: quota });
  const adapters = new Map([['agy', adapter]]);
  const manager = new ThreadManager(store, adapters, [dir], new AttachmentStore(dir), () => [{ id: 'agy', adapter: 'agy' }]);
  Object.defineProperty(manager.autoRetry, 'backoffMs', { value: [5, 5, 5] });
  const server = createHttpServer({ manager, token: 'test-token', webDir: null, version: 'test' });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = (path: string, method = 'GET', body?: unknown) => fetch(base + path, {
    method,
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const thread = await manager.createThread({ agent: 'agy', cwd: dir });
  const idle = async (id = thread.id) => wait(() => manager.threadView(id).status !== 'running');
  const armed = async (id = thread.id) => wait(() => manager.autoRetryView(id) !== null);
  const turns = (id = thread.id) => store.listTurns(id);
  const marks = (id = thread.id) => store.listEvents(id, 0, -1).filter(e => e.type === 'turn.retry');
  const failOnce = async (text = 'no-capacity') => {
    await manager.startTurn(thread.id, { text });
    await idle();
    await armed();
  };
  const due = async () => {
    await wait(() => { const w = manager.autoRetryView(thread.id); return w !== null && Date.parse(w.nextAt) <= Date.now(); });
    await manager.autoRetry.check();
  };
  const close = async () => {
    await manager.shutdown();
    await new Promise<void>(r => server.close(() => r()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, store, adapter, manager, thread, api, idle, armed, turns, marks, failOnce, due, close };
}

test('resilience API defaults, persists exact enum values and rejects invalid input', async () => {
  const h = await setup();
  try {
    const initial = await (await h.api('/api/settings/resilience')).json();
    assert.deepEqual(initial, { enabled: false, maxRetries: 2, baseDelaySeconds: 15, failoverOnExhausted: true });

    const valid = { enabled: true, maxRetries: 3, baseDelaySeconds: 60, failoverOnExhausted: false };
    const put = await h.api('/api/settings/resilience', 'PUT', valid);
    assert.equal(put.status, 200);
    assert.deepEqual(await (await h.api('/api/settings/resilience')).json(), valid);
    assert.deepEqual(h.store.hubSetting('resilience.settings', null), valid);

    const partial = await h.api('/api/settings/resilience', 'PUT', { maxRetries: 1 });
    assert.equal(partial.status, 200);
    assert.equal((await partial.json()).maxRetries, 1);

    for (const bad of [
      { maxRetries: 4 }, { maxRetries: '2' }, { baseDelaySeconds: 20 }, { enabled: 'true' },
      { failoverOnExhausted: 1 }, { unexpected: true }, {}, null,
    ]) {
      assert.equal((await h.api('/api/settings/resilience', 'PUT', bad)).status, 400, JSON.stringify(bad));
    }
  } finally { await h.close(); }
});

test('429/capacity wording is transient; auth, quota, context and interruption are hard exits', () => {
  for (const message of [
    '429 Too Many Requests',
    'Selected model is at capacity. Please try another model.',
    'The service is overloaded, please retry shortly.',
    'stream disconnected before completion: connection reset',
  ]) assert.equal(isTransientTurnError(null, message), true, message);

  for (const [code, message, stopReason] of [
    [null, '401 Unauthorized', null],
    [null, '403 Forbidden', null],
    ['plan_exhausted', 'You have exhausted your quota', null],
    [null, 'context length exceeded', null],
    ['interrupted', 'hub restarted', null],
    ['cancelled', 'stopped', null],
    [null, 'user stopped the turn', null],
    [null, 'connection reset', 'cancelled'],
  ] as const) assert.equal(isTransientTurnError(code, message, stopReason), false, `${code} ${message}`);

  assert.equal(retryDelayMs(15, 0), 15_000);
  assert.equal(retryDelayMs(15, 1), 30_000);
  assert.equal(retryDelayMs(15, 2), 60_000);
  assert.equal(retryDelayMs(15, 5), 120_000, 'backoff is capped at two minutes');
});

test('transient failures retry exactly maxRetries times and then leave the thread failed', async () => {
  const h = await setup();
  try {
    h.manager.resilience.configure({ enabled: true, maxRetries: 2, baseDelaySeconds: 15, failoverOnExhausted: false });
    await h.failOnce();
    assert.equal(h.manager.autoRetryView(h.thread.id)!.attempts, 0);
    for (let attempt = 1; attempt <= 2; attempt++) {
      await h.due();
      await h.idle();
      await wait(() => h.marks().length === attempt);
      assert.equal(h.marks()[attempt - 1].data.attempt, attempt);
      assert.equal(h.marks()[attempt - 1].data.max, 2);
      if (attempt < 2) await h.armed();
    }
    await wait(() => h.manager.autoRetryView(h.thread.id) === null);
    assert.equal(h.turns().length, 3, 'original ask plus exactly two resends');
    assert.equal(h.manager.threadView(h.thread.id).status, 'error');
  } finally { await h.close(); }
});

test('a new user message or cancelling the thread revokes a waiting retry immediately', async () => {
  const h = await setup();
  try {
    h.manager.resilience.configure({ enabled: true, maxRetries: 3, baseDelaySeconds: 15, failoverOnExhausted: false });
    await h.failOnce();
    await h.manager.startTurn(h.thread.id, { text: 'hello after failure' });
    assert.equal(h.manager.autoRetryView(h.thread.id), null, 'the new send drops the watch before setup');
    await h.idle();
    await h.manager.autoRetry.check();
    assert.equal(h.turns().length, 2);

    await h.manager.startTurn(h.thread.id, { text: 'no-capacity' });
    await h.idle();
    await h.armed();
    await h.manager.cancelTurn(h.thread.id);
    assert.equal(h.manager.autoRetryView(h.thread.id), null);
    await h.manager.autoRetry.check();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(h.turns().length, 3, 'cancel during backoff prevents the resend');
  } finally { await h.close(); }
});

test('401 and plan exhaustion never arm the transient retry', async () => {
  const h = await setup();
  try {
    h.manager.resilience.configure({ enabled: true, maxRetries: 3, baseDelaySeconds: 15, failoverOnExhausted: true });
    await h.manager.startTurn(h.thread.id, { text: 'provider-error: 401 Unauthorized' });
    await h.idle();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(h.manager.autoRetryView(h.thread.id), null);

    await h.manager.startTurn(h.thread.id, { text: 'quota-exhausted' });
    await h.idle();
    await new Promise(r => setTimeout(r, 50));
    assert.equal(h.manager.autoRetryView(h.thread.id), null);
    assert.equal(h.turns().length, 2);
  } finally { await h.close(); }
});

test('exhausted retries make one bounded lightweight fork to the healthy relay sub-channel', async () => {
  const h = await setup();
  try {
    const models: ModelOption[] = [
      { id: 'relay/provider-a/model-1', label: 'provider-a model-1' },
      { id: 'relay/provider-b/model-1', label: 'provider-b model-1' },
    ];
    h.adapter.models = async () => models;
    h.adapter.separateModelPools = (from, to) => {
      const pool = (id: string) => id.split('/').slice(0, 2).join('/');
      return pool(from) !== pool(to);
    };
    await h.manager.updateThread(h.thread.id, { model: 'relay/provider-a/model-1' });
    h.manager.autoHandover.configure({
      enabled: false, threshold: 90,
      orders: { agy: [{ agent: 'agy', model: 'relay/provider-b/model-1' }] },
    });
    h.manager.resilience.configure({ enabled: true, maxRetries: 1, baseDelaySeconds: 10, failoverOnExhausted: true });

    await h.failOnce();
    await h.due();
    await h.idle();
    const fork = await waitForFork(h.manager, h.thread.id);
    assert.equal(fork.agent, 'agy');
    assert.equal(fork.model, 'relay/provider-b/model-1');
    assert.equal(fork.forkKind, 'handoff');
    const failover = h.store.listEvents(h.thread.id, 0, -1).find(e => e.type === 'turn.failover');
    assert.ok(failover, 'the source thread keeps an auditable failover event');
    assert.equal(failover.data.forkedThreadId, fork.id);
    assert.equal(h.manager.autoHandover.view(h.thread.id).reason, 'transient');

    const lastFailed = h.turns().at(-1)!.turnId;
    assert.equal(await h.manager.autoHandover.failoverTransient(h.thread.id, lastFailed), false);
    assert.equal(h.manager.listThreads().filter(t => t.forkedFrom === h.thread.id).length, 1, 'no failover loop');
  } finally { await h.close(); }
});

test('switching retries or failover off during target lookup prevents the fork', async () => {
  const h = await setup();
  try {
    h.adapter.models = async () => [{ id: 'relay/provider-b/model-1', label: 'provider-b model-1' }];
    h.manager.resilience.configure({ enabled: true, maxRetries: 1, baseDelaySeconds: 10, failoverOnExhausted: true });
    const retry = h.manager.autoRetry as unknown as { timer: ReturnType<typeof setInterval> | null };
    if (retry.timer) clearInterval(retry.timer);
    retry.timer = null;
    await h.failOnce();
    const failedTurn = h.turns().at(-1)!.turnId;
    // The exhaustion path removes the watch before target lookup, so disabling `enabled` later
    // cannot rely on dropAll() bumping the watch version.
    h.manager.autoRetry.drop(h.thread.id);

    const blockTargets = () => {
      let entered!: () => void;
      let release!: () => void;
      const enteredPromise = new Promise<void>(r => { entered = r; });
      const releasePromise = new Promise<void>(r => { release = r; });
      h.manager.autoHandover.targets = async () => {
        entered();
        await releasePromise;
        return [{ agent: 'agy', model: 'relay/provider-b/model-1' }];
      };
      return { entered: enteredPromise, release };
    };

    const first = blockTargets();
    const pendingFailover = h.manager.autoHandover.failoverTransient(h.thread.id, failedTurn);
    await first.entered;
    h.manager.resilience.configure({ failoverOnExhausted: false });
    first.release();
    assert.equal(await pendingFailover, false);
    assert.equal(h.manager.listThreads().length, 1, 'failover switch off during lookup: no fork');

    h.manager.resilience.configure({ enabled: true, failoverOnExhausted: true });
    const second = blockTargets();
    const pendingFailover2 = h.manager.autoHandover.failoverTransient(h.thread.id, failedTurn);
    await second.entered;
    h.manager.resilience.configure({ enabled: false });
    second.release();
    assert.equal(await pendingFailover2, false);
    assert.equal(h.manager.listThreads().length, 1, 'enabled switch off during lookup: no fork');
  } finally { await h.close(); }
});

async function waitForFork(manager: ThreadManager, sourceId: string) {
  let fork = null;
  await wait(() => { fork = manager.listThreads().find(t => t.forkedFrom === sourceId) ?? null; return fork !== null; }, 15_000);
  return fork!;
}

test('stalled watchdog repairs only an execution-less stale projection, not live or waiting turns', async () => {
  const h = await setup();
  try {
    const watchdog = new StalledTurnWatchdog(h.store, h.manager, {
      orphanGraceMs: 90_000,
      now: () => Date.now() + 3_600_000,
    });
    h.store.updateThread(h.thread.id, { status: 'running' });

    // A live run is left alone even with no recent event (a long model thought).
    (h.manager as unknown as { running: Map<string, unknown> }).running.set(h.thread.id, { turnId: 'live', since: new Date().toISOString() });
    assert.equal(await watchdog.check(), 0);
    assert.equal(h.manager.getThread(h.thread.id).status, 'running');
    (h.manager as unknown as { running: Map<string, unknown> }).running.delete(h.thread.id);

    // Pending approval/question is a person wait, not a stalled turn.
    (h.manager as unknown as { approvals: Map<string, unknown> }).approvals.set('approval-test', { threadId: h.thread.id });
    assert.equal(await watchdog.check(), 0);
    assert.equal(h.store.listEvents(h.thread.id, 0, -1).filter(e => e.type === 'turn.error').length, 0);
    (h.manager as unknown as { approvals: Map<string, unknown> }).approvals.delete('approval-test');

    // No execution and no wait, past the grace period: close the dangling turn as failed.
    h.store.appendEvent(h.thread.id, 'stalled-turn', 'turn.started', { text: 'old work' });
    assert.equal(await watchdog.check(), 1);
    assert.equal(h.manager.getThread(h.thread.id).status, 'error');
    const error = h.store.listTurnEvents(h.thread.id, 'stalled-turn').find(e => e.type === 'turn.error');
    assert.equal(error?.data.code, 'stalled_turn');
    assert.equal(await watchdog.check(), 0);
  } finally { await h.close(); }
});
