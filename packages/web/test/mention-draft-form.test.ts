import test from 'node:test';
import assert from 'node:assert/strict';
import { hourlyFromServer, hourlySynced, type HourlyDraft } from '../src/mention-draft-form';

const idle: HourlyDraft = { value: '6', hourlyDirty: false, focused: false };

test('hourly polling only syncs an idle editor', () => {
  assert.deepEqual(hourlyFromServer(idle, 9), { value: '9', hourlyDirty: false, focused: false });

  const focused = { ...idle, focused: true };
  assert.equal(hourlyFromServer(focused, 9), focused, 'focus without edits keeps the local value');

  const hourlyDirty = { value: '12', hourlyDirty: true, focused: true };
  assert.equal(hourlyFromServer(hourlyDirty, 6), hourlyDirty, 'an unsaved value is never overwritten by a poll');
});

test('hourly save success and validation reset explicitly resynchronize the draft', () => {
  const editing = { value: '12', hourlyDirty: true, focused: true };
  assert.deepEqual(hourlySynced(editing, 12), { value: '12', hourlyDirty: false, focused: true });
  const invalid = { value: '99', hourlyDirty: true, focused: false };
  assert.deepEqual(hourlySynced(invalid, 6), { value: '6', hourlyDirty: false, focused: false });

  const saved = hourlySynced(editing, 12);
  assert.deepEqual(hourlyFromServer({ ...saved, focused: false }, 12), { value: '12', hourlyDirty: false, focused: false });
});
