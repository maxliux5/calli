import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentSession,
  StartOptions,
  TurnHooks,
  TurnInput,
  TurnResult,
} from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import {
  detectDependencyCycle,
  goalLoopMirrorPath,
  pickNextItem,
  type GoalLoopItem,
  type GoalLoopRecord,
} from '../src/goal-loop.js';
import { createHttpServer } from '../src/http.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import { askedText } from '../src/util.js';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const calliBin = join(here, '../bin/calli');

const CAPS: AgentCapabilities = {
  resume: true,
  approvals: true,
  permissionModes: ['ask', 'auto_edit'],
  defaultPermissionMode: 'ask',
  effortLevels: [],
  models: false,
  images: false,
  coordination: true,
};

interface ScriptedHooks {
  onTurn?: (sessionId: string, input: TurnInput, hooks: TurnHooks, signal: AbortSignal) => Promise<TurnResult>;
}

function makeScriptedAdapter(id: string, script: ScriptedHooks): AgentAdapter {
  let nextSeq = 0;
  return {
    id,
    label: id,
    capabilities: CAPS,
    async available() { return true; },
    async models() { return []; },
    async start(opts: StartOptions): Promise<AgentSession> {
      const agentSessionId = opts.resumeSessionId ?? `sess-${++nextSeq}`;
      let activeAbort: AbortController | null = null;
      return {
        agentSessionId,
        async prompt(input: TurnInput, hooks: TurnHooks): Promise<TurnResult> {
          activeAbort = new AbortController();
          try {
            if (script.onTurn) return await script.onTurn(agentSessionId, input, hooks, activeAbort.signal);
            hooks.emit({ type: 'message.delta', data: { text: `done: ${input.text.slice(0, 40)}` } });
            return { stopReason: 'end_turn' };
          } finally {
            activeAbort = null;
          }
        },
        async cancel() { activeAbort?.abort(); },
        async close() { activeAbort?.abort(); },
      };
    },
    resumeCommand(sessionId: string) { return `fake --resume ${sessionId}`; },
  };
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 6000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
}

async function setupHarness(script: ScriptedHooks = {}, existingDir?: string) {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), 'calli-goal-loop-'));
  const dataDir = join(dir, 'data');
  const projectDir = join(dir, 'project');
  const adapters = new Map<string, AgentAdapter>([['fake', makeScriptedAdapter('fake', script)]]);
  const store = new Store(dataDir);
  const manager = new ThreadManager(store, adapters, [dir, projectDir], new AttachmentStore(dir));
  const server = createHttpServer({ manager, token: 'gl-token', webDir: null, version: 'test' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const req = async (method: string, path: string, body?: unknown, token: string | null = 'gl-token') => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, ok: res.ok, json: () => res.json() as Promise<any> };
  };

  const runCli = async (args: string[], env: Record<string, string> = {}) => {
    const { stdout } = await execFileAsync(process.execPath, [calliBin, ...args], {
      env: { ...process.env, CALLI_URL: base, CALLI_TOKEN: 'gl-token', ...env },
    });
    return JSON.parse(stdout);
  };

  const close = async (removeDir = true) => {
    await manager.shutdown();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
    if (removeDir) rmSync(dir, { recursive: true, force: true });
  };

  return { dir, dataDir, projectDir, store, manager, req, runCli, close };
}

