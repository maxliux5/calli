import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpSession } from '../src/adapters/acp.js';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentSession,
  ApprovalDecision,
  TurnHooks,
  TurnInput,
  TurnResult,
  UserInputAnswer,
} from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test('AcpSession: only a prompted turn whose unfinished tools are all schedule timers qualifies', async () => {
  const promptResponse = deferred<any>();
  const peer = {
    request: (method: string) => method === 'session/prompt' ? promptResponse.promise : Promise.resolve({}),
    notify: () => {},
    close: () => {},
  };
  const session = new AcpSession('schedule-test', peer as any, { ask: [], auto_edit: [], full_access: [] }, []);
  let approvalDecision: Promise<ApprovalDecision> | null = null;
  const hooks: TurnHooks = {
    emit: () => {},
    requestApproval: () => approvalDecision ?? Promise.resolve({ optionId: 'allow' }),
    requestInput: async () => ({ cancelled: true }),
  };
  const prompt = session.prompt({ text: 'wait', images: [] }, hooks);
  await session.waitForSubmission();

  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'no unfinished tool yet');

  session.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 's1', title: 'Run schedule', name: 'schedule', status: 'in_progress' });
  assert.equal(session.isWaitingOnlyOnSchedule(), true);

  // A status-only update must not erase the name/title learned from tool_call.
  session.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 's1', status: 'in_progress' });
  assert.equal(session.isWaitingOnlyOnSchedule(), true, 'status-only update keeps schedule identity');

  session.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Run command', name: 'run_command', status: 'in_progress' });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'schedule plus a real command is not schedule-only');
  session.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
  assert.equal(session.isWaitingOnlyOnSchedule(), true);

  session.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 's1', status: 'completed' });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'completed schedule no longer blocks');

  session.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 's2', title: 'Run schedule', status: 'in_progress' });
  assert.equal(session.isWaitingOnlyOnSchedule(), true, 'title alone identifies the schedule tool');
  session.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 's2', status: 'failed' });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'failed schedule no longer blocks');

  session.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c2', title: 'Read file', name: 'read_file', status: 'in_progress' });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'an ordinary tool alone never qualifies');
  session.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'completed' });

  session.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 's3', title: 'Run schedule', name: 'schedule', status: 'in_progress' });
  const decision = deferred<ApprovalDecision>();
  approvalDecision = decision.promise;
  const permission = session.onPermission({ toolCall: { toolCallId: 's3', title: 'Run schedule' }, options: [] });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'a pending human approval blocks preemption');
  decision.resolve({ cancelled: true });
  await permission;
  assert.equal(session.isWaitingOnlyOnSchedule(), true);

  promptResponse.resolve({ stopReason: 'cancelled' });
  await prompt;
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'turn end clears active tools');
  session.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 's4', title: 'Run schedule', name: 'schedule', status: 'in_progress' });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'updates after the prompted turn are not tracked');
  await session.close();
});

type FakeMode = 'schedule' | 'normal' | 'approval' | 'question';

class FakeScheduleSession implements AgentSession {
  readonly agentSessionId = 'fake-schedule-session';
  readonly prompts: string[] = [];
  cancelCount = 0;
  waiting = false;
  private resolveFirst: ((result: TurnResult) => void) | null = null;

  constructor(private readonly mode: FakeMode) {}

  isWaitingOnlyOnSchedule(): boolean { return this.waiting; }

  async prompt(input: TurnInput, hooks: TurnHooks): Promise<TurnResult> {
    this.prompts.push(input.text);
    if (this.prompts.length > 1) return { stopReason: 'end_turn' };
    if (this.mode === 'approval') {
      this.waiting = true;
      const decision = await hooks.requestApproval({
        title: 'Allow command?',
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        toolCall: {},
      });
      return 'cancelled' in decision ? { stopReason: 'cancelled' } : { stopReason: 'end_turn' };
    }
    if (this.mode === 'question') {
      this.waiting = true;
      const answer: UserInputAnswer = await hooks.requestInput!({
        title: 'Choose',
        questions: [{ id: 'choice', question: 'Pick one', options: [{ value: 'a', label: 'A' }] }],
      });
      return 'cancelled' in answer ? { stopReason: 'cancelled' } : { stopReason: 'end_turn' };
    }
    this.waiting = this.mode === 'schedule';
    return new Promise<TurnResult>((resolve) => { this.resolveFirst = resolve; });
  }

  async cancel(): Promise<void> {
    this.cancelCount++;
    this.waiting = false;
    const resolve = this.resolveFirst;
    this.resolveFirst = null;
    resolve?.({ stopReason: 'cancelled' });
  }

  async close(): Promise<void> {
    this.resolveFirst?.({ stopReason: 'cancelled' });
    this.resolveFirst = null;
  }
}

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

async function setupManager(mode: FakeMode) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-schedule-unblock-'));
  const store = new Store(join(dir, 'data'));
  let session: FakeScheduleSession | null = null;
  const adapter: AgentAdapter = {
    id: 'fake',
    label: 'fake',
    capabilities: CAPS,
    available: async () => true,
    models: async () => [],
    start: async () => (session = new FakeScheduleSession(mode)),
    resumeCommand: () => 'fake --resume',
  };
  const manager = new ThreadManager(store, new Map([['fake', adapter]]), [dir], new AttachmentStore(dir));
  const thread = await manager.createThread({ agent: 'fake', cwd: dir, title: 'schedule unblock' });

  const firstTurn = async () => {
    await manager.startTurn(thread.id, { text: 'first wait', fromUser: true, queue: true });
    await waitFor(() => session?.prompts.length === 1);
  };
  const idle = () => waitFor(() => manager.getThread(thread.id)?.status !== 'running');
  const removeAndStop = async (queuedId?: string) => {
    if (queuedId) manager.removeQueued(thread.id, queuedId);
    if (manager.threadView(thread.id).status === 'running') await manager.cancelTurn(thread.id);
    await idle();
  };
  const close = async () => {
    await manager.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { manager, store, thread, session: () => session, firstTurn, idle, removeAndStop, close };
}

