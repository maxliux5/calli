import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Api, Thread } from '../src/api';
import {
  combineSupervisionCounts,
  effectiveSupervisorId,
  groupSupervisionItems,
  isDuplicateErrorEcho,
  patrolTurnMeta,
  planSupervisionTimeline,
  silentSupervisionTurn,
  supervisionTurnModel,
  topicFamilyBuckets,
  unseenDoneThreads,
  visibleSupervisionItems,
} from '../src/supervision';
import { groupByTurn, type Item } from '../src/timeline';
import { SupervisionTurnHeader, TopicSupervisionDock } from '../src/components/SupervisionFeed';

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

test('groupSupervisionItems merges consecutive auto-answers on the same branch and hides silent finish markers', () => {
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

test('topicFamilyBuckets shows only supervised child branches on the topic root and stays empty on child branches or manual forks', () => {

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

  // Legacy branches without supervisedBy/forkedFrom belong to the root, never to a parallel handoff.
  const handoffBuckets = topicFamilyBuckets(manualFork, all);
  assert.equal(handoffBuckets.total, 0);
});

test('topicFamilyBuckets isolates parallel handoff workers by supervisedBy and falls back for legacy rows', () => {
  const main = makeThread('main');
  const handoffA = makeThread('handoff-a', { forkGroup: 'main', forkedFrom: 'main', forkKind: 'handoff' });
  const handoffB = makeThread('handoff-b', { forkGroup: 'main', forkedFrom: 'main', forkKind: 'handoff' });
  const workerA1 = makeThread('worker-a1', {
    forkGroup: 'main', forkedFrom: 'handoff-a', supervised: true, supervisedBy: 'handoff-a',
    waiting: true, waitingReason: 'question',
  });
  const workerA2 = makeThread('worker-a2', {
    forkGroup: 'main', forkedFrom: 'handoff-a', supervised: true, supervisedBy: 'handoff-a', status: 'running',
  });
  const workerB1 = makeThread('worker-b1', {
    // Takeover workers can fork from the superseded branch while ownership belongs to handoff B.
    forkGroup: 'main', forkedFrom: 'main', supervised: true, supervisedBy: 'handoff-b', status: 'error',
  });
  const legacyFromA = makeThread('legacy-a', {
    forkGroup: 'main', forkedFrom: 'handoff-a', supervised: true, supervisedBy: null,
  });
  const legacyRoot = makeThread('legacy-root', {
    forkGroup: 'main', forkedFrom: null, supervised: true, supervisedBy: null, doneAt: '2026-12-04T11:00:00.000Z',
  });
  const archivedOwner = makeThread('archived-owner', { forkGroup: 'main', archivedAt: '2026-12-04T12:00:00.000Z' });
  const workerGone = makeThread('worker-gone', {
    forkGroup: 'main', supervised: true, supervisedBy: 'archived-owner',
  });
  const all = [main, handoffA, handoffB, workerA1, workerA2, workerB1, legacyFromA, legacyRoot, archivedOwner, workerGone];

  const a = topicFamilyBuckets(handoffA, all);
  assert.deepEqual([...a.needsYou, ...a.working].map((t) => t.id).sort(), ['legacy-a', 'worker-a1', 'worker-a2']);
  assert.equal(a.total, 3, 'handoff A sees only its own workers, including a legacy direct fork');

  const b = topicFamilyBuckets(handoffB, all);
  assert.deepEqual(b.needsYou.map((t) => t.id), ['worker-b1']);
  assert.equal(b.total, 1, 'explicit supervisedBy wins over forkedFrom');

  const root = topicFamilyBuckets(main, all);
  assert.deepEqual(root.done.map((t) => t.id), ['legacy-root']);
  assert.deepEqual(root.working.map((t) => t.id), ['worker-gone']);
  assert.equal(root.total, 2, 'root does not absorb active handoff workers; archived owner falls back to root');
});

test('effectiveSupervisorId covers explicit, archived-owner fallback, legacy forkedFrom and root', () => {
  const main = makeThread('main');
  const handoffA = makeThread('handoff-a', { forkGroup: 'main', forkedFrom: 'main', forkKind: 'handoff' });
  const handoffB = makeThread('handoff-b', { forkGroup: 'main', forkedFrom: 'main', forkKind: 'handoff' });
  const archivedA = makeThread('archived-a', { forkGroup: 'main', archivedAt: '2026-12-04T12:00:00.000Z' });
  const explicit = makeThread('explicit', {
    forkGroup: 'main', supervised: true, supervisedBy: 'handoff-a', forkedFrom: 'main',
  });
  const archivedOwner = makeThread('archived-owner-child', {
    forkGroup: 'main', supervised: true, supervisedBy: 'archived-a',
  });
  const missingOwner = makeThread('missing-owner-child', {
    forkGroup: 'main', supervised: true, supervisedBy: 'deleted-handoff',
  });
  const legacyFromA = makeThread('legacy-parent', {
    forkGroup: 'main', supervised: true, supervisedBy: null, forkedFrom: 'handoff-a',
  });
  const legacyRoot = makeThread('legacy-root', {
    forkGroup: 'main', supervised: true, supervisedBy: null, forkedFrom: null,
  });
  const all = [main, handoffA, handoffB, archivedA, explicit, archivedOwner, missingOwner, legacyFromA, legacyRoot];

  assert.equal(effectiveSupervisorId(explicit, all), 'handoff-a');
  assert.equal(effectiveSupervisorId(archivedOwner, all), 'main', 'archived handoff falls back to root');
  assert.equal(effectiveSupervisorId(missingOwner, all), 'main', 'deleted handoff falls back to root');
  assert.equal(effectiveSupervisorId(legacyFromA, all), 'handoff-a');
  assert.equal(effectiveSupervisorId(legacyRoot, all), 'main');
  assert.equal(effectiveSupervisorId(handoffB, all), null, 'unsupervised handoff has no resolved owner');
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

function wakeUser(turnId: string, label = '督办巡检 · 跟进刚派发的任务：一个很长的目标', mode: 'watch' | 'loop' = 'watch'): Item {
  return {
    kind: 'user', key: `user-${turnId}`, turnId, text: 'wake', images: [],
    channel: { kind: 'supervise', count: 2, mode, label },
  };
}

function assistantItem(turnId: string, text: string, done = true): Item {
  return { kind: 'assistant', key: `answer-${turnId}-${text.length}`, turnId, text, done };
}

function sayItem(turnId: string, targetId = 'b1'): Item {
  return {
    kind: 'supervision', key: `say-${turnId}`, turnId,
    data: { action: 'say', targetId, targetTitle: '分支 A', interrupted: false, text: '继续完成本地验证', at: '2026-12-18T14:00:00.000Z' },
  };
}

function doneWork(turnId: string): Item {
  return { kind: 'work', key: `work-${turnId}`, turnId, done: true } as Item;
}

test('duplicate provider error echoes hide only when no substantial analysis follows', () => {
  const turnId = 'err-1';
  const error: Item = { kind: 'error', key: 'error-1', turnId, message: 'API Error: 502 Bad Gateway' };
  const echo = assistantItem(turnId, 'API Error: 502 Bad Gateway');
  assert.equal(isDuplicateErrorEcho([wakeUser(turnId), error, echo], echo as Extract<Item, { kind: 'assistant' }>), true);

  const analysis = assistantItem(turnId, 'API Error: 502 Bad Gateway\n\n已核对网关与上游日志，确认是临时连接重置；重试后恢复，不需要改代码。');
  assert.equal(isDuplicateErrorEcho([wakeUser(turnId), error, analysis], analysis as Extract<Item, { kind: 'assistant' }>), false);

  const table = assistantItem(turnId, 'API Error: 502 Bad Gateway\n\n| 分支 | 结论 |\n| --- | --- |\n| A | 已恢复 |');
  assert.equal(isDuplicateErrorEcho([wakeUser(turnId), error, table], table as Extract<Item, { kind: 'assistant' }>), false);
  assert.equal(isDuplicateErrorEcho([wakeUser(turnId), echo], echo as Extract<Item, { kind: 'assistant' }>), false, 'without a native error the assistant text must stay visible');

  const shortTurn = 'err-short';
  const shortEcho = assistantItem(shortTurn, '502');
  assert.equal(isDuplicateErrorEcho([
    wakeUser(shortTurn),
    { kind: 'error', key: 'error-short', turnId: shortTurn, message: '502' },
    shortEcho,
  ], shortEcho as Extract<Item, { kind: 'assistant' }>), true, 'a very short identical error code is still an echo');

  const model = supervisionTurnModel([
    wakeUser(turnId), error, echo,
    { kind: 'actions', key: 'actions-1', turnId, text: 'API Error: 502 Bad Gateway', at: '2026-12-18T14:00:00.000Z' },
  ]);
  assert.deepEqual([...model.hiddenAssistantKeys], [echo.key]);
  assert.deepEqual([...model.hiddenActionKeys], ['actions-1']);
  assert.equal(model.source, null);
  assert.equal(model.channelNoteHidden, false, 'an error-only turn keeps its short wake label and native error');
});

test('completed background turns fold, but live work, pending requests, errors and human turns stay visible', () => {
  const silent: Item = {
    kind: 'supervision', key: 'finish-1', turnId: 'bg-1',
    data: { action: 'finish', visibility: 'silent', summary: '无新增阻塞', at: '2026-12-18T14:01:00.000Z' },
  };
  const folded = supervisionTurnModel([wakeUser('bg-1'), doneWork('bg-1'), sayItem('bg-1'), silent]);
  assert.equal(folded.foldable, true);
  assert.equal(folded.channelNoteHidden, true);
  assert.deepEqual(folded.counts, { say: 1, answer: 0, accept: 0, stop: 0 });
  assert.ok(folded.processKeys.has('work-bg-1'));
  assert.ok(folded.processKeys.has('say-bg-1'));
  assert.equal(folded.summary, '无新增阻塞');

  const running = supervisionTurnModel([wakeUser('run-1'), { kind: 'work', key: 'work-run', turnId: 'run-1', done: false } as Item]);
  assert.equal(running.foldable, false);
  assert.equal(running.processKeys.has('work-run'), false);

  const approval: Item = {
    kind: 'approval', key: 'approval-1', turnId: 'ap-1', approvalId: 'a1', title: 'npm test',
    options: [], decision: null, diffs: [], command: 'npm test',
  };
  const pending = supervisionTurnModel([wakeUser('ap-1'), approval]);
  assert.equal(pending.foldable, false);
  assert.equal(pending.processKeys.has(approval.key), false);

  const failed = supervisionTurnModel([wakeUser('err-2'), silent, { kind: 'error', key: 'error-2', turnId: 'err-2', message: 'boom' }]);
  assert.equal(failed.foldable, false);

  const human = supervisionTurnModel([{ kind: 'user', key: 'human', turnId: 'h1', text: '继续', images: [] }, silent]);
  assert.equal(human.wake, false);
  assert.equal(human.foldable, false);

  const userFinish: Item = {
    kind: 'supervision', key: 'finish-user', turnId: 'promoted-1',
    data: { action: 'finish', visibility: 'user', summary: '需要你决定是否改用沙箱账号', at: '2026-12-18T14:03:00.000Z' },
  };
  const promotedItems = [wakeUser('promoted-1'), userFinish];
  const promoted = supervisionTurnModel(promotedItems);
  assert.equal(promoted.foldable, false);
  assert.equal(promoted.processKeys.has(userFinish.key), false);
  assert.ok(groupSupervisionItems(promotedItems).some((entry) => entry.kind === 'item' && entry.item.key === userFinish.key));
});

test('consecutive pure background turns merge, while a substantive answer starts its own visible turn', () => {
  const turns: Item[] = [];
  for (const id of ['bg-a', 'bg-b', 'body-c']) {
    turns.push(wakeUser(id, id === 'body-c' ? '督办验收' : undefined));
    if (id === 'body-c') turns.push(assistantItem(id, '验收完成：四个检查全部通过，构建与浏览器验证均有记录，可以合入。'.repeat(4)));
    else turns.push({
      kind: 'supervision', key: `finish-${id}`, turnId: id,
      data: { action: 'finish', visibility: 'silent', summary: `${id} summary`, at: '2026-12-18T14:02:00.000Z' },
    });
  }
  const plan = planSupervisionTimeline(groupByTurn(turns));
  assert.equal(plan.length, 2);
  assert.equal(plan[0]?.kind, 'background');
  if (plan[0]?.kind === 'background') {
    assert.equal(plan[0].turns.length, 2);
    assert.equal(plan[0].models.length, 2);
    assert.deepEqual(combineSupervisionCounts(plan[0].models), { say: 0, answer: 0, accept: 0, stop: 0 });
  }
  assert.equal(plan[1]?.kind, 'turn');
  if (plan[1]?.kind === 'turn') {
    assert.equal(plan[1].model.foldable, false);
    assert.ok(plan[1].model.source);
    assert.equal(plan[1].model.channelNoteHidden, true);
  }
});

test('pre-filtering prevents a hidden auto-answer from creating a duplicate group, while branch cards stay visible', () => {
  const turnId = 'group-filter';
  const answer = answerItem(turnId, turnId, 'b1', '分支 A', 1);
  const branch: Item = {
    kind: 'supervision', key: `branch-${turnId}`, turnId,
    data: { action: 'branch', targetId: 'b2', targetTitle: '分支 B', tag: '续接', wake: 'continued', at: '2026-12-18T14:04:00.000Z' },
  };
  const items: Item[] = [
    wakeUser(turnId), doneWork(turnId), sayItem(turnId), answer, branch,
    assistantItem(turnId, '验收结论已经写入正文，所有检查通过。'),
    { kind: 'actions', key: `actions-${turnId}`, turnId, text: '验收结论已经写入正文，所有检查通过。' },
  ];
  const model = supervisionTurnModel(items);
  assert.equal(model.processKeys.has(answer.key), true);
  assert.equal(model.processKeys.has(branch.key), false, 'dispatch branch cards are not background process events');

  const visible = visibleSupervisionItems(items, model);
  const grouped = groupSupervisionItems(visible);
  assert.equal(grouped.some((entry) => entry.kind === 'supervision-answers'), false);
  assert.equal(grouped.some((entry) => entry.kind === 'item' && entry.item.key === answer.key), false);
  const branchGroup = grouped.find((entry) => entry.kind === 'supervision-branches');
  assert.ok(branchGroup, 'branch event still reaches the normal branch-card grouping');
  if (branchGroup?.kind === 'supervision-branches') assert.deepEqual(branchGroup.entries.map((entry) => entry.targetId), ['b2']);
});

test('a short non-silent conclusion stays in the conversation instead of being folded by length', () => {
  const turnId = 'short-answer';
  const text = '验收通过：两个问题已修复，测试和截图均已补齐。';
  const items = [wakeUser(turnId, '督办验收'), assistantItem(turnId, text)];
  const model = supervisionTurnModel(items);
  assert.equal(model.foldable, false);
  assert.equal(model.source?.category, 'update');
  assert.equal(model.hiddenAssistantKeys.size, 0);
  assert.ok(visibleSupervisionItems(items, model).some((item) => item.kind === 'assistant' && item.text === text));
});

test('a visible answer keeps pending decisions outside the process disclosure', () => {
  const turnId = 'body-1';
  const approval: Item = {
    kind: 'approval', key: 'approval-body', turnId, approvalId: 'a2', title: 'deploy',
    options: [], decision: null, diffs: [], command: 'deploy',
  };
  const model = supervisionTurnModel([
    wakeUser(turnId, '督办验收'),
    doneWork(turnId),
    sayItem(turnId),
    approval,
    assistantItem(turnId, '已完成检查，但发布命令仍需要你确认。'),
    { kind: 'actions', key: 'actions-body', turnId, text: '已完成检查，但发布命令仍需要你确认。' },
  ]);
  assert.equal(model.foldable, false);
  assert.ok(model.processKeys.has('work-body-1'));
  assert.ok(model.processKeys.has('say-body-1'));
  assert.equal(model.processKeys.has(approval.key), false);
  assert.ok(model.source);
});

test('source header renders directly without the old clamped patrol card', () => {
  const html = renderToStaticMarkup(createElement(SupervisionTurnHeader, {
    turnId: 'source-1',
    source: { category: 'update', tone: 'ok', at: '2026-12-18T14:00:00.000Z' },
    sourceLabel: '督办验收',
    rounds: [],
    counts: { say: 0, answer: 0, accept: 0, stop: 0 },
    at: '',
    renderItems: () => null,
  }));
  assert.match(html, /tsup-source-line/);
  assert.match(html, /督办验收/);
  assert.doesNotMatch(html, /tsup-patrol-card/);
  assert.doesNotMatch(html, /clamped/);
});

function dockThread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id, title: id, forkGroup: 'main', supervised: false, archivedAt: null,
    status: 'idle', doneAt: null, waiting: false, report: null,
    supervision: null, ...patch,
  } as Thread;
}

test('bottom watch control is an independent compact icon pill, with a short label only without branches', () => {
  const main = dockThread('main', {
    supervision: { active: true, mode: 'loop', goal: '跟进一个很长的目标', nextAt: null, attempts: 1, maxAttempts: 8, intervalMinutes: 30 },
  });
  const api = {} as Api;
  const render = (threads: Thread[], suppressNeeds = false) => renderToStaticMarkup(createElement(TopicSupervisionDock, {
    api, thread: main, threads, suppressNeeds, onOpenThread: () => undefined, onRefresh: async () => undefined, onError: () => undefined,
  }));

  const icon = render([main, dockThread('child', { supervised: true })]);
  assert.match(icon, /class="tsup-dock-pills"/);
  assert.doesNotMatch(icon, /tsup-dock-capsule/);
  assert.doesNotMatch(icon, /tsup-dock-sep/);
  assert.match(icon, /tsup-dock-watch-bar is-icon/);
  assert.doesNotMatch(icon, /tsup-dock-watch-row/);
  assert.doesNotMatch(icon, /tsup-dock-watch-text/);
  assert.match(icon, /aria-label="持续督办：查看目标或停止"/);

  const label = render([main]);
  assert.match(label, /tsup-dock-watch-bar is-label/);
  assert.match(label, /持续督办/);
  assert.doesNotMatch(label, /tsup-dock-capsule/);
  assert.doesNotMatch(label, /tsup-dock-sep/);

  const onlyNeeds = dockThread('needs-only', { supervised: true, waiting: true, waitingReason: 'question' });
  const suppressed = render([main, onlyNeeds], true);
  assert.match(suppressed, /tsup-dock-watch-bar is-label/);
  assert.doesNotMatch(suppressed, /tsup-dock-sep/);
  assert.doesNotMatch(suppressed, /class="tsup-dock-pill(?:\s|")/, 'no status segment when the entire bucket row is suppressed');
});

test('P0-1: every unhandled visible item blocks whole-turn background folding', () => {
  const kinds = [
    'fork', 'changes', 'plan', 'proposal', 'notice', 'agent-warning', 'voice-recap',
    'handover-summary', 'model-switch', 'quota-resume', 'turn-retry', 'actions', 'assistant',
  ];
  for (const kind of kinds) {
    const turnId = `visible-${kind}`;
    const extra = kind === 'assistant'
      ? assistantItem(turnId, '这是需要保留的正式结论。')
      : { kind, key: `extra-${kind}`, turnId, ...(kind === 'proposal' || kind === 'plan' ? { done: true } : {}) } as Item;
    const finish: Item = {
      kind: 'supervision', key: `finish-${kind}`, turnId,
      data: { action: 'finish', visibility: 'silent', summary: '后台完成', at: '2026-12-18T14:05:00.000Z' },
    };
    const items: Item[] = [wakeUser(turnId), finish, extra];
    const model = supervisionTurnModel(items);
    assert.equal(model.foldable, false, `${kind} must prevent folding`);
    assert.ok(visibleSupervisionItems(items, model).some((item) => item.key === extra.key), `${kind} remains renderable`);
  }

  const turnId = 'visible-branch';
  const branch: Item = {
    kind: 'supervision', key: 'branch-visible', turnId,
    data: { action: 'branch', targetId: 'b-visible', targetTitle: '分支 B', wake: 'created', at: '2026-12-18T14:06:00.000Z' },
  };
  const model = supervisionTurnModel([wakeUser(turnId), branch]);
  assert.equal(model.foldable, false);
  assert.equal(model.processKeys.has(branch.key), false);
});

test('P0-2: Chinese decisions and conclusions survive error-echo filtering', () => {
  const error: Item = { kind: 'error', key: 'err-cn', turnId: 'cn', message: '502 Bad Gateway' };
  const samples = [
    '后台巡检发现分支 A 构建失败，已暂停，请确认是否回滚。',
    '后台巡检失败，请确认是否回滚。',
    'API Error: 502 Bad Gateway\n\n已暂停发布，需要你拍板是否切换备用节点。',
    'API Error: 502 Bad Gateway\n\n已暂停发布，建议先回滚到上一个稳定版本并检查迁移。',
  ];
  for (const [index, text] of samples.entries()) {
    const assistant = assistantItem(`cn-${index}`, text) as Extract<Item, { kind: 'assistant' }>;
    assert.equal(isDuplicateErrorEcho([wakeUser('cn'), error, assistant], assistant), false, text);
  }

  const retryOnly = assistantItem('cn-retry', '后台巡检失败，请稍后重试。') as Extract<Item, { kind: 'assistant' }>;
  assert.equal(isDuplicateErrorEcho([wakeUser('cn'), error, retryOnly], retryOnly), true, 'pure retry wording remains an echo');
});

test('P0-2: nested JSON and local technical 502 payloads are removed before the residual check', () => {
  const turnId = 'json-error';
  const error: Item = { kind: 'error', key: 'err-json', turnId, message: '502 Bad Gateway' };
  const json = JSON.stringify({
    type: 'error',
    error: { type: 'api_error', message: 'Bad Gateway', request_id: 'req_1234567890abcdef' },
  });
  const samples = [
    `API Error: 502 ${json}`,
    'API Error: 502 Bad Gateway (server-side issue, try again in a moment) at http://127.0.0.1:43210/v1/messages',
    `HTTP 502\nrequest_id=req_abcdef123456\ncode=upstream_error`,
  ];
  for (const [index, text] of samples.entries()) {
    const assistant = assistantItem(`${turnId}-${index}`, text) as Extract<Item, { kind: 'assistant' }>;
    assert.equal(isDuplicateErrorEcho([wakeUser(turnId), error, assistant], assistant), true, text);
  }
});

test('P1-4: all actions are hidden only when every assistant message is an error echo', () => {
  const turnId = 'multi-echo';
  const firstText = 'API Error: 502 Bad Gateway';
  const secondText = 'HTTP 503 Service Unavailable';
  const first = assistantItem(turnId, firstText);
  const second = assistantItem(turnId, secondText);
  const errors: Item[] = [
    { kind: 'error', key: 'err-502', turnId, message: '502 Bad Gateway' },
    { kind: 'error', key: 'err-503', turnId, message: '503 Service Unavailable' },
  ];
  const actions: Item[] = [
    { kind: 'actions', key: 'act-1', turnId, text: firstText },
    { kind: 'actions', key: 'act-2', turnId, text: secondText },
  ];
  const model = supervisionTurnModel([wakeUser(turnId), ...errors, first, second, ...actions]);
  assert.deepEqual([...model.hiddenActionKeys].sort(), ['act-1', 'act-2']);
});

test('P1-1: a visible answer suppresses duplicate user-finish summary and process summary', () => {
  const turnId = 'finish-with-answer';
  const finish: Item = {
    kind: 'supervision', key: 'finish-user-answer', turnId,
    data: { action: 'finish', visibility: 'user', summary: '验收已完成', at: '2026-12-18T14:07:00.000Z' },
  };
  const answer = assistantItem(turnId, '验收已完成，测试全部通过。');
  const model = supervisionTurnModel([wakeUser(turnId), finish, answer]);
  assert.equal(model.hasVisibleAnswer, true);
  assert.equal(model.summary, '');

  const withoutAnswer = supervisionTurnModel([wakeUser('finish-only'), { ...finish, key: 'finish-only', turnId: 'finish-only' }]);
  assert.equal(withoutAnswer.hasVisibleAnswer, false);
  assert.equal(withoutAnswer.summary, '验收已完成');
});

test('P1-2/P1-3: process contrast and compact left-aligned mobile dock CSS remain explicit', () => {
  const css = readFileSync(new URL('../src/components/supervision-feed.css', import.meta.url), 'utf8');
  const processRule = css.match(/\.tsup-process-toggle\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(processRule, /color:\s*var\(--muted\)/);
  assert.doesNotMatch(css, /tsup-dock-capsule|tsup-dock-sep/);

  const pillsRule = css.match(/\.tsup-dock-pills\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(pillsRule, /gap:\s*7px/);
  assert.match(pillsRule, /overflow-x:\s*auto/);
  assert.doesNotMatch(pillsRule, /width:\s*fit-content|margin:\s*0 auto|border:|background:|padding:/);

  const pillRule = css.match(/\.tsup-dock-pill\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(pillRule, /flex:\s*none/);
  assert.match(pillRule, /white-space:\s*nowrap/);

  const mobile = css.slice(css.indexOf('@media (max-width: 640px)'));
  assert.match(mobile, /\.tsup-dock-watch-bar,\s*\.tsup-dock-pill\s*\{[^}]*min-height:\s*32px[^}]*min-width:\s*32px/s);
  for (const rule of mobile.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const [, selector, body] = rule;
    if (!selector.includes('tsup-dock')) continue;
    assert.doesNotMatch(body, /width:\s*100%|flex:\s*1(?:\s|;|$)/, `${selector.trim()} must not stretch dock controls on mobile`);
  }
});
