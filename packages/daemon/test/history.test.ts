import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import type { EventType } from '../src/events.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'calli-history-'));
  const store = new Store(dir);
  const make = (id: string) => store.createThread({ id, agent: 'pi', cwd: dir, title: id, agentSessionId: null, permissionMode: 'default', model: null, effort: null });
  make('thread');
  const add = (turn: string, type: EventType, data: Record<string, unknown>) => store.appendEvent('thread', turn, type, data);
  return { store, add, make, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('eight turns of answers exclude tools and intermediate text; work and detail are separate', async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 12; i++) {
      const turn = `t${i}`;
      f.add(turn, 'turn.started', { text: `question ${i}` });
      f.add(turn, 'message.delta', { text: 'intermediate note' });
      f.add(turn, 'reasoning.delta', { text: 'private thinking '.repeat(1000) });
      f.add(turn, 'tool.start', { id: 'call', kind: 'execute', input: { command: 'secret argument' }, title: 'run test' });
      f.add(turn, 'tool.update', { id: 'call', output: 'SUPER_LARGE_RESULT'.repeat(3000), content: [{ type: 'diff', path: 'a.ts', oldText: 'one\n', newText: 'two\nthree\n' }] });
      f.add(turn, 'tool.end', { id: 'call', status: 'completed' });
      f.add(turn, 'message.delta', { text: `final answer ${i}` });
      f.add(turn, 'turn.done', {});
    }
    const page = await f.store.history.page('thread');
    assert.equal(page.events.filter(e => e.type === 'turn.started').length, 2);
    assert.equal(page.hasOlder, true);
    assert.deepEqual(page.turnIds, Array.from({ length: 12 }, (_, i) => `t${i}`));
    const json = JSON.stringify(page);
    for (const text of ['SUPER_LARGE_RESULT', 'secret argument', 'private thinking', 'intermediate note']) assert.ok(!json.includes(text), text);
    const work = page.events.find(e => e.type === 'history.work')!;
    assert.equal(work.data.count, 1);
    assert.equal((work.data.files as any[])[0].added, 2);
    const { events: entries } = await f.store.history.work('thread', work.turnId!, work.seq);
    assert.ok(JSON.stringify(entries).includes('intermediate note'));
    assert.ok(!JSON.stringify(entries).includes('SUPER_LARGE_RESULT'));
    const tool = entries.find(e => e.type === 'history.tool.start')!;
    const detail = await f.store.history.detail('thread', tool.turnId!, (tool.data.detail as any).id);
    assert.equal((detail.input as any).command, 'secret argument');
    assert.ok(String(detail.output).startsWith('SUPER_LARGE_RESULT'));
    assert.equal((detail.content as any[])[0].newText, 'two\nthree\n');
    const older = await f.store.history.page('thread', page.nextCursor!);
    assert.equal(older.events.filter(e => e.type === 'turn.started').length, 8);
    assert.equal(older.hasOlder, true);
    const oldest = await f.store.history.page('thread', older.nextCursor!);
    assert.equal(oldest.events.filter(e => e.type === 'turn.started').length, 2);
    assert.equal(oldest.hasOlder, false);
    assert.equal(older.turnIds, undefined);
    assert.equal(oldest.nextCursor, null);
    assert.equal(page.snapshotSeq, f.store.history.latest('thread'));
  } finally { f.close(); }
});

test('cold copied history rebuilds and detail identifiers are scoped to a turn', async () => {
  const f = fixture();
  try {
    f.add('a', 'turn.started', { text: 'hi' });
    f.add('a', 'reasoning.delta', { text: 'first ' });
    f.add('a', 'reasoning.delta', { text: 'second' });
    f.add('a', 'message.delta', { text: 'answer' });
    f.add('a', 'turn.done', {});
    f.make('copy'); f.store.copyEvents('thread', 'copy');
    const page = await f.store.history.page('copy');
    const work = page.events.find(e => e.type === 'history.work')!;
    const { events: entries } = await f.store.history.work('copy', 'a', work.seq);
    const thought = entries.find(e => e.type === 'history.thought')!;
    const detail = await f.store.history.detail('copy', 'a', (thought.data.detail as any).id);
    assert.equal(detail.text, 'first second');
    await assert.rejects(f.store.history.detail('copy', 'no-such-turn', (thought.data.detail as any).id), /turn not found/);
    assert.deepEqual(await f.store.history.page('copy'), page);
  } finally { f.close(); }
});

test('reconnect replaces affected turns with summaries and keeps a final remark after a tool', async () => {
  const f = fixture();
  try {
    f.add('a', 'turn.started', { text: 'hi' });
    const before = f.add('a', 'message.delta', { text: 'last remark' }).seq;
    f.add('a', 'tool.start', { id: 't', title: 'run' });
    f.add('a', 'tool.end', { id: 't', status: 'completed', output: 'hidden output' });
    f.add('a', 'turn.done', {});
    const reconnect = await f.store.history.since('thread', before);
    assert.deepEqual(reconnect.turns, ['a']);
    assert.ok(reconnect.events.some(e => e.type === 'message.delta' && e.data.text === 'last remark'));
    assert.ok(!JSON.stringify(reconnect).includes('hidden output'));
    assert.equal(reconnect.snapshotSeq, 5);
  } finally { f.close(); }
});

