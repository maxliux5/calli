import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import type { AgentAdapter, AgentCapabilities, TurnResult } from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import { BorrowingService } from '../src/borrowing.js';
import { borrowingServer } from '../src/borrowing-server.js';
import { CoordinationManager, coordinationServer } from '../src/coordination.js';
import { createHttpServer, listenPrivate } from '../src/http.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import {
  classifySwarmError,
  defaultSwarmSettings,
  parseSwarmSettings,
  resolveSwarmTarget,
  type SwarmBatchView,
} from '../src/swarm-dispatcher.js';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const calliBin = join(here, '../bin/calli');
const CAPS: AgentCapabilities = {
  resume: true,
  approvals: true,
  permissionModes: ['ask', 'auto_edit'],
  defaultPermissionMode: 'ask',
  effortLevels: ['medium'],
  models: true,
  images: false,
  coordination: true,
};

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 8000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for condition');
}

async function setupHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'calli-swarm-'));
  const handlers = new Map<string, () => Promise<TurnResult> | TurnResult>();
  const calls = new Map<string, number>();
  let active = 0;
  let maxActive = 0;
  const adapter: AgentAdapter = {
    id: 'fake',
    label: 'fake',
    capabilities: CAPS,
    async available() { return true; },
    async models() { return [{ id: 'fast-worker-model', label: 'Fast worker', efforts: ['medium' as const] }]; },
    async start() {
      return {
        agentSessionId: `swarm-session-${Math.random()}`,
        async prompt(input, hooks) {
          const marker = /SWARM_TASK:([A-Z0-9_]+)/.exec(input.text)?.[1] ?? 'UNKNOWN';
          calls.set(marker, (calls.get(marker) ?? 0) + 1);
          const handler = handlers.get(marker);
          active++;
          maxActive = Math.max(maxActive, active);
          try {
            if (handler) return await handler();
            hooks.emit({ type: 'message.delta', data: { text: `done ${marker}` } });
            return { stopReason: 'end_turn' };
          } finally {
            active--;
          }
        },
        async cancel() {},
        async close() {},
      };
    },
    resumeCommand() { return 'fake --resume'; },
  };
  const adapters = new Map([['fake', adapter]]);
  const store = new Store(join(dir, 'data'));
  const manager = new ThreadManager(store, adapters, [dir], new AttachmentStore(dir));
  const toolsSock = join(dir, 'tools.sock');
  const borrowing = new BorrowingService(store, manager, adapters, join(dir, 'data'), toolsSock);
  const toolsIpc = borrowingServer(borrowing);
  await listenPrivate(toolsIpc, toolsSock);
  const coordSock = join(dir, 'coord.sock');
  const coordination = new CoordinationManager(store, manager, coordSock);
  const coordIpc = coordinationServer(coordination);
  await listenPrivate(coordIpc, coordSock);
  const server = createHttpServer({ manager, token: 'swarm-token', webDir: null, version: 'test' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      headers: { Authorization: 'Bearer swarm-token', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, json: () => response.json() as Promise<any> };
  };
  const runCli = async (args: string[], stdin?: string) => {
    const child = execFileAsync(process.execPath, [calliBin, ...args], {
      env: { ...process.env, ...borrowing.environment(ownerId) },
    });
    if (stdin !== undefined) {
      child.child.stdin?.write(stdin);
      child.child.stdin?.end();
    }
    try {
      const { stdout } = await child;
      return JSON.parse(stdout);
    } catch (error: any) {
      throw new Error(`${error.message}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`);
    }
  };
  let ownerId = '';
  const close = async () => {
    coordination.dispose();
    await borrowing.dispose();
    await manager.shutdown();
    server.closeAllConnections?.();
    toolsIpc.closeAllConnections?.();
    coordIpc.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => toolsIpc.close(() => resolve()));
    await new Promise<void>(resolve => coordIpc.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir, store, manager, req, runCli, handlers, calls,
    setOwner(id: string) { ownerId = id; },
    maxActive: () => maxActive,
    close,
  };
}

function task(id: string, mode: 'read' | 'write' = 'read') {
  return { tag: id, prompt: `SWARM_TASK:${id}`, mode };
}

function releaseTurn(handler: () => Promise<TurnResult> | TurnResult): void {
  // The handler returned by deferredTurn carries its release as a property in setup below.
  (handler as unknown as { release: () => void }).release();
}

function controlledTurn() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  const handler = () => promise.then(() => ({ stopReason: 'end_turn' as const }));
  (handler as unknown as { release: () => void }).release = release;
  return handler;
}

