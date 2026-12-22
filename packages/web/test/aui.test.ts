import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AuiCardSpec, GoalLoopRecord } from '../src/api';
import { AuiCard, formatAuiFieldValue, initialAuiValues } from '../src/components/AuiCard';
import { GoalLoopModal, GoalLoopStartDialog, buildGoalLoopChatPrompt } from '../src/components/GoalCard';
import { setLocale } from '../src/i18n';
import { supervisionTurnHasBlocker } from '../src/supervision';
import { buildTimeline, type StoredEvent } from '../src/timeline';

const fullCard: AuiCardSpec = {
  id: 'card-1',
  title: '确认创建长期目标',
  subtitle: '已自动预填目标与信号源，请确认后创建',
  surface: 'inline',
  intent: 'goal_loop_create',
  submitLabel: '创建并启动',
  cancelLabel: '暂不创建',
  blocks: [
    { type: 'callout', tone: 'info', text: '已自动查到企微反馈群与当前仓库路径' },
    { type: 'text', name: 'objective', label: '长期目标', value: '持续压降企微 Agent 转人工率', required: true },
    { type: 'textarea', name: 'doneWhen', label: '验收标准', value: '连续 7 天转人工率 < 5%', rows: 3 },
    {
      type: 'select',
      name: 'cadence',
      label: '巡检节奏',
      options: [
        { value: 'daily', label: '每日一次' },
        { value: 'hourly', label: '每小时' },
      ],
      value: 'daily',
    },
    {
      type: 'multiselect',
      name: 'sources',
      label: '外部信号源',
      options: [
        { value: 'trace_rsi', label: 'Trace 复盘', description: '近 24h 异常会话' },
        { value: 'feishu_chat:oc_1:反馈群', label: '企微反馈群', description: '自动拉取用户反馈' },
      ],
      values: ['trace_rsi'],
    },
    { type: 'toggle', name: 'autoAdvance', label: '完成后自动推进下一条', description: '子分支完成后自动派下一个 Todo', checked: true },
    { type: 'list', name: 'todos', label: '初始 Todo', items: ['排查 Top 10 转人工会话', '补全回归用例'] },
  ],
};

test('buildTimeline pairs aui.card and aui.resolved and protects pending cards from folding', () => {
  const baseEvents: StoredEvent[] = [
    {
      threadId: 't1',
      seq: 1,
      turnId: 'turn-1',
      type: 'turn.started',
      ts: '2026-12-22T01:00:00.000Z',
      data: { text: '设定长期目标' },
    },
    {
      threadId: 't1',
      seq: 2,
      turnId: 'turn-1',
      type: 'aui.card',
      ts: '2026-12-22T01:00:05.000Z',
      data: { card: fullCard },
    },
  ];

  const pending = buildTimeline(baseEvents);
  const pendingItem = pending.items.find((it) => it.kind === 'aui');
  assert.ok(pendingItem && pendingItem.kind === 'aui');
  assert.equal(pendingItem.resolution, null);
  assert.equal(supervisionTurnHasBlocker([pendingItem]), true);

  const resolvedTimeline = buildTimeline([
    ...baseEvents,
    {
      threadId: 't1',
      seq: 3,
      turnId: 'turn-1',
      type: 'aui.resolved',
      ts: '2026-12-22T01:01:00.000Z',
      data: { cardId: 'card-1', action: 'submit', values: { objective: '压降转人工率' }, summary: '压降转人工率 · 2 条 Todo' },
    },
  ]);
  const resolvedItem = resolvedTimeline.items.find((it) => it.kind === 'aui');
  assert.ok(resolvedItem && resolvedItem.kind === 'aui');
  assert.equal(resolvedItem.resolution?.action, 'submit');
  assert.equal(resolvedItem.resolution?.summary, '压降转人工率 · 2 条 Todo');
  assert.equal(supervisionTurnHasBlocker([resolvedItem]), false);
});

test('AuiCard renders all 7 block types with no native select and no emoji', () => {
  setLocale('zh');
  const html = renderToStaticMarkup(
    createElement(AuiCard, {
      card: fullCard,
      resolution: null,
      onRespond: async () => undefined,
    }),
  );
  assert.ok(html.includes('确认创建长期目标'));
  assert.ok(html.includes('已自动查到企微反馈群与当前仓库路径'));
  assert.ok(html.includes('持续压降企微 Agent 转人工率'));
  assert.ok(html.includes('连续 7 天转人工率 &lt; 5%'));
  assert.ok(html.includes('role="radiogroup"'));
  assert.ok(html.includes('role="group"'));
  assert.ok(html.includes('role="switch"'));
  assert.ok(html.includes('排查 Top 10 转人工会话'));
  assert.ok(html.includes('创建并启动'));
  assert.equal(/<select[\s>]/i.test(html), false);
  assert.equal(/\p{Extended_Pictographic}/u.test(html), false);
});