test('history HTTP APIs validate scope/cursors and SSE catches up lightly then sends complete live events', async () => {
  const { createHttpServer } = await import('../src/http.js');
  const { ThreadManager } = await import('../src/threads.js');
  const { Workdirs } = await import('../src/workdirs.js');
  const { AttachmentStore } = await import('../src/attachments.js');
  const f = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'calli-history-api-'));
  const manager = new ThreadManager(f.store, new Map(), new Workdirs([dir], join(dir, 'workdirs.json'), join(dir, 'scratch')), new AttachmentStore(dir));
  const server = createHttpServer({ manager, token: 'history-test-token', webDir: null, version: 'test' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const headers = { Authorization: 'Bearer history-test-token' };
  const request = (path: string) => fetch(base + path, { headers });
  try {
    f.add('a', 'turn.started', { text: 'question' });
    f.add('a', 'tool.start', { id: 'x', input: { private: true }, title: 'run' });
    f.add('a', 'tool.end', { id: 'x', status: 'completed', output: 'private output' });
    f.add('a', 'message.delta', { text: 'answer' });
    f.add('a', 'turn.done', {});
    assert.equal((await fetch(base + '/api/threads/thread/history')).status, 401);
    assert.equal((await request('/api/threads/thread/history?before=-1')).status, 400);
    assert.equal((await request('/api/threads/missing/history')).status, 404);
    const page = await (await request('/api/threads/thread/history')).json() as any;
    const work = page.events.find((e: any) => e.type === 'history.work');
    const { events: entries } = await (await request(`/api/threads/thread/history/work?turn=a&id=${work.seq}`)).json() as any;
    const id = entries.find((e: any) => e.type === 'history.tool.start').data.detail.id;
    assert.equal((await request(`/api/threads/thread/history/detail?turn=elsewhere&id=${id}`)).status, 404);
    const detail = await (await request(`/api/threads/thread/history/detail?turn=a&id=${id}`)).json() as any;
    assert.equal(detail.output, 'private output');
    const since = f.store.history.since.bind(f.store.history);
    f.store.history.since = async (...args) => {
      const snapshot = await since(...args);
      (manager as any).emitThreadEvent('thread', 'gap', 'turn.started', { text: 'snapshot gap' });
      (manager as any).emitThreadEvent('thread', 'gap', 'tool.start', { id: 'gap-tool', input: { command: 'GAP_INPUT' } });
      (manager as any).emitThreadEvent('thread', 'gap', 'tool.end', { id: 'gap-tool', output: 'GAP_OUTPUT', status: 'completed' });
      return snapshot;
    };
    const controller = new AbortController();
    const stream = await fetch(base + '/api/threads/thread/stream?view=history&after=0', { headers, signal: controller.signal });
    const reader = stream.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.ok(first.includes('history.reset'));
    assert.ok(first.includes('answer'));
    assert.ok(!first.includes('private output'));
    let gap = first;
    while (!gap.includes('GAP_OUTPUT')) gap += new TextDecoder().decode((await reader.read()).value);
    assert.equal(gap.split('GAP_OUTPUT').length - 1, 1);
    assert.ok(gap.includes('GAP_INPUT'));
    // The initial history omits outputs; an uninterrupted connection receives them in full.
    (manager as any).emitThreadEvent('thread', 'live', 'turn.started', { text: 'next' });
    (manager as any).emitThreadEvent('thread', 'live', 'tool.start', { id: 'live-tool', input: { command: 'LIVE_INPUT' } });
    (manager as any).emitThreadEvent('thread', 'live', 'tool.end', { id: 'live-tool', status: 'completed', output: 'LIVE_OUTPUT' });
    let live = '';
    while (!live.includes('LIVE_OUTPUT')) live += new TextDecoder().decode((await reader.read()).value);
    assert.ok(live.includes('event: tool.start'));
    assert.ok(live.includes('LIVE_INPUT'));
    assert.ok(live.includes('event: tool.end'));
    controller.abort();
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    f.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('large work blocks and text details paginate with a stable version; file reads omit tool output', async () => {
  const f = fixture();
  try {
    f.add('a', 'turn.started', { text: 'question' });
    f.store.transaction(() => {
      for (let i = 0; i < 205; i++) {
        f.add('a', 'tool.start', { id: String(i), title: `tool ${i}` });
        f.add('a', 'tool.end', { id: String(i), status: 'completed', ...(i === 0 ? { content: [{ type: 'text', text: 'abc'.repeat(40000) }, { type: 'diff', path: 'file.ts', oldText: null, newText: 'new' }] } : { output: 'small' }) });
      }
    });
    const page = await f.store.history.page('thread');
    const block = page.events.find(e => e.type === 'history.work')!;
    assert.equal(page.events.filter(e => e.type.startsWith('history.tool.')).length, 0);
    const work = await f.store.history.work('thread', 'a', block.seq);
    const first = work.events.find(e => e.type === 'history.tool.start')!;
    assert.equal(work.events.length, 101);
    assert.equal(work.nextCursor, 100);
    const second = await f.store.history.work('thread', 'a', first.seq, work.nextCursor!, work.version);
    assert.equal(second.events.length, 101);
    assert.equal(second.nextCursor, 200);
    const third = await f.store.history.work('thread', 'a', first.seq, second.nextCursor!, work.version);
    assert.equal(third.events.length, 6);
    assert.equal(third.nextCursor, null);
    const id = (first.data.detail as any).id;
    const detail = await f.store.history.detail('thread', 'a', id);
    assert.equal(String(detail.output).length, 65536);
    const last = await f.store.history.detail('thread', 'a', id, Number(detail.nextCursor), Number(detail.version));
    assert.equal(String(last.output).length, 120000 - 65536);
    assert.equal(String(detail.output) + String(last.output), 'abc'.repeat(40000));
    assert.equal(last.nextCursor, null);
    const file = await f.store.history.detail('thread', 'a', id, 0, undefined, 'file.ts');
    assert.equal(file.output, undefined);
    assert.equal((file.content as any[])[0].newText, 'new');
    f.add('a', 'tool.update', { id: '0', output: 'new version' });
    await assert.rejects(f.store.history.detail('thread', 'a', id, 65536, Number(detail.version)), /detail changed/);
    // Work continuation survives a version bump: the entry list only grows, so a stale cursor
    // still names the same window and the answer carries the current version.
    const shifted = await f.store.history.work('thread', 'a', first.seq, 100, work.version);
    assert.equal(shifted.version > Number(work.version), true);
    assert.equal(shifted.events.filter(e => e.type === 'history.tool.start').length, 100);
    assert.equal(shifted.nextCursor, 200);
  } finally { f.close(); }
});

test('batched thinking replay keeps a stable reference and transactions roll projections back', async () => {
  const f = fixture();
  try {
    f.add('a', 'turn.started', { text: 'question' });
    const a = f.add('a', 'reasoning.delta', { text: 'a' });
    const b = f.add('a', 'reasoning.delta', { text: 'b' });
    f.add('a', 'reasoning.delta', { text: 'c' });
    assert.equal((f.store.history.projected(a).data.detail as any).id, a.seq);
    assert.equal((f.store.history.projected(b).data.detail as any).id, a.seq);
    assert.throws(() => f.store.transaction(() => { f.add('a', 'tool.start', { id: 'rolled-back' }); throw new Error('rollback'); }), /rollback/);
    f.add('a', 'message.delta', { text: 'answer' });
    f.add('a', 'turn.done', {});
    const page = await f.store.history.page('thread');
    assert.ok(!JSON.stringify(page).includes('rolled-back'));
    assert.equal((await f.store.history.detail('thread', 'a', a.seq)).text, 'abc');
  } finally { f.close(); }
});

test('only pending approvals expose decision payloads and usage survives pagination', async () => {
  const f = fixture();
  try {
    f.add('old', 'turn.started', { text: 'older' });
    f.add('old', 'usage.updated', { used: 123, size: 1000 });
    f.add('old', 'turn.done', {});
    for (let i = 0; i < 8; i++) {
      f.add(`t${i}`, 'turn.started', { text: 'question' });
      f.add(`t${i}`, 'approval.request', { approvalId: `approve-${i}`, title: 'edit', toolCall: { content: [{ type: 'diff', path: 'file', newText: 'APPROVAL_SECRET' }] }, options: [] });
      if (i < 7) {
        f.add(`t${i}`, 'approval.resolved', { approvalId: `approve-${i}`, decision: { optionId: 'allow' } });
        f.add(`t${i}`, 'turn.done', {});
      }
    }
    let page = await f.store.history.page('thread');
    assert.equal(page.events.find(e => e.type === 'usage.updated')?.data.used, 123);
    assert.equal(page.events.filter(e => e.type === 'approval.request' && e.data.toolCall).length, 1);
    f.add('t7', 'approval.resolved', { approvalId: 'approve-7', decision: { optionId: 'allow' } });
    f.add('t7', 'turn.done', {});
    page = await f.store.history.page('thread');
    assert.ok(!JSON.stringify(page).includes('APPROVAL_SECRET'));
  } finally { f.close(); }
});

test('a missing coverage marker does not trigger repair on the summary path', async () => {
  const f = fixture();
  try {
    f.add('a', 'turn.started', { text: 'question' });
    f.add('a', 'tool.start', { id: 'tool' });
    f.add('a', 'tool.end', { id: 'tool', status: 'completed', output: 'output' });
    f.add('a', 'turn.done', {});
    const db = (f.store as any).db as import('node:sqlite').DatabaseSync;
    db.prepare('DELETE FROM history_coverage WHERE thread_id=?').run('thread');
    await f.store.history.page('thread');
    const coverage = db.prepare('SELECT start_seq, end_seq FROM history_coverage WHERE thread_id=?').get('thread');
    assert.equal(coverage, undefined);
    await f.store.history.work('thread', 'a', 2);
    assert.equal(db.prepare('SELECT end_seq FROM history_coverage WHERE thread_id=?').get('thread')?.end_seq, 4);
  } finally { f.close(); }
});

test('a forked side chat reads only the new turns after its inherited boundary', async () => {
  const f = fixture();
  try {
    f.add('inherited', 'turn.started', { text: 'inherited question' });
    f.add('inherited', 'message.delta', { text: 'inherited answer' });
    f.add('inherited', 'turn.done', {});
    const boundary = f.store.history.latest('thread');
    assert.deepEqual((await f.store.history.page('thread', undefined, boundary)).events, []);
    f.add('side', 'turn.started', { text: 'side question' });
    f.add('side', 'message.delta', { text: 'side answer' });
    f.add('side', 'turn.done', {});
    const page = await f.store.history.page('thread', undefined, boundary);
    assert.ok(page.events.every(e => e.seq > boundary));
    assert.equal(page.hasOlder, false);
    assert.equal(page.snapshotSeq, 6);
  } finally { f.close(); }
});


test('cold summary and reconnect read no tool/thinking payload and write no projection rows', async () => {
  const f = fixture();
  try {
    const db = (f.store as any).db as import('node:sqlite').DatabaseSync;
    const put = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)');
    const add = (seq: number, type: string, data: string) => put.run('thread', seq, 'cold', type, new Date(seq * 1000).toISOString(), data);
    add(1, 'turn.started', '{"text":"question"}');
    add(2, 'message.delta', '{"text":"intermediate"}');
    // Invalid payloads make accidental JSON parsing fail, even for filtering. No payload is
    // required to return an answer, its status/duration, or the number of tool calls.
    add(3, 'reasoning.delta', 'UNREAD_THINKING');
    add(4, 'tool.start', 'UNREAD_INPUT');
    add(5, 'tool.update', 'UNREAD_OUTPUT');
    add(6, 'tool.end', 'UNREAD_OUTPUT');
    add(7, 'message.delta', '{"text":"final "}');
    add(8, 'message.delta', '{"text":"answer"}');
    add(9, 'turn.done', '{}');
    const writes = Number(db.prepare('SELECT total_changes() AS n').get()!.n);
    const page = await f.store.history.page('thread');
    assert.equal(page.events.filter(e => e.type === 'message.delta').map(e => e.data.text).join(''), 'final answer');
    assert.equal(page.events.find(e => e.type === 'history.work')!.data.count, 1);
    assert.equal(page.events[0].ts, new Date(1000).toISOString());
    assert.equal(page.events.at(-1)!.ts, new Date(9000).toISOString());
    assert.ok(!JSON.stringify(page).includes('UNREAD'));
    assert.ok(!JSON.stringify(page).includes('intermediate'));
    const reconnect = await f.store.history.since('thread', 2);
    assert.deepEqual(reconnect.events, page.events);
    assert.equal(Number(db.prepare('SELECT total_changes() AS n').get()!.n), writes);
    for (const table of ['history_rows', 'history_details', 'history_turns', 'history_coverage']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n, 0);
  } finally { f.close(); }
});

test('a work placeholder says how long its stretch ran, including events that arrived after their turn ended', async () => {
  const f = fixture();
  try {
    const ts = (s: string) => `2026-10-16T${s}.000Z`;
    const { partitionHistory } = await import('../src/history.js');
    const ev = (seq: number, type: string, at: string, data: Record<string, unknown>, turnId = 'A') =>
      ({ threadId: 'thread', seq, turnId, type, ts: ts(at), data });
    const { summary } = partitionHistory([
      ev(1, 'turn.started', '09:22:49', { text: 'go' }),
      ev(2, 'history.tool.start', '09:23:00', { id: 'c1', kind: 'execute' }),
      ev(3, 'history.tool.end', '09:23:40', { id: 'c1', status: 'completed' }),
      // The daemon restarts under the turn; the ending is written, then more of the same turn arrives.
      ev(4, 'turn.error', '09:34:56', { message: 'interrupted', code: 'interrupted' }),
      ev(5, 'history.tool.start', '09:35:10', { id: 'c3', kind: 'execute' }),
      ev(6, 'history.tool.end', '09:40:27', { id: 'c3', status: 'completed' }),
    ]);
    const blocks = summary.filter(e => e.type === 'history.work');
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].data.endedAt, ts('09:23:40'), 'a stretch ends where its last tool ended');
    assert.equal(blocks[1].data.startedAt ?? blocks[1].ts, ts('09:35:10'), 'the placeholder itself starts the stretch');
    assert.equal(blocks[1].data.endedAt, ts('09:40:27'), 'events past the turn ending still measure their stretch');
  } finally { f.close(); }
});