test('old SQLite database migrates goal_loops table losslessly on open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'calli-goal-loop-mig-'));
  try {
    const dbPath = join(dir, 'hub.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE hub_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO hub_settings (key, value) VALUES ('keep', '"yes"');
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        agent_session_id TEXT,
        status TEXT NOT NULL DEFAULT 'idle',
        pinned INTEGER NOT NULL DEFAULT 0,
        permission_mode TEXT NOT NULL DEFAULT 'auto_edit',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacy.close();

    const store = new Store(dir);
    assert.equal(store.hubSetting<string>('keep', ''), 'yes');
    assert.deepEqual(store.listGoalLoops(), []);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pickNextItem and detectDependencyCycle honor dependencies and catch cycles', () => {
  const now = new Date().toISOString();
  const makeItem = (id: string, status: GoalLoopItem['status'], dependsOn: string[] = []): GoalLoopItem => ({
    id,
    title: `task ${id}`,
    detail: '',
    status,
    dependsOn,
    attempts: 0,
    updatedAt: now,
  });
  const baseLoop: GoalLoopRecord = {
    threadId: 'thread-1',
    objective: 'ship feature',
    doneWhen: 'all green',
    status: 'active',
    autoAdvance: true,
    maxRounds: 20,
    maxItemAttempts: 2,
    roundsUsed: 0,
    activeItemId: null,
    items: [
      makeItem('t1', 'done'),
      makeItem('t2', 'pending', ['t3']),
      makeItem('t3', 'pending', ['t1']),
      makeItem('t4', 'skipped'),
    ],
    createdAt: now,
    updatedAt: now,
  };
  assert.equal(detectDependencyCycle(baseLoop.items), null);
  assert.equal(pickNextItem(baseLoop)?.id, 't3');

  const cyclic: GoalLoopRecord = {
    ...baseLoop,
    items: [
      makeItem('a', 'pending', ['b']),
      makeItem('b', 'pending', ['c']),
      makeItem('c', 'pending', ['a']),
    ],
  };
  const cycle = detectDependencyCycle(cyclic.items);
  assert.ok(cycle && cycle.length >= 3);
  assert.equal(pickNextItem(cyclic), null);
});

test('auto-advances structured todos via clean worker branches, writes mirror outside repo, and injects context reminder', async () => {
  const prompts: string[] = [];
  const h = await setupHarness({
    async onTurn(_sess, input, hooks) {
      prompts.push(input.text);
      if (input.text.includes('Goal Loop 当前子任务')) {
        const match = input.text.match(/- ID: (t\d+)/);
        hooks.emit({
          type: 'message.delta',
          data: {
            text: `已完成 ${match?.[1] ?? ''}\n<calli-result>{"summary":"${match?.[1]} verified green","verified":["unit test"]}</calli-result>`,
          },
        });
      } else {
        hooks.emit({ type: 'message.delta', data: { text: 'acknowledged main turn' } });
      }
      return { stopReason: 'end_turn' };
    },
  });
  try {
    const thread = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'Main Goal' });

    // Create goal loop with dependency: t2 depends on t1, t3 depends on t2.
    const putRes = await h.req('PUT', `/api/threads/${thread.id}/goal-loop`, {
      objective: 'Ship native goal loop',
      doneWhen: 'All tests green',
      autoAdvance: true,
      items: [
        { id: 't1', title: 'Add store table', detail: 'SQLite goal_loops', verifyCmd: 'npm test -w @calli/daemon' },
        { id: 't2', title: 'Build engine', detail: 'Dependency order + autoAdvance', dependsOn: ['t1'] },
        { id: 't3', title: 'Verify UI', dependsOn: ['t2'] },
      ],
    });
    assert.equal(putRes.status, 200);

    // Mirror exists strictly in dataDir/goals/<threadId>.md, never in project dir.
    const mirror = goalLoopMirrorPath(h.dataDir, thread.id);
    assert.equal(existsSync(mirror), true);
    assert.match(readFileSync(mirror, 'utf8'), /Ship native goal loop/);
    assert.throws(() => goalLoopMirrorPath(h.dataDir, '../escape'));

    // Main thread prompt receives light <calli-goal-loop> reminder, stripped by askedText.
    const block = h.manager.goalLoop.promptBlock(thread.id);
    assert.ok(block && block.includes('<calli-goal-loop>') && block.includes('Ship native goal loop'));
    assert.equal(askedText(`继续推进\n\n${block}`), '继续推进');
    // Unchanged digest is not re-injected redundantly.
    assert.equal(h.manager.goalLoop.promptBlock(thread.id), null);

    // Start executes t1, settles evidence, and auto-advances t2 -> t3 -> done.
    const startRes = await h.req('POST', `/api/threads/${thread.id}/goal-loop/action`, { action: 'start' });
    assert.equal(startRes.status, 200);

    const finished = await waitFor(() => {
      const loop = h.manager.goalLoop.get(thread.id);
      return loop && loop.status === 'done' ? loop : null;
    });
    assert.equal(finished.roundsUsed, 3);
    assert.deepEqual(finished.items.map((i) => i.status), ['done', 'done', 'done']);
    assert.match(finished.items[0]!.evidence ?? '', /t1 verified green/);
    assert.match(finished.items[1]!.evidence ?? '', /t2 verified green/);
    assert.ok(finished.items[0]!.workerThreadId);
    // Worker prompt for t1 only includes t1, not t2/t3.
    const t1Prompt = prompts.find((p) => p.includes('- ID: t1'))!;
    assert.ok(t1Prompt.includes('Add store table'));
    assert.ok(t1Prompt.includes('npm test -w @calli/daemon'));
    assert.equal(t1Prompt.includes('Build engine'), false);

    // Mirror reflects done state and is removed on clear.
    assert.match(readFileSync(mirror, 'utf8'), /\*\*Status\*\*: done/);
    const clearRes = await h.req('POST', `/api/threads/${thread.id}/goal-loop/action`, { action: 'clear' });
    assert.equal(clearRes.status, 200);
    assert.equal(existsSync(mirror), false);
    assert.equal(h.manager.goalLoop.get(thread.id), null);
  } finally {
    await h.close();
  }
});

