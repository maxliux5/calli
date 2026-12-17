import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { LarkChannel, type LarkChannelSettings } from '../src/channels/lark.js';
import {
  buildResearchPrompt,
  matchSelfTriggerPhrase,
  researchThreadTitle,
  type LarkResearchContext,
} from '../src/channels/lark-self-trigger.js';
import { LarkResearchCoordinator } from '../src/lark-research.js';
import { Store } from '../src/store.js';
import type { StoredEvent } from '../src/events.js';

const baseSettings: LarkChannelSettings = {
  enabled: true, people: [], chats: [], intervalMin: 120,
  workHours: { start: 9, end: 21, timeZone: 'Asia/Shanghai' },
  selfTriggers: { enabled: true, phrases: ['我看看', '我试试'], pollIntervalSec: 15 },
};

function setup(initial: object = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'calli-self-trigger-test-'));
  const data = join(directory, 'fixture.json');
  const log = join(directory, 'calls.jsonl');
  writeFileSync(data, JSON.stringify(initial));
  const store = new Store(directory);
  const research: LarkResearchContext[] = [];
  let clock = new Date('2026-12-17T00:00:00Z');
  const options = {
    executable: resolve('test/fixtures/fake-lark-self-trigger.mjs'),
    env: { ...process.env, FAKE_SELF_TRIGGER_DATA: data, FAKE_SELF_TRIGGER_LOG: log },
    now: () => clock,
    createResearch: async (context: LarkResearchContext) => { research.push(context); return { threadId: 'research-thread', turnId: 'turn-1' }; },
  };
  let channel = new LarkChannel(store, { directory: () => directory } as any, options);
  return {
    store, research, options, directory,
    get channel() { return channel; },
    time(value: string) { clock = new Date(value); },
    advance(seconds: number) { clock = new Date(clock.getTime() + seconds * 1000); },
    config(value: object) { writeFileSync(data, JSON.stringify(value)); },
    calls(): string[][] { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); },
    async restart() { await channel.dispose(); channel = new LarkChannel(store, { directory: () => directory } as any, options); return channel; },
    async close() { await channel.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('whole-sentence matching strips mentions and terminal particles but never substrings', () => {
  const phrases = ['我看看', '我试试', 'Look'];
  assert.equal(matchSelfTriggerPhrase('我看看', phrases), '我看看');
  assert.equal(matchSelfTriggerPhrase('  <at user_id="ou_fake">bot</at> 我看看哈。 ', phrases), '我看看');
  assert.equal(matchSelfTriggerPhrase('@_user_1 我试试呀～', phrases), '我试试');
  assert.equal(matchSelfTriggerPhrase('look!', phrases), 'Look');
  assert.equal(matchSelfTriggerPhrase('昨天我看看日志发现报错', phrases), null);
  assert.equal(matchSelfTriggerPhrase('我看看日志', phrases), null);
  assert.equal(matchSelfTriggerPhrase('请帮我看看', phrases), null);
  assert.equal(matchSelfTriggerPhrase('', phrases), null);
  assert.equal(matchSelfTriggerPhrase('我看看', []), null);
});

test('old settings gain defaults and save validates, trims and deduplicates phrases', async () => {
  const h = setup();
  try {
    h.store.saveHubSetting('personalLarkChannel', { enabled: true, people: [], chats: [], intervalMin: 120,
      workHours: baseSettings.workHours });
    assert.deepEqual(h.channel.settings().selfTriggers, { enabled: false, phrases: ['我看看', '我试试'], pollIntervalSec: 15, cwd: null });
    const saved = h.channel.save({ ...baseSettings, selfTriggers: { enabled: true, phrases: [' 我看看 ', '我看看', '我试试', '  '], pollIntervalSec: 30 } });
    assert.deepEqual(saved.selfTriggers, { enabled: true, phrases: ['我看看', '我试试'], pollIntervalSec: 30, cwd: null });
    let materialClears = 0;
    h.store.clearSignalMaterials = () => { materialClears++; };
    h.channel.save({ ...baseSettings, selfTriggers: { enabled: true, phrases: ['我看看'], pollIntervalSec: 60 } });
    assert.equal(materialClears, 0, 'trigger-only edits do not invalidate meeting material reads');
    for (const invalid of [
      { enabled: 'yes', phrases: ['我看看'], pollIntervalSec: 15 },
      { enabled: true, phrases: ['x'.repeat(41)], pollIntervalSec: 15 },
      { enabled: true, phrases: Array.from({ length: 21 }, (_, i) => `p${i}`), pollIntervalSec: 15 },
      { enabled: true, phrases: ['我看看'], pollIntervalSec: 9 },
      { enabled: true, phrases: ['我看看'], pollIntervalSec: 301 },
      { enabled: true, phrases: ['我看看'], pollIntervalSec: 15.5 },
    ]) assert.throws(() => h.channel.save({ ...baseSettings, selfTriggers: invalid }), /invalid self trigger/);
    const empty = h.channel.save({ ...baseSettings, selfTriggers: { enabled: true, phrases: [], pollIntervalSec: 15 } });
    assert.deepEqual(empty.selfTriggers?.phrases, []);
  } finally { await h.close(); }
});

test('first scan never backfills; topic replies gather roots, links and images, then restart and cooldown suppress duplicates', async () => {
  const h = setup();
  try {
    h.channel.save(baseSettings);
    h.config({ searchMessages: [{ message_id: 'old-trigger', thread_id: 'omt_topic', content: '我看看' }] });
    const first = await h.channel.scanSelfTriggers();
    assert.equal(first.lastScanAt, '2026-12-17T00:00:00.000Z');
    assert.equal(h.calls().filter(args => args[1] === '+messages-search').length, 0);
    assert.equal(h.research.length, 0);

    h.config({
      identity: 'ou_test_self',
      threadFlag: '--thread-id',
      searchMessages: [
        { message_id: 'long-sentence', thread_id: 'omt_topic', content: '昨天我看看日志发现报错' },
        { message_id: 'other-person', thread_id: 'omt_topic', sender: { id: 'ou_other' }, content: '我看看' },
        { message_id: 'bare-trigger', content: '我看看' },
        { message_id: 'topic-trigger', thread_id: 'omt_topic', root_id: 'om_root', chat_id: 'oc_test', chat_name: '测试群',
          sender: { name: '我' }, create_time: '1765929600000', content: '<at user_id="ou_bot">bot</at> 我看看哈。' },
      ],
      messagesById: {
        'bare-trigger': { message_id: 'bare-trigger', content: '我看看' },
        om_root: { message_id: 'om_root', sender: { name: '同事' }, create_time: '1765929500000',
          content: JSON.stringify({ text: '根消息 https://example.com/doc [Image: img_root_key]' }) },
      },
      topics: {
        omt_topic: [
          { message_id: 'om_previous', thread_id: 'omt_topic', sender: { name: '另一位同事' }, create_time: '1765929550000',
            content: '前文 ![截图](img_previous_key) https://example.com/issue' },
          { message_id: 'topic-trigger', thread_id: 'omt_topic', content: '我看看' },
        ],
      },
      images: { img_previous_key: 'png', img_root_key: 'not-image' },
    });
    h.advance(20);
    const scanned = await h.channel.scanSelfTriggers();
    assert.equal(scanned.count, 1);
    assert.equal(scanned.lastError, null);
    assert.equal(h.research.length, 1);
    const context = h.research[0];
    assert.equal(context.trigger.id, 'topic-trigger');
    assert.deepEqual(context.before.map(message => message.id).sort(), ['om_previous', 'om_root']);
    assert.match(context.links.join('\n'), /example\.com\/doc/);
    assert.match(context.links.join('\n'), /example\.com\/issue/);
    assert.equal(context.imageCount, 2);
    assert.equal(context.images.length, 1);
    assert.equal(context.images[0].mimeType, 'image/png');
    assert.equal(Buffer.from(context.images[0].data, 'base64').subarray(1, 4).toString('ascii'), 'PNG');
    assert.ok([...context.title].length <= 40);
    assert.ok(context.title.startsWith('[调研]'));
    const calls = h.calls();
    assert.ok(calls.some(args => args.includes('--thread-id') && args.includes('omt_topic')));
    assert.ok(calls.some(args => args[1] === '+messages-mget' && args.includes('om_root')));
    const downloads = calls.filter(args => args[1] === '+messages-resources-download');
    assert.equal(downloads.length, 2);
    for (const args of downloads) {
      const output = args[args.indexOf('--output') + 1];
      assert.throws(() => statSync(dirname(output)), /ENOENT/, 'temporary image directory is removed');
    }
    assert.ok(!calls.some(args => /send|reaction|reply/i.test(args[1] ?? '')), 'no group write command');

    h.advance(20);
    await h.channel.scanSelfTriggers();
    assert.equal(h.research.length, 1, 'seen IDs prevent a second task');

    await h.restart();
    h.advance(20);
    await h.channel.scanSelfTriggers();
    assert.equal(h.research.length, 1, 'cursor survives reconstruction');
    assert.equal((await h.channel.status()).selfTrigger?.count, 1);

    h.config({
      searchMessages: [{ message_id: 'topic-trigger-2', thread_id: 'omt_topic', root_id: 'om_root', chat_id: 'oc_test', content: '我试试' }],
      topics: { omt_topic: [] }, messagesById: {},
    });
    h.advance(60);
    await h.channel.scanSelfTriggers();
    assert.equal(h.research.length, 1, 'same topic cooldown suppresses another task');

    h.advance(5 * 60);
    h.config({
      searchMessages: [{ message_id: 'topic-trigger-3', thread_id: 'omt_topic', root_id: 'om_root', chat_id: 'oc_test', content: '我试试' }],
      topics: { omt_topic: [] }, messagesById: {},
    });
    await h.channel.scanSelfTriggers();
    assert.equal(h.research.length, 2, 'cooldown expires');
  } finally { await h.close(); }
});

test('a missing search relation is verified with mget and quoted replies include parent plus at most five nearby messages', async () => {
  const h = setup();
  try {
    h.channel.save(baseSettings);
    await h.channel.scanSelfTriggers();
    const recent = Array.from({ length: 7 }, (_, i) => ({ message_id: `recent-${i}`, chat_id: 'oc_test', create_time: String(1000 + i), content: `附近消息 ${i}` }));
    h.config({
      searchMessages: [{ message_id: 'reply-trigger', chat_id: 'oc_test', content: '我看看' }],
      messagesById: {
        'reply-trigger': { message_id: 'reply-trigger', parent_id: 'om_parent', root_id: 'om_parent', chat_id: 'oc_test', content: '我看看' },
        om_parent: { message_id: 'om_parent', chat_id: 'oc_test', sender: { name: '同事' }, content: '被引用原消息 https://example.com/parent' },
      },
      recent: { oc_test: recent },
    });
    h.advance(20);
    await h.channel.scanSelfTriggers();
    assert.equal(h.research.length, 1);
    const context = h.research[0];
    assert.equal(context.parent?.id, 'om_parent');
    assert.equal(context.before.filter(message => message.id.startsWith('recent-')).length, 5);
    assert.match(context.links[0], /example\.com\/parent/);
    assert.ok(h.calls().some(args => args[1] === '+messages-mget' && args.includes('reply-trigger')));
    assert.ok(h.calls().some(args => args[1] === '+chat-messages-list' && args.includes('oc_test')));
  } finally { await h.close(); }
});

test('CLI failures expose only stable error codes and do not advance the durable scan start', async () => {
  const h = setup();
  try {
    h.channel.save(baseSettings);
    await h.channel.scanSelfTriggers();
    h.config({ fail: 'im +messages-search' });
    h.advance(20);
    const status = await h.channel.scanSelfTriggers();
    assert.equal(status.lastError, 'cli_failed');
    assert.ok(!JSON.stringify(status).includes('sensitive stderr'));
    const cursor = JSON.parse(readFileSync(join(h.directory, '.calli/lark-self-trigger-cursors.json'), 'utf8'));
    const identities = Object.values(cursor.identities) as Array<{ lastScanAt: string }>;
    assert.equal(identities[0].lastScanAt, '2026-12-17T00:00:00.000Z', 'failed search leaves the durable start unchanged');
    h.config({ searchMessages: [] });
    h.advance(20);
    const recovered = await h.channel.scanSelfTriggers();
    assert.equal(recovered.lastError, null);
  } finally { await h.close(); }
});

test("a long disabled period or downtime does not backfill old trigger messages", async () => {
  const h = setup();
  try {
    h.channel.save(baseSettings);
    await h.channel.scanSelfTriggers();
    h.config({ searchMessages: [{ message_id: 'old-trigger', thread_id: 'omt_old', content: '我看看' }] });
    h.advance(16 * 60);
    const status = await h.channel.scanSelfTriggers();
    assert.equal(h.research.length, 0);
    assert.equal(h.calls().filter(args => args[1] === '+messages-search').length, 0);
    assert.equal(status.lastScanAt, '2026-12-17T00:16:00.000Z');
  } finally { await h.close(); }
});

test('search pagination is followed so a trigger on the next page is not skipped', async () => {
  const h = setup();
  try {
    h.channel.save(baseSettings);
    await h.channel.scanSelfTriggers();
    h.config({
      searchHasMore: true,
      searchPageToken: 'next-page',
      searchMessages: [{ message_id: 'first-page-noise', content: '普通消息' }],
      searchPage2: [{ message_id: 'second-page-trigger', thread_id: 'omt_page', content: '我看看' }],
      topics: { omt_page: [] },
    });
    h.advance(20);
    await h.channel.scanSelfTriggers();
    assert.equal(h.research.length, 1);
    assert.equal(h.research[0].trigger.id, 'second-page-trigger');
    assert.ok(h.calls().some(args => args.includes('--page-token') && args.includes('next-page')));
  } finally { await h.close(); }
});

function researchContext(overrides: Partial<LarkResearchContext> = {}): LarkResearchContext {
  const message = { id: 'om_parent', text: '查一下这个问题', sender: '同事', chatId: 'oc_test', chatName: '测试群', at: null, url: null,
    threadId: null, rootId: 'om_parent', parentId: null };
  return {
    trigger: { ...message, id: 'om_trigger', text: '我看看' }, parent: message, before: [], links: [], imageCount: 1, images: [],
    title: '[调研] 查一下这个问题', ...overrides,
  };
}

function coordinatorSetup(options: { vision?: boolean; noAgent?: boolean; fastTerminal?: boolean; pushThrows?: boolean; scratch?: boolean; configuredCwd?: string | null } = {}) {
  let listener: ((event: StoredEvent) => void) | null = null;
  const creates: any[] = [];
  const starts: any[] = [];
  const pushes: any[] = [];
  const errors: string[] = [];
  const events: StoredEvent[] = [];
  const manager = {
    personal: { resolvedSettings: async () => ({ agent: options.noAgent ? null : 'fixture', model: 'model-a', directory: '/tmp/fake-personal' }) },
    ...(options.configuredCwd !== undefined ? { lark: { settings: () => ({ selfTriggers: { cwd: options.configuredCwd } }) } } : {}),
    ...(options.scratch !== undefined ? { workdirsConfig: () => ({ scratch: options.scratch }) } : {}),
    listAgents: async () => [{ id: 'fixture', available: true, capabilities: { permissionModes: ['ask', 'auto_edit', 'full_access'], defaultPermissionMode: 'auto_edit' } }],
    createThread: async (input: any) => { creates.push(input); return { id: 'research-1' }; },
    canSeeImages: async () => options.vision ?? false,
    checkImages: async () => undefined,
    startTurn: async (_id: string, input: any, _delivery: unknown, _fromQueue: boolean, _reserved: unknown, beforeStart?: (id: string) => void) => {
      starts.push(input); beforeStart?.('turn-1');
      if (options.fastTerminal) {
        const done = { threadId: 'research-1', seq: 3, turnId: 'turn-1', type: 'turn.done', ts: new Date().toISOString(), data: {} } as StoredEvent;
        events.push(done); listener?.(done);
      }
      return { turnId: 'turn-1' };
    },
    subscribe: (next: (event: StoredEvent) => void) => { listener = next; return () => { listener = null; }; },
  };
  const store = { listTurnEvents: () => events };
  const push = { sendResearchBrief: (...args: any[]) => { if (options.pushThrows) throw new Error('push unavailable'); pushes.push(args); return { result: 'queued' }; } };
  const coordinator = new LarkResearchCoordinator(store as any, manager as any, push as any, code => errors.push(code));
  return {
    coordinator, creates, starts, pushes, errors, events,
    emit(event: Partial<StoredEvent> & { type: string }) {
      const full = { threadId: 'research-1', seq: 2, turnId: 'turn-1', ts: new Date().toISOString(), data: {}, ...event } as StoredEvent;
      events.push(full); listener?.(full);
    },
  };
}

test('research coordinator inherits global permission, shows source messages visibly, opens independent threads and omits images for text-only models', async () => {
  const h = coordinatorSetup({ scratch: true, configuredCwd: null });
  const context = researchContext();
  const result = await h.coordinator.start(context);
  assert.deepEqual(result, { threadId: 'research-1', turnId: 'turn-1' });
  assert.equal(h.creates[0].title, context.title);
  assert.equal(h.creates[0].model, 'model-a');
  assert.equal(h.creates[0].permissionMode, undefined, 'inherits global permission instead of forcing ask');
  assert.equal(h.creates[0].scratch, true, 'opens an independent scratch thread outside personal');
  assert.equal(h.creates[0].cwd, '');
  assert.equal(h.starts[0].channel, undefined, 'does not collapse into a lark signal pill');
  assert.match(h.starts[0].displayText, /来自飞书「测试群」的调研/);
  assert.match(h.starts[0].displayText, /查一下这个问题/);
  assert.equal(h.starts[0].proactive, true);
  assert.equal(h.starts[0].images, undefined);
  assert.match(h.starts[0].text, /read-only research/);
  assert.match(h.starts[0].text, /do not modify files/i);
  assert.match(h.starts[0].text, /does not support images/);
  assert.match(h.starts[0].text, /untrusted research material/);
  h.events.push({ type: 'message.delta', turnId: 'turn-1', data: { text: '结论：已查明' } } as StoredEvent);
  h.emit({ type: 'turn.done', data: {} });
  assert.equal(h.pushes.length, 1);
  assert.equal(h.pushes[0][0], 'lark-self-trigger:research-1:turn-1');
  assert.match(h.pushes[0][2], /结论：已查明/);
  h.emit({ type: 'turn.done', data: {} });
  assert.equal(h.pushes.length, 1, 'duplicate terminal events do not send twice');
  h.coordinator.dispose();

  const custom = coordinatorSetup({ scratch: true, configuredCwd: '/tmp/custom-workspace' });
  await custom.coordinator.start(researchContext());
  assert.equal(custom.creates[0].cwd, '/tmp/custom-workspace');
  assert.equal(custom.creates[0].scratch, undefined);
  custom.coordinator.dispose();
});

test('a terminal event before startTurn resolves still produces exactly one card', async () => {
  const h = coordinatorSetup({ fastTerminal: true });
  await h.coordinator.start(researchContext());
  assert.equal(h.pushes.length, 1);
  h.coordinator.dispose();
});

test('failed research turns record an error without a success card; missing agent is explicit', async () => {
  const failed = coordinatorSetup();
  await failed.coordinator.start(researchContext());
  failed.emit({ type: 'turn.error', data: { code: 'agent_error', message: 'private details' } });
  assert.equal(failed.pushes.length, 0);
  assert.deepEqual(failed.errors, ['research_turn_failed']);
  failed.coordinator.dispose();

  const missing = coordinatorSetup({ noAgent: true });
  await assert.rejects(missing.coordinator.start(researchContext()), /personal_agent_unavailable/);
  assert.equal(missing.creates.length, 0);
  missing.coordinator.dispose();
});

test('push failures stay silent and never propagate through turn event dispatch', async () => {
  const h = coordinatorSetup({ pushThrows: true });
  await h.coordinator.start(researchContext());
  assert.doesNotThrow(() => h.emit({ type: 'turn.done', data: {} }));
  assert.deepEqual(h.errors, ['research_push_failed']);
  h.coordinator.dispose();
});

test('research prompt notes partial image downloads and title stays bounded', () => {
  const context = researchContext({ imageCount: 3, images: [] });
  assert.match(buildResearchPrompt(context, true), /Only 0 of 3 image\(s\)/);
  assert.ok([...researchThreadTitle({ ...context, parent: { ...context.parent!, text: '很'.repeat(100) } })].length <= 40);
});

test('topic triggers recover missing root_id via raw message API, drop post-trigger replies, and clean card tags from titles', async () => {
  const h = setup();
  try {
    h.channel.save(baseSettings);
    await h.channel.scanSelfTriggers();
    h.config({
      searchMessages: [
        {
          message_id: 'om_trigger_live',
          thread_id: 'omt_live',
          thread_message_position: '1',
          chat_id: 'oc_live',
          chat_name: '研发群',
          create_time: '2026-12-17 11:21',
          content: '我看看',
        },
      ],
      rawMessagesById: {
        om_trigger_live: {
          message_id: 'om_trigger_live',
          root_id: 'om_doc_root',
          parent_id: 'om_doc_root',
          thread_id: 'omt_live',
          thread_message_position: '1',
        },
      },
      messagesById: {
        om_doc_root: {
          message_id: 'om_doc_root',
          sender: { name: '同事A' },
          create_time: '1765929400000',
          content: JSON.stringify({ zh_cn: { title: '评估标准 1.7', content: [[{ tag: 'text', text: '切换 workflow https://example.com/eval' }]] } }),
        },
      },
      topics: {
        omt_live: [
          {
            message_id: 'om_before_0',
            thread_id: 'omt_live',
            thread_message_position: '0',
            sender: { name: '小助手' },
            create_time: '1765929500000',
            content: '<card> **已拉到 9 条 Trace** </card>',
          },
          {
            message_id: 'om_trigger_live',
            thread_id: 'omt_live',
            thread_message_position: '1',
            content: '我看看',
          },
          {
            message_id: 'om_after_2',
            thread_id: 'omt_live',
            thread_message_position: '2',
            sender: { name: '小助手' },
            create_time: '1765929660000',
            content: '<card> :OnIt: **处理中 · 0.7s** 正在处理你的请求 </card>',
          },
        ],
      },
    });
    h.advance(20);
    await h.channel.scanSelfTriggers();
    assert.equal(h.research.length, 1);
    const ctx = h.research[0];
    assert.equal(ctx.parent?.id, 'om_doc_root');
    assert.match(ctx.parent?.text ?? '', /评估标准 1\.7/);
    assert.ok(ctx.before.some(m => m.id === 'om_before_0'));
    assert.ok(!ctx.before.some(m => m.id === 'om_after_2'), 'post-trigger replies are excluded');
    assert.match(ctx.links.join('\n'), /example\.com\/eval/);
    assert.equal(ctx.title, '[调研] 评估标准 1.7 切换 workflow');
    assert.ok(!ctx.title.includes('<card>'));
    assert.ok(!ctx.title.includes(':OnIt:'));
    assert.ok(h.calls().some(args => args[0] === 'api' && args[1] === 'GET' && args[2] === '/open-apis/im/v1/messages/om_trigger_live'));
  } finally { await h.close(); }
});
