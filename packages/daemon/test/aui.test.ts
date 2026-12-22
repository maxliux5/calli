import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentSession,
  StartOptions,
  TurnHooks,
  TurnInput,
  TurnResult,
} from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import {
  extractGoalLoopDraft,
  formatAuiReplyText,
  summarizeAuiResolution,
  validateAuiCardSpec,
  validateAuiResponse,
} from '../src/aui.js';
import { partitionHistory } from '../src/history.js';
import { createHttpServer } from '../src/http.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const calliBin = join(here, '../bin/calli');

const CAPS: AgentCapabilities = {
  resume: true,
  approvals: true,
  permissionModes: ['ask', 'auto_edit'],
  defaultPermissionMode: 'ask',
  effortLevels: [],
  models: false,
  images: false,
  coordination: true,
};

function makeFakeAdapter(receivedTexts: string[]): AgentAdapter {
  let seq = 0;
  return {
    id: 'fake',
    label: 'fake',
    capabilities: CAPS,
    async available() { return true; },
    async models() { return []; },
    async start(opts: StartOptions): Promise<AgentSession> {
      const agentSessionId = opts.resumeSessionId ?? `sess-${++seq}`;
      return {
        agentSessionId,
        async prompt(input: TurnInput, hooks: TurnHooks): Promise<TurnResult> {
          receivedTexts.push(input.text);
          hooks.emit({ type: 'message.delta', data: { text: `ack: ${input.text.slice(0, 60)}` } });
          return { stopReason: 'end_turn' };
        },
        async cancel() {},
        async close() {},
      };
    },
    resumeCommand(sessionId: string) { return `fake --resume ${sessionId}`; },
  };
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 5000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
}

async function setupHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'calli-aui-'));
  const dataDir = join(dir, 'data');
  const projectDir = join(dir, 'project');
  mkdirSync(projectDir, { recursive: true });
  const receivedTexts: string[] = [];
  const adapters = new Map<string, AgentAdapter>([['fake', makeFakeAdapter(receivedTexts)]]);
  const store = new Store(dataDir);
  const manager = new ThreadManager(store, adapters, [dir, projectDir], new AttachmentStore(dir));
  const server = createHttpServer({ manager, token: 'aui-token', webDir: null, version: 'test' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const req = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        Authorization: 'Bearer aui-token',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, ok: res.ok, json: () => res.json() as Promise<any> };
  };

  const runCliStdin = async (args: string[], stdinText: string, env: Record<string, string> = {}) => {
    return new Promise<any>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [calliBin, ...args],
        { env: { ...process.env, CALLI_URL: base, CALLI_TOKEN: 'aui-token', ...env } },
        (err, stdout, stderr) => {
          if (err) return reject(new Error(`${err.message}\n${stderr}`));
          try {
            resolve(JSON.parse(stdout));
          } catch (parseErr) {
            reject(parseErr);
          }
        },
      );
      child.stdin?.write(stdinText);
      child.stdin?.end();
    });
  };

  const close = async () => {
    await manager.shutdown();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, projectDir, store, manager, receivedTexts, req, runCliStdin, close };
}

test('validateAuiCardSpec accepts all 7 allowlisted block types and assigns UUID', () => {
  const spec = validateAuiCardSpec({
    id: 'client-supplied-ignored',
    title: '确认长期目标',
    subtitle: '请核对以下预填项',
    surface: 'modal',
    intent: 'goal_loop_create',
    submitLabel: '创建并启动',
    cancelLabel: '取消',
    blocks: [
      { type: 'callout', tone: 'info', text: '已自动查询关联飞书群与仓库路径' },
      { type: 'text', name: 'objective', label: '长期目标', value: '压降转人工率', required: true },
      { type: 'textarea', name: 'doneWhen', label: '验收标准', value: '连续 7 天 < 5%', rows: 3 },
      {
        type: 'select',
        name: 'priority',
        label: '优先级',
        options: [
          { value: 'p0', label: 'P0', description: '优先推进' },
          { value: 'p1', label: 'P1' },
        ],
        value: 'p0',
      },
      {
        type: 'multiselect',
        name: 'sources',
        label: '信号源',
        options: [
          { value: 'trace_rsi', label: 'Trace 复盘' },
          { value: 'git_repo', label: 'Git 仓库' },
        ],
        values: ['trace_rsi'],
      },
      { type: 'toggle', name: 'autoAdvance', label: '自动推进', checked: true },
      { type: 'list', name: 'todos', label: '初始 Todo', items: ['排查 top 10 坏例'], placeholder: '新增一条' },
    ],
  });
  assert.match(spec.id, /^[0-9a-f-]{36}$/i);
  assert.notEqual(spec.id, 'client-supplied-ignored');
  assert.equal(spec.surface, 'modal');
  assert.equal(spec.intent, 'goal_loop_create');
  assert.equal(spec.blocks.length, 7);
});

