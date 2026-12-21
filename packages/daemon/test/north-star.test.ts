import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.js';
import { createHttpServer } from '../src/http.js';
import type { ThreadManager } from '../src/threads.js';
import type { EventType } from '../src/events.js';
import {
  NORTH_STAR_SINCE_KEY,
  northStarSummary,
  readNorthStar,
  type NorthStarPushHistory,
} from '../src/north-star.js';

const NOW = new Date(2026, 11, 17, 15, 0, 0);
const at = (dayOffset: number, hour: number, minute = 0): string =>
  new Date(2026, 11, 17 + dayOffset, hour, minute, 0, 0).toISOString();
const NOW_MS = NOW.getTime();
const SINCE = at(-7, 0);

function fixture(sinceAt: string | null = SINCE) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-north-star-'));
  const store = new Store(dir);
  if (sinceAt) store.saveHubSetting(NORTH_STAR_SINCE_KEY, { at: sinceAt, version: 1 });
  return {
    dir,
    store,
    cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

function addThread(store: Store, id: string, options: {
  agent?: string;
  forkGroup?: string | null;
  forkedFrom?: string | null;
  supervised?: boolean;
  createdAt?: string;
} = {}): void {
  store.createThread({
    id,
    agent: options.agent ?? 'claude',
    cwd: join(tmpdir(), 'calli-north-star'),
    title: id,
    permissionMode: 'auto_edit',
    model: null,
    effort: null,
    forkGroup: options.forkGroup ?? null,
    forkedFrom: options.forkedFrom ?? null,
    supervised: options.supervised ?? false,
  });
  // Tests backdate events; give ordinary threads a creation boundary before them, as in production.
  store.db.prepare('UPDATE threads SET created_at = ? WHERE id = ?').run(options.createdAt ?? at(-30, 0), id);
}

function addEvent(
  store: Store,
  threadId: string,
  turnId: string,
  type: EventType,
  data: Record<string, unknown>,
  ts: string,
): void {
  const event = store.appendEvent(threadId, turnId, type, data);
  store.db.prepare('UPDATE events SET ts = ? WHERE thread_id = ? AND seq = ?')
    .run(ts, threadId, event.seq);
}

function pushHistory(records: NorthStarPushHistory['records'] = [], startedAt = at(-1, 0)): NorthStarPushHistory {
  return { startedAt, records, limit: 20 };
}

test('softfail observation events are counted once per emitted episode in report, daily and summary', () => {
  const f = fixture();
  try {
    addThread(f.store, 'main');
    addThread(f.store, 'worker', { forkGroup: 'topic', forkedFrom: 'main', supervised: true });
    addEvent(f.store, 'worker', 's1', 'softfail.signal' as EventType, { signal: 'tool_loop', reason: 'tool_loop:4_consecutive' }, at(0, 9));
    addEvent(f.store, 'worker', 's2', 'softfail.signal' as EventType, { signal: 'zero_progress', reason: 'zero_progress:4_turns' }, at(0, 10));
    addEvent(f.store, 'main', 's3', 'softfail.signal' as EventType, { signal: 'zero_progress', reason: 'zero_progress:4_turns' }, at(-1, 10));
    addEvent(f.store, 'worker', 's4', 'softfail.signal' as EventType, { signal: 'unknown' }, at(0, 11));

    const report = readNorthStar(f.store, { now: NOW_MS, days: 7, mainThreadId: 'main' });
    assert.deepEqual(report.softFailures, {
      total: 3, toolLoop: 1, zeroProgress: 2, affectedThreads: 2,
    });
    assert.deepEqual(report.daily.find(day => day.date === '2026-12-17')?.softFailures, {
      total: 2, toolLoop: 1, zeroProgress: 1, affectedThreads: 1,
    });
    assert.deepEqual(report.daily.find(day => day.date === '2026-12-16')?.softFailures, {
      total: 1, toolLoop: 0, zeroProgress: 1, affectedThreads: 1,
    });
    assert.deepEqual(northStarSummary(report).softFailures, report.softFailures);
  } finally {
    f.cleanup();
  }
});

test('counts only requests and pushes that reach the person, with repeat and pending diagnostics', () => {
  const f = fixture();
  try {
    addThread(f.store, 'main');
    addThread(f.store, 'worker', { agent: 'pi', forkGroup: 'topic', forkedFrom: 'main', supervised: true });
    addThread(f.store, 'other');

    addEvent(f.store, 'main', 'a1', 'approval.request', { approvalId: 'a1', title: 'Allow write' }, at(0, 10));
    addEvent(f.store, 'other', 'p1', 'input.request', { inputId: 'p1', kind: 'plan', questions: [] }, at(0, 11));
    addEvent(f.store, 'main', 'q1', 'input.request', { inputId: 'q1', kind: 'question', questions: [] }, at(0, 9, 30));
    addEvent(f.store, 'main', 'q1', 'input.resolved', { inputId: 'q1', answer: { answers: {} }, userOrigin: 'person' }, at(0, 9, 31));
    addEvent(f.store, 'main', 'q-auto', 'input.request', { inputId: 'q-auto', kind: 'question', auto: { answers: {} }, questions: [] }, at(0, 9, 40));
    addEvent(f.store, 'worker', 'a2', 'approval.request', { approvalId: 'a2', title: 'Allow read' }, at(0, 10, 10));
    addEvent(f.store, 'worker', 'a2', 'approval.resolved', {
      approvalId: 'a2', decision: { optionId: 'allow_once' }, answeredBy: { kind: 'supervisor', threadId: 'main' },
    }, at(0, 10, 11));
    addEvent(f.store, 'main', 'err1', 'turn.error', { message: 'final failure', code: 'failed' }, at(0, 11, 30));

    const report = readNorthStar(f.store, {
      now: NOW_MS,
      mainThreadId: 'main',
      push: pushHistory([
        { at: at(0, 12), kind: 'done', threadId: 'main', result: 'sent' },
        { at: at(0, 12, 1), kind: 'notice', threadId: null, result: 'sent' },
        { at: at(0, 12, 2), kind: 'done', threadId: 'main', result: 'dropped' },
        { at: at(0, 12, 3), kind: 'failure', threadId: 'main', result: 'sent' },
        { at: at(0, 12, 4), kind: 'approval', threadId: 'main', result: 'sent' },
        { at: at(0, 12, 5), kind: 'test', threadId: null, result: 'sent' },
      ]),
    });

    assert.equal(report.partial, false);
    assert.deepEqual(report.coverage.gaps, []);
    assert.equal(report.interruptions.approvals, 2);
    assert.equal(report.interruptions.questions, 1);
    assert.equal(report.interruptions.pushNotices, 2);
    assert.equal(report.interruptions.errorAttention, 1);
    assert.equal(report.interruptions.total, 6);
    assert.equal(report.interruptions.supervisorHandled, 1);
    assert.equal(report.interruptions.mutedChildSaved, null);
    assert.equal(report.interruptions.repeatedSources, 1);
    assert.equal(report.interruptions.repeatedItems, 3);
    assert.deepEqual(report.interruptions.pendingApprovals, { count: 2, oldestWaitSec: 18_000 });
    assert.equal(report.interruptions.topSources.length, 2);
    assert.deepEqual(report.interruptions.topSources[0], {
      threadId: 'main', title: 'main', category: 'mainOrSupervising', count: 4,
    });
    assert.equal(report.interruptions.topSources[1]?.threadId, 'other');
  } finally {
    f.cleanup();
  }
});

test('readonly gate approvals are automatic and never counted as human interruptions', () => {
  const f = fixture();
  try {
    addThread(f.store, 'main');
    addEvent(f.store, 'main', 't1', 'approval.request', {
      approvalId: 'gate-request-flag', title: 'git status', autoResolved: true,
    }, at(0, 10));
    addEvent(f.store, 'main', 't1', 'approval.resolved', {
      approvalId: 'gate-request-flag', decision: { optionId: 'allow-once' }, answeredBy: { kind: 'readonly_gate' },
    }, at(0, 10, 1));
    addEvent(f.store, 'main', 't1', 'approval.request', {
      approvalId: 'gate-request-answer', title: 'rm -rf out',
    }, at(0, 10, 2));
    addEvent(f.store, 'main', 't1', 'approval.resolved', {
      approvalId: 'gate-request-answer', decision: { optionId: 'reject-once' }, answeredBy: { kind: 'readonly_gate' },
    }, at(0, 10, 3));
    addEvent(f.store, 'main', 't1', 'approval.request', {
      approvalId: 'human-request', title: 'python3 -c inline',
    }, at(0, 10, 4));

    const report = readNorthStar(f.store, { now: NOW_MS, mainThreadId: 'main', push: pushHistory() });
    assert.equal(report.interruptions.approvals, 1, 'only the uncertain human request counts');
    assert.equal(report.interruptions.questions, 0);
    assert.equal(report.interruptions.total, 1);
    assert.equal(report.interruptions.pendingApprovals.count, 1, 'the uncertain request still waits');
    assert.ok((report.interruptions.pendingApprovals.oldestWaitSec ?? 0) > 0);
  } finally {
    f.cleanup();
  }
});

test('availability splits by scope and agent, classifies failures and keeps an empty rate null', () => {
  const f = fixture();
  const empty = fixture();
  try {
    addThread(f.store, 'main', { agent: 'claude' });
    addThread(f.store, 'worker', { agent: 'pi', forkGroup: 'topic', forkedFrom: 'main', supervised: true });
    addThread(f.store, 'other', { agent: 'claude' });

    addEvent(f.store, 'main', 't1', 'turn.started', { text: 'one' }, at(0, 10));
    addEvent(f.store, 'main', 't1', 'turn.done', { stopReason: 'end_turn' }, at(0, 10, 1));
    addEvent(f.store, 'main', 't2', 'turn.started', { text: 'two' }, at(0, 11));
    addEvent(f.store, 'main', 't2', 'turn.error', { message: 'quota exhausted', code: 'quota' }, at(0, 11, 1));
    addEvent(f.store, 'worker', 't3', 'turn.started', { text: 'three' }, at(0, 12));
    addEvent(f.store, 'worker', 't3', 'turn.error', { message: 'request timed out', code: 'timeout' }, at(0, 12, 1));
    addEvent(f.store, 'worker', 't4', 'turn.started', { text: 'four' }, at(0, 13));
    addEvent(f.store, 'worker', 't4', 'turn.done', { stopReason: 'cancelled' }, at(0, 13, 1));
    addEvent(f.store, 'other', 't5', 'turn.started', { text: 'five' }, at(0, 14));

    const report = readNorthStar(f.store, { now: NOW_MS, mainThreadId: 'main', push: pushHistory() });
    assert.deepEqual(report.availability, {
      attempts: 5, ok: 1, failed: 2, interrupted: 1, unknown: 1, rate: 0.2,
      byScope: {
        mainOrSupervising: { attempts: 2, ok: 1, failed: 1, interrupted: 0, unknown: 0, rate: 0.5 },
        worker: { attempts: 2, ok: 0, failed: 1, interrupted: 1, unknown: 0, rate: 0 },
        other: { attempts: 1, ok: 0, failed: 0, interrupted: 0, unknown: 1, rate: 0 },
      },
      byAgent: [
        { agent: 'claude', attempts: 3, ok: 1, failed: 1, interrupted: 0, unknown: 1, rate: 0.333 },
        { agent: 'pi', attempts: 2, ok: 0, failed: 1, interrupted: 1, unknown: 0, rate: 0 },
      ],
      failureReasons: { timeout: 1, quota: 1, offline: 0, auth: 0, other: 0 },
    });

    addThread(empty.store, 'idle');
    const none = readNorthStar(empty.store, { now: NOW_MS, mainThreadId: 'idle', push: pushHistory() });
    assert.equal(none.availability.attempts, 0);
    assert.equal(none.availability.rate, null);
    assert.equal(none.availability.byScope.mainOrSupervising.rate, null);
    assert.deepEqual(none.availability.byAgent, []);

    addThread(empty.store, 'interrupted');
    addEvent(empty.store, 'interrupted', 'i1', 'turn.started', { text: 'interrupted' }, at(0, 14));
    addEvent(empty.store, 'interrupted', 'i1', 'turn.interrupted', { code: 'interrupted' }, at(0, 14, 1));
    const interrupted = readNorthStar(empty.store, { now: NOW_MS, mainThreadId: 'interrupted', push: pushHistory() });
    assert.equal(interrupted.availability.attempts, 1);
    assert.equal(interrupted.availability.interrupted, 1);
    assert.equal(interrupted.availability.failed, 0);
    assert.equal(interrupted.availability.rate, 0);
  } finally {
    f.cleanup();
    empty.cleanup();
  }
});

test('windows before recording or before retained push history are partial and never fake zero', () => {
  const before = fixture(at(0, 12));
  const restarted = fixture();
  const unavailable = fixture();
  const complete = fixture();
  try {
    addThread(before.store, 'main');
    const early = readNorthStar(before.store, { now: NOW_MS, mainThreadId: 'main', push: pushHistory() });
    assert.equal(early.partial, true);
    assert.equal(early.coverage.beforeSince, true);
    assert.ok(early.coverage.gaps.includes('before_recording'));
    assert.equal(early.interruptions.totalLowerBound, true);

    addThread(restarted.store, 'main');
    const afterRestart = readNorthStar(restarted.store, {
      now: NOW_MS, mainThreadId: 'main', push: pushHistory([], at(0, 8)),
    });
    assert.equal(afterRestart.partial, true);
    assert.equal(afterRestart.coverage.push.state, 'partial');
    assert.equal(afterRestart.interruptions.pushNotices, null);
    assert.ok(afterRestart.coverage.gaps.includes('push_history'));

    addThread(unavailable.store, 'main');
    const noPush = readNorthStar(unavailable.store, { now: NOW_MS, mainThreadId: 'main', push: null });
    assert.equal(noPush.coverage.push.state, 'unavailable');
    assert.equal(noPush.interruptions.pushNotices, null);
    assert.ok(noPush.coverage.gaps.includes('push_unavailable'));

    addThread(complete.store, 'main');
    const covered = readNorthStar(complete.store, { now: NOW_MS, mainThreadId: 'main', push: pushHistory() });
    assert.equal(covered.partial, false);
    assert.equal(covered.interruptions.pushNotices, 0, 'a covered empty push log is a real zero');
  } finally {
    before.cleanup();
    restarted.cleanup();
    unavailable.cleanup();
    complete.cleanup();
  }
});

test('fork-copied history is not counted as new requests or turns in the copy', () => {
  const f = fixture();
  try {
    addThread(f.store, 'source');
    addThread(f.store, 'fork', {
      forkGroup: 'family', forkedFrom: 'source', supervised: true, createdAt: at(0, 10, 30),
    });
    addEvent(f.store, 'source', 'old-approval', 'approval.request', { approvalId: 'old-approval' }, at(0, 10));
    addEvent(f.store, 'source', 'old-turn', 'turn.started', { text: 'old' }, at(0, 10, 1));
    addEvent(f.store, 'source', 'old-turn', 'turn.done', { stopReason: 'end_turn' }, at(0, 10, 2));
    f.store.copyEvents('source', 'fork');

    addEvent(f.store, 'fork', 'new-approval', 'approval.request', { approvalId: 'new-approval' }, at(0, 11));
    addEvent(f.store, 'fork', 'new-turn', 'turn.started', { text: 'new' }, at(0, 11, 1));
    addEvent(f.store, 'fork', 'new-turn', 'turn.done', { stopReason: 'end_turn' }, at(0, 11, 2));

    const report = readNorthStar(f.store, { now: NOW_MS, mainThreadId: 'source', push: pushHistory() });
    assert.equal(report.interruptions.approvals, 2, 'one original and one new request, not the copied original');
    assert.equal(report.availability.attempts, 2, 'one original turn and one new turn, not the copied turn');
    assert.equal(report.availability.ok, 2);
    assert.equal(report.interruptions.pendingApprovals.count, 2, 'the copied unresolved request is not pending in the fork');
  } finally {
    f.cleanup();
  }
});

test('seven-day push coverage stays unknown globally while covered recent days keep their counts', () => {
  const f = fixture();
  try {
    addThread(f.store, 'main');
    const report = readNorthStar(f.store, {
      now: NOW_MS,
      days: 7,
      mainThreadId: 'main',
      push: pushHistory([
        { at: at(0, 12), kind: 'done', threadId: 'main', result: 'sent' },
      ], at(-2, 10)),
    });
    assert.equal(report.partial, true);
    assert.equal(report.interruptions.pushNotices, null);
    assert.equal(report.interruptions.knownPushNotices, 1);
    assert.equal(report.interruptions.total, 1, 'the retained push is a known lower-bound item');

    const today = report.daily.find(day => day.date === '2026-12-17');
    const yesterday = report.daily.find(day => day.date === '2026-12-16');
    const secondDayAgo = report.daily.find(day => day.date === '2026-12-15');
    assert.equal(today?.interruptions.pushNotices, 1);
    assert.equal(yesterday?.interruptions.pushNotices, 0, 'a fully covered empty day is a real zero');
    assert.equal(secondDayAgo?.interruptions.pushNotices, null, 'the process started mid-day two days ago');
  } finally {
    f.cleanup();
  }
});

test('seven-day readout returns local daily rows and the HTTP route validates days', async () => {
  const f = fixture();
  let server: ReturnType<typeof createHttpServer> | null = null;
  try {
    addThread(f.store, 'main');
    addEvent(f.store, 'main', 'd15', 'approval.request', { approvalId: 'd15' }, at(-2, 10));
    addEvent(f.store, 'main', 'd16', 'input.request', { inputId: 'd16', kind: 'question', questions: [] }, at(-1, 11));
    addEvent(f.store, 'main', 'd17', 'turn.error', { message: 'boom', code: 'failed' }, at(0, 12));

    const report = readNorthStar(f.store, { now: NOW_MS, days: 7, mainThreadId: 'main', push: pushHistory() });
    assert.equal(report.daily.length, 7);
    assert.deepEqual(report.daily.map(day => day.date), [
      '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17',
    ]);
    assert.equal(report.daily.find(day => day.date === '2026-12-15')?.interruptions.approvals, 1);
    assert.equal(report.daily.find(day => day.date === '2026-12-16')?.interruptions.questions, 1);
    assert.equal(report.daily.find(day => day.date === '2026-12-17')?.interruptions.errorAttention, 1);
    assert.equal(report.daily.reduce((sum, day) => sum + day.interruptions.total, 0), 3);

    const token = 'test-north-star-token';
    const manager = {
      store: f.store,
      personal: { router: { status: () => ({ threadId: 'main' }) } },
    } as unknown as ThreadManager;
    server = createHttpServer({ manager, token, webDir: null, version: 'test' });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = (path: string) => fetch(base + path, { headers: { Authorization: `Bearer ${token}` } });

    assert.equal((await fetch(base + '/api/north-star')).status, 401);
    for (const days of ['0', '2', '8', 'abc', '1.0', '']) {
      assert.equal((await get(`/api/north-star?days=${encodeURIComponent(days)}`)).status, 400, `days=${days}`);
    }
    const todayResponse = await get('/api/north-star');
    assert.equal(todayResponse.status, 200);
    const today = await todayResponse.json() as any;
    assert.equal(today.days, 1);
    assert.equal(today.daily.length, 1);

    const weekResponse = await get('/api/north-star?days=7');
    assert.equal(weekResponse.status, 200);
    const week = await weekResponse.json() as any;
    assert.equal(week.days, 7);
    assert.equal(week.daily.length, 7);

    const summaryResponse = await get('/api/north-star?days=7&view=summary');
    assert.equal(summaryResponse.status, 200);
    const summary = await summaryResponse.json() as any;
    assert.equal(summary.daily, undefined);
    assert.equal(summary.interruptions.approvals, undefined);
    assert.equal(summary.interruptions.pendingApprovals.count, 1);
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    f.cleanup();
  }
});
