import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { ClaudeAcpAdapter } from '../src/adapters/claude.js';
import { AttachmentStore } from '../src/attachments.js';
import { createHttpServer } from '../src/http.js';
import { FRAME_DATA, FRAME_CONTROL, headerValue, marshalFrame, unmarshalFrame, type Frame } from '../src/lark/frame.js';
import { PushService, type PushSettings } from '../src/push.js';
import { parseDmMessage } from '../src/lark/policy.js';
import { commandRouteKey, type CommandThreadRule } from '../src/lark/command-threads.js';
import { LarkEvents } from '../src/channels/lark-events.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import { Workdirs } from '../src/workdirs.js';

const APP_ID = 'cli_test_app';
const OTHER_APP_ID = 'cli_other_app';
const OWNER = 'ou_test_owner';
const STRANGER = 'ou_test_stranger';
const CHAT = 'oc_test_dm';
const TOPIC_CHAT = 'oc_test_group';
const pause = (ms = 15) => new Promise<void>(r => setTimeout(r, ms));

async function waitFor(fn: () => boolean | Promise<boolean>, label = 'condition', timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await pause();
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface SentMessage { receiveId: string; msgType: string; content: string; uuid?: string; messageId: string }
interface ReplyRecord { parentId: string; msgType: string; content: string; uuid?: string; inThread: boolean; messageId: string }

/** Local fake Open Platform: REST sends/replies/cards plus the protobuf WebSocket event channel. */
async function startFakeLark() {
  const sent: SentMessage[] = [];
  const replies: ReplyRecord[] = [];
  const patches: Array<{ messageId: string; content: string }> = [];
  const reactions: Array<{ messageId: string; emoji: string }> = [];
  let seq = 1;
  let wsClient: WebSocket | null = null;
  let connectionCount = 0;
  const ackWaiters = new Map<string, (frame: Frame) => void>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return json(200, { code: 0, tenant_access_token: `tok_test_${seq}`, expire: 7200 });
      }
      if (url.pathname === '/open-apis/bot/v3/info') {
        return json(200, { code: 0, data: { bot: { open_id: 'ou_test_bot', app_name: 'Calli Test Bot' } } });
      }
      if (/^\/open-apis\/application\/v7\/applications\/[^/]+\/(config|publish)$/.test(url.pathname)) {
        return json(200, { code: 0, data: url.pathname.endsWith('/publish') ? { version_id: 'v1' } : {} });
      }
      if (url.pathname === '/callback/ws/endpoint') {
        const port = (server.address() as AddressInfo).port;
        return json(200, { code: 0, data: { URL: `ws://127.0.0.1:${port}/ws?service_id=7`, ClientConfig: { PingInterval: 120 } } });
      }
      if (url.pathname === '/open-apis/im/v1/messages' && req.method === 'POST') {
        const body = JSON.parse(raw) as { receive_id: string; msg_type: string; content: string; uuid?: string };
        const messageId = `om_sent_${seq++}`;
        sent.push({ ...body, messageId });
        return json(200, { code: 0, data: { message_id: messageId, chat_id: CHAT } });
      }
      const replyMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(url.pathname);
      if (replyMatch && req.method === 'POST') {
        const body = JSON.parse(raw) as { msg_type: string; content: string; uuid?: string; reply_in_thread?: boolean };
        const messageId = `om_reply_${seq++}`;
        replies.push({
          parentId: decodeURIComponent(replyMatch[1]!), msgType: body.msg_type, content: body.content,
          uuid: body.uuid, inThread: body.reply_in_thread === true, messageId,
        });
        return json(200, { code: 0, data: { message_id: messageId, chat_id: CHAT } });
      }
      const reactMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions$/.exec(url.pathname);
      if (reactMatch && req.method === 'POST') {
        const body = JSON.parse(raw) as { reaction_type?: { emoji_type?: string } };
        reactions.push({ messageId: decodeURIComponent(reactMatch[1]!), emoji: body.reaction_type?.emoji_type ?? '' });
        return json(200, { code: 0, data: { reaction_id: `r_${seq++}` } });
      }
      const patchMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname);
      if (patchMatch && req.method === 'PATCH') {
        const body = JSON.parse(raw) as { content: string };
        patches.push({ messageId: decodeURIComponent(patchMatch[1]!), content: body.content });
        return json(200, { code: 0, data: {} });
      }
      json(404, { code: 404, msg: `unhandled ${req.method} ${url.pathname}` });
    });
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', ws => {
    wsClient = ws;
    connectionCount++;
    ws.on('message', data => {
      const buf = Buffer.isBuffer(data) ? new Uint8Array(data) : new Uint8Array(data as ArrayBuffer);
      const frame = unmarshalFrame(buf);
      if (frame.method === FRAME_CONTROL && headerValue(frame, 'type') === 'ping') {
        ws.send(marshalFrame({ ...frame, headers: [{ key: 'type', value: 'pong' }], payload: Buffer.from(JSON.stringify({ PingInterval: 120 })) }));
        return;
      }
      const messageId = headerValue(frame, 'message_id');
      const waiter = messageId ? ackWaiters.get(messageId) : undefined;
      if (messageId && waiter) { ackWaiters.delete(messageId); waiter(frame); }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const sendFrame = (type: 'event' | 'card', payload: Record<string, unknown>): Promise<Frame> => {
    if (!wsClient || wsClient.readyState !== 1) throw new Error('fake Lark WS is not connected');
    const messageId = `ws_msg_${seq++}`;
    const ack = new Promise<Frame>(resolveAck => ackWaiters.set(messageId, resolveAck));
    const frame: Frame = {
      seqId: BigInt(seq), logId: BigInt(seq), service: 7, method: FRAME_DATA,
      headers: [
        { key: 'type', value: type }, { key: 'message_id', value: messageId },
        { key: 'sum', value: '1' }, { key: 'seq', value: '0' },
      ],
      payloadEncoding: '', payloadType: '', payload: Buffer.from(JSON.stringify(payload), 'utf8'), logIdNew: '',
    };
    wsClient.send(marshalFrame(frame));
    return ack;
  };

  return {
    baseUrl, sent, replies, patches, reactions, sendFrame,
    hasWs: () => Boolean(wsClient && wsClient.readyState === 1),
    get connectionCount() { return connectionCount; },
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>(r => wss.close(() => r()));
      await new Promise<void>(r => server.close(() => r()));
    },
  };
}

type FakeLark = Awaited<ReturnType<typeof startFakeLark>>;

function messageEvent(id: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: OWNER } },
      message: {
        message_id: id, chat_id: CHAT, chat_type: 'p2p', message_type: 'text',
        content: JSON.stringify({ text }), ...extra,
      },
    },
  };
}

function cardAction(messageId: string, value: Record<string, unknown>, formValue?: Record<string, unknown>) {
  return {
    event: {
      operator: { open_id: OWNER },
      context: { open_message_id: messageId, open_chat_id: CHAT },
      action: { value, ...(formValue ? { form_value: formValue } : {}) },
    },
  };
}

function decodeCardAck(frame: Frame): any {
  const outer = JSON.parse(Buffer.from(frame.payload!).toString());
  return JSON.parse(Buffer.from(outer.data, 'base64').toString());
}

