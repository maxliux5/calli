import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectDelegationIntent, hasExplicitDispatchIntent } from '../src/threads.js';

test('spoken requests for a new agent are detected as explicit dispatch', () => {
  const phrases = [
    '派agent修复',
    '派个agent去修',
    '派个 Agent 处理一下',
    '派个子agent排查',
    '让agent处理',
    '叫子agent继续',
    '交给子分支实现',
    '派发任务',
    '派活',
    '派给agent',
    'delegate this fix',
    'dispatch a sub-agent',
  ];
  for (const phrase of phrases) {
    assert.equal(detectDelegationIntent(phrase), true, phrase);
    assert.equal(hasExplicitDispatchIntent(phrase), true, phrase);
  }
});

test('supervision and manual branch wording show forks without forcing a new branch', () => {
  const phrases = ['督促一下', '定时巡检', '盯着做完', '接手推进', '看看子分支状态', '开个分支', '新开个子分支', 'supervise this topic'];
  for (const phrase of phrases) {
    assert.equal(detectDelegationIntent(phrase), true, phrase);
    assert.equal(hasExplicitDispatchIntent(phrase), false, phrase);
  }
});

test('ordinary questions and unrelated coding requests do not trigger delegation hints', () => {
  const phrases = ['今天天气不错', '总结一下这段代码', '修复登录页的样式', '这个方案有什么风险？'];
  for (const phrase of phrases) {
    assert.equal(detectDelegationIntent(phrase), false, phrase);
    assert.equal(hasExplicitDispatchIntent(phrase), false, phrase);
  }
});
