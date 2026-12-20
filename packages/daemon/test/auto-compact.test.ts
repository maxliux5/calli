import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { AttachmentStore } from '../src/attachments.js';
import { ThreadManager } from '../src/threads.js';
import { createHttpServer } from '../src/http.js';
import type { AgentAdapter, AgentSession, TurnHooks, TurnResult } from '../src/adapters/types.js';
import {
  AutoCompactGovernor,
  AUTO_COMPACT_TIMEOUT_MS,
  COMPACTION_FAILURE_COOLDOWN_MS,
  COMPACTION_LOOP_REASON,
  DEFAULT_COMPACTION_SETTINGS,
  decideCompaction,
  effectiveCompactionLimit,
  parseCompactionSettings,
  readCompactionSettings,
  type CompactionDecisionInput,
  type CompactionRunResult,
  type CompactionSettings,
} from '../src/auto-compact.js';

class MemorySettings {
  values = new Map<string, unknown>();
  hubSetting<T>(key: string, fallback: T): T {
    return this.values.has(key) ? this.values.get(key) as T : fallback;
  }
  saveHubSetting(key: string, value: unknown): void { this.values.set(key, value); }
}

const minute = 60_000;
const now = Date.parse('2026-12-17T12:00:00.000Z');
const context = (tokens: number | null, window: number | null = 1_000_000) => ({ seq: 1, at: new Date(now).toISOString(), tokens, window, source: 'context' as const });

function decisionInput(patch: Partial<CompactionDecisionInput> = {}): CompactionDecisionInput {
  return {
    now,
    settings: { ...DEFAULT_COMPACTION_SETTINGS },
    supportsCompact: true,
    busy: false,
    slashCommand: false,
    human: false,
    isMainOrLead: false,
    circuitOpen: false,
    lastHumanAt: now - 31 * minute,
    context: context(300_000),
    ...patch,
  };
}

const runResult = (patch: Partial<CompactionRunResult> = {}): CompactionRunResult => ({
  trigger: 'idle-unattended', outcome: 'completed', beforeTokens: 500_000,
  afterTokens: 100_000, contextWindow: 1_000_000, targetTokens: 300_000, ...patch,
});

test('compaction settings default safely and reject invalid values with HTTP 400', () => {
  const memory = new MemorySettings();
  const governor = new AutoCompactGovernor(memory, () => now);
  assert.deepEqual(governor.settings(), DEFAULT_COMPACTION_SETTINGS);
  assert.deepEqual(readCompactionSettings({ enabled: 'yes', idleMinutes: 0 }), DEFAULT_COMPACTION_SETTINGS);

  const saved = governor.saveSettings({ mainSoftWindowTokens: 0, idleMinutes: 1, idleTokens: 50_000 });
  assert.equal(saved.mainSoftWindowTokens, 0);
  assert.equal(saved.idleMinutes, 1);
  assert.equal(saved.idleTokens, 50_000);
  assert.deepEqual(governor.saveSettings({ mainSoftWindowTokens: 10_000_000, idleMinutes: 1_440, idleTokens: 10_000_000 }), {
    ...DEFAULT_COMPACTION_SETTINGS, mainSoftWindowTokens: 10_000_000, idleMinutes: 1_440, idleTokens: 10_000_000,
  });

  const invalid: unknown[] = [
    null, [], { enabled: 'true' }, { mainSoftWindowTokens: 99_999 }, { mainSoftWindowTokens: 10_000_001 },
    { mainSoftWindowTokens: 1.5 }, { idleMinutes: 0 }, { idleMinutes: 1_441 }, { idleTokens: 49_999 },
    { idleTokens: 10_000_001 },
  ];
  for (const input of invalid) {
    assert.throws(() => parseCompactionSettings(input, DEFAULT_COMPACTION_SETTINGS), (error: unknown) => {
      assert.equal((error as { status?: number }).status, 400);
      return true;
    }, String(input));
  }
});

