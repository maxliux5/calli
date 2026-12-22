import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Api, GoalLoopRecord, Thread } from '../src/api';
import { ComposerMenu } from '../src/components/ComposerMenu';
import { composerGoalLoopAction } from '../src/components/Composer';
import { GoalLoopCard, GoalLoopDialog, GoalLoopPanel, GoalLoopSourceDialog, formatGoalLoopCollectNotice, goalLoopNewSuggestions, goalLoopProgress, pageGoalLoopEntry } from '../src/components/GoalCard';
import { IconCheck, IconTarget } from '../src/components/icons';
import { setLocale, t } from '../src/i18n';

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

const sampleLoopWithSignals: GoalLoopRecord = {
  ...sampleLoop,
  sources: [
    {
      id: 's1',
      kind: 'trace_rsi',
      label: 'SQLite 异常复盘',
      enabled: true,
      config: { hours: 24 },
      lastCollectedAt: '2026-12-21T10:00:00.000Z',
      lastCount: 2,
      createdAt: '2026-12-21T09:50:00.000Z',
      updatedAt: '2026-12-21T10:00:00.000Z',
    },
    {
      id: 's2',
      kind: 'git_repo',
      label: '上游参考仓库',
      enabled: true,
      config: { path: '/tmp/repo', sinceDays: 7, maxItems: 10 },
      lastError: 'repository directory not found',
      createdAt: '2026-12-21T09:51:00.000Z',
      updatedAt: '2026-12-21T10:00:00.000Z',
    },
  ],
  suggestions: [
    {
      id: 'sg1',
      title: '排查高频 turn.error（×3）：Gateway timeout 504',
      detail: '近 24h 内出现 3 次同类异常事件，建议定位根因并补充回归校验。',
      sourceId: 's1',
      sourceKind: 'trace_rsi',
      sourceLabel: 'SQLite 异常复盘',
      evidence: 't-main:10, t-main:11, t-main:12',
      priority: 'high',
      status: 'new',
      fingerprint: 'fp-1',
      createdAt: '2026-12-21T10:00:00.000Z',
      updatedAt: '2026-12-21T10:00:00.000Z',
    },
    {
      id: 'sg2',
      title: 'feat(loop): add signal fingerprint dedup',
      detail: '避免重复采集刷屏。',
      sourceId: 's2',
      sourceKind: 'git_repo',
      sourceLabel: '上游参考仓库',
      evidence: 'commit a1b2c3d4',
      priority: 'medium',
      status: 'new',
      fingerprint: 'fp-2',
      createdAt: '2026-12-21T10:01:00.000Z',
      updatedAt: '2026-12-21T10:01:00.000Z',
    },
    {
      id: 'sg3',
      title: '已忽略的旧建议',
      detail: '',
      sourceId: 'manual',
      sourceKind: 'manual',
      sourceLabel: '手动',
      evidence: 'manual:1',
      priority: 'low',
      status: 'dismissed',
      fingerprint: 'fp-3',
      createdAt: '2026-12-21T09:55:00.000Z',
      updatedAt: '2026-12-21T09:56:00.000Z',
    },
  ],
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

test('GoalLoopCard shows quiet suggestions badge only when new suggestions exist and renders suggestions tab', () => {
  setLocale('zh');
  assert.equal(goalLoopNewSuggestions(sampleLoop).length, 0);
  assert.equal(goalLoopNewSuggestions(sampleLoopWithSignals).length, 2);

  // Without new suggestions, collapsed badge is absent.
  const quietCollapsed = renderToStaticMarkup(
    createElement(GoalLoopCard, {
      loop: sampleLoop,
      onAction: () => undefined,
      onAddItem: () => undefined,
      onUpdateItem: () => undefined,
      onDeleteItem: () => undefined,
    }),
  );
  assert.equal(quietCollapsed.includes('goal-loop-sug-pill'), false);

  // With 2 new suggestions, collapsed badge shows "2 建议".
  const sugCollapsed = renderToStaticMarkup(
    createElement(GoalLoopCard, {
      loop: sampleLoopWithSignals,
      onAction: () => undefined,
      onAddItem: () => undefined,
      onUpdateItem: () => undefined,
      onDeleteItem: () => undefined,
    }),
  );
  assert.match(sugCollapsed, /goal-loop-sug-pill[^>]*>2 建议</);

  // Expanded suggestions tab shows sources, priority, evidence, actions, and handled count.
  const sugOpen = renderToStaticMarkup(
    createElement(GoalLoopCard, {
      loop: sampleLoopWithSignals,
      defaultOpen: true,
      defaultTab: 'suggestions',
      onAction: () => undefined,
      onAddItem: () => undefined,
      onUpdateItem: () => undefined,
      onDeleteItem: () => undefined,
      onCollect: () => undefined,
      onAdoptSuggestion: () => undefined,
      onDismissSuggestion: () => undefined,
      onAddSource: () => undefined,
      onRemoveSource: () => undefined,
    }),
  );
  assert.match(sugOpen, /SQLite 异常复盘/);
  assert.match(sugOpen, /goal-loop-source-chip error/);
  assert.match(sugOpen, /Gateway timeout 504/);
  assert.match(sugOpen, /commit a1b2c3d4/);
  assert.match(sugOpen, /加入 Todo/);
  assert.match(sugOpen, /忽略/);
  assert.match(sugOpen, /采集信号/);
  assert.match(sugOpen, /已处理 1 条/);
});

test('GoalLoopSourceDialog renders pill kind selector without native select', () => {
  setLocale('zh');
  const html = renderToStaticMarkup(
    createElement(GoalLoopSourceDialog, {
      onSave: () => undefined,
      onCancel: () => undefined,
    }),
  );
  assert.match(html, /添加信号源/);
  assert.match(html, /Trace 复盘/);
  assert.match(html, /Git 仓库/);
  assert.equal(html.includes('<select'), false);
});

function elements(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  return [node, ...elements((node.props as { children?: ReactNode }).children)];
}

function nodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  return isValidElement(node) ? nodeText((node.props as { children?: ReactNode }).children) : '';
}