test('the cold path also says how long each stretch ran, without waiting for projections', async () => {
  const f = fixture();
  try {
    const a = 'turn';
    f.add(a, 'turn.started', { text: 'go' });
    f.add(a, 'tool.start', { id: 'c1', kind: 'execute', title: 'run' });
    f.add(a, 'tool.update', { id: 'c1', output: 'working' });
    f.add(a, 'tool.end', { id: 'c1', status: 'completed' });
    f.add(a, 'turn.done', {});
    const events = [...f.store.iterateEvents('thread', 0)];
    const lastTool = events.filter(e => e.type === 'tool.end').at(-1)!;
    const page = await f.store.history.page('thread');
    const work = page.events.find(e => e.type === 'history.work')!;
    assert.equal(work.data.endedAt, lastTool.ts, 'the placeholder ends where the call ended, not where it began');
  } finally { f.close(); }
});

test('handover summary turns defer prompt and answer in snapshots and live events', async () => {
  const f = fixture();
  try {
    const start = f.add('summary', 'turn.started', { text: 'PROMPT_SECRET', handover: 'pi2', handoverLabel: 'Agent 2' });
    const delta = f.add('summary', 'message.delta', { text: 'SUMMARY_SECRET'.repeat(2000) });
    assert.equal(f.store.history.summaryEvent(start).type, 'history.handover');
    assert.equal(f.store.history.summaryEvent(delta).data.done, false);
    assert.ok(!JSON.stringify(f.store.history.summaryEvent(delta)).includes('SUMMARY_SECRET'));
    const approval = f.add('summary', 'approval.request', { approvalId: 'decision', title: 'Approve', options: [] });
    assert.deepEqual(f.store.history.summaryEvent(approval), approval);
    const end = f.add('summary', 'turn.done', {});
    assert.equal(f.store.history.summaryEvent(end).data.done, true);
    const page = await f.store.history.page('thread', undefined, 0);
    assert.equal(page.events[0].type, 'history.handover');
    assert.equal(page.events[0].data.target, 'Agent 2');
    assert.ok(page.events.some(e => e.type === 'approval.request'));
    assert.ok(!JSON.stringify(page).includes('SECRET'));
    assert.ok(!JSON.stringify(await f.store.history.since('thread', start.seq)).includes('SECRET'));
    const text = f.store.history.summaryText('thread', 'summary');
    assert.equal(text.prompt, 'PROMPT_SECRET'); assert.equal(text.text.length, 16000);
    assert.equal(text.nextOffset, 16000);
    const rest = f.store.history.summaryText('thread', 'summary', text.nextOffset!, text.snapshotSeq);
    assert.equal(text.text + rest.text, 'SUMMARY_SECRET'.repeat(2000));
    f.add('ordinary', 'turn.started', { text: 'hello' });
    assert.throws(() => f.store.history.summaryText('thread', 'ordinary'), /not found/);
  } finally { f.close(); }
});

