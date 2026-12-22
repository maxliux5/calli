import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { splitAddress, splitPlainUrls } from '../src/markdown-links.js';
import { LinkifiedText } from '../src/components/LinkifiedText.js';

const render = (text: string) => renderToStaticMarkup(React.createElement(LinkifiedText, { text }));

test('long query URL followed by space and CJK prose links only the URL', () => {
  const url = 'https://example.com/devops/123456/release/ticket/detail/789012?space_type=server_fe&pipelineId=345678&releaseTab=flow&stage=901234&tab=deployOverview#section-1';
  const input = `${url} 部署已开始，请检查有没有路由错误`;
  assert.deepEqual(splitPlainUrls(input), [
    { kind: 'url', value: url },
    { kind: 'text', value: ' 部署已开始，请检查有没有路由错误' },
  ]);
  const html = render(input);
  assert.ok(html.includes('class="bubble-link"'), html);
  assert.ok(html.includes('target="_blank"'), html);
  assert.ok(html.includes('rel="noopener noreferrer"'), html);
  assert.ok(html.includes('href="https://example.com/devops/123456/release/ticket/detail/789012?space_type=server_fe&amp;pipelineId=345678&amp;releaseTab=flow&amp;stage=901234&amp;tab=deployOverview#section-1"'), html);
  assert.ok(html.endsWith(' 部署已开始，请检查有没有路由错误'), html);
});

test('URL with percent encoding, dashes, underscores, colons, and ports stays intact', () => {
  const url = 'http://192.0.2.10:8080/api/v1/my-path_name%20ok?a=1&b=two_three#top:2';
  assert.deepEqual(splitPlainUrls(url), [{ kind: 'url', value: url }]);
});

test('URL immediately followed by CJK text without a space stops before the CJK text', () => {
  assert.deepEqual(splitPlainUrls('https://example.com/path开始部署了'), [
    { kind: 'url', value: 'https://example.com/path' },
    { kind: 'text', value: '开始部署了' },
  ]);
  assert.deepEqual(splitPlainUrls('看https://example.com/check状态'), [
    { kind: 'text', value: '看' },
    { kind: 'url', value: 'https://example.com/check' },
    { kind: 'text', value: '状态' },
  ]);
});

test('URL stops before full-width CJK punctuation', () => {
  for (const mark of ['）', '，', '。', '！', '？', '：', '；']) {
    assert.deepEqual(splitPlainUrls(`https://example.com/a${mark}后续`), [
      { kind: 'url', value: 'https://example.com/a' },
      { kind: 'text', value: `${mark}后续` },
    ]);
  }
  assert.deepEqual(splitPlainUrls('（https://example.com/a）'), [
    { kind: 'text', value: '（' },
    { kind: 'url', value: 'https://example.com/a' },
    { kind: 'text', value: '）' },
  ]);
});

test('trailing ASCII punctuation is stripped from bare URLs', () => {
  for (const mark of ['.', ',', ';', ':', '!', '?']) {
    assert.deepEqual(splitPlainUrls(`see https://example.com/a${mark}`), [
      { kind: 'text', value: 'see ' },
      { kind: 'url', value: 'https://example.com/a' },
      { kind: 'text', value: mark },
    ]);
  }
  assert.deepEqual(splitPlainUrls('https://example.com/a?!'), [
    { kind: 'url', value: 'https://example.com/a' },
    { kind: 'text', value: '?!' },
  ]);
});

