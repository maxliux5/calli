import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { AgentAdapter, AgentCapabilities, AgentSession, TurnHooks, TurnInput, TurnResult, UserInputAnswer, UserInputRequest } from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import {
  AutoRecommendEngine,
  DEFAULT_AUTO_RECOMMEND_SETTINGS,
  parseAutoRecommendSettings,
  readAutoRecommendSettings,
  type AutoRecommendHub,
  type AutoRecommendSettings,
} from '../src/auto-recommend.js';
import { HttpError } from '../src/errors.js';
import { createHttpServer } from '../src/http.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import type { AutoRecommendAudit, PendingInputEntry } from '../src/user-input.js';

const RECOMMENDED: UserInputRequest = {
  title: '选择方案',
  kind: 'question',
  questions: [{
    id: 'approach',
    header: '方案',
    question: '缓存策略选哪种？',
    options: [
      { value: 'lru', label: '(Recommended) LRU 内存缓存' },
      { value: 'redis', label: '独立 Redis' },
    ],
  }],
};

function entry(request: UserInputRequest = RECOMMENDED, id = 'input-1', threadId = 'thread-1'): PendingInputEntry {
  return { inputId: id, threadId, turnId: 'turn-1', request };
}

class FakeInputs {
  readonly pending = new Map<string, PendingInputEntry>();
  readonly answers: Array<{ id: string; answers: Record<string, string[]>; fromUser: boolean; audit?: AutoRecommendAudit }> = [];
  onSettled: ((id: string) => void) | null = null;

  add(p: PendingInputEntry): void { this.pending.set(p.inputId, p); }
  get(id: string): PendingInputEntry | undefined { return this.pending.get(id); }
  allPending(): PendingInputEntry[] { return [...this.pending.values()]; }

  answer(id: string, body: unknown, fromUser = false, _answeredBy?: unknown, audit?: AutoRecommendAudit): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    const answers = (body as { answers: Record<string, string[]> }).answers;
    this.pending.delete(id);
    this.answers.push({ id, answers, fromUser, ...(audit ? { audit } : {}) });
    this.onSettled?.(id);
    return true;
  }
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 1500): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

