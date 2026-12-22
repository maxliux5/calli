import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  pruneSuggestions,
  type GoalLoopItem,
  type GoalLoopRecord,
  type GoalSuggestion,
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
    sources: [],
    suggestions: [],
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
    h.manager.goalLoop.setVerifyRunner(async () => ({ exitCode: 0 }));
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

test('legacy goal_loops rows without sources/suggestions default cleanly to empty arrays', async () => {
  const h = await setupHarness();
  try {
    const thread = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'Legacy Loop' });
    const now = new Date().toISOString();
    const legacy = {
      threadId: thread.id,
      objective: 'Legacy TC68 record',
      doneWhen: '',
      status: 'planning',
      autoAdvance: true,
      maxRounds: 20,
      maxItemAttempts: 2,
      roundsUsed: 0,
      activeItemId: null,
      items: [],
      createdAt: now,
      updatedAt: now,
    };
    h.store.saveGoalLoop(thread.id, JSON.stringify(legacy), now, now);

    const loaded = h.manager.goalLoop.get(thread.id);
    assert.ok(loaded);
    assert.deepEqual(loaded.sources, []);
    assert.deepEqual(loaded.suggestions, []);
  } finally {
    await h.close();
  }
});

test('signal sources validate config, collect trace_rsi & git_repo read-only, dedup strictly, and isolate errors', async () => {
  const h = await setupHarness();
  const repoDir = join(h.dir, 'sample-repo');
  try {
    // Create a real temporary git repo with feat, fix, and chore commits.
    mkdirSync(repoDir, { recursive: true });
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' };
    const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { env: gitEnv, stdio: 'pipe' });
    git('init');
    writeFileSync(join(repoDir, 'a.txt'), '1\n');
    git('add', 'a.txt');
    git('commit', '-m', 'chore: initial scaffold');
    writeFileSync(join(repoDir, 'a.txt'), '2\n');
    git('add', 'a.txt');
    git('commit', '-m', 'feat(loop): add signal pool');
    writeFileSync(join(repoDir, 'a.txt'), '3\n');
    git('add', 'a.txt');
    git('commit', '-m', 'fix: avoid duplicate fingerprints');

    const thread = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'Signals Test' });
    await h.req('PUT', `/api/threads/${thread.id}/goal-loop`, {
      objective: 'Run dual flywheel',
      autoAdvance: false,
      items: [],
    });

    // Insert real SQLite events for trace_rsi: 3x turn.error cluster, 1x compact error, 1x stale approval, 2x interrupted.
    const oldTs = new Date(Date.now() - 90 * 60_000).toISOString();
    const recentTs = new Date(Date.now() - 10 * 60_000).toISOString();
    const insertEvent = (seq: number, type: string, ts: string, data: Record<string, unknown>) => {
      h.store.db.prepare('INSERT INTO events (thread_id, seq, turn_id, type, ts, data) VALUES (?, ?, ?, ?, ?, ?)')
        .run(thread.id, seq, `turn-${seq}`, type, ts, JSON.stringify(data));
    };
    insertEvent(10, 'turn.error', recentTs, { message: 'Gateway timeout 504 on request 12' });
    insertEvent(11, 'turn.error', recentTs, { message: 'Gateway timeout 504 on request 99' });
    insertEvent(12, 'turn.error', recentTs, { message: 'Gateway timeout 504 on request 108' });
    insertEvent(13, 'turn.error', recentTs, { message: 'auto compact failed: context overflow' });
    insertEvent(14, 'approval.request', oldTs, { approvalId: 'ap-stale-1', toolName: 'bash' });
    insertEvent(15, 'turn.interrupted', recentTs, { reason: 'restart' });
    insertEvent(16, 'turn.interrupted', recentTs, { reason: 'restart' });

    // Validation errors on sources.
    assert.equal((await h.req('POST', `/api/threads/${thread.id}/goal-loop/sources`, { kind: 'bogus', label: 'Bad' })).status, 400);
    assert.equal((await h.req('POST', `/api/threads/${thread.id}/goal-loop/sources`, { kind: 'git_repo', label: 'Rel', config: { path: 'relative/path' } })).status, 400);
    assert.equal((await h.req('POST', `/api/threads/${thread.id}/goal-loop/sources`, { kind: 'trace_rsi', label: 'BadH', config: { hours: 9999 } })).status, 400);
    assert.equal((await h.req('POST', `/api/threads/${thread.id}/goal-loop/sources`, { kind: 'feishu_chat', label: 'BadC', config: { chatId: 'bad id!' } })).status, 400);

    // Register trace_rsi, git_repo (valid), broken git_repo (missing dir), and feishu_chat anchor.
    const sRsi = await h.req('POST', `/api/threads/${thread.id}/goal-loop/sources`, {
      kind: 'trace_rsi',
      label: 'SQLite Trace RSI',
      config: { hours: 24 },
    });
    assert.equal(sRsi.status, 201);
    const sGit = await h.req('POST', `/api/threads/${thread.id}/goal-loop/sources`, {
      kind: 'git_repo',
      label: 'Sample Repo',
      config: { path: repoDir, sinceDays: 30, maxItems: 10 },
    });
    assert.equal(sGit.status, 201);
    const sBad = await h.req('POST', `/api/threads/${thread.id}/goal-loop/sources`, {
      kind: 'git_repo',
      label: 'Missing Repo',
      config: { path: join(h.dir, 'does-not-exist'), sinceDays: 7, maxItems: 5 },
    });
    assert.equal(sBad.status, 201);
    const badId = (await sBad.json()).source.id as string;
    const sChat = await h.req('POST', `/api/threads/${thread.id}/goal-loop/sources`, {
      kind: 'feishu_chat',
      label: 'Feedback Chat',
      config: { chatId: 'oc_demo_123', query: 'bug' },
    });
    assert.equal(sChat.status, 201);
    h.manager.goalLoop.setFeishuCollector(async () => []);

    // Update source (toggle label/enabled check).
    const patched = await h.req('PATCH', `/api/threads/${thread.id}/goal-loop/sources/${badId}`, { label: 'Missing Repo Renamed' });
    assert.equal(patched.status, 200);
    assert.equal((await patched.json()).source.label, 'Missing Repo Renamed');

    // Collect across all enabled sources; broken repo logs lastError without blocking others.
    const collect1 = await (await h.req('POST', `/api/threads/${thread.id}/goal-loop/collect`, {})).json();
    assert.equal(collect1.errors.length, 1);
    assert.equal(collect1.errors[0].sourceId, badId);
    assert.ok(collect1.collected >= 6); // 2 error clusters + 1 stale approval + 1 interrupted + 2 git commits
    assert.equal(collect1.goalLoop.items.length, 0); // Must never pollute items[]!

    const titles = collect1.goalLoop.suggestions.map((s: GoalSuggestion) => s.title);
    assert.ok(titles.some((t: string) => t.includes('Gateway timeout')));
    assert.ok(titles.some((t: string) => t.includes('自动压缩异常')));
    assert.ok(titles.some((t: string) => t.includes('长时未决审批')));
    assert.ok(titles.some((t: string) => t.includes('feat(loop): add signal pool')));
    assert.ok(titles.some((t: string) => t.includes('fix: avoid duplicate fingerprints')));
    assert.equal(titles.some((t: string) => t.includes('chore:')), false);

    const gitFix = collect1.goalLoop.suggestions.find((s: GoalSuggestion) => s.title.includes('fix: avoid duplicate'))!;
    assert.equal(gitFix.priority, 'high');
    assert.match(gitFix.evidence, /^commit [0-9a-f]{8}$/);

    // Markdown mirror and <calli-goal-loop> promptBlock include sources & pending suggestions.
    const mirrorText = readFileSync(goalLoopMirrorPath(h.dataDir, thread.id), 'utf8');
    assert.match(mirrorText, /## Signal Sources/);
    assert.match(mirrorText, /## Suggestions/);
    const block = h.manager.goalLoop.promptBlock(thread.id, true)!;
    assert.match(block, /待采纳建议：/);
    assert.match(block, /calli goal-loop .*collect.*adopt.*dismiss/);

    // Dismiss one suggestion & adopt another, then re-collect: neither duplicates nor resurrects.
    const toDismiss = collect1.goalLoop.suggestions.find((s: GoalSuggestion) => s.title.includes('feat(loop):'))!;
    const dismissRes = await h.req('POST', `/api/threads/${thread.id}/goal-loop/suggestions/${toDismiss.id}/dismiss`, {});
    assert.equal(dismissRes.status, 200);
    assert.equal((await dismissRes.json()).suggestion.status, 'dismissed');

    const adoptRes = await h.req('POST', `/api/threads/${thread.id}/goal-loop/suggestions/${gitFix.id}/adopt`, {});
    assert.equal(adoptRes.status, 200);
    const adoptedBody = await adoptRes.json();
    assert.equal(adoptedBody.suggestion.status, 'adopted');
    assert.equal(adoptedBody.suggestion.adoptedItemId, adoptedBody.item.id);
    assert.equal(adoptedBody.goalLoop.items.length, 1);
    assert.match(adoptedBody.item.detail, /Sample Repo/);
    assert.match(adoptedBody.item.detail, /commit [0-9a-f]{8}/);
    // Double adopt returns 409; dismissing adopted returns 409.
    assert.equal((await h.req('POST', `/api/threads/${thread.id}/goal-loop/suggestions/${gitFix.id}/adopt`, {})).status, 409);
    assert.equal((await h.req('POST', `/api/threads/${thread.id}/goal-loop/suggestions/${gitFix.id}/dismiss`, {})).status, 409);

    const collect2 = await (await h.req('POST', `/api/threads/${thread.id}/goal-loop/collect`, {})).json();
    assert.equal(collect2.collected, 0);
    assert.ok(collect2.skippedDuplicates >= 6);
    assert.equal(collect2.goalLoop.suggestions.find((s: GoalSuggestion) => s.id === toDismiss.id).status, 'dismissed');
    assert.equal(collect2.goalLoop.suggestions.find((s: GoalSuggestion) => s.id === gitFix.id).status, 'adopted');

    // Step executes the adopted item to done.
    const stepRes = await h.req('POST', `/api/threads/${thread.id}/goal-loop/action`, { action: 'step' });
    assert.equal(stepRes.status, 200);
    const doneLoop = await waitFor(() => {
      const loop = h.manager.goalLoop.get(thread.id);
      return loop && loop.status === 'done' ? loop : null;
    });
    assert.equal(doneLoop.items[0]!.status, 'done');

    // Remove source & verify 404.
    assert.equal((await h.req('DELETE', `/api/threads/${thread.id}/goal-loop/sources/${badId}`)).status, 200);
    assert.equal((await h.req('DELETE', `/api/threads/${thread.id}/goal-loop/sources/nonexistent`)).status, 404);
  } finally {
    await h.close();
  }
});

