import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.js';
import { PushService, LEGACY_OWNER_SETTINGS_KEY } from '../src/push.js';
import { createHttpServer } from '../src/http.js';
import {
  ConfirmedReplyService,
  defaultConfirmedReplySettings,
  type ConfirmedReplyExec,
  type ConfirmedReplyRecord,
  type ResearchReplySource,
} from '../src/lark/confirmed-reply.js';

const APP = 'app_tc29';
const OWNER = 'owner_tc29';
const OTHER_OWNER = 'other_tc29';
const SOURCE: ResearchReplySource = {
  chatId: 'chat_source',
  chatName: '测试群',
  replyToMessageId: 'message_trigger',
  sourceThreadId: 'thread_topic',
};

const pause = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await pause();
  }
  throw new Error(`timed out: ${label}`);
}

function cardAction(operator: string, value: Record<string, string>, messageId = 'card-1') {
  return {
    event: {
      operator: { open_id: operator },
      context: { open_message_id: messageId, open_chat_id: 'private-chat' },
      action: { value },
    },
  };
}

async function setup(options: { enabled?: boolean; realLocal?: boolean; hosts?: any } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-confirmed-reply-'));
  const store = new Store(dir);
  const manager = {
    subscribe: () => () => undefined,
    topicSupervision: { attachPush: () => undefined, detachPush: () => undefined },
  };
  let executor: ConfirmedReplyExec = async () => ({
    stdout: Buffer.from(JSON.stringify({ ok: true, messageId: 'sent-message' })),
    stderr: '', code: 0,
  });
  let remoteExecutor: ConfirmedReplyExec = async () => ({
    stdout: Buffer.from(JSON.stringify({ ok: true, messageId: 'sent-remote' })),
    stderr: '', code: 0,
  });
  const push = new PushService(store, manager as any, {
    retryMs: 1,
    confirmedReply: {
      hosts: options.hosts,
      ...(options.realLocal ? {} : { localExec: (...args) => executor(...args) }),
      remoteExec: (...args) => remoteExecutor(...args),
    },
  });
  push.putSettings({ enabled: true, transport: 'native', recipient: OWNER, baseUrl: 'https://example.invalid' });
  store.saveHubSetting('push', { ...store.hubSetting('push', {}), appId: APP });
  store.saveHubSetting('push.nativeSecret', (push as any).secretBox.seal('test-secret'));
  const sentCards: any[] = [];
  const updatedCards: any[] = [];
  let botReplies = 0;
  const client = (push as any).ensureNativeClient();
  client.sendMessage = async (_type: string, _recipient: string, _kind: string, content: string, idem: string) => {
    sentCards.push({ content, idem });
    return { messageId: 'card-1', chatId: 'private-chat' };
  };
  client.updateCard = async (messageId: string, content: string) => { updatedCards.push({ messageId, content }); };
  client.replyMessage = async () => { botReplies++; throw new Error('bot fallback must not be used'); };
  if (options.enabled !== false) {
    push.putConfirmedReplySettings({ ...defaultConfirmedReplySettings(), enabled: true, command: 'unit-executor' });
  }

  const server = createHttpServer({ manager: manager as any, push, token: 'test-token', version: 'test', webDir: null });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const api = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/push/confirmed-reply${path}`, {
      method,
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };

  const create = (text = '可以这样回复：已完成核查。') => push.confirmedReplies.create({
    ...SOURCE, appId: APP, threadId: 'research-thread', text,
  })!;
  const valueFor = (row: ConfirmedReplyRecord, action = 'cr_confirm') => ({ a: action, id: row.draft_id, rev: row.text_hash });
  const click = (row: ConfirmedReplyRecord, operator = OWNER, action = 'cr_confirm') =>
    (push as any).handleWsCardAction(cardAction(operator, valueFor(row, action)));

  let closed = false;
  return {
    dir, store, push, service: push.confirmedReplies, sentCards, updatedCards, api, create, click,
    valueFor,
    setExecutor(next: ConfirmedReplyExec) { executor = next; },
    setRemoteExecutor(next: ConfirmedReplyExec) { remoteExecutor = next; },
    get botReplies() { return botReplies; },
    row(id: string) { return store.db.prepare('SELECT * FROM lark_confirmed_replies WHERE draft_id = ?').get(id) as unknown as ConfirmedReplyRecord; },
    async close() {
      if (closed) return;
      closed = true;
      push.dispose();
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('1. disabled by default: no confirmation controls and no draft row; settings validation is strict', async () => {
  const h = await setup({ enabled: false });
  try {
    assert.equal(h.service.settings().enabled, false);
    assert.equal(h.service.settings().timeoutSeconds, 30);
    assert.equal((await h.api('')).status, 200);
    assert.equal((await h.api('', 'PUT', { timeoutSeconds: 4 })).status, 400);
    assert.equal((await h.api('', 'PUT', { unknownField: true })).status, 400);
    h.push.sendResearchBrief('research-off', '[调研]', '结论正文', 'research-thread', null, SOURCE);
    await waitFor(() => h.sentCards.length === 1, 'research card without controls');
    assert.ok(!h.sentCards[0].content.includes('cr_confirm'));
    assert.ok(!h.sentCards[0].content.includes('确认以我身份回原群'));
    assert.equal((h.store.db.prepare('SELECT COUNT(*) AS n FROM lark_confirmed_replies').get() as any).n, 0);
  } finally { await h.close(); }
});

test('2. enabled: research Card 2.0 shows target and full draft and persists source metadata', async () => {
  const h = await setup();
  try {
    const draft = '结论：已经核查。\n第二行：附依据。';
    h.push.sendResearchBrief('research-on', '[调研] 标题', `<think>private process</think>${draft}`, 'research-thread', null, SOURCE);
    await waitFor(() => h.sentCards.length === 1, 'research card with controls');
    const raw = JSON.parse(h.sentCards[0].content);
    assert.equal(raw.schema, '2.0');
    assert.ok(h.sentCards[0].content.includes('测试群'));
    assert.ok(h.sentCards[0].content.includes('结论：已经核查。'));
    assert.ok(h.sentCards[0].content.includes('第二行：附依据。'));
    assert.ok(h.sentCards[0].content.includes('确认以我身份回原群'));
    assert.ok(h.sentCards[0].content.includes('不发送'));
    assert.ok(h.sentCards[0].content.includes('cr_confirm'));
    await waitFor(() => (h.store.db.prepare('SELECT COUNT(*) AS n FROM lark_confirmed_replies').get() as any).n === 1, 'draft row');
    const row = h.store.db.prepare('SELECT * FROM lark_confirmed_replies').get() as unknown as ConfirmedReplyRecord;
    assert.equal(row.status, 'pending');
    assert.equal(row.source_chat_id, SOURCE.chatId);
    assert.equal(row.reply_to_message_id, SOURCE.replyToMessageId);
    assert.equal(row.source_thread_id, SOURCE.sourceThreadId);
    assert.equal(row.draft_text, draft);
    assert.ok(!row.draft_text.includes('private process'));
    await waitFor(() => h.row(row.draft_id).card_message_id === 'card-1', 'card message binding');

    const revised = await h.api(`/${row.draft_id}`, 'PATCH', { text: '改稿后的正文' });
    assert.equal(revised.status, 200);
    assert.equal(revised.body.cardUpdated, true);
    assert.equal(h.row(row.draft_id).draft_text, '改稿后的正文');
    const staleClick = await h.click(row);
    assert.match(staleClick.toast.content, /正文已更新/);
    assert.equal(h.row(row.draft_id).status, 'pending');
    assert.equal(h.service.claim(row.draft_id, APP, row.text_hash), null);
  } finally { await h.close(); }
});

test('3. a non-owner click is rejected before claim or executor, including the legacy second owner', async () => {
  const h = await setup();
  try {
    h.store.saveHubSetting(LEGACY_OWNER_SETTINGS_KEY, { owner: OTHER_OWNER });
    const row = h.create();
    let calls = 0;
    h.setExecutor(async () => { calls++; return { stdout: Buffer.from('{}'), stderr: '', code: 0 }; });
    const response = await h.click(row, OTHER_OWNER);
    assert.match(response.toast.content, /仅绑定主人本人/);
    assert.equal(calls, 0);
    assert.equal(h.row(row.draft_id).status, 'pending');
    assert.equal(h.botReplies, 0);
  } finally { await h.close(); }
});

test('4. concurrent clicks have one SQLite winner and one executor call with one idempotency key', async () => {
  const h = await setup();
  try {
    const row = h.create();
    let calls = 0;
    const inputs: any[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.setExecutor(async (_command, opts) => {
      calls++;
      inputs.push(JSON.parse(opts.input));
      await gate;
      return { stdout: Buffer.from(JSON.stringify({ ok: true, messageId: 'sent-once' })), stderr: '', code: 0 };
    });
    const first = await h.click(row);
    const second = await h.click(row);
    assert.equal(first.toast.type, 'success');
    assert.equal(calls, 1);
    release();
    await h.push.flushConfirmedReplies();
    assert.equal(second.toast.type, 'info');
    assert.equal(calls, 1);
    assert.equal(inputs[0].idempotencyKey, `confirmed-reply:${row.draft_id}`);
    assert.equal(new Set(inputs.map(input => input.idempotencyKey)).size, 1);
    assert.equal(h.row(row.draft_id).status, 'sent');
    await h.click(h.row(row.draft_id));
    assert.equal(calls, 1);
  } finally { await h.close(); }
});

test('5. shell metacharacters and newlines travel as JSON stdin to a real execFile process', async () => {
  const h = await setup({ realLocal: true });
  try {
    const inputPath = join(h.dir, 'stdin.json');
    const envPath = join(h.dir, 'executor-env.json');
    const marker = join(h.dir, 'injected');
    const script = join(h.dir, 'read-stdin.mjs');
    writeFileSync(script, `import { readFileSync, writeFileSync } from 'node:fs';
      const input = readFileSync(0, 'utf8');
      writeFileSync(process.argv[2], input);
      writeFileSync(process.argv[3], JSON.stringify({
        calliToken: process.env.CALLI_TOKEN ?? null,
        rahToken: process.env.RAH_TOKEN ?? null,
        calliSecret: process.env.CALLI_SECRET ?? null,
        hasPath: Boolean(process.env.PATH),
        hasHome: Boolean(process.env.HOME),
      }));
      process.stdout.write(JSON.stringify({ ok: true, messageId: 'sent-stdin' }));`);
    h.push.putConfirmedReplySettings({
      ...h.service.settings(), enabled: true,
      command: `${process.execPath} ${script} ${inputPath} ${envPath}`,
    });
    const malicious = `第一行\n\`touch ${marker}\` $(touch ${marker}); echo unsafe\n\`$(printf unsafe)\``;
    const row = h.create(malicious);
    const claimed = h.service.claim(row.draft_id, APP, row.text_hash)!;
    const secretNames = ['CALLI_TOKEN', 'RAH_TOKEN', 'CALLI_SECRET'] as const;
    const previous = new Map(secretNames.map(name => [name, process.env[name]]));
    for (const name of secretNames) process.env[name] = `must-not-pass-${name}`;
    let result;
    try { result = await h.service.execute(claimed); }
    finally {
      for (const name of secretNames) {
        const value = previous.get(name);
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    assert.equal(result.status, 'sent');
    const executorEnv = JSON.parse(readFileSync(envPath, 'utf8'));
    assert.deepEqual(
      { token: executorEnv.calliToken, rah: executorEnv.rahToken, secret: executorEnv.calliSecret },
      { token: null, rah: null, secret: null },
    );
    assert.equal(executorEnv.hasPath, true);
    assert.equal(executorEnv.hasHome, true);
    const payload = JSON.parse(readFileSync(inputPath, 'utf8'));
    assert.equal(payload.text, malicious);
    assert.equal(payload.chatId, SOURCE.chatId);
    assert.equal(payload.replyToMessageId, SOURCE.replyToMessageId);
    assert.equal(payload.threadId, SOURCE.sourceThreadId);
    assert.equal(existsSync(marker), false);
  } finally { await h.close(); }
});