test('a forward read pages a conversation from its beginning, eight turns at a time, without gaps', async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 20; i++) {
      f.add(`t${i}`, 'turn.started', { text: `question ${i}` });
      f.add(`t${i}`, 'message.delta', { text: `answer ${i}` });
      f.add(`t${i}`, 'turn.done', {});
    }
    const turnsOf = (page: Awaited<ReturnType<typeof f.store.history.page>>) => page.events.filter(e => e.type === 'turn.started').map(e => e.turnId);
    const first = await f.store.history.page('thread', undefined, 0, true);
    assert.deepEqual(turnsOf(first), Array.from({ length: 8 }, (_, i) => `t${i}`));
    assert.equal(first.hasNewer, true);
    assert.equal(first.hasOlder, false);
    const second = await f.store.history.page('thread', undefined, first.nextCursor!, true);
    assert.deepEqual(turnsOf(second), Array.from({ length: 8 }, (_, i) => `t${i + 8}`));
    assert.equal(second.hasNewer, true);
    const last = await f.store.history.page('thread', undefined, second.nextCursor!, true);
    assert.deepEqual(turnsOf(last), ['t16', 't17', 't18', 't19']);
    assert.equal(last.hasNewer, false);
    assert.equal(last.nextCursor, null);
    // A thread opening gets only its last two turns, with an older cursor; the pages before are eight each.
    const newest = await f.store.history.page('thread');
    assert.deepEqual(turnsOf(newest), ['t18', 't19']);
    assert.equal(newest.hasOlder, true);
    assert.equal(newest.hasNewer, undefined);
    const older = await f.store.history.page('thread', newest.nextCursor!);
    assert.deepEqual(turnsOf(older), Array.from({ length: 8 }, (_, i) => `t${i + 10}`));
  } finally { f.close(); }
});

test('a repeated tools-only pass starts after the tool rows it already projected and still sees later calls', async () => {
  const f = fixture();
  try {
    f.add('t0', 'turn.started', { text: 'q' });
    f.add('t0', 'tool.start', { id: 'a', kind: 'edit', title: 'edit' });
    f.add('t0', 'tool.update', { id: 'a', content: [{ type: 'diff', path: 'a.ts', oldText: 'x\n', newText: 'y\n' }] });
    f.add('t0', 'tool.end', { id: 'a', status: 'completed' });
    (f.store as any).db.prepare('DELETE FROM history_coverage').run(); // a thread whose projections are not known to be whole
    await f.store.outputSources('thread');
    const marker = () => (f.store as any).db.prepare('SELECT through FROM history_tools_through WHERE thread_id=?').get('thread')?.through;
    const first = marker();
    assert.equal(first, f.store.history.latest('thread'));
    // Drop a projection below the marker: a second pass must not look for it again.
    (f.store as any).db.prepare("DELETE FROM history_rows WHERE thread_id='thread' AND type='history.tool.end'").run();
    await f.store.outputSources('thread');
    assert.equal((f.store as any).db.prepare("SELECT COUNT(*) c FROM history_rows WHERE thread_id='thread' AND type='history.tool.end'").get().c, 0);
    (f.store as any).db.prepare('DELETE FROM history_coverage').run();
    f.add('t0', 'tool.start', { id: 'b', kind: 'edit', title: 'edit b' });
    f.add('t0', 'tool.update', { id: 'b', content: [{ type: 'diff', path: 'b.ts', oldText: 'x\n', newText: 'y\n' }] });
    const next = await f.store.outputSources('thread');
    assert.deepEqual(next.diffs.filter(d => d.data.files?.length).map(d => d.data.files![0].path).sort(), ['a.ts', 'b.ts']);
    assert.ok(marker() >= first);
  } finally { f.close(); }
});