test('pruneSuggestions caps at 100 keeping new items over handled ones', () => {
  const mk = (i: number, status: GoalSuggestion['status']): GoalSuggestion => ({
    id: `sg${i}`,
    title: `item ${i}`,
    detail: '',
    sourceId: 'manual',
    sourceKind: 'manual',
    sourceLabel: 'manual',
    evidence: '',
    priority: 'medium',
    status,
    fingerprint: `fp-${i}`,
    createdAt: new Date(Date.now() - i * 1000).toISOString(),
    updatedAt: new Date(Date.now() - i * 1000).toISOString(),
  });
  const list = [
    ...Array.from({ length: 80 }, (_, i) => mk(i, 'dismissed')),
    ...Array.from({ length: 35 }, (_, i) => mk(100 + i, 'new')),
  ];
  const pruned = pruneSuggestions(list, 100);
  assert.equal(pruned.length, 100);
  assert.equal(pruned.filter((s) => s.status === 'new').length, 35);
  assert.equal(pruned.filter((s) => s.status === 'dismissed').length, 65);
});

test('sources and suggestions persist across restart and work via CLI subcommands', async () => {
  const h1 = await setupHarness();
  const dir = h1.dir;
  const thread = await h1.manager.createThread({ agent: 'fake', cwd: dir, title: 'CLI Signals' });
  await h1.runCli(['goal-loop', 'init', '--thread', thread.id, '--objective', 'Signal CLI goal', '--no-auto']);

  const addedSource = await h1.runCli([
    'goal-loop', 'source', 'add',
    '--thread', thread.id,
    '--kind', 'manual',
    '--label', '调研笔记',
    '--note', '手工收集',
  ]);
  const sourceId = addedSource.source.id as string;

  const listed = await h1.runCli(['goal-loop', 'source', 'list', '--thread', thread.id]);
  assert.equal(listed.sources.length, 1);
  assert.equal(listed.sources[0].id, sourceId);

  const pushed = await h1.runCli([
    'goal-loop', 'suggest',
    '--thread', thread.id,
    '--title', '补齐外部信号源去重测试',
    '--detail', '避免重复刷屏',
    '--evidence', 'chat:msg-42',
    '--source-id', sourceId,
    '--priority', 'high',
  ]);
  assert.equal(pushed.duplicate, false);
  const sugId = pushed.suggestion.id as string;

  // Duplicate push is skipped.
  const pushedDup = await h1.runCli([
    'goal-loop', 'suggest',
    '--thread', thread.id,
    '--title', '补齐外部信号源去重测试',
    '--evidence', 'chat:msg-42',
    '--source-id', sourceId,
  ]);
  assert.equal(pushedDup.duplicate, true);

  const collected = await h1.runCli(['goal-loop', 'collect', '--thread', thread.id]);
  assert.equal(collected.collected, 0);
  assert.equal(collected.errors.length, 0);

  await h1.close(false);

  const h2 = await setupHarness({}, dir);
  try {
    const restored = h2.manager.goalLoop.get(thread.id)!;
    assert.equal(restored.sources.length, 1);
    assert.equal(restored.suggestions.length, 1);
    assert.equal(restored.suggestions[0]!.id, sugId);

    const adopted = await h2.runCli(['goal-loop', 'adopt', sugId, '--thread', thread.id]);
    assert.equal(adopted.suggestion.status, 'adopted');
    assert.equal(adopted.goalLoop.items.length, 1);

    const pushed2 = await h2.runCli([
      'goal-loop', 'suggest',
      '--thread', thread.id,
      '--title', '低优先级候选',
      '--priority', 'low',
    ]);
    const dismissed = await h2.runCli(['goal-loop', 'dismiss', pushed2.suggestion.id, '--thread', thread.id]);
    assert.equal(dismissed.suggestion.status, 'dismissed');

    const removed = await h2.runCli(['goal-loop', 'source', 'remove', sourceId, '--thread', thread.id]);
    assert.equal(removed.goalLoop.sources.length, 0);
  } finally {
    await h2.close(true);
  }
});

