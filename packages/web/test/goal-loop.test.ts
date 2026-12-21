import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GoalLoopRecord } from '../src/api';
import { GoalLoopCard, GoalLoopDialog, goalLoopProgress } from '../src/components/GoalCard';
import { setLocale } from '../src/i18n';

const sampleLoop: GoalLoopRecord = {
  threadId: 'thread-demo',
  objective: '完成原生 Goal Loop 状态外置与前端折叠抽屉',
  doneWhen: '前后端单测全绿且四端截图无横向溢出',
  status: 'active',
  autoAdvance: true,
  maxRounds: 20,
  maxItemAttempts: 2,
  roundsUsed: 3,
  activeItemId: 't2',
  items: [
    {
      id: 't1',
      title: 'SQLite goal_loops 表与 Markdown 只读镜像',
      detail: '',
      status: 'done',
      dependsOn: [],
      attempts: 1,
      workerThreadId: 'worker-1',
      evidence: 'goal-loop.test.ts passed; mirror created under data/goals/',
      updatedAt: '2026-12-21T10:00:00.000Z',
    },
    {
      id: 't2',
      title: '复用 TopicSupervision.spawn 派干净短上下文子分支',
      detail: '',
      status: 'running',
      dependsOn: ['t1'],
      attempts: 1,
      workerThreadId: 'worker-2',
      updatedAt: '2026-12-21T10:05:00.000Z',
    },
    {
      id: 't3',
      title: '补充前端 GoalCard 展开清单与三语 i18n',
      detail: '',
      status: 'pending',
      dependsOn: ['t2'],
      attempts: 0,
      updatedAt: '2026-12-21T10:00:00.000Z',
    },
    {
      id: 't4',
      title: '真实 Chromium 四端截图验收',
      detail: '',
      status: 'blocked',
      dependsOn: ['t3'],
      attempts: 2,
      lastError: '连续失败 2 次：缺少 playwright 缓存',
      updatedAt: '2026-12-21T10:06:00.000Z',
    },
  ],
  createdAt: '2026-12-21T09:50:00.000Z',
  updatedAt: '2026-12-21T10:06:00.000Z',
};

test('goalLoopProgress counts settled, running, and blocked items accurately', () => {
  assert.deepEqual(goalLoopProgress(sampleLoop), { done: 1, total: 4, running: 1, blocked: 1 });
  assert.deepEqual(
    goalLoopProgress({
      items: [
        { ...sampleLoop.items[0]!, status: 'done' },
        { ...sampleLoop.items[1]!, status: 'skipped' },
      ],
    }),
    { done: 2, total: 2, running: 0, blocked: 0 },
  );
});

test('GoalLoopCard collapsed state shows a single row with progress pill and hides the list', () => {
  setLocale('zh');
  const html = renderToStaticMarkup(
    createElement(GoalLoopCard, {
      loop: sampleLoop,
      onAction: () => undefined,
      onAddItem: () => undefined,
      onUpdateItem: () => undefined,
      onDeleteItem: () => undefined,
    }),
  );
  assert.match(html, /goal-loop-pill">1\/4</);
  assert.match(html, /完成原生 Goal Loop/);
  assert.equal(html.includes('goal-loop-list'), false);
});

test('GoalLoopCard expanded state renders structured statuses, evidence, errors, worker jump, and quick-add input', () => {
  setLocale('zh');
  const html = renderToStaticMarkup(
    createElement(GoalLoopCard, {
      loop: sampleLoop,
      defaultOpen: true,
      onAction: () => undefined,
      onAddItem: () => undefined,
      onUpdateItem: () => undefined,
      onDeleteItem: () => undefined,
      onOpenWorker: () => undefined,
      onEdit: () => undefined,
    }),
  );
  assert.match(html, /goal-loop-item done/);
  assert.match(html, /goal-loop-item running/);
  assert.match(html, /goal-loop-item pending/);
  assert.match(html, /goal-loop-item blocked/);
  assert.match(html, /goal-loop\.test\.ts passed/);
  assert.match(html, /连续失败 2 次/);
  assert.match(html, /×2/);
  assert.match(html, /跳往子分支/);
  assert.match(html, /新增一条 Todo…/);
});

test('GoalLoopDialog renders create and edit modes without native controls', () => {
  setLocale('en');
  const createHtml = renderToStaticMarkup(
    createElement(GoalLoopDialog, {
      onSave: () => undefined,
      onCancel: () => undefined,
    }),
  );
  assert.match(createHtml, /Set Goal Loop/);
  assert.match(createHtml, /Initial todos/);

  const editHtml = renderToStaticMarkup(
    createElement(GoalLoopDialog, {
      initial: sampleLoop,
      onSave: () => undefined,
      onCancel: () => undefined,
    }),
  );
  assert.match(editHtml, /Edit Goal Loop/);
  assert.equal(editHtml.includes('Initial todos'), false);
});