test('validateAuiCardSpec rejects invalid schema shapes and bounds', () => {
  assert.throws(() => validateAuiCardSpec(null), /object/i);
  assert.throws(() => validateAuiCardSpec({ title: '', blocks: [{ type: 'callout', text: 'hi' }] }), /title/i);
  assert.throws(() => validateAuiCardSpec({ title: 'x'.repeat(121), blocks: [{ type: 'callout', text: 'hi' }] }), /120/);
  assert.throws(() => validateAuiCardSpec({ title: 'ok', blocks: [] }), /between 1 and 24/i);
  assert.throws(() => validateAuiCardSpec({ title: 'ok', blocks: [{ type: 'html', html: '<script>' }] }), /unsupported block type/i);
  assert.throws(
    () =>
      validateAuiCardSpec({
        title: 'ok',
        blocks: [
          { type: 'text', name: 'dup', label: 'A' },
          { type: 'textarea', name: 'dup', label: 'B' },
        ],
      }),
    /duplicate block name/i,
  );
  assert.throws(
    () =>
      validateAuiCardSpec({
        title: 'ok',
        blocks: [
          {
            type: 'select',
            name: 'tooMany',
            label: '选项',
            options: Array.from({ length: 21 }, (_, i) => ({ value: `v${i}`, label: `L${i}` })),
          },
        ],
      }),
    /exceeds 20/i,
  );
  assert.throws(
    () =>
      validateAuiCardSpec({
        title: 'ok',
        blocks: [
          { type: 'select', name: 'badDefault', label: '选项', options: [{ value: 'a', label: 'A' }], value: 'z' },
        ],
      }),
    /not in options/i,
  );
});

test('validateAuiResponse enforces required fields, option bounds, and drops extra keys', () => {
  const card = validateAuiCardSpec({
    title: '问卷',
    blocks: [
      { type: 'text', name: 'objective', label: '目标', required: true },
      { type: 'select', name: 'mode', label: '模式', options: [{ value: 'fast', label: '快速' }] },
      { type: 'toggle', name: 'notify', label: '通知', checked: true },
    ],
  });
  assert.throws(() => validateAuiResponse(card, { objective: '   ' }), /required/i);
  assert.throws(() => validateAuiResponse(card, { objective: 'ok', mode: 'invalid' }), /invalid option/i);
  const out = validateAuiResponse(card, { objective: ' 提效 ', mode: 'fast', injected: '<script>' });
  assert.deepEqual(out, { objective: '提效', mode: 'fast', notify: true });
  assert.equal('injected' in out, false);
});

test('extractGoalLoopDraft parses sources leniently and skips invalid entries', () => {
  const draft = extractGoalLoopDraft(
    {
      objective: '压降转人工率',
      doneWhen: '连续 7 天稳定',
      todos: '第一条\n- [ ] 第二条',
      autoAdvance: false,
      startNow: false,
      sources: [
        'trace_rsi',
        'git_repo',
        'feishu_chat:oc_abc123:企微反馈群',
        'git_repo:/tmp/fake-repo:核心仓',
        'git_repo:relative/bad-path:非法',
        'unknown_kind:123',
      ],
    },
    '/tmp/workspace-repo',
  );
  assert.equal(draft.objective, '压降转人工率');
  assert.deepEqual(draft.todos, ['第一条', '第二条']);
  assert.equal(draft.autoAdvance, false);
  assert.equal(draft.startNow, false);
  assert.equal(draft.sources.length, 4);
  assert.equal(draft.sources[2]?.kind, 'feishu_chat');
  assert.equal(draft.sources[2]?.label, '企微反馈群');
  assert.deepEqual(draft.sources[2]?.config, { chatId: 'oc_abc123' });
});

