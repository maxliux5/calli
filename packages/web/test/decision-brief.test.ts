import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DecisionBrief, ProactiveRun } from '../src/api.js';
import { DecisionBriefView } from '../src/components/ProactiveRuns.js';

// The component is compiled with the classic JSX runtime by the Node test loader.
(globalThis as unknown as { React: typeof React }).React = React;

function renderOptions(recommendedId: string | null): string[] {
  const brief = {
    headline: 'Choose one',
    attribution: '',
    evidence: [],
    canDo: { user: [], agent: [] },
    options: [
      { id: 'a', label: 'A', action: 'first' },
      { id: 'b', label: 'B', action: 'second' },
      { id: 'c', label: 'C', action: 'third' },
    ],
    recommendedId,
  } as unknown as DecisionBrief;
  const run = { id: 'run', status: 'asking', selectedOptionId: null } as unknown as ProactiveRun;
  const html = renderToStaticMarkup(createElement(DecisionBriefView, { brief, run, onAnswer: () => undefined }));
  return [...html.matchAll(/<div class="decision-brief-option-head"><button class="([^"]+)"/g)].map((match) => match[1]);
}

test('a decision brief has at most one solid primary option and the rest are secondary', () => {
  assert.deepEqual(renderOptions('b'), ['ghost', 'primary', 'ghost']);
  assert.deepEqual(renderOptions(null), ['ghost', 'ghost', 'ghost']);
});
