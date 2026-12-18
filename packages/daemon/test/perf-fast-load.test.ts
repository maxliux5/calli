import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { AgentAdapter } from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import { turnAnswer } from '../src/coordination.js';
import { createHttpServer } from '../src/http.js';
import { routerReply } from '../src/personal-router.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';

const stubAdapter: AgentAdapter = {
  label: 'Stub',
  available: async () => true,
  capabilities: {
    resume: false,
    approvals: false,
    permissionModes: [],
    effortLevels: [],
    images: false,
    deleteSession: false,
    history: false,
    fork: false,
  },
  async commands() { return []; },
  async start() { throw new Error('not used here'); },
} as unknown as AgentAdapter;

function makeFixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'calli-perf-data-'));
  const workroot = mkdtempSync(join(tmpdir(), 'calli-perf-work-'));
  const store = new Store(dataDir);
  const manager = new ThreadManager(store, new Map([['pi', stubAdapter]]), [workroot], new AttachmentStore(dataDir));
  return {
    dataDir,
    workroot,
    store,
    manager,
    async close() {
      await manager.shutdown();
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(workroot, { recursive: true, force: true });
    },
  };
}

test('voiceAnswerEvents and finalTurnAnswer match full turnAnswer/routerReply across boundaries, replacements and fallbacks', async () => {
  const h = makeFixture();
  try {
    h.store.createThread({ id: 't1', agent: 'pi', cwd: h.workroot, title: 'multi-turn', permissionMode: 'ask', model: null, effort: null });

    // Turn 1: messages, many reasoning deltas, tool call, message.replace, final closing text.
    h.store.appendEvent('t1', 'turn-1', 'turn.started', { text: 'first' });
    h.store.appendEvent('t1', 'turn-1', 'message.delta', { text: 'Planning step. ' });
    for (let i = 0; i < 50; i++) h.store.appendEvent('t1', 'turn-1', 'reasoning.delta', { text: `thought ${i}` });
    h.store.appendEvent('t1', 'turn-1', 'tool.start', { id: 'tool-1', title: 'bash' });
    h.store.appendEvent('t1', 'turn-1', 'message.delta', { text: 'Final draft' });
    h.store.appendEvent('t1', 'turn-1', 'message.replace', { previous: 'draft', text: 'answer!' });
    h.store.appendEvent('t1', 'turn-1', 'turn.done', { stopReason: 'end_turn' });

    // Turn 2: ends on tool.start with no closing text (must fall back to earlier message text).
    h.store.appendEvent('t1', 'turn-2', 'turn.started', { text: 'second' });
    h.store.appendEvent('t1', 'turn-2', 'message.delta', { text: 'Running tests now.' });
    h.store.appendEvent('t1', 'turn-2', 'tool.start', { id: 'tool-2', title: 'test' });
    h.store.appendEvent('t1', 'turn-2', 'turn.done', { stopReason: 'end_turn' });

    // Turn 3: synthetic turn without turn.started event.
    h.store.appendEvent('t1', 'turn-3', 'message.delta', { text: 'Orphan message' });

    for (const turnId of ['turn-1', 'turn-2', 'turn-3']) {
      const fullEvents = h.store.listTurnEvents('t1', turnId);
      const voiceEvents = h.store.voiceAnswerEvents('t1', turnId);
      assert.equal(turnAnswer(voiceEvents, turnId), turnAnswer(fullEvents, turnId), `turnAnswer match for ${turnId}`);
      assert.equal(h.store.finalTurnAnswer('t1', turnId), turnAnswer(fullEvents, turnId), `finalTurnAnswer match for ${turnId}`);
      assert.equal(routerReply(voiceEvents), routerReply(fullEvents), `routerReply match for ${turnId}`);
    }

    // Confirm voiceAnswerEvents collapses the 50 reasoning.delta + tool.start rows to a single boundary marker.
    const t1Voice = h.store.voiceAnswerEvents('t1', 'turn-1');
    const boundaries = t1Voice.filter((e) => e.type === 'tool.start' || e.type === 'reasoning.delta' || e.type === 'approval.request');
    assert.equal(boundaries.length, 1);
    assert.equal(boundaries[0].type, 'tool.start');

    // Interleaved turn (e.g. /goal control or overlapping native turn) must never truncate Turn A's closing answer or leak Turn B's text.
    h.store.appendEvent('t1', 'turn-a', 'turn.started', { text: 'long task' });
    h.store.appendEvent('t1', 'turn-a', 'message.delta', { text: 'Starting work. ' });
    h.store.appendEvent('t1', 'turn-a', 'tool.start', { id: 'tool-a', title: 'bash' });
    h.store.appendEvent('t1', 'turn-b', 'turn.started', { text: '/goal', control: true });
    h.store.appendEvent('t1', 'turn-b', 'message.delta', { text: 'Control reply (must not leak).' });
    h.store.appendEvent('t1', 'turn-b', 'turn.done', { stopReason: 'end_turn' });
    h.store.appendEvent('t1', 'turn-a', 'message.delta', { text: 'Complete closing answer for Turn A.' });
    h.store.appendEvent('t1', 'turn-a', 'turn.done', { stopReason: 'end_turn' });

    const turnAFull = h.store.listTurnEvents('t1', 'turn-a');
    const turnAVoice = h.store.voiceAnswerEvents('t1', 'turn-a');
    assert.equal(turnAnswer(turnAVoice, 'turn-a'), 'Complete closing answer for Turn A.');
    assert.equal(h.store.finalTurnAnswer('t1', 'turn-a'), 'Complete closing answer for Turn A.');
    assert.equal(turnAnswer(turnAVoice, 'turn-a'), turnAnswer(turnAFull, 'turn-a'));
    assert.equal(routerReply(turnAVoice), routerReply(turnAFull));
    assert.equal(turnAVoice.some((e) => String(e.data.text ?? '').includes('Control reply')), false);
  } finally {
    await h.close();
  }
});

