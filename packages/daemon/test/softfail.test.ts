import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import { Workdirs } from '../src/workdirs.js';
import { AttachmentStore } from '../src/attachments.js';
import {
  canonicalToolHash,
  SOFTFAIL_MAX_SESSIONS,
  SoftFailTracker,
  type SoftFailToolCall,
  type SoftFailTurnObservation,
} from '../src/softfail.js';

const read = (path = 'a.ts'): SoftFailToolCall => ({ name: 'Read', input: { path } });
const grep = (query = 'needle'): SoftFailToolCall => ({ name: 'Grep', input: { query, path: '.' } });
const edit = (path: string, failed = false): SoftFailToolCall => ({ name: 'Edit', input: { path }, failed });

function observe(tracker: SoftFailTracker, sessionId: string, tools: SoftFailToolCall[], extra: Partial<SoftFailTurnObservation> = {}) {
  return tracker.observe({ sessionId, tools, ...extra });
}

test('canonical tool hash normalizes recursive object key order and tool name whitespace/case', () => {
  const a = canonicalToolHash(' Read ', { b: 2, a: { d: 4, c: 3 } });
  const b = canonicalToolHash('read', { a: { c: 3, d: 4 }, b: 2 });
  const c = canonicalToolHash('read', { b: 2, a: { c: 3, d: 5 } });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{64}$/);
});

test('tool_loop triggers on four consecutive identical calls and emits once per active episode', () => {
  const tracker = new SoftFailTracker();
  for (let i = 1; i <= 3; i++) {
    const result = observe(tracker, 'worker', [read()]);
    assert.equal(result.signals.length, 0, `turn ${i}`);
  }
  const fourth = observe(tracker, 'worker', [read()]);
  assert.deepEqual(fourth.signals.map(s => s.signal), ['tool_loop']);
  assert.equal(fourth.signals[0]!.streak, 4);
  assert.match(fourth.signals[0]!.reason, /4_consecutive/);

  const fifth = observe(tracker, 'worker', [read()]);
  assert.equal(fifth.signals.length, 0, 'same active episode is not emitted again');
  assert.deepEqual(fifth.active, ['tool_loop']);

  const recovered = observe(tracker, 'worker', [read('other.ts')]);
  assert.equal(recovered.signals.some(s => s.signal === 'tool_loop'), false);
  assert.ok(!recovered.active.includes('tool_loop'), 'a clean non-looping turn clears the active signal');
});

test('tool_loop triggers at five occurrences inside the 16-step sliding window', () => {
  const tracker = new SoftFailTracker();
  for (let i = 0; i < 4; i++) {
    const result = observe(tracker, 'worker', [grep(), read(`f${i}.ts`)]);
    assert.equal(result.signals.some(s => s.signal === 'tool_loop'), false, `pair ${i} has only ${i + 1} repeated grep calls`);
  }
  const fifth = observe(tracker, 'worker', [grep()]);
  assert.deepEqual(fifth.signals.map(s => s.signal), ['tool_loop']);
  assert.match(fifth.signals[0]!.reason, /5_in_16/);
});

test('ordinary polling with distinct targets does not look like a repeated tool loop', () => {
  const tracker = new SoftFailTracker();
  for (let i = 0; i < 8; i++) {
    const result = observe(tracker, 'worker', [{ name: 'StatusPoll', input: { jobId: `job-${i}` } }]);
    assert.equal(result.signals.some(s => s.signal === 'tool_loop'), false);
  }
  assert.equal(tracker.size, 1);
});

test('a new successful file-changing call breaks a read/test polling streak', () => {
  const tracker = new SoftFailTracker();
  for (let i = 0; i < 3; i++) observe(tracker, 'worker', [grep()]);
  const changed = observe(tracker, 'worker', [edit('real.ts')]);
  assert.equal(changed.signals.length, 0);
  for (let i = 0; i < 3; i++) {
    const next = observe(tracker, 'worker', [grep()]);
    assert.equal(next.signals.length, 0, 'the pre-edit streak must not survive the edit');
  }
});

test('zero_progress triggers after four completed worker turns without file-change tools', () => {
  const tracker = new SoftFailTracker();
  for (let i = 1; i <= 3; i++) {
    const result = observe(tracker, 'worker', [read(`f${i}.ts`)]);
    assert.equal(result.signals.length, 0, `turn ${i}`);
    assert.equal(result.zeroProgress, i);
  }
  const fourth = observe(tracker, 'worker', [read('f4.ts')]);
  assert.deepEqual(fourth.signals.map(s => s.signal), ['zero_progress']);
  assert.equal(fourth.signals[0]!.streak, 4);
  assert.equal(fourth.signals[0]!.reason, 'zero_progress:4_turns');

  const fifth = observe(tracker, 'worker', [read('f5.ts')]);
  assert.equal(fifth.signals.length, 0);
  assert.equal(fifth.zeroProgress, 5);

  const edited = observe(tracker, 'worker', [edit('fixed.ts')]);
  assert.equal(edited.zeroProgress, 0);
  assert.deepEqual(edited.active, []);
});