test('AuiCard modal surface renders both reopen pill and dialog when unresolved', () => {
  setLocale('zh');
  const modalCard: AuiCardSpec = { ...fullCard, id: 'card-modal', surface: 'modal' };
  const html = renderToStaticMarkup(
    createElement(AuiCard, {
      card: modalCard,
      resolution: null,
      autoOpenModal: true,
      onRespond: async () => undefined,
    }),
  );
  assert.ok(html.includes('待确认卡片'));
  assert.ok(html.includes('打开'));
  assert.ok(html.includes('role="dialog"'));
  assert.ok(html.includes('aria-modal="true"'));

  const collapsedOnly = renderToStaticMarkup(
    createElement(AuiCard, {
      card: modalCard,
      resolution: null,
      autoOpenModal: false,
      onRespond: async () => undefined,
    }),
  );
  assert.ok(collapsedOnly.includes('待确认卡片'));
  assert.equal(collapsedOnly.includes('role="dialog"'), false);
});

test('AuiCard collapses submitted and cancelled states cleanly', () => {
  setLocale('zh');
  const submittedHtml = renderToStaticMarkup(
    createElement(AuiCard, {
      card: fullCard,
      resolution: {
        cardId: fullCard.id,
        action: 'submit',
        values: { objective: '压降转人工率', todos: ['A', 'B'] },
        summary: '压降转人工率 · 2 条 Todo',
      },
      onRespond: async () => undefined,
    }),
  );
  assert.ok(submittedHtml.includes('已提交'));
  assert.ok(submittedHtml.includes('压降转人工率 · 2 条 Todo'));

  const cancelledHtml = renderToStaticMarkup(
    createElement(AuiCard, {
      card: fullCard,
      resolution: { cardId: fullCard.id, action: 'cancel' },
      onRespond: async () => undefined,
    }),
  );
  assert.ok(cancelledHtml.includes('已取消'));
  assert.equal(cancelledHtml.includes('role="dialog"'), false);
});

test('initialAuiValues and formatAuiFieldValue cover declared block types', () => {
  setLocale('zh');
  const values = initialAuiValues(fullCard);
  assert.equal(values.objective, '持续压降企微 Agent 转人工率');
  assert.deepEqual(values.sources, ['trace_rsi']);
  assert.equal(values.autoAdvance, true);
  assert.deepEqual(values.todos, ['排查 Top 10 转人工会话', '补全回归用例']);

  assert.equal(formatAuiFieldValue(fullCard.blocks[5]!, true), '是');
  assert.equal(formatAuiFieldValue(fullCard.blocks[3]!, 'hourly'), '每小时');
  assert.equal(formatAuiFieldValue(fullCard.blocks[4]!, ['trace_rsi']), 'Trace 复盘');
});

test('GoalLoopStartDialog and GoalLoopModal route new creation to 1-field chat and edits to manual form', () => {
  setLocale('zh');
  const startHtml = renderToStaticMarkup(
    createElement(GoalLoopStartDialog, {
      onStartChat: () => undefined,
      onManual: () => undefined,
      onCancel: () => undefined,
    }),
  );
  assert.ok(startHtml.includes('设定长期目标（Goal Loop）'));
  assert.ok(startHtml.includes('开始对话规划'));
  assert.ok(startHtml.includes('直接手动填表'));
  assert.equal(/<select[\s>]/i.test(startHtml), false);

  const modalNewHtml = renderToStaticMarkup(
    createElement(GoalLoopModal, {
      initial: null,
      onSave: () => undefined,
      onStartChat: () => undefined,
      onCancel: () => undefined,
    }),
  );
  assert.ok(modalNewHtml.includes('开始对话规划'));
  assert.ok(modalNewHtml.includes('直接手动填表'));

  const existing: GoalLoopRecord = {
    threadId: 't1',
    objective: '已有目标',
    doneWhen: '测试通过',
    status: 'active',
    autoAdvance: true,
    maxRounds: 20,
    maxItemAttempts: 2,
    roundsUsed: 1,
    activeItemId: null,
    items: [],
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
  };
  const modalEditHtml = renderToStaticMarkup(
    createElement(GoalLoopModal, {
      initial: existing,
      onSave: () => undefined,
      onStartChat: () => undefined,
      onCancel: () => undefined,
    }),
  );
  assert.ok(modalEditHtml.includes('编辑长期目标'));
  assert.equal(modalEditHtml.includes('开始对话规划'), false);

  const prompt = buildGoalLoopChatPrompt('持续压降企微 Agent 转人工率');
  assert.ok(prompt.includes('持续压降企微 Agent 转人工率'));
  assert.ok(prompt.includes('calli aui show --spec-file -'));
  assert.ok(prompt.includes('goal_loop_create'));
  assert.ok(prompt.includes('surface: "modal"'));
  assert.ok(prompt.includes('objective'));
  assert.ok(prompt.includes('doneWhen'));
  assert.ok(prompt.includes('sources'));
  assert.ok(prompt.includes('todos'));
  assert.ok(prompt.includes('autoAdvance'));
  assert.ok(prompt.includes('startNow'));
});