function findCallbackValue(value: unknown, action: string): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const child of value) { const found = findCallbackValue(child, action); if (found) return found; }
    return null;
  }
  const row = value as Record<string, unknown>;
  const behaviors = Array.isArray(row.behaviors) ? row.behaviors : [];
  for (const behavior of behaviors) {
    const v = (behavior as Record<string, unknown>).value;
    if (v && typeof v === 'object' && (v as Record<string, unknown>).a === action) return v as Record<string, unknown>;
  }
  for (const child of Object.values(row)) { const found = findCallbackValue(child, action); if (found) return found; }
  return null;
}

interface TurnCall { threadId: string; text: string; input: Record<string, any>; turnId: string }

/** Deterministic turn lifecycle: startTurn emits started/delta/done instead of running a model. */
function installFakeTurns(manager: ThreadManager): TurnCall[] {
  const calls: TurnCall[] = [];
  (manager as any).startTurn = async (threadId: string, input: Record<string, any>) => {
    const turnId = `turn_fake_${calls.length + 1}`;
    const text = String(input.text ?? '');
    calls.push({ threadId, text, input, turnId });
    queueMicrotask(() => {
      const emit = (type: string, data: Record<string, unknown>) => (manager as any).emitThreadEvent(threadId, turnId, type, data);
      emit('turn.started', { text, ...(input.originRef ? { originRef: input.originRef } : {}) });
      emit('message.delta', { text: `answer:${text.slice(0, 80)}` });
      emit('turn.done', {});
    });
    return { turnId };
  };
  return calls;
}

async function setupHarness(options: {
  profiles?: unknown;
  fakeTurns?: boolean;
  now?: () => number;
  reuse?: { dir: string; profilePath: string; lark: FakeLark };
} = {}) {
  const dir = options.reuse?.dir ?? mkdtempSync(join(tmpdir(), 'calli-lark-unified-'));
  const profilePath = options.reuse?.profilePath ?? join(dir, 'lark-profiles.json');
  const profiles = options.profiles ?? {
    apps: [
      { appId: APP_ID, brand: 'lark', appSecret: { source: 'keychain', id: 'secret-ref-default' }, users: [{ userOpenId: OWNER }] },
      { name: 'calli', appId: APP_ID, brand: 'lark', appSecret: { source: 'keychain', id: 'secret-ref-calli' } },
    ],
  };
  if (!options.reuse) writeFileSync(profilePath, JSON.stringify(profiles));
  const lark = options.reuse?.lark ?? await startFakeLark();
  const store = new Store(dir);
  const adapters = new Map([['claude', new ClaudeAcpAdapter([process.execPath, resolve('test/fixtures/fake-acp.mjs')])]]);
  const manager = new ThreadManager(store, adapters, new Workdirs([dir], join(dir, 'dirs')), new AttachmentStore(dir));
  const push = new PushService(store, manager, {
    accountsHost: lark.baseUrl, consoleUrl: lark.baseUrl, timeoutMs: 3000, retryMs: 5,
    wsMinBackoffMs: 25, registerPollMs: 20, nudgeSweepMs: 60_000, larkConfigPath: profilePath,
    ...(options.now ? { now: options.now } : {}),
  });
  const wsGeneration = lark.connectionCount;
  push.start();
  if (!options.reuse) {
    await push.saveCredentials({ appId: APP_ID, appSecret: 'sec_test_value', domain: lark.baseUrl });
    push.putSettings({ recipient: OWNER, baseUrl: 'https://calli.example', done: 'always', doneDelaySeconds: 0, longTurnSeconds: 0 });
  }
  await waitFor(() => lark.connectionCount > wsGeneration && lark.hasWs(), 'native WS');
  const defaultId = store.larkDefaultThread(APP_ID);
  const main = options.reuse
    ? store.getThread(defaultId ?? '')
    : await manager.createThread({ agent: 'claude', cwd: dir, title: 'Main test conversation' });
  if (!main) throw new Error('default main thread missing after restart');
  if (!options.reuse) store.saveLarkDefaultThread(APP_ID, main.id);
  (manager.personal.router as any).ensureThread = async () => main.id;
  const calls = options.fakeTurns === false ? [] : installFakeTurns(manager);

  let stopped = false;
  let closed = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try {
      push.dispose();
      await manager.shutdown();
    } finally {
      store.close();
    }
  };
  return {
    dir, profilePath, store, manager, push, lark, calls, main,
    appId: APP_ID,
    settings(): PushSettings { return push.getSettings() as unknown as PushSettings; },
    async send(id: string, text: string, extra: Record<string, unknown> = {}) {
      await lark.sendFrame('event', messageEvent(id, text, extra));
    },
    async waitReply(parentId: string, count = 1) {
      await waitFor(() => lark.replies.filter(r => r.parentId === parentId).length >= count, `reply to ${parentId}`);
      return lark.replies.filter(r => r.parentId === parentId);
    },
    resetBudget() { (push as any).hourly = []; },
    stop,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await stop();
      } finally {
        try { await lark.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
      }
    },
  };
}

type Harness = Awaited<ReturnType<typeof setupHarness>>;

async function produceSentCard(h: Harness, produce: () => void | Promise<void>): Promise<SentMessage> {
  const before = h.lark.sent.length;
  h.resetBudget();
  await produce();
  await waitFor(() => h.lark.sent.length > before, 'one outbound card');
  const sent = h.lark.sent[before]!;
  await waitFor(() => h.store.larkLinkInfo(sent.messageId, APP_ID) !== null, 'persisted card link');
  return sent;
}

async function produceDone(h: Harness, threadId: string, key: string, answer: string): Promise<SentMessage> {
  return produceSentCard(h, async () => {
    const settings = (h.push as any).settings();
    await (h.push as any).deliverAgentDoneNative({
      threadId, threadTitle: 'Main test conversation', agent: 'claude', durationMs: 1000,
      answer, openUrl: '', atMs: Date.now(),
    }, key, settings);
  });
}

test('1. three unreferenced private messages reuse the default main thread and reply under each original', async () => {
  const h = await setupHarness();
  try {
    for (let i = 1; i <= 3; i++) {
      const id = `om_main_${i}`;
      const before = h.calls.length;
      await h.send(id, `main message ${i}`);
      await waitFor(() => h.calls.length === before + 1, `turn ${i}`);
      const replies = await h.waitReply(id);
      assert.equal(replies.length, 1);
      assert.equal(replies[0]!.msgType, 'interactive');
      assert.equal(replies[0]!.inThread, false);
      assert.ok(replies[0]!.content.includes(`answer:main message ${i}`));
      assert.equal(h.calls.at(-1)!.threadId, h.main.id);
      assert.equal(h.calls.at(-1)!.input.queue, true);
    }
    assert.equal(h.store.listThreads().length, 1);
    assert.equal(h.store.larkThreadOf('om_main_2', APP_ID), h.main.id);
  } finally { await h.close(); }
});