test('5b. MAXBUFFER after a possible send is uncertain and locked; a second click cannot rerun it', async () => {
  const h = await setup({ realLocal: true });
  try {
    const startsPath = join(h.dir, 'executor-starts.txt');
    const script = join(h.dir, 'max-buffer.mjs');
    writeFileSync(script, `import { writeFileSync } from 'node:fs';
      writeFileSync(process.argv[2], 'start\\n', { flag: 'a' });
      process.stdout.write(JSON.stringify({ ok: true, messageId: 'sent-before-maxbuffer' }));
      process.stdout.write('x'.repeat(1024 * 1024 + 4096));
      setTimeout(() => undefined, 50);`);
    h.push.putConfirmedReplySettings({
      ...h.service.settings(), enabled: true,
      command: `${process.execPath} ${script} ${startsPath}`,
    });
    const row = h.create('maxbuffer must never become retryable');
    await h.click(row);
    await h.push.flushConfirmedReplies();
    const first = h.row(row.draft_id);
    assert.equal(first.status, 'uncertain');
    assert.equal(first.error_code, 'process_error');

    await h.click(first);
    await h.push.flushConfirmedReplies();
    assert.equal(h.row(row.draft_id).status, 'uncertain');
    assert.equal(readFileSync(startsPath, 'utf8').trim().split('\n').length, 1);
    assert.equal(h.botReplies, 0);
  } finally { await h.close(); }
});