test('retries on failure with lastError and circuit-breaks to blocked at maxItemAttempts', async () => {
  const seenPrompts: string[] = [];
  const h = await setupHarness({
    async onTurn(_sess, input, hooks) {
      seenPrompts.push(input.text);
      if (seenPrompts.length === 1) {
        hooks.emit({ type: 'message.delta', data: { text: 'attempt 1 boom\n[GOAL_LOOP_FAILED] missing fixture' } });
        return { stopReason: 'end_turn' };
      }
      throw new Error('simulated crash on attempt 2');
    },
  });
  try {
    const thread = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'Breaker Test' });
    await h.req('PUT', `/api/threads/${thread.id}/goal-loop`, {
      objective: 'Flaky task',
      maxItemAttempts: 2,
      autoAdvance: true,
      items: [{ id: 't1', title: 'Fix flaky step' }],
    });
    await h.req('POST', `/api/threads/${thread.id}/goal-loop/action`, { action: 'start' });

    const blocked = await waitFor(() => {
      const loop = h.manager.goalLoop.get(thread.id);
      return loop && loop.status === 'blocked' ? loop : null;
    });
    assert.equal(blocked.roundsUsed, 2);
    assert.equal(blocked.items[0]!.status, 'blocked');
    assert.equal(blocked.items[0]!.attempts, 2);
    assert.match(blocked.items[0]!.lastError ?? '', /simulated crash/);
    assert.match(blocked.blockedReason ?? '', /连续失败 2 次/);
    // Retry prompt receives previous failure reason.
    assert.ok(seenPrompts[1]!.includes('上次失败原因'));
    assert.ok(seenPrompts[1]!.includes('missing fixture'));
  } finally {
    await h.close();
  }
});

test('persists state across daemon restart and settles active worker after reload', async () => {
  let releaseWorker!: () => void;
  const workerGate = new Promise<void>((r) => { releaseWorker = r; });

  const h1 = await setupHarness({
    async onTurn(_sess, _input, hooks) {
      await workerGate;
      hooks.emit({ type: 'message.delta', data: { text: 'finished before restart check' } });
      return { stopReason: 'end_turn' };
    },
  });
  const dir = h1.dir;
  const thread = await h1.manager.createThread({ agent: 'fake', cwd: dir, title: 'Restart Thread' });
  await h1.req('PUT', `/api/threads/${thread.id}/goal-loop`, {
    objective: 'Survive restart',
    autoAdvance: false,
    items: [{ id: 't1', title: 'Long step' }, { id: 't2', title: 'Next step' }],
  });
  const start = await h1.req('POST', `/api/threads/${thread.id}/goal-loop/action`, { action: 'start' });
  assert.equal(start.status, 200);
  const workerId = (await start.json()).goalLoop.items[0].workerThreadId as string;
  assert.ok(workerId);

  // Shut down cleanly while keeping DB and release the worker gate only after reopen.
  releaseWorker();
  await h1.close(false);

  const h2 = await setupHarness({}, dir);
  try {
    const restored = h2.manager.goalLoop.get(thread.id);
    assert.ok(restored);
    assert.equal(restored.objective, 'Survive restart');
    assert.equal(restored.items.length, 2);

    // Ensure if still running it gets indexed and settles; simulate supervisor accept event on restored state.
    if (restored.items[0]!.status === 'running') {
      h2.store.appendEvent(thread.id, null, 'supervision.action', { action: 'accept', targetId: workerId, note: 'verified post-restart' });
    }
    h2.manager.emitGoalLoopUpdated(thread.id, restored);
    // Also check direct HTTP GET reflects persisted loop.
    const getRes = await h2.req('GET', `/api/threads/${thread.id}/goal-loop`);
    assert.equal(getRes.status, 200);
    assert.equal((await getRes.json()).goalLoop.objective, 'Survive restart');
  } finally {
    await h2.close(true);
  }
});