test('7. a Lark turn emits exactly one result reply even with done=off, read state and quiet hours', async () => {
  const h = await setupHarness();
  try {
    h.push.putSettings({
      done: 'off', waiting: false, failure: false, notice: false, scheduled: false,
      quietHours: { enabled: true, start: '00:00', end: '23:59', timeZone: 'Asia/Shanghai' },
    });
    h.store.updateThread(h.main.id, { unread: false });
    const sentBefore = h.lark.sent.length;
    const id = 'om_single_result';
    await h.send(id, 'answer me once');
    const replies = await h.waitReply(id);
    await pause(120);
    assert.equal(replies.length, 1);
    assert.equal(h.lark.replies.filter(r => r.parentId === id).length, 1);
    assert.equal(h.lark.sent.length, sentBefore, 'ordinary push must not add a completion card');
    assert.equal(h.calls.length, 1);
  } finally { await h.close(); }
});

test('10. profile discovery hides secrets; /new and /main bypass quoted cards; approval and question callbacks grey in place', async () => {
  const h = await setupHarness();
  const server = createHttpServer({ manager: h.manager, push: h.push, token: 'tok_test', version: 'test', webDir: null });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const response = await fetch(`${base}/api/push/lark-profiles`, { headers: { Authorization: 'Bearer tok_test' } });
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.profiles.length, 2);
    for (const profile of body.profiles) {
      assert.deepEqual(Object.keys(profile).sort(), profile.name === 'calli'
        ? ['appId', 'brand', 'hasSecret', 'isDefault', 'name']
        : ['appId', 'brand', 'hasSecret', 'isDefault', 'name', 'userOpenId']);
      assert.equal(profile.hasSecret, true);
    }
    const serialized = JSON.stringify(body);
    assert.ok(!serialized.includes('appSecret'));
    assert.ok(!serialized.includes('secret-ref'));
    assert.ok(!serialized.includes('sec_test_value'));

    // /new ignores a quoted old card, strips the command and starts a fresh thread.
    const newBefore = h.calls.length;
    await h.send('om_slash_new', '/new fresh task', { parent_id: 'om_old_card', root_id: 'om_old_root' });
    await waitFor(() => h.calls.length === newBefore + 1, '/new turn');
    const newCall = h.calls.at(-1)!;
    assert.notEqual(newCall.threadId, h.main.id);
    assert.equal(newCall.text, 'fresh task');
    await h.waitReply('om_slash_new');

    // /main also bypasses the quote and explicitly targets the durable main conversation.
    const mainBefore = h.calls.length;
    await h.send('om_slash_main', '/main back home', { parent_id: 'om_old_card' });
    await waitFor(() => h.calls.length === mainBefore + 1, '/main turn');
    assert.equal(h.calls.at(-1)!.threadId, h.main.id);
    assert.equal(h.calls.at(-1)!.text, 'back home');
    await h.waitReply('om_slash_main');

    // Approval callback: the real resolver is stubbed here; PushService still owns validation,
    // open-card removal and the inline grey Card 2.0 response.
    h.resetBudget();
    const approvalSeq = 9001;
    (h.push as any).enqueueInteraction('approval', h.main.id, {
      seq: approvalSeq, turnId: 'turn_approval', data: {
        title: 'npm install fixture',
        options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }],
        toolCall: {},
      },
    }, 'approval_req_test');
    await waitFor(() => h.lark.sent.some(m => m.content.includes('npm install fixture')), 'approval card');
    const approvalMsg = h.lark.sent.find(m => m.content.includes('npm install fixture'))!;
    const approvalCard = JSON.parse(approvalMsg.content);
    const approvalValue = findCallbackValue(approvalCard, 'ap')!;
    let resolvedId = '';
    (h.manager as any).resolveApproval = (id: string) => { resolvedId = id; return true; };
    const approvalAck = decodeCardAck(await h.lark.sendFrame('card', cardAction(approvalMsg.messageId, approvalValue)));
    assert.equal(approvalAck.toast.type, 'success');
    assert.equal(approvalAck.card.data.header.template, 'grey');
    assert.equal(resolvedId, 'approval_req_test');

    // Question form callback with form_value answers the pending input and returns grey.
    const inputPromise = h.manager.inputs.request(h.main.id, 'turn_form', {
      title: 'Choose database', kind: 'question',
      questions: [{ id: 'db', question: 'Which database?', options: [{ value: 'sqlite', label: 'SQLite' }, { value: 'pg', label: 'PostgreSQL' }] }],
    });
    await waitFor(() => h.lark.sent.some(m => m.content.includes('Which database?')), 'question card');
    const questionMsg = h.lark.sent.find(m => m.content.includes('Which database?'))!;
    const formValue = { a: 'in', id: h.manager.pendingInputs(h.main.id)[0]!.inputId, form: '1' };
    const questionAck = decodeCardAck(await h.lark.sendFrame('card', cardAction(questionMsg.messageId, formValue, { q0: 'sqlite', t0: '' })));
    assert.equal(questionAck.toast.type, 'success');
    assert.equal(questionAck.card.data.header.template, 'grey');
    const answer = await inputPromise;
    assert.deepEqual({ ...answer.answers }, { db: ['sqlite'] });
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    await h.close();
  }
});

test('2. done/failure/scheduled/notification/decision/research/approval/question cards all persist exact-thread routes', async () => {
  const h = await setupHarness();
  try {
    const tid = h.main.id;
    const cards: Array<{ kind: string; messageId: string }> = [];

    cards.push({ kind: 'done', messageId: (await produceDone(h, tid, 'map-done', 'done answer')).messageId });
    cards.push({
      kind: 'failure', messageId: (await produceSentCard(h, () => {
        (h.push as any).enqueue('failure', tid, 'map-failure', undefined, undefined, 'fixture failure');
      })).messageId,
    });
    cards.push({
      kind: 'scheduled', messageId: (await produceSentCard(h, () => {
        (h.push as any).enqueue('scheduled', tid, 'map-scheduled');
      })).messageId,
    });
    cards.push({
      kind: 'notification', messageId: (await produceSentCard(h, () => {
        (h.push as any).enqueue('notice', tid, 'map-notice', 'fixture notification');
      })).messageId,
    });
    cards.push({
      kind: 'decision', messageId: (await produceSentCard(h, () => {
        h.push.sendDecisionBrief('map-decision', 'Decision title', 'Decision body', tid);
      })).messageId,
    });
    cards.push({
      kind: 'research', messageId: (await produceSentCard(h, () => {
        h.push.sendResearchBrief('map-research', 'Research title', 'Research body', tid);
      })).messageId,
    });
    cards.push({
      kind: 'approval', messageId: (await produceSentCard(h, () => {
        (h.push as any).enqueueInteraction('approval', tid, {
          seq: 9101, turnId: 'map-turn-approval',
          data: { title: 'Map approval', options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }], toolCall: {} },
        }, 'map-approval');
      })).messageId,
    });
    cards.push({
      kind: 'question', messageId: (await produceSentCard(h, () => {
        (h.push as any).enqueueInteraction('question', tid, {
          seq: 9102, turnId: 'map-turn-question',
          data: { id: 'map-question', title: 'Map question', kind: 'question', questions: [] },
        }, 'map-question');
      })).messageId,
    });

    assert.equal(cards.length, 8);
    for (const card of cards) {
      assert.equal(h.store.larkThreadOf(card.messageId, APP_ID), tid, `${card.kind} link`);
      const inbound = `om_reply_${card.kind}`;
      const before = h.calls.length;
      await h.send(inbound, `continue from ${card.kind}`, { parent_id: card.messageId });
      await waitFor(() => h.calls.length === before + 1, `${card.kind} continuation`);
      assert.equal(h.calls.at(-1)!.threadId, tid, `${card.kind} exact thread`);
      const replies = await h.waitReply(inbound);
      assert.equal(replies.length, 1);
      assert.equal(replies[0]!.parentId, inbound);
    }
  } finally { await h.close(); }
});

