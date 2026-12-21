import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { ProjectLessons } from '../src/project-lessons.js';
import { PushService } from '../src/push.js';
import {
  extractHttpUrls,
  guardOutboundUrls,
  isTrackingQueryParam,
  restoreTruncatedUrls,
  scanHttpUrlSpans,
} from '../src/url-query-guard.js';

const FULL = 'https://docs.example.com/space/doc?spaceId=space_1&id=doc_1&conversationId=conv_9';
const SHORT = 'https://docs.example.com/space/doc?id=doc_1';

test('extracts URLs at Chinese prose, full-width brackets and Markdown link boundaries', () => {
  const text = '详见（https://example.com/a?id=1）、[文档](https://example.com/b?x=2)。';
  assert.deepEqual(extractHttpUrls(text), [
    'https://example.com/a?id=1',
    'https://example.com/b?x=2',
  ]);
  const spans = scanHttpUrlSpans(text);
  assert.equal(spans[0]!.url, 'https://example.com/a?id=1');
  assert.equal(text.slice(spans[0]!.end, spans[0]!.end + 1), '）');
  assert.equal(spans[1]!.url, 'https://example.com/b?x=2');
  assert.equal(text.slice(spans[1]!.end, spans[1]!.end + 1), ')');
});

test('keeps balanced parentheses inside a URL and strips a trailing sentence period', () => {
  const text = 'https://example.com/wiki/Apple_(fruit)?id=1。';
  assert.deepEqual(extractHttpUrls(text), ['https://example.com/wiki/Apple_(fruit)?id=1']);
});

test('restores missing business query parameters from the unique full URL', () => {
  const result = guardOutboundUrls(`打开 ${SHORT}。`, [FULL]);
  assert.equal(result.text, '打开 https://docs.example.com/space/doc?id=doc_1&spaceId=space_1&conversationId=conv_9。');
  assert.equal(result.restored, 1);
  assert.equal(result.ambiguous, 0);
  assert.deepEqual(result.missingKeys, ['conversationId', 'spaceId']);
});

test('preserves the outbound fragment and existing tracking parameters while restoring', () => {
  const source = 'https://example.com/doc?id=1&spaceId=2&utm_source=old#source';
  const out = 'https://example.com/doc?id=1&utm_campaign=copy#section';
  assert.equal(
    restoreTruncatedUrls(out, [source]),
    'https://example.com/doc?id=1&utm_campaign=copy&spaceId=2#section',
  );
});

test('ignores utm, spm, from, share_token, fbclid and other share noise', () => {
  for (const key of ['utm_source', 'utm_medium', 'spm', 'from', 'share_token', 'fbclid', 'gclid']) {
    assert.equal(isTrackingQueryParam(key), true, key);
  }
  assert.equal(isTrackingQueryParam('id'), false);
  assert.equal(isTrackingQueryParam('spaceId'), false);
  assert.equal(isTrackingQueryParam('doc_token'), false);
  const full = 'https://example.com/doc?id=1&utm_source=x&spm=a&from=copy&share_token=s&fbclid=f';
  const result = guardOutboundUrls('https://example.com/doc?id=1', [full]);
  assert.equal(result.restored, 0);
  assert.equal(result.text, 'https://example.com/doc?id=1');
});

test('protects doc_token and conversationId as substantive parameters', () => {
  const source = 'https://example.com/doc?doc_token=tok_123&conversationId=conv_1';
  const result = guardOutboundUrls('https://example.com/doc?doc_token=tok_123', [source]);
  assert.equal(result.text, 'https://example.com/doc?doc_token=tok_123&conversationId=conv_1');
  assert.deepEqual(result.missingKeys, ['conversationId']);
});

test('does not rewrite when several different full URLs are compatible', () => {
  const sources = [
    'https://example.com/doc?id=1&spaceId=2',
    'https://example.com/doc?id=1&spaceId=3',
  ];
  const out = 'https://example.com/doc?id=1';
  const result = guardOutboundUrls(out, sources);
  assert.equal(result.text, out);
  assert.equal(result.restored, 0);
  assert.equal(result.ambiguous, 1);
});