test('ThreadManager: a real user message cancels a schedule-only wait and starts immediately', async () => {
  const h = await setupManager('schedule');
  try {
    await h.firstTurn();
    const result = await h.manager.startTurn(h.thread.id, { text: 'do this now', fromUser: true, queue: true });
    assert.equal('queued' in result, false, `expected a started turn, got ${JSON.stringify(result)}`);
    await waitFor(() => h.session()!.prompts.length === 2);
    await h.idle();
    assert.equal(h.session()!.cancelCount, 1);
    assert.match(h.session()!.prompts[1], /do this now/);
    const turnId = 'turnId' in result ? result.turnId : '';
    assert.ok(h.store.listTurnEvents(h.thread.id, turnId).some(event => event.type === 'turn.started'));
  } finally {
    await h.removeAndStop();
    await h.close();
  }
});

test('ThreadManager: two quick sends cancel the schedule wait once and preserve both messages', async () => {
  const h = await setupManager('schedule');
  try {
    await h.firstTurn();
    const [first] = await Promise.all([
      h.manager.startTurn(h.thread.id, { text: 'second message', fromUser: true, queue: true }),
      h.manager.startTurn(h.thread.id, { text: 'third message', fromUser: true, queue: true }),
    ]);
    assert.equal('queued' in first, false, 'the first send takes over the schedule-only turn');
    await waitFor(() => h.session()!.prompts.length === 3);
    await h.idle();
    assert.equal(h.session()!.cancelCount, 1, 'the follow-up turn must not be cancelled again');
    assert.match(h.session()!.prompts[1], /second message/);
    assert.match(h.session()!.prompts[2], /third message/);
  } finally {
    await h.removeAndStop();
    await h.close();
  }
});

test('ThreadManager: a normal running tool turn keeps queueing user messages', async () => {
  const h = await setupManager('normal');
  let queuedId = '';
  try {
    await h.firstTurn();
    const result = await h.manager.startTurn(h.thread.id, { text: 'wait behind work', fromUser: true, queue: true });
    assert.equal('queued' in result, true);
    queuedId = 'queued' in result ? result.id : '';
    assert.equal(h.session()!.cancelCount, 0);
    assert.equal(h.session()!.prompts.length, 1);
  } finally {
    await h.removeAndStop(queuedId);
    await h.close();
  }
});

test('ThreadManager: scheduled, low-priority and channel wakes do not cancel a schedule-only wait', async () => {
  const h = await setupManager('schedule');
  const queuedIds: string[] = [];
  try {
    await h.firstTurn();
    const inputs = [
      { text: 'scheduled wake', scheduled: true },
      { text: 'low priority wake', fromUser: true, lowPriority: true },
      { text: 'worker report', channel: { kind: 'worker', count: 1 } },
    ] as const;
    for (const extra of inputs) {
      const result = await h.manager.startTurn(h.thread.id, { ...extra, queue: true });
      assert.equal('queued' in result, true, `${extra.text} must queue`);
      if ('queued' in result) queuedIds.push(result.id);
    }
    assert.equal(h.session()!.cancelCount, 0);
    assert.equal(h.session()!.prompts.length, 1);
  } finally {
    for (const id of queuedIds.reverse()) {
      try { h.manager.removeQueued(h.thread.id, id); } catch { /* already gone */ }
    }
    await h.removeAndStop();
    await h.close();
  }
});

test('ThreadManager: a pending approval keeps the user message queued and the approval untouched', async () => {
  const h = await setupManager('approval');
  let queuedId = '';
  try {
    await h.firstTurn();
    await waitFor(() => h.manager.pendingApprovals(h.thread.id).length === 1);
    const result = await h.manager.startTurn(h.thread.id, { text: 'answer me too', fromUser: true, queue: true });
    assert.equal('queued' in result, true);
    queuedId = 'queued' in result ? result.id : '';
    assert.equal(h.session()!.cancelCount, 0);
    assert.equal(h.manager.pendingApprovals(h.thread.id).length, 1, 'preemption must not resolve the approval');
  } finally {
    await h.removeAndStop(queuedId);
    await h.close();
  }
});

test('ThreadManager: a pending question keeps the user message queued and the question untouched', async () => {
  const h = await setupManager('question');
  let queuedId = '';
  try {
    await h.firstTurn();
    await waitFor(() => h.manager.pendingInputs(h.thread.id).length === 1);
    const result = await h.manager.startTurn(h.thread.id, { text: 'another message', fromUser: true, queue: true });
    assert.equal('queued' in result, true);
    queuedId = 'queued' in result ? result.id : '';
    assert.equal(h.session()!.cancelCount, 0);
    assert.equal(h.manager.pendingInputs(h.thread.id).length, 1, 'preemption must not cancel the question');
  } finally {
    await h.removeAndStop(queuedId);
    await h.close();
  }
});
