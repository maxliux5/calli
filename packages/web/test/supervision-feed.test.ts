import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Thread } from '../src/api';
import { groupSupervisionItems, patrolTurnMeta, silentSupervisionTurn, topicFamilyBuckets, unseenDoneThreads } from '../src/supervision';
import type { Item } from '../src/timeline';

const answerItem = (key: string, turnId: string, targetId: string, targetTitle: string, idx: number): Item => ({
  kind: 'supervision',
  key,
  turnId,
  data: {
    action: 'answer',
    targetId,
    targetTitle,
    requestId: `req-${idx}`,
    requestKind: 'approval',
    question: `Run check ${idx}`,
    picked: '允许本次',
    allowed: true,
    reason: '本地测试',
    at: '2026-12-04T14:00:00.000Z',
  },
});

test('groupSupervisionItems merges consecutive auto-answers on the same branch and hides bare finish items', () => {
  const items: Item[] = [
    answerItem('e1', 't1', 'b1', '分支 A', 1),
    answerItem('e2', 't1', 'b1', '分支 A', 2),
    answerItem('e3', 't1', 'b1', '分支 A', 3),
    answerItem('e4', 't1', 'b2', '分支 B', 4),
    {
      kind: 'supervision',
      key: 'e5',
      turnId: 't1',
      data: { action: 'say', targetId: 'b1', targetTitle: '分支 A', interrupted: true, text: '继续修', at: '2026-12-04T14:00:01.000Z' },
    },
    answerItem('e6', 't1', 'b1', '分支 A', 5),
    {
      kind: 'supervision',
      key: 'e7',
      turnId: 't1',
      data: { action: 'finish', visibility: 'silent', summary: 'done', at: '2026-12-04T14:00:02.000Z' },
    },
  ];

  const grouped = groupSupervisionItems(items);
  assert.equal(grouped.length, 4);
  assert.equal(grouped[0].kind, 'supervision-answers');
  if (grouped[0].kind === 'supervision-answers') {
    assert.equal(grouped[0].targetId, 'b1');
    assert.equal(grouped[0].entries.length, 3);
  }
  assert.equal(grouped[1].kind, 'supervision-answers');
  if (grouped[1].kind === 'supervision-answers') {
    assert.equal(grouped[1].targetId, 'b2');
    assert.equal(grouped[1].entries.length, 1);
  }
  assert.equal(grouped[2].kind, 'item');
  assert.equal(grouped[3].kind, 'supervision-answers');

  // Consecutive branch handoff marks group together and deduplicate repeated targetIds.
  const branchGrouped = groupSupervisionItems([
    { kind: 'supervision', key: 'b1', turnId: '', data: { action: 'branch', targetId: 't-1', targetTitle: '分支 1', tag: '续接', wake: 'continued', at: '2026-12-04T14:00:00.000Z' } },
    { kind: 'supervision', key: 'b2', turnId: '', data: { action: 'branch', targetId: 't-1', targetTitle: '分支 1', tag: '续接', wake: 'continued', at: '2026-12-04T14:00:01.000Z' } },
    { kind: 'supervision', key: 'b3', turnId: '', data: { action: 'branch', targetId: 't-2', targetTitle: '分支 2', tag: '续接', wake: 'created', at: '2026-12-04T14:00:02.000Z' } },
  ]);
  assert.equal(branchGrouped.length, 1);
  assert.equal(branchGrouped[0].kind, 'supervision-branches');
  if (branchGrouped[0].kind === 'supervision-branches') {
    assert.deepEqual(branchGrouped[0].entries.map((e) => e.targetId), ['t-1', 't-2']);
  }
});

test('silentSupervisionTurn folds completed silent background turns and keeps active, errored, or user-promoted turns open', () => {
  const baseUser: Item = {
    kind: 'user',
    key: 'e1',
    turnId: 't1',
    text: '巡检',
    images: [],
    channel: { kind: 'supervise', count: 2, mode: 'loop', label: '循环唤醒' },
  };
  const silentFinish: Item = {
    kind: 'supervision',
    key: 'e4',
    turnId: 't1',
    data: { action: 'finish', visibility: 'silent', summary: '已代答 1 项并推进', at: '2026-12-04T14:05:00.000Z' },
  };

  const folded = silentSupervisionTurn([baseUser, answerItem('e2', 't1', 'b1', '分支 A', 1), silentFinish]);
  assert.ok(folded);
  assert.equal(folded.mode, 'loop');
  assert.equal(folded.answerCount, 1);
  assert.equal(folded.summary, '已代答 1 项并推进');

  // Promoted to user -> never folded.
  const promoted = silentSupervisionTurn([
    baseUser,
    silentFinish,
    { kind: 'supervision', key: 'e5', turnId: 't1', data: { action: 'finish', visibility: 'user', summary: '需要拍板', at: '2026-12-04T14:05:01.000Z' } },
  ]);
  assert.equal(promoted, null);

  // Error or still running -> never folded.
  const errored = silentSupervisionTurn([
    baseUser,
    silentFinish,
    { kind: 'error', key: 'e6', turnId: 't1', message: 'boom' },
  ]);
  assert.equal(errored, null);

  // Ordinary human turn -> never folded even if finish was recorded.
  const humanTurn = silentSupervisionTurn([
    { kind: 'user', key: 'e1', turnId: 't1', text: '帮我督促', images: [] },
    silentFinish,
  ]);
  assert.equal(humanTurn, null);
});

