import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createHttpServer } from '../src/http.js';
import { HostRegistry, type HostInfo } from '../src/hosts.js';
import { RelayClient } from '../src/relay-client.js';
import { RemoteEventBridge, type RemoteHostEvent } from '../src/remote-events.js';
import type { ThreadManager } from '../src/threads.js';

const TOKEN = 'hub-token-0123456789';

async function waitFor<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 8_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('RemoteEventBridge subscribes over relay SSE, fans out events, caches reads, invalidates, reconnects, and cleans up', async () => {
  const root = mkdtempSync(join(tmpdir(), 'calli-remote-events-'));
  const nodeSocket = join(root, 'node.sock');

  let streamConnections = 0;
  let activeStream: ServerResponse | null = null;
  let streamClosedCount = 0;
  let threadGets = 0;
  let eventGets = 0;
  let threadTitle = 'Remote Title v1';

  const nodeServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/api/stream') {
      streamConnections++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(': keepalive\n\n');
      activeStream = res;
      res.on('close', () => {
        streamClosedCount++;
        if (activeStream === res) activeStream = null;
      });
      return;
    }
    if (url.pathname === '/api/threads/t1') {
      threadGets++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 't1',
        title: threadTitle,
        agent: 'pi',
        cwd: '/tmp',
        status: 'idle',
        archivedAt: null,
        unread: true,
        snoozedUntil: null,
        waiting: false,
        waitingReason: null,
      }));
      return;
    }
    if (url.pathname === '/api/threads/t1/events') {
      eventGets++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ threadId: 't1', seq: eventGets, turnId: 'turn-1', type: 'turn.done', ts: new Date().toISOString(), data: {} }]));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((r) => nodeServer.listen(nodeSocket, r));

  const hosts = new HostRegistry({ file: join(root, 'hosts.json') });
  const statusChanges: Array<{ id: string; status: HostInfo['status'] }> = [];
  hosts.onStatusChange((h) => statusChanges.push({ id: h.id, status: h.status }));

  const hubServer = createHttpServer({ manager: {} as ThreadManager, hosts, token: TOKEN, webDir: null, version: 'hub-test' });
  await new Promise<void>((r) => hubServer.listen(0, '127.0.0.1', r));
  const hubBase = `http://127.0.0.1:${(hubServer.address() as AddressInfo).port}`;

  const added = hosts.add({ label: 'Devbox' });
  assert.equal(hosts.infoOf(added.id)?.status, 'offline');
  assert.equal(hosts.infoOf('unknown'), null);

  const bridge = new RemoteEventBridge(hosts, { retryMinMs: 40, retryMaxMs: 200, cacheTtlMs: 30_000 });
  const subA: RemoteHostEvent[] = [];
  const subB: RemoteHostEvent[] = [];
  const offA = bridge.subscribe((ev) => subA.push(ev));
  bridge.subscribe((ev) => subB.push(ev));
  bridge.start();

  const relay = new RelayClient({ hubUrl: hubBase, token: added.token, socket: nodeSocket, version: 'node-test', retryMs: 40 });
  relay.start();

  try {
    await waitFor(() => statusChanges.some((s) => s.id === added.id && s.status === 'online'));
    await waitFor(() => activeStream !== null);

    // Chunked SSE including malformed line, comment, turn.cancelled, and agent.notice
    const chunk1 = 'data: {"threadId":"t1","seq":1,"turnId":"turn-1","type":"turn.canc';
    const chunk2 = 'elled","ts":"2026-12-21T00:00:00.000Z","data":{}}\n\n';
    const chunk3 = ': ignored comment\ndata: not-json\n\ndata: {"threadId":"t1","seq":2,"turnId":"turn-1","type":"agent.notice","ts":"2026-12-21T00:00:01.000Z","data":{"text":"hello"}}\n\n';
    activeStream!.write(chunk1);
    activeStream!.write(chunk2);
    activeStream!.write(chunk3);

    await waitFor(() => subA.length === 2 && subB.length === 2);
    assert.equal(subA[0]!.hostId, added.id);
    assert.equal(subA[0]!.hostLabel, 'Devbox');
    assert.equal(subA[0]!.event.type, 'turn.cancelled');
    assert.equal(subA[1]!.event.type, 'agent.notice');
    assert.equal(subB[1]!.event.data.text, 'hello');

    // Unsubscribe stops delivery to subA while subB keeps receiving
    offA();

    // Light caching works for getThread and listThreadEvents
    const t1 = await bridge.getThread(added.id, 't1');
    const t1Cached = await bridge.getThread(added.id, 't1');
    assert.equal(t1.title, 'Remote Title v1');
    assert.equal(t1Cached.title, 'Remote Title v1');
    assert.equal(threadGets, 1);

    const e1 = await bridge.listThreadEvents(added.id, 't1', { tail: true });
    const e1Cached = await bridge.listThreadEvents(added.id, 't1', { tail: true });
    assert.equal(e1.length, 1);
    assert.equal(e1Cached[0]!.seq, 1);
    assert.equal(eventGets, 1);

    // thread.updated invalidates cache
    threadTitle = 'Remote Title v2';
    activeStream!.write('data: {"threadId":"t1","seq":3,"turnId":null,"type":"thread.updated","ts":"2026-12-21T00:00:02.000Z","data":{}}\n\n');
    await waitFor(() => subB.length === 3);
    assert.equal(subA.length, 2);

    const t1Fresh = await bridge.getThread(added.id, 't1');
    assert.equal(t1Fresh.title, 'Remote Title v2');
    assert.equal(threadGets, 2);
    const e1Fresh = await bridge.listThreadEvents(added.id, 't1', { tail: true });
    assert.equal(e1Fresh[0]!.seq, 2);
    assert.equal(eventGets, 2);

    // Unexpected SSE end triggers backoff reconnect while host remains online
    const prevConnections = streamConnections;
    activeStream!.end();
    await waitFor(() => streamConnections > prevConnections && activeStream !== null);
    activeStream!.write('data: {"threadId":"t1","seq":4,"turnId":"turn-2","type":"turn.done","ts":"2026-12-21T00:00:03.000Z","data":{}}\n\n');
    await waitFor(() => subB.length === 4);
    assert.equal(subB[3]!.event.type, 'turn.done');

    // Removing the host emits offline and aborts the active SSE stream
    const closedBeforeRemove = streamClosedCount;
    hosts.remove(added.id);
    await waitFor(() => statusChanges.some((s) => s.id === added.id && s.status === 'offline'));
    await waitFor(() => streamClosedCount > closedBeforeRemove);

    // No reconnects after removal
    const countAfterRemove = streamConnections;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(streamConnections, countAfterRemove);
  } finally {
    relay.stop();
    bridge.dispose();
    hosts.dispose();
    hubServer.closeAllConnections();
    nodeServer.closeAllConnections();
    await new Promise((r) => hubServer.close(r));
    await new Promise((r) => nodeServer.close(r));
    rmSync(root, { recursive: true, force: true });
  }
});