test('idle compaction needs both limits, an unattended message and a known human timestamp', () => {
  assert.equal(decideCompaction(decisionInput())?.trigger, 'idle-unattended');
  assert.equal(decideCompaction(decisionInput({ lastHumanAt: now - 29 * minute })), null, '29 minutes is not idle');
  assert.equal(decideCompaction(decisionInput({ context: context(299_999) })), null, 'token threshold is inclusive');
  assert.equal(decideCompaction(decisionInput({ context: context(null) })), null, 'unknown context never triggers');
  assert.equal(decideCompaction(decisionInput({ context: null })), null);
  assert.equal(decideCompaction(decisionInput({ lastHumanAt: null })), null, 'unknown idle start stays conservative');
  assert.equal(decideCompaction(decisionInput({ human: true })), null, 'a person speaking is not unattended delivery');
  assert.equal(decideCompaction(decisionInput({ supportsCompact: false })), null);
  assert.equal(decideCompaction(decisionInput({ busy: true })), null);
  assert.equal(decideCompaction(decisionInput({ slashCommand: true })), null);
  assert.equal(decideCompaction(decisionInput({ circuitOpen: true })), null);
  assert.equal(decideCompaction(decisionInput({ settings: { ...DEFAULT_COMPACTION_SETTINGS, enabled: false } })), null);
});

test('soft cap applies only to main/lead conversations; ordinary child threads are untouched', () => {
  const recentHuman = { human: true, lastHumanAt: now, context: context(400_000) };
  assert.equal(decideCompaction(decisionInput({ ...recentHuman, isMainOrLead: true }))?.trigger, 'main-soft-limit');
  assert.equal(decideCompaction(decisionInput({ ...recentHuman, isMainOrLead: false })), null);
  assert.equal(decideCompaction(decisionInput({
    ...recentHuman, isMainOrLead: true,
    settings: { ...DEFAULT_COMPACTION_SETTINGS, mainSoftWindowTokens: 0 },
  })), null);
  assert.equal(decideCompaction(decisionInput({ ...recentHuman, isMainOrLead: true, context: context(399_999) })), null);

  const both = decideCompaction(decisionInput({ isMainOrLead: true, context: context(500_000) }));
  assert.equal(both?.trigger, 'idle-unattended', 'idle delivery uses its lower threshold first');
});

test('two consecutive ineffective compactions open the circuit; one effective run clears the streak', () => {
  const governor = new AutoCompactGovernor(new MemorySettings(), () => now);
  const thread = 't';
  const limit = effectiveCompactionLimit(400_000, 1_000_000);
  assert.equal(limit, 400_000);
  assert.equal(effectiveCompactionLimit(400_000, 200_000), 200_000);

  let state = governor.recordResult(thread, runResult({ targetTokens: 400_000, afterTokens: 360_000, beforeSeq: 10 }));
  assert.equal(state.ineffectiveStreak, 1);
  assert.equal(state.circuitOpen, false);
  assert.equal(state.cooldownUntil, now + COMPACTION_FAILURE_COOLDOWN_MS);
  assert.equal(state.lastCompactedSeq, 10);
  state = governor.recordResult(thread, runResult({ targetTokens: 400_000, afterTokens: 390_000, beforeSeq: 11 }));
  assert.equal(state.ineffectiveStreak, 2);
  assert.equal(state.circuitOpen, true);
  assert.equal(state.reasonCode, COMPACTION_LOOP_REASON);
  assert.equal(state.lastCompactedSeq, 11);
  assert.equal(decideCompaction(decisionInput({ circuitOpen: governor.status(thread).circuitOpen })), null);

  governor.resetManual(thread);
  assert.equal(governor.status(thread).circuitOpen, false);
  assert.equal(governor.status(thread).ineffectiveStreak, 0);
  assert.equal(governor.status(thread).cooldownUntil, null);
  assert.equal(governor.status(thread).lastCompactedSeq, null);

  governor.recordResult(thread, runResult({ targetTokens: 400_000, afterTokens: 390_000, beforeSeq: 12 }));
  state = governor.recordResult(thread, runResult({ targetTokens: 400_000, afterTokens: 359_999, beforeSeq: 13 }));
  assert.equal(state.ineffectiveStreak, 0);
  assert.equal(state.circuitOpen, false);
  assert.equal(state.cooldownUntil, null);
  assert.equal(state.lastCompactedSeq, 13);

  state = governor.recordResult(thread, runResult({ afterTokens: null, beforeSeq: 14 }));
  assert.equal(state.ineffectiveStreak, 0, 'unknown post-compaction usage is not evidence of failure');
  assert.equal(state.lastCompactedSeq, 14);
});