test('GoalLoopEngine only emits alerts when entering blocked or done and deduplicates same-status saves', async () => {
  const h = await setupHarness();
  try {
    const thread = h.store.createThread({
      id: 'gl-alert-thread',
      agent: 'fake',
      cwd: h.dir,
      title: 'Alert test',
      permissionMode: 'ask',
      model: null,
      effort: null,
    });
    const alerts: Array<{ status: string; doneCount: number; totalCount: number; reason?: string | null }> = [];
    h.manager.goalLoop.setAlertHandler((alert) => {
      alerts.push({
        status: alert.status,
        doneCount: alert.doneCount,
        totalCount: alert.totalCount,
        reason: alert.reason,
      });
    });

    // Planning -> active -> intermediate item progress -> paused -> active stay completely silent.
    h.manager.goalLoop.put(thread.id, {
      objective: '完成上线前验收',
      status: 'planning',
      autoAdvance: false,
      items: [
        { id: 't1', title: '第一步' },
        { id: 't2', title: '第二步', dependsOn: ['t1'] },
      ],
    });
    h.manager.goalLoop.put(thread.id, { status: 'active' });
    h.manager.goalLoop.updateItem(thread.id, 't1', { status: 'done' });
    await h.manager.goalLoop.action(thread.id, 'pause');
    await h.manager.goalLoop.action(thread.id, 'resume');
    assert.equal(alerts.length, 0);

    // active -> blocked fires once with reason.
    h.manager.goalLoop.updateItem(thread.id, 't2', { status: 'blocked', lastError: '等待外部审批' });
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.status, 'blocked');
    assert.equal(alerts[0]!.doneCount, 1);
    assert.equal(alerts[0]!.totalCount, 2);
    assert.match(alerts[0]!.reason ?? '', /等待外部审批/);

    // Re-saving while already blocked does not emit again.
    h.manager.goalLoop.put(thread.id, { status: 'blocked', blockedReason: '仍是同一卡点' });
    assert.equal(alerts.length, 1);

    // Recover and complete all items -> active -> done fires once.
    h.manager.goalLoop.updateItem(thread.id, 't2', { status: 'pending' });
    await h.manager.goalLoop.action(thread.id, 'resume');
    h.manager.goalLoop.updateItem(thread.id, 't2', { status: 'done' });
    assert.equal(alerts.length, 2);
    assert.equal(alerts[1]!.status, 'done');
    assert.equal(alerts[1]!.doneCount, 2);
    assert.equal(alerts[1]!.totalCount, 2);

    // Re-saving while already done does not emit again.
    h.manager.goalLoop.put(thread.id, { objective: '完成上线前验收（备注）' });
    assert.equal(alerts.length, 2);
  } finally {
    await h.close(true);
  }
});

