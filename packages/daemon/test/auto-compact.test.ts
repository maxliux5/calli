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
  type PersistedCompactionState,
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

test('idle compaction needs main/lead, both limits, an unattended message and a known human timestamp', () => {
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true }))?.trigger, 'idle-unattended');
  assert.equal(decideCompaction(decisionInput()), null, 'a one-off branch never gets idle compaction');
  assert.equal(decideCompaction(decisionInput({ context: context(500_000) })), null,
    'a one-off branch is excluded even above the soft-cap token threshold');
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true, lastHumanAt: now - 29 * minute })), null, '29 minutes is not idle');
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true, context: context(299_999) })), null, 'token threshold is inclusive');
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true, context: context(null) })), null, 'unknown context never triggers');
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true, context: null })), null);
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true, lastHumanAt: null })), null, 'unknown idle start stays conservative');
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true, human: true })), null, 'a person speaking is not unattended delivery');
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true, supportsCompact: false })), null);
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true, busy: true })), null);
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true, slashCommand: true })), null);
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true, circuitOpen: true })), null);
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true, settings: { ...DEFAULT_COMPACTION_SETTINGS, enabled: false } })), null);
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
  assert.equal(decideCompaction(decisionInput({ isMainOrLead: true, circuitOpen: governor.status(thread).circuitOpen })), null);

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

test('restored latch is read once and a manual reset before it wins over durable state', () => {
  const snapshot = (): PersistedCompactionState => ({
    eventSeq: 100, beforeSeq: 10, attemptedSeq: 20, ineffectiveStreak: 1,
    circuitOpen: true, reasonCode: COMPACTION_LOOP_REASON, openedAt: new Date(now).toISOString(),
    cooldownUntil: now + 60_000, pendingVerify: { limit: 400_000, seq: 20 },
  });
  const restored = new AutoCompactGovernor(new MemorySettings(), () => now);
  let reads = 0;
  const load = () => { reads += 1; return snapshot(); };
  restored.restoreFromStore('t', load);
  restored.restoreFromStore('t', load);
  assert.equal(reads, 1);
  const state = restored.status('t');
  assert.equal(state.lastCompactedSeq, 20, 'attemptedSeq wins over beforeSeq');
  assert.equal(state.ineffectiveStreak, 1);
  assert.equal(state.circuitOpen, true);
  assert.equal(state.cooldownUntil, now + 60_000);
  assert.deepEqual(state.pendingVerify, { limit: 400_000, seq: 20 });

  const manualFirst = new AutoCompactGovernor(new MemorySettings(), () => now);
  manualFirst.resetManual('t');
  let loaded = false;
  manualFirst.restoreFromStore('t', () => { loaded = true; return snapshot(); });
  assert.equal(loaded, false);
  assert.equal(manualFirst.status('t').lastCompactedSeq, null);
  assert.equal(manualFirst.status('t').circuitOpen, false);
});

test('stale in-flight result cannot overwrite a manual reset generation', () => {
  const governor = new AutoCompactGovernor(new MemorySettings(), () => now);
  const generation = governor.status('t').generation;
  governor.resetManual('t');
  assert.equal(governor.status('t').generation, generation + 1);
  const state = governor.recordResult('t', runResult({ outcome: 'timeout', beforeSeq: 99 }), generation);
  assert.equal(state.ineffectiveStreak, 0);
  assert.equal(state.cooldownUntil, null);
  assert.equal(state.lastCompactedSeq, null);
});

