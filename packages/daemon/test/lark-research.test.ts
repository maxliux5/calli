import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import type { StoredEvent } from '../src/events.js';
import type { LarkResearchContext } from '../src/channels/lark-self-trigger.js';
import {
  LarkResearchCoordinator,
  MENTION_REUSE_WINDOW_MS,
  REMOTE_RESEARCH_INDEX_KEY,
  findReusableResearchThread,
  type ResearchReuseCandidate,
} from '../src/lark-research.js';

const T0 = Date.parse('2026-12-20T00:00:00.000Z');

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function makeContext(overrides: Partial<LarkResearchContext['trigger']> & {
  kind?: 'self_trigger' | 'mention_draft';
  title?: string;
} = {}): LarkResearchContext {
  const { kind = 'mention_draft', title = '[调研] 测试问题', ...triggerPatch } = overrides;
  return {
    trigger: {
      id: 'om_1',
      text: '请帮我查一下这个问题',
      sender: '同事A',
      senderId: 'ou_colleague_a',
      chatId: 'oc_group_alpha',
      chatName: '研发群',
      at: new Date(T0).toISOString(),
      url: null,
      threadId: null,
      rootId: null,
      parentId: null,
      ...triggerPatch,
    },
    parent: null,
    before: [],
    links: [],
    imageCount: 0,
    images: [],
    title,
    kind,
  };
}