test('a page carries only the latest usage reading of each kind', async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 2; i++) {
      f.add(`t${i}`, 'turn.started', { text: `q${i}` });
      for (let n = 0; n < 50; n++) {
        f.add(`t${i}`, 'usage.updated', { used: 1000 * i + n, size: 200_000 });
        f.add(`t${i}`, 'usage.sample', { scope: 'request', input: n, output: 1 });
      }
      f.add(`t${i}`, 'message.delta', { text: `a${i}` });
      f.add(`t${i}`, 'turn.done', {});
    }
    const page = await f.store.history.page('thread');
    const used = page.events.filter(e => e.type === 'usage.updated');
    assert.equal(used.length, 1);
    assert.equal(used[0].data.used, 1049);
    assert.equal(page.events.filter(e => e.type === 'usage.sample').length, 1);
    assert.equal(page.events.filter(e => e.type === 'turn.started').length, 2);
  } finally { f.close(); }
});

test('partitionHistory matches cancelled timeline: trailing text stays in summary while earlier notes stay in work', async () => {
  const { partitionHistory } = await import('../src/history.js');
  const ev = (seq: number, type: string, data: Record<string, unknown>, turnId: string) =>
    ({ threadId: 'thread', seq, turnId, type, ts: `2026-11-30T07:00:${String(seq).padStart(2, '0')}.000Z`, data });

  // Turn A: intermediate note before a tool, then cancelled with no trailing text -> note stays inside work block.
  const noTrailing = partitionHistory([
    ev(1, 'turn.started', { text: 'a' }, 'A'),
    ev(2, 'message.delta', { text: 'earlier note' }, 'A'),
    ev(3, 'history.tool.start', { id: 'c1', kind: 'execute' }, 'A'),
    ev(4, 'turn.done', { stopReason: 'cancelled' }, 'A'),
  ]);
  assert.ok(!noTrailing.summary.some(e => e.type === 'message.delta'), 'earlier note must not be promoted out of a cancelled work block');
  assert.ok(noTrailing.blocks.get(3)!.some(e => e.type === 'message.delta' && e.data.text === 'earlier note'));

  // Turn B: trailing text emitted after a tool, then cancelled -> trailing text stays in summary, not work block.
  const withTrailing = partitionHistory([
    ev(10, 'turn.started', { text: 'b' }, 'B'),
    ev(11, 'history.tool.start', { id: 'c2', kind: 'other' }, 'B'),
    ev(12, 'message.delta', { text: 'trailing report' }, 'B'),
    ev(13, 'history.tool.end', { id: 'c2', status: 'completed' }, 'B'),
    ev(14, 'turn.done', { stopReason: 'cancelled' }, 'B'),
  ]);
  assert.ok(withTrailing.summary.some(e => e.type === 'message.delta' && e.data.text === 'trailing report'));
  assert.ok(!withTrailing.blocks.get(11)!.some(e => e.type === 'message.delta'));
});

test('partitionHistory lifts a reply that only a one-line tail followed: the tail reads under it', async () => {
  const { partitionHistory } = await import('../src/history.js');
  const ev = (seq: number, type: string, data: Record<string, unknown>, turnId: string) =>
    ({ threadId: 'thread', seq, turnId, type, ts: `2026-11-30T07:00:${String(seq).padStart(2, '0')}.000Z`, data });

  const reply = 'The full reply, said before the closing tools. '.repeat(3);
  const { summary, blocks } = partitionHistory([
    ev(1, 'turn.started', { text: 'q' }, 'A'),
    ev(2, 'message.delta', { text: reply }, 'A'),
    ev(3, 'history.tool.start', { id: 'c1', kind: 'execute' }, 'A'),
    ev(4, 'history.tool.end', { id: 'c1', status: 'completed' }, 'A'),
    ev(5, 'message.delta', { text: '[进度] 待验收：done' }, 'A'),
    ev(6, 'turn.done', {}, 'A'),
  ]);
  // The remark stands in the summary between the block and the tail, with a paragraph break,
  // so the timeline reads them as one reply instead of folding the remark into the block.
  assert.deepEqual(summary.filter(e => e.type === 'message.delta').map(e => String(e.data.text)), [`${reply}\n\n`, '[进度] 待验收：done']);
  assert.ok(!blocks.get(3)!.some(e => e.type === 'message.delta'), 'expanding the block must not repeat the reply');

  // A closing text of its own leaves the remark folded.
  const own = partitionHistory([
    ev(11, 'turn.started', { text: 'q' }, 'B'),
    ev(12, 'message.delta', { text: reply }, 'B'),
    ev(13, 'history.tool.start', { id: 'c2', kind: 'execute' }, 'B'),
    ev(14, 'history.tool.end', { id: 'c2', status: 'completed' }, 'B'),
    ev(15, 'message.delta', { text: 'a closing of its own, long enough that it is no tail of the remark' }, 'B'),
    ev(16, 'turn.done', {}, 'B'),
  ]);
  assert.deepEqual(own.summary.filter(e => e.type === 'message.delta').map(e => String(e.data.text)), ['a closing of its own, long enough that it is no tail of the remark']);
  assert.ok(own.blocks.get(13)!.some(e => e.type === 'message.delta' && e.data.text === reply), 'the remark stays in the block');
});

test('HistoryStore projects local tool image paths onto history.work.data.images', async () => {
  const f = fixture();
  try {
    f.add('t1', 'turn.started', { text: 'capture screenshots' });
    f.add('t1', 'tool.start', { id: 'c1', kind: 'execute', title: 'shot /tmp/a.png' });
    f.add('t1', 'tool.end', {
      id: 'c1',
      status: 'completed',
      output: 'saved /tmp/a.png and /tmp/b.webp and https://example.com/skip.png',
    });
    f.add('t1', 'message.delta', { text: 'done' });
    f.add('t1', 'turn.done', {});
    const page = await f.store.history.page('thread');
    const work = page.events.find(e => e.type === 'history.work');
    assert.ok(work);
    assert.deepEqual(work.data.images, ['/tmp/a.png', '/tmp/b.webp']);
  } finally { f.close(); }
});