test('thinResultFor caches non-null and null results before querying events, invalidates on seq advance, and exceeds 300 entries', async () => {
  const h = makeFixture();
  try {
    h.store.createThread({ id: 'root', agent: 'pi', cwd: h.workroot, title: 'root', permissionMode: 'ask', model: null, effort: null });
    h.store.createThread({ id: 'child-ok', agent: 'pi', cwd: h.workroot, title: 'ok', permissionMode: 'ask', model: null, effort: null, forkGroup: 'root', forkKind: 'fork', supervised: true });
    h.store.createThread({ id: 'child-empty', agent: 'pi', cwd: h.workroot, title: 'empty', permissionMode: 'ask', model: null, effort: null, forkGroup: 'root', forkKind: 'fork', supervised: true });

    h.store.appendEvent('child-ok', 'turn-a', 'turn.started', { text: 'go' });
    h.store.appendEvent('child-ok', 'turn-a', 'message.delta', { text: '结论：已完成验证。' });
    h.store.appendEvent('child-ok', 'turn-a', 'turn.done', {});

    h.store.appendEvent('child-empty', 'turn-e', 'turn.started', { text: 'go' });
    h.store.appendEvent('child-empty', 'turn-e', 'turn.done', {});

    let answerCalls = 0;
    const origFinal = h.store.finalTurnAnswer.bind(h.store);
    h.store.finalTurnAnswer = (threadId, turnId, max) => {
      answerCalls++;
      return origFinal(threadId, turnId, max);
    };

    // Cold reads query finalTurnAnswer once each.
    const firstOk = h.manager.topicSupervision.thinResultFor('child-ok');
    assert.ok(firstOk?.summary);
    assert.equal(h.manager.topicSupervision.thinResultFor('child-empty'), null);
    assert.equal(answerCalls, 2);

    // Warm reads (both non-null and null!) must hit cache without calling finalTurnAnswer.
    assert.deepEqual(h.manager.topicSupervision.thinResultFor('child-ok'), firstOk);
    assert.equal(h.manager.topicSupervision.thinResultFor('child-empty'), null);
    assert.equal(answerCalls, 2);

    // Running turn hides thinResult without querying events.
    h.store.appendEvent('child-ok', 'turn-b', 'turn.started', { text: 'next' });
    assert.equal(h.manager.topicSupervision.thinResultFor('child-ok'), null);
    assert.equal(answerCalls, 2);

    // Completing the new turn advances seq and invalidates the cached entry.
    h.store.appendEvent('child-ok', 'turn-b', 'message.delta', { text: '结论：第二轮完成。' });
    h.store.appendEvent('child-ok', 'turn-b', 'turn.done', {});
    const secondOk = h.manager.topicSupervision.thinResultFor('child-ok');
    assert.match(secondOk?.summary ?? '', /第二轮完成/);
    assert.equal(answerCalls, 3);
    assert.deepEqual(h.manager.topicSupervision.thinResultFor('child-ok'), secondOk);
    assert.equal(answerCalls, 3);

    // Cache capacity holds > 300 entries without evicting earlier forks.
    for (let i = 0; i < 350; i++) {
      const id = `bulk-${i}`;
      h.store.createThread({ id, agent: 'pi', cwd: h.workroot, title: id, permissionMode: 'ask', model: null, effort: null, forkGroup: 'root', forkKind: 'fork', supervised: true });
      h.store.appendEvent(id, `t-${i}`, 'turn.started', { text: 'x' });
      h.store.appendEvent(id, `t-${i}`, 'message.delta', { text: `Done ${i}` });
      h.store.appendEvent(id, `t-${i}`, 'turn.done', {});
      h.manager.topicSupervision.thinResultFor(id);
    }
    const callsAfterWarmup = answerCalls;
    for (let i = 0; i < 350; i++) {
      assert.ok(h.manager.topicSupervision.thinResultFor(`bulk-${i}`));
    }
    assert.equal(answerCalls, callsAfterWarmup, 'all 350 forks remain cached without eviction');
  } finally {
    await h.close();
  }
});