test('timeout and failure count toward the breaker, cool down, and pin the attempted reading', () => {
  const governor = new AutoCompactGovernor(new MemorySettings(), () => now);
  const thread = 'timeout';
  const attempted = { targetTokens: 400_000, contextWindow: 1_000_000, beforeTokens: 500_000, afterTokens: null };
  const softCapInput = (seq: number, at = now): CompactionDecisionInput => decisionInput({
    now: at, human: true, isMainOrLead: true,
    context: { ...context(500_000), seq },
    cooldownUntil: governor.status(thread).cooldownUntil,
    lastCompactedSeq: governor.status(thread).lastCompactedSeq,
  });

  let state = governor.recordResult(thread, runResult({ ...attempted, outcome: 'timeout', beforeSeq: 10 }));
  assert.equal(state.ineffectiveStreak, 1);
  assert.equal(state.circuitOpen, false);
  assert.equal(state.cooldownUntil, now + COMPACTION_FAILURE_COOLDOWN_MS);
  assert.equal(state.lastCompactedSeq, 10);
  assert.equal(decideCompaction(softCapInput(11)), null, 'cooldown blocks even a newer reading');

  const afterCooldown = now + COMPACTION_FAILURE_COOLDOWN_MS;
  assert.equal(decideCompaction(softCapInput(11, afterCooldown))?.trigger, 'main-soft-limit',
    'an expired cooldown and a newer sequence allow another attempt');
  assert.equal(decideCompaction(softCapInput(10, afterCooldown)), null,
    'the same stale sequence stays blocked after cooldown');

  state = governor.recordResult(thread, runResult({ ...attempted, outcome: 'failed', beforeSeq: 11 }));
  assert.equal(state.ineffectiveStreak, 2);
  assert.equal(state.circuitOpen, true);
  assert.equal(state.reasonCode, COMPACTION_LOOP_REASON);
  assert.equal(state.openedAt, new Date(now).toISOString());
  assert.equal(state.lastCompactedSeq, 11);

  governor.resetManual(thread);
  state = governor.status(thread);
  assert.equal(state.circuitOpen, false);
  assert.equal(state.reasonCode, null);
  assert.equal(state.openedAt, null);
  assert.equal(state.cooldownUntil, null);
  assert.equal(state.lastCompactedSeq, null);
  assert.equal(decideCompaction(decisionInput({
    human: true, isMainOrLead: true, context: { ...context(500_000), seq: 11 },
  }))?.trigger, 'main-soft-limit');
});

test('manual reset before the first decision prevents restoring an old persisted sequence', () => {
  const restored = new AutoCompactGovernor(new MemorySettings(), () => now);
  let reads = 0;
  const loadPersisted = () => { reads += 1; return 77; };
  assert.equal(restored.effectiveLastCompactedSeq('t', loadPersisted), 77);
  assert.equal(restored.effectiveLastCompactedSeq('t', loadPersisted), 77);
  assert.equal(reads, 1, 'the durable baseline is read at most once per process and thread');

  const manualFirst = new AutoCompactGovernor(new MemorySettings(), () => now);
  manualFirst.resetManual('t');
  assert.equal(manualFirst.effectiveLastCompactedSeq('t', 77), null,
    'an explicit manual reset must not be undone by the durable pre-restart baseline');
});

