import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ContextGroup, OriginMark, UserOrigin, contextItemTitle, originForUserItem } from '../src/components/MessageOrigin';
import { attachedContextFromEvent, messageOriginFromEvent } from '../src/timeline';

const lark = { kind: 'lark' as const };

test('OriginMark names external turns and ordinary web input has no mark', () => {
  const html = renderToStaticMarkup(createElement(OriginMark, { origin: lark }));
  assert.match(html, /data-origin="lark"/);
  assert.match(html, /来自 飞书机器人/);
  assert.equal(renderToStaticMarkup(createElement(UserOrigin, { item: {} })), '');
  assert.equal(originForUserItem({}), undefined);
});

test('older schedule, terminal, voice and channel events keep their source mark', () => {
  assert.equal(originForUserItem({ scheduled: true })?.kind, 'schedule');
  assert.equal(originForUserItem({ fromTerminal: true })?.kind, 'terminal');
  assert.equal(originForUserItem({ voice: true })?.kind, 'voice');
  assert.equal(originForUserItem({ channel: { kind: 'lark' } })?.kind, 'lark');
  assert.equal(messageOriginFromEvent({ human: true, originRef: 'external-ref' })?.kind, 'lark');
  assert.equal(messageOriginFromEvent({ fromUser: true }), undefined);
});

test('ContextGroup is one quiet disclosure and builds no raw text while closed', () => {
  const items = [{ label: '原消息', text: '群聊里的原始背景' }];
  const closed = renderToStaticMarkup(createElement(ContextGroup, { items, origin: lark }));
  assert.match(closed, /aria-expanded="false"/);
  assert.match(closed, /上下文 · 飞书机器人/);
  assert.doesNotMatch(closed, /群聊里的原始背景/);
  assert.doesNotMatch(closed, /message-context-details/);

  const many = renderToStaticMarkup(createElement(ContextGroup, {
    items: [items[0], { label: '另一条', text: '第二条' }], origin: lark,
  }));
  assert.match(many, /上下文 · 2 项/);
});

test('turn metadata parser keeps bounded structured context and ignores absent context', () => {
  assert.deepEqual(attachedContextFromEvent({ attachedContext: [{ label: '引用', text: '原话' }] }), [{ label: '引用', text: '原话' }]);
  assert.deepEqual(attachedContextFromEvent({ attachedContext: [{ label: '', kind: 'lark_research', text: '调研原话' }] }), [{ label: '', kind: 'lark_research', text: '调研原话' }]);
  assert.equal(contextItemTitle({ label: 'fallback', kind: 'lark_research', text: '' }), '飞书调研上下文');
  assert.equal(contextItemTitle({ label: '群聊引用', text: '' }), '群聊引用');
  assert.equal(attachedContextFromEvent({}), undefined);
  assert.equal(attachedContextFromEvent({ attachedContext: [{ label: '', text: '丢弃' }] }), undefined);
  assert.deepEqual(messageOriginFromEvent({ origin: lark }), lark);
});
