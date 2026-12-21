import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { AgentAdapter, AgentSession, ApprovalRequest, PermissionMode, TurnHooks, TurnResult } from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import { createHttpServer } from '../src/http.js';
import { buildApprovalCard, toCliCard } from '../src/lark/card.js';
import { PushService } from '../src/push.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import type { ResearchTrigger } from '../src/research-trigger.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const stdOptions: ApprovalRequest['options'] = [
  { optionId: 'allow-once', name: '允许', kind: 'allow_once' },
  { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
  { optionId: 'allow-always', name: '本会话总是允许', kind: 'allow_always' },
];

function findButtons(node: unknown): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const walk = (v: unknown) => {
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    const obj = v as Record<string, unknown>;
    if (obj.tag === 'button' || obj.tag === 'overflow') out.push(obj);
    for (const val of Object.values(obj)) walk(val);
  };
  walk(node);
  return out;
}

async function createFixture(t: TestContext, opts: {
  permissionModes?: readonly PermissionMode[];
  initialMode?: PermissionMode;
  researchTrigger?: ResearchTrigger | null;
  setPermissionMode?: AgentSession['setPermissionMode'];
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-approval-upgrade-'));
  const store = new Store(dir);
  const prompts: Array<{ hooks: TurnHooks; result: ReturnType<typeof deferred<TurnResult>> }> = [];
  const adapter: AgentAdapter = {
    id: 'controlled',
    label: 'Controlled',
    capabilities: {
      resume: false,
      approvals: true,
      permissionModes: opts.permissionModes ?? ['ask', 'auto_edit', 'full_access'],
      effortLevels: [],
      images: false,
      deleteSession: false,
      history: false,
      fork: false,
      forkAt: false,
      multiAccount: false,
      forkInto: false,
    },
    available: async () => true,
    models: async () => [],
    commands: async () => [],
    resumeCommand: id => `controlled resume ${id}`,
    start: async () => {
      const result = deferred<TurnResult>();
      const session: AgentSession = {
        agentSessionId: 'controlled-session',
        setSessionHooks: () => {},
        ...(opts.setPermissionMode ? { setPermissionMode: opts.setPermissionMode } : {}),
        prompt: async (_input, hooks) => { prompts.push({ hooks, result }); return result.promise; },
        cancel: async () => { result.resolve({ stopReason: 'cancelled' }); },
        close: async () => { result.resolve({ stopReason: 'cancelled' }); },
      };
      return session;
    },
  };
  const manager = new ThreadManager(store, new Map([[adapter.id, adapter]]), [dir], new AttachmentStore(dir));
  const thread = store.createThread({
    id: randomUUID(),
    agent: adapter.id,
    cwd: dir,
    title: 'Upgrade test thread',
    permissionMode: opts.initialMode ?? 'ask',
    model: null,
    effort: null,
    researchTrigger: opts.researchTrigger ?? null,
  });

  const waitFor = async (predicate: () => boolean) => {
    for (let i = 0; i < 300; i++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('timed out waiting for condition');
  };

  const startTurn = async () => {
    await manager.startTurn(thread.id, { text: 'run command' });
    await waitFor(() => prompts.length > 0);
    return prompts[prompts.length - 1]!;
  };

  t.after(async () => {
    for (const p of prompts) p.result.resolve({ stopReason: 'cancelled' });
    await manager.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return { dir, store, manager, thread, waitFor, startTurn };
}

test('POST /api/approvals/:id upgrades ask -> auto_edit -> full_access and enforces validation', async (t) => {
  const switched: string[] = [];
  const f = await createFixture(t, {
    initialMode: 'ask',
    researchTrigger: { phrase: '请查一下', kind: 'mention_draft', readonlyAuto: true },
    setPermissionMode: async (mode) => { switched.push(mode); },
  });
  const server = createHttpServer({ manager: f.manager, token: 'secret', webDir: f.dir, version: 'test' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  const post = (id: string, body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${port}/api/approvals/${id}`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const turn = await f.startTurn();
  const req1 = turn.hooks.requestApproval({ title: 'Edit file', options: stdOptions, toolCall: {} });
  await f.waitFor(() => f.manager.pendingApprovals(f.thread.id).length === 1);
  const ap1 = f.manager.pendingApprovals(f.thread.id)[0]!.approvalId;

  // Reject invalid mode and cancel+switchPermissionMode.
  assert.equal((await post(ap1, { optionId: 'allow-once', switchPermissionMode: 'god' })).status, 400);
  assert.equal((await post(ap1, { cancel: true, switchPermissionMode: 'auto_edit' })).status, 400);

  // Upgrade ask -> auto_edit and disarm readonlyAuto while keeping other trigger fields.
  assert.equal((await post(ap1, { optionId: 'allow-once', switchPermissionMode: 'auto_edit' })).status, 204);
  assert.deepEqual(await req1, { optionId: 'allow-once' });
  assert.equal(f.store.getThread(f.thread.id)!.permissionMode, 'auto_edit');
  assert.equal(f.store.getThread(f.thread.id)!.researchTrigger?.readonlyAuto, undefined);
  assert.equal(f.store.getThread(f.thread.id)!.researchTrigger?.phrase, '请查一下');
  await f.waitFor(() => switched.includes('auto_edit'));

  // Upgrade auto_edit -> full_access.
  const req2 = turn.hooks.requestApproval({ title: 'Run shell', options: stdOptions, toolCall: {} });
  await f.waitFor(() => f.manager.pendingApprovals(f.thread.id).length === 1);
  const ap2 = f.manager.pendingApprovals(f.thread.id)[0]!.approvalId;
  assert.equal((await post(ap2, { optionId: 'allow-once', switchPermissionMode: 'full_access' })).status, 204);
  assert.deepEqual(await req2, { optionId: 'allow-once' });
  assert.equal(f.store.getThread(f.thread.id)!.permissionMode, 'full_access');
  await f.waitFor(() => switched.includes('full_access'));

  // Subsequent approval in the same turn auto-resolves with allow_once and records permission_mode attribution.
  const req3 = await turn.hooks.requestApproval({ title: 'Run second shell', options: stdOptions, toolCall: {} });
  assert.deepEqual(req3, { optionId: 'allow-once' });
  assert.equal(f.manager.pendingApprovals(f.thread.id).length, 0);
  const lastReq = f.store.listEventsOfType(f.thread.id, 'approval.request').at(-1)!;
  const lastRes = f.store.listEventsOfType(f.thread.id, 'approval.resolved').at(-1)!;
  assert.equal(lastReq.data.autoResolved, true);
  assert.deepEqual(lastRes.data.answeredBy, { kind: 'permission_mode', mode: 'full_access', reason: 'same_turn_full_access' });

  // An approval with no allow_once option stays pending instead of guessing.
  const req4 = turn.hooks.requestApproval({
    title: 'Reject only',
    options: [{ optionId: 'reject-once', name: '拒绝', kind: 'reject_once' }],
    toolCall: {},
  });
  await f.waitFor(() => f.manager.pendingApprovals(f.thread.id).length === 1);
  const ap4 = f.manager.pendingApprovals(f.thread.id)[0]!.approvalId;
  // Never downgrades full_access -> auto_edit, still resolves the approval.
  assert.equal((await post(ap4, { optionId: 'reject-once', switchPermissionMode: 'auto_edit' })).status, 204);
  assert.deepEqual(await req4, { optionId: 'reject-once' });
  assert.equal(f.store.getThread(f.thread.id)!.permissionMode, 'full_access');

  turn.result.resolve({ stopReason: 'end_turn' });
});

test('POST /api/approvals/:id rejects unsupported switchPermissionMode with 400', async (t) => {
  const f = await createFixture(t, { permissionModes: ['ask', 'auto_edit'], initialMode: 'ask' });
  const server = createHttpServer({ manager: f.manager, token: 'secret', webDir: f.dir, version: 'test' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  const turn = await f.startTurn();
  const req = turn.hooks.requestApproval({ title: 'Run shell', options: stdOptions, toolCall: {} });
  await f.waitFor(() => f.manager.pendingApprovals(f.thread.id).length === 1);
  const ap = f.manager.pendingApprovals(f.thread.id)[0]!.approvalId;

  const res = await fetch(`http://127.0.0.1:${port}/api/approvals/${ap}`, {
    method: 'POST',
    headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
    body: JSON.stringify({ optionId: 'allow-once', switchPermissionMode: 'full_access' }),
  });
  assert.equal(res.status, 400);
  assert.equal(f.store.getThread(f.thread.id)!.permissionMode, 'ask');
  assert.equal(f.manager.pendingApprovals(f.thread.id).length, 1);

  f.manager.resolveApproval(ap, { optionId: 'reject-once' });
  await req;
  turn.result.resolve({ stopReason: 'end_turn' });
});

test('anti-deadlock ordering: persists thread.updated -> resolves approval -> calls setPermissionMode asynchronously', async (t) => {
  const order: string[] = [];
  const hang = deferred<void>();
  const f = await createFixture(t, {
    initialMode: 'ask',
    researchTrigger: { phrase: '查下', kind: 'mention_draft', readonlyAuto: true },
    setPermissionMode: async (mode) => {
      order.push(`setPermissionMode:${mode}`);
      await hang.promise;
    },
  });
  const off = f.manager.subscribe((ev) => {
    if (ev.threadId !== f.thread.id) return;
    if (ev.type === 'thread.updated') {
      const th = f.store.getThread(f.thread.id)!;
      order.push(`thread.updated:${th.permissionMode}:readonly=${String(th.researchTrigger?.readonlyAuto)}`);
    }
    if (ev.type === 'approval.resolved') order.push('approval.resolved');
  });
  t.after(off);

  const turn = await f.startTurn();
  const req = turn.hooks.requestApproval({ title: 'Write file', options: stdOptions, toolCall: {} });
  await f.waitFor(() => f.manager.pendingApprovals(f.thread.id).length === 1);
  const ap = f.manager.pendingApprovals(f.thread.id)[0]!.approvalId;

  const ok = f.manager.resolveApprovalWithPermissionUpgrade(ap, { optionId: 'allow-once' }, 'full_access');
  assert.equal(ok, true);
  assert.deepEqual(await req, { optionId: 'allow-once' });
  await f.waitFor(() => order.includes('setPermissionMode:full_access'));

  assert.deepEqual(order, [
    'thread.updated:full_access:readonly=undefined',
    'approval.resolved',
    'setPermissionMode:full_access',
  ]);
  hang.resolve();
  turn.result.resolve({ stopReason: 'end_turn' });
});

test('setPermissionMode failure never fails or reverts an already resolved approval', async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.map(String).join(' ')));
  const f = await createFixture(t, {
    initialMode: 'ask',
    setPermissionMode: async () => { throw new Error('adapter boom'); },
  });
  const turn = await f.startTurn();
  const req = turn.hooks.requestApproval({ title: 'Run shell', options: stdOptions, toolCall: {} });
  await f.waitFor(() => f.manager.pendingApprovals(f.thread.id).length === 1);
  const ap = f.manager.pendingApprovals(f.thread.id)[0]!.approvalId;

  assert.equal(f.manager.resolveApprovalWithPermissionUpgrade(ap, { optionId: 'allow-once' }, 'auto_edit'), true);
  assert.deepEqual(await req, { optionId: 'allow-once' });
  assert.equal(f.store.getThread(f.thread.id)!.permissionMode, 'auto_edit');
  await f.waitFor(() => warnings.some(w => w.includes('adapter boom')));
  turn.result.resolve({ stopReason: 'end_turn' });
});

test('buildApprovalCard puts upgrade actions in overflow menu with native confirm and respects privacy/allow_once', () => {
  const card = buildApprovalCard({
    approvalId: 'ap-1',
    threadId: 'th-1',
    threadTitle: 'Test thread',
    agent: 'codex',
    time: '12:00',
    toolTitle: 'Bash',
    options: stdOptions,
    toolCall: { rawInput: { command: 'npm test' } },
    openUrl: 'https://calli.example.test/#/t/th-1',
    privacyMode: false,
    upgradeModes: ['auto_edit', 'full_access'],
  });
  const controls = findButtons(card.raw);
  const primaryButtons = controls.filter(b => b.tag === 'button' && Array.isArray(b.behaviors) && (b.behaviors[0] as Record<string, unknown>).type === 'callback');
  assert.equal(primaryButtons.length, 3, 'main row stays capped at 3 buttons');
  const menu = controls.find(b => b.tag === 'overflow')!;
  assert.ok(menu, 'overflow menu rendered');
  const opts = menu.options as Array<{ text: { content: string }; value: string }>;
  assert.equal(opts.length, 2);
  assert.equal(opts[0]!.text.content, '允许并切为「帮我批准」');
  assert.equal(new URLSearchParams(opts[0]!.value).get('mode'), 'auto_edit');
  assert.equal(new URLSearchParams(opts[0]!.value).get('opt'), 'allow-once');
  assert.equal(opts[1]!.text.content, '允许并切为「全部权限」');
  assert.equal(new URLSearchParams(opts[1]!.value).get('mode'), 'full_access');
  assert.equal(new URLSearchParams(opts[1]!.value).get('opt'), 'allow-once');
  const confirm = menu.confirm as { title: { content: string }; text: { content: string } };
  assert.ok(confirm?.title.content && confirm?.text.content, 'overflow carries native Feishu confirm');

  // Single upgrade mode uses the exact targeted confirm copy.
  const single = buildApprovalCard({
    approvalId: 'ap-2', threadId: 'th-1', threadTitle: 'Test', agent: 'codex', time: '12:00',
    toolTitle: 'Bash', options: stdOptions, toolCall: {}, openUrl: 'https://calli.example.test',
    privacyMode: false, upgradeModes: ['full_access'],
  });
  const singleMenu = findButtons(single.raw).find(b => b.tag === 'overflow')!;
  assert.equal((singleMenu.confirm as { title: { content: string } }).title.content, '允许并切为「全部权限」？');

  // Extra option + upgrade mode merge cleanly into overflow with component-level confirm.
  const fourOptions: ApprovalRequest['options'] = [
    ...stdOptions,
    { optionId: 'reject-always', name: '始终拒绝', kind: 'reject_always' },
  ];
  const merged = buildApprovalCard({
    approvalId: 'ap-3', threadId: 'th-1', threadTitle: 'Test', agent: 'codex', time: '12:00',
    toolTitle: 'Bash', options: fourOptions, toolCall: {}, openUrl: 'https://calli.example.test',
    privacyMode: false, upgradeModes: ['auto_edit'],
  });
  const mergedMenu = findButtons(merged.raw).find(b => b.tag === 'overflow')!;
  assert.equal((mergedMenu.options as unknown[]).length, 2);
  assert.ok(mergedMenu.confirm);

  // CLI fallback strips overflow menu.
  assert.ok(!toCliCard(card).json.includes('"tag":"overflow"'));

  // No overflow upgrade items when privacyMode is true or allow_once is missing.
  const priv = buildApprovalCard({
    approvalId: 'ap-4', threadId: 'th-1', threadTitle: 'Test', agent: 'codex', time: '12:00',
    toolTitle: 'Bash', options: stdOptions, toolCall: {}, openUrl: 'https://calli.example.test',
    privacyMode: true, upgradeModes: ['auto_edit', 'full_access'],
  });
  assert.equal(findButtons(priv.raw).find(b => b.tag === 'overflow'), undefined);
  const noAllowOnce = buildApprovalCard({
    approvalId: 'ap-5', threadId: 'th-1', threadTitle: 'Test', agent: 'codex', time: '12:00',
    toolTitle: 'Bash', options: [{ optionId: 'reject-once', name: '拒绝', kind: 'reject_once' }],
    toolCall: {}, openUrl: 'https://calli.example.test', privacyMode: false, upgradeModes: ['auto_edit'],
  });
  assert.equal(findButtons(noAllowOnce.raw).find(b => b.tag === 'overflow'), undefined);
});

test('PushService handles ap+mode callbacks for both local and remote threads and validates mode', async (t) => {
  const f = await createFixture(t, { initialMode: 'ask' });
  const push = new PushService(f.store, f.manager);
  try {

  f.store.saveHubSetting('push', {
    enabled: true,
    transport: 'ws',
    appId: 'cli_test',
    domain: 'feishu',
    cliProfile: '',
    recipient: 'ou_owner',
    baseUrl: 'https://calli.example.test',
    waiting: true,
    failure: true,
    notice: true,
    scheduled: false,
    done: 'long',
    longTurnSeconds: 60,
    doneDelaySeconds: 60,
    nudgeMinutes: 60,
    quietHours: { enabled: false, start: '23:00', end: '08:00' },
    privacyMode: false,
    commandThreads: [],
  });

  const handleCard = (payload: Record<string, unknown>) =>
    (push as unknown as { handleWsCardAction: (p: Record<string, unknown>) => Promise<Record<string, unknown>> }).handleWsCardAction(payload);

  // Invalid mode rejected before resolving anything.
  const bad = await handleCard({
    event: {
      operator: { open_id: 'ou_owner' },
      context: { open_message_id: 'om_bad', open_chat_id: 'oc_1' },
      action: { value: { a: 'ap', id: 'ap-x', _menu: '1' }, option: 'opt=allow-once&mode=root&name=bad' },
    },
  });
  assert.equal((bad.toast as { type: string }).type, 'error');

  // Local ap+mode upgrades thread and returns clear grey outcome copy.
  const turn = await f.startTurn();
  const req = turn.hooks.requestApproval({ title: 'Run shell', options: stdOptions, toolCall: {} });
  await f.waitFor(() => f.manager.pendingApprovals(f.thread.id).length === 1);
  const apId = f.manager.pendingApprovals(f.thread.id)[0]!.approvalId;
  const localAck = await handleCard({
    event: {
      operator: { open_id: 'ou_owner' },
      context: { open_message_id: 'om_local', open_chat_id: 'oc_1' },
      action: { value: { a: 'ap', id: apId, _menu: '1' }, option: 'opt=allow-once&mode=full_access&name=upgrade' },
    },
  });
  assert.equal((localAck.toast as { type: string; content: string }).type, 'success');
  assert.equal((localAck.toast as { content: string }).content, '已允许 · 已切为全部权限');
  assert.equal(f.store.getThread(f.thread.id)!.permissionMode, 'full_access');
  assert.deepEqual(await req, { optionId: 'allow-once' });

  // Remote ap+mode relays switchPermissionMode to remote host via hosts.call.
  const relayed: Array<{ hostId: string; method: string; path: string; body: unknown }> = [];
  (push as unknown as { remoteHosts: unknown }).remoteHosts = {
    infoOf: (id: string) => ({ id, label: 'Mac Mini', status: 'online' }),
    call: async (hostId: string, method: string, path: string, body?: unknown) => {
      relayed.push({ hostId, method, path, body });
      return method === 'GET' ? [{ id: 'codex', capabilities: { permissionModes: ['ask', 'auto_edit', 'full_access'] } }] : undefined;
    },
  };
  (push as unknown as { openCards: Map<string, unknown> }).openCards.set('ap-remote', {
    requestId: 'ap-remote',
    kind: 'approval',
    threadId: 'th-remote',
    turnId: 'turn-r',
    hostId: 'mac-mini',
    hostLabel: 'Mac Mini',
    threadTitle: 'Remote thread',
    askedSummary: 'npm test',
    createdAt: Date.now(),
    messageId: 'om_remote',
    chatId: 'oc_1',
    ownerP2p: true,
  });

  const remoteAck = await handleCard({
    event: {
      operator: { open_id: 'ou_owner' },
      context: { open_message_id: 'om_remote', open_chat_id: 'oc_1' },
      action: { value: { a: 'ap', id: 'ap-remote', _menu: '1' }, option: 'opt=allow-once&mode=auto_edit&name=upgrade' },
    },
  });
  assert.equal((remoteAck.toast as { type: string; content: string }).type, 'success');
  assert.equal((remoteAck.toast as { content: string }).content, '已允许 · 已切为帮我批准');
  assert.deepEqual(relayed, [{
    hostId: 'mac-mini',
    method: 'POST',
    path: '/api/approvals/ap-remote',
    body: { optionId: 'allow-once', switchPermissionMode: 'auto_edit' },
  }]);

  // Verify remote upgradeModes computation fetches /api/agents and computes ask -> [auto_edit, full_access].
  const computed = await (push as unknown as {
    remoteApprovalUpgradeModes: (hostId: string, thread: Record<string, unknown>) => Promise<string[]>;
  }).remoteApprovalUpgradeModes('mac-mini', { agent: 'codex', permissionMode: 'ask' });
  assert.deepEqual(computed, ['auto_edit', 'full_access']);

  turn.result.resolve({ stopReason: 'end_turn' });
  } finally {
    push.dispose();
  }
});