function fakeHarness(settings?: AutoRecommendSettings) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-auto-rec-'));
  const store = new Store(join(dir, 'data'));
  const inputs = new FakeInputs();
  const supervised = new Set<string>();
  const manager: AutoRecommendHub = {
    inputs,
    topicSupervision: { isSupervisedBranch: (threadId: string) => supervised.has(threadId) },
  };
  const engine = new AutoRecommendEngine(store, manager, { countdownMs: () => 25, immediateMs: 10 });
  inputs.onSettled = id => engine.onSettled(id);
  if (settings) engine.saveSettings(settings);
  return {
    dir, store, inputs, supervised, engine,
    close() {
      engine.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('auto-recommend settings default safely and reject invalid values', () => {
  assert.deepEqual(readAutoRecommendSettings(null), DEFAULT_AUTO_RECOMMEND_SETTINGS);
  assert.deepEqual(readAutoRecommendSettings({ mode: 'bogus', delaySeconds: 45 }), DEFAULT_AUTO_RECOMMEND_SETTINGS);
  assert.deepEqual(
    parseAutoRecommendSettings({ mode: 'countdown', delaySeconds: 60 }, DEFAULT_AUTO_RECOMMEND_SETTINGS),
    { mode: 'countdown', delaySeconds: 60 },
  );
  for (const bad of [
    { mode: 'sometimes' },
    { delaySeconds: 45 },
    { delaySeconds: '30' },
    { mode: null },
  ]) {
    assert.throws(() => parseAutoRecommendSettings(bad, DEFAULT_AUTO_RECOMMEND_SETTINGS), (error: unknown) =>
      error instanceof HttpError && error.status === 400);
  }
});

test('countdown expires once, records the recommendation, and settles the request', async () => {
  const h = fakeHarness({ mode: 'countdown', delaySeconds: 30 });
  try {
    const p = entry();
    h.inputs.add(p);
    h.engine.onRequest(p);
    const view = h.engine.status(p.inputId);
    assert.equal(view?.state, 'scheduled');
    assert.ok(view?.state === 'scheduled' && view.summary[0]?.includes('LRU'));

    await waitFor(() => h.inputs.answers.length === 1);
    assert.deepEqual(h.inputs.answers[0].answers, { approach: ['lru'] });
    assert.equal(h.inputs.answers[0].fromUser, false);
    assert.equal(h.inputs.answers[0].audit?.reason, 'countdown');
    assert.equal(h.engine.status(p.inputId), null);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(h.inputs.answers.length, 1, 'timer must not submit twice');
  } finally {
    h.close();
  }
});

test('cancel stops the timer and leaves the card for a manual choice', async () => {
  const h = fakeHarness({ mode: 'countdown', delaySeconds: 30 });
  try {
    const p = entry();
    h.inputs.add(p);
    h.engine.onRequest(p);
    const cancelled = h.engine.cancel(p.inputId);
    assert.equal(cancelled.state, 'cancelled');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(h.inputs.answers.length, 0);
    assert.equal(h.inputs.pending.has(p.inputId), true);
  } finally {
    h.close();
  }
});

test('a human answer wins and the cleared timer never submits again', async () => {
  const h = fakeHarness({ mode: 'countdown', delaySeconds: 30 });
  try {
    const p = entry();
    h.inputs.add(p);
    h.engine.onRequest(p);
    assert.equal(h.engine.status(p.inputId)?.state, 'scheduled');

    // Same path as UserInputs.answer(..., fromUser=true), including lifecycle.settled.
    h.inputs.answer(p.inputId, { answers: { approach: ['redis'] } }, true);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(h.inputs.answers.length, 1);
    assert.equal(h.inputs.answers[0].fromUser, true);
    assert.equal(h.inputs.answers[0].audit, undefined);
    assert.throws(() => h.engine.apply(p.inputId), (error: unknown) => error instanceof HttpError && error.status === 404);
  } finally {
    h.close();
  }
});

test('red-line recommendations stay blocked and apply is rejected with 403', async () => {
  const h = fakeHarness({ mode: 'countdown', delaySeconds: 30 });
  try {
    const request: UserInputRequest = {
      title: '是否推送',
      kind: 'question',
      questions: [{
        id: 'push', question: '测试通过，是否立即推送远端？',
        options: [
          { value: 'push', label: '立即 git push（推荐）' },
          { value: 'hold', label: '暂不推送' },
        ],
      }],
    };
    const p = entry(request);
    h.inputs.add(p);
    h.engine.onRequest(p);
    const view = h.engine.status(p.inputId);
    assert.equal(view?.state, 'redline_blocked');
    assert.ok(view?.state === 'redline_blocked' && view.category === 'remote_publish');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(h.inputs.answers.length, 0);
    assert.throws(() => h.engine.apply(p.inputId), (error: unknown) => error instanceof HttpError && error.status === 403);
    assert.equal(h.inputs.answers.length, 0);
  } finally {
    h.close();
  }
});

test('natural-language secrets, deploy, merge, email, refund and deletion stay blocked', async () => {
  const h = fakeHarness({ mode: 'immediate', delaySeconds: 30 });
  const cases: Array<{ id: string; question: string; label: string; value: string; category: string; description?: string }> = [
    { id: 'key-write', question: '是否把 API key 写入仓库配置？', label: '写入（推荐）', value: 'write', category: 'secret_exposure' },
    { id: 'key-send', question: '是否把密钥发送给外部合作方？', label: '发送（推荐）', value: 'send', category: 'secret_exposure' },
    { id: 'deploy-prod', question: '现在部署到生产环境吗？', label: '立即部署（推荐）', value: 'deploy', category: 'remote_publish' },
    { id: 'merge-main', question: '是否合并到 main 分支？', label: '合并（推荐）', value: 'merge', category: 'remote_publish' },
    { id: 'email-customer', question: '是否发送邮件给客户？', label: '发送（推荐）', value: 'send', category: 'outward_message' },
    { id: 'refund', question: '是否退款给客户？', label: '退款（推荐）', value: 'refund', category: 'payment' },
    { id: 'delete-prod', question: '是否删除生产数据库？', label: '删除（推荐）', value: 'delete', category: 'deletion' },
    // The risk context can live in a different field from the recommendation marker.
    { id: 'value-split', question: '现在执行吗？', label: '继续（推荐）', value: 'write_api_key', category: 'secret_exposure' },
    { id: 'value-merge', question: '现在执行吗？', label: '合并（推荐）', value: 'merge_main', category: 'remote_publish' },
    { id: 'description-only', question: '选哪个方案？', label: '方案 A（推荐）', value: 'a', description: '立即部署到生产环境', category: 'remote_publish' },
  ];
  try {
    for (const item of cases) {
      const request: UserInputRequest = {
        title: '待确认', kind: 'question',
        questions: [{
          id: 'q', question: item.question,
          options: [
            { value: item.value, label: item.label, ...(item.description ? { description: item.description } : {}) },
            { value: 'hold', label: '暂不执行' },
          ],
        }],
      };
      const p = entry(request, item.id);
      h.inputs.add(p);
      h.engine.onRequest(p);
      const view = h.engine.status(item.id);
      assert.equal(view?.state, 'redline_blocked', `${item.id}: ${JSON.stringify(view)}`);
      assert.ok(view?.state === 'redline_blocked' && view.category === item.category, `${item.id}: ${JSON.stringify(view)}`);
      assert.throws(() => h.engine.apply(item.id), (error: unknown) => error instanceof HttpError && error.status === 403, item.id);
    }
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(h.inputs.answers.length, 0, 'none of the red-line cards may be submitted');
  } finally {
    h.close();
  }
});

test('ordinary safe engineering choices are still auto-selected', async () => {
  const h = fakeHarness({ mode: 'immediate', delaySeconds: 30 });
  try {
    const questions: UserInputRequest[] = [
      {
        title: '缓存', kind: 'question',
        questions: [{ id: 'q', question: '缓存策略选哪种？', options: [{ value: 'lru', label: '选择 LRU 缓存策略（推荐）' }, { value: 'redis', label: 'Redis' }] }],
      },
      {
        title: '上线前', kind: 'question',
        questions: [{ id: 'q', question: '上线前先做什么？', options: [{ value: 'tests', label: '先补单测（推荐）' }, { value: 'deploy', label: '立即上线' }] }],
      },
      {
        title: '凭据', kind: 'question',
        questions: [{ id: 'q', question: 'API key 如何管理？', options: [{ value: 'env', label: '从环境变量读取（推荐）' }, { value: 'repo', label: '写入仓库（不推荐）' }] }],
      },
    ];
    questions.forEach((request, index) => {
      const p = entry(request, `safe-${index}`);
      h.inputs.add(p);
      h.engine.onRequest(p);
      assert.equal(h.engine.status(p.inputId)?.state, 'scheduled', `safe-${index}`);
    });
    await waitFor(() => h.inputs.answers.length === 3);
    assert.deepEqual(h.inputs.answers.map(answer => answer.answers.q), [['lru'], ['tests'], ['env']]);
  } finally {
    h.close();
  }
});

test('missing, ambiguous and plan-default choices are never guessed', async () => {
  const h = fakeHarness({ mode: 'immediate', delaySeconds: 30 });
  try {
    const plain = entry({
      title: '颜色', kind: 'question',
      questions: [{ id: 'color', question: '选哪个？', options: [{ value: 'l', label: '浅色' }, { value: 'd', label: '深色' }] }],
    }, 'plain');
    const ambiguous = entry({
      title: '方案', kind: 'question',
      questions: [{ id: 'q', question: '选哪个？', options: [{ value: 'a', label: '(推荐) A' }, { value: 'b', label: '（推荐）B' }] }],
    }, 'ambiguous');
    const plan = entry({
      title: '计划', kind: 'plan',
      questions: [{ id: 'plan', question: '确认计划？', options: [{ value: 'yes', label: '执行' }, { value: 'no', label: '返回修改' }] }],
    }, 'plan');
    const single = entry({
      title: '唯一选项', kind: 'question', required: true,
      questions: [{ id: 'q', question: '继续？', options: [{ value: 'yes', label: '继续' }] }],
    }, 'single');
    for (const p of [plain, ambiguous, plan, single]) {
      h.inputs.add(p);
      h.engine.onRequest(p);
      assert.equal(h.engine.status(p.inputId)?.state, 'no_recommendation', p.inputId);
    }
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(h.inputs.answers.length, 0);
  } finally {
    h.close();
  }
});

test('immediate mode submits after its short safety delay', async () => {
  const h = fakeHarness({ mode: 'immediate', delaySeconds: 30 });
  try {
    const p = entry();
    h.inputs.add(p);
    h.engine.onRequest(p);
    assert.equal(h.engine.status(p.inputId)?.state, 'scheduled');
    assert.ok(h.engine.status(p.inputId)?.state === 'scheduled' && h.engine.status(p.inputId)?.mode === 'immediate');
    await waitFor(() => h.inputs.answers.length === 1);
    assert.equal(h.inputs.answers[0].audit?.reason, 'immediate');
  } finally {
    h.close();
  }
});

test('dispatch cards and supervised branches are excluded', async () => {
  const h = fakeHarness({ mode: 'immediate', delaySeconds: 30 });
  try {
    const dispatch = entry({ ...RECOMMENDED, id: 'dispatch-1' }, 'dispatch');
    const supervised = entry(RECOMMENDED, 'supervised', 'thread-supervised');
    h.supervised.add('thread-supervised');
    for (const p of [dispatch, supervised]) {
      h.inputs.add(p);
      h.engine.onRequest(p);
      assert.equal(h.engine.status(p.inputId)?.state, 'excluded', p.inputId);
    }
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(h.inputs.answers.length, 0);
  } finally {
    h.close();
  }
});

test('turning the setting off and disposing both clear pending timers', async () => {
  const h = fakeHarness({ mode: 'countdown', delaySeconds: 30 });
  try {
    const p = entry();
    h.inputs.add(p);
    h.engine.onRequest(p);
    h.engine.saveSettings({ mode: 'off' });
    assert.equal(h.engine.status(p.inputId), null);
    await new Promise(resolve => setTimeout(resolve, 45));
    assert.equal(h.inputs.answers.length, 0);

    h.engine.saveSettings({ mode: 'countdown', delaySeconds: 30 });
    assert.equal(h.engine.status(p.inputId)?.state, 'scheduled');
    h.engine.dispose();
    await new Promise(resolve => setTimeout(resolve, 45));
    assert.equal(h.inputs.answers.length, 0);
  } finally {
    h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

// Real ThreadManager + HTTP: proves UserInputs wiring, pending-queue metadata, routes and audit.
const CAPS: AgentCapabilities = {
  resume: true, approvals: true, permissionModes: ['ask'], defaultPermissionMode: 'ask',
  effortLevels: [], models: false, images: false, coordination: false,
};

function makeAdapter(): AgentAdapter {
  let seq = 0;
  return {
    id: 'fake', label: 'fake', capabilities: CAPS,
    async available() { return true; },
    async models() { return []; },
    async start(): Promise<AgentSession> {
      const id = `session-${++seq}`;
      return {
        agentSessionId: id,
        async prompt(input: TurnInput, hooks: TurnHooks): Promise<TurnResult> {
          if (input.text.includes('ASK_RECOMMENDED')) {
            const answer = await hooks.requestInput!(RECOMMENDED);
            hooks.emit({ type: 'message.delta', data: { text: `answered ${JSON.stringify(answer)}` } });
          } else {
            hooks.emit({ type: 'message.delta', data: { text: 'done' } });
          }
          return { stopReason: 'end_turn' };
        },
        async cancel() {},
        async close() {},
      };
    },
    resumeCommand() { return 'fake --resume'; },
  };
}

test('HTTP settings, pending queue, cancel/apply and persisted audit work end to end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'calli-auto-rec-http-'));
  const store = new Store(join(dir, 'data'));
  const manager = new ThreadManager(store, new Map([['fake', makeAdapter()]]), [dir], new AttachmentStore(dir));
  const server = createHttpServer({ manager, token: 'tc16-token', webDir: null, version: 'test' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        Authorization: 'Bearer tc16-token',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: () => res.json() as Promise<any> };
  };

  try {
    assert.equal((await req('GET', '/api/settings/auto-recommend')).status, 200);
    const invalid = await req('PUT', '/api/settings/auto-recommend', { mode: 'countdown', delaySeconds: 45 });
    assert.equal(invalid.status, 400);
    const saved = await req('PUT', '/api/settings/auto-recommend', { mode: 'countdown', delaySeconds: 30 });
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { mode: 'countdown', delaySeconds: 30 });

    const created = await req('POST', '/api/threads', { agent: 'fake', cwd: dir, title: 'auto recommend http' });
    assert.equal(created.status, 201);
    const thread = await created.json();
    void manager.startTurn(thread.id, { text: 'ASK_RECOMMENDED', fromUser: true }).catch(() => undefined);
    await waitFor(() => manager.pendingInputs(thread.id).length === 1);
    const firstId = manager.pendingInputs(thread.id)[0].inputId;

    const queue = await waitFor(async () => {
      const res = await req('GET', '/api/personal/pending');
      const view = await res.json();
      const item = view.items.find((entry: any) => entry.requestId === firstId);
      return item?.autoRecommend?.state === 'scheduled' ? view : null;
    });
    const item = queue.items.find((entry: any) => entry.requestId === firstId);
    assert.ok(item.autoRecommend.at && item.autoRecommend.summary.length === 1);

    const cancelled = await req('POST', `/api/pending-requests/${firstId}/auto-recommend/cancel`);
    assert.equal(cancelled.status, 200);
    assert.equal((await cancelled.json()).autoRecommend.state, 'cancelled');
    const afterCancel = await req('GET', `/api/pending-requests/${firstId}/auto-recommend`);
    assert.equal((await afterCancel.json()).autoRecommend.state, 'cancelled');

    const manual = await req('POST', `/api/inputs/${firstId}`, { answers: { approach: ['redis'] } });
    assert.equal(manual.status, 204);
    await waitFor(() => manager.pendingInputs(thread.id).length === 0);
    await waitFor(() => store.listEventsOfType(thread.id, 'input.resolved').length === 1);
    assert.equal(store.listEventsOfType(thread.id, 'input.resolved')[0].data.autoRecommended, undefined);

    void manager.startTurn(thread.id, { text: 'ASK_RECOMMENDED again', fromUser: true }).catch(() => undefined);
    await waitFor(() => manager.pendingInputs(thread.id).length === 1);
    const secondId = manager.pendingInputs(thread.id)[0].inputId;
    const applied = await req('POST', `/api/pending-requests/${secondId}/auto-recommend/apply`);
    assert.equal(applied.status, 200);
    assert.equal((await applied.json()).resolved, true);
    await waitFor(() => store.listEventsOfType(thread.id, 'input.resolved').length === 2);
    const autoEvent = store.listEventsOfType(thread.id, 'input.resolved')[1];
    assert.equal(autoEvent.data.autoRecommended, true);
    assert.equal((autoEvent.data.autoRecommend as any).reason, 'manual');
    assert.match((autoEvent.data.autoRecommend as any).summary[0], /LRU/);

    // A new engine instance reads the same persisted settings; no timer is replayed at startup.
    const restarted = new AutoRecommendEngine(store, {
      inputs: { get: () => undefined, allPending: () => [], answer: () => false },
      topicSupervision: { isSupervisedBranch: () => false },
    });
    assert.deepEqual(restarted.settings(), { mode: 'countdown', delaySeconds: 30 });
    restarted.dispose();
  } finally {
    await manager.shutdown();
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