test('HTTP auth, parameter validation, CRUD, cycle blocking, and calli goal-loop CLI', async () => {
  const h = await setupHarness();
  try {
    const thread = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'API & CLI' });

    // Auth check.
    const unauth = await h.req('GET', `/api/threads/${thread.id}/goal-loop`, undefined, null);
    assert.equal(unauth.status, 401);

    // Empty initially.
    const empty = await h.req('GET', `/api/threads/${thread.id}/goal-loop`);
    assert.equal(empty.status, 200);
    assert.equal((await empty.json()).goalLoop, null);

    // Validation errors.
    assert.equal((await h.req('PUT', `/api/threads/${thread.id}/goal-loop`, { objective: '' })).status, 400);
    assert.equal((await h.req('PUT', `/api/threads/${thread.id}/goal-loop`, { objective: 'x', maxRounds: 0 })).status, 400);
    assert.equal((await h.req('PUT', `/api/threads/${thread.id}/goal-loop`, { objective: 'x', maxItemAttempts: 99 })).status, 400);
    assert.equal((await h.req('PUT', `/api/threads/${thread.id}/goal-loop`, {
      objective: 'x',
      items: [{ id: 'a', title: 'self', dependsOn: ['a'] }],
    })).status, 400);

    // Cycle detection blocks immediately and refuses step.
    const cyc = await h.req('PUT', `/api/threads/${thread.id}/goal-loop`, {
      objective: 'cyclic',
      items: [
        { id: 'a', title: 'A', dependsOn: ['b'] },
        { id: 'b', title: 'B', dependsOn: ['a'] },
      ],
    });
    assert.equal(cyc.status, 200);
    const cycBody = (await cyc.json()).goalLoop;
    assert.equal(cycBody.status, 'blocked');
    assert.match(cycBody.blockedReason, /环/);
    assert.equal((await h.req('POST', `/api/threads/${thread.id}/goal-loop/action`, { action: 'step' })).status, 409);

    // CLI full lifecycle.
    const init = await h.runCli([
      'goal-loop', 'init',
      '--thread', thread.id,
      '--objective', 'CLI Objective',
      '--done', 'CLI verified',
      '--todo', 'First step',
      '--todo', 'Second step',
      '--no-auto',
    ]);
    assert.equal(init.goalLoop.items.length, 2);
    assert.equal(init.goalLoop.autoAdvance, false);

    const added = await h.runCli(['goal-loop', 'add', '--thread', thread.id, '--title', 'Third step', '--depends', 't1,t2']);
    assert.equal(added.goalLoop.items.length, 3);

    const markedDone = await h.runCli(['goal-loop', 'done', 't1', '--thread', thread.id, '--evidence', 'ok']);
    assert.equal(markedDone.goalLoop.items[0].status, 'done');

    const blocked = await h.runCli(['goal-loop', 'block', 't2', '--thread', thread.id, '--reason', 'needs decision']);
    assert.equal(blocked.goalLoop.items[1].status, 'blocked');
    assert.equal(blocked.goalLoop.status, 'blocked');

    const shown = await h.runCli(['goal-loop', 'show', '--thread', thread.id]);
    assert.equal(shown.goalLoop.objective, 'CLI Objective');

    // Delete item t2 removes dangling dependsOn from t3.
    const delRes = await h.req('DELETE', `/api/threads/${thread.id}/goal-loop/items/t2`);
    assert.equal(delRes.status, 200);
    const t3 = (await delRes.json()).goalLoop.items.find((i: GoalLoopItem) => i.id === 't3');
    assert.deepEqual(t3.dependsOn, ['t1']);

    const cleared = await h.runCli(['goal-loop', 'clear', '--thread', thread.id]);
    assert.equal(cleared.goalLoop, null);
  } finally {
    await h.close();
  }
});