test('HTTP POST /aui and CLI `calli aui show --spec-file -` persist events in history summary', async () => {
  const h = await setupHarness();
  try {
    const created = await h.req('POST', '/api/threads', { agent: 'fake', cwd: h.projectDir, title: 'AUI Test' });
    assert.equal(created.status, 201);
    const threadId = (await created.json()).id as string;

    const httpRes = await h.req('POST', `/api/threads/${threadId}/aui`, {
      title: 'HTTP 卡片',
      surface: 'inline',
      intent: 'reply',
      blocks: [{ type: 'text', name: 'note', label: '备注', required: true }],
    });
    assert.equal(httpRes.status, 201);
    const httpCard = (await httpRes.json()).card;
    assert.match(httpCard.id, /^[0-9a-f-]{36}$/i);

    const cliOut = await h.runCliStdin(
      ['aui', 'show', '--spec-file', '-', '--thread', threadId],
      JSON.stringify({
        title: 'CLI 弹窗卡片',
        surface: 'modal',
        intent: 'goal_loop_create',
        blocks: [{ type: 'text', name: 'objective', label: '目标', value: '自动化', required: true }],
      }),
    );
    assert.equal(cliOut.card.surface, 'modal');

    const stored = h.store.listEventsOfType(threadId, 'aui.card');
    assert.equal(stored.length, 2);

    const partitioned = partitionHistory(stored);
    assert.equal(partitioned.summary.length, 2);
  } finally {
    await h.close();
  }
});

test('goal_loop_create AUI submission creates GoalLoop, attaches sources, starts worker, and rejects duplicates with 409', async () => {
  const h = await setupHarness();
  try {
    const created = await h.req('POST', '/api/threads', { agent: 'fake', cwd: h.projectDir, title: 'Goal Chat' });
    const threadId = (await created.json()).id as string;

    const emitRes = await h.req('POST', `/api/threads/${threadId}/aui`, {
      title: '确认创建长期目标',
      surface: 'modal',
      intent: 'goal_loop_create',
      blocks: [
        { type: 'text', name: 'objective', label: '长期目标', required: true },
        { type: 'textarea', name: 'doneWhen', label: '验收标准' },
        {
          type: 'multiselect',
          name: 'sources',
          label: '信号源',
          options: [
            { value: 'trace_rsi', label: 'Trace 复盘' },
            { value: 'feishu_chat:oc_group_1:运维群', label: '运维群' },
            { value: 'git_repo:bad-relative:忽略', label: '非法路径' },
          ],
        },
        { type: 'list', name: 'todos', label: '初始 Todo' },
        { type: 'toggle', name: 'autoAdvance', label: '自动推进', checked: true },
        { type: 'toggle', name: 'startNow', label: '立即启动', checked: true },
      ],
    });
    const cardId = (await emitRes.json()).card.id as string;

    const respondRes = await h.req('POST', `/api/threads/${threadId}/aui/${cardId}/respond`, {
      action: 'submit',
      values: {
        objective: '持续压降转人工率',
        doneWhen: '连续 7 天 < 5%',
        sources: ['trace_rsi', 'feishu_chat:oc_group_1:运维群', 'git_repo:bad-relative:忽略'],
        todos: ['统计本周坏例', '补全自动兜底单测'],
        autoAdvance: true,
        startNow: true,
      },
    });
    assert.equal(respondRes.status, 200);
    const body = await respondRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.goalLoop.objective, '持续压降转人工率');
    assert.equal(body.goalLoop.doneWhen, '连续 7 天 < 5%');
    assert.equal(body.goalLoop.items.length, 2);
    assert.equal(body.goalLoop.sources.length, 2);
    assert.equal(body.goalLoop.status, 'active');

    const resolvedEvents = h.store.listEventsOfType(threadId, 'aui.resolved');
    assert.equal(resolvedEvents.length, 1);
    assert.match(String(resolvedEvents[0]!.data.summary), /持续压降转人工率/);

    const dupRes = await h.req('POST', `/api/threads/${threadId}/aui/${cardId}/respond`, {
      action: 'submit',
      values: { objective: '重复提交' },
    });
    assert.equal(dupRes.status, 409);

    // Also confirm startNow: false stays in planning mode.
    const planEmit = await h.req('POST', `/api/threads/${threadId}/aui`, {
      title: '草案确认',
      surface: 'inline',
      intent: 'goal_loop_create',
      blocks: [
        { type: 'text', name: 'objective', label: '长期目标', required: true },
        { type: 'list', name: 'todos', label: '初始 Todo' },
        { type: 'toggle', name: 'startNow', label: '立即启动', checked: false },
      ],
    });
    const planCardId = (await planEmit.json()).card.id as string;
    const planResp = await h.req('POST', `/api/threads/${threadId}/aui/${planCardId}/respond`, {
      action: 'submit',
      values: { objective: '仅保存草案', todos: ['待人工启动'], startNow: false },
    });
    assert.equal(planResp.status, 200);
    assert.equal((await planResp.json()).goalLoop.status, 'planning');
  } finally {
    await h.close();
  }
});

