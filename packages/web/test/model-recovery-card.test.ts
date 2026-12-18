import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ModelRecoveryCard } from '../src/components/ModelRecoveryCard';
import type { Api, FailureDiagnosis, Thread } from '../src/api';

const diagnosis: FailureDiagnosis = {
  code: 'model_unsupported',
  agentLabel: 'Fake Agent',
  title: '模型未连接：当前模型不可用',
  hint: '模型名称有误，或该模型当前不可用，请换一个模型重试。',
  rawError: "model 'gpt-x' is not supported",
  at: '2026-12-18T08:00:00.000Z',
  canRestoreLastGood: true,
};

function html(value: FailureDiagnosis | null, canRestore = true) {
  const thread = { id: 'thread-1', failureDiagnosis: value ? { ...value, canRestoreLastGood: canRestore } : null } as Thread;
  return renderToStaticMarkup(createElement(ModelRecoveryCard, {
    thread,
    api: {} as Api,
    onFix: () => {},
    onRestored: () => {},
  }));
}

test('recovery card gives the diagnosis, fix and restore actions without building raw details', () => {
  const markup = html(diagnosis);
  assert.match(markup, /model-recovery-card/);
  assert.match(markup, /Fake Agent/);
  assert.match(markup, /当前模型不可用/);
  assert.match(markup, />修复</);
  assert.match(markup, /恢复上次可用/);
  assert.doesNotMatch(markup, /gpt-x/);
});

test('recovery card hides restore when no different snapshot exists and stays absent without a diagnosis', () => {
  assert.doesNotMatch(html(diagnosis, false), /恢复上次可用/);
  assert.equal(html(null), '');
});