test('completed compaction without a new reading keeps the streak but blocks the same sequence', () => {
  const governor = new AutoCompactGovernor(new MemorySettings(), () => now);
  const thread = 'unknown-after';
  const state = governor.recordResult(thread, runResult({ outcome: 'completed', afterTokens: null, beforeSeq: 40 }));
  assert.equal(state.ineffectiveStreak, 0);
  assert.equal(state.circuitOpen, false);
  assert.equal(state.cooldownUntil, null);
  assert.equal(state.lastCompactedSeq, 40);

  const input = (seq: number): CompactionDecisionInput => decisionInput({
    human: true, isMainOrLead: true, context: { ...context(500_000), seq },
    lastCompactedSeq: governor.status(thread).lastCompactedSeq,
  });
  assert.equal(decideCompaction(input(40)), null);
  assert.equal(decideCompaction(input(39)), null);
  assert.equal(decideCompaction(input(41))?.trigger, 'main-soft-limit');
  assert.equal(AUTO_COMPACT_TIMEOUT_MS, 90_000);
});

test('concurrent triggers share one in-flight compaction', async () => {
  const governor = new AutoCompactGovernor(new MemorySettings(), () => now);
  let calls = 0;
  let release!: (value: CompactionRunResult) => void;
  const pending = new Promise<CompactionRunResult>(resolve => { release = resolve; });
  const run = () => { calls += 1; return pending; };
  const first = governor.runExclusive('t', run);
  const second = governor.runExclusive('t', run);
  assert.equal(governor.isRunning('t'), true);
  release(runResult());
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.equal(calls, 1);
  assert.equal(governor.isRunning('t'), false);
});