test('6. offline and explicit pre-send refusal fail without Bot fallback; the same draft can be retried', async () => {
  let hostStatus: 'online' | 'offline' = 'offline';
  const hosts = {
    list: () => [{ id: 'host-test', label: 'Test host', status: hostStatus }],
    exec: async () => { throw new Error('host exec should not be called while offline'); },
  };
  const h = await setup({ hosts });
  try {
    h.push.putConfirmedReplySettings({ ...h.service.settings(), executor: 'remote', hostId: 'host-test' });
    const row = h.create();
    let remoteCalls = 0;
    const keys: string[] = [];
    h.setRemoteExecutor(async (_command, opts) => {
      remoteCalls++;
      keys.push(JSON.parse(opts.input).idempotencyKey);
      if (remoteCalls === 1) {
        return { stdout: Buffer.from(JSON.stringify({ ok: false, sent: false, code: 'not_logged_in', reason: 'not logged in' })), stderr: 'must not leak', code: 1 };
      }
      return { stdout: Buffer.from(JSON.stringify({ ok: true, messageId: 'sent-after-login' })), stderr: '', code: 0 };
    });

    await h.click(row);
    await h.push.flushConfirmedReplies();
    assert.equal(h.row(row.draft_id).status, 'failed');
    assert.equal(h.row(row.draft_id).error_code, 'offline');
    assert.equal(remoteCalls, 0);

    hostStatus = 'online';
    await h.click(h.row(row.draft_id));
    await h.push.flushConfirmedReplies();
    assert.equal(h.row(row.draft_id).status, 'failed');
    assert.equal(h.row(row.draft_id).error_code, 'not_logged_in');

    await h.click(h.row(row.draft_id));
    await h.push.flushConfirmedReplies();
    assert.equal(h.row(row.draft_id).status, 'sent');
    assert.equal(remoteCalls, 2);
    assert.equal(new Set(keys).size, 1);
    assert.equal(h.sentCards.length, 0, 'no Bot send to the source group');
    assert.equal(h.botReplies, 0, 'no Bot reply fallback');
    assert.ok(h.updatedCards.every(card => !card.content.includes('must not leak')));
  } finally { await h.close(); }
});