test('ComposerMenu renders Goal Loop beside supervise without hiding native goal and triggers onOpen', () => {
  setLocale('zh');
  let opened = 0;
  let closes = 0;
  const inactive = ComposerMenu({
    commands: [],
    goal: { controls: ['show', 'pause', 'clear'], actions: ['set'] },
    running: false,
    attachTitle: 'attach',
    onAttach: () => undefined,
    onBrowse: () => undefined,
    onGoal: () => undefined,
    onSupervise: () => undefined,
    goalLoop: { active: false, onOpen: () => { opened += 1; } },
    close: () => { closes += 1; },
  });
  const items = elements(inactive).filter((el) => el.props.role === 'menuitem');
  const goalSetIdx = items.findIndex((el) => nodeText(el.props.children).includes(t('goal.set')));
  const supIdx = items.findIndex((el) => nodeText(el.props.children).includes(t('supervise.menuLabel')));
  const loopIdx = items.findIndex((el) => nodeText(el.props.children).includes(t('goalLoop.menuLabel')));
  assert.ok(goalSetIdx >= 0, 'native /goal entry stays visible');
  assert.ok(supIdx >= 0, 'supervise entry stays visible');
  assert.equal(loopIdx, supIdx + 1, 'goal loop sits beside supervise');
  assert.ok(nodeText(items[loopIdx]!.props.children).includes(t('goalLoop.menuHint')));
  assert.ok(elements(items[loopIdx]!.props.children).some((el) => el.type === IconTarget));
  items[loopIdx]!.props.onClick();
  assert.equal(opened, 1);
  assert.equal(closes, 1);

  const active = ComposerMenu({
    commands: [],
    running: false,
    attachTitle: 'attach',
    onAttach: () => undefined,
    onBrowse: () => undefined,
    onGoal: () => undefined,
    goalLoop: { active: true, onOpen: () => undefined },
    close: () => undefined,
  });
  const activeItem = elements(active).find((el) => nodeText(el.props.children).includes(t('goalLoop.edit')));
  assert.ok(activeItem, 'active goal loop switches label to edit');
  assert.ok(elements(activeItem.props.children).some((el) => el.type === IconCheck), 'active goal loop displays checkmark');
});

test('pageGoalLoopEntry only exposes Goal Loop for the active non-archived thread', () => {
  setLocale('zh');
  const baseThread = { id: 't-active', archivedAt: null } as Thread;
  const otherThread = { id: 't-other', archivedAt: null } as Thread;
  const archivedThread = { id: 't-active', archivedAt: '2026-12-22T00:00:00.000Z' } as Thread;
  let picked: Thread | null = null;
  const onGoalLoop = (thread: Thread) => { picked = thread; };

  assert.deepEqual(pageGoalLoopEntry(otherThread, onGoalLoop, 't-active'), []);
  assert.deepEqual(pageGoalLoopEntry(archivedThread, onGoalLoop, 't-active'), []);
  assert.deepEqual(pageGoalLoopEntry(baseThread, undefined, 't-active'), []);

  const entries = pageGoalLoopEntry(baseThread, onGoalLoop, 't-active');
  assert.equal(entries.length, 1);
  const entry = entries[0] as { id: string; label: string; icon: unknown; onSelect: () => void };
  assert.equal(entry.id, 'goal-loop');
  assert.equal(entry.label, t('goalLoop.menuLabel'));
  assert.equal(entry.icon, IconTarget);
  entry.onSelect();
  assert.equal(picked, baseThread);
});

