import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { LarkChannel, type LarkChannelSettings } from '../src/channels/lark.js';
import {
  MENTION_DRAFT_SETTINGS_KEY,
  LarkMentionDraft,
  defaultMentionDraftSettings,
  extractDraftReply,
  normalizeMentionDraftSettings,
  type LarkMentionDraftSettings,
} from '../src/channels/lark-mention-draft.js';
import type { LarkResearchContext } from '../src/channels/lark-self-trigger.js';
import { LarkResearchCoordinator } from '../src/lark-research.js';
import { createHttpServer } from '../src/http.js';
import type { StoredEvent } from '../src/events.js';

const T0 = Date.parse('2026-12-17T00:00:00Z');
const ME = 'ou_mention_test_self';
const OTHER = 'ou_mention_test_other';
const at = (seconds: number) => String(T0 + seconds * 1000);

type Row = Record<string, any>;
type HarnessState = {
  rows: Row[];
  messagesById: Record<string, Row>;
  topics: Record<string, Row[]>;
  recent: Record<string, Row[]>;
  searchError: string | null;
};

function mentionRow(id: string, seconds: number, patch: Row = {}): Row {
  return {
    message_id: id,
    chat_id: 'oc_mention_alpha',
    sender: { id: OTHER, sender_type: 'user' },
    mentions: [{ key: '@_user_1', id: { open_id: ME } }],
    create_time: at(seconds),
    content: `请查一下 ${id}`,
    ...patch,
  };
}

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'calli-mention-draft-test-'));
  const store = new Store(directory);
  const state: HarnessState = { rows: [], messagesById: {}, topics: {}, recent: {}, searchError: null };
  const calls: string[][] = [];
  const searchSince: string[] = [];
  const started: LarkResearchContext[] = [];
  let clock = new Date(T0);
  let identityCalls = 0;
  let service: LarkMentionDraft;

  const json = async (args: string[]): Promise<Row> => {
    calls.push(args);
    const key = args.slice(0, 2).join(' ');
    const arg = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
    if (key === 'im +messages-search') {
      if (state.searchError) throw new Error(state.searchError);
      searchSince.push(arg('--start') ?? '');
      return { data: { messages: state.rows } };
    }
    if (key === 'im +messages-mget') {
      const ids = (arg('--message-ids') ?? '').split(',').filter(Boolean);
      return { data: { messages: ids.map(id => state.messagesById[id]).filter(Boolean) } };
    }
    if (key === 'im +threads-messages-list') {
      const id = arg('--thread') ?? arg('--thread-id');
      return { data: { messages: state.topics[id ?? ''] ?? [] } };
    }
    if (key === 'im +chat-messages-list') {
      const id = arg('--chat-id');
      return { data: { messages: state.recent[id ?? ''] ?? [] } };
    }
    throw new Error(`unexpected command: ${key}`);
  };

  const make = () => new LarkMentionDraft({
    directory: () => directory,
    store,
    globalEnabled: () => true,
    now: () => clock,
    identity: async () => { identityCalls++; return ME; },
    json,
    startResearch: async context => { started.push(context); return { threadId: 'mention-thread', turnId: 'turn-1' }; },
  });
  service = make();

  return {
    directory, store, state, calls, searchSince, started,
    get service() { return service; },
    get identityCalls() { return identityCalls; },
    now() { return clock.getTime(); },
    advance(seconds: number) { clock = new Date(clock.getTime() + seconds * 1000); },
    async save(patch: Partial<LarkMentionDraftSettings> = {}) { return service.save(patch); },
    async activate(patch: Partial<LarkMentionDraftSettings> = {}) {
      service.save({ ...defaultMentionDraftSettings(), enabled: true, ...patch });
      const status = await service.scanNow();
      assert.equal(searchSince.length, 0, 'activation establishes a floor without searching');
      return status;
    },
    scan() { return service.scanNow(); },
    async restart() {
      await service.dispose();
      service = make();
    },
    cursor() {
      return JSON.parse(readFileSync(join(directory, '.calli', 'lark-mention-draft-cursors.json'), 'utf8'));
    },
    async close() {
      await service.dispose();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('mention drafts default off and validate the independent settings', async () => {
  const h = setup();
  try {
    assert.deepEqual(h.service.settings(), defaultMentionDraftSettings());
    const status = await h.scan();
    assert.equal(status.active, false);
    assert.equal(h.identityCalls, 0);
    assert.equal(h.calls.length, 0);
    assert.equal(h.started.length, 0);

    for (const invalid of [
      { enabled: 'yes' },
      { pollIntervalSec: 9 },
      { pollIntervalSec: 301 },
      { maxPerHour: 0 },
      { maxPerHour: 31 },
      { maxPerHour: 1.5 },
      { includeChats: ['bad chat'] },
      { excludeChats: ['x'.repeat(201)] },
    ]) assert.throws(() => normalizeMentionDraftSettings(invalid), undefined, JSON.stringify(invalid));
    const normalized = normalizeMentionDraftSettings({ includeChats: [' oc_a ', 'oc_a', 'oc_b'], excludeChats: 'oc_c, oc_d' });
    assert.deepEqual(normalized.includeChats, ['oc_a', 'oc_b']);
    assert.deepEqual(normalized.excludeChats, ['oc_c', 'oc_d']);
  } finally { await h.close(); }
});

test('hard filters exclude at-all, bots, self and other mention ids while the CLI still asks for at-me', async () => {
  const h = setup();
  try {
    await h.activate();
    h.state.rows = [
      mentionRow('om_at_all', 30, { mentions: [{ key: '@_all', id: { open_id: 'all' } }] }),
      mentionRow('om_bot', 31, { sender: { id: 'ou_mention_test_bot', sender_type: 'bot' } }),
      mentionRow('om_self', 32, { sender: { id: ME, sender_type: 'user' } }),
      mentionRow('om_someone_else', 33, { mentions: [{ id: { open_id: OTHER } }] }),
      mentionRow('om_real_at', 34),
    ];
    h.advance(40);
    const status = await h.scan();
    assert.equal(status.count, 1);
    assert.equal(status.lastError, null);
    assert.deepEqual(h.started.map(context => context.trigger.id), ['om_real_at']);
    const search = h.calls.find(args => args[1] === '+messages-search')!;
    assert.ok(search.includes('--is-at-me'));
    assert.ok(search.includes('--exclude-sender-type'));
    assert.equal(search[search.indexOf('--exclude-sender-type') + 1], 'bot');
    assert.ok(!search.includes('--sender'), 'at-me search is not limited to messages sent by the user');
    assert.ok(!h.calls.some(args => /send|reply|reaction/i.test(args[1] ?? '')), 'no group write command');

    h.advance(30);
    await h.scan();
    assert.equal(h.started.length, 1, 'overlapping search results are deduplicated');
  } finally { await h.close(); }
});

test('missing mention metadata is hydrated with one mget before acceptance', async () => {
  const h = setup();
  try {
    await h.activate();
    const row = mentionRow('om_missing_mentions', 30, { mentions: undefined });
    delete row.mentions;
    h.state.rows = [row];
    h.state.messagesById.om_missing_mentions = { ...row, mentions: [{ key: '@_user_1', id: { open_id: ME } }] };
    h.advance(30);
    await h.scan();
    assert.deepEqual(h.started.map(context => context.trigger.id), ['om_missing_mentions']);
    const mgets = h.calls.filter(args => args[1] === '+messages-mget');
    assert.equal(mgets.length, 1, 'the same message is not fetched again for relation recovery');
    assert.ok(mgets[0].includes('om_missing_mentions'));
  } finally { await h.close(); }
});

test('a later self reply in the same topic or quoting the message suppresses research', async () => {
  const h = setup();
  try {
    await h.activate();
    const threadTrigger = mentionRow('om_thread_question', 30, { thread_id: 'omt_mention_one' });
    const threadReply = {
      message_id: 'om_self_thread_reply', thread_id: 'omt_mention_one',
      sender: { id: ME, sender_type: 'user' }, create_time: at(60), content: '我已经回复过这个话题',
    };
    h.state.topics.omt_mention_one = [threadTrigger, threadReply];

    const quotedTrigger = mentionRow('om_quoted_question', 35, { chat_id: 'oc_mention_quote', parent_id: 'om_quote_root' });
    const quotedReply = {
      message_id: 'om_self_quote_reply', chat_id: 'oc_mention_quote', reply_to: 'om_quoted_question',
      sender: { id: ME, sender_type: 'user' }, create_time: at(70), content: '我已经引用回复',
    };
    h.state.recent.oc_mention_quote = [quotedReply, quotedTrigger];
    h.state.rows = [threadTrigger, quotedTrigger];
    h.advance(80);
    const status = await h.scan();
    assert.equal(h.started.length, 0);
    assert.equal(status.count, 0);
    assert.equal(status.lastTriggeredAt, null);
  } finally { await h.close(); }
});

test('five-minute lookback catches a delayed search index row exactly once', async () => {
  const h = setup();
  try {
    await h.activate();
    h.advance(6 * 60);
    h.state.rows = [];
    await h.scan();
    const previousStart = Date.parse(h.searchSince.at(-1)!);
    assert.equal(previousStart, T0, 'first ordinary scan starts at the activation floor');

    const delayed = mentionRow('om_delayed_index', 5 * 60 + 30);
    h.state.rows = [delayed];
    h.advance(60);
    await h.scan();
    const overlapStart = Date.parse(h.searchSince.at(-1)!);
    assert.equal(overlapStart, T0 + 60 * 1000, 'lastScanAt minus five minutes, not the original floor');
    assert.equal(h.started.length, 1);

    h.advance(30);
    await h.scan();
    assert.equal(h.started.length, 1);
    const cursor = h.cursor();
    const identity = Object.values(cursor.identities)[0] as any;
    assert.ok(identity.seenMessageIds.includes('om_delayed_index'));
  } finally { await h.close(); }
});

test('floorAt filters older rows and a long outage resets the baseline without backfill', async () => {
  const h = setup();
  try {
    await h.activate();
    h.state.rows = [mentionRow('om_before_floor', -600)];
    h.advance(30);
    await h.scan();
    assert.equal(h.started.length, 0, 'a search response cannot smuggle in a pre-activation message');

    h.advance(16 * 60);
    const searchesBefore = h.searchSince.length;
    const status = await h.scan();
    assert.equal(h.searchSince.length, searchesBefore, 'a long gap re-baselines without searching');
    assert.equal(status.count, 0);

    const downtimeRow = mentionRow('om_during_outage', 60, { chat_id: 'oc_mention_outage' });
    const fresh = mentionRow('om_after_reset', 16 * 60 + 40, { chat_id: 'oc_mention_fresh' });
    h.state.rows = [downtimeRow, fresh];
    h.advance(30);
    await h.scan();
    assert.deepEqual(h.started.map(context => context.trigger.id), ['om_after_reset']);
  } finally { await h.close(); }
});

test('hourly budget and include/exclude chat filters bound automatic research', async () => {
  const h = setup();
  try {
    await h.activate({
      maxPerHour: 2,
      includeChats: ['oc_mention_a', 'oc_mention_b', 'oc_mention_c', 'oc_mention_excluded'],
      excludeChats: ['oc_mention_excluded'],
    });
    h.state.rows = [
      mentionRow('om_chat_not_included', 30, { chat_id: 'oc_mention_other' }),
      mentionRow('om_chat_excluded', 31, { chat_id: 'oc_mention_excluded' }),
      mentionRow('om_budget_a', 32, { chat_id: 'oc_mention_a' }),
      mentionRow('om_budget_b', 33, { chat_id: 'oc_mention_b' }),
      mentionRow('om_budget_c', 34, { chat_id: 'oc_mention_c' }),
    ];
    h.advance(40);
    const status = await h.scan();
    assert.deepEqual(h.started.map(context => context.trigger.id), ['om_budget_a', 'om_budget_b']);
    assert.equal(status.hourlyCount, 2);
    assert.equal(status.count, 2);

    h.state.rows = [];
    for (let i = 0; i < 6; i++) {
      h.advance(10 * 60);
      await h.scan();
    }
    assert.equal(h.service.status().hourlyCount, 0, 'the persisted hourly bucket expires');
    const next = mentionRow('om_next_hour', h.now() / 1000 - T0 / 1000 + 20, { chat_id: 'oc_mention_c' });
    h.state.rows = [next];
    h.advance(30);
    await h.scan();
    assert.equal(h.started.length, 3);
    assert.equal(h.started.at(-1)?.trigger.id, 'om_next_hour');
  } finally { await h.close(); }
});

test('cursor survives restart and the draft parser handles the required section', async () => {
  const h = setup();
  try {
    await h.activate();
    h.state.rows = [mentionRow('om_restart_once', 30, { thread_id: 'omt_mention_restart' })];
    h.advance(30);
    await h.scan();
    assert.equal(h.started.length, 1);
    const before = h.cursor();

    await h.restart();
    h.advance(30);
    await h.scan();
    assert.equal(h.started.length, 1, 'restart does not create a second research thread');
    assert.equal(h.service.status().count, 1);
    assert.equal(h.service.status().lastTriggeredAt, '2026-12-17T00:00:30.000Z');
    const after = h.cursor();
    const beforeIdentity = Object.values(before.identities)[0] as any;
    const afterIdentity = Object.values(after.identities)[0] as any;
    assert.deepEqual(afterIdentity.seenMessageIds, beforeIdentity.seenMessageIds);
    assert.equal(afterIdentity.count, beforeIdentity.count);
    assert.equal(afterIdentity.floorAt, beforeIdentity.floorAt);
    assert.equal(afterIdentity.lastTriggeredAt, beforeIdentity.lastTriggeredAt);

    const answer = [
      '事实核查结论：',
      '已查到调用链，来源是仓库中的测试与日志。',
      '',
      '**建议回复草稿：**',
      '这个问题已经定位，我稍后把结论和修复时间发群里。',
    ].join('\n');
    assert.equal(extractDraftReply(answer), '这个问题已经定位，我稍后把结论和修复时间发群里。');
    assert.equal(extractDraftReply('没有分段的回答'), null);
    const long = extractDraftReply(`建议回复：\n${'字'.repeat(200)}`);
    assert.equal([...(long ?? '')].length, 140);
  } finally { await h.close(); }
});

function coordinatorHarness() {
  let listener: ((event: StoredEvent) => void) | null = null;
  const events: StoredEvent[] = [];
  const starts: any[] = [];
  const pushes: any[] = [];
  const manager = {
    personal: { resolvedSettings: async () => ({ agent: 'fixture', model: 'model-a', directory: '/tmp/fake-personal' }) },
    lark: { settings: () => ({ selfTriggers: { enabled: false, phrases: [], pollIntervalSec: 30 } }) },
    workdirsConfig: () => ({ scratch: true }),
    listAgents: async () => [{ id: 'fixture', available: true }],
    createThread: async () => ({ id: 'mention-research-1' }),
    canSeeImages: async () => false,
    checkImages: async () => undefined,
    startTurn: async (_id: string, input: any, _delivery: unknown, _fromQueue: boolean, _reserved: unknown, beforeStart?: (id: string) => void) => {
      starts.push(input);
      beforeStart?.('mention-turn-1');
      return { turnId: 'mention-turn-1' };
    },
    subscribe: (next: (event: StoredEvent) => void) => { listener = next; return () => { listener = null; }; },
  };
  const store = { listTurnEvents: () => events };
  const push = { sendResearchBrief: (...args: any[]) => { pushes.push(args); return { result: 'queued' }; } };
  const coordinator = new LarkResearchCoordinator(store as any, manager as any, push as any);
  return {
    coordinator, starts, pushes,
    finish(text: string) {
      events.push({ threadId: 'mention-research-1', turnId: 'mention-turn-1', seq: 1, type: 'message.delta', ts: new Date().toISOString(), data: { text } } as StoredEvent);
      const done = { threadId: 'mention-research-1', turnId: 'mention-turn-1', seq: 2, type: 'turn.done', ts: new Date().toISOString(), data: {} } as StoredEvent;
      events.push(done);
      listener?.(done);
    },
  };
}

test('mention research uses the draft prompt and pushes source metadata plus extracted draft', async () => {
  const h = coordinatorHarness();
  try {
    const context: LarkResearchContext = {
      trigger: {
        id: 'om_mention_source', text: '帮忙查一下', sender: '同事', chatId: 'oc_mention_source', chatName: '测试群',
        at: null, url: null, threadId: 'omt_mention_source', rootId: null, parentId: null,
      },
      parent: null, before: [], links: [], imageCount: 0, images: [], title: '[调研] 帮忙查一下', kind: 'mention_draft',
    };
    await h.coordinator.start(context);
    assert.match(h.starts[0].text, /建议回复：/);
    assert.match(h.starts[0].text, /suggested reply draft/i);
    assert.match(h.starts[0].text, /read-only/i);
    assert.match(h.starts[0].text, /never invent facts/i);
    const draft = '已确认是索引延迟，我补扫后再回复具体结果。';
    h.finish(`事实核查结论：\n未查到直接证据。\n\n建议回复：\n${draft}`);
    assert.equal(h.pushes.length, 1);
    assert.equal(h.pushes[0][0], 'lark-mention-draft:mention-research-1:mention-turn-1');
    assert.deepEqual(h.pushes[0][5], {
      sourceChatId: 'oc_mention_source',
      chatId: 'oc_mention_source',
      chatName: '测试群',
      replyToMessageId: 'om_mention_source',
      sourceThreadId: 'omt_mention_source',
      draftReply: draft,
    });
  } finally { h.coordinator.dispose(); }
});

test('LarkChannel exposes an independent hub_settings key and validated save view', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'calli-mention-channel-test-'));
  const store = new Store(directory);
  const channel = new LarkChannel(store, { directory: () => directory, manager: {} } as any);
  try {
    const base: LarkChannelSettings = {
      enabled: true, people: [], chats: [], intervalMin: 120,
      workHours: { start: 9, end: 21, timeZone: 'Asia/Shanghai' },
    };
    channel.save(base);
    const saved = channel.saveMentionDraftSettings({ enabled: true, maxPerHour: 3, includeChats: ['oc_mention_a'] });
    assert.equal(saved.enabled, true);
    assert.equal(saved.maxPerHour, 3);
    assert.equal(saved.status.active, true);
    assert.equal(saved.status.hourlyCount, 0);
    assert.equal(store.hubSetting<any>(MENTION_DRAFT_SETTINGS_KEY, null)?.maxPerHour, 3);
    assert.equal((store.hubSetting<any>('personalLarkChannel', null) as any)?.mentionDrafts, undefined);
    assert.throws(() => channel.saveMentionDraftSettings({ maxPerHour: 99 }), /invalid mention draft settings/);
    assert.equal(channel.mentionDraftView().includeChats[0], 'oc_mention_a');
  } finally {
    await channel.dispose();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('GET and PUT /api/channels/lark/mention-drafts return settings with scan status', async () => {
  let settings = defaultMentionDraftSettings();
  const status = { active: false, lastScanAt: null, lastTriggeredAt: null, count: 0, hourlyCount: 0, lastError: null };
  const lark = {
    mentionDraftView: () => ({ ...settings, status }),
    saveMentionDraftSettings: (input: unknown) => {
      settings = normalizeMentionDraftSettings({ ...settings, ...(input as object) });
      return { ...settings, status };
    },
  };
  const server = createHttpServer({ manager: { lark } as any, token: 'mention-test-token', webDir: null, version: 'test' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test port');
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: 'Bearer mention-test-token', 'Content-Type': 'application/json' };
  try {
    const denied = await fetch(base + '/api/channels/lark/mention-drafts');
    assert.equal(denied.status, 401);
    const get = await fetch(base + '/api/channels/lark/mention-drafts', { headers });
    assert.equal(get.status, 200);
    const body = await get.json() as any;
    assert.equal(body.enabled, false);
    assert.equal(body.status.hourlyCount, 0);

    const put = await fetch(base + '/api/channels/lark/mention-drafts', {
      method: 'PUT', headers, body: JSON.stringify({ enabled: true, maxPerHour: 4 }),
    });
    assert.equal(put.status, 200);
    const saved = await put.json() as any;
    assert.equal(saved.enabled, true);
    assert.equal(saved.maxPerHour, 4);
    assert.deepEqual(saved.status, status);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