test('7. timeout, non-JSON and contradictory ok/sent output become uncertain and lock', async () => {
  const h = await setup();
  try {
    for (const mode of ['timeout', 'non_json', 'contradictory'] as const) {
      const row = h.create(`uncertain-${mode}`);
      let calls = 0;
      h.setExecutor(async () => {
        calls++;
        if (mode === 'timeout') return { stdout: Buffer.alloc(0), stderr: '', code: 1, timedOut: true };
        if (mode === 'contradictory') {
          return { stdout: Buffer.from(JSON.stringify({ ok: true, sent: false, code: 'refused' })), stderr: '', code: 0 };
        }
        return { stdout: Buffer.from('not json at all'), stderr: '/private/path and credentials', code: 0 };
      });
      await h.click(row);
      await h.push.flushConfirmedReplies();
      assert.equal(h.row(row.draft_id).status, 'uncertain');
      assert.equal(h.row(row.draft_id).error_code,
        mode === 'timeout' ? 'timeout' : mode === 'non_json' ? 'non_json' : 'invalid_response');
      await h.click(h.row(row.draft_id));
      await h.push.flushConfirmedReplies();
      assert.equal(calls, 1);
      assert.equal(h.row(row.draft_id).status, 'uncertain');
      assert.ok(h.updatedCards.every(card => !card.content.includes('/private/path')));
    }
  } finally { await h.close(); }
});

