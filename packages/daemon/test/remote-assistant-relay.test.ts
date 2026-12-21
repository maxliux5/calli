import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { AgentAdapter, AgentSession, ApprovalDecision, StartOptions, TurnHooks, TurnResult } from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import { createHttpServer, listenPrivate } from '../src/http.js';
import { HostRegistry } from '../src/hosts.js';
import { RelayClient } from '../src/relay-client.js';
import { RemoteEventBridge } from '../src/remote-events.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import { Workdirs } from '../src/workdirs.js';
import { WorkerReports } from '../src/worker-reports.js';
import type { WorkerReport } from '../src/personal-router.js';

const HUB_TOKEN = 'hub-token-0123456789';
const NODE_TOKEN = 'node-token-0123456789';

async function waitFor<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, label = 'condition', timeoutMs = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function createFakeAdapter(id: string, handlers: {
  onPrompt?: (text: string, hooks: TurnHooks, ctx: { cancelled: () => boolean }) => Promise<TurnResult>;
} = {}) {
  const prompts: string[] = [];
  const approvals: ApprovalDecision[] = [];
  const adapter: AgentAdapter = {
    id,
    label: `Fake ${id}`,
    capabilities: {
      streaming: true,
      approval: true,
      cancel: true,
      images: false,
      permissionModes: ['ask', 'full_access'],
      defaultPermissionMode: 'ask',
      workModes: [],
      thinkingLevels: [],
      models: false,
      resume: false,
    },
    async available() { return true; },
    async models() { return []; },
    resumeCommand() { return null; },
    async start(_opts: StartOptions): Promise<AgentSession> {
      return {
        agentSessionId: `session-${id}`,
        async prompt(input: unknown, hooksOrImages: unknown, maybeHooks?: TurnHooks): Promise<TurnResult> {
          const text = typeof input === 'string' ? input : String((input as { text?: string })?.text ?? '');
          const hooks = (maybeHooks ?? hooksOrImages) as TurnHooks;
          prompts.push(text);
          if (handlers.onPrompt) {
            return handlers.onPrompt(text, hooks, { cancelled: () => false });
          }
          hooks.emit({ type: 'message.delta', data: { text: `ok: ${text.slice(0, 40)}` } });
          return { stopReason: 'end_turn' };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
  return { adapter, prompts, approvals };
}

test('dual-daemon relay: cross-host dispatch, delegate, todos/plan, threads say/stop, WorkerReports, TaskSupervision, and offline placeholder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'calli-remote-assistant-'));
  const hubData = join(root, 'hub-data');
  const hubWork = join(root, 'hub-work');
  const hubPersonalDir = join(root, 'hub-personal');
  const nodeData = join(root, 'node-data');
  const nodeWork = join(root, 'node-work');
  const nodeSocket = join(root, 'node.sock');
  for (const d of [hubData, hubWork, hubPersonalDir, nodeData, nodeWork]) mkdirSync(d, { recursive: true });

  // ---------- Hub daemon ----------
  const hubStore = new Store(hubData);
  let releaseAssistantTurn: (() => void) | null = null;
  const hubFake = createFakeAdapter('pi', {
    async onPrompt(text, hooks) {
      if (text.includes('HOLD_HUMAN_TURN')) {
        await new Promise<void>((resolve) => { releaseAssistantTurn = resolve; });
      }
      hooks.emit({ type: 'message.delta', data: { text: 'hub assistant ok' } });
      return { stopReason: 'end_turn' };
    },
  });
  const hubAdapters = new Map<string, AgentAdapter>([['pi', hubFake.adapter]]);
  const hubDirs = new Workdirs([hubWork, hubPersonalDir], join(hubData, 'workdirs.json'), join(hubData, 'scratch'));
  const hubManager = new ThreadManager(hubStore, hubAdapters, hubDirs, new AttachmentStore(hubData));
  hubManager.personal.putSettings({ directory: hubPersonalDir, agent: 'pi' });
  hubManager.personal.supervision.saveSettings({ enabled: true, ledgerCapture: true, notifyMergeMs: 0 });

  const workerReports = new WorkerReports(hubManager);
  workerReports.start();

  const receivedReports: WorkerReport[] = [];
  const origReceive = hubManager.personal.router.receiveWorkerReport.bind(hubManager.personal.router);
  hubManager.personal.router.receiveWorkerReport = async (report: WorkerReport) => {
    receivedReports.push(report);
    return origReceive(report);
  };

  const hosts = new HostRegistry({ file: join(hubData, 'hosts.json') });
  const remoteEvents = new RemoteEventBridge(hosts, { retryMinMs: 40, retryMaxMs: 200, cacheTtlMs: 30_000 });
  hubManager.personal.attachRemote(remoteEvents, hosts);
  workerReports.attachRemote(remoteEvents);
  remoteEvents.start();

  const hubServer = createHttpServer({ manager: hubManager, hosts, token: HUB_TOKEN, webDir: null, version: 'hub-test' });
  await new Promise<void>((r) => hubServer.listen(0, '127.0.0.1', r));
  const hubBase = `http://127.0.0.1:${(hubServer.address() as AddressInfo).port}`;

  const hubGet = async <T = any>(path: string): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${hubBase}${path}`, { headers: { Authorization: `Bearer ${HUB_TOKEN}` } });
    return { status: res.status, body: await res.json() as T };
  };

  // ---------- Remote node daemon ----------
  const nodeStore = new Store(nodeData);
  const remoteApprovalDecisions: ApprovalDecision[] = [];
  const remotePrompts: string[] = [];
  let releaseSlowTurn: (() => void) | null = null;
  let cancelCount = 0;

  const nodeAdapter: AgentAdapter = {
    id: 'remote-pi',
    label: 'Remote Pi',
    capabilities: {
      streaming: true,
      approval: true,
      cancel: true,
      images: false,
      permissionModes: ['ask', 'full_access'],
      defaultPermissionMode: 'ask',
      workModes: [],
      thinkingLevels: [],
      models: false,
      resume: false,
    },
    async available() { return true; },
    async models() { return []; },
    resumeCommand() { return null; },
    async start(_opts: StartOptions): Promise<AgentSession> {
      return {
        agentSessionId: 'remote-session-1',
        async prompt(input: unknown, hooksOrImages: unknown, maybeHooks?: TurnHooks): Promise<TurnResult> {
          const text = typeof input === 'string' ? input : String((input as { text?: string })?.text ?? '');
          const hooks = (maybeHooks ?? hooksOrImages) as TurnHooks;
          remotePrompts.push(text);
          if (text.includes('NEED_APPROVAL')) {
            const decision = await hooks.requestApproval({
              title: '远端审批测试：执行只读检查',
              options: [
                { optionId: 'allow_once', name: '允许一次', kind: 'allow_once' },
                { optionId: 'allow_always', name: '总是允许', kind: 'allow_always' },
                { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
              ],
              toolCall: { kind: 'execute', title: 'echo ok' },
            });
            remoteApprovalDecisions.push(decision);
            hooks.emit({ type: 'message.delta', data: { text: 'approval done' } });
            return { stopReason: 'end_turn' };
          }
          if (text.includes('TRIGGER_ERROR')) {
            throw new Error('远端模拟失败');
          }
          if (text.includes('SLOW_TURN')) {
            await new Promise<void>((resolve) => { releaseSlowTurn = resolve; });
            return { stopReason: 'cancelled' };
          }
          hooks.emit({ type: 'message.delta', data: { text: 'remote completed' } });
          return { stopReason: 'end_turn' };
        },
        async cancel() {
          cancelCount++;
          if (releaseSlowTurn) {
            const fn = releaseSlowTurn;
            releaseSlowTurn = null;
            fn();
          }
        },
        async close() {},
      };
    },
  };
  const nodeAdapters = new Map<string, AgentAdapter>([['remote-pi', nodeAdapter]]);
  const nodeDirs = new Workdirs([nodeWork], join(nodeData, 'workdirs.json'), join(nodeData, 'scratch'));
  const nodeManager = new ThreadManager(nodeStore, nodeAdapters, nodeDirs, new AttachmentStore(nodeData));
  const nodeLocalServer = createHttpServer({ manager: nodeManager, trusted: true, token: NODE_TOKEN, webDir: null, version: 'node-test' });
  assert.equal(await listenPrivate(nodeLocalServer, nodeSocket), true);

  const added = hosts.add({ label: 'Devbox' });
  const relay = new RelayClient({ hubUrl: hubBase, token: added.token, socket: nodeSocket, version: 'node-test', retryMs: 40 });
  relay.start();

  try {
    await waitFor(() => hosts.infoOf(added.id)?.status === 'online', 'remote host online');

    // Start the hub assistant thread with a live human-initiated turn so dispatch --now / threads say/stop are authorized.
    const { threadId: routerId } = await hubManager.personal.router.say({ text: 'HOLD_HUMAN_TURN 开始跨机测试' });
    await waitFor(() => hubManager.personal.router.humanTurn(routerId) !== null, 'active human turn');

    // 1a. Cross-host dispatch --now persists (threadId, hostId) in todo_threads.
    const dispatched = await hubManager.personal.command(routerId, {
      op: 'dispatch',
      host: added.id,
      agent: 'remote-pi',
      cwd: nodeWork,
      task: 'NEED_APPROVAL 远端执行任务',
      title: '跨机派发审批任务',
      now: true,
    }) as { status: string; hostId: string; hostLabel: string; threadId: string; matterId: string };

    assert.equal(dispatched.status, 'started');
    assert.equal(dispatched.hostId, added.id);
    assert.equal(dispatched.hostLabel, 'Devbox');
    const linksAfterDispatch = hubStore.todoThreads(dispatched.matterId);
    assert.deepEqual(linksAfterDispatch, [{ threadId: dispatched.threadId, hostId: added.id }]);

    // 4a. Wait for remote approval.request to flow through RemoteEventBridge -> WorkerReports -> Router.
    await waitFor(() => receivedReports.some((r) =>
      r.hostId === added.id && r.threadId === dispatched.threadId && r.pendingRequest?.kind === 'approval'), 'remote approval WorkerReport');
    const approvalReport = receivedReports.find((r) => r.threadId === dispatched.threadId && r.pendingRequest?.kind === 'approval')!;
    assert.equal(approvalReport.hostLabel, 'Devbox');
    assert.equal(approvalReport.matterId, dispatched.matterId);
    const requestId = approvalReport.pendingRequest!.requestId;

    // 2. GET /api/todos and GET /api/personal/plan return remote hostId & hostLabel while waiting.
    const todosRes = await hubGet<Array<{ id: string; threads: Array<{ id: string; hostId?: string; hostLabel?: string; waiting?: boolean }> }>>('/api/todos');
    assert.equal(todosRes.status, 200);
    const dispatchedTodo = todosRes.body.find((t) => t.id === dispatched.matterId);
    assert.ok(dispatchedTodo);
    assert.equal(dispatchedTodo.threads[0]?.id, dispatched.threadId);
    assert.equal(dispatchedTodo.threads[0]?.hostId, added.id);
    assert.equal(dispatchedTodo.threads[0]?.hostLabel, 'Devbox');
    assert.equal(dispatchedTodo.threads[0]?.waiting, true);

    const planRes = await hubGet<{ needsYou: Array<{ id: string; hostId?: string; hostLabel?: string }>; running: Array<{ id: string; hostId?: string; hostLabel?: string }> }>('/api/personal/plan?range=day');
    assert.equal(planRes.status, 200);
    const planNeed = planRes.body.needsYou.find((t) => t.id === dispatched.threadId);
    assert.ok(planNeed, 'remote waiting thread should appear in plan.needsYou');
    assert.equal(planNeed.hostId, added.id);
    assert.equal(planNeed.hostLabel, 'Devbox');

    // Also check /api/personal/pending includes remote pending approval with hostId/hostLabel.
    const pendingRes = await hubGet<{ items: Array<{ requestId: string; threadId: string; hostId?: string; hostLabel?: string }> }>('/api/personal/pending');
    assert.equal(pendingRes.status, 200);
    const pendingItem = pendingRes.body.items.find((i) => i.requestId === requestId);
    assert.ok(pendingItem);
    assert.equal(pendingItem.hostId, added.id);
    assert.equal(pendingItem.hostLabel, 'Devbox');

    // 4b. TaskSupervision cross-host answer: refuse allow_always, allow allow_once.
    await assert.rejects(() => hubManager.personal.command(routerId, {
      op: 'todo.supervise',
      id: dispatched.matterId,
      action: 'answer',
      hostId: added.id,
      threadId: dispatched.threadId,
      requestId,
      optionId: 'allow_always',
    }), /allow_always/);

    const answered = await hubManager.personal.command(routerId, {
      op: 'todo.supervise',
      id: dispatched.matterId,
      action: 'answer',
      requestId,
      optionId: 'allow_once',
    }) as { resolved: boolean; hostId: string; hostLabel: string };
    assert.equal(answered.resolved, true);
    assert.equal(answered.hostId, added.id);
    await waitFor(() => remoteApprovalDecisions.length === 1, 'remote approval resolved');
    assert.deepEqual(remoteApprovalDecisions[0], { optionId: 'allow_once' });

    // 1b. Cross-host todo.delegate creates a remote thread and links (threadId, hostId).
    const delegatedTodo = hubStore.createTodo('todo-delegate-remote', '跨机委派事项', null, { owner: 'agent' });
    const delegated = await hubManager.personal.command(routerId, {
      op: 'todo.delegate',
      id: delegatedTodo.id,
      host: added.id,
    }) as { id: string; hostId: string; hostLabel: string };
    assert.equal(delegated.hostId, added.id);
    assert.equal(delegated.hostLabel, 'Devbox');
    assert.deepEqual(hubStore.todoThreads(delegatedTodo.id), [{ threadId: delegated.id, hostId: added.id }]);

    // 3. Cross-host threads list, threads.say, and threads.stop.
    const listedAll = await hubManager.personal.command(routerId, { op: 'threads' }) as { threads: Array<{ id: string; hostId?: string; hostLabel?: string }> };
    assert.ok(listedAll.threads.some((t) => t.id === dispatched.threadId && t.hostId === added.id && t.hostLabel === 'Devbox'));

    const listedHost = await hubManager.personal.command(routerId, { op: 'threads', host: added.id }) as { hostId: string; threads: Array<{ id: string; hostId: string }> };
    assert.equal(listedHost.hostId, added.id);
    assert.ok(listedHost.threads.some((t) => t.id === delegated.id));

    await hubManager.personal.command(routerId, {
      op: 'threads.say',
      id: delegated.id,
      host: added.id,
      text: 'SLOW_TURN 请运行慢任务',
    });
    await waitFor(() => releaseSlowTurn !== null, 'remote slow turn started');

    await hubManager.personal.command(routerId, {
      op: 'threads.stop',
      id: delegated.id,
      host: added.id,
    });
    await waitFor(() => cancelCount >= 1, 'remote turn stopped');

    // 4c. Remote turn.error -> WorkerReports -> TaskSupervision continue.
    await hubManager.personal.command(routerId, {
      op: 'threads.say',
      id: dispatched.threadId,
      host: added.id,
      text: 'TRIGGER_ERROR 触发错误',
    });
    await waitFor(() => receivedReports.some((r) => r.threadId === dispatched.threadId && r.stage === 'blocked' && r.hostId === added.id), 'remote turn.error WorkerReport');

    const promptCountBeforeContinue = remotePrompts.length;
    const continued = await hubManager.personal.command(routerId, {
      op: 'todo.supervise',
      id: dispatched.matterId,
      action: 'continue',
      incidentId: 'err-incident-1',
    }) as { status: string; hostId: string; threadId: string };
    assert.equal(continued.status, 'started');
    assert.equal(continued.hostId, added.id);
    await waitFor(() => remotePrompts.length > promptCountBeforeContinue, 'remote continue turn received');

    // 1c. todo.add / todo.update support `<hostId>:<threadId>` and `--host`.
    const addedTodo = await hubManager.personal.command(routerId, {
      op: 'todo.add',
      owner: 'agent',
      text: '远端线程关联事项',
      threads: [`${added.id}:remote-xyz`],
    }) as { id: string; rev: number };
    assert.deepEqual(hubStore.todoThreads(addedTodo.id), [{ threadId: 'remote-xyz', hostId: added.id }]);
    const updatedTodo = await hubManager.personal.command(routerId, {
      op: 'todo.update',
      id: addedTodo.id,
      rev: addedTodo.rev,
      host: added.id,
      threads: ['remote-second'],
      unlink: ['remote-xyz'],
    }) as { id: string };
    assert.deepEqual(hubStore.todoThreads(updatedTodo.id), [{ threadId: 'remote-second', hostId: added.id }]);

    // Release the held hub human turn so teardown is clean.
    if (releaseAssistantTurn) {
      const fn = releaseAssistantTurn;
      releaseAssistantTurn = null;
      fn();
    }

    // 5. Remote host offline: GET /api/todos & GET /api/personal/plan succeed with readable placeholder,
    // and remote TaskSupervision returns a clean 502 diagnostic error without crashing.
    relay.stop();
    await waitFor(() => hosts.infoOf(added.id)?.status !== 'online', 'remote host offline');

    const { threadId: routerId2 } = await hubManager.personal.router.say({ text: 'HOLD_HUMAN_TURN 离线检查' });
    await waitFor(() => hubManager.personal.router.humanTurn(routerId2) !== null, 'active human turn 2');
    await assert.rejects(() => hubManager.personal.command(routerId2, {
      op: 'todo.supervise',
      id: dispatched.matterId,
      action: 'continue',
      incidentId: 'offline-incident',
    }), /offline/i);
    if (releaseAssistantTurn) { const fn = releaseAssistantTurn; releaseAssistantTurn = null; fn(); }

    const offlineTodos = await hubGet<Array<{ id: string; threads: Array<{ id: string; hostId?: string; hostLabel?: string; title: string; projectGone?: boolean }> }>>('/api/todos');
    assert.equal(offlineTodos.status, 200);
    const offlineItem = offlineTodos.body.find((t) => t.id === dispatched.matterId);
    assert.ok(offlineItem, 'todo item must stay visible when remote node is offline');
    assert.equal(offlineItem.threads[0]?.id, dispatched.threadId);
    assert.equal(offlineItem.threads[0]?.hostId, added.id);
    assert.equal(offlineItem.threads[0]?.hostLabel, 'Devbox');
    assert.ok(offlineItem.threads[0]?.title.length > 0);
    assert.equal(offlineItem.threads[0]?.projectGone, true);

    const offlinePlan = await hubGet<{ needsYou: unknown[]; running: unknown[] }>('/api/personal/plan?range=day');
    assert.equal(offlinePlan.status, 200);
  } finally {
    if (releaseAssistantTurn) { const fn = releaseAssistantTurn; releaseAssistantTurn = null; fn(); }
    if (releaseSlowTurn) { const fn = releaseSlowTurn; releaseSlowTurn = null; fn(); }
    relay.stop();
    workerReports.stop();
    remoteEvents.dispose();
    hosts.dispose();
    hubServer.closeAllConnections();
    nodeLocalServer.closeAllConnections();
    await new Promise((r) => hubServer.close(r));
    await new Promise((r) => nodeLocalServer.close(r));
    await hubManager.shutdown();
    await nodeManager.shutdown();
    hubStore.close();
    nodeStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('todo_threads migrates legacy schema (without host_id, with threads FK) and supports remote hostId links', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = mkdtempSync(join(tmpdir(), 'calli-todo-threads-mig-'));
  const dbPath = join(root, 'hub.db');

  // Seed legacy schema before opening Store.
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL,
      agent_session_id TEXT,
      status TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      archived_at TEXT,
      section_id TEXT,
      forked_from TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE todos (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      parent_id TEXT REFERENCES todos(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      done_at TEXT
    );
    CREATE TABLE todo_threads (
      todo_id TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      PRIMARY KEY (todo_id, thread_id)
    );
    INSERT INTO threads (id, agent, cwd, title, status, permission_mode, created_at, updated_at)
      VALUES ('local-1', 'pi', '/tmp', 'Local', 'idle', 'ask', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO todos (id, text, done, position, created_at)
      VALUES ('todo-1', 'Old Todo', 0, 1, '2026-01-01T00:00:00.000Z');
    INSERT INTO todo_threads (todo_id, thread_id) VALUES ('todo-1', 'local-1');
  `);
  raw.close();

  const store = new Store(root);
  try {
    assert.deepEqual(store.todoThreads('todo-1'), [{ threadId: 'local-1', hostId: null }]);
    assert.deepEqual(store.todoThreadIds('todo-1'), ['local-1']);

    // Remote thread link does NOT exist in local threads table, yet inserts cleanly.
    store.linkTodoThread('todo-1', 'remote-abc', 'devbox');
    const links = store.todoThreads('todo-1');
    assert.ok(links.some((l) => l.threadId === 'local-1' && l.hostId === null));
    assert.ok(links.some((l) => l.threadId === 'remote-abc' && l.hostId === 'devbox'));
    assert.equal(store.allTodoThreads().get('todo-1')?.length, 2);

    // Same threadId on another remote host stays distinct.
    store.linkTodoThread('todo-1', 'remote-abc', 'calli-mac');
    assert.equal(store.todoThreads('todo-1').length, 3);

    // Unlink scoped to one host leaves the other host intact.
    store.unlinkTodoThread('todo-1', 'remote-abc', 'devbox');
    const remaining = store.todoThreads('todo-1');
    assert.ok(remaining.some((l) => l.threadId === 'remote-abc' && l.hostId === 'calli-mac'));
    assert.ok(!remaining.some((l) => l.threadId === 'remote-abc' && l.hostId === 'devbox'));

    // Deleting the local thread cleans up its local todo_threads row while preserving remote links.
    store.deleteThread('local-1');
    assert.deepEqual(store.todoThreads('todo-1'), [{ threadId: 'remote-abc', hostId: 'calli-mac' }]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