test('3. card mappings survive Store + PushService restart and still route to the exact thread', async () => {
  const h = await setupHarness();
  const card = await produceDone(h, h.main.id, 'restart-done', 'persist me');
  try {
    await h.stop();
    const h2 = await setupHarness({ reuse: { dir: h.dir, profilePath: h.profilePath, lark: h.lark } });
    try {
      assert.equal(h2.store.larkThreadOf(card.messageId, APP_ID), h2.main.id);
      const inbound = 'om_after_restart';
      await h2.send(inbound, 'continue after restart', { parent_id: card.messageId });
      await waitFor(() => h2.calls.length === 1, 'restored continuation');
      assert.equal(h2.calls[0]!.threadId, h2.main.id);
      const replies = await h2.waitReply(inbound);
      assert.equal(replies.length, 1);
      assert.equal(replies[0]!.parentId, inbound);
    } finally { await h2.close(); }
  } catch (err) {
    await h.lark.close();
    rmSync(h.dir, { recursive: true, force: true });
    throw err;
  }
});

test('4. parent_id misses fall back to root_id, while a mapped parent wins over root', async () => {
  const h = await setupHarness();
  try {
    const other = await h.manager.createThread({ agent: 'claude', cwd: h.dir, title: 'Parent target' });
    h.store.larkLink('om_root_mapped', null, h.main.id, { appId: APP_ID });
    h.store.larkLink('om_parent_mapped', null, other.id, { appId: APP_ID });

    const fallbackId = 'om_root_fallback';
    await h.send(fallbackId, 'root fallback', { parent_id: 'om_parent_unmapped', root_id: 'om_root_mapped' });
    await waitFor(() => h.calls.length === 1, 'root fallback turn');
    assert.equal(h.calls[0]!.threadId, h.main.id);
    await h.waitReply(fallbackId);

    const priorityId = 'om_parent_priority';
    await h.send(priorityId, 'parent priority', { parent_id: 'om_parent_mapped', root_id: 'om_root_mapped' });
    await waitFor(() => h.calls.length === 2, 'parent priority turn');
    assert.equal(h.calls[1]!.threadId, other.id);
    await h.waitReply(priorityId);
  } finally { await h.close(); }
});

test('5. running queues; archived offers resume and replays the message; deleted never reroutes', async () => {
  const h = await setupHarness();
  try {
    const tid = h.main.id;
    h.store.larkLink('om_running_card', null, tid, { appId: APP_ID });
    h.store.updateThread(tid, { status: 'running' });
    (h.manager as any).startTurn = async (threadId: string, input: Record<string, any>) => {
      const turnId = `turn_manual_${h.calls.length + 1}`;
      h.calls.push({ threadId, text: String(input.text ?? ''), input, turnId });
      return { queued: true, id: `queue_${h.calls.length}` };
    };

    await h.send('om_running_reply', 'queued please', { parent_id: 'om_running_card' });
    await waitFor(() => h.calls.length === 1, 'running queue call');
    assert.equal(h.calls[0]!.input.queue, true);
    await waitFor(() => h.lark.reactions.some(r => r.messageId === 'om_running_reply' && r.emoji === 'OnIt'), 'OnIt reaction');
    (h.manager as any).emitThreadEvent(tid, 'turn_manual_1', 'turn.started', { text: 'queued please', originRef: 'om_running_reply' });
    (h.manager as any).emitThreadEvent(tid, 'turn_manual_1', 'message.delta', { text: 'queued answer' });
    (h.manager as any).emitThreadEvent(tid, 'turn_manual_1', 'turn.done', {});
    const runningReplies = await h.waitReply('om_running_reply');
    assert.equal(runningReplies.length, 1);

    const archived = await h.manager.createThread({ agent: 'claude', cwd: h.dir, title: 'Archived target' });
    await h.manager.updateThread(archived.id, { archived: true });
    h.store.larkLink('om_archived_card', null, archived.id, { appId: APP_ID });
    const callsBeforeArchive = h.calls.length;
    await h.send('om_archived_reply', 'restore and run this', { parent_id: 'om_archived_card' });
    const archiveNotice = (await h.waitReply('om_archived_reply'))[0]!;
    const archiveCard = JSON.parse(archiveNotice.content);
    const resumeValue = findCallbackValue(archiveCard, 'resume');
    assert.ok(resumeValue);
    assert.equal(resumeValue!.id, archived.id);
    assert.equal(resumeValue!.mid, 'om_archived_reply');
    assert.equal(h.calls.length, callsBeforeArchive, 'archived message must not start a turn');
    assert.ok(h.store.larkPending('om_archived_reply', APP_ID));

    const resumeAck = decodeCardAck(await h.lark.sendFrame('card', cardAction(archiveNotice.messageId, resumeValue!)));
    assert.equal(resumeAck.toast.type, 'success');
    await waitFor(() => h.calls.length === callsBeforeArchive + 1, 'resumed message turn');
    assert.equal(h.calls.at(-1)!.threadId, archived.id);
    assert.equal(h.calls.at(-1)!.text, 'restore and run this');
    assert.equal(h.store.getThread(archived.id)!.archivedAt, null);
    assert.equal(h.store.larkPending('om_archived_reply', APP_ID)!.status, 'done');
    (h.manager as any).emitThreadEvent(archived.id, h.calls.at(-1)!.turnId, 'turn.started', { text: 'restore and run this', originRef: 'om_archived_reply' });
    (h.manager as any).emitThreadEvent(archived.id, h.calls.at(-1)!.turnId, 'message.delta', { text: 'resumed answer' });
    (h.manager as any).emitThreadEvent(archived.id, h.calls.at(-1)!.turnId, 'turn.done', {});
    assert.equal((await h.waitReply('om_archived_reply', 2)).length, 2);

    const deleted = await h.manager.createThread({ agent: 'claude', cwd: h.dir, title: 'Deleted target' });
    h.store.larkLink('om_deleted_card', null, deleted.id, { appId: APP_ID });
    h.store.deleteThread(deleted.id);
    const callsBeforeDeleted = h.calls.length;
    await h.send('om_deleted_reply', 'where did it go', { parent_id: 'om_deleted_card' });
    const deletedNotice = (await h.waitReply('om_deleted_reply'))[0]!;
    assert.ok(deletedNotice.content.includes('已删除'));
    assert.equal(h.calls.length, callsBeforeDeleted, 'deleted thread must not fall through to main');
  } finally { await h.close(); }
});