test('first page backtracks past trailing silent supervise turns to return two visible turns', async () => {
  const f = fixture();
  try {
    const turnsOf = (page: Awaited<ReturnType<typeof f.store.history.page>>) =>
      page.events.filter(e => e.type === 'turn.started').map(e => e.turnId);

    // Scenario A: 3 ordinary turns + 5 trailing silent supervise turns.
    for (let i = 0; i < 3; i++) {
      f.add(`q${i}`, 'turn.started', { text: `question ${i}` });
      f.add(`q${i}`, 'message.delta', { text: `answer ${i}` });
      f.add(`q${i}`, 'turn.done', {});
    }
    for (let i = 0; i < 5; i++) {
      const turn = `s${i}`;
      f.add(turn, 'turn.started', { text: `patrol ${i}`, channel: { kind: 'supervise', count: 1, mode: 'watch' } });
      f.add(turn, 'tool.start', { id: `t-${i}`, kind: 'execute', title: 'check' });
      f.add(turn, 'tool.end', { id: `t-${i}`, status: 'completed' });
      if (i % 2 === 0) {
        f.add(turn, 'supervision.action', { action: 'finish', visibility: 'silent', summary: `ok ${i}`, at: '2026-12-22T00:00:00.000Z' });
        f.add(turn, 'message.delta', { text: '常规巡检（静默模式）：无新增阻塞。' });
      }
      f.add(turn, 'turn.done', {});
    }

    const first = await f.store.history.page('thread');
    assert.deepEqual(turnsOf(first), ['q1', 'q2', 's0', 's1', 's2', 's3', 's4']);
    assert.equal(first.hasOlder, true);
    assert.deepEqual(first.turnIds, ['q0', 'q1', 'q2', 's0', 's1', 's2', 's3', 's4']);
    const q1Start = first.events.find(e => e.type === 'turn.started' && e.turnId === 'q1')!.seq;
    assert.equal(first.nextCursor, q1Start);

    const older = await f.store.history.page('thread', first.nextCursor!);
    assert.deepEqual(turnsOf(older), ['q0']);
    assert.equal(older.hasOlder, false);
    assert.equal(older.nextCursor, null);
  } finally { f.close(); }
});

test('first page caps backtracking at 20 turns on an all-silent supervise chain and keeps blockers visible', async () => {
  const f = fixture();
  try {
    const turnsOf = (page: Awaited<ReturnType<typeof f.store.history.page>>) =>
      page.events.filter(e => e.type === 'turn.started').map(e => e.turnId);

    // Scenario C: 25 consecutive silent supervise turns -> safely capped at 20 with hasOlder: true.
    for (let i = 0; i < 25; i++) {
      const turn = `s${i}`;
      f.add(turn, 'turn.started', { text: `patrol ${i}`, channel: { kind: 'supervise', count: 1, mode: 'loop' } });
      f.add(turn, 'supervision.action', { action: 'finish', visibility: 'silent', summary: `ok ${i}`, at: '2026-12-22T00:00:00.000Z' });
      f.add(turn, 'turn.done', {});
    }
    const capped = await f.store.history.page('thread');
    assert.equal(turnsOf(capped).length, 20);
    assert.deepEqual(turnsOf(capped), Array.from({ length: 20 }, (_, i) => `s${i + 5}`));
    assert.equal(capped.hasOlder, true);
    assert.ok(capped.nextCursor !== null);
    const rest = await f.store.history.page('thread', capped.nextCursor!);
    assert.deepEqual(turnsOf(rest), ['s0', 's1', 's2', 's3', 's4']);
    assert.equal(rest.hasOlder, false);

    // Supervise turns with blockers / user visibility / branch cards / running state count as visible.
    f.make('mixed');
    const addM = (turn: string, type: EventType, data: Record<string, unknown>) => f.store.appendEvent('mixed', turn, type, data);
    addM('old', 'turn.started', { text: 'old' }); addM('old', 'message.delta', { text: 'old ans' }); addM('old', 'turn.done', {});
    addM('err', 'turn.started', { text: 'p', channel: { kind: 'supervise', count: 1, mode: 'watch' } });
    addM('err', 'supervision.action', { action: 'finish', visibility: 'silent', summary: 's', at: '2026-12-22T00:00:00.000Z' });
    addM('err', 'turn.error', { message: 'boom' });
    addM('user-fin', 'turn.started', { text: 'p', channel: { kind: 'supervise', count: 1, mode: 'watch' } });
    addM('user-fin', 'supervision.action', { action: 'finish', visibility: 'user', summary: 'need you', at: '2026-12-22T00:00:00.000Z' });
    addM('user-fin', 'turn.done', {});
    addM('tail-silent', 'turn.started', { text: 'p', channel: { kind: 'supervise', count: 1, mode: 'watch' } });
    addM('tail-silent', 'supervision.action', { action: 'finish', visibility: 'silent', summary: 'ok', at: '2026-12-22T00:00:00.000Z' });
    addM('tail-silent', 'turn.done', {});

    const mixed = await f.store.history.page('mixed');
    assert.deepEqual(turnsOf(mixed), ['err', 'user-fin', 'tail-silent']);
    assert.equal(mixed.hasOlder, true);
  } finally { f.close(); }
});

test('first page with exactly 20 silent turns returns all 20 with hasOlder false', async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 20; i++) {
      const turn = `s${i}`;
      f.add(turn, 'turn.started', { text: `patrol ${i}`, channel: { kind: 'supervise', count: 1, mode: 'loop' } });
      f.add(turn, 'supervision.action', { action: 'finish', visibility: 'silent', summary: `ok ${i}`, at: '2026-12-22T00:00:00.000Z' });
      f.add(turn, 'turn.done', {});
    }
    const page = await f.store.history.page('thread');
    assert.equal(page.events.filter(e => e.type === 'turn.started').length, 20);
    assert.equal(page.hasOlder, false);
    assert.equal(page.nextCursor, null);
  } finally { f.close(); }
});

test('first page treats supervise turns with unresolved approval or branch card or active state as visible', async () => {
  const f = fixture();
  try {
    const turnsOf = (page: Awaited<ReturnType<typeof f.store.history.page>>) =>
      page.events.filter(e => e.type === 'turn.started').map(e => e.turnId);
    f.add('old', 'turn.started', { text: 'old' });
    f.add('old', 'message.delta', { text: 'old ans' });
    f.add('old', 'turn.done', {});
    f.add('ap', 'turn.started', { text: 'p', channel: { kind: 'supervise', count: 1, mode: 'watch' } });
    f.add('ap', 'approval.request', { approvalId: 'a1', title: 'run', options: [] });
    f.add('ap', 'turn.done', {});
    f.add('br', 'turn.started', { text: 'p', channel: { kind: 'supervise', count: 1, mode: 'watch' } });
    f.add('br', 'supervision.action', { action: 'branch', targetId: 'b1', targetTitle: 'branch', wake: 'created', at: '2026-12-22T00:00:00.000Z' });
    f.add('br', 'supervision.action', { action: 'finish', visibility: 'silent', summary: 's', at: '2026-12-22T00:00:00.000Z' });
    f.add('br', 'turn.done', {});
    f.add('live', 'turn.started', { text: 'p', channel: { kind: 'supervise', count: 1, mode: 'watch' } });
    f.add('live', 'supervision.action', { action: 'finish', visibility: 'silent', summary: 's', at: '2026-12-22T00:00:00.000Z' });
    const page = await f.store.history.page('thread');
    assert.deepEqual(turnsOf(page), ['br', 'live']);
    assert.equal(page.hasOlder, true);
  } finally { f.close(); }
});

