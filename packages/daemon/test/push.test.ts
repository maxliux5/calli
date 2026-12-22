import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import { Workdirs } from '../src/workdirs.js';
import { AttachmentStore } from '../src/attachments.js';
import { ClaudeAcpAdapter } from '../src/adapters/claude.js';
import { BorrowingService } from '../src/borrowing.js';
import { borrowingServer } from '../src/borrowing-server.js';
import { createHttpServer, listenPrivate } from '../src/http.js';
import { PushService, turnToolCount } from '../src/push.js';
import { resolveEffectiveBaseUrl, threadWebUrl } from '../src/lark/card.js';
import type { EventType, StoredEvent } from '../src/events.js';
const exec = promisify(execFile);
const wait = async (fn: () => boolean | Promise<boolean>) => { for (let i = 0; i < 500; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 10)); } throw new Error('timed out'); };

test('thread web URLs add the machine query only for a remote host', () => {
  assert.equal(threadWebUrl('https://calli.example/', 'thread 1'), 'https://calli.example/#/thread/thread%201');
  assert.equal(threadWebUrl('https://calli.example', 'thread-1', 'local'), 'https://calli.example/#/thread/thread-1');
  assert.equal(threadWebUrl('https://calli.example', 'thread-1', 'devbox'), 'https://calli.example/#/thread/thread-1?machine=devbox');
});

test('effective card addresses validate every explicit source without masking invalid settings', () => {
  const env = { CALLI_PUBLIC_URL: 'https://public.example/', CALLI_HOST: '203.0.113.7', CALLI_PORT: '9123' };
  assert.equal(resolveEffectiveBaseUrl('https://configured.example/', env), 'https://configured.example');
  assert.equal(resolveEffectiveBaseUrl(null, env), 'https://public.example');
  assert.equal(resolveEffectiveBaseUrl('', env), 'https://public.example');
  for (const invalid of [
    'javascript:alert(1)',
    'https://user:pass@example.com',
    'https://example.com/a b',
    ' ',
    '\t',
    ' https://example.com',
    'https://example.com/?token=secret',
    'https://example.com/#hash',
  ]) {
    assert.equal(resolveEffectiveBaseUrl(invalid, env), '', `invalid configured: ${invalid}`);
  }
  assert.equal(
    resolveEffectiveBaseUrl('', { ...env, CALLI_PUBLIC_URL: 'javascript:alert(1)' }),
    '',
    'invalid public URL must not fall through to the bind host',
  );
});

test('automatic bind addresses validate host/port and normalize every loopback/wildcard spelling', () => {
  assert.equal(resolveEffectiveBaseUrl('', { CALLI_HOST: '203.0.113.7', CALLI_PORT: '9123' }), 'http://203.0.113.7:9123');
  assert.equal(resolveEffectiveBaseUrl('', { CALLI_HOST: '2001:db8::7', CALLI_PORT: '9123' }), 'http://[2001:db8::7]:9123');
  assert.equal(resolveEffectiveBaseUrl('', { CALLI_HOST: 'calli.example' }), 'http://calli.example:8787');
  assert.equal(resolveEffectiveBaseUrl('', { CALLI_HOST: '203.0.113.7', CALLI_PORT: '1' }), 'http://203.0.113.7:1');
  assert.equal(resolveEffectiveBaseUrl('', { CALLI_HOST: '203.0.113.7', CALLI_PORT: '65535' }), 'http://203.0.113.7:65535');
  for (const port of ['abc', '0', '65536', '-1', '1.5', '8787 ']) {
    assert.equal(resolveEffectiveBaseUrl('', { CALLI_HOST: '203.0.113.7', CALLI_PORT: port }), '', `port ${port}`);
  }
  for (const host of ['203.0.113.7/foo', '203.0.113.7?x=1', '203.0.113.7#x', '203.0.113.7@evil', '203.0.113.7 foo']) {
    assert.equal(resolveEffectiveBaseUrl('', { CALLI_HOST: host, CALLI_PORT: '9123' }), '', `host ${host}`);
  }
  for (const host of [
    '', '0.0.0.0', '127.0.0.1', '127.0.0.9', '127.1', '2130706433',
    'localhost', 'localhost.', 'loopback.localhost', 'loopback.localhost.',
    '::', '::0', '0::0', '::1', '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:0.0.0.0',
  ]) {
    assert.equal(resolveEffectiveBaseUrl('', { CALLI_HOST: host, CALLI_PORT: '9123' }), '', `bind host ${host}`);
  }
  assert.equal(resolveEffectiveBaseUrl('', { CALLI_PUBLIC_URL: 'https://public.example', CALLI_HOST: '127.0.0.1' }), 'https://public.example');
});