async function batchView(h: Awaited<ReturnType<typeof setupHarness>>, owner: string, id: string): Promise<SwarmBatchView> {
  return h.manager.swarm.get(owner, id);
}

test('swarm settings validation and role target resolution', () => {
  const defaults = defaultSwarmSettings();
  assert.deepEqual(defaults.circuitBreaker, { throttleOn429: true, haltOn403: true });
  assert.equal(defaults.maxConcurrentRead, 4);
  assert.equal(defaults.maxConcurrentWrite, 3);
  assert.equal(defaults.maxTasksPerBatch, 8);
  const valid = parseSwarmSettings({
    maxConcurrentRead: 8,
    maxConcurrentWrite: 4,
    maxTasksPerBatch: 12,
    tiers: { codeWorker: { agent: 'coder', model: 'code-model', effort: 'high' }, reviewer: { model: 'review-model' } },
    circuitBreaker: { throttleOn429: false, haltOn403: false },
  });
  assert.equal(valid.tiers.codeWorker?.model, 'code-model');
  assert.equal(valid.circuitBreaker.haltOn403, false);
  for (const bad of [
    { maxConcurrentRead: 0 }, { maxConcurrentRead: 9 }, { maxConcurrentRead: '2' },
    { maxConcurrentWrite: 5 }, { maxTasksPerBatch: 13 }, { enabled: 'true' },
    { tiers: { director: { model: 7 } } }, { circuitBreaker: { haltOn403: 'yes' } },
  ]) {
    assert.throws(() => parseSwarmSettings(bad), /must|invalid/);
  }
  const resolved = resolveSwarmTarget({ mode: 'write', tier: 'codeWorker', model: 'explicit-model' }, valid);
  assert.equal(resolved.agent, 'coder');
  assert.equal(resolved.model, 'explicit-model');
  assert.equal(resolved.effort, 'high');
  assert.equal(resolveSwarmTarget({ mode: 'read' }, valid).tier, 'readWorker');
  assert.equal(resolveSwarmTarget({ mode: 'write' }, valid).tier, 'codeWorker');
  assert.equal(classifySwarmError('HTTP 403 Forbidden'), '403');
  assert.equal(classifySwarmError('account banned'), '403');
  assert.equal(classifySwarmError('429 Too Many Requests'), '429');
  assert.equal(classifySwarmError('rate limit exceeded'), '429');
  assert.equal(classifySwarmError('other failure'), 'other');
});

test('swarm preflights available agents and preserves write-worktree overrides', async () => {
  const h = await setupHarness();
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'Swarm preflight root' });
    const realListAgents = h.manager.listAgents.bind(h.manager);
    const spawnInputs: Record<string, unknown>[] = [];
    h.manager.listAgents = async () => [
      { id: 'fake', label: 'fake', available: true, capabilities: CAPS },
      { id: 'fake-other', label: 'fake-other', available: true, capabilities: CAPS },
    ];
    h.manager.topicSupervision.spawn = async (_owner, input) => {
      spawnInputs.push(input);
      return { id: `stub-${spawnInputs.length}`, agent: input.agent ?? null };
    };

    const created = await h.req('POST', `/api/threads/${main.id}/related/swarm`, {
      tasks: [task('WRITE_DEFAULT', 'write'), { ...task('WRITE_NO_WORKTREE', 'write'), worktree: false }],
    });
    assert.equal(created.status, 200);
    assert.deepEqual(spawnInputs.map(input => input.worktree), [true, false]);
    assert.deepEqual(spawnInputs.map(input => input.agent), ['fake', 'fake'], 'falls back to the available topic agent');

    h.manager.listAgents = async () => [];
    const batchesBefore = h.manager.swarm.list(main.id).batches.length;
    const noAgent = await h.req('POST', `/api/threads/${main.id}/related/swarm`, { tasks: [task('NO_AGENT')] });
    assert.equal(noAgent.status, 400);
    assert.match(String((await noAgent.json()).error), /no available agent/);
    assert.equal(h.manager.swarm.list(main.id).batches.length, batchesBefore, 'rejected before creating a batch');
    assert.equal(spawnInputs.length, 2);

    h.manager.listAgents = realListAgents;
    const unknownAgent = await h.req('POST', `/api/threads/${main.id}/related/swarm`, {
      tasks: [{ ...task('UNKNOWN_AGENT'), agent: 'missing-agent' }],
    });
    assert.equal(unknownAgent.status, 400);
    assert.match(String((await unknownAgent.json()).error), /not available/);
  } finally {
    await h.close();
  }
});

