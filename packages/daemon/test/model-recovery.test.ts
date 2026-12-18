import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type Server } from 'node:http';
import { AgyAdapter } from '../src/adapters/agy.js';
import { AttachmentStore } from '../src/attachments.js';
import { createHttpServer } from '../src/http.js';
import { classifyTurnError, sameConfig, type LastGoodConfig } from '../src/model-recovery.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures/fake-agy.mjs');
const MODEL_ERROR = "API Error: 400 {'code':'model_not_found','message':'gpt-x model is not supported'}";

async function waitFor(manager: ThreadManager, id: string, status: 'idle' | 'error') {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const thread = manager.threadView(id);
    if (thread.status === status && !thread.runningSince) return thread;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${status}: ${JSON.stringify(manager.threadView(id))}`);
}

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'calli-model-recovery-'));
  const store = new Store(dir);
  const adapter = new AgyAdapter([process.execPath, fixture], { CALLI_AGY_HOME: join(dir, 'agy-home') });
  const manager = new ThreadManager(store, new Map([['agy', adapter]]), [dir], new AttachmentStore(dir));
  return {
    dir, store, manager,
    async thread(model = 'fast', effort = 'low') {
      return manager.createThread({ agent: 'agy', cwd: dir, model, effort });
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function snapshot(model: string | null, effort: string | null, at: string): LastGoodConfig {
  return { agent: 'agy', model, effort, speed: null, at };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

const cases = [
  ['model_unsupported', "model 'gpt-x' is not supported"],
  ['not_logged_in', 'Claude Code CLI is not logged in; login required'],
  ['auth_failed', 'API Error: 401 authentication_error: invalid api key'],
  ['quota_exhausted', 'You have exhausted your quota on this model (HTTP 429)'],
  ['gateway_error', '503 gateway temporarily unavailable; connection reset'],
  ['unknown', 'provider exploded'],
] as const;

test('error classification covers six codes and keeps a human title and hint', () => {
  for (const [code, message] of cases) {
    const result = classifyTurnError(null, message);
    assert.equal(result.code, code, message);
    assert.ok(result.title && result.hint);
  }
  assert.equal(classifyTurnError('model_not_found', 'missing').code, 'model_unsupported');
});

test('speed default and null are the same restore target, while a real speed differs', () => {
  const lastGood = snapshot('fast', 'low', '2026-12-18T08:00:00.000Z');
  const current = { agent: 'agy', model: 'fast', effort: 'low' };
  assert.equal(sameConfig(lastGood, { ...current, speed: null }), true);
  assert.equal(sameConfig(lastGood, { ...current, speed: 'default' }), true);
  assert.equal(sameConfig(lastGood, { ...current, speed: 'fast' }), false);
});

test('successful turns persist lastGood across restart and the HTTP API restores it', async () => {
  const h = await harness();
  let server: Server | undefined;
  let stopped = false;
  try {
    const thread = await h.thread();
    server = createHttpServer({ manager: h.manager, trusted: true, token: 'test', webDir: null, version: 'test' });
    const base = await listen(server);
    const post = () => fetch(`${base}/api/threads/${thread.id}/restore-last-good`, { method: 'POST' });
    const missing = await post();
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { error?: string }).error, '这个会话还没有可恢复的可用配置');

    await h.manager.startTurn(thread.id, {
      text: 'first successful turn', displayText: '处理这段调研', fromUser: true,
      origin: { kind: 'lark' }, attachedContext: [{ label: '群聊引用', text: '上一条消息的原文' }],
    });
    await waitFor(h.manager, thread.id, 'idle');
    const started = h.store.listEventsOfType(thread.id, 'turn.started').at(-1);
    assert.equal(started?.data.displayText, '处理这段调研');
    assert.deepEqual(started?.data.origin, { kind: 'lark' });
    assert.deepEqual(started?.data.attachedContext, [{ label: '群聊引用', text: '上一条消息的原文' }]);
    assert.equal(h.manager.threadView(thread.id).lastGood?.model, 'fast');

    await h.manager.updateThread(thread.id, { model: 'fast', effort: 'high' });
    await h.manager.startTurn(thread.id, { text: `provider-error: ${MODEL_ERROR}`, fromUser: true });
    const failed = await waitFor(h.manager, thread.id, 'error');
    assert.equal(failed.failureDiagnosis?.code, 'model_unsupported');
    assert.equal(failed.failureDiagnosis?.canRestoreLastGood, true);
    assert.match(failed.failureDiagnosis?.rawError ?? '', /not supported/);
    const failureAt = failed.failure?.at;
    assert.ok(failureAt);
    const doneBeforeRestore = h.store.listEventsOfType(thread.id, 'turn.done').length;

    const response = await post();
    assert.equal(response.status, 200, response.ok ? '' : await response.text());
    const body = await response.json() as {
      restored: boolean; mode: string; config: LastGoodConfig;
      thread: { model: string | null; effort: string | null; status: string; restoredFailureAt: string | null; failureDiagnosis: unknown; failure: { at: string } | null };
    };
    assert.equal(body.restored, true);
    assert.equal(body.mode, 'updated');
    assert.equal(body.config.model, 'fast');
    assert.equal(body.thread.model, 'fast');
    assert.equal(body.thread.effort, 'low');
    assert.equal(body.thread.status, 'error');
    assert.equal(body.thread.restoredFailureAt, failureAt);
    assert.equal(body.thread.failureDiagnosis, null);
    assert.equal(body.thread.failure?.at, failureAt);
    assert.equal(h.store.listEventsOfType(thread.id, 'turn.done').length, doneBeforeRestore, 'restore does not synthesize turn.done');

    const freshResponse = await fetch(`${base}/api/threads/${thread.id}`);
    assert.equal(freshResponse.status, 200);
    const fresh = await freshResponse.json() as typeof body.thread;
    assert.equal(fresh.failureDiagnosis, null);
    assert.equal(fresh.restoredFailureAt, failureAt);
    assert.equal(fresh.failure?.at, failureAt);

    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
    await h.manager.shutdown();
    h.store.close();
    stopped = true;

    const reopened = new Store(h.dir);
    try {
      const persisted = reopened.hubSetting<{ threads: Record<string, LastGoodConfig>; restored: Record<string, string> }>('thread.model.lastGood.v1', { threads: {}, restored: {} });
      assert.equal(persisted.threads[thread.id]?.model, 'fast');
      assert.equal(persisted.threads[thread.id]?.effort, 'low');
      assert.equal(persisted.restored[thread.id], failureAt);
    } finally { reopened.close(); }
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    if (!stopped) { await h.manager.shutdown(); h.store.close(); }
    h.cleanup();
  }
});

test('an invalid own snapshot falls back to the newest valid global configuration', async () => {
  const h = await harness();
  try {
    const global = await h.thread('fast', 'low');
    const target = await h.thread('fast', 'high');
    h.manager.recovery.put(global.id, snapshot('fast', 'low', '2026-12-18T08:00:00.000Z'));
    h.manager.recovery.put(target.id, snapshot('removed-model', 'high', '2026-12-18T09:00:00.000Z'));

    const result = await h.manager.restoreLastGood(target.id);
    assert.equal(result.config.model, 'fast');
    assert.equal(result.thread.model, 'fast');
    assert.equal(result.thread.effort, 'low');
  } finally {
    await h.manager.shutdown();
    h.store.close();
    h.cleanup();
  }
});

test('an unavailable model is never written as the restored configuration', async () => {
  const h = await harness();
  try {
    const target = await h.thread('fast', 'high');
    h.manager.recovery.put(target.id, snapshot('removed-model', 'high', '2026-12-18T09:00:00.000Z'));
    await assert.rejects(h.manager.restoreLastGood(target.id), (error: unknown) => {
      assert.match(String(error), /当前已不可用/);
      return true;
    });
    assert.equal(h.manager.threadView(target.id).model, 'fast');
  } finally {
    await h.manager.shutdown();
    h.store.close();
    h.cleanup();
  }
});
