import test from 'node:test';
import assert from 'node:assert/strict';
import { addSelfTriggerPhrase, defaultSelfTriggers, researchRouteDraft, selfTriggersOf } from '../src/lark-self-trigger.js';

test('self-trigger defaults remain opt-in with the two spoken phrases', () => {
  assert.deepEqual(defaultSelfTriggers(), { enabled: false, phrases: ['我看看', '我试试'], pollIntervalSec: 15, cwd: null, targetHost: 'auto', routes: [] });
  assert.deepEqual(selfTriggersOf({}).phrases, ['我看看', '我试试']);
  assert.equal(selfTriggersOf({ selfTriggers: { enabled: true, phrases: ['我看看'], pollIntervalSec: 30 } }).cwd, null);
});

test('phrase chips trim, deduplicate case-insensitively and enforce limits', () => {
  assert.deepEqual(addSelfTriggerPhrase(['我看看'], '  我试试  '), { ok: true, phrases: ['我看看', '我试试'] });
  assert.deepEqual(addSelfTriggerPhrase(['Look'], ' look '), { ok: false, reason: 'duplicate' });
  assert.deepEqual(addSelfTriggerPhrase(['我看看'], '   '), { ok: false, reason: 'empty' });
  assert.deepEqual(addSelfTriggerPhrase([], '字'.repeat(41)), { ok: false, reason: 'long' });
  assert.deepEqual(addSelfTriggerPhrase(Array.from({ length: 20 }, (_, i) => `p${i}`), 'new'), { ok: false, reason: 'many' });
});

test('route drafts split comma-separated keywords and keep only absolute optional folders', () => {
  assert.deepEqual(researchRouteDraft([], ' 客服，billing,客服 ', 'devbox', ' /srv/project '), {
    ok: true,
    rule: { keywords: ['客服', 'billing'], hostId: 'devbox', cwd: '/srv/project' },
  });
  assert.deepEqual(researchRouteDraft([], '客服', 'devbox', ''), {
    ok: true,
    rule: { keywords: ['客服'], hostId: 'devbox' },
  });
  assert.deepEqual(researchRouteDraft([], ' , ', 'devbox', ''), { ok: false, reason: 'empty' });
  assert.deepEqual(researchRouteDraft([], '客服', 'devbox', 'relative/path'), { ok: false, reason: 'cwd' });
  assert.equal(researchRouteDraft(Array.from({ length: 20 }, (_, i) => ({ keywords: [`k${i}`], hostId: 'local' })), '新', 'local', '').ok, false);
});