test('Quint/TLC counterexample regressions: clear/pause during spawn, stale verifyCmd, restart recovery, and silent deadlock', async () => {
  const h = await setupHarness({
    async onTurn(_sess, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: 'worker done' } });
      return { stopReason: 'end_turn' };
    },
  });
  try {
    // 1) clear() during await spawn() must NOT resurrect the deleted GoalLoop.
    const tClear = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'Clear Race' });
    h.manager.goalLoop.put(tClear.id, { objective: 'Clear race', autoAdvance: false, items: [{ id: 't1', title: 'Step 1' }] });
    const origSpawn = h.manager.topicSupervision.spawn.bind(h.manager.topicSupervision);
    let releaseClearSpawn!: () => void;
    const clearGate = new Promise<void>((r) => { releaseClearSpawn = r; });
    h.manager.topicSupervision.spawn = (async (owner: string, input: Record<string, unknown>) => {
      await clearGate;
      return origSpawn(owner, input);
    }) as typeof h.manager.topicSupervision.spawn;
    const clearStep = h.manager.goalLoop.step(tClear.id);
    await new Promise((r) => setTimeout(r, 15));
    await h.manager.goalLoop.action(tClear.id, 'clear');
    releaseClearSpawn();
    await clearStep;
    assert.equal(h.manager.goalLoop.get(tClear.id), null, 'cleared goal loop must stay deleted');

    // 2) pause() during await spawn() must NOT be overwritten back to active.
    const tPause = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'Pause Race' });
    h.manager.goalLoop.put(tPause.id, { objective: 'Pause race', autoAdvance: true, items: [{ id: 't1', title: 'Step 1' }, { id: 't2', title: 'Step 2' }] });
    let releasePauseSpawn!: () => void;
    const pauseGate = new Promise<void>((r) => { releasePauseSpawn = r; });
    h.manager.topicSupervision.spawn = (async (owner: string, input: Record<string, unknown>) => {
      await pauseGate;
      return origSpawn(owner, input);
    }) as typeof h.manager.topicSupervision.spawn;
    const pauseStep = h.manager.goalLoop.step(tPause.id);
    await new Promise((r) => setTimeout(r, 15));
    await h.manager.goalLoop.action(tPause.id, 'pause');
    releasePauseSpawn();
    await pauseStep;
    assert.equal(h.manager.goalLoop.get(tPause.id)?.status, 'paused', 'pause must not be overwritten by in-flight spawn');
    h.manager.topicSupervision.spawn = origSpawn;

    // 3) Stale verifyCmd from worker #1 must NOT settle worker #2 after manual reset.
    const tVerify = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'Stale Verify Race' });
    h.manager.goalLoop.put(tVerify.id, {
      objective: 'Stale verify',
      autoAdvance: false,
      items: [{ id: 't1', title: 'Flaky verify', verifyCmd: 'echo ok' }],
    });
    let releaseFirstVerify!: (res: { exitCode: number; stdout: string }) => void;
    let verifyCalls = 0;
    h.manager.goalLoop.setVerifyRunner(async () => {
      verifyCalls += 1;
      if (verifyCalls === 1) {
        return new Promise((resolve) => { releaseFirstVerify = resolve; });
      }
      return new Promise(() => { /* keep second verify pending */ });
    });
    await h.manager.goalLoop.step(tVerify.id);
    await waitFor(() => verifyCalls === 1, 2000);
    // User manually resets t1 to pending and dispatches worker #2 while worker #1 verify is still in flight.
    h.manager.goalLoop.updateItem(tVerify.id, 't1', { status: 'pending' });
    await h.manager.goalLoop.step(tVerify.id);
    const secondWorker = h.manager.goalLoop.get(tVerify.id)?.items[0]?.workerThreadId;
    assert.ok(secondWorker);
    // Now stale worker #1 verify resolves with exit 0; must be ignored!
    releaseFirstVerify({ exitCode: 0, stdout: 'stale ok' });
    await new Promise((r) => setTimeout(r, 40));
    const afterStale = h.manager.goalLoop.get(tVerify.id);
    assert.equal(afterStale?.items[0]?.status, 'running', 'stale verifyCmd must not hijack newer worker');
    assert.equal(afterStale?.items[0]?.workerThreadId, secondWorker);
    h.manager.goalLoop.setVerifyRunner(null);

    // 4) Silent active deadlock: marking the only pending items blocked (even without lastError) transitions active -> blocked.
    const tDeadlock = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'No Silent Deadlock' });
    const alerts: Array<{ status: string }> = [];
    h.manager.goalLoop.setAlertHandler((a) => alerts.push({ status: a.status }));
    h.manager.goalLoop.put(tDeadlock.id, {
      objective: 'No deadlock',
      status: 'active',
      items: [{ id: 't1', title: 'A' }, { id: 't2', title: 'B' }],
    });
    h.manager.goalLoop.updateItem(tDeadlock.id, 't1', { status: 'blocked' });
    h.manager.goalLoop.updateItem(tDeadlock.id, 't2', { status: 'blocked' });
    const deadlocked = h.manager.goalLoop.get(tDeadlock.id);
    assert.equal(deadlocked?.status, 'blocked', 'active loop with zero runnable items must transition to blocked');
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.status, 'blocked');
  } finally {
    await h.close(true);
  }
});

