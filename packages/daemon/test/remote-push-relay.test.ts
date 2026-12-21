import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AgentAdapter, AgentSession, ApprovalDecision, StartOptions, TurnHooks, TurnResult, UserInputAnswer } from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import { FeishuChat } from '../src/feishu-chat.js';
import { createHttpServer, listenPrivate } from '../src/http.js';
import { HostRegistry } from '../src/hosts.js';
import { FRAME_CONTROL, FRAME_DATA, headerValue, marshalFrame, unmarshalFrame, type Frame } from '../src/lark/frame.js';
import { PushService } from '../src/push.js';
import { RelayClient } from '../src/relay-client.js';
import { RemoteEventBridge } from '../src/remote-events.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import { Workdirs } from '../src/workdirs.js';

const HUB_TOKEN = 'hub-token-0123456789';
const NODE_TOKEN = 'node-token-0123456789';
const APP_ID = 'cli_global_hub';
const OWNER = 'ou_owner_global';
const CHAT = 'oc_owner_dm';

async function waitFor<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, label = 'condition', timeoutMs = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

interface FakeCardRecord {
  messageId: string;
  receiveId?: string;
  parentId?: string;
  raw: Record<string, unknown>;
  json: string;
}

async function startFakeLark() {
  const sent: FakeCardRecord[] = [];
  const replies: FakeCardRecord[] = [];
  const patches: Array<{ messageId: string; raw: Record<string, unknown>; json: string }> = [];
  let seq = 1;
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
      if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return json(200, { code: 0, tenant_access_token: `tok_${seq}`, expire: 7200 });
      }
      if (url.pathname === '/open-apis/bot/v3/info') {
        return json(200, { code: 0, data: { bot: { open_id: 'ou_bot', app_name: 'Global Bot' } } });
      }
      if (url.pathname === '/callback/ws/endpoint') {
        const port = (server.address() as AddressInfo).port;
        return json(200, { code: 0, data: { URL: `ws://127.0.0.1:${port}/ws?service_id=7`, ClientConfig: { PingInterval: 120 } } });
      }
      if (url.pathname === '/open-apis/im/v1/messages' && req.method === 'POST') {
        const body = JSON.parse(rawBody) as { receive_id: string; msg_type: string; content: string };
        const messageId = `om_sent_${seq++}`;
        const parsed = body.msg_type === 'interactive' ? JSON.parse(body.content) as Record<string, unknown> : {};
        sent.push({ messageId, receiveId: body.receive_id, raw: parsed, json: body.content });
        return json(200, { code: 0, data: { message_id: messageId, chat_id: CHAT } });
      }
      const replyMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(url.pathname);
      if (replyMatch && req.method === 'POST') {
        const body = JSON.parse(rawBody) as { msg_type: string; content: string };
        const messageId = `om_reply_${seq++}`;
        const parsed = body.msg_type === 'interactive' ? JSON.parse(body.content) as Record<string, unknown> : {};
        replies.push({ messageId, parentId: decodeURIComponent(replyMatch[1]!), raw: parsed, json: body.content });
        return json(200, { code: 0, data: { message_id: messageId, chat_id: CHAT } });
      }
      const reactMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions$/.exec(url.pathname);
      if (reactMatch && req.method === 'POST') {
        return json(200, { code: 0, data: { reaction_id: `r_${seq++}` } });
      }
      const patchMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname);
      if (patchMatch && req.method === 'PATCH') {
        const body = JSON.parse(rawBody) as { content: string };
        patches.push({ messageId: decodeURIComponent(patchMatch[1]!), raw: JSON.parse(body.content) as Record<string, unknown>, json: body.content });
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
        ws.send(marshalFrame({ ...frame, headers: [{ key: 'type', value: 'pong' }], payload: Buffer.from(JSON.stringify({ PingInterval: 120 })) }));
        return;
      }
      const messageId = headerValue(frame, 'message_id');
      const waiter = messageId ? ackWaiters.get(messageId) : undefined;
      if (messageId && waiter) { ackWaiters.delete(messageId); waiter(frame); }
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const sendCardAction = async (messageId: string, value: Record<string, unknown>, formValue: Record<string, unknown> = {}) => {
    if (!wsClient || wsClient.readyState !== 1) throw new Error('fake Lark WS not connected');
    const frameMsgId = `ws_card_${seq++}`;
    const ack = new Promise<Frame>((resolveAck) => ackWaiters.set(frameMsgId, resolveAck));
    const payload = {
      header: { event_type: 'card.action.trigger' },
      event: {
        operator: { open_id: OWNER },
        context: { open_message_id: messageId, open_chat_id: CHAT },
        action: { tag: 'button', value, form_value: formValue },
      },
    };
    wsClient.send(marshalFrame({
      seqId: BigInt(seq),
      logId: BigInt(seq),
      service: 7,
      method: FRAME_DATA,
      headers: [
        { key: 'type', value: 'card' },
        { key: 'message_id', value: frameMsgId },
        { key: 'sum', value: '1' },
        { key: 'seq', value: '0' },
      ],
      payloadEncoding: '',
      payloadType: '',
      payload: Buffer.from(JSON.stringify(payload), 'utf8'),
      logIdNew: '',
    }));
    const reply = await ack;
    const body = JSON.parse(Buffer.from(reply.payload).toString('utf8')) as { data?: string };
    return body.data ? JSON.parse(Buffer.from(body.data, 'base64').toString('utf8')) as Record<string, any> : {};
  };

  const sendDm = async (messageId: string, text: string, parentId?: string) => {
    if (!wsClient || wsClient.readyState !== 1) throw new Error('fake Lark WS not connected');
    const frameMsgId = `ws_ev_${seq++}`;
    const ack = new Promise<Frame>((resolveAck) => ackWaiters.set(frameMsgId, resolveAck));
    const payload = {
      header: { event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: OWNER } },
        message: {
          message_id: messageId,
          chat_id: CHAT,
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text }),
          ...(parentId ? { parent_id: parentId } : {}),
        },
      },
    };
    wsClient.send(marshalFrame({
      seqId: BigInt(seq),
      logId: BigInt(seq),
      service: 7,
      method: FRAME_DATA,
      headers: [
        { key: 'type', value: 'event' },
        { key: 'message_id', value: frameMsgId },
        { key: 'sum', value: '1' },
        { key: 'seq', value: '0' },
      ],
      payloadEncoding: '',
      payloadType: '',
      payload: Buffer.from(JSON.stringify(payload), 'utf8'),
      logIdNew: '',
    }));
    await ack;
  };

  return {
    baseUrl,
    sent,
    replies,
    patches,
    sendCardAction,
    sendDm,
    hasWs: () => Boolean(wsClient && wsClient.readyState === 1),
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function createScriptedAdapter() {
  const approvalDecisions: ApprovalDecision[] = [];
  const inputAnswers: UserInputAnswer[] = [];
  const startedPrompts: string[] = [];
  let releaseSecondApproval: (() => void) | null = null;
  let approvalCount = 0;

  const adapter: AgentAdapter = {
    id: 'scripted',
    displayName: 'Scripted Agent',
    capabilities: { streaming: true, approval: true, cancel: true, images: false, permissionModes: [], workModes: [], thinkingLevels: [], models: false, resume: false },
    async available() { return true; },
    async models() { return []; },
    resumeCommand() { return null; },
    async start(_opts: StartOptions): Promise<AgentSession> {
      return {
        agentSessionId: 'scripted-session',
        async prompt(input: unknown, hooksOrImages: unknown, maybeHooks?: TurnHooks): Promise<TurnResult> {
          const text = typeof input === 'string' ? input : String((input as { text?: string })?.text ?? '');
          const hooks = (maybeHooks ?? hooksOrImages) as TurnHooks;
          startedPrompts.push(text);
          if (text.includes('approval')) {
            const idx = ++approvalCount;
            const decision = await hooks.requestApproval({
              title: `Run shell command #${idx}`,
              options: [
                { optionId: 'allow_once', name: '允许一次', kind: 'allow_once' },
                { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
              ],
              toolCall: { kind: 'execute', title: `echo step-${idx}` },
            });
            approvalDecisions.push(decision);
            if (releaseSecondApproval && idx === 2) {
              await new Promise<void>((r) => { releaseSecondApproval = r; });
            }
            hooks.emit({ type: 'message.delta', data: { text: `Approved ${idx}` } });
            return { stopReason: 'end_turn' };
          }
          if (text.includes('question')) {
            const answer = await hooks.requestInput!({
              title: '选择发布环境',
              kind: 'question',
              questions: [
                {
                  id: 'env',
                  header: '环境',
                  question: '部署到哪个环境？',
                  options: [{ label: 'Staging', value: 'staging' }, { label: 'Prod', value: 'prod' }],
                  multiSelect: false,
                  required: true,
                },
              ],
            });
            inputAnswers.push(answer);
            hooks.emit({ type: 'message.delta', data: { text: 'Answered env' } });
            return { stopReason: 'end_turn' };
          }
          if (text.includes('fail')) {
            return { stopReason: 'error', error: 'remote boom' };
          }
          if (text.includes('decision')) {
            hooks.emit({ type: 'message.delta', data: { text: '需要你确认是否继续下一步。' } });
            return { stopReason: 'end_turn' };
          }
          hooks.emit({ type: 'message.delta', data: { text: `echo: ${text}` } });
          return { stopReason: 'end_turn' };
        },
        async cancel() {},
        async close() {},
      };
    },
  };

  return { adapter, approvalDecisions, inputAnswers, startedPrompts };
}

function collectButtons(node: unknown, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectButtons(item, out);
    return out;
  }
  const obj = node as Record<string, unknown>;
  if (obj.tag === 'button') out.push(obj);
  for (const v of Object.values(obj)) collectButtons(v, out);
  return out;
}

function findButtonValue(raw: Record<string, unknown>, predicate: (value: Record<string, unknown>) => boolean): Record<string, unknown> | null {
  for (const btn of collectButtons(raw)) {
    const behaviors = Array.isArray(btn.behaviors) ? btn.behaviors : [];
    for (const b of behaviors) {
      if (b && typeof b === 'object' && (b as Record<string, unknown>).type === 'callback') {
        const val = (b as Record<string, unknown>).value as Record<string, unknown> | undefined;
        if (val && predicate(val)) return val;
      }
    }
  }
  return null;
}

function findOpenUrl(raw: Record<string, unknown>): string | null {
  for (const btn of collectButtons(raw)) {
    const behaviors = Array.isArray(btn.behaviors) ? btn.behaviors : [];
    for (const b of behaviors) {
      if (b && typeof b === 'object' && (b as Record<string, unknown>).type === 'open_url') {
        const url = (b as Record<string, unknown>).default_url;
        if (typeof url === 'string') return url;
      }
    }
  }
  return null;
}

test('dual-daemon real relay: global Feishu push, card callbacks, grey sync, offline toast, reconnect, and managedByHub silence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'calli-remote-push-'));
  const nodeWork = join(root, 'node-work');
  const hubWork = join(root, 'hub-work');
  mkdirSync(nodeWork);
  mkdirSync(hubWork);
  const nodeSocket = join(root, 'node.sock');

  const fakeLark = await startFakeLark();
  const scripted = createScriptedAdapter();

  // --- Follower Node Daemon (managedByHub: true) ---
  const nodeStore = new Store(join(root, 'node-data'));
  const nodeAdapters = new Map<string, AgentAdapter>([['scripted', scripted.adapter]]);
  const nodeManager = new ThreadManager(
    nodeStore,
    nodeAdapters,
    new Workdirs([nodeWork], join(root, 'node-data', 'workdirs.json'), join(root, 'node-data', 'scratch')),
    new AttachmentStore(join(root, 'node-data')),
  );
  const nodePush = new PushService(nodeStore, nodeManager, { managedByHub: true });
  // Configure native credentials on node too, proving managedByHub keeps it completely silent!
  await nodePush.saveCredentials({ appId: APP_ID, appSecret: 'secret_unused_on_node', domain: fakeLark.baseUrl });
  nodePush.putSettings({ enabled: true, transport: 'native', recipient: OWNER, waiting: true, failure: true });
  nodePush.start(); // Must be a no-op!
  const nodeFeishu = new FeishuChat(nodeStore, nodeManager, { managedByHub: true });
  nodeFeishu.putSettings({ enabled: true, agent: 'scripted', cwd: nodeWork, owner: OWNER });
  await nodeFeishu.configure(); // Must be a no-op!

  const nodeServer = createHttpServer({
    manager: nodeManager,
    push: nodePush,
    feishu: nodeFeishu,
    trusted: true,
    token: NODE_TOKEN,
    webDir: null,
    version: 'node-test',
  });
  let nodeStreamCount = 0;
  nodeServer.on('request', (req) => {
    if (req.url === '/api/stream') nodeStreamCount++;
  });
  assert.equal(await listenPrivate(nodeServer, nodeSocket), true);

  // --- Hub Daemon (sole Feishu bot owner) ---
  const hubStore = new Store(join(root, 'hub-data'));
  const hubAdapters = new Map<string, AgentAdapter>([['scripted', scripted.adapter]]);
  const hubManager = new ThreadManager(
    hubStore,
    hubAdapters,
    new Workdirs([hubWork], join(root, 'hub-data', 'workdirs.json'), join(root, 'hub-data', 'scratch')),
    new AttachmentStore(join(root, 'hub-data')),
  );
  const hubHosts = new HostRegistry({ file: join(root, 'hub-data', 'hosts.json') });
  const hubBridge = new RemoteEventBridge(hubHosts, { retryMinMs: 40, retryMaxMs: 200 });
  const hubPush = new PushService(hubStore, hubManager, {
    wsMinBackoffMs: 50,
    nudgeSweepMs: 60_000,
  });
  hubPush.attachRemoteEvents(hubBridge, hubHosts);
  await hubPush.saveCredentials({ appId: APP_ID, appSecret: 'hub_secret_123', domain: fakeLark.baseUrl });
  hubPush.putSettings({
    enabled: true,
    transport: 'native',
    recipient: OWNER,
    baseUrl: 'https://calli.example.test',
    waiting: true,
    failure: true,
    notice: true,
    done: 'always',
    longTurnSeconds: 0,
    doneDelaySeconds: 0,
  });
  hubPush.start();
  hubBridge.start();

  const hubServer = createHttpServer({
    manager: hubManager,
    push: hubPush,
    hosts: hubHosts,
    token: HUB_TOKEN,
    webDir: null,
    version: 'hub-test',
  });
  await new Promise<void>((r) => hubServer.listen(0, '127.0.0.1', r));
  const hubBase = `http://127.0.0.1:${(hubServer.address() as AddressInfo).port}`;

  const devbox = hubHosts.add({ label: 'devbox' });
  let relay = new RelayClient({ hubUrl: hubBase, token: devbox.token, socket: nodeSocket, version: 'node-test', retryMs: 40 });
  relay.start();

  try {
    await waitFor(() => fakeLark.hasWs(), 'hub Lark WS');
    await waitFor(() => hubHosts.infoOf(devbox.id)?.status === 'online', 'devbox online');

    // 1. Follower node reports managedByHub: true and stays silent on Feishu
    const nodePushStatus = await hubHosts.call<{ managedByHub: boolean; activeEventConsumer: string }>(devbox.id, 'GET', '/api/push/status');
    const nodePushConn = await hubHosts.call<{ managedByHub: boolean; native: { connected: boolean } }>(devbox.id, 'GET', '/api/push/connection');
    const nodeFeishuStatus = await hubHosts.call<{ managedByHub: boolean; realtime: string; activeEventConsumer: string }>(devbox.id, 'GET', '/api/feishu/status');
    assert.equal(nodePushStatus.managedByHub, true);
    assert.equal(nodePushStatus.activeEventConsumer, 'none');
    assert.equal(nodePushConn.managedByHub, true);
    assert.equal(nodePushConn.native.connected, false);
    assert.equal(nodeFeishuStatus.managedByHub, true);
    assert.equal(nodeFeishuStatus.realtime, 'off');
    assert.equal(nodeFeishuStatus.activeEventConsumer, 'none');

    // 1b. Every outbound push entrypoint on a managedByHub follower node is dropped with managed_by_hub and sends zero messages
    const larkSentBeforeSilence = fakeLark.sent.length;
    const larkRepliesBeforeSilence = fakeLark.replies.length;
    const nodeDecision = nodePush.sendDecisionBrief('silenced-decision', 'Silenced Brief', 'Must not send from follower', null);
    assert.equal(nodeDecision?.result, 'dropped');
    assert.equal(nodeDecision?.reason, 'managed_by_hub');
    const nodeBatch = nodePush.sendSuperagentBatch('silenced-batch', 'Silenced Batch', 'Must not send from follower', null);
    assert.equal(nodeBatch?.result, 'dropped');
    assert.equal(nodeBatch?.reason, 'managed_by_hub');
    const nodeBrief = nodePush.brief('morning', { title: 'Morning', lines: ['line'], text: 'Must not send' }, 'silenced-morning');
    assert.equal(nodeBrief?.result, 'dropped');
    assert.equal(nodeBrief?.reason, 'managed_by_hub');
    const nodeTest = nodePush.test();
    assert.equal(nodeTest.result, 'dropped');
    assert.equal(nodeTest.reason, 'managed_by_hub');
    const nodeSupervision = nodePush.sendTopicSupervision({ key: 'silenced-sup', threadId: 't-local', kind: 'summary', summary: 'Must not send' });
    assert.equal(nodeSupervision?.result, 'dropped');
    assert.equal(nodeSupervision?.reason, 'managed_by_hub');
    const nodeSnooze = nodePush.snoozeWake('t-local', '2026-12-21T00:00:00.000Z');
    assert.equal(nodeSnooze?.result, 'dropped');
    assert.equal(nodeSnooze?.reason, 'managed_by_hub');
    const nodeFeishuTest = await nodeFeishu.test();
    assert.equal(nodeFeishuTest.result, 'dropped');
    assert.equal(nodeFeishuTest.reason, 'managed_by_hub');
    // Force a direct queue entry and invoke drain() to verify the lowest layer also refuses to send.
    const forcedRecord = { key: 'forced-drain', at: new Date().toISOString(), kind: 'test' as const, threadId: null, title: 'Forced', result: 'queued' as const, reason: null };
    (nodePush as any).queue.push({ record: forcedRecord, body: 'must not leave', settings: nodePush.getSettings() });
    await (nodePush as any).drain();
    assert.equal(forcedRecord.result, 'dropped');
    assert.equal(forcedRecord.reason, 'managed_by_hub');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fakeLark.sent.length, larkSentBeforeSilence);
    assert.equal(fakeLark.replies.length, larkRepliesBeforeSilence);

    // 2. Follower node triggers approval.request -> hub pushes native approval card with hostLabel & remote URL
    const remoteThread = await nodeManager.createThread({ agent: 'scripted', cwd: nodeWork, title: 'Remote Deploy' });
    await nodeManager.startTurn(remoteThread.id, { text: 'please ask approval', fromUser: true });

    await waitFor(() => fakeLark.sent.length >= 1, 'approval card sent');
    const approvalCard = fakeLark.sent[0]!;
    assert.match(approvalCard.json, /devbox · scripted/);
    const approvalOpenUrl = findOpenUrl(approvalCard.raw);
    assert.ok(approvalOpenUrl?.includes(`#/thread/${encodeURIComponent(remoteThread.id)}?machine=${encodeURIComponent(devbox.id)}`), `unexpected openUrl: ${approvalOpenUrl}`);

    // 3. Hub receives Feishu `ap` callback -> relays to follower node -> node finishes -> grey sync
    const allowBtn = findButtonValue(approvalCard.raw, (v) => v.a === 'ap' && v.opt === 'allow_once');
    assert.ok(allowBtn, 'approval allow button present');
    const apResp = await fakeLark.sendCardAction(approvalCard.messageId, allowBtn);
    assert.equal(apResp.toast?.type, 'success');
    assert.ok(apResp.card, 'inline grey card returned');
    await waitFor(() => scripted.approvalDecisions.length === 1, 'remote approval resolved');
    assert.deepEqual(scripted.approvalDecisions[0], { optionId: 'allow_once' });

    // 3b. Remote approval resolved on web side -> hub receives approval.resolved & patches card grey!
    const tWebResolve = await nodeManager.createThread({ agent: 'scripted', cwd: nodeWork, title: 'Web Resolve' });
    await nodeManager.startTurn(tWebResolve.id, { text: 'please ask approval', fromUser: true });
    await waitFor(() => fakeLark.sent.some((c) => c.json.includes('Web Resolve')), 'second approval card');
    const webApprovalCard = fakeLark.sent.find((c) => c.json.includes('Web Resolve'))!;
    const pendingApprovals = nodeManager.pendingApprovals(tWebResolve.id);
    assert.equal(pendingApprovals.length, 1);
    nodeManager.resolveApproval(pendingApprovals[0]!.approvalId, { optionId: 'reject_once' });
    await waitFor(() => fakeLark.patches.some((p) => p.messageId === webApprovalCard.messageId), 'card greyed via approval.resolved');
    const greyPatch = fakeLark.patches.find((p) => p.messageId === webApprovalCard.messageId)!;
    assert.match(greyPatch.json, /已在网页端处理/);
    assert.match(greyPatch.json, /devbox · scripted/);

    // 4. Follower node triggers input.request -> hub pushes question card -> Feishu `in` callback penetrates
    const tInput = await nodeManager.createThread({ agent: 'scripted', cwd: nodeWork, title: 'Remote Input' });
    await nodeManager.startTurn(tInput.id, { text: 'please ask question', fromUser: true });
    await waitFor(() => fakeLark.sent.some((c) => c.json.includes('Remote Input')), 'input card sent');
    const inputCard = fakeLark.sent.find((c) => c.json.includes('Remote Input'))!;
    assert.match(inputCard.json, /devbox · scripted/);
    const inputBtn = findButtonValue(inputCard.raw, (v) => v.a === 'in' && v.qid === 'env' && v.v === 'staging');
    assert.ok(inputBtn, 'input option button present');
    const inResp = await fakeLark.sendCardAction(inputCard.messageId, inputBtn);
    assert.equal(inResp.toast?.type, 'success');
    await waitFor(() => scripted.inputAnswers.length === 1, 'remote input answered');
    assert.deepEqual(JSON.parse(JSON.stringify(scripted.inputAnswers[0])), { answers: { env: ['staging'] } });

    // 5. Follower node emits turn.error -> hub pushes failure card with hostLabel & remote URL
    const tFail = await nodeManager.createThread({ agent: 'scripted', cwd: nodeWork, title: 'Remote Failure' });
    await nodeManager.startTurn(tFail.id, { text: 'please fail', fromUser: true });
    await waitFor(() => fakeLark.sent.some((c) => c.json.includes('Remote Failure') && c.json.includes('失败')), 'failure card sent');
    const failCard = fakeLark.sent.find((c) => c.json.includes('Remote Failure') && c.json.includes('失败'))!;
    assert.match(failCard.json, /devbox · scripted/);
    assert.ok(findOpenUrl(failCard.raw)?.includes(`?machine=${encodeURIComponent(devbox.id)}`));

    // 5b. Verify reply to remote thread card persists hostId and routes back to follower node
    const linkInfo = hubStore.larkLinkInfo(failCard.messageId, APP_ID);
    assert.equal(linkInfo?.hostId, devbox.id);
    assert.equal(linkInfo?.threadId, tFail.id);
    const beforePrompts = scripted.startedPrompts.length;
    await fakeLark.sendDm('om_reply_remote_1', 'follow up on remote', failCard.messageId);
    await waitFor(() => scripted.startedPrompts.length > beforePrompts && scripted.startedPrompts.includes('follow up on remote'), 'remote reply routed');

    // 6. Disconnect follower node -> card callback returns friendly offline toast without throwing
    const tOffline = await nodeManager.createThread({ agent: 'scripted', cwd: nodeWork, title: 'Offline Card' });
    await nodeManager.startTurn(tOffline.id, { text: 'please ask approval', fromUser: true });
    await waitFor(() => fakeLark.sent.some((c) => c.json.includes('Offline Card')), 'offline approval card sent');
    const offlineCard = fakeLark.sent.find((c) => c.json.includes('Offline Card'))!;
    const offlineAllowBtn = findButtonValue(offlineCard.raw, (v) => v.a === 'ap' && v.opt === 'allow_once');
    assert.ok(offlineAllowBtn);

    relay.stop();
    await waitFor(() => hubHosts.infoOf(devbox.id)?.status === 'offline', 'devbox offline');

    const offlineResp = await fakeLark.sendCardAction(offlineCard.messageId, offlineAllowBtn);
    assert.equal(offlineResp.toast?.type, 'warning');
    assert.match(offlineResp.toast?.content ?? '', /devbox.*离线/);

    // Also test research brief suppresses duplicate remote done push
    const researchThreadId = 'remote-research-1';
    const researchPush = hubPush.sendResearchBrief('res:1', 'Research Result', 'Done summary', researchThreadId, devbox.id);
    assert.equal(researchPush?.result, 'queued');

    // 7. Reconnect follower node -> event stream recovers and approval callback succeeds!
    const streamsBeforeReconnect = nodeStreamCount;
    relay = new RelayClient({ hubUrl: hubBase, token: devbox.token, socket: nodeSocket, version: 'node-test', retryMs: 40 });
    relay.start();
    await waitFor(() => hubHosts.infoOf(devbox.id)?.status === 'online', 'devbox back online');
    await waitFor(() => nodeStreamCount > streamsBeforeReconnect, 'SSE stream re-subscribed');

    // Approve the card that previously failed while offline
    const retryResp = await fakeLark.sendCardAction(offlineCard.messageId, offlineAllowBtn);
    assert.equal(retryResp.toast?.type, 'success');

    // Emit a fresh notice on follower node after reconnect to prove SSE stream auto-recovered
    const tRecovered = await nodeManager.createThread({ agent: 'scripted', cwd: nodeWork, title: 'Recovered Stream' });
    nodeManager.notice(tRecovered.id, 'back online notice', false, false);
    await waitFor(() => fakeLark.sent.some((c) => c.json.includes('Recovered Stream') && c.json.includes('back online notice')), 'recovered notice card');

    // 8. Decision card (`cd`) penetrates to follower node with hostId
    const tDecision = await nodeManager.createThread({ agent: 'scripted', cwd: nodeWork, title: 'Remote Decision' });
    await nodeManager.startTurn(tDecision.id, { text: 'please ask decision', fromUser: true });
    await waitFor(() => fakeLark.sent.some((c) => c.json.includes('Remote Decision')), 'remote decision card');
    const decisionCard = fakeLark.sent.find((c) => c.json.includes('Remote Decision'))!;
    const cdBtn = findButtonValue(decisionCard.raw, (v) => v.a === 'cd' && v.choice === 'ok');
    assert.ok(cdBtn, `cd allow button present in: ${decisionCard.json}`);
    const cdResp = await fakeLark.sendCardAction(decisionCard.messageId, cdBtn);
    assert.equal(cdResp.toast?.type, 'success');
    await waitFor(() => scripted.startedPrompts.some((p) => p.includes('已确认，请按你刚才的建议继续推进')), 'remote decision turn started');

    // 9. Archived remote thread `resume` card callback unarchives & continues on follower node
    const tArchived = await nodeManager.createThread({ agent: 'scripted', cwd: nodeWork, title: 'Remote Archived' });
    await nodeManager.updateThread(tArchived.id, { archived: true });
    const resumeResp = await fakeLark.sendCardAction(decisionCard.messageId, { a: 'resume', id: tArchived.id, host: devbox.id });
    assert.equal(resumeResp.toast?.type, 'success');
    assert.equal(nodeManager.getThread(tArchived.id).archivedAt, null);
  } finally {
    relay.stop();
    hubBridge.dispose();
    hubPush.dispose();
    hubHosts.dispose();
    nodeFeishu.dispose();
    nodePush.dispose();
    await nodeManager.shutdown();
    await hubManager.shutdown();
    nodeStore.close();
    hubStore.close();
    hubServer.closeAllConnections();
    nodeServer.closeAllConnections();
    await new Promise((r) => hubServer.close(r));
    await new Promise((r) => nodeServer.close(r));
    await fakeLark.close();
    rmSync(root, { recursive: true, force: true });
  }
});
