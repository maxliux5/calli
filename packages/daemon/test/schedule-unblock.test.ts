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

test('AcpSession: schedule title guards, terminal ids and elicitation pending state stay strict', async () => {
  const promptResponse = deferred<any>();
  const peer = {
    request: (method: string) => method === 'session/prompt' ? promptResponse.promise : Promise.resolve({}),
    notify: () => {},
    close: () => {},
  };
  const session = new AcpSession('schedule-test-2', peer as any, { ask: [], auto_edit: [], full_access: [] }, []);
  let inputDecision: Promise<UserInputAnswer> | null = null;
  const hooks: TurnHooks = {
    emit: () => {},
    requestApproval: async () => ({ cancelled: true }),
    requestInput: () => inputDecision ?? Promise.resolve({ cancelled: true }),
  };
  const prompt = session.prompt({ text: 'wait', images: [] }, hooks);
  await session.waitForSubmission();

  session.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'cmd1', name: 'run_command', title: 'Run schedule', kind: 'execute', status: 'in_progress' });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'explicit run_command must not be treated as a schedule timer');
  session.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd1', status: 'completed' });
  session.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'cmd2', title: 'Run schedule', kind: 'execute', status: 'in_progress' });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'an execute-kind command without a raw name is still not a timer');
  session.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd2', status: 'completed' });

  session.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 's1', title: 'Run schedule', status: 'in_progress' });
  assert.equal(session.isWaitingOnlyOnSchedule(), true, 'generic title-only schedule remains recognizable');
  session.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 's1', status: 'cancelled' });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'cancelled is terminal');
  session.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 's1' });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'a late status-less update cannot revive a terminal tool');
  session.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'unknown', title: 'Run schedule' });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'an unknown quiet update cannot activate a tool');

  session.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 's2', name: 'schedule', status: 'in_progress' });
  assert.equal(session.isWaitingOnlyOnSchedule(), true);
  const answer = deferred<UserInputAnswer>();
  inputDecision = answer.promise;
  const elicitation = session.onElicitation({
    toolCallId: 's2',
    mode: 'form',
    message: 'Need an answer',
    requestedSchema: { type: 'object', properties: { choice: { type: 'string', title: 'Choice' } }, required: ['choice'] },
  });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'a pending question blocks preemption');
  answer.resolve({ answers: { choice: ['a'] } });
  await elicitation;
  assert.equal(session.isWaitingOnlyOnSchedule(), true);

  promptResponse.resolve({ stopReason: 'cancelled' });
  await prompt;

  session.setSessionHooks({
    turnStarted: () => ({ emit: () => {}, requestApproval: async () => ({ cancelled: true }) }),
    turnFinished: () => {},
  });
  session.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'bg1', name: 'schedule', status: 'in_progress' });
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'autonomous background work is never a prompted schedule wait');
  await session.close();
});

test('AcpSession: an old permission resolving in a new turn cannot clear the new pending guard', async () => {
  const responses: Array<ReturnType<typeof deferred<any>>> = [];
  const peer = {
    request: () => {
      const response = deferred<any>();
      responses.push(response);
      return response.promise;
    },
    notify: () => {},
    close: () => {},
  };
  const session = new AcpSession('schedule-test-3', peer as any, { ask: [], auto_edit: [], full_access: [] }, []);
  const firstDecision = deferred<ApprovalDecision>();
  const firstPrompt = session.prompt({ text: 'first', images: [] }, {
    emit: () => {}, requestApproval: () => firstDecision.promise,
  });
  await session.waitForSubmission();
  const oldPermission = session.onPermission({ toolCall: { toolCallId: 'old' }, options: [] });

  responses[0].resolve({ stopReason: 'cancelled' });
  await firstPrompt;

  const secondDecision = deferred<ApprovalDecision>();
  const secondPrompt = session.prompt({ text: 'second', images: [] }, {
    emit: () => {}, requestApproval: () => secondDecision.promise,
  });
  await session.waitForSubmission();
  session.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 's-new', name: 'schedule', status: 'in_progress' });
  const newPermission = session.onPermission({ toolCall: { toolCallId: 'new' }, options: [] });
  assert.equal(session.isWaitingOnlyOnSchedule(), false);

  firstDecision.resolve({ cancelled: true });
  await oldPermission;
  assert.equal(session.isWaitingOnlyOnSchedule(), false, 'the old turn finally must not decrement the new turn count');

  secondDecision.resolve({ cancelled: true });
  await newPermission;
  assert.equal(session.isWaitingOnlyOnSchedule(), true);
  responses[1].resolve({ stopReason: 'cancelled' });
  await secondPrompt;
  await session.close();
});