test('tool counts require a real turn id and count only matching tool starts', () => {
  const events = [
    { type: 'tool.start', turnId: 'turn-1' },
    { type: 'tool.start', turnId: null },
    { type: 'tool.end', turnId: 'turn-1' },
  ] as unknown as StoredEvent[];
  assert.equal(turnToolCount(events, null), 0);
  assert.equal(turnToolCount(events, 'turn-1'), 1);
});
async function setup(options: { executable?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-push-'));
  const log = join(dir, 'calls'), config = join(dir, 'config'); writeFileSync(log, ''); writeFileSync(config, '{}');
  const store = new Store(dir);
  const adapters = new Map([['claude', new ClaudeAcpAdapter([process.execPath, resolve('test/fixtures/fake-acp.mjs')])]]);
  const manager = new ThreadManager(store, adapters, new Workdirs([dir], join(dir, 'dirs')), new AttachmentStore(dir));
  let now = Date.now();
  const push = new PushService(store, manager, { executable: resolve('test/fixtures/fake-lark-cli.mjs'), timeoutMs: 1000, retryMs: 1, ...options,
    env: { ...process.env, FAKE_LARK_LOG: log, FAKE_LARK_CONFIG: config, CALLI_TOKEN: 'secret', CALLI_TOKEN: 'secret', CALLI_TOOLS_KEY: 'secret', CALLI_OTHER: 'secret', ...options.env }, now: () => now });
  const service = new BorrowingService(store, manager, adapters, dir, join(dir, 'tools.sock'));
  const socket = borrowingServer(service); await listenPrivate(socket, service.socket);
  const server = createHttpServer({ manager, push, token: 'test', version: 'test', webDir: null });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const thread = await manager.createThread({ agent: 'claude', cwd: dir, title: 'Reminder' });
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(x => JSON.parse(x));
  const sent = () => calls().filter(x => x.args[0] === 'im');
  const emit = (type: EventType, data: Record<string, unknown> = {}, turnId = 'turn') => (manager as any).emitThreadEvent(thread.id, turnId, type, data);
  const api = (path: string, method = 'GET', body?: unknown) => fetch(base + '/api/push/' + path, { method, headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const cli = (args: string[], extra = {}) => exec(process.execPath, [resolve('bin/calli'), ...args], { env: { ...process.env, ...service.environment(thread.id), ...extra } });
  return { dir, store, manager, push, service, thread, base, emit, api, cli, calls, sent, config, advance: (ms: number) => { now += ms; }, async close() {
    push.dispose(); await service.dispose(); await manager.shutdown();
    await new Promise<void>(r => socket.close(() => r())); await new Promise<void>(r => server.close(() => r())); store.close(); rmSync(dir, { recursive: true, force: true });
  } };
}
test('push settings persist, test uses bot argv/stdin, safe links, scrubbed environment and metadata only', async () => {
  const h = await setup(); try {
    assert.equal((await (await h.api('settings')).json()).enabled, false);
    assert.equal((await (await h.api('settings')).json()).recipient, 'test-recipient');
    assert.equal((await h.api('settings', 'PUT', { baseUrl: 'https://example.invalid/?token=secret' })).status, 400);
    assert.equal((await h.api('settings', 'PUT', { enabled: true, baseUrl: 'https://example.invalid' })).status, 200);
    h.emit('turn.started'); h.emit('approval.request', { approvalId: 'a', title: 'private command' });
    await wait(() => h.sent().length === 1);
    const call = h.sent()[0]; assert.deepEqual(call.args.slice(0, 8), ['im', '+messages-send', '--as', 'bot', '--user-id', 'test-recipient', '--msg-type', 'interactive']);
    assert.equal(call.args[8], '--content'); assert.equal(call.args[9], '-');
    assert.equal(call.args[10], '--idempotency-key'); assert.match(call.args[11], /^[0-9a-f]{44}$/);
    const interactive = JSON.parse(call.input); assert.equal(interactive.schema, '2.0');
    assert.match(call.input, /等你批准/); assert.match(call.input, new RegExp(`/#/thread/${h.thread.id}`)); assert.ok(call.input.includes('private command'), 'CLI cards show the tool name; privacy mode hides it');
    assert.ok(h.calls().every(c => c.credentials.length === 0));
    assert.equal((await h.api('test', 'POST')).status, 202); await wait(() => h.sent().length === 2);
    assert.equal(h.store.hubSetting<any>('push', {}).enabled, true);
    assert.equal((await (await h.api('status?summary=true')).json()).records.length, 1);
    assert.equal((await (await h.api('status')).json()).records.length, 2);
  } finally { await h.close(); }
});
test('auto-resolved readonly gate approvals never join waits or send a Feishu approval card', async () => {
  const h = await setup(); try {
    h.push.putSettings({ enabled: true, waiting: true });
    h.emit('turn.started', { proactive: true });
    h.emit('approval.request', { approvalId: 'readonly-auto', title: 'git status', autoResolved: true });
    assert.equal((h.push as any).waits.get(h.thread.id)?.size ?? 0, 0, 'auto-resolved requests are not pending waits');
    h.emit('approval.resolved', {
      approvalId: 'readonly-auto', decision: { optionId: 'allow' },
      answeredBy: { kind: 'readonly_gate', reason: '只读 git status' },
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(h.sent().length, 0);
    assert.equal((h.push as any).resolvedIds.size, 0, 'a gate resolution without a card does not consume resolution-id history');

    h.emit('approval.request', { approvalId: 'needs-human', title: 'python3 -c inline' });
    await wait(() => h.sent().length === 1);
    assert.match(h.sent()[0].input, /等你批准/);
  } finally { await h.close(); }
});

test('status exposes the auto address without persisting it, and cards use it', async () => {
  const h = await setup({ env: { CALLI_PUBLIC_URL: '', CALLI_HOST: '203.0.113.7', CALLI_PORT: '9123' } });
  try {
    const status = await (await h.api('status?summary=true')).json();
    assert.equal(status.resolvedBaseUrl, 'http://203.0.113.7:9123');
    const connection = await (await h.api('connection')).json();
    assert.equal(connection.resolvedBaseUrl, 'http://203.0.113.7:9123');
    assert.equal((await (await h.api('settings')).json()).baseUrl, '');

    h.push.putSettings({ enabled: true });
    assert.equal(h.store.hubSetting<any>('push', {}).baseUrl, '', 'saving another setting must not persist the derived URL');
    h.push.sendDecisionBrief('auto-base', '自动地址', '正文', h.thread.id);
    await wait(() => h.sent().length === 1);
    assert.ok(h.sent()[0].input.includes(`http://203.0.113.7:9123/#/thread/${h.thread.id}`));
  } finally { await h.close(); }
});

test('cliProfile is validated and prepended to every legacy CLI invocation', async () => {
  const h = await setup(); try {
    assert.equal(h.push.putSettings({ cliProfile: 'calli' }).cliProfile, 'calli');
    assert.throws(() => h.push.putSettings({ cliProfile: 'bad profile' }), /invalid cliProfile/);
    h.push.test();
    await wait(() => h.calls().some(c => c.args.includes('+messages-send')));
    for (const call of h.calls()) assert.deepEqual(call.args.slice(0, 2), ['--profile', 'calli']);
  } finally { await h.close(); }
});

test('live trigger matrix excludes normal completion, historical/terminal/control/cancelled/interrupted/member failures', async () => {
  const h = await setup(); try {
    h.push.putSettings({ enabled: true, scheduled: true });
    for (const [i, origin, type, end] of [
      [0, {}, 'turn.done', {}], [1, { imported: true }, 'turn.error', {}], [2, { fromTerminal: true }, 'turn.error', {}],
      [3, { control: true }, 'turn.error', {}], [4, {}, 'turn.done', { stopReason: 'cancelled' }],
      [5, {}, 'turn.error', { code: 'interrupted' }], [6, { coordination: {} }, 'turn.error', {}],
    ] as Array<[number, Record<string, unknown>, EventType, Record<string, unknown>]>) {
      h.emit('turn.started', origin, String(i)); h.emit(type, end, String(i));
    }
    assert.equal((await h.push.status()).records.length, 0);
    h.emit('turn.started', {}, 'error'); h.emit('turn.error', { message: 'private error token=supersecretvalue' }, 'error');
    h.emit('turn.started', { scheduled: true }, 'schedule'); h.emit('turn.done', {}, 'schedule');
    h.emit('turn.started', {}, 'input'); h.emit('input.request', { inputId: 'q' }, 'input');
    h.emit('input.request', { inputId: 'q' }, 'input'); h.emit('input.resolved', { inputId: 'q' }, 'input');
    h.emit('input.request', { inputId: 'p', kind: 'plan' }, 'input');
    await wait(() => h.sent().length === 4);
    assert.deepEqual((await h.push.status()).records.map(r => r.kind), ['plan', 'question', 'scheduled', 'failure']);
    assert.ok(h.sent().every(c => !c.input.includes('supersecretvalue')), 'failure cards redact credentials before leaving the host');
  } finally { await h.close(); }
});
test('notice and global limits drop excess work and retain only twenty records', async () => {
  const h = await setup(); try {
    h.push.putSettings({ enabled: true }); h.manager.notice(h.thread.id, 'hello'); h.manager.notice(h.thread.id, 'again');
    assert.equal((await h.push.status()).dropped, 1);
    h.advance(60001); h.manager.notice(h.thread.id, 'next minute');
    for (let i = 0; i < 30; i++) h.push.test();
    const status = await h.push.status(); assert.equal(status.dropped, 3); assert.equal(status.records.length, 20);
  } finally { await h.close(); }
});
for (const mode of ['fail', 'timeout']) test(`push ${mode} retries twice with identical idempotency key`, async () => {
  const h = await setup({ timeoutMs: mode === 'timeout' ? 250 : 1000 }); try {
    writeFileSync(h.config, JSON.stringify({ [mode]: true })); h.push.test();
    await wait(() => h.sent().length === 3); await wait(async () => (await h.push.status()).records[0].result === 'failed');
    assert.equal(new Set(h.sent().map(c => c.args.at(-1))).size, 1);
    assert.ok(h.sent().every(c => /^[0-9a-f]{44}$/.test(c.args.at(-1))));
    assert.equal(h.sent()[0].args[6], '--msg-type');
    assert.equal(h.sent()[1].args[6], '--markdown', 'card failure falls back to Markdown');
    assert.ok(!(await h.push.status()).records[0].reason!.includes('untrusted'));
  } finally { await h.close(); }
});
test('CLI hashes long record keys to 44 characters and sends decision briefs as interactive cards', async () => {
  const h = await setup(); try {
    h.push.putSettings({ enabled: true, baseUrl: 'https://example.invalid' });
    const longKey = `decision:${'x'.repeat(120)}`;
    const record = h.push.sendDecisionBrief(longKey, '是否合并', '**是否合并**\n1. 合并（推荐）\n2. 暂缓', null)!;
    await wait(() => h.sent().length === 1);
    await wait(() => record.result === 'sent');
    const call = h.sent()[0];
    assert.equal(call.args[6], '--msg-type'); assert.equal(call.args[7], 'interactive');
    const key = call.args.at(-1);
    assert.match(key, /^[0-9a-f]{44}$/);
    assert.ok(!call.args.includes(longKey));
    const card = JSON.parse(call.input);
    assert.equal(card.schema, '2.0');
    assert.ok(call.input.includes('决策简报'));
    assert.ok(!call.input.includes('"tag":"form"'));
  } finally { await h.close(); }
});
test('remote research turns accept a visible bubble and proactive origin without pretending to be a person', async () => {
  const h = await setup(); try {
    let received: any;
    (h.manager as any).startTurn = async (_id: string, input: unknown) => { received = input; return { turnId: 'turn-remote' }; };
    const response = await fetch(`${h.base}/api/threads/${h.thread.id}/turns`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hidden research prompt', displayText: '来自飞书的调研', proactive: true }),
    });
    assert.equal(response.status, 202);
    assert.equal(received.text, 'hidden research prompt');
    assert.equal(received.displayText, '来自飞书的调研');
    assert.equal(received.proactive, true);
    assert.equal(received.fromUser, undefined);
  } finally { await h.close(); }
});

test('research cards cancel the pending AgentDone and mark the thread as recently pushed', async () => {
  const h = await setup(); try {
    h.push.putSettings({ enabled: true, baseUrl: 'https://example.invalid', done: 'always', doneDelaySeconds: 60 });
    h.emit('turn.started'); h.emit('turn.done');
    assert.equal((h.push as any).doneTimers.has(h.thread.id), true);
    const record = h.push.sendResearchBrief(`research:${h.thread.id}:turn`, '[调研] 示例', '结论', h.thread.id)!;
    assert.equal(record.result, 'queued');
    assert.equal((h.push as any).doneTimers.has(h.thread.id), false);
    assert.equal((h.push as any).lastThreadPush.has(h.thread.id), true);
    await wait(() => h.sent().length === 1);
    const card = JSON.parse(h.sent()[0].input);
    assert.equal(card.schema, '2.0');
    assert.ok(h.sent()[0].input.includes('结论'));
    assert.ok(h.sent()[0].input.includes(`/#/thread/${h.thread.id}`));
    assert.ok(!h.sent()[0].input.includes('?machine='));
    h.push.sendResearchBrief('research:remote-1:turn', '[调研] 远端', '远端结论', 'remote-1', 'devbox');
    await wait(() => h.sent().length === 2);
    assert.ok(h.sent()[1].input.includes('/#/thread/remote-1?machine=devbox'));
  } finally { await h.close(); }
});

test('CLI completion cards omit the reply-to-continue hint because CLI has no inbound listener', async () => {
  const h = await setup(); try {
    h.push.putSettings({
      enabled: true,
      baseUrl: 'https://example.invalid',
      done: 'always',
      doneDelaySeconds: 0,
      quietHours: { enabled: false, start: '00:00', end: '00:00', timeZone: 'Asia/Shanghai' },
    });
    h.emit('turn.started', {}, 'done-cli');
    h.store.updateThread(h.thread.id, { unread: true });
    h.emit('turn.done', {}, 'done-cli');
    await wait(() => h.sent().length === 1);
    await wait(async () => (await h.push.status()).records.some(record => record.kind === 'done' && record.result === 'sent'));
    const call = h.sent()[0];
    assert.equal(call.args[6], '--msg-type'); assert.equal(call.args[7], 'interactive');
    const card = JSON.parse(call.input);
    assert.equal(card.header.template, 'green');
    assert.ok(!call.input.includes('直接回复这张卡'), 'CLI users must not be told to reply when no WebSocket listener exists');
  } finally { await h.close(); }
});
test('missing CLI and unavailable bot are explicit and never send; restart never replays history', async () => {
  const h = await setup({ executable: '/nonexistent/lark-cli' }); try {
    assert.equal((await h.push.status()).cli, false); h.push.test();
    await wait(async () => (await h.push.status()).records[0].result === 'failed'); assert.equal(h.sent().length, 0);
  } finally { await h.close(); }
  const j = await setup(); try {
    writeFileSync(j.config, '{"ready":false}'); j.push.test();
    await wait(async () => (await j.push.status()).records[0].result === 'failed'); assert.equal(j.sent().length, 0);
    j.push.dispose(); const fresh = new PushService(j.store, j.manager); fresh.dispose();
  } finally { await j.close(); }
});
test('real notify CLI authenticates its own thread, enforces Unicode length, accepts stdin and marks unread', async () => {
  const h = await setup(); try {
    const file = join(h.dir, 'notice'); writeFileSync(file, 'hello'); await h.cli(['notify', '--text-file', file]);
    assert.equal(h.store.getThread(h.thread.id)?.unread, true); assert.equal(h.store.listEventsOfType(h.thread.id, 'agent.notice')[0].data.text, 'hello');
    await assert.rejects(h.cli(['notify', '--text-file', file], { CALLI_TOOLS_KEY: 'wrong' }), /credentials/);
    const fromStdin = await new Promise<string>((resolveInput, reject) => {
      const child = execFile(process.execPath, [resolve('bin/calli'), 'notify', '--text-file', '-'], { env: { ...process.env, ...h.service.environment(h.thread.id) } }, (error, stdout) => error ? reject(error) : resolveInput(stdout));
      child.stdin!.end('stdin notice');
    });
    assert.equal(JSON.parse(fromStdin).data.text, 'stdin notice');
    writeFileSync(file, ' '); await assert.rejects(h.cli(['notify', '--text-file', file]), /1–500/);
    writeFileSync(file, '😀'.repeat(501)); await assert.rejects(h.cli(['notify', '--text-file', file]), /1–500/);
    writeFileSync(file, '😀'.repeat(500)); await h.cli(['notify', '--text-file', file]);
    await assert.rejects(h.service.command('operator', { op: 'notify', text: 'bad' }), /thread-scoped/);
    assert.equal(h.sent().length, 0);
  } finally { await h.close(); }
});

test('a background question neither waits nor fails out loud', async () => {
  const h = await setup(); try {
    h.push.putSettings({ enabled: true, waiting: true, failure: true });
    h.emit('turn.started', { background: true });
    h.emit('approval.request', { approvalId: 'a' });
    h.emit('input.request', { inputId: 'i' });
    h.emit('turn.error', { message: 'the naming agent hung' });
    await new Promise(r => setTimeout(r, 150));
    assert.equal(h.sent().length, 0, 'nothing a background turn does is pushed');
  } finally { await h.close(); }
});

test('category switches, quiet completion and imported waiting do not enqueue; notices use explicit agent attribution', async () => {
  const h = await setup(); try {
    h.push.putSettings({ enabled: true, waiting: false, failure: false, notice: false, scheduled: false });
    h.emit('turn.started'); h.emit('approval.request', { approvalId: 'a' }); h.emit('turn.error'); h.manager.notice(h.thread.id, 'muted');
    h.emit('turn.started', { scheduled: true }); h.emit('turn.done');
    assert.equal((await h.push.status()).records.length, 0);
    h.push.putSettings({ waiting: true, scheduled: true, notice: true });
    h.emit('turn.started', { imported: true }, 'historical'); h.emit('input.request', { inputId: 'old' }, 'historical');
    h.emit('turn.started', { scheduled: true }, 'quiet'); h.emit('turn.done', { quiet: true }, 'quiet');
    assert.equal((await h.push.status()).records.length, 0);
    h.manager.notice(h.thread.id, 'Read this'); await wait(() => h.sent().length === 1);
    assert.match(h.sent()[0].input, /通知你/); assert.match(h.sent()[0].input, /来自 agent：Read this/);
    assert.ok(!h.sent()[0].input.includes('打开：'));
  } finally { await h.close(); }
});

test('supervised topic child branches are muted for raw pushes and roll up into one consolidated root push with fallback', async () => {
  const prevFallback = process.env.CALLI_TOPIC_PUSH_FALLBACK_MS;
  process.env.CALLI_TOPIC_PUSH_FALLBACK_MS = '80';
  const h = await setup();
  try {
    h.push.putSettings({ enabled: true, waiting: true, failure: true, notice: true, scheduled: true, baseUrl: 'https://example.invalid' });
    const root = h.thread;
    const supervisedChild = await h.manager.createThread({
      agent: 'claude',
      cwd: h.dir,
      title: '受督办子分支',
      forkGroup: root.id,
      forkKind: 'fork',
      supervised: true,
    });
    const manualFork = await h.manager.createThread({
      agent: 'claude',
      cwd: h.dir,
      title: '手动分叉',
      forkGroup: root.id,
      forkKind: 'fork',
    });
    const emitOn = (threadId: string, type: EventType, data: Record<string, unknown> = {}, turnId = 't1') =>
      (h.manager as any).emitThreadEvent(threadId, turnId, type, data);

    // 1. Supervised child mutes raw failure, scheduled completion, agent.notice (also no unread), and resolved waiting.
    emitOn(supervisedChild.id, 'turn.started', {}, 'err-1');
    emitOn(supervisedChild.id, 'turn.error', { message: 'transient child error' }, 'err-1');
    emitOn(supervisedChild.id, 'turn.started', { scheduled: true }, 'sched-1');
    emitOn(supervisedChild.id, 'turn.done', {}, 'sched-1');
    h.manager.notice(supervisedChild.id, 'child raw notice');
    assert.equal(h.store.getThread(supervisedChild.id)?.unread, false, 'muted supervised child notice must not mark child unread');

    // A waiting request resolved before fallback timeout sends zero pushes.
    emitOn(supervisedChild.id, 'turn.started', {}, 'wait-resolved');
    emitOn(supervisedChild.id, 'approval.request', { approvalId: 'sup-a1', title: 'run tests' }, 'wait-resolved');
    emitOn(supervisedChild.id, 'approval.resolved', { approvalId: 'sup-a1' }, 'wait-resolved');
    await new Promise(r => setTimeout(r, 140));
    assert.equal(h.sent().length, 0, 'all raw pushes on supervised child stay muted');

    // 2. Unsupervised manual fork keeps normal standalone push behavior.
    emitOn(manualFork.id, 'turn.started', {}, 'manual-err');
    emitOn(manualFork.id, 'turn.error', { message: 'manual fail' }, 'manual-err');
    await wait(() => h.sent().length === 1);
    assert.match(h.sent()[0].input, /一轮失败 · 手动分叉/);
    assert.match(h.sent()[0].input, new RegExp(`/#/thread/${manualFork.id}`));

    // 3. Supervised child with genuinely stuck pending input triggers ONE deterministic fallback push pointing to the topic root.
    emitOn(supervisedChild.id, 'turn.started', {}, 'wait-stuck');
    const pendingPromise = h.manager.inputs.request(supervisedChild.id, 'wait-stuck', {
      id: 'sup-q1',
      title: '是否推送到远端',
      kind: 'question',
      questions: [{ id: 'q1', question: '确认推送？', options: [{ value: 'yes', label: '推送' }] }],
    });
    await wait(() => h.sent().length === 2);
    assert.match(h.sent()[1].input, /督办待你处理 · Reminder/);
    assert.match(h.sent()[1].input, /受督办子分支/);
    assert.match(h.sent()[1].input, new RegExp(`/#/thread/${root.id}`));
    h.manager.inputs.cancel(supervisedChild.id, 'sup-q1', true);
    await pendingPromise;

    // 4. Supervisor explicit finish(--visibility user) pushes ONE consolidated summary pointing to root and suppresses child fallback.
    emitOn(supervisedChild.id, 'turn.started', {}, 'wait-sup-handled');
    const handledPromise = h.manager.inputs.request(supervisedChild.id, 'wait-sup-handled', {
      id: 'sup-q2',
      title: '红线确认',
      kind: 'question',
      questions: [{ id: 'q1', question: '确认删除？', options: [{ value: 'no', label: '取消' }] }],
    });
    h.manager.topicSupervision.finish(root.id, {
      visibility: 'user',
      summary: '子分支触发红线删除确认，已暂停等待你拍板',
    });
    await wait(() => h.sent().length === 3);
    assert.match(h.sent()[2].input, /督办待你处理 · Reminder/);
    assert.match(h.sent()[2].input, /红线删除确认/);
    assert.match(h.sent()[2].input, new RegExp(`/#/thread/${root.id}`));
    // Fallback timer for sup-q2 was cleared by supervisor push -> still only 3 pushes after waiting past timeout.
    await new Promise(r => setTimeout(r, 140));
    assert.equal(h.sent().length, 3);
    h.manager.inputs.cancel(supervisedChild.id, 'sup-q2', true);
    await handledPromise;

    // 5. Silent supervision wake turn never pushes; settled non-silent supervision wake turn pushes ONE summary automatically.
    await h.manager.topicSupervision.accept(root.id, { target: supervisedChild.id, note: '单测通过' });
    emitOn(root.id, 'turn.started', { channel: { kind: 'supervise', count: 1, mode: 'watch', label: '督办巡检' } }, 'sup-silent');
    emitOn(root.id, 'supervision.action', { action: 'finish', visibility: 'silent', summary: '安静巡检无异常', at: new Date().toISOString() }, 'sup-silent');
    emitOn(root.id, 'turn.done', { stopReason: 'end_turn', quiet: true }, 'sup-silent');
    await new Promise(r => setTimeout(r, 60));
    assert.equal(h.sent().length, 3, 'silent supervision wake must not push');

    emitOn(root.id, 'turn.started', { channel: { kind: 'supervise', count: 1, mode: 'watch', label: '督办验收' } }, 'sup-summary');
    emitOn(root.id, 'message.delta', { text: '子分支已完成验收：16/16 单测通过，改动已核对。' }, 'sup-summary');
    emitOn(root.id, 'turn.done', { stopReason: 'end_turn' }, 'sup-summary');
    await wait(() => h.sent().length === 4);
    assert.match(h.sent()[3].input, /督办完成 · Reminder/);
    assert.match(h.sent()[3].input, /16\/16 单测通过/);
    assert.match(h.sent()[3].input, new RegExp(`/#/thread/${root.id}`));

    // 6. Removing supervision immediately unmutes the child for standalone pushes.
    await h.manager.updateThread(supervisedChild.id, { supervised: false });
    emitOn(supervisedChild.id, 'turn.started', {}, 'after-unsupervise');
    emitOn(supervisedChild.id, 'turn.error', { message: 'standalone failure' }, 'after-unsupervise');
    await wait(() => h.sent().length === 5);
    assert.match(h.sent()[4].input, /一轮失败 · 受督办子分支/);

    // 7. A worker spawned under a manual handoff continuation routes fallback pushes to the handoff session (not the stale root).
    const handoff = await h.manager.createThread({
      agent: 'claude',
      cwd: h.dir,
      title: '续接主会话',
      forkedFrom: root.id,
      forkGroup: root.id,
      forkKind: 'handoff',
    });
    const handoffWorker = await h.manager.createThread({
      agent: 'claude',
      cwd: h.dir,
      title: '续接派出的子分支',
      forkedFrom: handoff.id,
      forkGroup: root.id,
      forkKind: 'fork',
      supervised: true,
    });
    emitOn(handoffWorker.id, 'turn.started', {}, 'handoff-wait');
    const handoffPending = h.manager.inputs.request(handoffWorker.id, 'handoff-wait', {
      id: 'handoff-q1',
      title: '续接子分支待确认',
      kind: 'question',
      questions: [{ id: 'q1', question: '确认？', options: [{ value: 'yes', label: '确认' }] }],
    });
    await wait(() => h.sent().length === 6);
    assert.match(h.sent()[5].input, /督办待你处理 · 续接主会话/);
    assert.match(h.sent()[5].input, new RegExp(`/#/thread/${handoff.id}`));
    h.manager.inputs.cancel(handoffWorker.id, 'handoff-q1', true);
    await handoffPending;
  } finally {
    if (prevFallback === undefined) delete process.env.CALLI_TOPIC_PUSH_FALLBACK_MS;
    else process.env.CALLI_TOPIC_PUSH_FALLBACK_MS = prevFallback;
    await h.close();
  }
});

test('outbound Feishu notice restores a truncated business URL from the same turn', async () => {
  const h = await setup();
  try {
    h.push.putSettings({ enabled: true, notice: true });
    h.emit('turn.started', { text: '原始输入 https://docs.example.com/doc?id=doc_1&spaceId=space_2&conversationId=conv_3' });
    h.emit('agent.notice', { text: '看这个链接 https://docs.example.com/doc?id=doc_1。' });
    await wait(() => h.sent().some(call => String(call.input ?? '').includes('spaceId=space_2')));
    const call = h.sent().find(item => String(item.input ?? '').includes('spaceId=space_2'))!;
    assert.match(call.input, /conversationId=conv_3/);
    assert.match(call.input, /doc_1/);
  } finally {
    await h.close();
  }
});

test('sendGoalLoopAlert pushes blocked/done cards once, dedupes repeats, and stays silent on managedByHub', async () => {
  const h = await setup();
  try {
    h.push.putSettings({ enabled: true, baseUrl: 'https://example.invalid' });
    const ts = '2026-12-22T02:40:00.000Z';

    const blocked = h.push.sendGoalLoopAlert({
      threadId: h.thread.id,
      objective: '补齐红线与白名单',
      status: 'blocked',
      doneCount: 1,
      totalCount: 3,
      reason: '需要确认发布窗口',
      updatedAt: ts,
    });
    assert.equal(blocked?.result, 'queued');
    await wait(() => h.sent().length === 1);
    assert.match(h.sent()[0].input, /目标循环卡住/);
    assert.match(h.sent()[0].input, /需要确认发布窗口/);
    assert.match(h.sent()[0].input, /1\/3/);
    assert.match(h.sent()[0].input, new RegExp(`/#/thread/${h.thread.id}`));

    // Duplicate alert key is suppressed.
    const dup = h.push.sendGoalLoopAlert({
      threadId: h.thread.id,
      objective: '补齐红线与白名单',
      status: 'blocked',
      doneCount: 1,
      totalCount: 3,
      reason: '需要确认发布窗口',
      updatedAt: ts,
    });
    assert.equal(dup, null);
    assert.equal(h.sent().length, 1);

    // GoalLoopEngine end-to-end: intermediate progress stays silent, done pushes once.
    h.manager.goalLoop.put(h.thread.id, {
      objective: '联动测试目标',
      status: 'active',
      autoAdvance: false,
      items: [{ id: 't1', title: '步骤一' }, { id: 't2', title: '步骤二' }],
    });
    h.manager.goalLoop.updateItem(h.thread.id, 't1', { status: 'done' });
    assert.equal(h.sent().length, 1);
    h.manager.goalLoop.updateItem(h.thread.id, 't2', { status: 'done' });
    await wait(() => h.sent().length === 2);
    assert.match(h.sent()[1].input, /目标循环已完成/);
    assert.match(h.sent()[1].input, /2\/2/);
  } finally {
    await h.close();
  }

  const follower = await setup({ managedByHub: true });
  try {
    follower.push.putSettings({ enabled: true, baseUrl: 'https://example.invalid' });
    const dropped = follower.push.sendGoalLoopAlert({
      threadId: follower.thread.id,
      objective: '从节点静默测试',
      status: 'blocked',
      doneCount: 0,
      totalCount: 1,
      reason: '不应外发',
      updatedAt: '2026-12-22T02:41:00.000Z',
    });
    assert.equal(dropped?.result, 'dropped');
    assert.equal(dropped?.reason, 'managed_by_hub');
    assert.equal(follower.sent().length, 0);
  } finally {
    await follower.close();
  }
});
