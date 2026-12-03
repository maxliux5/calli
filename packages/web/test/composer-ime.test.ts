import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composerEnterAction, isImeComposing } from '../src/components/Composer.js';

const event = (
  isComposing: boolean,
  keyCode: number,
  mods: { key?: string; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean; ctrlKey?: boolean } = {},
) => ({
  key: mods.key ?? 'Enter',
  shiftKey: Boolean(mods.shiftKey),
  altKey: Boolean(mods.altKey),
  metaKey: Boolean(mods.metaKey),
  ctrlKey: Boolean(mods.ctrlKey),
  nativeEvent: { isComposing, keyCode },
}) as Parameters<typeof composerEnterAction>[0];

test('IME composition covers native composition state and Safari key code 229', () => {
  assert.equal(isImeComposing(event(true, 13)), true);
  assert.equal(isImeComposing(event(false, 229)), true);
  assert.equal(isImeComposing(event(false, 13)), false);
});

test('composerEnterAction distinguishes Enter, Cmd/Ctrl+Enter send-now, Shift+Enter, touch, and IME', () => {
  assert.equal(composerEnterAction(event(false, 13), true), 'send');
  assert.equal(composerEnterAction(event(false, 13), false), 'none');
  assert.equal(composerEnterAction(event(false, 13, { metaKey: true }), true), 'send-now');
  assert.equal(composerEnterAction(event(false, 13, { ctrlKey: true }), true), 'send-now');
  assert.equal(composerEnterAction(event(false, 13, { metaKey: true }), false), 'send-now');
  assert.equal(composerEnterAction(event(false, 13, { shiftKey: true }), true), 'none');
  assert.equal(composerEnterAction(event(false, 13, { metaKey: true, shiftKey: true }), true), 'none');
  assert.equal(composerEnterAction(event(false, 13, { altKey: true }), true), 'none');
  assert.equal(composerEnterAction(event(true, 13, { metaKey: true }), true), 'none');
  assert.equal(composerEnterAction(event(false, 229, { metaKey: true }), true), 'none');
});
