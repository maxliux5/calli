import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ThinResultCard } from '../src/components/ThinResultCard';
import type { ThinResult } from '../src/api';

function result(overrides: Partial<ThinResult> = {}): ThinResult {
  return {
    summary: '只有一句结论',
    evidence: [],
    verified: [],
    unverified: [],
    risks: [],
    structured: true,
    ...overrides,
  };
}

test('a result with no detail sections renders as static text without an expand button', () => {
  const html = renderToStaticMarkup(createElement(ThinResultCard, { result: result() }));
  assert.match(html, /trc-summary-static/);
  assert.match(html, /只有一句结论/);
  assert.doesNotMatch(html, /trc-toggle/);
  assert.doesNotMatch(html, /aria-expanded/);
  assert.doesNotMatch(html, /<button/, 'no drift badge and no detail means no interactive control');
});

test('evidence keeps the expand control and its collapsed accessibility state', () => {
  const html = renderToStaticMarkup(createElement(ThinResultCard, {
    result: result({ evidence: ['src/a.ts:12'] }),
  }));
  assert.match(html, /trc-toggle/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /trc-chevron/);
});