function sqliteHarness(options: {
  hosts?: any;
  targetHost?: string;
  queueOnSecond?: boolean;
  now?: () => number;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'calli-lark-research-'));
  const store = new Store(root);
  let listener: ((event: StoredEvent) => void) | null = null;
  let seq = 0;
  let threadSeq = 0;
  let turnSeq = 0;
  let runningThreadId: string | null = null;
  const creates: any[] = [];
  const starts: Array<{ threadId: string; input: any; turnId?: string; queuedId?: string }> = [];
  const pushes: any[] = [];
  const errors: string[] = [];
  let nowMs = options.now ? options.now() : T0;
  const now = () => options.now ? options.now() : nowMs;
  let targetHost = options.targetHost ?? 'local';

  const manager = {
    personal: { resolvedSettings: async () => ({ agent: 'fixture', model: 'model-a', directory: '/tmp/fake' }) },
    lark: {
      settings: () => ({ selfTriggers: { enabled: true, phrases: ['我看看'], pollIntervalSec: 15, targetHost, cwd: null, routes: [] } }),
      mentionDraftSettings: () => ({ permissionMode: 'readonly_auto' as const }),
    },
    workdirsConfig: () => ({ scratch: true }),
    listAgents: async () => [{
      id: 'fixture',
      available: true,
      capabilities: { permissionModes: ['ask', 'auto_edit', 'full_access'], workModes: ['execute', 'plan'] },
    }],
    createThread: async (input: any) => {
      creates.push(input);
      const id = `local-${++threadSeq}`;
      const ts = new Date(now()).toISOString();
      store.createThread({
        id,
        cwd: input.cwd || '/scratch',
        agent: input.agent,
        title: input.title,
        permissionMode: input.permissionMode ?? 'ask',
        model: input.model ?? null,
        effort: null,
        researchTrigger: input.researchTrigger ?? null,
      });
      store.db.prepare('UPDATE threads SET created_at = ?, updated_at = ? WHERE id = ?').run(ts, ts, id);
      return { id };
    },
    canSeeImages: async () => false,
    checkImages: async () => undefined,
    startTurn: async (
      threadId: string,
      input: any,
      _delivery: unknown,
      _fromQueue: boolean,
      _reserved: unknown,
      beforeStart?: (turnId: string) => void,
    ) => {
      if (options.queueOnSecond && runningThreadId === threadId) {
        assert.equal(input.queue, true, 'follow-up on a running thread must request queueing');
        const queuedId = `queued-${starts.length + 1}`;
        starts.push({ threadId, input, queuedId });
        return { queued: true as const, id: queuedId };
      }
      const turnId = `turn-${++turnSeq}`;
      runningThreadId = threadId;
      starts.push({ threadId, input, turnId });
      beforeStart?.(turnId);
      const ts = new Date(now()).toISOString();
      const started = { threadId, turnId, seq: ++seq, type: 'turn.started', ts, data: { originRef: input.originRef } } as StoredEvent;
      store.appendEvent(threadId, turnId, 'turn.started', { originRef: input.originRef });
      store.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(ts, threadId);
      listener?.(started);
      return { turnId };
    },
    subscribe: (next: (event: StoredEvent) => void) => {
      listener = next;
      return () => { listener = null; };
    },
  };
  const push = { sendResearchBrief: (...args: any[]) => { pushes.push(args); return { result: 'queued' }; } };
  let coordinator = new LarkResearchCoordinator(
    store,
    manager as any,
    push as any,
    code => errors.push(code),
    options.hosts,
    { remotePollIntervalMs: 5, remoteTimeoutMs: 5_000, now },
  );

  const emitDone = (threadId: string, turnId: string, text: string) => {
    const ts = new Date(now()).toISOString();
    store.appendEvent(threadId, turnId, 'message.delta', { text });
    store.appendEvent(threadId, turnId, 'turn.done', {});
    store.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(ts, threadId);
    if (runningThreadId === threadId) runningThreadId = null;
    listener?.({ threadId, turnId, seq: ++seq, type: 'turn.done', ts, data: {} } as StoredEvent);
  };

  const startDequeued = (threadId: string, originRef: string) => {
    const turnId = `turn-${++turnSeq}`;
    runningThreadId = threadId;
    const ts = new Date(now()).toISOString();
    store.appendEvent(threadId, turnId, 'turn.started', { originRef });
    store.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(ts, threadId);
    listener?.({ threadId, turnId, seq: ++seq, type: 'turn.started', ts, data: { originRef } } as StoredEvent);
    return turnId;
  };

  return {
    store,
    creates,
    starts,
    pushes,
    errors,
    get coordinator() { return coordinator; },
    advance(ms: number) { nowMs += ms; },
    setTargetHost(host: string) { targetHost = host; },
    emitDone,
    startDequeued,
    restart(newHosts = options.hosts) {
      coordinator.dispose();
      coordinator = new LarkResearchCoordinator(
        store,
        manager as any,
        push as any,
        code => errors.push(code),
        newHosts,
        { remotePollIntervalMs: 5, remoteTimeoutMs: 5_000, now },
      );
      return coordinator;
    },
    close() {
      coordinator.dispose();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('findReusableResearchThread enforces topic, 2h window, cross-chat, sender, kind and archive boundaries', () => {
  const candidates: ResearchReuseCandidate[] = [
    {
      threadId: 't-topic-old',
      hostId: 'local',
      kind: 'mention_draft',
      chatId: 'oc_1',
      topicKey: 'thread:omt_1',
      senderId: 'ou_a',
      updatedAt: new Date(T0 - 10 * 24 * 60 * 60 * 1000).toISOString(),
    },
    {
      threadId: 't-self-topic',
      hostId: 'local',
      kind: 'self_trigger',
      chatId: 'oc_1',
      topicKey: 'thread:omt_self',
      senderId: 'ou_me',
      updatedAt: new Date(T0 - 1000).toISOString(),
    },
    {
      threadId: 't-window-active',
      hostId: 'local',
      kind: 'mention_draft',
      chatId: 'oc_1',
      senderId: 'ou_a',
      updatedAt: new Date(T0 - MENTION_REUSE_WINDOW_MS).toISOString(),
    },
    {
      threadId: 't-archived',
      hostId: 'local',
      kind: 'mention_draft',
      chatId: 'oc_1',
      topicKey: 'thread:omt_archived',
      senderId: 'ou_a',
      archivedAt: new Date(T0 - 1000).toISOString(),
      updatedAt: new Date(T0 - 1000).toISOString(),
    },
    {
      threadId: 't-other-topic',
      hostId: 'local',
      kind: 'mention_draft',
      chatId: 'oc_1',
      topicKey: 'thread:omt_other',
      senderId: 'ou_a',
      updatedAt: new Date(T0 - 5000).toISOString(),
    },
  ];

  assert.deepEqual(
    findReusableResearchThread(candidates, { kind: 'mention_draft', chatId: 'oc_1', topicKey: 'thread:omt_1', senderId: 'ou_b' }, T0),
    { candidate: candidates[0], reason: 'topic' },
    'same topic reuses regardless of age and sender',
  );
  assert.equal(
    findReusableResearchThread(candidates, { kind: 'mention_draft', chatId: 'oc_other', topicKey: 'thread:omt_1', senderId: 'ou_a' }, T0),
    null,
    'cross-chat mismatch refuses reuse even for matching topic keys',
  );
  assert.equal(
    findReusableResearchThread(candidates, { kind: 'mention_draft', chatId: 'oc_1', topicKey: 'thread:omt_self', senderId: 'ou_a' }, T0),
    null,
    'mention_draft must never reuse a writable self_trigger thread',
  );
  assert.equal(
    findReusableResearchThread(candidates, { kind: 'mention_draft', chatId: 'oc_1', topicKey: 'thread:omt_archived', senderId: 'ou_a' }, T0),
    null,
    'archived threads are never reused',
  );
  assert.deepEqual(
    findReusableResearchThread(candidates, { kind: 'mention_draft', chatId: 'oc_1', senderId: 'ou_a' }, T0),
    { candidate: candidates[4], reason: 'chat_sender_window' },
    'most recently updated active mention_draft thread wins inside 2h window',
  );
  assert.equal(
    findReusableResearchThread(candidates, { kind: 'mention_draft', chatId: 'oc_1', senderId: 'ou_a' }, T0 + MENTION_REUSE_WINDOW_MS + 1),
    null,
    'threads older than 2h are not reused without a matching topicKey',
  );
  assert.equal(
    findReusableResearchThread(candidates, { kind: 'mention_draft', chatId: 'oc_1', senderId: 'ou_different' }, T0),
    null,
    'different sender does not reuse inside window',
  );
  assert.equal(
    findReusableResearchThread(candidates, { kind: 'mention_draft', chatId: 'oc_1', topicKey: 'thread:omt_new', senderId: 'ou_a' }, T0),
    null,
    'explicit new topicKey does not merge into an unrelated non-topic window thread',
  );
  assert.equal(
    findReusableResearchThread(candidates, { kind: 'self_trigger', chatId: 'oc_1', senderId: 'ou_me' }, T0),
    null,
    'self_trigger never uses the mention 2h chat+sender window',
  );
});

test('same Lark topic reuses the same local thread indefinitely even after restart and sends one card per turn', async () => {
  const h = sqliteHarness();
  try {
    const first = await h.coordinator.start(makeContext({ id: 'om_t1', threadId: 'omt_shared', text: '问题一' }));
    assert.equal(h.creates.length, 1);
    assert.equal(first?.reused, undefined);
    assert.equal(h.creates[0].researchTrigger.topicKey, 'thread:omt_shared');
    assert.equal(h.creates[0].researchTrigger.chatId, 'oc_group_alpha');
    assert.equal(h.creates[0].researchTrigger.senderId, 'ou_colleague_a');
    h.emitDone(first!.threadId, first!.turnId, '事实核查结论：\n结论一。\n\n建议回复：\n第一轮草稿');
    assert.equal(h.pushes.length, 1);

    // Advance 3 days and simulate daemon restart.
    h.advance(3 * 24 * 60 * 60 * 1000);
    h.restart();

    const second = await h.coordinator.start(makeContext({
      id: 'om_t2',
      threadId: 'omt_shared',
      senderId: 'ou_colleague_b',
      text: '追问第二个问题',
    }));
    assert.equal(h.creates.length, 1, 'must reuse existing SQLite thread without createThread');
    assert.equal(second?.threadId, first?.threadId);
    assert.equal(second?.reused, true);
    assert.match(h.starts[1].input.text, /这是同一飞书会话\/话题中的后续追问，请结合本线程此前已查证的上下文直接续答/);
    assert.equal(h.starts[1].input.queue, true);
    h.emitDone(second!.threadId, second!.turnId, '事实核查结论：\n结论二。\n\n建议回复：\n第二轮草稿');

    assert.equal(h.pushes.length, 2, 'each reused turn pushes its own card');
    assert.notEqual(h.pushes[0][0], h.pushes[1][0], 'push keys differ by turnId');
    assert.equal(h.pushes[1][5].replyToMessageId, 'om_t2');
    assert.equal(h.pushes[1][5].draftReply, '第二轮草稿');
  } finally { h.close(); }
});

test('non-topic mentions reuse within 2h for same chat and sender, and split across >2h, sender, chat or archive', async () => {
  const h = sqliteHarness();
  try {
    const first = await h.coordinator.start(makeContext({ id: 'om_m1', text: '无话题第 1 问' }));
    assert.equal(h.creates.length, 1);

    h.advance(30 * 60 * 1000);
    const sameWindow = await h.coordinator.start(makeContext({ id: 'om_m2', text: '无话题第 2 问' }));
    assert.equal(h.creates.length, 1);
    assert.equal(sameWindow?.threadId, first?.threadId);
    assert.equal(sameWindow?.reused, true);

    const otherSender = await h.coordinator.start(makeContext({ id: 'om_m3', senderId: 'ou_colleague_b', text: '其他人问' }));
    assert.equal(h.creates.length, 2);
    assert.notEqual(otherSender?.threadId, first?.threadId);

    const otherChat = await h.coordinator.start(makeContext({ id: 'om_m4', chatId: 'oc_group_beta', text: '跨群问' }));
    assert.equal(h.creates.length, 3);
    assert.notEqual(otherChat?.threadId, first?.threadId);

    // Archive first thread: next message from same chat+sender inside 2h opens a new thread.
    h.store.updateThread(first!.threadId, { archivedAt: new Date(T0 + 40 * 60 * 1000).toISOString() });
    const afterArchive = await h.coordinator.start(makeContext({ id: 'om_m5', text: '归档后追问' }));
    assert.equal(h.creates.length, 4);
    assert.notEqual(afterArchive?.threadId, first?.threadId);

    // Advance past 2h window from afterArchive.
    h.advance(MENTION_REUSE_WINDOW_MS + 1000);
    const afterExpiry = await h.coordinator.start(makeContext({ id: 'om_m6', text: '超过两小时后' }));
    assert.equal(h.creates.length, 5);
    assert.notEqual(afterExpiry?.threadId, afterArchive?.threadId);
  } finally { h.close(); }
});

test('follow-up while local thread is running queues on the same thread and delivers both cards independently', async () => {
  const h = sqliteHarness({ queueOnSecond: true });
  try {
    const first = await h.coordinator.start(makeContext({ id: 'om_q1', text: '第一轮正在查' }));
    const second = await h.coordinator.start(makeContext({ id: 'om_q2', text: '第二轮排队追问' }));
    assert.equal(h.creates.length, 1);
    assert.equal(second?.threadId, first?.threadId);
    assert.equal(second?.reused, true);
    assert.equal(second?.queued, true);
    assert.equal(h.starts[1].input.originRef, 'lark-research:om_q2');

    // First turn completes before queued second turn starts.
    h.emitDone(first!.threadId, first!.turnId, '事实核查结论：\nA\n\n建议回复：\n草稿一');
    assert.equal(h.pushes.length, 1);
    assert.equal(h.pushes[0][5].draftReply, '草稿一');

    // Second turn dequeues with its originRef and completes.
    const secondTurnId = h.startDequeued(first!.threadId, 'lark-research:om_q2');
    h.emitDone(first!.threadId, secondTurnId, '事实核查结论：\nB\n\n建议回复：\n草稿二');
    assert.equal(h.pushes.length, 2);
    assert.equal(h.pushes[1][0], `lark-mention-draft:${first!.threadId}:${secondTurnId}`);
    assert.equal(h.pushes[1][5].draftReply, '草稿二');
  } finally { h.close(); }
});

test('remote research thread is persisted, reused across restart without rerouting, queues cleanly, and falls back when offline or archived', async () => {
  let online = true;
  let remoteArchived = false;
  let remoteRunning = false;
  let remoteThreadSeq = 0;
  let remoteEvents: StoredEvent[] = [];
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const hosts = {
    list: () => [{ id: 'devbox', label: 'Devbox', status: online ? 'online' as const : 'offline' as const }],
    call: async (_id: string, method: string, path: string, body?: any) => {
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/api/agents') {
        return [{ id: 'fixture', available: true, capabilities: { permissionModes: ['ask', 'auto_edit'] } }];
      }
      if (method === 'GET' && path === '/api/config') return { workdirs: ['/srv/work'], scratch: true };
      if (method === 'POST' && path === '/api/threads') return { id: `remote-thread-${++remoteThreadSeq}` };
      if (method === 'POST' && path === '/api/threads/remote-thread-2/turns') return { turnId: 'rt-fresh-1' };
      if (method === 'GET' && path === '/api/threads/remote-thread-2') {
        return { id: 'remote-thread-2', status: 'running', waiting: false, archivedAt: null, agent: 'fixture' };
      }
      if (method === 'GET' && path === '/api/threads/remote-thread-1') {
        return {
          id: 'remote-thread-1',
          status: remoteRunning ? 'running' : 'idle',
          waiting: false,
          archivedAt: remoteArchived ? new Date(T0).toISOString() : null,
          agent: 'fixture',
          researchTrigger: {
            phrase: '请帮我查一下这个问题',
            kind: 'mention_draft',
            readonlyAuto: true,
            chatId: 'oc_group_alpha',
            topicKey: 'thread:omt_remote',
            senderId: 'ou_colleague_a',
          },
        };
      }
      if (method === 'POST' && path === '/api/threads/remote-thread-1/turns') {
        if (!remoteRunning) {
          remoteRunning = true;
          remoteEvents.push({
            threadId: 'remote-thread-1', turnId: 'rt-1', seq: 1, type: 'turn.started',
            ts: new Date(T0).toISOString(), data: { originRef: body.originRef },
          } as StoredEvent);
          return { turnId: 'rt-1' };
        }
        return { queued: true, id: 'rq-2' };
      }
      if (method === 'GET' && path === '/api/threads/remote-thread-1/events?all') {
        return remoteEvents;
      }
      if (method === 'GET' && path === '/api/threads') return [];
      throw new Error(`unexpected remote call: ${method} ${path}`);
    },
  };

  const h = sqliteHarness({ hosts, targetHost: 'devbox' });
  try {
    const first = await h.coordinator.start(makeContext({ id: 'om_r1', threadId: 'omt_remote', text: '远端第一问' }));
    assert.equal(first?.threadId, 'remote-thread-1');
    const savedIndex = h.store.hubSetting<any[]>(REMOTE_RESEARCH_INDEX_KEY, []);
    assert.equal(savedIndex.length, 1);
    assert.equal(savedIndex[0].hostId, 'devbox');

    // Queue a second follow-up while remote turn 1 is still running: both cards must arrive independently.
    const second = await h.coordinator.start(makeContext({ id: 'om_r2', threadId: 'omt_remote', text: '远端追问' }));
    assert.equal(second?.threadId, 'remote-thread-1');
    assert.equal(second?.reused, true);
    assert.equal(second?.queued, true);
    assert.equal(calls.filter(call => call.method === 'POST' && call.path === '/api/threads').length, 1);

    // Finish turn 1 while turn 2 starts running: both cards must arrive.
    remoteEvents.push(
      { threadId: 'remote-thread-1', turnId: 'rt-1', seq: 2, type: 'message.delta', ts: new Date(T0).toISOString(), data: { text: '事实核查结论：\nR1\n\n建议回复：\n远端草稿一' } } as StoredEvent,
      { threadId: 'remote-thread-1', turnId: 'rt-1', seq: 3, type: 'turn.done', ts: new Date(T0).toISOString(), data: {} } as StoredEvent,
      { threadId: 'remote-thread-1', turnId: 'rt-2', seq: 4, type: 'turn.started', ts: new Date(T0).toISOString(), data: { originRef: 'lark-research:om_r2' } } as StoredEvent,
    );
    await waitFor(() => h.pushes.length === 1);
    assert.equal(h.pushes[0][0], 'lark-mention-draft:remote-thread-1:rt-1');
    assert.equal(h.pushes[0][4], 'devbox');
    assert.equal(h.pushes[0][5].draftReply, '远端草稿一');

    remoteEvents.push(
      { threadId: 'remote-thread-1', turnId: 'rt-2', seq: 5, type: 'message.delta', ts: new Date(T0).toISOString(), data: { text: '事实核查结论：\nR2\n\n建议回复：\n远端草稿二' } } as StoredEvent,
      { threadId: 'remote-thread-1', turnId: 'rt-2', seq: 6, type: 'turn.done', ts: new Date(T0).toISOString(), data: {} } as StoredEvent,
    );
    remoteRunning = false;
    await waitFor(() => h.pushes.length === 2);
    assert.equal(h.pushes[1][0], 'lark-mention-draft:remote-thread-1:rt-2');
    assert.equal(h.pushes[1][5].draftReply, '远端草稿二');

    // Restart coordinator and switch default target to local: reuse must still hit devbox remote-thread-1!
    h.setTargetHost('local');
    h.restart(hosts);
    const afterRestart = await h.coordinator.start(makeContext({ id: 'om_r2b', threadId: 'omt_remote', text: '重启后远端追问' }));
    assert.equal(afterRestart?.threadId, 'remote-thread-1');
    assert.equal(afterRestart?.reused, true);
    assert.equal(calls.filter(call => call.method === 'POST' && call.path === '/api/threads').length, 1);

    // If devbox goes offline, gracefully fall back to creating a new local thread.
    online = false;
    const offlineFallback = await h.coordinator.start(makeContext({ id: 'om_r3', threadId: 'omt_remote', text: '远端离线' }));
    assert.equal(h.creates.length, 1);
    assert.equal(offlineFallback?.threadId, h.creates[0] ? 'local-1' : '');
    assert.match(h.starts[0].input.attachedContext[0].text, /当前离线\/不可达/);

    // If devbox comes back online but the original remote thread is archived, remove stale index and create a fresh remote thread.
    online = true;
    remoteArchived = true;
    h.setTargetHost('devbox');
    h.store.updateThread('local-1', { archivedAt: new Date(T0).toISOString() });
    const afterRemoteArchived = await h.coordinator.start(makeContext({ id: 'om_r4', threadId: 'omt_remote', text: '远端已归档降级' }));
    assert.equal(afterRemoteArchived?.threadId, 'remote-thread-2');
    assert.equal(afterRemoteArchived?.reused, undefined);
    const updatedIndex = h.store.hubSetting<any[]>(REMOTE_RESEARCH_INDEX_KEY, []);
    assert.ok(!updatedIndex.some(item => item.threadId === 'remote-thread-1'), 'stale archived remote thread must be evicted');
    assert.ok(updatedIndex.some(item => item.threadId === 'remote-thread-2'), 'newly created remote thread must be indexed');
  } finally { h.close(); }
});
