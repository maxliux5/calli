import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MENTION_PERMISSION_MODES,
  mentionPermissionChange,
  mentionPermissionMode,
} from '../src/mention-draft-permission';

test('mention permission menu has exactly the four supported levels', () => {
  assert.deepEqual(MENTION_PERMISSION_MODES, ['readonly_auto', 'ask', 'auto_edit', 'full_access']);
});

test('missing or unknown server values display the safe readonly default', () => {
  assert.equal(mentionPermissionMode(undefined), 'readonly_auto');
  assert.equal(mentionPermissionMode(null), 'readonly_auto');
  assert.equal(mentionPermissionMode(''), 'readonly_auto');
  assert.equal(mentionPermissionMode('superuser'), 'readonly_auto');
  for (const mode of MENTION_PERMISSION_MODES) assert.equal(mentionPermissionMode(mode), mode);
});

test('choosing a different level sends only permissionMode; choosing the displayed one sends nothing', () => {
  assert.deepEqual(mentionPermissionChange({ permissionMode: 'readonly_auto' }, 'ask'), { permissionMode: 'ask' });
  assert.deepEqual(mentionPermissionChange({}, 'full_access'), { permissionMode: 'full_access' });
  assert.equal(mentionPermissionChange({ permissionMode: 'ask' }, 'ask'), undefined);
  assert.equal(mentionPermissionChange({}, 'readonly_auto'), undefined, 'the legacy missing value already displays readonly_auto');
  assert.equal(mentionPermissionChange({ permissionMode: 'unexpected' as any }, 'readonly_auto'), undefined);
});