test('balanced parentheses stay inside URLs while outer wrapping parens are excluded', () => {
  const wiki = 'https://en.wikipedia.org/wiki/Foo_(bar)';
  assert.deepEqual(splitPlainUrls(wiki), [{ kind: 'url', value: wiki }]);
  assert.deepEqual(splitPlainUrls(`${wiki}你看下`), [
    { kind: 'url', value: wiki },
    { kind: 'text', value: '你看下' },
  ]);
  assert.deepEqual(splitPlainUrls('https://en.wikipedia.org/wiki/Foo_(bar)_(baz)'), [
    { kind: 'url', value: 'https://en.wikipedia.org/wiki/Foo_(bar)_(baz)' },
  ]);
  assert.deepEqual(splitPlainUrls('(https://example.com/a)'), [
    { kind: 'text', value: '(' },
    { kind: 'url', value: 'https://example.com/a' },
    { kind: 'text', value: ')' },
  ]);
  assert.deepEqual(splitPlainUrls(`(${wiki})`), [
    { kind: 'text', value: '(' },
    { kind: 'url', value: wiki },
    { kind: 'text', value: ')' },
  ]);
  assert.deepEqual(splitPlainUrls('(https://example.com/a).'), [
    { kind: 'text', value: '(' },
    { kind: 'url', value: 'https://example.com/a' },
    { kind: 'text', value: ').' },
  ]);
  assert.deepEqual(splitPlainUrls('(https://example.com/a)你看下'), [
    { kind: 'text', value: '(' },
    { kind: 'url', value: 'https://example.com/a' },
    { kind: 'text', value: ')你看下' },
  ]);
  assert.deepEqual(splitPlainUrls('https://example.com/a[1]'), [
    { kind: 'url', value: 'https://example.com/a[1]' },
  ]);
  assert.deepEqual(splitPlainUrls('[https://example.com/a]'), [
    { kind: 'text', value: '[' },
    { kind: 'url', value: 'https://example.com/a' },
    { kind: 'text', value: ']' },
  ]);
  assert.deepEqual(splitAddress('https://example.com/a(b))'), ['https://example.com/a(b)', ')']);
});

test('only valid http and https URLs are linkified', () => {
  for (const unsafe of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'ftp://example.com/file',
    'file:///etc/passwd',
    'www.example.com',
    'http://',
    'https://',
    'https://:8080',
    'nothttps://example.com/a',
  ]) {
    assert.deepEqual(splitPlainUrls(unsafe), [{ kind: 'text', value: unsafe }], `should stay text: ${unsafe}`);
    assert.ok(!render(unsafe).includes('<a '), `should not render anchor: ${unsafe}`);
  }
});

test('markdown syntax, whitespace, and newlines remain literal plain text', () => {
  const input = '**bold** *italic* _under_ `code`\n# heading\n- item 1  \n  two spaces  https://example.com/one\n[label](https://example.com/two)';
  const html = render(input);
  assert.ok(!html.includes('<strong>'), html);
  assert.ok(!html.includes('<em>'), html);
  assert.ok(!html.includes('<code>'), html);
  assert.ok(!html.includes('<h1>'), html);
  assert.ok(!html.includes('<ul>'), html);
  assert.ok(html.includes('**bold** *italic* _under_ `code`\n# heading\n- item 1  \n  two spaces  '), html);
  assert.ok(html.includes('[label](<a class="bubble-link" href="https://example.com/two" target="_blank" rel="noopener noreferrer">https://example.com/two</a>)'), html);
  assert.ok(html.includes('href="https://example.com/one"'), html);
});

test('empty input renders nothing and plain text without URLs stays a single segment', () => {
  assert.deepEqual(splitPlainUrls(''), []);
  assert.equal(render(''), '');
  assert.deepEqual(splitPlainUrls('just plain text\nsecond line'), [
    { kind: 'text', value: 'just plain text\nsecond line' },
  ]);
});

test('ThreadView renders all user bubble slots through LinkifiedText', () => {
  const threadView = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'ThreadView.tsx'), 'utf8');
  assert.ok(threadView.includes('<div className="bubble"><LinkifiedText text={row.text} /></div>'), 'channel user bubble');
  assert.ok(threadView.includes('<LinkifiedText text={quote} />'), 'bubble-quote');
  assert.ok(threadView.includes('<LinkifiedText text={body} />'), 'normal/voice/draft/optimistic user bubble');
  assert.ok(!threadView.includes('<div className="bubble">{row.text}</div>'));
  assert.ok(!threadView.includes('<div className="bubble">{body}</div>'));
});
