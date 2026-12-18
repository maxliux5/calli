import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'calli-history-index-'));
  const store = new Store(dir);
  store.createThread({ id: 'thread', agent: 'pi', cwd: dir, title: 'thread', agentSessionId: null, permissionMode: 'default', model: null, effort: null });
  const add = (turn: string | null, type: any, data: Record<string, unknown>) => store.appendEvent('thread', turn, type, data);
  const db = (store as any).db;
  return { store, add, db, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** The pre-change predicate, kept here as the equivalence reference for the indexed UNION ALL. */
function legacyStarts(db: any, thread: string, end: number, after: number, order: 'ASC' | 'DESC') {
  return db.prepare(`SELECT e.seq, e.turn_id FROM events e
    WHERE e.thread_id=? AND e.seq<? AND e.seq>? AND e.type IN ('turn.started', 'voice.message', 'voice.closed')
      AND NOT (e.type='voice.message' AND EXISTS (
        SELECT 1 FROM events closed WHERE closed.thread_id=e.thread_id AND closed.type='voice.closed'
        AND e.seq BETWEEN json_extract(closed.data, '$.startSeq') AND json_extract(closed.data, '$.endSeq')))
      AND (e.type IN ('turn.started', 'voice.closed') OR e.type='voice.message' AND COALESCE((
        SELECT b.type FROM events b WHERE b.thread_id=e.thread_id AND b.seq<e.seq
        AND b.type IN ('turn.started', 'turn.done', 'turn.error') ORDER BY b.seq DESC LIMIT 1
      ), '')<>'turn.started')
    ORDER BY e.seq ${order} LIMIT 9`).all(thread, end, after);
}

test('indexed start boundaries match the legacy voice/turn predicate for cursors and direction', () => {
  const f = fixture();
  try {
    const marks: number[] = [];
    for (let i = 0; i < 10; i++) {
      if (i > 0) {
        marks.push(f.add(null, 'voice.message', { itemId: `outside-${i}`, text: `outside ${i}`, final: true }).seq);
        if (i % 2 === 0) {
          const a = f.add(null, 'voice.message', { itemId: `hidden-a-${i}`, text: 'hidden', final: true });
          const b = f.add(null, 'voice.message', { itemId: `hidden-b-${i}`, text: 'hidden', final: true });
          f.add(null, 'voice.closed', { sessionId: `call-${i}`, startSeq: a.seq, endSeq: b.seq });
        }
      }
      f.add(`t${i}`, 'turn.started', { text: `question ${i}` });
      f.add(null, 'voice.message', { itemId: `during-${i}`, text: 'speech during work', final: true });
      f.add(`t${i}`, 'message.delta', { text: `answer ${i}` });
      f.add(`t${i}`, 'turn.done', {});
    }
    const latest = f.store.history.latest('thread');
    const ends = [latest + 1, marks[4] + 1, marks[8] + 1, 1];
    const afters = [0, marks[0], marks[3], marks[7], latest];
    for (const order of ['ASC', 'DESC'] as const) {
      for (const end of ends) {
        for (const after of afters) {
          const expected = legacyStarts(f.db, 'thread', end, after, order);
          const actual = (f.store.history as any).starts('thread', end, after, order);
          assert.deepEqual(actual, expected, `${order} end=${end} after=${after}`);
        }
      }
    }
  } finally { f.close(); }
});

test('handover summaries keep exact version/done on covered and cold logs and page important decisions', async () => {
  const f = fixture();
  try {
    f.add('old', 'turn.started', { text: 'old' });
    f.add('old', 'approval.request', { approvalId: 'old-decision', title: 'Old', options: [] });
    f.add('old', 'turn.done', {});
    const start = f.add('summary', 'turn.started', { text: 'prompt', handover: 'pi2', handoverLabel: 'Agent 2' });
    f.add('summary', 'reasoning.delta', { text: 'thinking '.repeat(100) });
    f.add('summary', 'reasoning.delta', { text: 'more' });
    f.add('summary', 'approval.request', { approvalId: 'new-decision', title: 'Approve', options: [] });
    f.add('summary', 'message.delta', { text: 'summary answer' });
    // Another turn starts before this handover turn terminates: interleaved turns must not change
    // its version/done lookup or the page window's decision events.
    const otherStart = f.add('other', 'turn.started', { text: 'next' });
    const done = f.add('summary', 'turn.done', {});
    // Some bookkeeping can follow the terminal event with the same turn id. Version is MAX(seq),
    // not the terminal sequence, so both the projected and cold paths must retain it.
    const last = f.add('summary', 'usage.updated', { used: 1, size: 2 });
    f.add('other', 'message.delta', { text: 'next answer' });
    f.add('other', 'turn.done', {});

    const covered = f.db.prepare('SELECT 1 FROM history_coverage WHERE thread_id=? AND start_seq<=? AND end_seq>=?')
      .get('thread', start.seq, f.store.history.latest('thread'));
    assert.ok(covered, 'live-recorded fixture should have complete coverage');
    const event = f.store.history.projected(start);
    for (const cold of [false, true]) {
      if (cold) f.db.prepare('DELETE FROM history_coverage WHERE thread_id=?').run('thread');
      const marker = f.store.history.summaryEvent(event);
      assert.equal(marker.type, 'history.handover');
      assert.equal(marker.data.target, 'Agent 2');
      assert.equal(marker.data.done, true);
      assert.equal(marker.data.version, last.seq);
      assert.ok(done.seq < last.seq);
    }

    const handover = f.store.history.handoverPage('thread');
    const summary = handover.turns.find(t => t.turnId === 'summary')!;
    assert.equal(summary.status, 'ok');
    assert.equal(summary.endedAt, done.ts);
    assert.equal(summary.answer.text, 'summary answer');

    const page = await f.store.history.page('thread');
    assert.ok(page.events.some(e => e.type === 'history.handover' && e.turnId === 'summary'));
    assert.ok(page.events.some(e => e.type === 'approval.request' && e.data.approvalId === 'new-decision'));
    assert.ok(!page.events.some(e => e.data?.approvalId === 'old-decision'));
    assert.ok(otherStart.seq > start.seq);
    assert.ok(otherStart.seq < done.seq, 'the fixture is interleaved');
  } finally { f.close(); }
});
