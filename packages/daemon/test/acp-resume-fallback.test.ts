import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AttachmentStore } from '../src/attachments.js';
import { ClaudeAcpAdapter } from '../src/adapters/claude.js';
import { DshAcpAdapter } from '../src/adapters/dsh.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import type { StartOptions } from '../src/adapters/types.js';

const fakeAcp = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url));

function setup(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-acp-fallback-'));
  const adapter = new ClaudeAcpAdapter([process.execPath, fakeAcp], env);
  const store = new Store(dir);
  const manager = new ThreadManager(store, new Map([['claude', adapter]]), [dir], new AttachmentStore(dir));
  return {
    dir,
    adapter,
    store,
    manager,
    async close() {
      await manager.shutdown();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function resumeThread(h: ReturnType<typeof setup>, model: string, effort: string | null): Promise<string> {
  const thread = await h.manager.createThread({ agent: 'claude', cwd: h.dir, title: 'ACP resume fallback' });
  h.store.updateThread(thread.id, { agentSessionId: 'saved-acp-session', model, effort });
  return thread.id;
}

async function waitForTurn(h: ReturnType<typeof setup>, id: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const view = h.manager.threadView(id);
    if (view.status === 'error') throw new Error(`turn failed: ${JSON.stringify(view.failure)}`);
    if (view.status === 'idle' && h.store.listEventsOfType(id, 'turn.done').length) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('turn did not settle');
}

const catalog = { FAKE_ACP_MODELS: 'big|Big,small|Small', FAKE_ACP_CURRENT_EFFORT: 'high' };

test('resume replaces a rejected saved model with the reported current model and notices the user', async (t) => {
  const h = setup({ ...catalog, FAKE_ACP_REJECT_CONFIG_VALUES: 'retired' });
  t.after(() => h.close());
  const id = await resumeThread(h, 'retired', null);

  await h.manager.startTurn(id, { text: 'hello' });
  await waitForTurn(h, id);

  assert.equal(h.store.getThread(id)?.model, 'big');
  assert.equal(h.manager.threadView(id).lastGood?.model, 'big');
  const notices = h.store.listEventsOfType(id, 'agent.notice');
  assert.equal(notices.length, 1);
  assert.match(String(notices[0].data.text), /retired/);
  assert.match(String(notices[0].data.text), /big/);
});

test('resume replaces a rejected effort after model setup and keeps the session usable', async (t) => {
  const h = setup({ ...catalog, FAKE_ACP_REJECT_CONFIG_VALUES: 'xhigh' });
  t.after(() => h.close());
  const id = await resumeThread(h, 'big', 'xhigh');

  await h.manager.startTurn(id, { text: 'hello' });
  await waitForTurn(h, id);

  assert.equal(h.store.getThread(id)?.model, 'big');
  assert.equal(h.store.getThread(id)?.effort, 'high');
  assert.equal(h.manager.threadView(id).lastGood?.effort, 'high');
  const notices = h.store.listEventsOfType(id, 'agent.notice');
  assert.equal(notices.length, 1);
  assert.match(String(notices[0].data.text), /xhigh/);
  assert.match(String(notices[0].data.text), /high/);
});

test('resume leaves an available model and effort alone', async (t) => {
  const h = setup(catalog);
  t.after(() => h.close());
  const id = await resumeThread(h, 'big', 'high');

  await h.manager.startTurn(id, { text: 'hello' });
  await waitForTurn(h, id);

  assert.equal(h.store.getThread(id)?.model, 'big');
  assert.equal(h.store.getThread(id)?.effort, 'high');
  assert.equal(h.store.listEventsOfType(id, 'agent.notice').length, 0);
});

test('fresh session startup and explicit live model changes remain strict', async () => {
  const adapter = new DshAcpAdapter([process.execPath, fakeAcp], {
    FAKE_ACP_FLAVOR: 'dsh',
    FAKE_ACP_REJECT_CONFIG_VALUES: 'retired',
  });
  let fallbacks = 0;
  const onConfigFallback: StartOptions['onConfigFallback'] = () => { fallbacks++; };
  await assert.rejects(async () => {
    const session = await adapter.start({ cwd: tmpdir(), model: 'retired', onConfigFallback });
    await session.close();
  }, /Invalid value for config option model/);
  assert.equal(fallbacks, 0);

  const session = await adapter.start({ cwd: tmpdir() });
  try {
    await assert.rejects(session.setModel!('retired'), /Invalid value for config option model/);
  } finally {
    await session.close();
  }
});

test('resume treats a missing catalog value as unavailable even for a generic RPC error', async () => {
  const adapter = new DshAcpAdapter([process.execPath, fakeAcp], {
    FAKE_ACP_FLAVOR: 'dsh',
    FAKE_ACP_REJECT_CONFIG_VALUES: 'retired',
    FAKE_ACP_REJECT_CONFIG_GENERIC: '1',
  });
  let fallback: { kind: string; requested: string; current: string | null } | null = null;
  const session = await adapter.start({
    cwd: tmpdir(),
    resumeId: 'saved-dsh-session',
    model: 'retired',
    onConfigFallback: (kind, requested, current) => { fallback = { kind, requested, current }; },
  });
  try {
    assert.equal(fallback?.kind, 'model');
    assert.equal(fallback?.requested, 'retired');
    assert.match(fallback?.current ?? '', /deepseek-v4-pro/);
  } finally {
    await session.close();
  }
});

test('resume does not hide process death while applying the saved model', async (t) => {
  const h = setup({ FAKE_ACP_EXIT_ON_CONFIG: 'model' });
  t.after(() => h.close());
  let fallbacks = 0;
  await assert.rejects(async () => {
    const session = await h.adapter.start({
      cwd: h.dir,
      resumeId: 'saved-acp-session',
      model: 'big',
      onConfigFallback: () => { fallbacks++; },
    });
    await session.close();
  }, /exited|not running/);
  assert.equal(fallbacks, 0);
});