test('failed edits do not count as file-change progress', () => {
  const tracker = new SoftFailTracker();
  for (let i = 0; i < 3; i++) {
    assert.equal(observe(tracker, 'worker', [edit(`a${i}.ts`, true)]).signals.length, 0);
  }
  const fourth = observe(tracker, 'worker', [edit('a3.ts', true)]);
  assert.deepEqual(fourth.signals.map(s => s.signal), ['zero_progress']);
});

test('unfinished and error turns neither count nor reset the zero-progress streak', () => {
  const tracker = new SoftFailTracker();
  for (let i = 0; i < 6; i++) {
    const result = observe(tracker, 'worker', [], { completed: false, error: i % 2 === 0 });
    assert.equal(result.signals.length, 0);
    assert.equal(result.zeroProgress, 0);
  }
});

test('main, leader, plan, readonly, blind-review and research-readonly turns are strictly exempt', () => {
  const cases: Array<[string, Partial<SoftFailTurnObservation>]> = [
    ['main', { actor: 'main' }],
    ['leader', { isLeader: true }],
    ['plan', { planMode: true }],
    ['readonly', { readOnly: true }],
    ['blind-review', { review: true }],
    ['research-readonly-auto', { researchReadonlyAuto: true }],
    ['internal-compaction', { internal: true }],
  ];
  for (const [sessionId, extra] of cases) {
    const tracker = new SoftFailTracker();
    for (let turn = 0; turn < 8; turn++) {
      const result = observe(tracker, sessionId, [read()], extra);
      assert.equal(result.signals.some(s => s.signal === 'zero_progress'), false, `${sessionId} turn ${turn + 1}`);
      assert.equal(result.zeroProgress, 0, `${sessionId} must reset the streak`);
    }
  }
});

test('waiting-on-user turns are skipped without consuming the prior worker streak', () => {
  const tracker = new SoftFailTracker();
  for (let i = 0; i < 3; i++) observe(tracker, 'worker', [read()]);
  const waiting = observe(tracker, 'worker', [], { waitingUser: true });
  assert.equal(waiting.zeroProgress, 3);
  assert.equal(waiting.signals.length, 0);
  const next = observe(tracker, 'worker', [read('after-user.ts')]);
  assert.deepEqual(next.signals.map(s => s.signal), ['zero_progress']);
  assert.equal(next.zeroProgress, 4);
});

test('observing the same hub turn twice cannot double-count it', () => {
  const tracker = new SoftFailTracker();
  const first = observe(tracker, 'worker', [], { turnId: 'turn-1' });
  const second = observe(tracker, 'worker', [], { turnId: 'turn-1' });
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.zeroProgress, 1);
});

test('default LRU holds exactly 512 sessions and evicts the least recently used at 513', () => {
  const tracker = new SoftFailTracker();
  assert.equal(SOFTFAIL_MAX_SESSIONS, 512);
  for (let i = 0; i < 512; i++) observe(tracker, `s${i}`, [read()]);
  assert.equal(tracker.size, 512);
  assert.equal(tracker.has('s0'), true);
  observe(tracker, 's512', [read()]);
  assert.equal(tracker.size, 512);
  assert.equal(tracker.has('s0'), false);
  assert.equal(tracker.has('s1'), true);
  assert.equal(tracker.has('s512'), true);
});

test('LRU reads refresh recency so a touched session survives the next eviction', () => {
  const tracker = new SoftFailTracker({ maxSessions: 4 });
  for (let i = 0; i < 4; i++) observe(tracker, `s${i}`, [read()]);
  assert.equal(tracker.has('s0'), true);
  observe(tracker, 's0', [read('touched.ts')]);
  observe(tracker, 's4', [read()]);
  assert.equal(tracker.has('s0'), true);
  assert.equal(tracker.has('s1'), false);
});

test('ThreadManager emits one deduplicated observe-only zero_progress event after four worker turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'calli-softfail-wire-'));
  const store = new Store(dir);
  const manager = new ThreadManager(
    store,
    new Map(),
    new Workdirs([dir], join(dir, 'dirs')),
    new AttachmentStore(dir),
  );
  try {
    store.createThread({
      id: 'worker-1', agent: 'claude', cwd: dir, title: 'worker', permissionMode: 'ask', model: null, effort: null,
      supervised: true,
    });
    const emit = (type: 'turn.started' | 'tool.start' | 'turn.done', data: Record<string, unknown>, turnId: string) =>
      (manager as unknown as { emitThreadEvent(threadId: string, turnId: string, type: string, data: Record<string, unknown>): void })
        .emitThreadEvent('worker-1', turnId, type, data);

    for (let i = 1; i <= 5; i++) {
      const turnId = `turn-${i}`;
      emit('turn.started', { text: 'continue', userOrigin: 'hub' }, turnId);
      emit('tool.start', { id: `call-${i}`, tool: 'Read', kind: 'read', input: { path: `f${i}.ts` } }, turnId);
      emit('turn.done', { stopReason: 'end_turn' }, turnId);
    }

    const events = store.listEventsOfType('worker-1', 'softfail.signal' as never);
    assert.equal(events.length, 1, 'the active zero-progress episode is emitted once');
    assert.equal(events[0]!.turnId, 'turn-4');
    assert.equal(events[0]!.data.signal, 'zero_progress');
    assert.equal(events[0]!.data.mode, 'observe');
    assert.equal(events[0]!.data.action, 'none');
    assert.equal(events[0]!.data.streak, 4);
  } finally {
    await manager.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