type FakeMode = 'schedule' | 'normal' | 'approval' | 'question';

class FakeScheduleSession implements AgentSession {
  readonly agentSessionId = 'fake-schedule-session';
  readonly prompts: string[] = [];
  cancelCount = 0;
  waiting = false;
  cancelStuck = false;
  blockFollowups = false;
  private resolveFirst: ((result: TurnResult) => void) | null = null;
  private resolveFollowup: ((result: TurnResult) => void) | null = null;

  constructor(private readonly mode: FakeMode) {}

  isWaitingOnlyOnSchedule(): boolean { return this.waiting; }

  async prompt(input: TurnInput, hooks: TurnHooks): Promise<TurnResult> {
    this.prompts.push(input.text);
    if (this.prompts.length > 1) {
      if (!this.blockFollowups) return { stopReason: 'end_turn' };
      return new Promise<TurnResult>((resolve) => { this.resolveFollowup = resolve; });
    }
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
    if (this.cancelStuck) return;
    this.waiting = false;
    this.finishFirst('cancelled');
  }

  finishFirst(stopReason: 'cancelled' | 'end_turn' = 'cancelled'): void {
    const resolve = this.resolveFirst;
    this.resolveFirst = null;
    resolve?.({ stopReason });
  }

  finishFollowup(): void {
    const resolve = this.resolveFollowup;
    this.resolveFollowup = null;
    resolve?.({ stopReason: 'end_turn' });
  }