test('swarm branch quota is atomic across concurrent spawns and releases reservations', async () => {
  const h = await setupHarness();
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'Swarm quota root' });
    const spawnExisting = async (index: number) => {
      const child = await h.manager.forkThread(main.id, {
        grouped: true, lightweight: true, supervised: true, forkKind: 'fork', forkTag: `running-${index}`, agent: 'fake',
      });
      h.store.updateThread(child.id, { status: 'running' });
      return child.id;
    };
    for (let i = 0; i < 11; i++) await spawnExisting(i);

    // A failed spawn must return its reservation before the concurrent admission test.
    const originalFork = h.manager.forkThread.bind(h.manager);
    h.manager.forkThread = async () => { throw new Error('injected fork failure'); };
    await assert.rejects(
      h.manager.topicSupervision.spawn(main.id, { text: 'reservation failure', agent: 'fake', swarm: true }),
      /injected fork failure/,
    );
    h.manager.forkThread = originalFork;
    assert.equal((h.manager.topicSupervision as unknown as { reservedBranchSlots: Map<string, number> }).reservedBranchSlots.has(main.id), false);

    const originalPreferences = h.manager.draftModelPreferences.bind(h.manager);
    let releasePreferences!: () => void;
    const preferencesGate = new Promise<void>(resolve => { releasePreferences = resolve; });
    h.manager.draftModelPreferences = async () => {
      await preferencesGate;
      return originalPreferences();
    };
    const attempts = Array.from({ length: 12 }, (_, index) =>
      h.manager.topicSupervision.spawn(main.id, { text: `QUOTA_${index}`, agent: 'fake', swarm: true })
        .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error })));
    releasePreferences();
    const results = await Promise.all(attempts);
    const accepted = results.filter(result => result.ok);
    const rejected = results.filter(result => !result.ok);
    assert.equal(accepted.length, 1, `accepted ${accepted.length} of 12`);
    assert.equal(rejected.length, 11);
    for (const result of rejected) {
      assert.equal((result.error as { status?: number }).status, 409);
    }

    h.manager.draftModelPreferences = originalPreferences;
    const winnerId = String((accepted[0].value as { id: unknown }).id);
    await waitFor(() => {
      const ended = h.store.listEventsOfType(winnerId, 'turn.done').length
        + h.store.listEventsOfType(winnerId, 'turn.error').length;
      return ended > 0 && h.store.getThread(winnerId)?.status === 'idle';
    });

    // The successful spawn also released its slot; finished swarm branches do not consume quota.
    const afterCompletion = await h.manager.topicSupervision.spawn(main.id, {
      text: 'QUOTA_AFTER_RELEASE', agent: 'fake', swarm: true,
    });
    const afterId = String(afterCompletion.id);
    await waitFor(() => {
      const ended = h.store.listEventsOfType(afterId, 'turn.done').length
        + h.store.listEventsOfType(afterId, 'turn.error').length;
      return ended > 0 && h.store.getThread(afterId)?.status === 'idle';
    });
  } finally {
    await h.close();
  }
});

