import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { ClaudeAcpAdapter } from '../src/adapters/claude.js';
import { AttachmentStore } from '../src/attachments.js';
import { createHttpServer } from '../src/http.js';
import {
  buildAgentDigestCard,
  buildAgentDoneCard,
  buildApprovalCard,
  buildBriefCard,
  buildDecisionBriefCard,
  buildFailureCard,
  buildInputCard,
  buildNoticeCard,
  buildResolvedCard,
  buildTestCard,
  callbackButton,
  CardBuilder,
  cardMarkdown,
  countComponents,
  escapeMarkdown,
  escapeMarkdownSafe,
  localTime,
  maskEmails,
  pageButton,
  redactSensitive,
  sidebarUrl,
  tableBlock,
  tableLinkCell,
  tableOptionCell,
  toCliCard,
  validateCardNesting,
  type BuiltCard,
} from '../src/lark/card.js';
import { LarkClient, LarkLongConn } from '../src/lark/client.js';
import { FRAME_CONTROL, FRAME_DATA, headerValue, marshalFrame, unmarshalFrame, type Frame } from '../src/lark/frame.js';
import { isQuietNow, matchTextReplyToQuestion } from '../src/lark/policy.js';
import { PushService } from '../src/push.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import { Workdirs } from '../src/workdirs.js';

const wait = async (fn: () => boolean | Promise<boolean>, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('timed out waiting for condition');
};