test('first page preserves hasOlder when exactly PAGE_TURNS+1 scanned turns reach two visible turns', async () => {
  const f = fixture();
  try {
    const turnsOf = (page: Awaited<ReturnType<typeof f.store.history.page>>) =>
      page.events.filter(e => e.type === 'turn.started').map(e => e.turnId);
    // 1 older visible turn + 2 visible turns + 7 trailing silent turns = 10 turns total.
    // The initial PAGE_TURNS + 1 (= 9) fetch hits visible=2 on index 8; hasOlder must stay true.
    for (const turn of ['v0', 'v1', 'v2']) {
      f.add(turn, 'turn.started', { text: turn });
      f.add(turn, 'message.delta', { text: `ans ${turn}` });
      f.add(turn, 'turn.done', {});
    }
    for (let i = 1; i <= 7; i++) {
      const turn = `s${i}`;
      f.add(turn, 'turn.started', { text: `patrol ${i}`, channel: { kind: 'supervise', count: 1, mode: 'watch' } });
      f.add(turn, 'supervision.action', { action: 'finish', visibility: 'silent', summary: `ok ${i}`, at: '2026-12-22T00:00:00.000Z' });
      f.add(turn, 'turn.done', {});
    }
    const page = await f.store.history.page('thread');
    assert.deepEqual(turnsOf(page), ['v1', 'v2', 's1', 's2', 's3', 's4', 's5', 's6', 's7']);
    assert.equal(page.hasOlder, true);
    assert.notEqual(page.nextCursor, null);
    const older = await f.store.history.page('thread', page.nextCursor!);
    assert.deepEqual(turnsOf(older), ['v0']);
    assert.equal(older.hasOlder, false);
  } finally { f.close(); }
});

test('history_turns caches settled turns, skips pending interactions and oversized payloads, and invalidates on writes and edits', async () => {
  const f = fixture();
  const db = (f.store as any).db;
  try {
    // Settled turn with work block is cached with schema: 1 and served directly from history_turns.
    f.add('t1', 'turn.started', { text: 'hello' });
    f.add('t1', 'reasoning.delta', { text: 'think deep' });
    f.add('t1', 'tool.start', { id: 'tool1', title: 'ls', kind: 'execute', input: { cmd: 'ls' } });
    f.add('t1', 'tool.end', { id: 'tool1', status: 'completed', output: 'secret out' });
    f.add('t1', 'message.delta', { text: 'done 1' });
    f.add('t1', 'turn.done', {});

    const first = await f.store.history.page('thread');
    const row = db.prepare('SELECT version, data FROM history_turns WHERE thread_id=? AND turn_id=?').get('thread', 't1') as { version: number; data: string } | undefined;
    assert.ok(row, 'settled covered turn should be persisted in history_turns');
    const envelope = JSON.parse(row.data);
    assert.equal(envelope.schema, 1);
    assert.ok(Array.isArray(envelope.events));

    // Prove second read hits history_turns rather than rescanning history_rows.
    const origRows = (f.store.history as any).rows;
    let rowScans = 0;
    (f.store.history as any).rows = (...args: unknown[]) => {
      rowScans++;
      return origRows.apply(f.store.history, args);
    };
    const second = await f.store.history.page('thread');
    (f.store.history as any).rows = origRows;
    assert.equal(rowScans, 0);
    assert.deepEqual(second, first);

    // A stale schema envelope is ignored and refreshed on read.
    db.prepare('UPDATE history_turns SET data=? WHERE thread_id=? AND turn_id=?').run(JSON.stringify({ schema: 99, events: [] }), 'thread', 't1');
    const refreshed = await f.store.history.page('thread');
    assert.deepEqual(refreshed, first);
    assert.equal(JSON.parse((db.prepare('SELECT data FROM history_turns WHERE thread_id=? AND turn_id=?').get('thread', 't1') as any).data).schema, 1);

    // Unresolved approval.request / input.request / aui.card must NOT be cached.
    f.make('pending');
    for (const [turn, type, data] of [
      ['ap', 'turn.started', { text: 'q' }],
      ['ap', 'approval.request', { approvalId: 'a1', title: 'approve', options: [] }],
      ['ap', 'turn.done', {}],
      ['in', 'turn.started', { text: 'q' }],
      ['in', 'input.request', { inputId: 'i1', title: 'ask', questions: [] }],
      ['in', 'turn.done', {}],
      ['ui', 'turn.started', { text: 'q' }],
      ['ui', 'aui.card', { card: { id: 'c1', blocks: [] } }],
      ['ui', 'turn.done', {}],
    ] as Array<[string, EventType, Record<string, unknown>]>) {
      f.store.appendEvent('pending', turn, type, data);
    }
    await f.store.history.page('pending');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM history_turns WHERE thread_id=?').get('pending') as any).n, 0);

    // Oversized summary (> 512 KB) is not cached.
    f.make('huge');
    f.store.appendEvent('huge', 'turn.started', 'turn.started', { text: 'q' });
    f.store.appendEvent('huge', 'turn.started', 'message.delta', { text: 'x'.repeat(520 * 1024) });
    f.store.appendEvent('huge', 'turn.started', 'turn.done', {});
    await f.store.history.page('huge');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM history_turns WHERE thread_id=?').get('huge') as any).n, 0);

    // New event in the same turn invalidates its cache row.
    f.add('t1', 'usage.updated', { used: 10, size: 100 });
    assert.equal(db.prepare('SELECT 1 FROM history_turns WHERE thread_id=? AND turn_id=?').get('thread', 't1'), undefined);
    await f.store.history.page('thread');
    assert.ok(db.prepare('SELECT 1 FROM history_turns WHERE thread_id=? AND turn_id=?').get('thread', 't1'));

    // voice.closed invalidates thread cache rows.
    f.add(null, 'voice.closed', { sessionId: 'v1', startSeq: 1, endSeq: 2 });
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM history_turns WHERE thread_id=?').get('thread') as any).n, 0);

    // Repopulate and verify message-edits archive() clears history_turns.
    await f.store.history.page('thread');
    assert.ok(db.prepare('SELECT 1 FROM history_turns WHERE thread_id=? AND turn_id=?').get('thread', 't1'));
    f.store.messageEdits.archive('thread', 'edit-req-1', 1);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM history_turns WHERE thread_id=?').get('thread') as any).n, 0);
  } finally { f.close(); }
});