test('GoalLoopPanel auto-expands on openNonce and highlights adding data sources when empty', () => {
  setLocale('zh');
  const noSourcesLoop: GoalLoopRecord = { ...sampleLoop, sources: [], suggestions: [] };
  const expanded = renderToStaticMarkup(
    createElement(GoalLoopPanel, {
      api: {} as Api,
      threadId: 'thread-demo',
      loop: noSourcesLoop,
      openNonce: 1,
      onChange: () => undefined,
      onOpenWorker: () => undefined,
      onEdit: () => undefined,
      onError: () => undefined,
    }),
  );
  assert.match(expanded, /goal-loop-body/, 'auto-expands immediately when openNonce > 0');
  assert.match(expanded, /Todo/);
  assert.match(expanded, /建议/);
  assert.match(expanded, /添加数据源/);

  const sugEmpty = renderToStaticMarkup(
    createElement(GoalLoopCard, {
      loop: noSourcesLoop,
      defaultOpen: true,
      defaultTab: 'suggestions',
      onAction: () => undefined,
      onAddItem: () => undefined,
      onUpdateItem: () => undefined,
      onDeleteItem: () => undefined,
      onAddSource: () => undefined,
    }),
  );
  assert.match(sugEmpty, /Trace 复盘/);
  assert.match(sugEmpty, /Git 仓库/);
  assert.match(sugEmpty, /飞书群/);
  assert.match(sugEmpty, /Webhook/);
  assert.match(sugEmpty, /添加数据源/);

  const collapsed = renderToStaticMarkup(
    createElement(GoalLoopPanel, {
      api: {} as Api,
      threadId: 'thread-demo',
      loop: noSourcesLoop,
      openNonce: 0,
      onChange: () => undefined,
      onOpenWorker: () => undefined,
      onEdit: () => undefined,
      onError: () => undefined,
    }),
  );
  assert.equal(collapsed.includes('goal-loop-body'), false, 'stays collapsed when openNonce is 0');
});

test('composerGoalLoopAction provides distinct create/edit labels and searchable keywords for desktop + menu', () => {
  setLocale('zh');
  const create = composerGoalLoopAction({ active: false, onOpen: () => undefined });
  assert.equal(create.id, 'composer:goal-loop');
  assert.equal(create.label, t('goalLoop.menuLabel'));
  assert.equal(create.hint, t('goalLoop.menuHint'));
  assert.ok(create.keywords?.includes('数据源'));

  const edit = composerGoalLoopAction({ active: true, onOpen: () => undefined });
  assert.equal(edit.label, t('goalLoop.edit'));
});

test('GoalLoopCard displays needs_human badge only for risky suggestions and formats triage collect notice', () => {
  setLocale('zh');
  const triagedLoop: GoalLoopRecord = {
    ...sampleLoopWithSignals,
    suggestions: [
      {
        ...sampleLoopWithSignals.suggestions![0]!,
        id: 'sg-risk',
        title: '重构主界面视觉层次',
        risk: 'needs_human',
        triageNote: '涉及 UI 审美取舍',
      },
      {
        ...sampleLoopWithSignals.suggestions![1]!,
        id: 'sg-routine',
        title: '修复分页参数越界',
        risk: 'routine',
      },
    ],
  };

  const notice = formatGoalLoopCollectNotice({
    collected: 2,
    skippedDuplicates: 0,
    filteredNoise: 5,
    mergedDuplicates: 1,
  });
  assert.equal(notice, '新增 2 条 · 过滤 5 条噪音 · 合并 1 条重复');

  const noticeOnlyNoise = formatGoalLoopCollectNotice({
    collected: 2,
    skippedDuplicates: 0,
    filteredNoise: 5,
    mergedDuplicates: 0,
  });
  assert.equal(noticeOnlyNoise, '新增 2 条 · 过滤 5 条噪音');

  const noticePlain = formatGoalLoopCollectNotice({
    collected: 2,
    skippedDuplicates: 3,
    filteredNoise: 0,
    mergedDuplicates: 0,
  });
  assert.equal(noticePlain, '新增 2，跳过重复 3');

  const html = renderToStaticMarkup(
    createElement(GoalLoopCard, {
      loop: triagedLoop,
      defaultOpen: true,
      defaultTab: 'suggestions',
      notice,
      onAction: () => undefined,
      onAddItem: () => undefined,
      onUpdateItem: () => undefined,
      onDeleteItem: () => undefined,
      onCollect: () => undefined,
    }),
  );
  assert.match(html, /新增 2 条 · 过滤 5 条噪音 · 合并 1 条重复/);
  assert.equal((html.match(/goal-loop-risk needs-human/g) ?? []).length, 1);
  assert.match(html, /需拍板/);
  assert.match(html, /title="涉及 UI 审美取舍"/);

  setLocale('en');
  assert.equal(
    formatGoalLoopCollectNotice({ collected: 2, skippedDuplicates: 0, filteredNoise: 5, mergedDuplicates: 1 }),
    'Added 2 · filtered 5 noise · merged 1 duplicate',
  );
});