/** Local fake Feishu Open Platform (HTTP REST + OAuth registration + WebSocket protobuf long connection). */
async function startFakeFeishu() {
  const sent: Array<{ receiveIdType: string; receiveId: string; msgType: string; content: string; uuid?: string; messageId: string }> = [];
  const replies: Array<{ parentId: string; msgType: string; content: string; uuid?: string; messageId: string }> = [];
  const patches: Array<{ messageId: string; content: string }> = [];
  const reactions: Array<{ messageId: string; emoji: string }> = [];
  let configuredCalls = 0;
  let publishedCalls = 0;
  let pollCount = 0;
  let msgSeq = 1;
  let wsClient: WebSocket | null = null;
  const ackWaiters = new Map<string, (frame: Frame) => void>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      if (url.pathname === '/oauth/v1/app/registration' && req.method === 'POST') {
        const params = new URLSearchParams(rawBody);
        const action = params.get('action');
        if (action === 'begin') {
          return json(200, {
            device_code: 'dev-code-123',
            verification_uri_complete: 'https://accounts.example.invalid/confirm?code=dev-code-123',
            expire_in: 600,
            interval: 1,
          });
        }
        if (action === 'poll') {
          pollCount++;
          if (pollCount === 1) return json(400, { error: 'authorization_pending' });
          return json(200, {
            client_id: 'cli_qr_app_001',
            client_secret: 'sec_qr_secret_xyz',
            user_info: { open_id: 'ou_qr_owner', tenant_brand: 'feishu' },
          });
        }
      }

      if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        const body = JSON.parse(rawBody || '{}') as { app_id?: string; app_secret?: string };
        if (body.app_secret === 'bad_secret') return json(200, { code: 10003, msg: 'invalid secret' });
        return json(200, { code: 0, tenant_access_token: `tok_${body.app_id}`, expire: 7200 });
      }

      if (url.pathname === '/open-apis/bot/v3/info') {
        return json(200, { code: 0, data: { bot: { open_id: 'ou_bot_001', app_name: 'Calli 通知机器人' } } });
      }

      if (url.pathname.startsWith('/open-apis/application/v7/applications/') && url.pathname.endsWith('/config')) {
        configuredCalls++;
        return json(200, { code: 0, data: {} });
      }

      if (url.pathname.startsWith('/open-apis/application/v7/applications/') && url.pathname.endsWith('/publish')) {
        publishedCalls++;
        return json(200, { code: 0, data: { version_id: 'v1' } });
      }

      if (url.pathname === '/callback/ws/endpoint') {
        const port = (server.address() as AddressInfo).port;
        return json(200, {
          code: 0,
          data: {
            URL: `ws://127.0.0.1:${port}/ws?service_id=7`,
            ClientConfig: { PingInterval: 120 },
          },
        });
      }

      if (url.pathname === '/open-apis/im/v1/messages' && req.method === 'POST') {
        const body = JSON.parse(rawBody) as { receive_id: string; msg_type: string; content: string; uuid?: string };
        const messageId = `om_sent_${msgSeq++}`;
        sent.push({
          receiveIdType: url.searchParams.get('receive_id_type') ?? '',
          receiveId: body.receive_id,
          msgType: body.msg_type,
          content: body.content,
          uuid: body.uuid,
          messageId,
        });
        return json(200, { code: 0, data: { message_id: messageId, chat_id: 'oc_dm_001' } });
      }

      const replyMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(url.pathname);
      if (replyMatch && req.method === 'POST') {
        const body = JSON.parse(rawBody) as { msg_type: string; content: string; uuid?: string };
        const messageId = `om_reply_${msgSeq++}`;
        replies.push({
          parentId: decodeURIComponent(replyMatch[1]),
          msgType: body.msg_type,
          content: body.content,
          uuid: body.uuid,
          messageId,
        });
        return json(200, { code: 0, data: { message_id: messageId, chat_id: 'oc_dm_001' } });
      }

      const reactMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions$/.exec(url.pathname);
      if (reactMatch && req.method === 'POST') {
        const body = JSON.parse(rawBody) as { reaction_type?: { emoji_type?: string } };
        reactions.push({ messageId: decodeURIComponent(reactMatch[1]), emoji: body.reaction_type?.emoji_type ?? '' });
        return json(200, { code: 0, data: { reaction_id: `r_${msgSeq++}` } });
      }

      const patchMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname);
      if (patchMatch && req.method === 'PATCH') {
        const body = JSON.parse(rawBody) as { content: string };
        patches.push({ messageId: decodeURIComponent(patchMatch[1]), content: body.content });
        return json(200, { code: 0, data: {} });
      }

      json(404, { code: 404, msg: `unhandled ${req.method} ${url.pathname}` });
    });
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    wsClient = ws;
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? new Uint8Array(data) : new Uint8Array(data as ArrayBuffer);
      const frame = unmarshalFrame(buf);
      if (frame.method === FRAME_CONTROL && headerValue(frame, 'type') === 'ping') {
        ws.send(marshalFrame({
          ...frame,
          headers: [{ key: 'type', value: 'pong' }],
          payload: Buffer.from(JSON.stringify({ PingInterval: 120 })),
        }));
        return;
      }
      const msgId = headerValue(frame, 'message_id');
      const waiter = ackWaiters.get(msgId);
      if (waiter) {
        ackWaiters.delete(msgId);
        waiter(frame);
      }
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const sendFrame = (type: 'event' | 'card', payload: Record<string, unknown>, seq = 1n): Promise<Frame> => {
    if (!wsClient) throw new Error('ws not connected');
    const messageId = `ws_msg_${msgSeq++}`;
    const p = new Promise<Frame>((resolveAck) => { ackWaiters.set(messageId, resolveAck); });
    const frame: Frame = {
      seqId: seq,
      logId: seq,
      service: 7,
      method: FRAME_DATA,
      headers: [
        { key: 'type', value: type },
        { key: 'message_id', value: messageId },
        { key: 'sum', value: '1' },
        { key: 'seq', value: '0' },
      ],
      payloadEncoding: '',
      payloadType: '',
      payload: Buffer.from(JSON.stringify(payload), 'utf8'),
      logIdNew: '',
    };
    wsClient.send(marshalFrame(frame));
    return p;
  };

  return {
    baseUrl,
    sent,
    replies,
    patches,
    reactions,
    get configuredCalls() { return configuredCalls; },
    get publishedCalls() { return publishedCalls; },
    hasWs: () => Boolean(wsClient && wsClient.readyState === 1),
    sendFrame,
    async close() {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

test('protobuf frame codec round-trips control and data frames cleanly', () => {
  const input: Frame = {
    seqId: 42n,
    logId: 9007199254740993n,
    service: 7,
    method: FRAME_DATA,
    headers: [{ key: 'type', value: 'card' }, { key: 'message_id', value: 'm1' }],
    payloadEncoding: 'utf8',
    payloadType: 'json',
    payload: Buffer.from('{"hello":"world"}'),
    logIdNew: 'log-123',
  };
  const encoded = marshalFrame(input);
  const decoded = unmarshalFrame(encoded);
  assert.equal(decoded.seqId, input.seqId);
  assert.equal(decoded.logId, input.logId);
  assert.equal(decoded.service, input.service);
  assert.equal(decoded.method, input.method);
  assert.deepEqual(decoded.headers, input.headers);
  assert.equal(Buffer.from(decoded.payload!).toString('utf8'), '{"hello":"world"}');
  assert.equal(decoded.logIdNew, 'log-123');
});

test('card redaction, privacy mode, sensitive fields, quiet hours and text reply matching', () => {
  const redacted = redactSensitive('curl -H "Authorization: Bearer tok_1234567890" --key sk-abcdef1234567890 password=mysecret');
  assert.ok(!redacted.includes('tok_1234567890'));
  assert.ok(!redacted.includes('sk-abcdef1234567890'));
  assert.ok(!redacted.includes('mysecret'));

  const appCard = buildApprovalCard({
    approvalId: 'ap1',
    threadId: 'th1',
    threadTitle: 'Deploy script',
    agent: 'claude',
    time: '10:30',
    toolTitle: 'Bash',
    options: [
      { optionId: 'allow', name: '允许', kind: 'allow_once' },
      { optionId: 'always', name: '总是允许', kind: 'allow_always' },
      { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
    ],
    toolCall: { rawInput: { command: 'export TOKEN=secret_val_999 && npm test' } },
    openUrl: 'https://calli.example/#/thread/th1',
    privacyMode: false,
  });
  assert.equal((appCard.raw.header as any).template, 'orange');
  assert.ok(!appCard.json.includes('secret_val_999'));
  assert.ok(appCard.json.includes('"confirm"'));
  assert.ok(appCard.json.includes(sidebarUrl('https://calli.example/#/thread/th1')));

  const privateCard = buildApprovalCard({
    approvalId: 'ap1',
    threadId: 'th1',
    threadTitle: 'Deploy script',
    agent: 'claude',
    time: '10:30',
    toolTitle: 'rm -rf /secret',
    options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }],
    toolCall: { rawInput: { command: 'rm -rf /secret' } },
    openUrl: 'https://calli.example/#/thread/th1',
    privacyMode: true,
  });
  assert.ok(!privateCard.json.includes('rm -rf'));
  assert.ok(!privateCard.json.includes('"a":"ap"'));

  const sensitiveInput = buildInputCard({
    inputId: 'in1',
    threadId: 'th1',
    threadTitle: 'Login',
    agent: 'claude',
    time: '10:30',
    request: {
      title: 'Auth',
      questions: [{ id: 'pwd', question: '请输入数据库密码', options: [], freeText: true }],
    },
    openUrl: 'https://calli.example/#/thread/th1',
    privacyMode: false,
  });
  assert.ok(sensitiveInput.json.includes('禁止在飞书填写'));
  assert.ok(!sensitiveInput.json.includes('"tag":"form"'));

  // Overnight quiet hours (23:00-08:00 Asia/Shanghai)
  const quiet = { enabled: true, start: '23:00', end: '08:00', timeZone: 'Asia/Shanghai' };
  assert.equal(isQuietNow(quiet, new Date('2026-12-08T15:30:00Z')), true);  // 23:30 CST
  assert.equal(isQuietNow(quiet, new Date('2026-12-08T23:30:00Z')), true);  // 07:30 CST
  assert.equal(isQuietNow(quiet, new Date('2026-12-08T01:00:00Z')), false); // 09:00 CST

  const matched = matchTextReplyToQuestion('2', [{
    id: 'q1',
    question: 'Choose',
    options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }],
  }]);
  assert.deepEqual(matched, { answers: { q1: ['b'] }, summary: 'Beta' });
});