test('completed compaction without a new reading is verified by the next newer context', () => {
  const governor = new AutoCompactGovernor(new MemorySettings(), () => now);
  const thread = 'unknown-after';
  let state = governor.recordResult(thread, runResult({
    outcome: 'completed', afterTokens: null, beforeSeq: 40, targetTokens: 400_000,
  }));
  assert.equal(state.ineffectiveStreak, 0);
  assert.equal(state.circuitOpen, false);
  assert.equal(state.cooldownUntil, null);
  assert.equal(state.lastCompactedSeq, 40);
  assert.deepEqual(state.pendingVerify, { limit: 400_000, seq: 40 });

  const same = governor.verifyPending(thread, { ...context(500_000), seq: 40 }, now);
  assert.equal(same.ineffectiveStreak, 0, 'the same sequence cannot verify the attempt');
  state = governor.verifyPending(thread, { ...context(400_000), seq: 41 }, now);
  assert.equal(state.pendingVerify, null);
  assert.equal(state.ineffectiveStreak, 1, 'a newer reading that still occupies the limit is ineffective');
  assert.equal(state.cooldownUntil, now + COMPACTION_FAILURE_COOLDOWN_MS);
  assert.equal(state.lastCompactedSeq, 41);

  const success = new AutoCompactGovernor(new MemorySettings(), () => now);
  success.recordResult(thread, runResult({ outcome: 'completed', afterTokens: null, beforeSeq: 40 }));
  const verified = success.verifyPending(thread, { ...context(100_000), seq: 41 }, now);
  assert.equal(verified.ineffectiveStreak, 0);
  assert.equal(verified.cooldownUntil, null);
  assert.equal(verified.pendingVerify, null);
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
      autoCompact: true, outcome: 'completed', beforeSeq: agyLive.seq, attemptedSeq: agyLive.seq + 2,
      ineffectiveStreak: 2, circuitOpen: true, reasonCode: COMPACTION_LOOP_REASON,
      openedAt: new Date(now).toISOString(), cooldownUntil: now + 60_000,
      pendingVerify: { limit: 400_000, seq: agyLive.seq + 2 },
    });
    assert.equal(store.lastAutoCompactBeforeSeq('turn-total'), agyLive.seq, 'the newest automatic attempt wins');
    const restored = store.lastAutoCompactState('turn-total');
    assert.equal(restored?.attemptedSeq, agyLive.seq + 2);
    assert.equal(restored?.ineffectiveStreak, 2);
    assert.equal(restored?.circuitOpen, true);
    assert.equal(restored?.cooldownUntil, now + 60_000);
    assert.deepEqual(restored?.pendingVerify, { limit: 400_000, seq: agyLive.seq + 2 });

    store.appendEvent('turn-total', 'not-compact', 'turn.started', { text: '/compactfoo' });
    assert.equal(store.lastManualCompactStartSeq('turn-total'), null);
    const manual = store.appendEvent('turn-total', 'manual-compact', 'turn.started', { text: ' /compact ' });
    assert.equal(store.lastManualCompactStartSeq('turn-total'), manual.seq);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('context and compaction-latch lookups use their covering and lifecycle indexes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'calli-auto-compact-plan-'));
  const store = new Store(dir);
  try {
    store.createThread({ id: 't', agent: 'fake', cwd: dir, title: 't', permissionMode: 'auto_edit', model: null, effort: null });
    const capture = (run: () => void): string[] => {
      const db = store.db as unknown as { prepare: (sql: string) => unknown };
      const original = db.prepare;
      const statements: string[] = [];
      db.prepare = (sql: string) => {
        statements.push(sql);
        return original.call(db, sql);
      };
      try { run(); } finally { db.prepare = original; }
      return statements.filter(sql => /FROM events/i.test(sql));
    };
    const assertPlan = (sql: string, index: string) => {
      const count = sql.match(/\?/g)?.length ?? 0;
      const params = Array.from({ length: count }, (_, i) => i === 0 ? 't' : 0);
      const rows = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
      assert.ok(rows.some(row => row.detail.includes(index)), `${index} not used: ${rows.map(row => row.detail).join(' | ')}`);
    };

    const contextQueries = capture(() => store.lastContextObservation('t'));
    assert.equal(contextQueries.length, 2);
    assert.ok(contextQueries.some(sql => sql.includes('seq > ?')), 'request samples only scan after usage.updated');
    for (const sql of contextQueries) assertPlan(sql, 'idx_events_cover');

    const stateQueries = capture(() => store.lastAutoCompactState('t'));
    assert.equal(stateQueries.length, 1);
    assertPlan(stateQueries[0]!, 'idx_events_turn_lifecycle');
    const manualQueries = capture(() => store.lastManualCompactStartSeq('t', 10));
    assert.equal(manualQueries.length, 1);
    assertPlan(manualQueries[0]!, 'idx_events_turn_starts');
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
  setCompact: (mode: 'ok' | 'error' | 'timeout' | 'silent') => void;
  restart: () => Promise<ThreadManager>;
  close: () => Promise<void>;
}

async function harness(options: {
  compact?: 'ok' | 'error' | 'timeout' | 'silent';
  autoCompactTimeoutMs?: number;
  now?: () => number;
  /** Usage emitted by `/compact` itself before success/failure/timeout. */
  compactUsed?: number;
  /** Usage emitted after each ordinary turn; null keeps the previous observation sequence. */
  ordinaryUsed?: number | null | (() => number | null);
} = {}): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'calli-auto-compact-manager-'));
  const workdir = mkdtempSync(join(tmpdir(), 'calli-auto-compact-work-'));
  const store = new Store(dataDir);
  const prompts: string[] = [];
  let compactFailures = 0;
  let compactMode = options.compact ?? 'ok';
  let cancelCompact: (() => void) | undefined;
  let compactKeepAlive: NodeJS.Timeout | undefined;
  const clearCompactKeepAlive = () => {
    if (compactKeepAlive) clearTimeout(compactKeepAlive);
    compactKeepAlive = undefined;
  };
  const session: AgentSession = {
    agentSessionId: 'fake-session',
    async prompt(input: { text: string }, hooks: TurnHooks): Promise<TurnResult> {
      prompts.push(input.text);
      if (input.text === '/compact') {
        if (options.compactUsed !== undefined) {
          hooks.emit({ type: 'usage.updated', data: { used: options.compactUsed, size: 1_000_000 } });
        }
        if (compactMode === 'error') {
          compactFailures += 1;
          if (options.compactUsed === undefined) {
            hooks.emit({ type: 'usage.updated', data: { used: 290_000, size: 1_000_000 } });
          }
          return { stopReason: 'error', error: 'compact failed' };
        }
        if (compactMode === 'timeout') {
          return new Promise<TurnResult>(resolve => {
            // A real agent process keeps the event loop alive while its prompt is pending.
            compactKeepAlive = setTimeout(() => {}, 60_000);
            cancelCompact = () => {
              clearCompactKeepAlive();
              resolve({ stopReason: 'cancelled' });
            };
          });
        }
        if (compactMode === 'silent') return { stopReason: 'end_turn' };
        hooks.emit({ type: 'usage.updated', data: { used: 100_000, size: 1_000_000 } });
        return { stopReason: 'end_turn' };
      }
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      const configuredUsed = typeof options.ordinaryUsed === 'function' ? options.ordinaryUsed() : options.ordinaryUsed;
      if (configuredUsed !== null) {
        hooks.emit({ type: 'usage.updated', data: { used: configuredUsed ?? 310_000, size: 1_000_000 } });
      }
      return { stopReason: 'end_turn' };
    },
    async cancel() {
      const cancel = cancelCompact;
      cancelCompact = undefined;
      cancel?.();
    },
    async close() {
      clearCompactKeepAlive();
      const cancel = cancelCompact;
      cancelCompact = undefined;
      cancel?.();
    },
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
    setCompact(mode) { compactMode = mode; },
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
    ok.manager.personal.router.adopt('11111111-1111-4111-8111-111111111111');
    const humanAt = Date.now() - 31 * minute;
    ok.manager.autoCompact.noteHuman('11111111-1111-4111-8111-111111111111', humanAt);
    await ok.manager.startTurn('11111111-1111-4111-8111-111111111111', { text: 'wake up', scheduled: true });
    await waitForTurn(ok.store, '11111111-1111-4111-8111-111111111111');
    assert.equal(compactPromptCount(ok), 1);
    assert.equal(ok.prompts.length, 2);
    assert.ok(ok.prompts.some(text => text.includes('wake up')));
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
    failed.manager.personal.router.adopt('22222222-2222-4222-8222-222222222222');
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

test('manager idle compaction skips one-off branches but runs for the main thread and supervision leads', async () => {
  const h = await harness();
  const ordinary = 'a0000000-0000-4000-8000-000000000001';
  const main = 'a0000000-0000-4000-8000-000000000002';
  const lead = 'a0000000-0000-4000-8000-000000000003';
  const child = 'a0000000-0000-4000-8000-000000000004';
  try {
    for (const id of [ordinary, main, lead]) {
      seedThread(h.store, id, 300_000, h.workdir);
      h.manager.autoCompact.noteHuman(id, Date.now() - 31 * minute);
    }
    h.manager.personal.router.adopt(main);
    h.store.createThread({ id: child, agent: 'fake', cwd: h.workdir, title: 'worker', permissionMode: 'auto_edit',
      model: null, effort: null, forkedFrom: lead, forkGroup: lead, supervised: true });

    const runIdleWake = async (id: string, text: string) => {
      const before = compactPromptCount(h);
      await h.manager.startTurn(id, { text, scheduled: true });
      await waitForTurn(h.store, id);
      return compactPromptCount(h) - before;
    };

    assert.equal(await runIdleWake(ordinary, 'wake ordinary'), 0,
      'an idle one-off branch does not spend tokens on compaction');
    assert.equal(await runIdleWake(main, 'wake main'), 1,
      'the main thread still compacts at the lower idle threshold');
    assert.equal(await runIdleWake(lead, 'wake lead'), 1,
      'a supervision lead still compacts at the lower idle threshold');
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

test('restart restores cooldown and open circuit despite newer ordinary-turn usage', { timeout: 25_000 }, async () => {
  let clock = Date.now();
  const h = await harness({
    compact: 'timeout', autoCompactTimeoutMs: 30, now: () => clock, ordinaryUsed: 400_000,
  });
  const id = '88888888-8888-4888-8888-888888888888';
  try {
    seedThread(h.store, id, 400_000, h.workdir);
    h.manager.personal.router.adopt(id);

    await runHumanTurn(h, id, 'one');
    assert.equal(compactPromptCount(h), 1);
    const firstDone = h.store.listEventsOfType(id, 'turn.done').filter(e => e.data.autoCompact === true).at(-1)!;
    assert.equal(firstDone.data.ineffectiveStreak, 1);
    assert.equal(firstDone.data.circuitOpen, false);
    assert.equal(firstDone.data.cooldownUntil, clock + COMPACTION_FAILURE_COOLDOWN_MS);
    assert.ok(firstDone.data.attemptedSeq >= firstDone.data.beforeSeq);

    await h.restart();
    h.manager.personal.router.adopt(id);
    await runHumanTurn(h, id, 'after-cooldown-restart');
    assert.equal(compactPromptCount(h), 1, 'restored cooldown blocks even though the ordinary turn emitted a newer seq');
    let state = h.manager.autoCompact.status(id);
    assert.equal(state.ineffectiveStreak, 1);
    assert.equal(state.cooldownUntil, clock + COMPACTION_FAILURE_COOLDOWN_MS);

    clock += COMPACTION_FAILURE_COOLDOWN_MS;
    await runHumanTurn(h, id, 'second-attempt');
    assert.equal(compactPromptCount(h), 2);
    state = h.manager.autoCompact.status(id);
    assert.equal(state.circuitOpen, true);
    assert.equal(state.ineffectiveStreak, 2);
    const secondDone = h.store.listEventsOfType(id, 'turn.done').filter(e => e.data.autoCompact === true).at(-1)!;
    assert.equal(secondDone.data.circuitOpen, true);
    assert.equal(secondDone.data.ineffectiveStreak, 2);

    await h.restart();
    h.manager.personal.router.adopt(id);
    await runHumanTurn(h, id, 'after-circuit-restart');
    assert.equal(compactPromptCount(h), 2, 'restored circuit stays open across restart and newer usage');
    assert.equal(h.manager.autoCompact.status(id).circuitOpen, true);
  } finally {
    await h.close();
  }
});

for (const compact of ['timeout', 'error'] as const) {
  test(`${compact} compaction usage advances attemptedSeq and survives cooldown and restart`, { timeout: 25_000 }, async () => {
    let clock = Date.now();
    const h = await harness({
      compact, autoCompactTimeoutMs: 30, now: () => clock,
      ordinaryUsed: null, compactUsed: 500_000,
    });
    const id = compact === 'timeout'
      ? '99999999-9999-4999-8999-999999999999'
      : 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    try {
      seedThread(h.store, id, 400_000, h.workdir);
      h.manager.personal.router.adopt(id);
      const initial = h.store.lastContextObservation(id)!;

      await runHumanTurn(h, id, 'one');
      assert.equal(compactPromptCount(h), 1);
      const after = h.store.lastContextObservation(id)!;
      assert.ok(after.seq > initial.seq, 'the failed attempt emitted its own newer usage');
      assert.equal(h.manager.autoCompact.status(id).lastCompactedSeq, after.seq);
      const done = h.store.listEventsOfType(id, 'turn.done').filter(e => e.data.autoCompact === true).at(-1)!;
      assert.equal(done.data.attemptedSeq, after.seq);

      await runHumanTurn(h, id, 'inside-cooldown');
      clock += COMPACTION_FAILURE_COOLDOWN_MS;
      await runHumanTurn(h, id, 'after-cooldown-same-reading');
      assert.equal(compactPromptCount(h), 1, 'expired cooldown does not expose the same attempt usage as a new reading');

      await h.restart();
      h.manager.personal.router.adopt(id);
      await runHumanTurn(h, id, 'after-restart-same-reading');
      assert.equal(compactPromptCount(h), 1);
      assert.equal(h.manager.autoCompact.status(id).lastCompactedSeq, after.seq);
    } finally {
      await h.close();
    }
  });
}

test('silent completed compaction is verified by newer usage and opens the loop after two failures', { timeout: 25_000 }, async () => {
  let clock = Date.now();
  const h = await harness({ compact: 'silent', now: () => clock, ordinaryUsed: 400_000 });
  const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  try {
    seedThread(h.store, id, 400_000, h.workdir);
    h.manager.personal.router.adopt(id);

    await runHumanTurn(h, id, 'one');
    assert.equal(compactPromptCount(h), 1);
    let state = h.manager.autoCompact.status(id);
    assert.deepEqual(state.pendingVerify, { limit: 400_000, seq: state.lastCompactedSeq });
    const done = h.store.listEventsOfType(id, 'turn.done').filter(e => e.data.autoCompact === true).at(-1)!;
    assert.deepEqual(done.data.pendingVerify, { limit: 400_000, seq: state.lastCompactedSeq });

    await runHumanTurn(h, id, 'verify-one');
    assert.equal(compactPromptCount(h), 1);
    state = h.manager.autoCompact.status(id);
    assert.equal(state.pendingVerify, null);
    assert.equal(state.ineffectiveStreak, 1);
    assert.equal(state.cooldownUntil, clock + COMPACTION_FAILURE_COOLDOWN_MS);

    clock += COMPACTION_FAILURE_COOLDOWN_MS;
    await runHumanTurn(h, id, 'second-silent-attempt');
    assert.equal(compactPromptCount(h), 2);
    await runHumanTurn(h, id, 'verify-two');
    assert.equal(compactPromptCount(h), 2);
    state = h.manager.autoCompact.status(id);
    assert.equal(state.ineffectiveStreak, 2);
    assert.equal(state.circuitOpen, true);

    await runHumanTurn(h, id, 'blocked');
    assert.equal(compactPromptCount(h), 2);
  } finally {
    await h.close();
  }
});

test('successful pending verification stays settled after restart', { timeout: 25_000 }, async () => {
  const clock = Date.now();
  let ordinaryUsed: number | null = 100_000;
  const h = await harness({ compact: 'silent', now: () => clock, ordinaryUsed: () => ordinaryUsed });
  const id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const autoDoneCount = () => h.store.listEventsOfType(id, 'turn.done').filter(e => e.data.autoCompact === true).length;
  try {
    seedThread(h.store, id, 400_000, h.workdir);
    h.manager.personal.router.adopt(id);

    await runHumanTurn(h, id, 'one');
    assert.equal(autoDoneCount(), 1);
    await runHumanTurn(h, id, 'verify-success');
    let state = h.manager.autoCompact.status(id);
    assert.equal(state.pendingVerify, null);
    assert.equal(state.ineffectiveStreak, 0);
    assert.ok(state.eventSeq != null);
    const settled = h.store.lastAutoCompactState(id);
    assert.equal(settled?.pendingVerify, null);
    assert.ok((settled?.attemptedSeq ?? 0) > (settled?.beforeSeq ?? 0));

    ordinaryUsed = 400_000;
    await runHumanTurn(h, id, 'rises-again');
    assert.equal(autoDoneCount(), 1, 'the turn that produces 400k starts below the threshold');

    await h.restart();
    h.manager.personal.router.adopt(id);
    await runHumanTurn(h, id, 'after-restart');
    assert.equal(autoDoneCount(), 2, 'restored state has no stale pendingVerify and allows a real new high reading');
  } finally {
    await h.close();
  }
});

test('failed pending verification persists cooldown and durable circuit without replay', { timeout: 25_000 }, async () => {
  let clock = Date.now();
  let ordinaryUsed: number | null = 400_000;
  const h = await harness({ compact: 'silent', now: () => clock, ordinaryUsed: () => ordinaryUsed });
  const id = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const autoDoneCount = () => h.store.listEventsOfType(id, 'turn.done').filter(e => e.data.autoCompact === true).length;
  try {
    seedThread(h.store, id, 400_000, h.workdir);
    h.manager.personal.router.adopt(id);

    await runHumanTurn(h, id, 'one');
    await runHumanTurn(h, id, 'verify-failure');
    const first = h.manager.autoCompact.status(id);
    const firstCooldown = clock + COMPACTION_FAILURE_COOLDOWN_MS;
    assert.equal(first.ineffectiveStreak, 1);
    assert.equal(first.cooldownUntil, firstCooldown);
    assert.equal(first.pendingVerify, null);

    clock += 60_000;
    await h.restart();
    h.manager.personal.router.adopt(id);
    await runHumanTurn(h, id, 'restart-inside-cooldown');
    let state = h.manager.autoCompact.status(id);
    assert.equal(state.cooldownUntil, firstCooldown, 'replaying the old pendingVerify must not extend cooldown');
    assert.equal(state.ineffectiveStreak, 1);
    assert.equal(autoDoneCount(), 1);

    clock = firstCooldown;
    await runHumanTurn(h, id, 'second-attempt');
    assert.equal(autoDoneCount(), 2);
    ordinaryUsed = null;
    await runHumanTurn(h, id, 'second-verification-opens-circuit');
    state = h.manager.autoCompact.status(id);
    assert.equal(state.ineffectiveStreak, 2);
    assert.equal(state.circuitOpen, true);

    h.store.appendEvent(id, null, 'usage.updated', { used: null, size: 1_000_000 });
    await h.restart();
    h.manager.personal.router.adopt(id);
    await runHumanTurn(h, id, 'restart-with-unknown-usage');
    assert.equal(autoDoneCount(), 2);
    assert.equal(h.manager.autoCompact.status(id).circuitOpen, true, 'unknown/low usage cannot clear a restored circuit');
  } finally {
    await h.close();
  }
});

for (const restartBeforeRelease of [false, true]) {
  test(`manual /compact clears circuit and watermark ${restartBeforeRelease ? 'after restart' : 'in the same process'}`, { timeout: 30_000 }, async () => {
    let clock = Date.now();
    const h = await harness({
      compact: 'timeout', autoCompactTimeoutMs: 30, now: () => clock, ordinaryUsed: 400_000,
    });
    const id = restartBeforeRelease
      ? 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
      : 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    try {
      seedThread(h.store, id, 400_000, h.workdir);
      h.manager.personal.router.adopt(id);
      await runHumanTurn(h, id, 'one');
      clock += COMPACTION_FAILURE_COOLDOWN_MS;
      await runHumanTurn(h, id, 'two');
      assert.equal(h.manager.autoCompact.status(id).circuitOpen, true);
      const autoDone = h.store.listEventsOfType(id, 'turn.done').filter(e => e.data.autoCompact === true).at(-1)!;

      h.setCompact('ok');
      await runHumanTurn(h, id, '/compact');
      let state = h.manager.autoCompact.status(id);
      assert.equal(state.circuitOpen, false);
      assert.equal(state.cooldownUntil, null);
      assert.equal(state.lastCompactedSeq, null);
      const manualSeq = h.store.lastManualCompactStartSeq(id);
      assert.ok(manualSeq != null && manualSeq > autoDone.seq);

      h.store.appendEvent(id, null, 'usage.updated', { used: 400_000, size: 1_000_000 });
      if (restartBeforeRelease) {
        await h.restart();
        h.manager.personal.router.adopt(id);
      }
      await runHumanTurn(h, id, 'after-manual-reset');
      const autoDoneCount = h.store.listEventsOfType(id, 'turn.done').filter(e => e.data.autoCompact === true).length;
      assert.equal(autoDoneCount, 3, 'the next high reading can run automatic compaction again');
    } finally {
      await h.close();
    }
  });
}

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