test('listThreads and listTodos batch views match single-thread views identically', async () => {
  const h = makeFixture();
  try {
    const subDir = join(h.workroot, 'proj');
    mkdirSync(subDir, { recursive: true });
    const goneDir = join(h.workroot, 'deleted-dir');

    h.store.createThread({ id: 'root', agent: 'pi', cwd: subDir, title: 'root', permissionMode: 'ask', model: null, effort: null });
    h.store.createThread({ id: 'child', agent: 'pi', cwd: subDir, title: 'child', permissionMode: 'ask', model: null, effort: null, forkGroup: 'root', forkKind: 'fork', supervised: true });
    h.store.createThread({ id: 'gone', agent: 'pi', cwd: goneDir, title: 'gone', permissionMode: 'ask', model: null, effort: null });
    h.store.createThread({ id: 'err', agent: 'pi', cwd: subDir, title: 'err', permissionMode: 'ask', model: null, effort: null });
    h.store.updateThread('err', { status: 'error' });
    h.store.appendEvent('err', 'te', 'turn.started', { text: 'fail' });
    h.store.appendEvent('err', 'te', 'turn.error', { code: 'upstream', message: 'boom' });
    h.store.appendEvent('child', 'tc', 'turn.started', { text: 'run' });
    h.store.appendEvent('child', 'tc', 'message.delta', { text: 'Finished child task.' });
    h.store.appendEvent('child', 'tc', 'turn.done', {});

    h.store.saveHubSetting('handover.threads', { root: true });
    h.manager.autoAdvance.setOverride('root', false);

    const listed = h.manager.listThreads();
    assert.equal(listed.length, 4);
    const rootListed = listed.find((t) => t.id === 'root')!;
    assert.equal(rootListed.followUp?.override, false);
    assert.equal(rootListed.followUp?.override, h.manager.threadView('root').followUp?.override);
    for (const view of listed) {
      assert.deepEqual(view, h.manager.threadView(view.id), `batch view matches single view for ${view.id}`);
    }

    // Todos with shared linked threads and mixed proposal states.
    const todoA = h.manager.createTodo('Matter A');
    const todoB = h.manager.createTodo('Matter B');
    h.store.linkTodoThread(todoA.id, 'root');
    h.store.linkTodoThread(todoA.id, 'child');
    h.store.linkTodoThread(todoB.id, 'root');
    h.store.saveTodoProposal({ id: 'p-open', todoId: todoA.id, kind: 'done', evidence: 'ok', threadId: 'root', createdAt: new Date().toISOString(), state: 'open' });
    h.store.saveTodoProposal({ id: 'p-closed', todoId: todoA.id, kind: 'done', evidence: 'old', threadId: 'root', createdAt: new Date().toISOString(), state: 'dismissed' });

    const todos = h.manager.listTodos();
    const gotA = todos.find((t) => t.id === todoA.id)!;
    const gotB = todos.find((t) => t.id === todoB.id)!;
    assert.deepEqual(gotA.proposals.map((p) => p.id), ['p-open']);
    assert.deepEqual(gotA.threads.map((t) => t.id), h.store.todoThreadIds(todoA.id));
    assert.deepEqual(gotB.threads.map((t) => t.id), ['root']);
    assert.deepEqual(gotA.threads.find((t) => t.id === 'root'), h.manager.threadView('root'));
    assert.deepEqual(gotB.threads[0], h.manager.threadView('root'));
  } finally {
    await h.close();
  }
});