test('WebSocket long connection enforces handshake timeout against a silent TCP peer', async () => {
  // Accept TCP sockets without ever answering the HTTP 101 upgrade (LESSONS.md #20).
  const silentSockets: any[] = [];
  const silentTcp = createNetServer((sock) => { silentSockets.push(sock); });
  await new Promise<void>((r) => silentTcp.listen(0, '127.0.0.1', r));
  const silentPort = (silentTcp.address() as AddressInfo).port;

  let endpointCalls = 0;
  const fakeFeishu = await startFakeFeishu();
  const fakeFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    if (u.endsWith('/callback/ws/endpoint')) {
      endpointCalls++;
      if (endpointCalls === 1) {
        return new Response(JSON.stringify({
          code: 0,
          data: { URL: `ws://127.0.0.1:${silentPort}/ws?service_id=7`, ClientConfig: { PingInterval: 120 } },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return fetch(`${fakeFeishu.baseUrl}/callback/ws/endpoint`, init);
    }
    return fetch(input, init);
  };

  const client = new LarkClient('cli_t', 'sec_t', fakeFeishu.baseUrl, { fetchImpl: fakeFetch });
  const errors: string[] = [];
  const conn = new LarkLongConn(client, {
    handshakeTimeoutMs: 120,
    minBackoffMs: 25,
    fetchImpl: fakeFetch,
    onStateChange: (st) => { if (st.error) errors.push(st.error); },
    onEvent: () => undefined,
    onCard: () => null,
  });
  conn.start();
  try {
    await wait(() => conn.getState().connected);
    assert.ok(errors.some((e) => e.includes('timeout') || e.includes('Timeout')));
    assert.ok(endpointCalls >= 2);
  } finally {
    conn.stop();
    for (const s of silentSockets) s.destroy();
    await new Promise<void>((r) => silentTcp.close(() => r()));
    await fakeFeishu.close();
  }
});

test('native Feishu end-to-end: QR register, sealed secret, interactive approve/answer, grey sync, digest, reply-to-continue, nudge and quiet hours', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'calli-lark-native-'));
  const feishu = await startFakeFeishu();
  let now = Date.parse('2026-12-08T02:00:00Z'); // 10:00 Asia/Shanghai (outside 23:00-08:00 quiet hours)

  const store = new Store(dir);
  const adapters = new Map([['claude', new ClaudeAcpAdapter([process.execPath, resolve('test/fixtures/fake-acp.mjs')])]]);
  const manager = new ThreadManager(store, adapters, new Workdirs([dir], join(dir, 'dirs')), new AttachmentStore(dir));
  const push = new PushService(store, manager, {
    accountsHost: feishu.baseUrl,
    consoleUrl: feishu.baseUrl,
    timeoutMs: 3000,
    retryMs: 5,
    now: () => now,
    registerPollMs: 30,
    digestWindowMs: 30 * 60_000,
    digestRenotifyMs: 10 * 60_000,
    nudgeSweepMs: 60_000,
    wsMinBackoffMs: 25,
  });
  push.start();

  const server = createHttpServer({ manager, push, token: 'tok', version: 'test', webDir: null });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = (path: string, method = 'GET', body?: unknown) =>
    fetch(`${base}/api/push/${path}`, {
      method,
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  try {
    // 1. One-click QR registration binds owner, seals secret, configures app, connects WS, and never leaks secret.
    const regResp = await (await api('register', 'POST', { domain: feishu.baseUrl })).json() as any;
    assert.equal(regResp.register.state, 'waiting');
    assert.ok(regResp.register.url.includes('addons='));

    await wait(async () => (await (await api('status')).json() as any).native.paired === true);
    await wait(() => feishu.hasWs());

    const settings = await (await api('settings')).json() as any;
    assert.equal(settings.transport, 'native');
    assert.equal(settings.appId, 'cli_qr_app_001');
    assert.equal(settings.recipient, 'ou_qr_owner');
    assert.equal(settings.appSecret, undefined);
    const statusJson = JSON.stringify(await (await api('status')).json());
    assert.ok(!statusJson.includes('sec_qr_secret_xyz'));
    assert.equal(feishu.configuredCalls, 1);
    assert.equal(feishu.publishedCalls, 1);
    assert.equal(statSync(join(dir, 'secret.key')).mode & 0o777, 0o600);
    assert.ok(!readFileSync(join(dir, 'hub.db')).includes('sec_qr_secret_xyz'));

    // Configure Calli baseUrl & fast doneDelaySeconds for deterministic completion testing.
    assert.equal((await api('settings', 'PUT', {
      baseUrl: 'https://calli.example',
      done: 'long',
      longTurnSeconds: 60,
      doneDelaySeconds: 0,
      nudgeMinutes: 60,
      quietHours: { enabled: true, start: '23:00', end: '08:00', timeZone: 'Asia/Shanghai' },
    })).status, 200);

    const thread = await manager.createThread({ agent: 'claude', cwd: dir, title: 'Fix API auth' });

    // 2. Live interactive approval card via real ACP turn: non-owner denied, owner click resolves approval & returns grey card inline!
    await manager.startTurn(thread.id, { text: 'approve install' });

    await wait(() => feishu.sent.some((m) => m.msgType === 'interactive' && m.content.includes('npm install lodash')));
    const apMsg = feishu.sent.find((m) => m.msgType === 'interactive' && m.content.includes('npm install lodash'))!;
    const apCard = JSON.parse(apMsg.content);
    const apCallbackVal = apCard.body.elements.find((e: any) => e.tag === 'column_set').columns[0].elements[0].behaviors[0].value;
    assert.equal(apCallbackVal.a, 'ap');

    // Non-owner click must be rejected and leave approval pending.
    const denyAck = await feishu.sendFrame('card', {
      event: {
        operator: { open_id: 'ou_stranger' },
        context: { open_message_id: apMsg.messageId, open_chat_id: 'oc_dm_001' },
        action: { value: apCallbackVal },
      },
    });
    const denyData = JSON.parse(Buffer.from(JSON.parse(Buffer.from(denyAck.payload!).toString()).data, 'base64').toString());
    assert.equal(denyData.toast.type, 'warning');
    assert.equal(manager.pendingApprovals(thread.id).length, 1);

    // Owner click resolves live approval AND returns grey card inline within 3s!
    const okAck = await feishu.sendFrame('card', {
      event: {
        operator: { open_id: 'ou_qr_owner' },
        context: { open_message_id: apMsg.messageId, open_chat_id: 'oc_dm_001' },
        action: { value: apCallbackVal },
      },
    });
    const okData = JSON.parse(Buffer.from(JSON.parse(Buffer.from(okAck.payload!).toString()).data, 'base64').toString());
    assert.equal(okData.toast.type, 'success');
    assert.equal(okData.card.data.header.template, 'grey');
    await wait(() => store.listEventsOfType(thread.id, 'message.delta').some((e) => String(e.data.text ?? '').includes('approved:allow')));
    await wait(() => store.listEventsOfType(thread.id, 'turn.done').length >= 1);

    // 3. Live question card answered by replying "2" in Feishu DM -> resolves input + patches card grey + reacts DONE!
    const inputPromise = manager.inputs.request(thread.id, 'turn-q', {
      title: 'Choose DB',
      kind: 'question',
      questions: [{
        id: 'db',
        question: 'Which database?',
        options: [{ value: 'sqlite', label: 'SQLite' }, { value: 'pg', label: 'PostgreSQL' }],
      }],
    });
    await wait(() => feishu.sent.some((m) => m.msgType === 'interactive' && m.content.includes('Which database?')));
    const qMsg = feishu.sent.find((m) => m.msgType === 'interactive' && m.content.includes('Which database?'))!;
    const patchBefore = feishu.patches.length;

    await feishu.sendFrame('event', {
      header: { event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_qr_owner' } },
        message: {
          message_id: 'om_user_reply_q',
          chat_id: 'oc_dm_001',
          chat_type: 'p2p',
          message_type: 'text',
          parent_id: qMsg.messageId,
          content: JSON.stringify({ text: '2' }),
        },
      },
    });
    const qAnswer = await inputPromise;
    assert.deepEqual({ ...qAnswer.answers }, { db: ['pg'] });
    await wait(() => feishu.patches.length > patchBefore);
    assert.equal(JSON.parse(feishu.patches.at(-1)!.content).header.template, 'grey');
    assert.ok(feishu.reactions.some((r) => r.messageId === 'om_user_reply_q' && r.emoji === 'DONE'));

    // 4. Cross-surface grey sync + Unanswered card nudge (blocked in quiet hours, fires outside quiet hours once!)
    const nudgeInputPromise = manager.inputs.request(thread.id, 'turn-nudge', {
      title: 'Confirm release',
      kind: 'question',
      questions: [{ id: 'rel', question: 'Ready to ship v2?', options: [{ value: 'yes', label: 'Ship' }] }],
    });
    await wait(() => feishu.sent.some((m) => m.msgType === 'interactive' && m.content.includes('Ready to ship v2?')));
    const nudgeMsg = feishu.sent.find((m) => m.msgType === 'interactive' && m.content.includes('Ready to ship v2?'))!;

    // Advance 65 minutes into quiet hours (23:05 CST = 15:05Z) -> nudge deferred!
    now = Date.parse('2026-12-08T15:05:00Z');
    assert.equal(await push.nudgeSweep(), 0);
    assert.equal(feishu.replies.filter((r) => r.parentId === nudgeMsg.messageId).length, 0);

    // Move to 09:00 CST next day (outside quiet hours, still within 24h) -> nudge fires ONCE!
    now = Date.parse('2026-12-09T01:00:00Z');
    assert.equal(await push.nudgeSweep(), 1);
    assert.equal(await push.nudgeSweep(), 0); // idempotent: never double nudges
    const nudgeReply = feishu.replies.find((r) => r.parentId === nudgeMsg.messageId)!;
    assert.ok(nudgeReply.content.includes('Ready to ship v2?'));

    // Resolving on Calli web turns the Feishu card grey automatically!
    const nudgeId = manager.pendingInputs(thread.id)[0].inputId;
    const patchBeforeWeb = feishu.patches.length;
    assert.equal(manager.inputs.answer(nudgeId, { answers: { rel: ['yes'] } }, true), true);
    await nudgeInputPromise;
    await wait(() => feishu.patches.length > patchBeforeWeb);
    assert.equal(JSON.parse(feishu.patches.at(-1)!.content).header.template, 'grey');

    // 5. Long-turn completion + unread suppression + 30-min digest coalescing + reply-to-continue!
    const emit = (tid: string, type: any, data: Record<string, unknown>, turnId: string) =>
      (manager as any).emitThreadEvent(tid, turnId, type, data);

    // 5a. Short turn (5s < 60s) -> skipped!
    const sentBeforeDone = feishu.sent.length;
    store.updateThread(thread.id, { unread: true });
    emit(thread.id, 'turn.started', {}, 't-short');
    now += 5_000;
    emit(thread.id, 'turn.done', {}, 't-short');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(feishu.sent.length, sentBeforeDone);

    // 5b. Long turn (90s >= 60s) but already read on web (unread = false) -> skipped!
    emit(thread.id, 'turn.started', {}, 't-read');
    now += 90_000;
    store.updateThread(thread.id, { unread: false });
    emit(thread.id, 'turn.done', {}, 't-read');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(feishu.sent.length, sentBeforeDone);

    // 5c. 1st unread long turn (90s) -> posts standalone green agentDoneCard!
    emit(thread.id, 'turn.started', {}, 't-long-1');
    emit(thread.id, 'message.delta', { text: 'Refactored auth middleware and all tests pass.' }, 't-long-1');
    now += 90_000;
    store.updateThread(thread.id, { unread: true });
    emit(thread.id, 'turn.done', {}, 't-long-1');
    await wait(() => feishu.sent.length === sentBeforeDone + 1);
    const done1 = feishu.sent.at(-1)!;
    const done1Card = JSON.parse(done1.content);
    assert.equal(done1Card.header.template, 'green');
    assert.ok(done1.content.includes('Refactored auth middleware'));

    // Reply to standalone done card -> continues that exact Calli thread!
    const turnsBeforeReply = store.listEventsOfType(thread.id, 'turn.started').length;
    await feishu.sendFrame('event', {
      header: { event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_qr_owner' } },
        message: {
          message_id: 'om_user_continue',
          chat_id: 'oc_dm_001',
          chat_type: 'p2p',
          message_type: 'text',
          parent_id: done1.messageId,
          content: JSON.stringify({ text: 'Also add rate limiting' }),
        },
      },
    });
    await wait(() => store.listEventsOfType(thread.id, 'turn.started').length > turnsBeforeReply);
    await wait(() => feishu.reactions.some((r) => r.messageId === 'om_user_continue' && r.emoji === 'OnIt'));
    await manager.cancelTurn(thread.id).catch(() => undefined);

    // 5d. 2nd unread long turn within 30-min window -> PATCHES the 1st card into a digest card!
    const thread2 = await manager.createThread({ agent: 'claude', cwd: dir, title: 'Optimize SQL query' });
    const patchesBeforeDigest = feishu.patches.length;
    emit(thread2.id, 'turn.started', {}, 't-long-2');
    emit(thread2.id, 'message.delta', { text: 'Added composite index; latency dropped 4x.' }, 't-long-2');
    now += 120_000;
    store.updateThread(thread2.id, { unread: true });
    emit(thread2.id, 'turn.done', {}, 't-long-2');
    await wait(() => feishu.patches.length > patchesBeforeDigest);
    const digestPatch = feishu.patches.at(-1)!;
    assert.equal(digestPatch.messageId, done1.messageId);
    assert.ok(digestPatch.content.includes('后台任务完成汇总 · 2'));
    assert.ok(digestPatch.content.includes('Optimize SQL query'));

    // 5e. 3rd long turn after 11 minutes (> 10m renotify cap) -> posts a FRESH digest card!
    const sentBeforeRenotify = feishu.sent.length;
    const thread3 = await manager.createThread({ agent: 'claude', cwd: dir, title: 'Update docs' });
    emit(thread3.id, 'turn.started', {}, 't-long-3');
    now += 11 * 60_000;
    store.updateThread(thread3.id, { unread: true });
    emit(thread3.id, 'turn.done', {}, 't-long-3');
    await wait(() => feishu.sent.length === sentBeforeRenotify + 1);
    assert.ok(feishu.sent.at(-1)!.content.includes('后台任务完成汇总 · 3'));

    // 5f. Plan card interactive callback (form/button submit) + privacy mode hides action buttons & details.
    const planPromise = manager.inputs.request(thread.id, 'turn-plan', {
      title: 'Confirm deployment plan',
      kind: 'plan',
      plan: '1. Run DB migration\n2. Restart API server',
      questions: [{
        id: 'decision',
        question: 'Confirm plan?',
        options: [
          { value: 'proceed', label: '批准执行' },
          { value: 'revise', label: '修改计划' },
        ],
      }],
    });
    await wait(() => feishu.sent.some((m) => m.msgType === 'interactive' && m.content.includes('Run DB migration')));
    const planMsg = feishu.sent.find((m) => m.msgType === 'interactive' && m.content.includes('Run DB migration'))!;
    const planCard = JSON.parse(planMsg.content);
    const planBtnVal = planCard.body.elements.find((e: any) => e.tag === 'column_set').columns[0].elements[0].behaviors[0].value;
    assert.equal(planBtnVal.a, 'in');
    const planAck = await feishu.sendFrame('card', {
      event: {
        operator: { open_id: 'ou_qr_owner' },
        context: { open_message_id: planMsg.messageId, open_chat_id: 'oc_dm_001' },
        action: { value: planBtnVal },
      },
    });
    const planData = JSON.parse(Buffer.from(JSON.parse(Buffer.from(planAck.payload!).toString()).data, 'base64').toString());
    assert.equal(planData.toast.type, 'success');
    assert.equal(planData.card.data.header.template, 'grey');
    const planAnswer = await planPromise;
    assert.deepEqual({ ...planAnswer.answers }, { decision: ['proceed'] });

    // Privacy mode: hides details and omits interactive action buttons on live approval/question cards.
    assert.equal((await api('settings', 'PUT', { privacyMode: true })).status, 200);
    const sentBeforePriv = feishu.sent.length;
    const privInputPromise = manager.inputs.request(thread.id, 'turn-priv', {
      title: 'Secret confirmation',
      kind: 'question',
      questions: [{ id: 'p', question: 'Confirm secret payload XYZ_HIDDEN?', options: [{ value: 'yes', label: 'Yes' }] }],
    });
    await wait(() => feishu.sent.length > sentBeforePriv);
    const privMsg = feishu.sent.at(-1)!;
    assert.ok(!privMsg.content.includes('XYZ_HIDDEN'));
    assert.ok(!privMsg.content.includes('"callback"'));
    const privId = manager.pendingInputs(thread.id)[0].inputId;
    manager.inputs.answer(privId, { cancelled: true }, true);
    await privInputPromise;
    assert.equal((await api('settings', 'PUT', { privacyMode: false })).status, 200);

    // 6. Manual 6-digit pairing flow (unpair -> startPairing -> DM 6-digit code -> re-paired!)
    assert.equal((await api('owner', 'DELETE')).status, 200);
    const pairStatus = await (await api('pair', 'POST')).json() as any;
    assert.match(pairStatus.pairing.code, /^\d{6}$/);
    await wait(() => feishu.hasWs());

    await feishu.sendFrame('event', {
      header: { event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_manual_owner' } },
        message: {
          message_id: 'om_pair_msg',
          chat_id: 'oc_dm_002',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: pairStatus.pairing.code }),
        },
      },
    });
    await wait(async () => (await (await api('settings')).json() as any).recipient === 'ou_manual_owner');
  } finally {
    push.dispose();
    await manager.shutdown();
    await new Promise<void>((r) => server.close(() => r()));
    await feishu.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Persona card primitives, every notification type and CLI rendering obey Card 2.0 budgets', () => {
  assert.equal(escapeMarkdown('a\\*_`[]~<>#|'), 'a&#92;&#42;&#95;&#96;&#91;&#93;&#126;&#60;&#62;&#35;&#124;');
  assert.equal(escapeMarkdownSafe('a(b)\n|'), 'a&#40;b&#41; &#124;');
  assert.equal(maskEmails('mail a@b.example'), 'mail [email]');
  assert.match(cardMarkdown('> [!WARNING]\n> look <https://a.com/x(y)>'), /^> \*\*Warning:\*\*/m);
  assert.match(cardMarkdown('`<x>` <https://a.com>'), /`<x>`/);
  assert.match(cardMarkdown('- parent\n  - child'), /\n    - child/);
  const now = Date.parse('2026-12-17T03:04:05Z');
  assert.match(localTime(now, now), /format_type='time'/);
  assert.match(localTime(now - 86_400_000, now), /format_type='date_short'/);
  const table = tableBlock(
    [{ name: 'status', displayName: '状态', dataType: 'options' }, { name: 'title', displayName: '标题' }],
    [{ status: tableOptionCell('完成', 'green'), title: tableLinkCell('x', 'https://calli.example') }],
    20,
  ) as any;
  assert.equal(table.page_size, 10);
  assert.equal(table.rows[0].status[0].color, 'green');

  const openUrl = 'https://calli.example/#/thread/th1';
  const permissionOptions = [
    { optionId: 'allow', name: '允许 🚀', kind: 'allow_once' },
    { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
    { optionId: 'always', name: '总是允许', kind: 'allow_always' },
    { optionId: 'extra', name: '更多选项', kind: 'other' },
  ] as any;
  const question = {
    id: 'q1', question: '使用哪个数据库？', freeText: true, required: true,
    options: [
      { value: 'pg', label: 'PostgreSQL（推荐）' },
      { value: 'sqlite', label: 'SQLite' },
    ],
  } as any;
  const cards: Array<[string, BuiltCard]> = [
    ['approval', buildApprovalCard({ approvalId: 'ap1', threadId: 'th1', threadTitle: '发布 🚀', agent: 'claude', time: '10:00', toolTitle: 'Bash', options: permissionOptions, toolCall: { rawInput: { command: 'npm test' } }, openUrl, privacyMode: false })],
    ['question', buildInputCard({ inputId: 'in1', threadId: 'th1', threadTitle: '数据库', agent: 'claude', time: '10:00', request: { kind: 'question', questions: [question] } as any, openUrl, privacyMode: false })],
    ['plan', buildInputCard({ inputId: 'in2', threadId: 'th1', threadTitle: '部署', agent: 'claude', time: '10:00', request: { kind: 'plan', plan: '1. build\n2. ship', questions: [{ id: 'p', question: '确认', options: [{ value: 'run', label: '批准执行' }, { value: 'revise', label: '修改' }] }] } as any, openUrl, privacyMode: false })],
    ['resolved', buildResolvedCard({ threadTitle: '数据库', kindLabel: '提问', askedSummary: '使用哪个数据库？', outcome: '已回答：PostgreSQL', openUrl })],
    ['done', buildAgentDoneCard({ threadTitle: '修复认证', agent: 'claude', durationMs: 90_000, time: '10:00', nowMs: now, answer: '完成。\n\n测试通过。', openUrl, toolCount: 28, privacyMode: false, canReply: true })],
    ['digest', buildAgentDigestCard({ total: 2, nowMs: now, privacyMode: false, entries: [
      { threadId: '1', threadTitle: '修复认证', agent: 'claude', durationMs: 1000, answer: '完成', openUrl, atMs: now, status: 'done' },
      { threadId: '2', threadTitle: '发布', agent: 'claude', durationMs: 1000, answer: 'traceback', openUrl, atMs: now, status: 'error' },
    ] })],
    ['brief', buildBriefCard({ kind: 'morning', title: '早报 · 1 件现在做', lines: ['先做 核对材料（今天截止）', '2 件等你'], time: '09:00', nowMs: now, openUrl: 'https://calli.example/#/desk' })],
    ['failure', buildFailureCard({ threadTitle: '发布', agent: 'claude', time: '10:00', nowMs: now, errorMessage: 'boom', openUrl, privacyMode: false })],
    ['notice', buildNoticeCard({ title: '通知', tagLabel: '通知', subtitle: 'claude', body: 'hello', openUrl, nowMs: now })],
    ['test', buildTestCard({ time: '10:00', nowMs: now, openUrl })],
    ['decision', buildDecisionBriefCard({ title: '是否合并', body: '**是否合并**\n1. 合并（推荐）\n2. 暂缓', openUrl, nowMs: now })],
  ];

  const emoji = /\p{Extended_Pictographic}/u;
  for (const [name, card] of cards) {
    assert.equal(card.raw.schema, '2.0', name);
    assert.ok(countComponents(card.raw) <= 200, `${name}: ${countComponents(card.raw)} components`);
    assert.deepEqual(validateCardNesting(card.raw), [], name);
    assert.ok(Buffer.byteLength(card.json) <= 24_000, `${name}: bytes`);
    const header = card.raw.header as any;
    if (header?.title?.content) assert.ok(!emoji.test(header.title.content), `${name}: emoji title`);
    const elements = ((card.raw.body as any).elements ?? []) as any[];
    for (const el of elements) {
      if (el.tag === 'column_set' && el.flex_mode === 'flow') {
        const kinds = new Set<string>();
        for (const column of el.columns ?? []) for (const button of column.elements ?? []) {
          if (button.tag === 'button') kinds.add(button.behaviors?.[0]?.type === 'open_url' ? 'link' : 'action');
          if (button.tag === 'overflow') kinds.add('action');
          assert.ok(!emoji.test(button.text?.content ?? ''), `${name}: emoji button`);
        }
        assert.ok(kinds.size <= 1, `${name}: mixed action/link row`);
      }
    }
    if (name === 'resolved') {
      assert.ok(!card.json.includes('"tag":"button"'));
      assert.ok(card.json.includes('[打开会话]('));
      assert.ok(card.json.includes('**✓ 已回答：PostgreSQL**'));
    }
    if (name === 'done') {
      assert.ok(card.json.includes('调用了 28 次工具'));
      assert.ok(card.json.includes('"content":"打开会话"},"type":"default"'));
      assert.ok(!card.json.includes('"type":"primary"'), 'completion has only a quiet secondary navigation button');
    }
    const cli = toCliCard(card, openUrl);
    assert.ok(!cli.json.includes('"tag":"form"'), `${name}: CLI form`);
    assert.ok(!cli.json.includes('"tag":"overflow"'), `${name}: CLI overflow`);
    assert.ok(!cli.json.includes('"type":"callback"'), `${name}: CLI callback`);
    assert.deepEqual(validateCardNesting(cli.raw), [], `${name}: CLI nesting`);
    assert.ok(countComponents(cli.raw) <= 200, `${name}: CLI components`);
    assert.ok(Buffer.byteLength(cli.json) <= 24_000, `${name}: CLI bytes`);
  }

  const huge = new CardBuilder('超大计划', 'orange')
    .markdown('正文'.repeat(20_000))
    .buttons(callbackButton('批准执行', 'primary', { a: 'in', id: 'long', v: 'yes' }))
    .appendToLinks(pageButton('打开会话', openUrl))
    .build('fallback', openUrl);
  assert.ok(Buffer.byteLength(huge.json) <= 24_000);
  assert.ok(huge.json.includes('"type":"callback"'), 'budget cuts preserve the action row');
  assert.ok(huge.json.includes('"type":"open_url"'), 'budget cuts preserve the link');
});
