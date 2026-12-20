import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentAdapter, AgentSession, ApprovalRequest, TurnHooks, TurnResult } from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import type { ResearchTrigger } from '../src/research-trigger.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

const options: ApprovalRequest['options'] = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
];

const shell = (command: string): ApprovalRequest => ({
  title: 'Run command',
  toolCall: { kind: 'execute', rawInput: { command } },
  options,
});
const edit = (): ApprovalRequest => ({
  title: 'Edit file',
  toolCall: { name: 'Edit', kind: 'edit', rawInput: { file_path: 'packages/daemon/src/threads.ts' } },
  options,
});

const READ_ONLY = shell('git status && git log -n 10 --oneline && grep -rn "GetWechatAccessToken" . 2>/dev/null | head -n 50');
const UNCERTAIN = shell('python3 -c "import datetime; print(datetime.datetime.now())"');
const WRITE = shell('rm -rf generated-output');
const SENSITIVE = shell('cat .env');

async function fixture(t: TestContext, input: {
  researchTrigger?: ResearchTrigger | null;
  setPermissionMode?: AgentSession['setPermissionMode'];
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-mention-gate-'));
  const store = new Store(dir);
  const prompts: Array<{ hooks: TurnHooks; result: ReturnType<typeof deferred<TurnResult>> }> = [];
  const adapter: AgentAdapter = {
    id: 'controlled', label: 'Controlled',
    capabilities: {
      resume: false, approvals: true, permissionModes: ['ask', 'auto_edit', 'full_access'], effortLevels: [], images: false,
      deleteSession: false, history: false, fork: false, forkAt: false, multiAccount: false, forkInto: false,
    },
    available: async () => true, models: async () => [], commands: async () => [],
    resumeCommand: id => `controlled resume ${id}`,
    start: async () => {
      const result = deferred<TurnResult>();
      const session: AgentSession = {
        agentSessionId: 'controlled-session',
        setSessionHooks: () => {},
        ...(input.setPermissionMode ? { setPermissionMode: input.setPermissionMode } : {}),
        prompt: async (_input, hooks) => { prompts.push({ hooks, result }); return result.promise; },
        cancel: async () => { result.resolve({ stopReason: 'cancelled' }); },
        close: async () => { result.resolve({ stopReason: 'cancelled' }); },
      };
      return session;
    },
  };
  const manager = new ThreadManager(store, new Map([[adapter.id, adapter]]), [dir], new AttachmentStore(dir));
  const researchTrigger = input.researchTrigger === undefined
    ? { phrase: '请查一下', kind: 'mention_draft' as const, readonlyAuto: true }
    : input.researchTrigger;
  const thread = store.createThread({
    id: randomUUID(), agent: adapter.id, cwd: dir, title: 'Mention research', permissionMode: 'ask', model: null, effort: null,
    researchTrigger,
  });

  const waitFor = async (predicate: () => boolean) => {
    for (let i = 0; i < 300; i++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('timed out waiting for condition');
  };

  t.after(async () => {
    for (const prompt of prompts) prompt.result.resolve({ stopReason: 'cancelled' });
    await manager.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    manager, store, thread, prompts, waitFor,
    async start(proactive = true) {
      const before = prompts.length;
      const started = await manager.startTurn(thread.id, { text: 'research', ...(proactive ? { proactive: true } : {}) });
      await waitFor(() => prompts.length > before);
      return { turnId: started.turnId, hooks: prompts.at(-1)!.hooks, result: prompts.at(-1)!.result };
    },
    events(type: 'approval.request' | 'approval.resolved') {
      return store.listEventsOfType(thread.id, type);
    },
  };
}

test('readonly gate auto-allows a compound read-only command and records readonly_gate attribution without pending approval', async t => {
  const f = await fixture(t);
  const turn = await f.start(true);
  const decision = await turn.hooks.requestApproval(READ_ONLY);
  assert.equal(decision.optionId, 'allow-once');
  assert.equal(f.manager.pendingApprovals(f.thread.id).length, 0);
  const request = f.events('approval.request').at(-1)!;
  assert.equal(request.data.autoResolved, true);
  const resolved = f.events('approval.resolved').at(-1)!;
  assert.deepEqual(resolved.data.decision, { optionId: 'allow-once' });
  assert.equal((resolved.data.answeredBy as any).kind, 'readonly_gate');
  assert.match(String((resolved.data.answeredBy as any).reason), /git status|只读/);
  turn.result.resolve({ stopReason: 'end_turn' });
});

test('readonly gate rejects writes, edit tools and sensitive paths without asking a person', async t => {
  const f = await fixture(t);
  const turn = await f.start(true);
  for (const request of [WRITE, edit(), SENSITIVE]) {
    const decision = await turn.hooks.requestApproval(request);
    assert.equal(decision.optionId, 'reject-once', request.title);
  }
  assert.equal(f.manager.pendingApprovals(f.thread.id).length, 0);
  const resolved = f.events('approval.resolved');
  assert.equal(resolved.length, 3);
  for (const event of resolved) {
    assert.equal((event.data.answeredBy as any).kind, 'readonly_gate');
    assert.ok(String((event.data.answeredBy as any).reason).length > 0);
  }
  assert.ok(f.events('approval.request').every(event => event.data.autoResolved === true));
  turn.result.resolve({ stopReason: 'end_turn' });
});

test('an uncertain command stays pending for a human and is resolved through the normal API', async t => {
  const f = await fixture(t);
  const turn = await f.start(true);
  const pending = turn.hooks.requestApproval(UNCERTAIN);
  await f.waitFor(() => f.manager.pendingApprovals(f.thread.id).length === 1);
  const waiting = f.manager.pendingApprovals(f.thread.id)[0]!;
  const request = f.events('approval.request').at(-1)!;
  assert.equal(request.data.autoResolved, undefined);
  assert.equal(f.manager.resolveApproval(waiting.approvalId, { optionId: 'allow-once' }), true);
  assert.deepEqual(await pending, { optionId: 'allow-once' });
  assert.equal((f.events('approval.resolved').at(-1)!.data.answeredBy as any)?.kind, undefined);
  turn.result.resolve({ stopReason: 'end_turn' });
});

test('ask-mode threads never enter the readonly gate even for a plainly read-only command', async t => {
  const f = await fixture(t, { researchTrigger: { phrase: '请查一下', kind: 'mention_draft' } });
  const turn = await f.start(true);
  const pending = turn.hooks.requestApproval(READ_ONLY);
  await f.waitFor(() => f.manager.pendingApprovals(f.thread.id).length === 1);
  assert.equal(f.events('approval.request').at(-1)!.data.autoResolved, undefined);
  const id = f.manager.pendingApprovals(f.thread.id)[0]!.approvalId;
  f.manager.resolveApproval(id, { optionId: 'allow-once' });
  await pending;
  turn.result.resolve({ stopReason: 'end_turn' });
});

test('explicit permission changes clear readonlyAuto and switching back to ask does not rearm it', async t => {
  const f = await fixture(t);
  await f.manager.updateThread(f.thread.id, { permissionMode: 'full_access' });
  const cleared = f.store.getThread(f.thread.id)!.researchTrigger!;
  assert.equal(cleared.readonlyAuto, undefined);
  assert.equal(cleared.phrase, '请查一下');
  assert.equal(cleared.kind, 'mention_draft');
  await f.manager.updateThread(f.thread.id, { permissionMode: 'ask' });

  const turn = await f.start(true);
  const pending = turn.hooks.requestApproval(READ_ONLY);
  await f.waitFor(() => f.manager.pendingApprovals(f.thread.id).length === 1);
  const id = f.manager.pendingApprovals(f.thread.id)[0]!.approvalId;
  f.manager.resolveApproval(id, { optionId: 'allow-once' });
  await pending;
  turn.result.resolve({ stopReason: 'end_turn' });
});

test('a hanging live permission switch disarms the gate before the adapter acknowledges it', async t => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const f = await fixture(t, {
    setPermissionMode: async () => { entered.resolve(undefined); await release.promise; },
  });
  const turn = await f.start(true);
  const updating = f.manager.updateThread(f.thread.id, { permissionMode: 'full_access' });
  await entered.promise;

  const disarmed = f.store.getThread(f.thread.id)!.researchTrigger!;
  assert.equal(disarmed.readonlyAuto, undefined, 'the flag is persisted before awaiting setPermissionMode');
  assert.equal(disarmed.phrase, '请查一下');

  const pending = turn.hooks.requestApproval(READ_ONLY);
  await f.waitFor(() => f.manager.pendingApprovals(f.thread.id).length === 1);
  const id = f.manager.pendingApprovals(f.thread.id)[0]!.approvalId;
  f.manager.resolveApproval(id, { optionId: 'allow-once' });
  await pending;

  release.resolve(undefined);
  await updating;
  assert.equal(f.store.getThread(f.thread.id)!.permissionMode, 'full_access');
  turn.result.resolve({ stopReason: 'end_turn' });
});

test('a human follow-up turn without proactive=true never auto-resolves approvals', async t => {
  const f = await fixture(t);
  const turn = await f.start(false);
  const pending = turn.hooks.requestApproval(WRITE);
  await f.waitFor(() => f.manager.pendingApprovals(f.thread.id).length === 1);
  assert.equal(f.events('approval.request').at(-1)!.data.autoResolved, undefined);
  const id = f.manager.pendingApprovals(f.thread.id)[0]!.approvalId;
  f.manager.resolveApproval(id, { optionId: 'reject-once' });
  assert.deepEqual(await pending, { optionId: 'reject-once' });
  turn.result.resolve({ stopReason: 'end_turn' });
});