test('GET /api/threads/running requires auth and returns active, archived and starting running threads only', async () => {
  const h = makeFixture();
  const TOKEN = 'perf-running-token-12345';
  const server = createHttpServer({ manager: h.manager, token: TOKEN, webDir: null, version: 'test' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  try {
    h.store.createThread({ id: 'active-run', agent: 'pi', cwd: h.workroot, title: 'Active Work', permissionMode: 'ask', model: null, effort: null });
    h.store.createThread({ id: 'archived-run', agent: 'codex', cwd: h.workroot, title: 'Archived Work', permissionMode: 'ask', model: null, effort: null });
    h.store.createThread({ id: 'idle-one', agent: 'pi', cwd: h.workroot, title: 'Idle', permissionMode: 'ask', model: null, effort: null });
    h.store.createThread({ id: 'error-one', agent: 'pi', cwd: h.workroot, title: 'Failed', permissionMode: 'ask', model: null, effort: null });
    h.store.createThread({ id: 'starting-one', agent: 'claude', cwd: h.workroot, title: 'Starting Soon', permissionMode: 'ask', model: null, effort: null });

    h.store.updateThread('active-run', { status: 'running' });
    h.store.updateThread('archived-run', { status: 'running', archivedAt: new Date().toISOString() });
    h.store.updateThread('error-one', { status: 'error' });
    // Simulate a turn in startingTurns before DB status flips to running.
    (h.manager as unknown as { startingTurns: Map<string, Promise<unknown>> }).startingTurns.set('starting-one', Promise.resolve());

    const unauth = await fetch(`${base}/api/threads/running`);
    assert.equal(unauth.status, 401);

    const res = await fetch(`${base}/api/threads/running`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
    const rows = (await res.json()) as Array<{ id: string; title: string; agent: string }>;
    rows.sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(rows, [
      { id: 'active-run', title: 'Active Work', agent: 'pi' },
      { id: 'archived-run', title: 'Archived Work', agent: 'codex' },
      { id: 'starting-one', title: 'Starting Soon', agent: 'claude' },
    ]);
  } finally {
    server.close();
    await h.close();
  }
});