test('6. a digest upgrade persists multi and restart still refuses to route its replies to the first thread', async () => {
  const h = await setupHarness();
  const first = await produceDone(h, h.main.id, 'digest-entry-1', 'first task');
  const secondThread = await h.manager.createThread({ agent: 'claude', cwd: h.dir, title: 'Second digest task' });
  h.resetBudget();
  const settings = (h.push as any).settings();
  await (h.push as any).deliverAgentDoneNative({
    threadId: secondThread.id, threadTitle: 'Second digest task', agent: 'claude', durationMs: 2000,
    answer: 'second answer', openUrl: '', atMs: Date.now(),
  }, 'digest-entry-2', settings);
  await waitFor(() => h.lark.patches.some(p => p.messageId === first.messageId && p.content.includes('后台任务完成汇总')), 'digest patch');
  assert.equal(h.store.larkLinkInfo(first.messageId, APP_ID)!.kind, 'multi');
  assert.equal(h.store.larkThreadOf(first.messageId, APP_ID), null);

  try {
    await h.stop();
    const h2 = await setupHarness({ reuse: { dir: h.dir, profilePath: h.profilePath, lark: h.lark } });
    try {
      const before = h2.calls.length;
      await h2.send('om_digest_reply', 'continue digest', { parent_id: first.messageId });
      const notice = (await h2.waitReply('om_digest_reply'))[0]!;
      assert.ok(notice.content.includes('汇总卡'));
      assert.equal(h2.calls.length, before);
    } finally { await h2.close(); }
  } catch (err) {
    await h.lark.close();
    rmSync(h.dir, { recursive: true, force: true });
    throw err;
  }
});

test('8. group topic bindings continue across restart and always reply with reply_in_thread', async () => {
  const h = await setupHarness();
  const topicThread = await h.manager.createThread({ agent: 'claude', cwd: h.dir, title: 'Group topic target' });
  h.store.larkLink('om_topic_card', null, topicThread.id, { appId: APP_ID });
  const topicExtra = { chat_id: TOPIC_CHAT, chat_type: 'group', thread_id: 'om_topic_key' };
  try {
    await h.send('om_topic_user_1', 'first topic message', { ...topicExtra, parent_id: 'om_topic_card' });
    await waitFor(() => h.calls.length === 1, 'topic first turn');
    assert.equal(h.calls[0]!.threadId, topicThread.id);
    assert.equal((await h.waitReply('om_topic_user_1'))[0]!.inThread, true);

    await h.send('om_topic_user_2', 'second topic message', topicExtra);
    await waitFor(() => h.calls.length === 2, 'topic second turn');
    assert.equal(h.calls[1]!.threadId, topicThread.id);
    assert.equal((await h.waitReply('om_topic_user_2'))[0]!.inThread, true);
    assert.equal(h.store.larkTopicThread(APP_ID, TOPIC_CHAT, 'om_topic_key'), topicThread.id);

    await h.stop();
    const h2 = await setupHarness({ reuse: { dir: h.dir, profilePath: h.profilePath, lark: h.lark } });
    try {
      await h2.send('om_topic_user_3', 'after restart topic message', topicExtra);
      await waitFor(() => h2.calls.length === 1, 'topic after restart');
      assert.equal(h2.calls[0]!.threadId, topicThread.id);
      assert.equal((await h2.waitReply('om_topic_user_3'))[0]!.inThread, true);
    } finally { await h2.close(); }
  } catch (err) {
    await h.lark.close();
    rmSync(h.dir, { recursive: true, force: true });
    throw err;
  }
});

test('9. same app makes default-profile lark-events yield; different apps stay independent', async () => {
  const h = await setupHarness();
  const channel = {
    settings: () => ({ enabled: true, events: ['im.message.receive_v1', 'task.task.update_user_access_v2'] }),
    onSettingsChanged: () => () => {},
    setRealtime: () => {},
  };
  const events = new LarkEvents(channel as any, {
    shouldSkipEvent: key => key === 'im.message.receive_v1' && h.push.managesCliProfile('default'),
  });
  (events as any).connect = async () => {};

  try {
    assert.equal(h.push.isNativeEventConsumer(), true);
    assert.equal(h.push.handlesAppId(APP_ID), true);
    assert.equal(h.push.handlesAppId(OTHER_APP_ID), false);

    events.start();
    assert.deepEqual((events as any).consumers.map((c: any) => c.key), ['task.task.update_user_access_v2']);

    // A different app is not suppressed.
    const differentProfiles = { apps: [{ appId: OTHER_APP_ID, brand: 'lark', appSecret: { source: 'keychain', id: 'secret-other' } }] };
    writeFileSync(h.profilePath, JSON.stringify(differentProfiles));
    events.refresh();
    assert.deepEqual(
      (events as any).consumers.map((c: any) => c.key).sort(),
      ['im.message.receive_v1', 'task.task.update_user_access_v2'],
    );

    // Restoring the same app re-applies the single-consumer guard.
    writeFileSync(h.profilePath, JSON.stringify({
      apps: [{ appId: APP_ID, brand: 'lark', appSecret: { source: 'keychain', id: 'secret-default' } }],
    }));
    events.refresh();
    assert.deepEqual((events as any).consumers.map((c: any) => c.key), ['task.task.update_user_access_v2']);
  } finally {
    await events.dispose();
    await h.close();
  }
});

