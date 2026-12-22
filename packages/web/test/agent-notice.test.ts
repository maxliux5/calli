import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/index.js';
import { groupSupervisionItems, type AgentNoticeEntry } from '../src/supervision.js';
import type { Item } from '../src/timeline.js';
import { AgentNoticeGroup, AgentNoticeItem, isLongNoticeText, NOTICE_COLLAPSE_LENGTH } from '../src/components/AgentNoticeGroup.js';

function inLocale<T>(id: 'zh' | 'en' | 'ja', fn: () => T): T {
  setLocale(id);
  try {
    return fn();
  } finally {
    setLocale('zh');
  }
}

const notice = (key: string, text: string, confirmation = false, turnId = 't1'): AgentNoticeEntry => ({
  kind: 'notice',
  key,
  turnId,
  text,
  confirmation,
});

const warning = (key: string, text: string, turnId = 't1'): Item => ({
  kind: 'agent-warning',
  key,
  turnId,
  text,
  warning: true,
});

test('groupSupervisionItems merges consecutive ordinary notices and leaves single notices ungrouped', () => {
  const single = groupSupervisionItems([notice('n1', 'Short notice')]);
  assert.equal(single.length, 1);
  assert.equal(single[0].kind, 'item');

  const pair = groupSupervisionItems([
    notice('n1', 'First review done'),
    notice('n2', 'Second review done'),
  ]);
  assert.equal(pair.length, 1);
  assert.equal(pair[0].kind, 'notice-group');
  if (pair[0].kind === 'notice-group') {
    assert.deepEqual(pair[0].entries.map((entry) => entry.key), ['n1', 'n2']);
    assert.equal(pair[0].key, 'notice-group:n1');
  }

  const six = Array.from({ length: 6 }, (_, i) => notice(`n${i + 1}`, `Blind review ${i + 1} finished`));
  const mergedSix = groupSupervisionItems(six);
  assert.equal(mergedSix.length, 1);
  assert.equal(mergedSix[0].kind, 'notice-group');
  if (mergedSix[0].kind === 'notice-group') {
    assert.equal(mergedSix[0].entries.length, 6);
  }
});

test('groupSupervisionItems never folds confirmation notices or agent warnings and splits runs around them', () => {
  const items: Item[] = [
    notice('n1', 'Review 1'),
    notice('n2', 'Review 2'),
    notice('c1', 'Confirm plan', true),
    notice('n3', 'Review 3'),
    notice('n4', 'Review 4'),
    warning('w1', 'Model fallback warning'),
    notice('n5', 'Review 5'),
    notice('c2', 'Confirm deploy', true),
    notice('n6', 'Review 6'),
  ];

  const grouped = groupSupervisionItems(items);
  assert.deepEqual(
    grouped.map((entry) => {
      if (entry.kind === 'notice-group') return `group:${entry.entries.map((e) => e.key).join(',')}`;
      if (entry.kind === 'item') return `item:${entry.item.key}`;
      return entry.kind;
    }),
    [
      'group:n1,n2',
      'item:c1',
      'group:n3,n4',
      'item:w1',
      'item:n5',
      'item:c2',
      'item:n6',
    ],
  );
});

test('isLongNoticeText respects length threshold and newlines', () => {
  assert.equal(isLongNoticeText('a'.repeat(NOTICE_COLLAPSE_LENGTH)), false);
  assert.equal(isLongNoticeText('a'.repeat(NOTICE_COLLAPSE_LENGTH + 1)), true);
  assert.equal(isLongNoticeText('Line 1\nLine 2'), true);
  assert.equal(isLongNoticeText(`  ${'a'.repeat(NOTICE_COLLAPSE_LENGTH)}  \n`), false);
});