test('RemoteEventBridge decodes multi-byte UTF-8 Chinese split across SSE Buffer chunks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'calli-remote-events-utf8-'));
  const nodeSocket = join(root, 'node.sock');
  let activeStream: ServerResponse | null = null;

  const nodeServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(': ok\n\n');
      activeStream = res;
      res.on('close', () => { if (activeStream === res) activeStream = null; });
      return;
    }
    if (url.pathname === '/api/threads') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => nodeServer.listen(nodeSocket, r));

  const hosts = new HostRegistry({ file: join(root, 'hosts.json') });
  const hubServer = createHttpServer({ manager: {} as ThreadManager, hosts, token: TOKEN, webDir: null, version: 'hub-test' });
  await new Promise<void>((r) => hubServer.listen(0, '127.0.0.1', r));
  const hubBase = `http://127.0.0.1:${(hubServer.address() as AddressInfo).port}`;

  const added = hosts.add({ label: 'UTF8Node' });
  const bridge = new RemoteEventBridge(hosts, { retryMinMs: 40, retryMaxMs: 200, cacheTtlMs: 30_000 });
  const received: RemoteHostEvent[] = [];
  bridge.subscribe((ev) => received.push(ev));
  bridge.start();

  const relay = new RelayClient({ hubUrl: hubBase, token: added.token, socket: nodeSocket, version: 'node-test', retryMs: 40 });
  relay.start();

  try {
    await waitFor(() => activeStream !== null);
    const text = '中文跨块测试：部署到生产环境前需要人工确认';
    const raw = Buffer.from(`data: ${JSON.stringify({
      threadId: 't-utf8',
      seq: 1,
      turnId: 'turn-1',
      type: 'agent.notice',
      ts: '2026-12-21T00:00:00.000Z',
      data: { text },
    })}\n\n`, 'utf8');

    // Split directly inside a 3-byte UTF-8 Chinese character boundary.
    const chineseIndex = raw.indexOf(Buffer.from('中', 'utf8'));
    assert.ok(chineseIndex > 0);
    const part1 = raw.subarray(0, chineseIndex + 1);
    const part2 = raw.subarray(chineseIndex + 1, chineseIndex + 5);
    const part3 = raw.subarray(chineseIndex + 5);

    activeStream!.write(part1);
    await new Promise((r) => setTimeout(r, 15));
    activeStream!.write(part2);
    await new Promise((r) => setTimeout(r, 15));
    activeStream!.write(part3);

    await waitFor(() => received.length === 1);
    assert.equal(received[0]!.event.data.text, text);
  } finally {
    relay.stop();
    bridge.dispose();
    hosts.dispose();
    hubServer.closeAllConnections();
    nodeServer.closeAllConnections();
    await new Promise((r) => hubServer.close(r));
    await new Promise((r) => nodeServer.close(r));
    rmSync(root, { recursive: true, force: true });
  }
});