  async close(): Promise<void> {
    this.finishFirst('cancelled');
    this.resolveFollowup?.({ stopReason: 'cancelled' });
    this.resolveFollowup = null;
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
    start: async () => {
      if (!session) session = new FakeScheduleSession(mode);
      return session;
    },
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

test('P0: refreshAfterTurn session drop cannot let the old finally overwrite turn 2 status', async () => {
  const h = await setupManager('schedule');
  const manager = h.manager as any;
  const dropEntered = deferred<void>();
  let releaseDrop!: () => void;
  const dropGate = new Promise<void>((resolve) => { releaseDrop = resolve; });
  let dropBlocked = false;
  const originalDrop = manager.dropSession.bind(h.manager);
  manager.dropSession = async (id: string, reason: string) => {
    if (!dropBlocked && reason === 'model_changed') {
      dropBlocked = true;
      dropEntered.resolve();
      await dropGate;
    }
    return originalDrop(id, reason);
  };
  try {
    await h.firstTurn();
    h.session()!.blockFollowups = true;
    manager.refreshAfterTurn.set(h.thread.id, 'model_changed');

    const send = h.manager.startTurn(h.thread.id, { text: 'start after drop', fromUser: true, queue: true });
    await dropEntered.promise;
    // An unrelated update during drop used to satisfy the old event-based waiter immediately.
    manager.emitThreadEvent(h.thread.id, null, 'thread.updated', {});
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(h.session()!.prompts.length, 1, 'turn 2 must wait for the old status write and handover settlement');

    releaseDrop();
    const result = await send;
    assert.equal('queued' in result, false);
    await waitFor(() => h.session()!.prompts.length === 2);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(h.manager.getThread(h.thread.id)?.status, 'running', 'the old idle write must not clobber turn 2');

    h.session()!.finishFollowup();
    await h.idle();
  } finally {
    releaseDrop();
    h.session()?.finishFollowup();
    h.session()?.finishFirst();
    await h.removeAndStop();
    await h.close();
  }
});

test('P1: queued automated work does not stand between a real user and the newly free turn', async () => {
  const h = await setupManager('schedule');
  const queuedIds: string[] = [];
  try {
    await h.firstTurn();
    for (const input of [
      { text: 'scheduled automatic', scheduled: true },
      { text: 'worker automatic', channel: { kind: 'worker', count: 1 } },
    ] as const) {
      const result = await h.manager.startTurn(h.thread.id, { ...input, queue: true });
      assert.equal('queued' in result, true);
      if ('queued' in result) queuedIds.push(result.id);
    }

    const result = await h.manager.startTurn(h.thread.id, { text: 'user jumps queue', fromUser: true, queue: true });
    assert.equal('queued' in result, false, `user should start directly, got ${JSON.stringify(result)}`);
    await waitFor(() => h.session()!.prompts.length === 4);
    await h.idle();
    assert.match(h.session()!.prompts[1], /user jumps queue/);
    assert.match(h.session()!.prompts[2], /scheduled automatic/);
    assert.match(h.session()!.prompts[3], /worker automatic/);
  } finally {
    for (const id of queuedIds.reverse()) {
      try { h.manager.removeQueued(h.thread.id, id); } catch { /* already dispatched */ }
    }
    h.session()?.finishFollowup();
    await h.removeAndStop();
    await h.close();
  }
});

test('P1: queue omitted with an earlier human message returns 409 before cancelling the schedule wait', async () => {
  const h = await setupManager('schedule');
  let queuedId = '';
  try {
    await h.firstTurn();
    h.session()!.waiting = false;
    const earlier = await h.manager.startTurn(h.thread.id, { text: 'earlier human', fromUser: true, queue: true });
    assert.equal('queued' in earlier, true);
    queuedId = 'queued' in earlier ? earlier.id : '';
    h.session()!.waiting = true;

    await assert.rejects(
      h.manager.startTurn(h.thread.id, { text: 'no queue flag', fromUser: true }),
      (error: any) => error?.status === 409,
    );
    assert.equal(h.session()!.cancelCount, 0, 'a message that will 409 must not stop the running turn');
  } finally {
    await h.removeAndStop(queuedId);
    await h.close();
  }
});

test('P1: invalid attachments are rejected before cancelling the schedule wait', async () => {
  const h = await setupManager('schedule');
  try {
    await h.firstTurn();
    const images = Array.from({ length: 7 }, () => ({ data: '', mimeType: 'image/png' }));
    await assert.rejects(
      h.manager.startTurn(h.thread.id, { text: 'too many images', fromUser: true, queue: true, images }),
      /at most 6 images/,
    );
    assert.equal(h.session()!.cancelCount, 0);
    assert.equal(h.session()!.prompts.length, 1);

    const oneImage = [{
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX2kAAAAASUVORK5CYII=',
      mimeType: 'image/png',
    }];
    await assert.rejects(
      h.manager.startTurn(h.thread.id, { text: 'unsupported image', fromUser: true, queue: true, images: oneImage }),
      /does not accept images/,
    );
    assert.equal(h.session()!.cancelCount, 0, 'an image the agent cannot read is also rejected before cancellation');
  } finally {
    await h.removeAndStop();
    await h.close();
  }
});

test('P1: cancelRequested guard prevents a second message from cancelling and waiting again', async () => {
  const h = await setupManager('schedule');
  (h.manager as any).schedulePreemptTimeoutMs = 120;
  const queuedIds: string[] = [];
  try {
    await h.firstTurn();
    h.session()!.cancelStuck = true;

    const first = await h.manager.startTurn(h.thread.id, { text: 'first takeover', fromUser: true, queue: true });
    assert.equal('queued' in first, true, 'a stuck cancellation falls back to the queue after the timeout');
    if ('queued' in first) queuedIds.push(first.id);
    assert.equal(h.session()!.cancelCount, 1);

    const started = Date.now();
    const second = await h.manager.startTurn(h.thread.id, { text: 'second takeover', fromUser: true, queue: true });
    assert.equal('queued' in second, true);
    assert.ok(Date.now() - started < 1000, 'second send must not wait another cancellation timeout');
    if ('queued' in second) queuedIds.push(second.id);
    assert.equal(h.session()!.cancelCount, 1, 'second send must not call cancel again');
  } finally {
    for (const id of queuedIds.reverse()) {
      try { h.manager.removeQueued(h.thread.id, id); } catch { /* already gone */ }
    }
    h.session()!.finishFirst();
    await h.removeAndStop();
    await h.close();
  }
});

test('P1: authenticated external human (Feishu) can unblock, while a channel signal cannot', async () => {
  const h = await setupManager('schedule');
  let queuedId = '';
  try {
    await h.firstTurn();
    const channel = await h.manager.startTurn(h.thread.id, {
      text: 'lark channel signal', human: true, channel: { kind: 'lark', count: 1 }, queue: true,
    });
    assert.equal('queued' in channel, true);
    queuedId = 'queued' in channel ? channel.id : '';
    h.manager.removeQueued(h.thread.id, queuedId);

    const result = await h.manager.startTurn(h.thread.id, { text: 'real Feishu human reply', human: true, queue: true });
    assert.equal('queued' in result, false, `human:true without channel should preempt, got ${JSON.stringify(result)}`);
    await waitFor(() => h.session()!.prompts.length === 2);
    await h.idle();
    assert.equal(h.session()!.cancelCount, 1);
    assert.match(h.session()!.prompts[1], /real Feishu human reply/);
  } finally {
    await h.removeAndStop();
    await h.close();
  }
});