test('AgentNoticeItem renders short notices inline, folds long notices, and keeps confirmations direct', () => {
  const shortHtml = renderToStaticMarkup(createElement(AgentNoticeItem, {
    item: notice('n-short', 'Invisible notice fixture'),
  }));
  assert.match(shortHtml, /class="agent-notice agent-notice-inline"/);
  assert.doesNotMatch(shortHtml, /aria-expanded/);
  assert.match(shortHtml, /通知你 Invisible notice fixture/);

  const longText = `独立盲审结束：# 任务卡 66：统一后台工作项服务端单源投影（WorkItems Projection）已生成报告\n请检查阻断项并确认是否合入。`;
  const longCollapsed = renderToStaticMarkup(createElement(AgentNoticeItem, {
    item: notice('n-long', longText),
  }));
  assert.match(longCollapsed, /aria-expanded="false"/);
  assert.match(longCollapsed, /aria-label="展开通知详情"/);
  assert.match(longCollapsed, /agent-notice-preview/);
  assert.doesNotMatch(longCollapsed, /agent-notice-detail/);

  const longExpanded = renderToStaticMarkup(createElement(AgentNoticeItem, {
    item: notice('n-long', longText),
    defaultOpen: true,
  }));
  assert.match(longExpanded, /aria-expanded="true"/);
  assert.match(longExpanded, /aria-label="收起通知详情"/);
  assert.match(longExpanded, /agent-notice-detail/);
  assert.match(longExpanded, /请检查阻断项并确认是否合入。/);

  const longConfirm = notice('c-long', `${'待确认说明'.repeat(20)}\n第二行说明`, true);
  const confirmHtml = renderToStaticMarkup(createElement(AgentNoticeItem, {
    item: longConfirm,
    title: '长标题确认事项'.repeat(10),
    action: createElement('a', { href: '#/todos' }, '去计划页'),
  }));
  assert.doesNotMatch(confirmHtml, /aria-expanded/);
  assert.match(confirmHtml, /待你确认：/);
  assert.match(confirmHtml, /href="#\/todos"/);
});

test('AgentNoticeGroup collapses by default and expands every entry with localized labels', () => {
  const entries = Array.from({ length: 6 }, (_, i) =>
    notice(`g-${i + 1}`, `独立盲审结束：任务卡 ${64 + i} 报告摘要内容 ${'详情'.repeat(15)}`));

  const collapsed = renderToStaticMarkup(createElement(AgentNoticeGroup, { entries }));
  assert.match(collapsed, /aria-expanded="false"/);
  assert.match(collapsed, /aria-label="展开 6 条通知"/);
  assert.match(collapsed, /6 条通知/);
  assert.match(collapsed, /独立盲审结束：任务卡 64/);
  assert.doesNotMatch(collapsed, /agent-notice-list/);
  assert.doesNotMatch(collapsed, /任务卡 69/);

  const expanded = renderToStaticMarkup(createElement(AgentNoticeGroup, { entries, defaultOpen: true }));
  assert.match(expanded, /aria-expanded="true"/);
  assert.match(expanded, /aria-label="收起 6 条通知"/);
  assert.match(expanded, /agent-notice-list/);
  for (let i = 0; i < 6; i++) {
    assert.match(expanded, new RegExp(`>${i + 1}\\.<`));
    assert.match(expanded, new RegExp(`任务卡 ${64 + i}`));
  }

  inLocale('en', () => {
    const one = renderToStaticMarkup(createElement(AgentNoticeGroup, { entries: [entries[0]] }));
    assert.match(one, /Expand 1 notice/);
    assert.match(one, />1 notice</);
    const many = renderToStaticMarkup(createElement(AgentNoticeGroup, { entries, defaultOpen: true }));
    assert.match(many, /Collapse 6 notices/);
    assert.match(many, />6 notices</);
  });

  inLocale('ja', () => {
    const many = renderToStaticMarkup(createElement(AgentNoticeGroup, { entries }));
    assert.match(many, /6 件の通知を展開/);
    assert.match(many, />6 件の通知</);
  });
});