test('swarm HTTP gates, queue release, breakers, role propagation, and CLI', async () => {
  const h = await setupHarness();
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'Swarm root' });
    h.setOwner(main.id);
    const settingsPath = '/api/settings/swarm';
    assert.equal((await h.req('GET', settingsPath)).status, 200);
    const saved = await h.req('PUT', settingsPath, {
      maxConcurrentRead: 2,
      maxConcurrentWrite: 1,
      maxTasksPerBatch: 4,
      tiers: { readWorker: { agent: 'fake', model: 'fast-worker-model', effort: 'medium' } },
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).tiers.readWorker.model, 'fast-worker-model');
    for (const bad of [{ maxConcurrentRead: 9 }, { maxConcurrentWrite: 0 }, { maxTasksPerBatch: 99 }, { circuitBreaker: { haltOn403: 1 } }]) {
      assert.equal((await h.req('PUT', settingsPath, bad)).status, 400);
    }

    // Zero nesting is 409, and the batch-size gate rejects before any worker is created.
    const child = await h.manager.forkThread(main.id, {
      grouped: true, lightweight: true, supervised: true, forkKind: 'fork', forkTag: 'worker', agent: 'fake',
    });
    const nested = await h.req('POST', `/api/threads/${child.id}/related/swarm`, { tasks: [task('NESTED')] });
    assert.equal(nested.status, 409);
    const manualChild = await h.manager.forkThread(main.id, {
      grouped: true, lightweight: true, supervised: false, forkKind: 'fork', forkTag: 'manual-worker', agent: 'fake',
    });
    const manualNested = await h.req('POST', `/api/threads/${manualChild.id}/related/swarm`, { tasks: [task('MANUAL_NESTED')] });
    assert.equal(manualNested.status, 409, 'a supervised:false manual fork is still a topic child');
    const oversized = await h.req('POST', `/api/threads/${main.id}/related/swarm`, {
      tasks: [task('A'), task('B'), task('C'), task('D'), task('E')],
    });
    assert.equal(oversized.status, 400);
    const inflatedPrompt = await h.req('POST', `/api/threads/${main.id}/related/swarm`, {
      goal: 'g'.repeat(4000),
      tasks: [{ ...task('TOO_LONG'), prompt: 'p'.repeat(15_000), doneWhen: 'd'.repeat(1000) }],
    });
    assert.equal(inflatedPrompt.status, 400);
    assert.match(String((await inflatedPrompt.json()).error ?? ''), /after goal|16000/);
    assert.equal(h.calls.get('TOO_LONG'), undefined);

    // Four gated tasks on two read slots: completion automatically fills a queued slot.
    const gates = new Map(['A', 'B', 'C', 'D'].map(id => [id, controlledTurn()]));
    for (const [id, handler] of gates) h.handlers.set(id, handler);
    const created = await h.req('POST', `/api/threads/${main.id}/related/swarm`, {
      goal: 'Verify the swarm',
      tasks: ['A', 'B', 'C', 'D'].map(id => ({ ...task(id), doneWhen: `evidence ${id}` })),
    });
    assert.equal(created.status, 200);
    const first = await created.json();
    assert.match(first.id, /^swarm-/);
    await waitFor(async () => {
      const view = await batchView(h, main.id, first.id);
      const failure = view.tasks.find(item => item.status === 'failed');
      if (failure) throw new Error(JSON.stringify(view));
      return view.running === 2;
    });
    assert.equal((await batchView(h, main.id, first.id)).queued, 2);
    const firstView = await batchView(h, main.id, first.id);
    assert.equal(firstView.tasks[0].target.model, 'fast-worker-model');
    const startedPrompt = String(h.store.listEventsOfType(firstView.tasks[0].threadId!, 'turn.started').at(-1)!.data.text);
    assert.match(startedPrompt, /Overall goal:\nVerify the swarm/);
    assert.match(startedPrompt, /Do not spawn or supervise child branches/);
    assert.match(startedPrompt, /\[进度\] 待验收：\.\.\./);
    releaseTurn(gates.get('A')!);
    await waitFor(async () => (await batchView(h, main.id, first.id)).tasks.find(t => t.tag === 'C')?.status === 'running');
    assert.equal((await batchView(h, main.id, first.id)).queued, 1);
    for (const id of ['B', 'C', 'D']) releaseTurn(gates.get(id)!);
    await waitFor(async () => (await batchView(h, main.id, first.id)).completed === 4);
    assert.ok(h.maxActive() <= 2, `max active was ${h.maxActive()}`);
    assert.ok(h.maxActive() >= 2, `max active was ${h.maxActive()}`);

    // 403 halts queued work and records the exact branch; reset releases only the queue.
    assert.equal((await h.req('PUT', settingsPath, { maxConcurrentRead: 1 })).status, 200);
    h.handlers.set('FORBID', () => ({ stopReason: 'error', error: '403 Access denied for this account' }));
    const halted = await h.req('POST', `/api/threads/${main.id}/related/swarm`, {
      tasks: [task('FORBID'), task('AFTER_403_A'), task('AFTER_403_B')],
    });
    const haltedBatch = await halted.json();
    await waitFor(async () => (await batchView(h, main.id, haltedBatch.id)).breakerState === 'halted');
    const haltedView = await batchView(h, main.id, haltedBatch.id);
    assert.equal(haltedView.queued, 2);
    assert.equal(haltedView.error.kind, '403');
    assert.match(haltedView.error.message, /Access denied/);
    assert.ok(haltedView.error.threadId, 'trigger branch id is required');
    assert.equal(h.calls.get('AFTER_403_A'), undefined);
    const reset = await h.req('POST', `/api/threads/${main.id}/related/swarm/${haltedBatch.id}/reset-breaker`, {});
    assert.equal(reset.status, 200);
    await waitFor(async () => (await batchView(h, main.id, haltedBatch.id)).completed === 3);
    assert.equal((await batchView(h, main.id, haltedBatch.id)).breakerState, 'closed');
    assert.equal(h.calls.get('FORBID'), 1, 'failed task is not retried by reset');

    // CLI cancel parses batch id and only cancels queued tasks.
    h.handlers.set('FORBID_CLI', () => ({ stopReason: 'error', error: 'account banned' }));
    const cliHalted = await h.req('POST', `/api/threads/${main.id}/related/swarm`, {
      tasks: [task('FORBID_CLI'), task('CANCEL_A'), task('CANCEL_B')],
    });
    const cliBatch = await cliHalted.json();
    await waitFor(async () => (await batchView(h, main.id, cliBatch.id)).breakerState === 'halted');
    const cancelled = await h.runCli(['related', 'swarm', 'cancel', cliBatch.id]);
    assert.equal(cancelled.id, cliBatch.id);
    assert.equal(cancelled.queued, 0);
    assert.equal(cancelled.counts.cancelled, 2);
    const status = await h.runCli(['related', 'swarm', 'status']);
    assert.ok(status.batches.some((batch: SwarmBatchView) => batch.id === cliBatch.id));
    const resetCli = await h.runCli(['related', 'swarm', 'reset', cliBatch.id]);
    assert.equal(resetCli.breakerState, 'closed');

    // A 429 drops this batch to one active task after the short backoff.
    assert.equal((await h.req('PUT', settingsPath, { maxConcurrentRead: 2 })).status, 200);
    (h.manager.swarm as unknown as { throttleBackoffMs: number }).throttleBackoffMs = 30;
    h.handlers.set('RATE_A', () => ({ stopReason: 'error', error: '429 rate limit' }));
    h.handlers.set('RATE_B', () => ({ stopReason: 'error', error: '429 too many requests' }));
    const rateC = controlledTurn();
    const rateD = controlledTurn();
    h.handlers.set('RATE_C', rateC);
    h.handlers.set('RATE_D', rateD);
    const limited = await h.req('POST', `/api/threads/${main.id}/related/swarm`, {
      tasks: [task('RATE_A'), task('RATE_B'), task('RATE_C'), task('RATE_D')],
    });
    const limitedBatch = await limited.json();
    await waitFor(async () => (await batchView(h, main.id, limitedBatch.id)).breakerState === 'throttled');
    await waitFor(async () => (await batchView(h, main.id, limitedBatch.id)).tasks.find(t => t.tag === 'RATE_C')?.status === 'running');
    const throttledView = await batchView(h, main.id, limitedBatch.id);
    assert.equal(throttledView.queued, 1);
    assert.equal(throttledView.running, 1);
    const rateA = throttledView.tasks.find(t => t.tag === 'RATE_A')!;
    assert.ok(rateA.threadId);
    await waitFor(() => {
      const manager = h.manager as unknown as { settlingHandovers: Set<Promise<unknown>> };
      return h.store.getThread(rateA.threadId!)?.status === 'error' && manager.settlingHandovers.size === 0;
    });
    const rateAStarts = h.store.listEventsOfType(rateA.threadId, 'turn.started');
    assert.equal(rateAStarts.length, 1);
    assert.equal(rateAStarts[0].data.swarm, true);
    assert.equal(h.manager.autoRetry.view(rateA.threadId), null, 'swarm 429 belongs to the batch breaker, not ordinary auto-retry');
    await h.manager.autoRetry.check();
    assert.equal(h.store.listEventsOfType(rateA.threadId, 'turn.started').length, 1);
    releaseTurn(rateC);
    await waitFor(async () => (await batchView(h, main.id, limitedBatch.id)).tasks.find(t => t.tag === 'RATE_D')?.status === 'running');
    assert.equal((await batchView(h, main.id, limitedBatch.id)).breakerState, 'throttled');
    releaseTurn(rateD);
    await waitFor(async () => (await batchView(h, main.id, limitedBatch.id)).completed === 4);

    // Real CLI spec input and status output include the batch and resolved role targets.
    const cliCreated = await h.runCli(
      ['related', 'swarm', '--spec', '-'],
      JSON.stringify({ op: 'related.spawn', goal: 'CLI goal', tasks: [task('CLI_OK')] }),
    );
    assert.match(cliCreated.id, /^swarm-/);
    assert.equal(cliCreated.tasks[0].target.model, 'fast-worker-model');
    await waitFor(async () => (await batchView(h, main.id, cliCreated.id)).completed === 1);
    await assert.rejects(h.runCli(['related', 'swarm', '--unknown']), /Use calli related swarm/);
  } finally {
    await h.close();
  }
});