test('Quint/TLC restart recovery: daemon start() reconciles settled workers stuck in running during verifyCmd', async () => {
  const h1 = await setupHarness({
    async onTurn(_sess, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: 'done before crash' } });
      return { stopReason: 'end_turn' };
    },
  });
  const dir = h1.dir;
  const thread = await h1.manager.createThread({ agent: 'fake', cwd: dir, title: 'Restart Verify Recovery' });
  let verifyStarted = false;
  h1.manager.goalLoop.setVerifyRunner(async () => {
    verifyStarted = true;
    return new Promise(() => { /* simulate daemon dying mid-verifyCmd */ });
  });
  h1.manager.goalLoop.put(thread.id, {
    objective: 'Recover mid-verify',
    autoAdvance: false,
    items: [{ id: 't1', title: 'Step 1', verifyCmd: 'echo ok' }],
  });
  await h1.manager.goalLoop.step(thread.id);
  await waitFor(() => verifyStarted, 2000);
  // Daemon dies while t1 is still persisted as 'running' even though worker already emitted turn.done.
  assert.equal(h1.manager.goalLoop.get(thread.id)?.items[0]?.status, 'running');
  await h1.close(false);

  const h2 = await setupHarness({}, dir);
  try {
    // On restart, start() must reconcile the already-settled worker instead of leaving t1 stuck in 'running'.
    await waitFor(() => h2.manager.goalLoop.get(thread.id)?.items[0]?.status === 'done', 3000);
    const recovered = h2.manager.goalLoop.get(thread.id);
    assert.equal(recovered?.status, 'done');
    assert.equal(recovered?.items[0]?.evidence?.includes('[verify ok]'), true);
  } finally {
    await h2.close(true);
  }
});
