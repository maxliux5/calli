import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { LarkChannel, type LarkChannelSettings } from '../src/channels/lark.js';
import {
  buildResearchPrompt,
  formatResearchDisplayText,
  matchSelfTriggerPhrase,
  normalizeSelfTriggerSettings,
  researchContextTrigger,
  researchThreadTitle,
  type LarkResearchContext,
} from '../src/channels/lark-self-trigger.js';
import { LarkResearchCoordinator } from '../src/lark-research.js';
import { localIso } from '../src/channels/lark-time.js';
import { matchRepositoryRoute, resolveResearchRoute, type ResearchRouteMachine } from '../src/lark-research-router.js';
import { Store } from '../src/store.js';
import type { StoredEvent } from '../src/events.js';

const baseSettings: LarkChannelSettings = {
  enabled: true, people: [], chats: [], intervalMin: 120,
  workHours: { start: 9, end: 21, timeZone: 'Asia/Shanghai' },
  selfTriggers: { enabled: true, phrases: ['我看看', '我试试'], pollIntervalSec: 15 },
};
const TEST_START = Date.parse('2026-12-17T00:00:00.000Z');

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function setup(initial: object = {}, allowedWorkdirs?: string[], selfTriggerLookbackMs?: number) {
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
    selfTriggerLookbackMs,
  };
  let channel = new LarkChannel(store, { directory: () => directory, manager: { allowedWorkdirs } } as any, options);
  return {
    store, research, options, directory,
    get channel() { return channel; },
    time(value: string) { clock = new Date(value); },
    advance(seconds: number) { clock = new Date(clock.getTime() + seconds * 1000); },
    config(value: object) { writeFileSync(data, JSON.stringify(value)); },
    calls(): string[][] { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); },
    async restart() { await channel.dispose(); channel = new LarkChannel(store, { directory: () => directory, manager: { allowedWorkdirs } } as any, options); return channel; },
    async close() { await channel.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

function searchStarts(h: ReturnType<typeof setup>): string[] {
  return h.calls().filter(args => args[1] === '+messages-search')
    .map(args => args[args.indexOf('--start') + 1]);
}

function cursorState(directory: string) {
  const path = join(directory, '.calli/lark-self-trigger-cursors.json');
  const file = JSON.parse(readFileSync(path, 'utf8')) as { identities: Record<string, Record<string, any>> };
  const cursor = Object.values(file.identities)[0];
  assert.ok(cursor, 'an identity cursor exists');
  return { path, file, cursor };
}

test('whole-sentence matching strips mentions, invisible characters and incidental whitespace without joining English words', () => {
  const phrases = ['我看看', '我试试', 'Look'];
  assert.equal(matchSelfTriggerPhrase('我看看', phrases), '我看看');
  assert.equal(matchSelfTriggerPhrase('  <at user_id="ou_fake">bot</at> 我看看哈。 ', phrases), '我看看');
  assert.equal(matchSelfTriggerPhrase('@_user_1 我试试呀～', phrases), '我试试');
  assert.equal(matchSelfTriggerPhrase('look!', phrases), 'Look');
  assert.equal(matchSelfTriggerPhrase('  我看看  ', phrases), '我看看');
  assert.equal(matchSelfTriggerPhrase('\u3000我看看\u3000', phrases), '我看看', 'full-width spaces');
  assert.equal(matchSelfTriggerPhrase('\u00a0我看看\u00a0', phrases), '我看看', 'non-breaking spaces');
  assert.equal(matchSelfTriggerPhrase('\u200b我看看\u200b', phrases), '我看看', 'zero-width spaces');
  assert.equal(matchSelfTriggerPhrase('\n\t我看看\r\n', phrases), '我看看', 'tabs and newlines');
  assert.equal(matchSelfTriggerPhrase('  @某人 我看看', phrases), '我看看', 'leading mention after outer spaces');
  assert.equal(matchSelfTriggerPhrase('我看看 @某人', phrases), '我看看', 'trailing mention');
  assert.equal(matchSelfTriggerPhrase('我看看@某人', phrases), '我看看', 'trailing mention without a space after Han text');
  assert.equal(matchSelfTriggerPhrase('  \u200b@某人\u3000我 看看  ', phrases), '我看看', 'mixed invisible and Han-to-Han spacing');
  assert.equal(matchSelfTriggerPhrase('我 看 看', phrases), '我看看');
  assert.equal(matchSelfTriggerPhrase('look   now\n', ['look now']), 'look now', 'English word spacing is preserved and collapsed');
  assert.equal(matchSelfTriggerPhrase('looknow', ['look now']), null, 'English words are not joined');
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
    assert.deepEqual(h.channel.settings().selfTriggers, { enabled: false, phrases: ['我看看', '我试试'], pollIntervalSec: 15, cwd: null, targetHost: 'auto', routes: [] });
    const saved = h.channel.save({ ...baseSettings, selfTriggers: { enabled: true, phrases: [' 我看看 ', '我看看', '我试试', '  '], pollIntervalSec: 30 } });
    assert.deepEqual(saved.selfTriggers, { enabled: true, phrases: ['我看看', '我试试'], pollIntervalSec: 30, cwd: null, targetHost: 'auto', routes: [] });
    const invisible = normalizeSelfTriggerSettings({ phrases: ['\u200b 我看看 \ufeff', '\u00a0我试试\u3000', '\u200b我看看'] });
    assert.deepEqual(invisible.phrases, ['我看看', '我试试'], 'configured phrases lose invisible edges and deduplicate after cleaning');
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

test('routing settings normalize defaults, trim rules and reject unsafe or oversized values', () => {
  const settings = normalizeSelfTriggerSettings({
    targetHost: ' devbox ',
    routes: [{ keywords: [' 客服 ', '客服', 'billing'], hostId: ' devbox ', cwd: ' /srv/project ', agent: ' claude ' }],
  });
  assert.equal(settings.targetHost, 'devbox');
  assert.deepEqual(settings.routes, [{ keywords: ['客服', 'billing'], hostId: 'devbox', cwd: '/srv/project', agent: 'claude' }]);
  const duplicates = normalizeSelfTriggerSettings({ routes: [{ keywords: Array.from({ length: 21 }, () => 'same'), hostId: 'local' }] });
  assert.equal(duplicates.routes?.[0].keywords.length, 1);
  for (const invalid of [
    { targetHost: 'bad host' },
    { targetHost: null },
    { routes: {} },
    { routes: Array.from({ length: 21 }, (_, i) => ({ keywords: ['x'], hostId: `h${i}` })) },
    { routes: [{ keywords: [], hostId: 'devbox' }] },
    { routes: [{ keywords: Array.from({ length: 21 }, (_, i) => `k${i}`), hostId: 'devbox' }] },
    { routes: [{ keywords: [''], hostId: 'devbox' }] },
    { routes: [{ keywords: ['字'.repeat(41)], hostId: 'devbox' }] },
    { routes: [{ keywords: ['x'], hostId: 'auto' }] },
    { routes: [{ keywords: ['x'], hostId: 'bad host' }] },
    { routes: [{ keywords: ['x'], hostId: 'devbox', cwd: 'relative/path' }] },
    { routes: [{ keywords: ['x'], hostId: 'devbox', cwd: `/${'a'.repeat(500)}` }] },
    { routes: [{ keywords: ['x'], hostId: 'devbox', agent: 'bad agent' }] },
  ]) assert.throws(() => normalizeSelfTriggerSettings(invalid), undefined, JSON.stringify(invalid).slice(0, 120));
});

test('only local cwd values are checked against allowed workdirs; remote paths are validated remotely', async () => {
  const allowedWorkdirs: string[] = [];
  const h = setup({}, allowedWorkdirs);
  try {
    const allowed = join(h.directory, 'allowed');
    allowedWorkdirs.push(allowed);
    mkdirSync(allowed, { recursive: true });
    const outside = join(h.directory, 'outside');
    mkdirSync(outside, { recursive: true });
    const trigger = { enabled: true, phrases: ['我看看'], pollIntervalSec: 15 };
    h.channel.save({ ...baseSettings, selfTriggers: { ...trigger, targetHost: 'devbox', cwd: outside } });
    assert.throws(() => h.channel.save({ ...baseSettings, selfTriggers: { ...trigger, targetHost: 'devbox', cwd: 'relative/path' } }), /invalid self trigger cwd/);
    assert.throws(() => h.channel.save({ ...baseSettings, selfTriggers: { ...trigger, targetHost: 'local', cwd: outside } }), /invalid self trigger cwd/);
    h.channel.save({ ...baseSettings, selfTriggers: {
      ...trigger, targetHost: 'auto', cwd: null,
      routes: [{ keywords: ['客服'], hostId: 'devbox', cwd: outside }],
    } });
    assert.throws(() => h.channel.save({ ...baseSettings, selfTriggers: {
      ...trigger, targetHost: 'auto', cwd: null,
      routes: [{ keywords: ['客服'], hostId: 'local', cwd: outside }],
    } }), /invalid route cwd/);
    const saved = h.channel.save({ ...baseSettings, selfTriggers: {
      ...trigger, targetHost: 'auto', cwd: null,
      routes: [{ keywords: ['客服'], hostId: 'local', cwd: allowed }],
    } });
    assert.equal(saved.selfTriggers?.routes?.[0].cwd, allowed);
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
          sender: { name: '我' }, create_time: '2026-12-17T00:00:20.000Z', content: '<at user_id="ou_bot">bot</at> 我看看哈。' },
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

test('ordinary reply_to references trigger and message_position excludes later same-minute replies', async () => {
  const h = setup();
  try {
    h.channel.save(baseSettings);
    await h.channel.scanSelfTriggers();
    const at = String(TEST_START + 20_000);
    const trigger = {
      message_id: 'reply-position-trigger', chat_id: 'oc_test', reply_to: 'om_parent',
      message_position: '42', create_time: at, content: '@某人 我看看',
    };
    h.config({
      searchMessages: [trigger],
      messagesById: {
        om_parent: { message_id: 'om_parent', chat_id: 'oc_test', sender: { name: '同事' }, create_time: at,
          content: '被引用原消息 https://example.com/reply-parent' },
      },
      recent: {
        oc_test: [
          { message_id: 'om_after', chat_id: 'oc_test', create_time: at, message_position: '43', content: '触发后的回复' },
          trigger,
          { message_id: 'om_before', chat_id: 'oc_test', create_time: at, message_position: '41', content: '触发前的同分钟消息' },
        ],
      },
    });
    h.advance(20);
    const scanned = await h.channel.scanSelfTriggers();
    assert.equal(scanned.count, 1);
    assert.equal(scanned.lastError, null);
    assert.equal(h.research.length, 1);
    const context = h.research[0];
    assert.equal(context.trigger.parentId, 'om_parent');
    assert.equal(context.parent?.id, 'om_parent');
    const ids = context.before.map(message => message.id);
    assert.ok(ids.includes('om_parent'));
    assert.ok(ids.includes('om_before'));
    assert.ok(!ids.includes('om_after'), 'position filtering removes a later reply even at the same minute');
    assert.match(context.links.join('\n'), /example\.com\/reply-parent/);
    assert.ok(h.calls().some(args => args[1] === '+messages-mget' && args.includes('om_parent')));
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

test('search indexing delay is recovered by overlap and seen IDs prevent a second research task', async () => {
  const h = setup({}, undefined, 20_000);
  try {
    h.channel.save(baseSettings);
    await h.channel.scanSelfTriggers();
    const delayed = {
      message_id: 'search-delayed', root_id: 'root-delayed', parent_id: 'root-delayed',
      create_time: String(TEST_START + 4_000), content: '我看看',
    };

    h.advance(8);
    h.config({ searchMessages: [] });
    await h.channel.scanSelfTriggers();
    assert.equal(h.research.length, 0);

    h.advance(30);
    h.config({ searchMessages: [delayed] });
    const recovered = await h.channel.scanSelfTriggers();
    assert.equal(recovered.count, 1);
    assert.equal(recovered.lastError, null);
    assert.equal(h.research.length, 1);
    assert.equal(h.research[0].trigger.id, 'search-delayed');
    let starts = searchStarts(h);
    assert.equal(starts.length, 2);
    assert.equal(Date.parse(starts[0]), TEST_START);
    assert.equal(Date.parse(starts[1]), TEST_START, 'previous scan at T+8s minus 20s is clamped by floorAt');

    h.advance(30);
    const duplicate = await h.channel.scanSelfTriggers();
    assert.equal(duplicate.count, 1);
    assert.equal(h.research.length, 1, 'the overlapping row is suppressed by the durable seen ID');
    starts = searchStarts(h);
    assert.equal(starts.length, 3);
    assert.equal(Date.parse(starts[2]), TEST_START + 18_000, 'later scans use previousScan minus lookbackMs');
  } finally { await h.close(); }
});

test('floorAt prevents overlap from backfilling before first enable or a long downtime reset', async () => {
  const h = setup();
  try {
    h.channel.save(baseSettings);
    const beforeEnable = {
      message_id: 'before-enable', root_id: 'root-before-enable', parent_id: 'root-before-enable',
      create_time: String(TEST_START - 120_000), content: '我看看',
    };
    h.config({ searchMessages: [beforeEnable] });
    await h.channel.scanSelfTriggers();
    let state = cursorState(h.directory);
    assert.equal(state.cursor.floorAt, new Date(TEST_START).toISOString());

    h.advance(20);
    await h.channel.scanSelfTriggers();
    assert.equal(h.research.length, 0);
    assert.equal(Date.parse(searchStarts(h)[0]), TEST_START);

    const resetAt = TEST_START + 20_000 + 16 * 60_000;
    h.advance(16 * 60);
    const reset = await h.channel.scanSelfTriggers();
    assert.equal(reset.lastScanAt, new Date(resetAt).toISOString());
    state = cursorState(h.directory);
    assert.equal(state.cursor.floorAt, new Date(resetAt).toISOString());
    assert.equal(searchStarts(h).length, 1, 'the reset scan does not search');

    h.advance(20);
    h.config({
      searchMessages: [{
        message_id: 'before-reset', root_id: 'root-before-reset', parent_id: 'root-before-reset',
        create_time: String(resetAt - 80_000), content: '我看看',
      }],
    });
    const scanned = await h.channel.scanSelfTriggers();
    assert.equal(scanned.count, 0);
    assert.equal(scanned.lastError, null);
    assert.equal(h.research.length, 0);
    const starts = searchStarts(h);
    assert.equal(starts.length, 2);
    assert.equal(Date.parse(starts[1]), resetAt);
    state = cursorState(h.directory);
    assert.equal(state.cursor.floorAt, new Date(resetAt).toISOString());
    assert.equal(state.cursor.lastScanAt, new Date(resetAt + 20_000).toISOString());
  } finally { await h.close(); }
});

test('a legacy cursor without floorAt inherits lastScanAt and never opens a pre-upgrade lookback window', async () => {
  const h = setup({}, undefined, 10 * 60_000);
  try {
    h.channel.save(baseSettings);
    await h.channel.scanSelfTriggers();
    const original = cursorState(h.directory);
    const originalLastScanAt = original.cursor.lastScanAt as string;
    delete original.cursor.floorAt;
    writeFileSync(original.path, JSON.stringify(original.file));

    await h.restart();
    h.advance(20);
    h.config({
      searchMessages: [{
        message_id: 'before-migration', root_id: 'root-before-migration', parent_id: 'root-before-migration',
        create_time: String(TEST_START - 120_000), content: '我看看',
      }],
    });
    const status = await h.channel.scanSelfTriggers();
    assert.equal(status.lastError, null);
    assert.equal(Date.parse(searchStarts(h)[0]), Date.parse(originalLastScanAt));
    assert.equal(h.research.length, 0);
    const migrated = cursorState(h.directory);
    assert.equal(migrated.cursor.floorAt, originalLastScanAt);
    assert.equal(migrated.cursor.lastScanAt, new Date(TEST_START + 20_000).toISOString());
  } finally { await h.close(); }
});

test('minute-only create_time is never treated as precise evidence that a row predates floorAt', async () => {
  const h = setup();
  try {
    const floorAt = TEST_START + 150_000;
    h.time(new Date(floorAt).toISOString());
    h.channel.save(baseSettings);
    await h.channel.scanSelfTriggers();
    const minuteOnly = localIso(new Date(TEST_START)).slice(0, 16).replace('T', ' ');
    assert.ok(Date.parse(minuteOnly) < floorAt - 60_000, 'the fixture would be discarded if minute precision were treated as exact');

    h.advance(20);
    h.config({
      searchMessages: [{
        message_id: 'minute-only-time', root_id: 'root-minute-only-time', parent_id: 'root-minute-only-time',
        create_time: minuteOnly, content: '我看看',
      }],
    });
    const scanned = await h.channel.scanSelfTriggers();
    assert.equal(scanned.count, 1);
    assert.equal(h.research.length, 1);
    assert.equal(h.research[0].trigger.id, 'minute-only-time');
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

function coordinatorSetup(options: {
  vision?: boolean; noAgent?: boolean; fastTerminal?: boolean; pushThrows?: boolean; scratch?: boolean; configuredCwd?: string | null;
  hosts?: any; pollMs?: number; remoteTimeoutMs?: number; allowedWorkdirs?: string[]; selfTriggers?: Record<string, unknown>; now?: () => number;
} = {}) {
  let listener: ((event: StoredEvent) => void) | null = null;
  const creates: any[] = [];
  const starts: any[] = [];
  const pushes: any[] = [];
  const errors: string[] = [];
  const events: StoredEvent[] = [];
  const manager = {
    personal: { resolvedSettings: async () => ({ agent: options.noAgent ? null : 'fixture', model: 'model-a', directory: '/tmp/fake-personal' }) },
    ...(options.configuredCwd !== undefined || options.selfTriggers !== undefined ? {
      lark: { settings: () => ({ selfTriggers: { ...(options.configuredCwd !== undefined ? { cwd: options.configuredCwd } : {}), ...options.selfTriggers } }) },
    } : {}),
    ...(options.allowedWorkdirs !== undefined ? { allowedWorkdirs: options.allowedWorkdirs } : {}),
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
  const coordinator = new LarkResearchCoordinator(store as any, manager as any, push as any, code => errors.push(code), options.hosts,
    { remotePollIntervalMs: options.pollMs ?? 5, remoteTimeoutMs: options.remoteTimeoutMs ?? 30_000, ...(options.now ? { now: options.now } : {}) });
  return {
    coordinator, manager, creates, starts, pushes, errors, events,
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
  assert.deepEqual(h.creates[0].researchTrigger, {
    phrase: '我看看',
    kind: 'self_trigger',
    chatId: 'oc_test',
    topicKey: 'root:om_parent',
    senderId: '同事',
  });
  assert.equal(h.creates[0].forkGroup, null, 'research stays a top-level independent conversation');
  assert.equal(h.creates[0].sectionId, null);
  assert.equal(h.creates[0].model, 'model-a');
  assert.equal(h.creates[0].permissionMode, undefined, 'inherits global permission instead of forcing ask');
  assert.equal(h.creates[0].scratch, true, 'opens an independent scratch thread outside personal');
  assert.equal(h.creates[0].cwd, '');
  assert.equal(h.starts[0].channel, undefined, 'does not collapse into a lark signal pill');
  assert.equal(h.starts[0].displayText, '我看看', 'the bubble contains only the trigger words');
  const contextText = h.starts[0].attachedContext[0].text as string;
  assert.equal(h.starts[0].attachedContext[0].kind, 'lark_research');
  assert.match(contextText, /来自飞书「测试群」的调研/);
  assert.match(contextText, /查一下这个问题/);
  assert.equal(h.starts[0].origin.kind, 'lark');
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
  assert.equal(h.pushes[0][5].chatId, 'oc_test');
  assert.equal(h.pushes[0][5].replyToMessageId, 'om_trigger');
  assert.equal(h.pushes[0][5].sourceThreadId, null, 'a quoted parent id is not a topic thread id');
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

function remoteHosts(options: { failCreate?: boolean; status?: string } = {}) {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const hosts = {
    calls,
    list: () => [{ id: 'devbox', label: 'Devbox', status: 'online' as const }],
    call: async (_id: string, method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/api/agents') return [
        { id: 'other', available: true, capabilities: { images: false } },
        { id: 'fixture', available: true, capabilities: { images: true } },
      ];
      if (method === 'GET' && path === '/api/config') return { workdirs: ['/srv/workspace'], scratch: true };
      if (method === 'POST' && path === '/api/threads') {
        if (options.failCreate) throw new Error('relay unavailable');
        return { id: 'remote-1' };
      }
      if (method === 'POST' && path === '/api/threads/remote-1/turns') return { turnId: 'remote-turn-1' };
      if (method === 'GET' && path === '/api/threads/remote-1') return { status: options.status ?? 'idle', waiting: false };
      if (method === 'GET' && path === '/api/threads/remote-1/events?all') return [
        { threadId: 'remote-1', turnId: 'remote-turn-1', type: 'message.delta', data: { text: '远端结论：已查明' } },
        { threadId: 'remote-1', turnId: 'remote-turn-1', type: 'turn.done', data: {} },
      ];
      throw new Error(`unexpected remote call ${method} ${path}`);
    },
  };
  return hosts;
}

test('remote research creates an independent thread, sends visible context without a Lark channel and pushes a machine link', async () => {
  const hosts = remoteHosts();
  const h = coordinatorSetup({ hosts, pollMs: 2, selfTriggers: { targetHost: 'devbox' } });
  const context = researchContext({
    imageCount: 1,
    images: [{ messageId: 'om_parent', key: 'img_1', mimeType: 'image/png', data: 'aW1hZ2U=' }],
  });
  const result = await h.coordinator.start(context);
  assert.deepEqual(result, { threadId: 'remote-1', turnId: 'remote-turn-1' });
  const create = hosts.calls.find(call => call.method === 'POST' && call.path === '/api/threads')!;
  assert.equal(create.body.agent, 'fixture', 'prefers the same agent id as this machine');
  assert.equal(create.body.cwd, '');
  assert.equal(create.body.scratch, true);
  assert.equal(create.body.permissionMode, undefined);
  assert.equal(create.body.title, context.title);
  assert.deepEqual(create.body.researchTrigger, {
    phrase: '我看看',
    kind: 'self_trigger',
    chatId: 'oc_test',
    topicKey: 'root:om_parent',
    senderId: '同事',
  });
  assert.equal(create.body.forkGroup, null);
  assert.equal(create.body.sectionId, null);
  const turn = hosts.calls.find(call => call.method === 'POST' && call.path === '/api/threads/remote-1/turns')!;
  assert.equal(turn.body.proactive, true);
  assert.equal(turn.body.channel, undefined);
  assert.equal(turn.body.permissionMode, undefined);
  assert.equal(turn.body.displayText, '我看看');
  assert.equal(turn.body.origin.kind, 'lark');
  const contextText = turn.body.attachedContext[0].text as string;
  assert.match(contextText, /路由目标：Devbox（固定目标机器）/);
  assert.match(contextText, /来自飞书「测试群」/);
  assert.equal(turn.body.images.length, 1, 'remote agent capabilities decide image forwarding');
  await waitFor(() => h.pushes.length === 1);
  assert.equal(h.pushes[0][0], 'lark-self-trigger:remote-1:remote-turn-1');
  assert.match(h.pushes[0][2], /远端结论：已查明/);
  assert.equal(h.pushes[0][3], 'remote-1');
  assert.equal(h.pushes[0][4], 'devbox');
  h.coordinator.dispose();
});

test('an explicit route agent wins and a non-vision remote agent receives no image bytes', async () => {
  const hosts = remoteHosts({ status: 'running' });
  const h = coordinatorSetup({
    hosts, pollMs: 60_000,
    selfTriggers: { targetHost: 'local', routes: [{ keywords: ['我看看'], hostId: 'devbox', agent: 'other' }] },
  });
  const context = researchContext({ imageCount: 1, images: [{ messageId: 'om_parent', key: 'img_1', mimeType: 'image/png', data: 'aW1hZ2U=' }] });
  await h.coordinator.start(context);
  const create = hosts.calls.find(call => call.method === 'POST' && call.path === '/api/threads')!;
  const turn = hosts.calls.find(call => call.method === 'POST' && call.path === '/api/threads/remote-1/turns')!;
  assert.equal(create.body.agent, 'other');
  assert.equal(turn.body.images, undefined);
  h.coordinator.dispose();
});

test('remote idle status without this turn terminal events keeps polling instead of sending an empty card', async () => {
  const hosts = remoteHosts();
  const originalCall = hosts.call;
  let terminalAvailable = false;
  let eventReads = 0;
  hosts.call = async (id, method, path, body) => {
    if (method === 'GET' && path === '/api/threads/remote-1/events?all') {
      eventReads++;
      if (!terminalAvailable) return [];
    }
    return originalCall(id, method, path, body);
  };
  const h = coordinatorSetup({ hosts, pollMs: 2, selfTriggers: { targetHost: 'devbox' } });
  await h.coordinator.start(researchContext());
  await waitFor(() => eventReads > 0);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(h.pushes.length, 0, 'an idle view without a terminal event must not send a generic empty result');
  terminalAvailable = true;
  await waitFor(() => h.pushes.length === 1);
  assert.match(h.pushes[0][2], /远端结论：已查明/);
  h.coordinator.dispose();
});

test('remote failure status records research_turn_failed without a success card', async () => {
  const hosts = remoteHosts({ status: 'error' });
  const h = coordinatorSetup({ hosts, pollMs: 2, selfTriggers: { targetHost: 'devbox' } });
  await h.coordinator.start(researchContext());
  await waitFor(() => h.errors.includes('research_turn_failed'));
  assert.equal(h.pushes.length, 0);
  h.coordinator.dispose();
});

test('a remote create RPC failure falls back to a local research thread with a top-line notice', async () => {
  const hosts = remoteHosts({ failCreate: true });
  const h = coordinatorSetup({ hosts, scratch: true, configuredCwd: null, selfTriggers: { targetHost: 'devbox' } });
  const result = await h.coordinator.start(researchContext());
  assert.equal(result?.threadId, 'research-1');
  assert.equal(h.creates.length, 1);
  assert.equal(h.creates[0].scratch, true);
  assert.equal(h.starts[0].displayText, '我看看');
  const contextLines = (h.starts[0].attachedContext[0].text as string).split('\n');
  assert.match(contextLines[0], /^原目标机器「Devbox」当前离线\/不可达，已自动回退本机调研$/);
  assert.match(contextLines[1], /^路由目标：本机/);
  h.coordinator.dispose();
});

test('remote tracking stops at the bounded thirty-minute window and dispose clears its timers', async () => {
  const hosts = remoteHosts({ status: 'running' });
  let now = 10_000;
  const h = coordinatorSetup({ hosts, pollMs: 2, remoteTimeoutMs: 50, now: () => now, selfTriggers: { targetHost: 'devbox' } });
  await h.coordinator.start(researchContext());
  now += 100;
  await waitFor(() => h.errors.includes('research_turn_timeout'));
  assert.equal((h.coordinator as any).remoteJobs.size, 0);
  h.coordinator.dispose();
  assert.equal((h.coordinator as any).remoteJobs.size, 0);
});

test('route decisions use ordered keywords before the fixed target and search chat, context and links', async () => {
  const context = researchContext({
    trigger: { ...researchContext().trigger, chatName: '研发群', text: '我看看' },
    parent: { ...researchContext().parent!, text: '帮忙排查 https://example.com/billing-api 的问题' },
  });
  const hosts = {
    list: () => [{ id: 'devbox', label: 'Devbox', status: 'online' as const }],
    call: async () => { throw new Error('no discovery expected'); },
  };
  const route = await resolveResearchRoute({
    context,
    hosts,
    settings: {
      enabled: true, phrases: ['我看看'], pollIntervalSec: 15, targetHost: 'local', cwd: '/local/default',
      routes: [
        { keywords: ['not-there'], hostId: 'local' },
        { keywords: ['BILLING'], hostId: 'devbox', cwd: '/srv/billing', agent: 'remote-claude' },
      ],
    },
  });
  assert.deepEqual(route, {
    hostId: 'devbox', hostLabel: 'Devbox', cwd: '/srv/billing', agent: 'remote-claude',
    reason: '命中关键词「BILLING」',
  });

  const fixed = await resolveResearchRoute({
    context, hosts,
    settings: { enabled: true, phrases: [], pollIntervalSec: 15, targetHost: 'devbox', cwd: '/srv/default' },
  });
  assert.equal(fixed.hostId, 'devbox');
  assert.equal(fixed.cwd, '/srv/default');
  assert.equal(fixed.reason, '固定目标机器');
});

test('an offline or unknown explicit remote target falls back to local with a visible note', async () => {
  const context = researchContext();
  for (const list of [
    () => [{ id: 'devbox', label: 'Devbox', status: 'offline' as const }],
    () => [],
  ]) {
    const route = await resolveResearchRoute({
      context,
      hosts: { list, call: async () => undefined },
      settings: { enabled: true, phrases: [], pollIntervalSec: 15, targetHost: 'devbox', cwd: '/local/default' },
    });
    assert.equal(route.hostId, 'local');
    assert.equal(route.cwd, '/local/default');
    assert.match(route.fallbackNote ?? '', /原目标机器「(?:Devbox|devbox)」当前离线\/不可达，已自动回退本机调研/);
  }
  const text = formatResearchDisplayText(context, { hostLabel: '本机', reason: '目标机器不可用，回退本机', fallbackNote: '回退原因' });
  assert.equal(text.split('\n')[0], '回退原因');
  assert.match(text.split('\n')[1], /^路由目标：本机/);
});

test('repository matching normalizes separators, ignores generic or ambiguous names and chooses a unique machine', () => {
  const machines: ResearchRouteMachine[] = [
    { hostId: 'local', hostLabel: '本机', directories: [{ name: 'code', path: '/home/test/code' }] },
    { hostId: 'devbox', hostLabel: 'Devbox', directories: [
      { name: 'ecom_video_diagnosis', path: '/srv/code/ecom_video_diagnosis' },
      { name: 'x', path: '/srv/code/x' },
      { name: 'tmp', path: '/srv/code/tmp' },
    ] },
  ];
  assert.equal(matchRepositoryRoute(machines, '看看 ecom-video-diagnosis 的报错')?.hostId, 'devbox');
  assert.equal(matchRepositoryRoute(machines, '看看 ecom-video-diagnosis 的报错')?.cwd, '/srv/code/ecom_video_diagnosis');
  assert.equal(matchRepositoryRoute(machines, '看看 x 和 tmp'), null);
  const ambiguous: ResearchRouteMachine[] = [...machines,
    { hostId: 'other', hostLabel: 'Other', directories: [{ name: 'ecom-video-diagnosis', path: '/other/ecom-video-diagnosis' }] }];
  assert.equal(matchRepositoryRoute(ambiguous, '看看 ecom_video_diagnosis'), null, 'same repository on two machines is ambiguous');
  assert.equal(matchRepositoryRoute(ambiguous, 'Devbox 上的 ecom-video-diagnosis')?.hostId, 'devbox',
    'naming the machine resolves an ambiguous repository name');
});

test('auto routing discovers remote roots once per 60 seconds and uses a unique repository path', async () => {
  let configCalls = 0;
  let directoryCalls = 0;
  let now = 10_000;
  const cache = new Map();
  const hosts = {
    list: () => [{ id: 'devbox', label: 'Devbox', status: 'online' as const }],
    call: async (_id: string, _method: string, path: string) => {
      if (path === '/api/config') { configCalls++; return { workdirs: ['/srv/code'] }; }
      if (path.startsWith('/api/project-directories')) {
        directoryCalls++;
        return { directories: [{ name: 'ecom_video_diagnosis', path: '/srv/code/ecom_video_diagnosis' }] };
      }
      throw new Error(`unexpected ${path}`);
    },
  };
  const options = {
    context: researchContext({ parent: { ...researchContext().parent!, text: 'ecom-video-diagnosis 排查' } }),
    hosts, cache, now: () => now,
    manager: { workdirsConfig: () => ({ workdirs: [] }), askOnce: async () => { throw new Error('must not classify'); } },
    settings: { enabled: true, phrases: [], pollIntervalSec: 15, targetHost: 'auto' },
  } as const;
  const first = await resolveResearchRoute(options);
  assert.equal(first.hostId, 'devbox');
  assert.equal(first.cwd, '/srv/code/ecom_video_diagnosis');
  await resolveResearchRoute(options);
  assert.equal(configCalls, 1, 'directory discovery is cached');
  now += 60_001;
  await resolveResearchRoute(options);
  assert.equal(configCalls, 2, 'cache expires after 60 seconds');
  assert.equal(directoryCalls, 2);
});

test('model fallback validates host and discovered cwd, and safely uses local on bad JSON, host, path or timeout', async () => {
  const makeHosts = () => ({
    list: () => [{ id: 'devbox', label: 'Devbox', status: 'online' as const }],
    call: async (_id: string, _method: string, path: string) => {
      if (path === '/api/config') return { workdirs: ['/srv/code'] };
      if (path.startsWith('/api/project-directories')) return { directories: [{ name: 'billing', path: '/srv/code/billing' }] };
      throw new Error(`unexpected ${path}`);
    },
  });
  const settings = { enabled: true, phrases: [], pollIntervalSec: 15, targetHost: 'auto', cwd: '/local/default' };
  const context = researchContext({ parent: { ...researchContext().parent!, text: '这段内容没有仓库名' } });
  let prompt = '';
  const valid = await resolveResearchRoute({
    context, settings, hosts: makeHosts(), localAgent: 'fixture', manager: {
      workdirsConfig: () => ({ workdirs: [] }),
      askOnce: async (_agent, text) => { prompt = text; return JSON.stringify({ hostId: 'devbox', cwd: '/srv/code/billing', reason: '群名和内容' }); },
    },
  });
  assert.equal(valid.hostId, 'devbox');
  assert.equal(valid.cwd, '/srv/code/billing');
  assert.match(valid.reason, /群名和内容/);
  assert.match(prompt, /devbox/);
  assert.match(prompt, /\/srv\/code\/billing/);

  for (const output of [
    'not json',
    JSON.stringify({ hostId: 'missing', cwd: null }),
    JSON.stringify({ hostId: 'devbox', cwd: '/not/discovered' }),
  ]) {
    const fallback = await resolveResearchRoute({
      context, settings, hosts: makeHosts(), localAgent: 'fixture', cache: new Map(),
      manager: { workdirsConfig: () => ({ workdirs: [] }), askOnce: async () => output },
    });
    assert.equal(fallback.hostId, 'local');
    assert.equal(fallback.cwd, '/local/default');
  }
  const timeout = await resolveResearchRoute({
    context, settings, hosts: makeHosts(), localAgent: 'fixture', cache: new Map(), modelTimeoutMs: 5,
    manager: { workdirsConfig: () => ({ workdirs: [] }), askOnce: () => new Promise(resolve => setTimeout(() => resolve('{}'), 30)) },
  });
  assert.equal(timeout.hostId, 'local');
});

test('research prompt notes partial image downloads and title stays bounded', () => {
  const context = researchContext({ imageCount: 3, images: [] });
  assert.match(buildResearchPrompt(context, true), /Only 0 of 3 image\(s\)/);
  assert.ok([...researchThreadTitle({ ...context, parent: { ...context.parent!, text: '很'.repeat(100) } })].length <= 40);
});

test('research titles replace bare links, images and repeated trigger words with readable subjects', () => {
  const base = researchContext({ links: [], imageCount: 0 });
  const fromParent = (text: string) => ({ ...base, parent: { ...base.parent!, text }, before: [] });

  const repo = researchThreadTitle(fromParent('https://example.com/owner/repo?token=super-secret&ticket=abc'));
  assert.equal(repo, '[调研] example.com/owner/repo');
  assert.ok(!/super-secret|ticket|abc/.test(repo), 'query and ticket values never enter the title');

  const doc = researchThreadTitle(fromParent('https://docs.example.cn/docx/AbCdEf1234567890?ticket=do-not-show'));
  assert.equal(doc, '[调研] docs.example.cn 文档');
  assert.ok(!doc.includes('AbCdEf1234567890') && !doc.includes('do-not-show'));

  const image = researchThreadTitle({ ...fromParent('[图片]'), imageCount: 1 });
  assert.equal(image, '[调研] 测试群 · 图片');

  const repeatedTrigger = researchThreadTitle(fromParent('我看看'));
  assert.equal(repeatedTrigger, '[调研] 「测试群」消息');

  const caption = researchThreadTitle(fromParent('这个报错怎么解释'));
  assert.equal(caption, '[调研] 这个报错怎么解释');
});

test('direct mention drafts use their own message while bare self triggers still fall back', () => {
  const base = researchContext({ parent: null, before: [], links: [], imageCount: 0 });
  const direct = researchThreadTitle({
    ...base,
    kind: 'mention_draft',
    trigger: { ...base.trigger, text: '<at user_id="ou_bot">bot</at> 请查一下线上报错' },
  });
  assert.equal(direct, '[调研] 请查一下线上报错');

  const directPlaceholder = researchThreadTitle({
    ...base,
    kind: 'mention_draft',
    trigger: { ...base.trigger, text: '@_user_1 帮忙看看这个方案' },
  });
  assert.equal(directPlaceholder, '[调研] 帮忙看看这个方案');

  const bareSelf = researchThreadTitle({ ...base, triggerPhrase: '严肃学习', trigger: { ...base.trigger, text: '严肃学习' } });
  assert.equal(bareSelf, '[调研] 「测试群」消息');

  const selfWithWords = researchThreadTitle({
    ...base,
    triggerPhrase: '我看看',
    trigger: { ...base.trigger, text: '我看看 这个报错' },
  });
  assert.equal(selfWithWords, '[调研] 我看看 这个报错');
});

test('research titles hide high-entropy path ids, recognize document suites and trim Chinese URL punctuation', () => {
  const base = researchContext({ links: [], imageCount: 0 });
  const fromParent = (text: string, links: string[] = []) => ({ ...base, parent: { ...base.parent!, text }, before: [], links });
  const token = 'aB3xY9_-Q2wE7rT1uI0p';
  const article = researchThreadTitle(fromParent(`https://example.com/s/${token}?token=secret`));
  assert.equal(article, '[调研] example.com 文章');
  assert.ok(!article.includes(token) && !article.includes('secret'));

  for (const path of ['sheets', 'base', 'slides', 'minutes']) {
    const doc = researchThreadTitle(fromParent(`https://docs.example.com/${path}/AbCdEf1234567890`));
    assert.equal(doc, '[调研] docs.example.com 文档', path);
    assert.ok(!doc.includes('AbCdEf1234567890'));
  }

  const withBracket = researchThreadTitle(fromParent('https://example.com/owner/repo】', ['https://example.com/owner/repo】']));
  assert.equal(withBracket, '[调研] example.com/owner/repo');
  assert.ok(!withBracket.includes('】'));
});

test('research trigger metadata prefers the matched phrase and records the draft kind and source keys', () => {
  const sourceKeys = { chatId: 'oc_test', topicKey: 'root:om_parent', senderId: '同事' };
  assert.deepEqual(researchContextTrigger(researchContext({ triggerPhrase: '严肃学习' })), {
    phrase: '严肃学习',
    kind: 'self_trigger',
    ...sourceKeys,
  });
  assert.deepEqual(researchContextTrigger(researchContext({ kind: 'mention_draft', trigger: { ...researchContext().trigger, text: '  帮忙查一下  ', senderId: 'ou_colleague' } })), {
    phrase: '帮忙查一下',
    kind: 'mention_draft',
    chatId: 'oc_test',
    topicKey: 'root:om_parent',
    senderId: 'ou_colleague',
  });
  assert.deepEqual(researchContextTrigger(researchContext({ trigger: { ...researchContext().trigger, text: 'x'.repeat(80) } })), {
    phrase: 'x'.repeat(40),
    kind: 'self_trigger',
    ...sourceKeys,
  });
  assert.deepEqual(researchContextTrigger(researchContext({
    kind: 'mention_draft',
    trigger: { ...researchContext().trigger, text: `  ${'请'.repeat(60)}  ` },
  })), {
    phrase: '请'.repeat(40),
    kind: 'mention_draft',
    ...sourceKeys,
  });
  assert.deepEqual(researchContextTrigger(researchContext({
    kind: 'mention_draft',
    trigger: { ...researchContext().trigger, text: '😀'.repeat(45) },
  })), {
    phrase: '😀'.repeat(40),
    kind: 'mention_draft',
    ...sourceKeys,
  });
  assert.equal(researchContextTrigger(researchContext({
    kind: 'mention_draft',
    title: '   ',
    trigger: { ...researchContext().trigger, text: '   ' },
  })), null);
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