test('reply intent triggers follow-up agent turn and cancel action locks the card', async () => {
  const h = await setupHarness();
  try {
    const created = await h.req('POST', '/api/threads', { agent: 'fake', cwd: h.projectDir, title: 'Reply AUI' });
    const threadId = (await created.json()).id as string;

    const replyEmit = await h.req('POST', `/api/threads/${threadId}/aui`, {
      title: '参数对齐',
      surface: 'inline',
      intent: 'reply',
      blocks: [
        { type: 'select', name: 'scope', label: '范围', options: [{ value: 'all', label: '全量' }, { value: 'vip', label: 'VIP' }] },
        { type: 'text', name: 'remark', label: '补充说明' },
      ],
    });
    const replyCard = (await replyEmit.json()).card;
    const replyRes = await h.req('POST', `/api/threads/${threadId}/aui/${replyCard.id}/respond`, {
      action: 'submit',
      values: { scope: 'vip', remark: '先灰度观察' },
    });
    assert.equal(replyRes.status, 200);
    await waitFor(() => h.receivedTexts.length > 0);
    assert.match(h.receivedTexts[0]!, /已提交表单：参数对齐/);
    assert.match(h.receivedTexts[0]!, /范围：VIP/);
    assert.match(h.receivedTexts[0]!, /补充说明：先灰度观察/);

    const formatted = formatAuiReplyText(replyCard, { scope: 'vip', remark: '先灰度观察' });
    assert.match(formatted, /参数对齐/);
    const summary = summarizeAuiResolution(replyCard, { scope: 'vip', remark: '先灰度观察' });
    assert.match(summary, /VIP/);

    const cancelEmit = await h.req('POST', `/api/threads/${threadId}/aui`, {
      title: '可取消卡片',
      surface: 'modal',
      intent: 'reply',
      blocks: [{ type: 'text', name: 'x', label: '字段' }],
    });
    const cancelCardId = (await cancelEmit.json()).card.id as string;
    const cancelRes = await h.req('POST', `/api/threads/${threadId}/aui/${cancelCardId}/respond`, {
      action: 'cancel',
    });
    assert.equal(cancelRes.status, 200);
    assert.equal((await cancelRes.json()).resolution.action, 'cancel');

    const afterCancel = await h.req('POST', `/api/threads/${threadId}/aui/${cancelCardId}/respond`, {
      action: 'submit',
      values: { x: 'late' },
    });
    assert.equal(afterCancel.status, 409);
  } finally {
    await h.close();
  }
});