test('a common id selects the unique compatible full URL among other candidates', () => {
  const sources = [
    'https://example.com/doc?id=1&spaceId=2',
    'https://example.com/doc?id=2&spaceId=3',
  ];
  const result = guardOutboundUrls('https://example.com/doc?id=1', sources);
  assert.equal(result.text, 'https://example.com/doc?id=1&spaceId=2');
  assert.equal(result.ambiguous, 0);
});

test('different substantive values are distinct items and are never merged', () => {
  const source = 'https://example.com/doc?id=2&spaceId=2';
  const out = 'https://example.com/doc?id=1';
  assert.equal(restoreTruncatedUrls(out, [source]), out);
});

test('same query on another path or origin is not an authoritative match', () => {
  const sources = [
    'https://example.com/other?id=1&spaceId=2',
    'https://other.example.com/doc?id=1&spaceId=3',
  ];
  const out = 'https://example.com/doc?id=1';
  assert.equal(restoreTruncatedUrls(out, sources), out);
});

test('reads URLs from nested event data instead of requiring pre-extracted strings', () => {
  const events = [{ type: 'tool.end', data: { output: `完整链接 ${FULL}` } }];
  const result = guardOutboundUrls(SHORT, events);
  assert.match(result.text, /spaceId=space_1/);
  assert.equal(result.restored, 1);
});

test('fails open on malformed outbound text', () => {
  const out = 'https://';
  const result = guardOutboundUrls(out, [FULL]);
  assert.equal(result.text, out);
  assert.doesNotThrow(() => guardOutboundUrls(Symbol('x') as unknown as string, [FULL]));
});

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'calli-url-guard-'));
  const store = new Store(dir);
  const thread = store.createThread({
    id: 'url-guard-thread', agent: 'claude', cwd: dir, title: 'url guard', permissionMode: 'ask', model: null, effort: null,
  });
  return {
    dir, store, thread,
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('push.ts outbound card JSON and fallback are repaired from the current turn context', () => {
  const h = tempStore();
  let detach = 0;
  const manager = {
    subscribe: () => () => {},
    topicSupervision: { attachPush: () => {}, detachPush: () => { detach++; } },
  };
  const push = new PushService(h.store, manager as never);
  try {
    h.store.appendEvent(h.thread.id, 'turn-1', 'turn.started', { text: `原始输入 ${FULL}` });
    const raw = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: SHORT }] } };
    const card = { raw, json: JSON.stringify(raw), fallback: `答案 ${SHORT}` };
    const guarded = (push as unknown as {
      guardOutboundPayload(body: string, card: typeof card, threadId: string, turnId: string): typeof card;
    }).guardOutboundPayload(card.fallback, card, h.thread.id, 'turn-1');
    assert.match(guarded.card!.json, /spaceId=space_1/);
    assert.match(guarded.card!.json, /conversationId=conv_9/);
    assert.match(guarded.card!.fallback, /spaceId=space_1/);
    assert.match(JSON.stringify(guarded.card!.raw), /spaceId=space_1/);
  } finally {
    push.dispose();
    assert.equal(detach, 1);
    h.close();
  }
});

test('project-lessons.ts repairs a truncated URL before appending the lesson', async () => {
  const root = mkdtempSync(join(tmpdir(), 'calli-lesson-url-'));
  const dataDir = join(root, 'data');
  const cwd = join(root, 'project');
  mkdirSync(cwd, { recursive: true });
  const store = new Store(dataDir);
  const thread = store.createThread({
    id: 'lesson-source-thread', agent: 'claude', cwd, title: 'lesson source', permissionMode: 'ask', model: null, effort: null,
  });
  const lessons = new ProjectLessons(store, {
    askOnce: async () => '[]', hasAgent: () => true, listAgents: async () => [],
  });
  try {
    store.appendEvent(thread.id, 'turn-1', 'tool.end', { output: `完整链接 ${FULL}` });
    const written = await lessons.recordCandidates(cwd, [{
      kind: 'improvement',
      text: `排查时参考 ${SHORT} 并核对参数。`,
    }], thread.id);
    assert.equal(written.written, 1);
    const view = await lessons.list({ cwd });
    assert.equal(view.lessons.length, 1);
    assert.match(view.lessons[0]!.text, /spaceId=space_1/);
    assert.match(view.lessons[0]!.text, /conversationId=conv_9/);
  } finally {
    lessons.dispose();
    await lessons.flushPending();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