test('8. cancel greys the card, HTTP audit is sanitized, and terminal states survive Store restart', async () => {
  const h = await setup();
  let dir = '';
  try {
    const row = h.create('取消这条正文');
    const response = await h.click(row, OWNER, 'cr_cancel');
    assert.equal(response.card.data.header.template, 'grey');
    const cancelledCard = JSON.stringify(response.card.data);
    assert.ok(cancelledCard.includes('已取消回发'));
    assert.ok(cancelledCard.includes('"content":"打开会话"},"type":"default"'), 'terminal status keeps a secondary open-thread button');
    assert.ok(cancelledCard.includes('"default_url":"https://example.invalid/#/thread/research-thread"'));
    assert.equal(h.row(row.draft_id).status, 'cancelled');
    const audit = await h.api('');
    assert.equal(audit.status, 200);
    assert.equal(audit.body.records[0].status, 'cancelled');
    assert.equal('draftText' in audit.body.records[0], false);
    assert.equal('sourceChatId' in audit.body.records[0], false);
    const again = await h.api(`/${row.draft_id}/cancel`, 'POST');
    assert.equal(again.status, 200);
    dir = h.dir;
  } finally { await h.close(); }

  const restartDir = mkdtempSync(join(tmpdir(), 'calli-confirmed-restart-'));
  let store = new Store(restartDir);
  try {
    const service = new ConfirmedReplyService(store);
    const make = (text: string) => service.create({ ...SOURCE, appId: APP, threadId: 'research-thread', text })!;
    const sent = make('sent');
    const sentClaim = service.claim(sent.draft_id, APP)!;
    service.markSent(sent.draft_id, APP, 'sent-id');
    const uncertain = make('uncertain');
    service.claim(uncertain.draft_id, APP);
    service.markUncertain(uncertain.draft_id, APP, 'timeout');
    const cancelled = make('cancelled');
    service.cancel(cancelled.draft_id, APP);
    const sending = make('sending');
    service.claim(sending.draft_id, APP);
    store.close();

    store = new Store(restartDir);
    const reopened = new ConfirmedReplyService(store);
    assert.equal(reopened.get(sent.draft_id, APP)?.status, 'sent');
    assert.equal(reopened.get(uncertain.draft_id, APP)?.status, 'uncertain');
    assert.equal(reopened.get(cancelled.draft_id, APP)?.status, 'cancelled');
    assert.equal(reopened.get(sending.draft_id, APP)?.status, 'uncertain');
    assert.equal(reopened.get(sending.draft_id, APP)?.error_code, 'interrupted');
    for (const id of [sent.draft_id, uncertain.draft_id, cancelled.draft_id, sending.draft_id]) {
      assert.equal(reopened.claim(id, APP), null);
    }
    assert.ok(sentClaim.draft_id);
  } finally {
    store.close();
    rmSync(restartDir, { recursive: true, force: true });
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});