test('store keeps explicit unknown context and reads human origin from durable events', () => {
  const dir = mkdtempSync(join(tmpdir(), 'calli-auto-compact-store-'));
  const store = new Store(dir);
  try {
    store.createThread({ id: 't', agent: 'fake', cwd: dir, title: 't', permissionMode: 'auto_edit', model: null, effort: null });
    assert.equal(store.lastContextObservation('t'), null);
    store.appendEvent('t', 'one', 'usage.updated', { used: 300_000, size: 1_000_000 });
    assert.equal(store.lastContextObservation('t')?.tokens, 300_000);
    store.appendEvent('t', 'one', 'usage.updated', { used: null, size: 1_000_000 });
    assert.equal(store.lastContextObservation('t')?.tokens, null, 'new null must hide the older high reading');

    store.appendEvent('t', 'two', 'turn.started', { text: 'auto', scheduled: true, userOrigin: 'hub' });
    assert.equal(store.lastHumanMessageAt('t'), null);
    const human = store.appendEvent('t', 'three', 'turn.started', { text: 'person', userOrigin: 'person' });
    assert.equal(store.lastHumanMessageAt('t'), human.ts);
    store.appendEvent('t', 'four', 'turn.started', { text: 'wake', human: true });
    assert.equal(store.lastHumanMessageAt('t')?.endsWith('Z'), true);

    store.appendEvent('t', 'five', 'usage.sample', { id: 's', scope: 'request', source: 'claude.session', input: 123_000, cacheRead: 80_000, cacheWrite: 20_000 });
    const latest = store.lastContextObservation('t');
    assert.equal(latest?.source, 'request');
    assert.equal(latest?.tokens, 123_000, 'input is already cache-inclusive in Calli samples');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('context observation rejects turn billing totals and agy transcript increments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'calli-auto-compact-context-'));
  const store = new Store(dir);
  try {
    const addThread = (id: string) => store.createThread({
      id, agent: 'fake', cwd: dir, title: id, permissionMode: 'auto_edit', model: null, effort: null,
    });

    addThread('turn-total');
    const live = store.appendEvent('turn-total', 'one', 'usage.updated', { used: 372_671, size: 1_048_576 });
    store.appendEvent('turn-total', 'one', 'usage.sample', {
      scope: 'turn', source: 'acp.prompt.usage', input: 7_461_809,
    });
    const turnTotal = store.lastContextObservation('turn-total');
    assert.equal(turnTotal?.seq, live.seq);
    assert.equal(turnTotal?.tokens, 372_671);
    assert.equal(turnTotal?.source, 'context');

    addThread('turn-only');
    store.appendEvent('turn-only', 'one', 'usage.sample', {
      scope: 'turn', source: 'acp.prompt.usage', input: 7_461_809,
    });
    assert.equal(store.lastContextObservation('turn-only'), null, 'a turn total alone is never current context');

    addThread('agy-transcript');
    const agyLive = store.appendEvent('agy-transcript', 'one', 'usage.updated', { used: 384_960, size: 1_048_576 });
    store.appendEvent('agy-transcript', 'one', 'usage.sample', {
      scope: 'request', source: 'agy.transcript', input: 2_646,
    });
    const agy = store.lastContextObservation('agy-transcript');
    assert.equal(agy?.seq, agyLive.seq);
    assert.equal(agy?.tokens, 384_960);
    assert.equal(agy?.source, 'context');

    addThread('agy-only');
    store.appendEvent('agy-only', 'one', 'usage.sample', {
      scope: 'request', source: 'agy.transcript', input: 2_646,
    });
    assert.equal(store.lastContextObservation('agy-only'), null);

    addThread('claude-request');
    store.appendEvent('claude-request', 'one', 'usage.sample', {
      scope: 'request', source: 'claude.session', input: 123_000,
    });
    assert.equal(store.lastContextObservation('claude-request')?.tokens, 123_000);
    assert.equal(store.lastContextObservation('claude-request')?.source, 'request');

    assert.equal(store.lastAutoCompactBeforeSeq('turn-total'), null);
    store.appendEvent('turn-total', 'compact-1', 'turn.done', {
      autoCompact: true, outcome: 'timeout', beforeSeq: live.seq,
    });
    assert.equal(store.lastAutoCompactBeforeSeq('turn-total'), live.seq);
    store.appendEvent('turn-total', 'ordinary', 'turn.done', { beforeSeq: 999 });
    assert.equal(store.lastAutoCompactBeforeSeq('turn-total'), live.seq, 'only automatic attempts count');
    store.appendEvent('turn-total', 'compact-2', 'turn.done', {
      autoCompact: true, outcome: 'completed', beforeSeq: agyLive.seq,
    });
    assert.equal(store.lastAutoCompactBeforeSeq('turn-total'), agyLive.seq, 'the newest automatic attempt wins');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Harness {
  manager: ThreadManager;
  store: Store;
  prompts: string[];
  compactFailures: number;
  workdir: string;
  restart: () => Promise<ThreadManager>;
  close: () => Promise<void>;
}

async function harness(options: {
  compact?: 'ok' | 'error' | 'timeout';
  autoCompactTimeoutMs?: number;
  now?: () => number;
  /** Usage emitted after each ordinary turn; null keeps the previous observation sequence. */
  ordinaryUsed?: number | null;
} = {}): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'calli-auto-compact-manager-'));
  const workdir = mkdtempSync(join(tmpdir(), 'calli-auto-compact-work-'));
  const store = new Store(dataDir);
  const prompts: string[] = [];
  let compactFailures = 0;
  let cancelCompact: (() => void) | undefined;
  const session: AgentSession = {
    agentSessionId: 'fake-session',
    async prompt(input: { text: string }, hooks: TurnHooks): Promise<TurnResult> {
      prompts.push(input.text);
      if (input.text === '/compact') {
        if (options.compact === 'error') {
          compactFailures += 1;
          hooks.emit({ type: 'usage.updated', data: { used: 290_000, size: 1_000_000 } });
          return { stopReason: 'error', error: 'compact failed' };
        }
        if (options.compact === 'timeout') {
          return new Promise<TurnResult>(resolve => {
            // A real agent process keeps the event loop alive while its prompt is pending.
            const keepAlive = setTimeout(() => {}, 60_000);
            cancelCompact = () => {
              clearTimeout(keepAlive);
              resolve({ stopReason: 'cancelled' });
            };
          });
        }
        hooks.emit({ type: 'usage.updated', data: { used: 100_000, size: 1_000_000 } });
        return { stopReason: 'end_turn' };
      }
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      if (options.ordinaryUsed !== null) {
        hooks.emit({ type: 'usage.updated', data: { used: options.ordinaryUsed ?? 310_000, size: 1_000_000 } });
      }
      return { stopReason: 'end_turn' };
    },
    async cancel() {
      const cancel = cancelCompact;
      cancelCompact = undefined;
      cancel?.();
    },
    async close() {},
  };
  const adapter = {
    id: 'fake', label: 'Fake',
    capabilities: {
      resume: true, approvals: false, permissionModes: ['auto_edit'], effortLevels: [], images: false,
      compact: true, fork: false, forkAt: false, multiAccount: false, forkInto: false,
    },
    available: async () => true,
    start: async () => session,
    models: async () => [],
  } as unknown as AgentAdapter;
  const adapters = new Map([['fake', adapter]]);
  const managerOptions = {
    ...(options.autoCompactTimeoutMs !== undefined ? { autoCompactTimeoutMs: options.autoCompactTimeoutMs } : {}),
    ...(options.now ? { now: options.now } : {}),
  };
  let manager = new ThreadManager(store, adapters, [workdir], new AttachmentStore(dataDir), () => [], managerOptions);
  const restart = async () => {
    await manager.shutdown();
    manager = new ThreadManager(store, adapters, [workdir], new AttachmentStore(dataDir), () => [], managerOptions);
    return manager;
  };
  return {
    get manager() { return manager; }, store, prompts, workdir, restart,
    get compactFailures() { return compactFailures; },
    async close() {
      await manager.shutdown();
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(workdir, { recursive: true, force: true });
    },
  };
}

function seedThread(store: Store, id: string, used: number, cwd: string): void {
  store.createThread({ id, agent: 'fake', cwd, title: id, permissionMode: 'auto_edit', model: null, effort: null });
  store.appendEvent(id, null, 'usage.updated', { used, size: 1_000_000 });
}

async function waitForTurn(store: Store, id: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (store.listEventsOfType(id, 'turn.done').some(event => event.data.autoCompact !== true)) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('original turn did not finish');
}

async function runHumanTurn(h: Harness, id: string, text: string): Promise<void> {
  const started = await h.manager.startTurn(id, { text, fromUser: true });
  if (!('turnId' in started)) throw new Error('turn unexpectedly queued');
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const done = h.store.listEventsOfType(id, 'turn.done').some(event => event.turnId === started.turnId);
    if (done) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`turn ${started.turnId} did not finish`);
}

const compactPromptCount = (h: Harness) => h.prompts.filter(text => text === '/compact').length;

test('manager compacts before an idle unattended turn, does not reset the human clock, and releases on failure', async () => {
  const ok = await harness();
  try {
    assert.equal(ok.manager.autoCompactTimeoutMs, AUTO_COMPACT_TIMEOUT_MS);
    seedThread(ok.store, '11111111-1111-4111-8111-111111111111', 300_000, ok.workdir);
    const humanAt = Date.now() - 31 * minute;
    ok.manager.autoCompact.noteHuman('11111111-1111-4111-8111-111111111111', humanAt);
    await ok.manager.startTurn('11111111-1111-4111-8111-111111111111', { text: 'wake up', scheduled: true });
    await waitForTurn(ok.store, '11111111-1111-4111-8111-111111111111');
    assert.deepEqual(ok.prompts.map(text => text.startsWith('/compact') ? '/compact' : 'wake up'), ['/compact', 'wake up']);
    assert.equal(ok.manager.autoCompact.status('11111111-1111-4111-8111-111111111111').lastHumanAt, humanAt, 'unattended delivery leaves the idle clock alone');
    const compactTurn = ok.store.listEventsOfType('11111111-1111-4111-8111-111111111111', 'turn.started').find(event => event.data.autoCompact === true);
    assert.equal(compactTurn?.data.background, true);
    const compactDone = ok.store.listEventsOfType('11111111-1111-4111-8111-111111111111', 'turn.done').find(event => event.data.autoCompact === true);
    assert.equal(compactDone?.data.quiet, true);
  } finally {
    await ok.close();
  }

  const failed = await harness({ compact: 'error' });
  try {
    seedThread(failed.store, '22222222-2222-4222-8222-222222222222', 300_000, failed.workdir);
    failed.manager.autoCompact.noteHuman('22222222-2222-4222-8222-222222222222', Date.now() - 31 * minute);
    await failed.manager.startTurn('22222222-2222-4222-8222-222222222222', { text: 'must arrive', proactive: true });
    await waitForTurn(failed.store, '22222222-2222-4222-8222-222222222222');
    assert.equal(failed.compactFailures, 1);
    assert.ok(failed.prompts.some(text => text.includes('must arrive')), 'the original message still runs after failed compaction');
  } finally {
    await failed.close();
  }
});

test('manager applies the soft cap to the Router main thread but not an ordinary child', async () => {
  const h = await harness();
  try {
    seedThread(h.store, '33333333-3333-4333-8333-333333333333', 400_000, h.workdir);
    h.manager.personal.router.adopt('33333333-3333-4333-8333-333333333333');
    const humanBefore = Date.now();
    await h.manager.startTurn('33333333-3333-4333-8333-333333333333', { text: 'hello', fromUser: true });
    await waitForTurn(h.store, '33333333-3333-4333-8333-333333333333');
    assert.equal(h.prompts[0], '/compact');
    assert.ok((h.manager.autoCompact.status('33333333-3333-4333-8333-333333333333').lastHumanAt ?? 0) >= humanBefore,
      'a real person turn resets the idle clock at receipt');

    seedThread(h.store, '44444444-4444-4444-8444-444444444444', 900_000, h.workdir);
    const childStart = h.prompts.length;
    await h.manager.startTurn('44444444-4444-4444-8444-444444444444', { text: 'work', fromUser: true });
    await waitForTurn(h.store, '44444444-4444-4444-8444-444444444444');
    assert.deepEqual(h.prompts.slice(childStart).filter(text => text === '/compact'), []);
    assert.ok(h.prompts.slice(childStart).some(text => text.includes('work')));

    const parent = '55555555-5555-4555-8555-555555555555';
    const branch = '66666666-6666-4666-8666-666666666666';
    seedThread(h.store, parent, 400_000, h.workdir);
    h.store.createThread({ id: branch, agent: 'fake', cwd: h.workdir, title: 'branch', permissionMode: 'auto_edit',
      model: null, effort: null, forkedFrom: parent, forkGroup: parent, supervised: true });
    const parentStart = h.prompts.length;
    await h.manager.startTurn(parent, { text: 'lead', fromUser: true });
    await waitForTurn(h.store, parent);
    assert.ok(h.prompts.slice(parentStart).includes('/compact'), 'a parent with a supervised branch gets the lead soft cap');
  } finally {
    await h.close();
  }
});

test('manager timeout enters cooldown, then opens the circuit after a second attempt', { timeout: 20_000 }, async () => {
  let clock = Date.now();
  const h = await harness({
    compact: 'timeout', autoCompactTimeoutMs: 30, now: () => clock, ordinaryUsed: 400_000,
  });
  const id = '77777777-7777-4777-8777-777777777777';
  try {
    seedThread(h.store, id, 400_000, h.workdir);
    h.manager.personal.router.adopt(id);
    const initial = h.store.lastContextObservation(id);
    assert.ok(initial);

    await runHumanTurn(h, id, 'one');
    assert.equal(compactPromptCount(h), 1);
    let state = h.manager.autoCompact.status(id);
    assert.equal(state.ineffectiveStreak, 1);
    assert.equal(state.circuitOpen, false);
    assert.equal(state.cooldownUntil, clock + COMPACTION_FAILURE_COOLDOWN_MS);
    assert.equal(state.lastCompactedSeq, initial.seq);
    let done = h.store.listEventsOfType(id, 'turn.done').filter(event => event.data.autoCompact === true).at(-1);
    assert.equal(done?.data.beforeSeq, initial.seq);
    assert.equal(done?.data.outcome, 'timeout');
    assert.equal(done?.data.autoCompactOutcome, 'timeout');

    await runHumanTurn(h, id, 'two');
    assert.equal(compactPromptCount(h), 1, 'the next turn inside the cooldown must not compact');

    clock += COMPACTION_FAILURE_COOLDOWN_MS;
    await runHumanTurn(h, id, 'three');
    assert.equal(compactPromptCount(h), 2, 'a newer usage sequence allows one attempt after cooldown');
    state = h.manager.autoCompact.status(id);
    assert.equal(state.ineffectiveStreak, 2);
    assert.equal(state.circuitOpen, true);
    assert.equal(state.reasonCode, COMPACTION_LOOP_REASON);
    assert.ok((state.lastCompactedSeq ?? 0) > initial.seq);

    await runHumanTurn(h, id, 'four');
    assert.equal(compactPromptCount(h), 2, 'the open circuit prevents later attempts');
    done = h.store.listEventsOfType(id, 'turn.done').filter(event => event.data.autoCompact === true).at(-1);
    assert.equal(done?.data.outcome, 'timeout');
  } finally {
    await h.close();
  }
});

test('manager restart does not repeat compact for the same stale beforeSeq', { timeout: 20_000 }, async () => {
  const h = await harness({ compact: 'timeout', autoCompactTimeoutMs: 30, ordinaryUsed: null });
  const id = '88888888-8888-4888-8888-888888888888';
  try {
    seedThread(h.store, id, 400_000, h.workdir);
    h.manager.personal.router.adopt(id);
    const initial = h.store.lastContextObservation(id);
    assert.ok(initial);

    await runHumanTurn(h, id, 'before-restart');
    assert.equal(compactPromptCount(h), 1);
    assert.equal(h.store.lastAutoCompactBeforeSeq(id), initial.seq);

    await h.restart();
    h.manager.personal.router.adopt(id);
    await runHumanTurn(h, id, 'after-restart');
    assert.equal(compactPromptCount(h), 1, 'restored beforeSeq blocks the unchanged high reading');
    assert.equal(h.manager.autoCompact.status(id).lastCompactedSeq, initial.seq);

    h.store.appendEvent(id, null, 'usage.updated', { used: 400_000, size: 1_000_000 });
    const newer = h.store.lastContextObservation(id);
    assert.ok(newer && newer.seq > initial.seq);
    await runHumanTurn(h, id, 'new-reading');
    assert.equal(compactPromptCount(h), 2, 'a newer context observation releases the latch');
    const done = h.store.listEventsOfType(id, 'turn.done').filter(event => event.data.autoCompact === true).at(-1);
    assert.equal(done?.data.beforeSeq, newer.seq);
  } finally {
    await h.close();
  }
});

test('compaction settings API returns 200 for valid patches and 400 for invalid values', async () => {
  const h = await harness();
  const server = createHttpServer({ manager: h.manager, token: 'secret', webDir: null, version: 'test' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}/api/compaction-settings`;
  try {
    const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
    const get = await fetch(base, { headers });
    assert.equal(get.status, 200);
    assert.deepEqual(await get.json(), DEFAULT_COMPACTION_SETTINGS);
    const patch = await fetch(base, { method: 'PATCH', headers, body: JSON.stringify({ idleMinutes: 45 }) });
    assert.equal(patch.status, 200);
    assert.equal((await patch.json() as CompactionSettings).idleMinutes, 45);
    const bad = await fetch(base, { method: 'PATCH', headers, body: JSON.stringify({ mainSoftWindowTokens: 1 }) });
    assert.equal(bad.status, 400);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await h.close();
  }
});