test('latestSummaryPage returns only newest visible turn, skips silent supervise wakes, and preserves usage.updated', async () => {
  const f = fixture();
  try {
    f.add('t0', 'turn.started', { text: 'older question' });
    f.add('t0', 'usage.updated', { used: 42, size: 200 });
    f.add('t0', 'message.delta', { text: 'older final' });
    f.add('t0', 'turn.done', {});

    const single = f.store.history.latestSummaryPage('thread');
    assert.equal(single.hasOlder, false);
    assert.equal(single.partialFirstPage, undefined);
    assert.equal(single.nextCursor, null);

    f.add('t1', 'turn.started', { text: 'latest question' });
    f.add('t1', 'reasoning.delta', { text: 'HIDDEN_THOUGHT' });
    f.add('t1', 'tool.start', { id: 'tool', title: 'read', kind: 'read', input: { path: 'secret' } });
    f.add('t1', 'tool.end', { id: 'tool', status: 'completed', output: 'HIDDEN_OUTPUT' });
    f.add('t1', 'message.delta', { text: 'latest final answer' });
    f.add('t1', 'turn.done', {});

    // Trailing silent supervise wakes must be skipped so we still return t1.
    for (let i = 0; i < 3; i++) {
      const turn = `s${i}`;
      f.add(turn, 'turn.started', { text: `patrol ${i}`, channel: { kind: 'supervise', count: i + 1, mode: 'watch' } });
      f.add(turn, 'supervision.action', { action: 'finish', visibility: 'silent', summary: 'ok', at: '2026-12-23T00:00:00.000Z' });
      f.add(turn, 'turn.done', {});
    }

    const summary = f.store.history.latestSummaryPage('thread');
    assert.equal(summary.hasOlder, true);
    assert.equal(summary.partialFirstPage, true);
    assert.notEqual(summary.nextCursor, null);
    assert.deepEqual(summary.events.filter(e => e.type === 'turn.started').map(e => e.turnId), ['t1', 's0', 's1', 's2']);
    assert.ok(summary.events.some(e => e.type === 'usage.updated' && e.data.used === 42));
    assert.ok(summary.events.some(e => e.type === 'history.work' && e.turnId === 't1'));
    assert.ok(summary.events.some(e => e.type === 'message.delta' && e.data.text === 'latest final answer'));
    const raw = JSON.stringify(summary);
    assert.ok(!raw.includes('HIDDEN_THOUGHT'));
    assert.ok(!raw.includes('HIDDEN_OUTPUT'));
    assert.ok(!raw.includes('older question'));
  } finally { f.close(); }
});

test('POST /api/threads/prefetch validates input, dedupes, skips 404s, and works through host proxy', async () => {
  const { createHttpServer } = await import('../src/http.js');
  const { ThreadManager } = await import('../src/threads.js');
  const { Workdirs } = await import('../src/workdirs.js');
  const { AttachmentStore } = await import('../src/attachments.js');
  const f = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'calli-prefetch-api-'));
  const manager = new ThreadManager(f.store, new Map(), new Workdirs([dir], join(dir, 'workdirs.json'), join(dir, 'scratch')), new AttachmentStore(dir));
  const proxied: string[] = [];
  const fakeHosts = {
    list: () => [],
    proxy: async (hostId: string, apiPath: string, _req: any, res: any) => {
      proxied.push(`${hostId}:${apiPath}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pages: { remote1: { events: [], snapshotSeq: 1, nextCursor: null, hasOlder: false } } }));
    },
  } as any;
  const server = createHttpServer({ manager, hosts: fakeHosts, token: 'prefetch-token', webDir: null, version: 'test' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const post = (path: string, body: unknown, auth = true) => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer prefetch-token' } : {}) },
    body: JSON.stringify(body),
  });
  try {
    f.make('t-a');
    f.store.appendEvent('t-a', 'a1', 'turn.started', { text: 'old q' });
    f.store.appendEvent('t-a', 'a1', 'message.delta', { text: 'old a' });
    f.store.appendEvent('t-a', 'a1', 'turn.done', {});
    f.store.appendEvent('t-a', 'a2', 'turn.started', { text: 'new q' });
    f.store.appendEvent('t-a', 'a2', 'reasoning.delta', { text: 'PRIVATE_THOUGHT' });
    f.store.appendEvent('t-a', 'a2', 'message.delta', { text: 'new a' });
    f.store.appendEvent('t-a', 'a2', 'turn.done', {});

    assert.equal((await post('/api/threads/prefetch', { threadIds: ['t-a'] }, false)).status, 401);
    assert.equal((await post('/api/threads/prefetch', { threadIds: 'bad' })).status, 400);
    assert.equal((await post('/api/threads/prefetch', { threadIds: Array.from({ length: 21 }, (_, i) => `id-${i}`) })).status, 400);

    const empty = await (await post('/api/threads/prefetch', { threadIds: [] })).json() as any;
    assert.deepEqual(empty, { pages: {} });

    const res = await post('/api/threads/prefetch', { threadIds: ['t-a', 't-a', 'missing-id'] });
    assert.equal(res.status, 200);
    const data = await res.json() as any;
    assert.deepEqual(Object.keys(data.pages), ['t-a']);
    assert.equal(data.pages['t-a'].partialFirstPage, true);
    assert.ok(JSON.stringify(data.pages['t-a']).includes('new a'));
    assert.ok(!JSON.stringify(data.pages['t-a']).includes('PRIVATE_THOUGHT'));
    assert.ok(!JSON.stringify(data.pages['t-a']).includes('old q'));

    // Cross-machine proxy forwards /api/hosts/:id/proxy/threads/prefetch -> /api/threads/prefetch.
    const proxyRes = await post('/api/hosts/devbox/proxy/threads/prefetch', { threadIds: ['remote1'] });
    assert.equal(proxyRes.status, 200);
    assert.deepEqual(proxied, ['devbox:/api/threads/prefetch']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    f.close(); rmSync(dir, { recursive: true, force: true });
  }
});
