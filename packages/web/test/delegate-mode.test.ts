import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { Api } from '../src/api.js';
import { ComposerMenu } from '../src/components/ComposerMenu.js';
import { DelegatePill, delegateModeReducer, sendTurnWithDelegate } from '../src/components/Composer.js';
import { t } from '../src/i18n/index.js';

function elements(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  return [node, ...elements((node.props as { children?: ReactNode }).children)];
}

function text(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join('');
  return isValidElement(node) ? text((node.props as { children?: ReactNode }).children) : '';
}

test('the plus menu renders a checked delegate switch and invokes its one-turn state', () => {
  let next: boolean | undefined;
  let closes = 0;
  const menu = ComposerMenu({
    commands: [], running: false, attachTitle: 'attach', onAttach: () => undefined, onBrowse: () => undefined,
    onGoal: () => undefined, delegateMode: { active: false, onChange: active => { next = active; } },
    onSupervise: () => undefined, close: () => { closes += 1; },
  });
  const item = elements(menu).find(element => element.props.role === 'menuitemcheckbox')!;
  assert.ok(item);
  assert.equal(item.props['aria-checked'], false);
  assert.ok(text(item.props.children).includes(t('composer.delegateMenu')));
  item.props.onClick();
  assert.equal(next, true);
  assert.equal(closes, 1);

  const checked = elements(ComposerMenu({
    commands: [], running: false, attachTitle: 'attach', onAttach: () => undefined, onBrowse: () => undefined,
    onGoal: () => undefined, delegateMode: { active: true, onChange: () => undefined }, close: () => undefined,
  })).find(element => element.props.role === 'menuitemcheckbox')!;
  assert.equal(checked.props['aria-checked'], true);
});

test('the active chip uses the plan pill treatment and can be dismissed', () => {
  let exited = 0;
  const pill = DelegatePill({ onExit: () => { exited += 1; } });
  const button = elements(pill).find(element => element.type === 'button')!;
  assert.equal(button.props.className, 'plan-pill');
  assert.ok(text(button.props.children).includes(t('composer.delegatePill')));
  button.props.onClick();
  assert.equal(exited, 1);
});

test('delegate state resets after success, thread changes, and explicit dismissal, but not failure', () => {
  assert.equal(delegateModeReducer(false, 'toggle'), true);
  assert.equal(delegateModeReducer(true, 'sent'), false);
  assert.equal(delegateModeReducer(true, 'failed'), true);
  assert.equal(delegateModeReducer(true, 'thread'), false);
  assert.equal(delegateModeReducer(true, 'off'), false);
  assert.equal(delegateModeReducer(false, 'sent'), false);
});

test('send passes delegate:true, consumes it on success, and preserves it on failure', async () => {
  let active = true;
  const settle = (result: 'sent' | 'failed') => { active = delegateModeReducer(active, result); };
  let options: { delegate?: boolean } | undefined;
  await sendTurnWithDelegate(async opts => { options = opts; }, true, settle);
  assert.deepEqual(options, { delegate: true });
  assert.equal(active, false);

  active = true;
  await assert.rejects(
    () => sendTurnWithDelegate(async () => { throw new Error('send failed'); }, true, settle),
    /send failed/,
  );
  assert.equal(active, true);

  await sendTurnWithDelegate(opts => { options = opts; }, false, settle);
  assert.equal(options, undefined);
});

test('startTurn sends delegate only for the locked turn', async (context) => {
  const bodies: Array<Record<string, unknown>> = [];
  const urls: string[] = [];
  context.mock.method(globalThis, 'fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ turnId: 'turn-1' });
  }) as typeof fetch);

  const api = new Api('test-token', 'https://hub.example.test');
  await api.startTurn('thread-1', 'delegate this', [], { delegate: true });
  await api.startTurn('thread-1', 'ordinary');
  assert.match(urls[0]!, /\/api\/threads\/thread-1\/turns$/);
  assert.equal(bodies[0]!.delegate, true);
  assert.equal(Object.hasOwn(bodies[1]!, 'delegate'), false);
});
