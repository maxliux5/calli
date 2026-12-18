import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readDispatchDefaults, resolveDefaultDelegate } from '../../daemon/src/dispatch-defaults.js';

test('legacy dispatch settings without threadDelegateOverrides cannot break the composer', () => {
  const legacy = { threads: {}, global: null, autoDispatch: false, autoApprove: true };
  const normalized = readDispatchDefaults(legacy);
  assert.deepEqual(normalized.threadDelegateOverrides, {});
  assert.equal(normalized.defaultDelegate, false);
  assert.doesNotThrow(() => resolveDefaultDelegate(normalized, 'thread'));
  assert.equal(resolveDefaultDelegate(normalized, 'thread'), false);

  const partial = { defaultDelegate: true };
  assert.doesNotThrow(() => resolveDefaultDelegate(partial, 'thread'));
  assert.equal(resolveDefaultDelegate(partial, 'thread'), true);
});
