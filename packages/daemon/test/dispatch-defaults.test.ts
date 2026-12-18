import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDefaultDelegateRoot, patchDispatchDefaults, readDispatchDefaults, resolveDefaultDelegate } from '../src/dispatch-defaults.js';

test('defaultDelegate defaults to false for missing and malformed stored values', () => {
  assert.equal(readDispatchDefaults(null).defaultDelegate, false);
  assert.equal(readDispatchDefaults({ autoDispatch: true, autoApprove: false }).defaultDelegate, false);
  assert.equal(readDispatchDefaults({ defaultDelegate: 'true' }).defaultDelegate, false);
  assert.equal(readDispatchDefaults({ defaultDelegate: true }).defaultDelegate, true);
});

test('defaultDelegate patches incrementally without changing other dispatch settings', () => {
  const initial = readDispatchDefaults({ autoDispatch: true, autoApprove: false });
  const enabled = patchDispatchDefaults(initial, { defaultDelegate: true });
  assert.equal(enabled.defaultDelegate, true);
  assert.equal(enabled.autoDispatch, true);
  assert.equal(enabled.autoApprove, false);

  const disabled = patchDispatchDefaults(enabled, { defaultDelegate: false });
  assert.equal(disabled.defaultDelegate, false);
  assert.deepEqual(disabled.threads, initial.threads);
  assert.equal(disabled.global, initial.global);
});

test('thread delegate overrides distinguish true, false and inherit', () => {
  const initial = readDispatchDefaults({ defaultDelegate: false });
  const enabled = patchDispatchDefaults(initial, { threadDefaultDelegate: { threadId: 'root-a', enabled: true } });
  assert.equal(resolveDefaultDelegate(enabled, 'root-a'), true);
  assert.equal(resolveDefaultDelegate(enabled, 'root-b'), false);

  const globalOn = patchDispatchDefaults(enabled, { defaultDelegate: true });
  const hidden = patchDispatchDefaults(globalOn, { threadDefaultDelegate: { threadId: 'root-a', enabled: false } });
  assert.equal(resolveDefaultDelegate(hidden, 'root-a'), false, 'explicit false wins over global true');
  assert.equal(resolveDefaultDelegate(hidden, 'root-b'), true);

  const inherited = patchDispatchDefaults(hidden, { threadDefaultDelegate: { threadId: 'root-a', enabled: null } });
  assert.equal(resolveDefaultDelegate(inherited, 'root-a'), true, 'null clears the override');
  assert.deepEqual(inherited.threadDelegateOverrides, {});
});

test('all derived child kinds are ineligible even without a topic group', () => {
  assert.equal(isDefaultDelegateRoot({ id: 'root' }), true);
  assert.equal(isDefaultDelegateRoot({ id: 'root', forkGroup: 'root', forkKind: 'handoff' }), true);
  assert.equal(isDefaultDelegateRoot({ id: 'child', forkGroup: 'root' }), false);
  assert.equal(isDefaultDelegateRoot({ id: 'child', forkKind: 'fork' }), false);
  assert.equal(isDefaultDelegateRoot({ id: 'child', forkKind: 'ask' }), false);
  assert.equal(isDefaultDelegateRoot({ id: 'child', supervised: true }), false);
  assert.equal(isDefaultDelegateRoot({ id: 'legacy', forkedFrom: 'root' }), false, 'legacy fork may only carry forkedFrom');
  assert.equal(isDefaultDelegateRoot({ id: 'legacy', forkedFrom: 'root', forkKind: 'fork' }), false);
  assert.equal(isDefaultDelegateRoot({ id: 'handoff', forkedFrom: 'root', forkGroup: 'root', forkKind: 'handoff' }), true, 'unsupervised handover continuation is a root');
  assert.equal(isDefaultDelegateRoot({ id: 'handoff-worker', forkedFrom: 'root', forkGroup: 'root', forkKind: 'handoff', supervised: true }), false);
});

test('resolver tolerates old and partial daemon responses', () => {
  const legacy = { threads: {}, global: null, autoDispatch: false, autoApprove: true };
  assert.doesNotThrow(() => resolveDefaultDelegate(legacy, 'root'));
  assert.equal(resolveDefaultDelegate(legacy, 'root'), false);

  const previousVersion = { defaultDelegate: true };
  assert.equal(resolveDefaultDelegate(previousVersion, 'root'), true);
  assert.equal(resolveDefaultDelegate({ defaultDelegate: true, threadDelegateOverrides: null }, 'root'), true);
  assert.equal(resolveDefaultDelegate({ defaultDelegate: 'true', threadDelegateOverrides: { root: 'yes' } as unknown as Record<string, boolean> }, 'root'), false);
  assert.equal(resolveDefaultDelegate(null, 'root'), false);
  assert.deepEqual(readDispatchDefaults(legacy).threadDelegateOverrides, {});
});