test('topicFamilyBuckets shows only supervised child branches on the topic root and stays empty on child branches or manual forks', () => {
  const makeThread = (id: string, patch: Partial<Thread> = {}): Thread => ({
    id,
    agent: 'pi',
    cwd: '/tmp/repo',
    title: id,
    agentSessionId: null,
    status: 'idle',
    pinned: false,
    permissionMode: 'ask',
    model: null,
    effort: null,
    archivedAt: null,
    sectionId: null,
    forkedFrom: null,
    forkGroup: null,
    supervised: false,
    scratch: false,
    projectGone: false,
    worktree: null,
    resumeCommand: null,
    cwdReal: '/tmp/repo',
    waiting: false,
    waitingReason: null,
    queued: [],
    terminalActivity: false,
    runningSince: null,
    writing: null,
    createdAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:00.000Z',
    preview: '',
    unread: false,
    doneAt: null,
    report: null,
    ...patch,
  } as Thread);

  const main = makeThread('main');
  const waitingBranch = makeThread('b-wait', { forkGroup: 'main', supervised: true, waiting: true, waitingReason: 'question' });
  const errorBranch = makeThread('b-err', { forkGroup: 'main', supervised: true, status: 'error' });
  const runningBranch = makeThread('b-run', { forkGroup: 'main', supervised: true, status: 'running' });
  const doneBranch = makeThread('b-done', { forkGroup: 'main', supervised: true, doneAt: '2026-12-04T11:00:00.000Z' });
  const reviewBranch = makeThread('b-rev', { forkGroup: 'main', supervised: true, report: { stage: 'review', note: '待验收', at: '2026-12-04T11:00:00.000Z' } });
  const archivedBranch = makeThread('b-arch', { forkGroup: 'main', supervised: true, archivedAt: '2026-12-04T11:00:00.000Z' });
  const manualFork = makeThread('b-manual-fork', { forkGroup: 'main', forkKind: 'fork', supervised: false, status: 'running' });
  const manualAsk = makeThread('b-manual-ask', { forkGroup: 'main', forkKind: 'ask', supervised: false, waiting: true });
  const outsider = makeThread('other');
  const all = [main, waitingBranch, errorBranch, runningBranch, doneBranch, reviewBranch, archivedBranch, manualFork, manualAsk, outsider];

  const buckets = topicFamilyBuckets(main, all);
  assert.equal(buckets.total, 5);
  assert.deepEqual(buckets.needsYou.map((t) => t.id), ['b-wait', 'b-err']);
  assert.deepEqual(buckets.working.map((t) => t.id), ['b-run']);
  assert.deepEqual(buckets.done.map((t) => t.id), ['b-done', 'b-rev']);

  // Pure worker branches (supervised=true or ask) never render a family supervision dock.
  const childBuckets = topicFamilyBuckets(runningBranch, all);
  assert.equal(childBuckets.total, 0);
  assert.deepEqual(childBuckets.needsYou, []);
  assert.deepEqual(childBuckets.working, []);
  assert.deepEqual(childBuckets.done, []);
  assert.equal(topicFamilyBuckets(manualAsk, all).total, 0);

  // User-initiated manual forks/handoffs (supervised=false, forkKind!='ask') can still supervise the topic's workers.
  const handoffBuckets = topicFamilyBuckets(manualFork, all);
  assert.equal(handoffBuckets.total, 5);
  assert.deepEqual(handoffBuckets.needsYou.map((t) => t.id), ['b-wait', 'b-err']);
});

test('patrolTurnMeta classifies non-silent supervision wake turns and ignores silent or human turns', () => {
  const wakeLoop: Item = {
    kind: 'user',
    key: 'u1',
    turnId: 't1',
    text: '巡检',
    images: [],
    channel: { kind: 'supervise', count: 2, mode: 'loop', label: '循环唤醒' },
  };
  const actionStamp: Item = { kind: 'actions', key: 'act1', turnId: 't1', text: 'x', at: '2026-12-07T02:52:00.000Z' };
  const anomaly = patrolTurnMeta([
    wakeLoop,
    { kind: 'assistant', key: 'a1', turnId: 't1', text: '工具 Read File 已连续重复调用 5 次，疑似陷入循环', done: true },
    actionStamp,
  ]);
  assert.deepEqual(anomaly, { category: 'anomaly', tone: 'warn', at: '2026-12-07T02:52:00.000Z' });

  const summary = patrolTurnMeta([
    wakeLoop,
    { kind: 'assistant', key: 'a2', turnId: 't1', text: '定时巡检汇总：2 个分支正常推进中。', done: true },
    actionStamp,
  ]);
  assert.deepEqual(summary, { category: 'summary', tone: 'info', at: '2026-12-07T02:52:00.000Z' });

  const silent = patrolTurnMeta([
    wakeLoop,
    { kind: 'assistant', key: 'a3', turnId: 't1', text: '一切正常', done: true },
    { kind: 'supervision', key: 's1', turnId: 't1', data: { action: 'finish', visibility: 'silent', summary: 'ok', at: '2026-12-07T02:52:05.000Z' } },
  ]);
  assert.equal(silent, null);

  const unseen = unseenDoneThreads(
    [{ id: 'd1', doneAt: '2026-12-07T03:00:00.000Z', updatedAt: '2026-12-07T03:00:00.000Z' } as Thread],
    { d1: Date.parse('2026-12-07T02:00:00.000Z') },
  );
  assert.equal(unseen.length, 1);
  assert.equal(unseenDoneThreads(unseen, { d1: Date.parse('2026-12-07T03:05:00.000Z') }).length, 0);
});