test('11. link mappings are app-scoped and capped at 500 newest rows per app', () => {
  const dir = mkdtempSync(join(tmpdir(), 'calli-lark-links-'));
  const store = new Store(dir);
  try {
    store.larkLink('om_scope', null, 'thread_a', { appId: APP_ID });
    assert.equal(store.larkThreadOf('om_scope', APP_ID), 'thread_a');
    assert.equal(store.larkThreadOf('om_scope', OTHER_APP_ID), null);
    assert.equal(store.larkLinkInfo('om_scope', OTHER_APP_ID), null);
    store.saveLarkDefaultThread(APP_ID, 'thread_a');
    assert.equal(store.larkDefaultThread(OTHER_APP_ID), null);

    for (let i = 0; i < 505; i++) {
      store.larkLink(`om_cap_${i}`, null, 'thread_cap', { appId: APP_ID });
    }
    assert.equal(store.larkThreadOf('om_cap_0', APP_ID), null);
    assert.equal(store.larkThreadOf('om_cap_4', APP_ID), null);
    assert.equal(store.larkThreadOf('om_cap_5', APP_ID), 'thread_cap');
    assert.equal(store.larkThreadOf('om_cap_504', APP_ID), 'thread_cap');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('12. chat_type fails closed for missing or unknown values', () => {
  const payload = (chatType?: string) => ({
    header: { event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: OWNER } },
      message: {
        message_id: 'om_chat_type', chat_id: CHAT, message_type: 'text',
        content: JSON.stringify({ text: 'hello' }), ...(chatType === undefined ? {} : { chat_type: chatType }),
      },
    },
  });
  assert.equal(parseDmMessage(payload('p2p'))?.chatType, 'p2p');
  assert.equal(parseDmMessage(payload('group'))?.chatType, 'group');
  assert.equal(parseDmMessage(payload(undefined)), null);
  assert.equal(parseDmMessage(payload('unknown')), null);
});

test('13. same-text web queue cannot claim the Lark route; only B gets its own answer', async () => {
  const h = await setupHarness({ fakeTurns: false });
  try {
    const tid = h.main.id;
    h.push.putSettings({ done: 'off', waiting: false, failure: false, notice: false, scheduled: false });
    h.store.larkLink('om_queue_same_card', null, tid, { appId: APP_ID });
    const starts: Array<{ turnId: string; originRef: string; bound: boolean }> = [];
    h.manager.subscribe(ev => {
      if (ev.type === 'turn.started' && ev.turnId) {
        starts.push({
          turnId: ev.turnId,
          originRef: String(ev.data.originRef ?? ''),
          bound: Boolean((h.push as any).turnRoutes.has(ev.turnId)),
        });
      }
    });

    await h.manager.startTurn(tid, { text: 'approve first' });
    await waitFor(() => h.manager.pendingApprovals(tid).length === 1, 'initial approval');
    const webA = await h.manager.startTurn(tid, { text: '继续', human: true, queue: true });
    assert.equal('queued' in webA, true);
    await h.send('om_lark_same_text', '继续', { parent_id: 'om_queue_same_card' });
    await waitFor(() => h.manager.threadView(tid).queued.length === 2, 'web A and Lark B queued');

    const approval = h.manager.pendingApprovals(tid)[0]!;
    assert.equal(h.manager.resolveApproval(approval.approvalId, { optionId: approval.options[0]!.optionId }), true);
    await waitFor(() => starts.length >= 3, 'T, web A and Lark B started', 15_000);

    const webStart = starts[1]!;
    const larkStart = starts[2]!;
    assert.equal(webStart.originRef, '');
    assert.equal(webStart.bound, false, 'web A must not claim B by matching text');
    assert.equal(larkStart.originRef, 'om_lark_same_text');
    assert.equal(larkStart.bound, true);

    const replies = await h.waitReply('om_lark_same_text');
    assert.equal(replies.length, 1);
    await pause(200);
    assert.equal(h.lark.replies.length, 1, 'web A produced no Lark receipt');
    assert.equal(h.lark.replies[0]!.parentId, 'om_lark_same_text');
  } finally { await h.close(); }
});

test('14. concurrent resume callbacks atomically claim one pending message; done is idempotent', async () => {
  const h = await setupHarness();
  let releaseStart: (() => void) | null = null;
  const gate = new Promise<void>(resolve => { releaseStart = resolve; });
  let launches = 0;
  try {
    const archived = await h.manager.createThread({ agent: 'claude', cwd: h.dir, title: 'Concurrent resume' });
    await h.manager.updateThread(archived.id, { archived: true });
    h.store.larkLink('om_concurrent_card', null, archived.id, { appId: APP_ID });
    await h.send('om_concurrent_user', 'run exactly once', { parent_id: 'om_concurrent_card' });
    const notice = (await h.waitReply('om_concurrent_user'))[0]!;
    const resumeValue = findCallbackValue(JSON.parse(notice.content), 'resume')!;
    assert.ok(resumeValue);

    (h.manager as any).startTurn = async (threadId: string) => {
      launches++;
      assert.equal(threadId, archived.id);
      await gate;
      return { turnId: `turn_resume_${launches}` };
    };
    const action = cardAction(notice.messageId, resumeValue);
    const [first, second] = await Promise.all([
      (h.push as any).handleWsCardAction(action),
      (h.push as any).handleWsCardAction(action),
    ]);
    assert.equal([first, second].filter(r => r.toast.type === 'success').length, 1);
    assert.equal(launches, 1);
    const during = await (h.push as any).handleWsCardAction(action);
    assert.equal(during.toast.type, 'info');
    assert.equal(launches, 1);

    releaseStart!();
    await waitFor(() => h.store.larkPending('om_concurrent_user', APP_ID)?.status === 'done', 'pending done');
    const after = await (h.push as any).handleWsCardAction(action);
    assert.equal(after.toast.type, 'info');
    assert.equal(launches, 1);
  } finally {
    releaseStart?.();
    await h.close();
  }
});

test('15. pending resume survives restart and a stale claimed state is retried once', async () => {
  const h = await setupHarness();
  const archived = await h.manager.createThread({ agent: 'claude', cwd: h.dir, title: 'Restart resume' });
  await h.manager.updateThread(archived.id, { archived: true });
  h.store.larkLink('om_restart_resume_card', null, archived.id, { appId: APP_ID });
  await h.send('om_restart_resume_user', 'resume after restart', { parent_id: 'om_restart_resume_card' });
  const notice = (await h.waitReply('om_restart_resume_user'))[0]!;
  const resumeValue = findCallbackValue(JSON.parse(notice.content), 'resume')!;
  // Simulate a process dying after claiming but before launching the turn.
  assert.equal(h.store.claimLarkPending('om_restart_resume_user', APP_ID).outcome, 'claimed');

  try {
    await h.stop();
    const h2 = await setupHarness({ reuse: { dir: h.dir, profilePath: h.profilePath, lark: h.lark } });
    try {
      const ack = decodeCardAck(await h2.lark.sendFrame('card', cardAction(notice.messageId, resumeValue)));
      assert.equal(ack.toast.type, 'success');
      await waitFor(() => h2.calls.length === 1, 'one launch after restart');
      assert.equal(h2.calls[0]!.threadId, archived.id);
      await waitFor(() => h2.store.larkPending('om_restart_resume_user', APP_ID)?.status === 'done', 'done after restart');

      const before = h2.calls.length;
      await h2.lark.sendFrame('card', cardAction(notice.messageId, resumeValue));
      await pause(100);
      assert.equal(h2.calls.length, before);
    } finally { await h2.close(); }
  } catch (err) {
    await h.lark.close();
    rmSync(h.dir, { recursive: true, force: true });
    throw err;
  }
});

test('16. start errors never expose raw details; deleted group topics are unbound', async () => {
  const h = await setupHarness();
  try {
    h.store.saveLarkPending({
      messageId: 'om_pending_ttl', appId: APP_ID, chatId: CHAT, threadId: h.main.id,
      senderOpenId: OWNER, text: 'expire me', replyInThread: false,
    });
    h.store.pruneLarkPending(Date.now() + 8 * 86_400_000);
    assert.equal(h.store.larkPending('om_pending_ttl', APP_ID), null);

    h.store.larkLink('om_secret_error_card', null, h.main.id, { appId: APP_ID });
    (h.manager as any).startTurn = async () => { throw new Error('private-fixture-detail at /private/fixture/path'); };
    await h.send('om_secret_error_user', 'trigger failure', { parent_id: 'om_secret_error_card' });
    const failure = (await h.waitReply('om_secret_error_user'))[0]!;
    assert.ok(!failure.content.includes('private-fixture-detail'));
    assert.ok(!failure.content.includes('/private/fixture/path'));
    assert.ok(failure.content.includes('请稍后重试'));

    const doomed = await h.manager.createThread({ agent: 'claude', cwd: h.dir, title: 'Dead topic' });
    h.store.saveLarkPending({
      messageId: 'om_pending_orphan', appId: APP_ID, chatId: TOPIC_CHAT, threadId: doomed.id,
      senderOpenId: OWNER, text: 'orphan me', replyInThread: true,
    });
    h.store.deleteThread(doomed.id);
    assert.equal(h.store.larkPending('om_pending_orphan', APP_ID), null);
    h.store.larkBindTopic(APP_ID, TOPIC_CHAT, 'om_dead_topic', doomed.id);
    await h.send('om_dead_topic_user', 'hello dead topic', {
      chat_id: TOPIC_CHAT, chat_type: 'group', thread_id: 'om_dead_topic',
    });
    const notice = (await h.waitReply('om_dead_topic_user'))[0]!;
    assert.ok(notice.content.includes('已删除'));
    assert.equal(notice.inThread, true);
    assert.equal(h.store.larkTopicThread(APP_ID, TOPIC_CHAT, 'om_dead_topic'), null);
  } finally { await h.close(); }
});

test('17. finished turn routes expire from the in-memory dedupe map', async () => {
  const h = await setupHarness();
  try {
    (h.push as any).turnRoutes.set('turn_old', { finishedAt: Date.now() - 11 * 60_000 });
    (h.push as any).turnRoutes.set('turn_fresh', { finishedAt: Date.now() - 1000 });
    (h.push as any).pruneRouteState();
    assert.equal((h.push as any).turnRoutes.has('turn_old'), false);
    assert.equal((h.push as any).turnRoutes.has('turn_fresh'), true);

    const cancelled = { routeId: 'route_cancelled', threadId: h.main.id, turnId: null, queueId: 'queue_gone' };
    (h.push as any).inboundRoutes.set(cancelled.routeId, cancelled);
    (h.manager as any).threadView = () => ({ queued: [], runningSince: null });
    (h.manager as any).isTurnStarting = () => false;
    (h.manager as any).activeTurnId = () => null;
    (h.push as any).sweepPendingRoutes(h.main.id);
    assert.equal((h.push as any).inboundRoutes.has(cancelled.routeId), false);

    (h.push as any).turnRoutes.set('turn_app_switch', { finishedAt: Date.now() });
    (h.push as any).resetForAppChange();
    assert.equal((h.push as any).turnRoutes.size, 0);
    assert.equal((h.push as any).inboundRoutes.size, 0);
  } finally { await h.close(); }
});

test('18. custom command settings validate reserved names, shapes, limits and persist through HTTP', async () => {
  const h = await setupHarness();
  const server = createHttpServer({ manager: h.manager, push: h.push, token: 'tok_test', version: 'test', webDir: null });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const put = (commandThreads: unknown) => fetch(`${base}/api/push/settings`, {
    method: 'PUT', headers: { Authorization: 'Bearer tok_test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ commandThreads }),
  });
  try {
    const valid = await put([{ command: '/Swarm', mode: 'per_chat_ttl', ackText: '收到，开始处理' }]);
    assert.equal(valid.status, 200);
    const saved = await valid.json() as PushSettings;
    assert.equal(saved.commandThreads.length, 1);
    assert.deepEqual(saved.commandThreads[0], {
      command: '/swarm', mode: 'per_chat_ttl', ttlHours: 72, resetFlag: '--new', ackText: '收到，开始处理',
    });
    const read = await fetch(`${base}/api/push/settings`, { headers: { Authorization: 'Bearer tok_test' } });
    assert.equal(read.status, 200);
    assert.equal(((await read.json()) as PushSettings).commandThreads[0]!.command, '/swarm');

    const invalid: unknown[][] = [
      [[{ command: '/new', mode: 'global' }]],
      [[{ command: '/help', mode: 'global' }]],
      [[{ command: '/swarm' }, { command: '/Swarm', mode: 'global' }]],
      [[{ command: 'swarm', mode: 'global' }]],
      [[{ command: '/two words', mode: 'global' }]],
      [[{ command: '/swarm', mode: 'other' }]],
      [[{ command: '/swarm', mode: 'per_chat_ttl', ttlHours: 0 }]],
      [[{ command: '/swarm', mode: 'per_chat_ttl', ttlHours: 8761 }]],
      [[{ command: '/swarm', mode: 'global', resetFlag: 'new' }]],
      [[{ command: '/swarm', mode: 'global', ackText: '/not-allowed' }]],
      [Array.from({ length: 21 }, (_, i) => ({ command: `/c${i}`, mode: 'global' }))],
    ];
    for (const commandThreads of invalid) {
      const response = await put(commandThreads);
      assert.equal(response.status, 400, JSON.stringify(commandThreads));
    }
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    await h.close();
  }
});

test('19. command routes isolate global/chat/per-message scopes, honor --new and TTL, reply in group topics and scope sessions by app', async () => {
  let nowMs = Date.now();
  const h = await setupHarness({ now: () => nowMs });
  try {
    h.push.putSettings({
      commandThreads: [
        { command: '/swarm', mode: 'per_chat_ttl', ttlHours: 72, ackText: '收到，开始处理' },
        { command: '/work', mode: 'global', group: 'shared' },
        { command: '/review', mode: 'per_message' },
      ],
    });
    const rules = (h.push as any).settings().commandThreads as CommandThreadRule[];
    const swarmRule = rules.find(r => r.command === '/swarm')!;
    const workRule = rules.find(r => r.command === '/work')!;
    const swarmKey = commandRouteKey(swarmRule, CHAT);
    const workKey = commandRouteKey(workRule, CHAT);

    const run = async (id: string, text: string, extra: Record<string, unknown> = {}, replies = 1) => {
      const before = h.calls.length;
      await h.send(id, text, extra);
      await waitFor(() => h.calls.length === before + 1, `turn ${id}`);
      const found = await h.waitReply(id, replies);
      return { call: h.calls.at(-1)!, replies: found };
    };

    const first = await run('om_cmd_swarm_1', '/swarm first', {}, 2);
    const threadA = first.call.threadId;
    assert.notEqual(threadA, h.main.id);
    assert.equal(first.call.text, 'first');
    const ack = first.replies.find(r => r.msgType === 'text');
    assert.ok(ack?.content.includes('收到，开始处理'));
    assert.equal(first.replies.find(r => r.msgType === 'interactive')?.inThread, false);
    await pause(150);
    assert.equal(h.lark.replies.filter(r => r.parentId === 'om_cmd_swarm_1').length, 2, 'exactly one ack and one final answer, no duplicate completion card');
    assert.equal(h.store.larkCommandSession(APP_ID, swarmKey)?.threadId, threadA);

    const second = await run('om_cmd_swarm_2', '/swarm second', {}, 2);
    assert.equal(second.call.threadId, threadA, 'same chat and command reuse the TTL thread');

    const restarted = await run('om_cmd_swarm_new', '/swarm --new third', {}, 2);
    const threadB = restarted.call.threadId;
    assert.notEqual(threadB, threadA);
    assert.equal(restarted.call.text, 'third');
    assert.equal(h.store.larkCommandSession(APP_ID, swarmKey)?.threadId, threadB);

    const afterNew = await run('om_cmd_swarm_4', '/swarm fourth', {}, 2);
    assert.equal(afterNew.call.threadId, threadB);

    nowMs += 73 * 3_600_000;
    const expired = await run('om_cmd_swarm_expired', '/swarm after ttl', {}, 2);
    assert.notEqual(expired.call.threadId, threadB, 'TTL starts at creation and expires without activity');
    const threadC = expired.call.threadId;
    assert.equal(h.store.larkCommandSession(APP_ID, swarmKey)?.threadId, threadC);

    const globalOne = await run('om_cmd_work_1', '/work global one');
    const globalThread = globalOne.call.threadId;
    assert.notEqual(globalThread, h.main.id);
    const globalGroup = await run('om_cmd_work_group', '/work global two', {
      chat_id: TOPIC_CHAT, chat_type: 'group', thread_id: 'om_command_topic',
    });
    assert.equal(globalGroup.call.threadId, globalThread, 'global scope crosses private and group chats');
    assert.equal(globalGroup.replies[0]!.inThread, true, 'final card replies inside the group topic');

    const reviewOne = await run('om_cmd_review_1', '/review one');
    const reviewTwo = await run('om_cmd_review_2', '/review two');
    assert.notEqual(reviewOne.call.threadId, reviewTwo.call.threadId);
    assert.notEqual(reviewOne.call.threadId, h.main.id);

    h.store.saveLarkCommandSession({
      appId: OTHER_APP_ID, routeKey: workKey, threadId: h.main.id, command: '/work',
      createdAt: nowMs, expiresAt: null,
    });
    assert.equal(h.store.larkCommandSession(APP_ID, workKey)?.threadId, globalThread);
    assert.equal(h.store.larkCommandSession(OTHER_APP_ID, workKey)?.threadId, h.main.id);

    h.store.deleteThread(globalThread);
    assert.equal(h.store.larkCommandSession(APP_ID, workKey), null, 'deleting a thread removes its command session');
    h.store.deleteThread(threadC);
    assert.equal(h.store.larkCommandSession(APP_ID, swarmKey), null);
  } finally { await h.close(); }
});

test('20. per-chat TTL command session and expires_at survive a PushService and Store restart', async () => {
  const h = await setupHarness();
  let resumed: Harness | null = null;
  try {
    h.push.putSettings({ commandThreads: [{ command: '/swarm', mode: 'per_chat_ttl', ttlHours: 72 }] });
    const rule = (h.push as any).settings().commandThreads[0] as CommandThreadRule;
    const routeKey = commandRouteKey(rule, CHAT);
    const before = h.calls.length;
    await h.send('om_cmd_restart_1', '/swarm before restart');
    await waitFor(() => h.calls.length === before + 1, 'first command turn');
    const threadId = h.calls.at(-1)!.threadId;
    await h.waitReply('om_cmd_restart_1');
    const sessionBefore = h.store.larkCommandSession(APP_ID, routeKey);
    assert.ok(sessionBefore?.expiresAt, 'TTL session records expires_at');

    const reuse = { dir: h.dir, profilePath: h.profilePath, lark: h.lark };
    await h.stop();
    resumed = await setupHarness({ reuse });
    const sessionAfter = resumed.store.larkCommandSession(APP_ID, routeKey);
    assert.equal(sessionAfter?.threadId, threadId);
    assert.equal(sessionAfter?.createdAt, sessionBefore.createdAt);
    assert.equal(sessionAfter?.expiresAt, sessionBefore.expiresAt, 'restart must not extend or rewrite the TTL window');
    const callsBefore = resumed.calls.length;
    await resumed.send('om_cmd_restart_2', '/swarm after restart');
    await waitFor(() => resumed!.calls.length === callsBefore + 1, 'command turn after restart');
    assert.equal(resumed.calls.at(-1)!.threadId, threadId);
    await resumed.waitReply('om_cmd_restart_2');
  } finally {
    if (resumed) await resumed.close();
    else await h.close();
  }
});

test('21. native authorization uses only push.recipient; unpair revokes the legacy owner too', async () => {
  const h = await setupHarness();
  try {
    h.push.putSettings({ recipient: '', commandThreads: [{ command: '/swarm', mode: 'global' }] });
    h.store.saveHubSetting('feishu', {
      enabled: true, agent: 'claude', cwd: h.dir, owner: OWNER, echoWeb: false,
    });
    const callsBefore = h.calls.length;
    const denyMessage = async (id: string, text: string) => {
      (h.push as any).nonOwnerNotified.clear();
      await h.send(id, text);
      const replies = await h.waitReply(id);
      assert.ok(replies[0]!.content.includes('仅服务于已绑定的主人'));
    };
    const deniedCard = async () => {
      const ack = decodeCardAck(await h.lark.sendFrame('card', cardAction('om_owner_card', { a: 'ap', id: 'missing' })));
      assert.equal(ack.toast.type, 'warning');
    };

    await denyMessage('om_legacy_owner_plain', 'legacy owner ordinary message');
    await denyMessage('om_legacy_owner_swarm', '/swarm must not start');
    await deniedCard();
    assert.equal(h.calls.length, callsBefore, 'legacy owner cannot start ordinary or command turns');

    // Explicitly syncing the recipient is the migration path; access then works normally.
    h.push.putSettings({ recipient: OWNER });
    const allowedBefore = h.calls.length;
    await h.send('om_native_owner_allowed', '/swarm allowed after explicit sync');
    await waitFor(() => h.calls.length === allowedBefore + 1, 'allowed native command turn');
    await h.waitReply('om_native_owner_allowed');

    h.push.unpair();
    assert.equal((h.push as any).settings().recipient, '');
    const legacy = h.store.hubSetting<Record<string, unknown>>('feishu', {});
    assert.equal(legacy.owner, '', 'unpair clears the old owner so it cannot be reintroduced implicitly');
    assert.equal(legacy.agent, 'claude');
    assert.equal(legacy.cwd, h.dir);
    assert.equal(legacy.enabled, true, 'other legacy settings survive');

    const afterUnpair = h.calls.length;
    await denyMessage('om_after_unpair_swarm', '/swarm after unpair');
    await deniedCard();
    assert.equal(h.calls.length, afterUnpair);
  } finally { await h.close(); }
});

test('22. a stranger cannot invoke a custom command', async () => {
  const h = await setupHarness();
  try {
    h.push.putSettings({ commandThreads: [{ command: '/swarm', mode: 'global' }] });
    const payload = messageEvent('om_stranger_swarm', '/swarm not for you');
    payload.event.sender.sender_id.open_id = STRANGER;
    const before = h.calls.length;
    await h.lark.sendFrame('event', payload);
    const replies = await h.waitReply('om_stranger_swarm');
    assert.ok(replies[0]!.content.includes('仅服务于已绑定的主人'));
    assert.equal(h.calls.length, before);
    assert.equal(h.store.larkCommandSession(APP_ID, commandRouteKey((h.push as any).settings().commandThreads[0], CHAT)), null);
  } finally { await h.close(); }
});

test('23. a failing command acknowledgement does not block the turn or final answer', async () => {
  const h = await setupHarness();
  const messageId = 'om_ack_failure';
  const client = (h.push as any).ensureNativeClient((h.push as any).settings());
  const original = client.replyMessage.bind(client);
  let ackAttempted = false;
  (client as any).replyMessage = async (...args: any[]) => {
    if (args[0] === messageId && args[1] === 'text') {
      ackAttempted = true;
      throw new Error('ack endpoint unavailable');
    }
    return original(...args as Parameters<typeof original>);
  };
  try {
    h.push.putSettings({ commandThreads: [{ command: '/swarm', mode: 'global', ackText: '收到' }] });
    const before = h.calls.length;
    await h.send(messageId, '/swarm continue without ack');
    await waitFor(() => h.calls.length === before + 1, 'turn starts after ack failure');
    const replies = await h.waitReply(messageId, 1);
    await pause(120);
    assert.equal(ackAttempted, true);
    assert.equal(h.calls.at(-1)!.text, 'continue without ack');
    assert.equal(replies.length, 1);
    assert.equal(replies[0]!.msgType, 'interactive');
  } finally {
    (client as any).replyMessage = original;
    await h.close();
  }
});
