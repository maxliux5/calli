import test from 'node:test';
import assert from 'node:assert/strict';
import { addSelfTriggerPhrase, defaultSelfTriggers, selfTriggersOf } from '../src/lark-self-trigger.js';

test('self-trigger defaults remain opt-in with the two spoken phrases', () => {
  assert.deepEqual(defaultSelfTriggers(), { enabled: false, phrases: ['我看看', '我试试'], pollIntervalSec: 15, cwd: null });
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
