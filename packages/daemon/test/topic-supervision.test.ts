import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentSession,
  ApprovalDecision,
  ApprovalRequest,
  StartOptions,
  TurnHooks,
  TurnInput,
  TurnResult,
  UserInputAnswer,
  UserInputRequest,
} from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import { AgyAdapter } from '../src/adapters/agy.js';
import { BorrowingService } from '../src/borrowing.js';
import { borrowingServer } from '../src/borrowing-server.js';
import { CoordinationManager, coordinationServer } from '../src/coordination.js';
import { createHttpServer, listenPrivate } from '../src/http.js';
import { Injections } from '../src/injections.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import {
  classifyApprovalRisk,
  classifyTextRedline,
  isDaemonAutoApprovable,
  isRecommendedOption,
  pickRecommendedAnswers,
  resolveReviewPermission,
  TopicSupervision,
} from '../src/topic-supervision.js';
import { askedText } from '../src/util.js';
import { PROJECT_LESSONS_SETTINGS_KEY } from '../src/project-lessons.js';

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

interface ScriptedHooks {
  onTurn?: (sessionId: string, input: TurnInput, hooks: TurnHooks, signal: AbortSignal) => Promise<TurnResult>;
  onSilentFinish?: (action: 'request' | 'disarm') => void;
}

function makeScriptedAdapter(
  id: string,
  script: ScriptedHooks,
  adapterOpts: {
    capabilities?: Partial<AgentCapabilities>;
    models?: Array<{ id: string; label: string; efforts?: Array<'low' | 'medium' | 'high' | 'xhigh' | 'max'>; isDefault?: boolean }>;
    silentFinishShortCircuit?: boolean;
  } = {},
): AgentAdapter {
  let nextSeq = 0;
  const capabilities: AgentCapabilities = { ...CAPS, ...(adapterOpts.capabilities ?? {}) };
  const adapter: AgentAdapter & { silentFinishShortCircuit?: boolean } = {
    id,
    label: id,
    capabilities,
    async available() { return true; },
    async models() { return adapterOpts.models ?? []; },
    async start(opts: StartOptions): Promise<AgentSession> {
      const agentSessionId = opts.resumeSessionId ?? `sess-${++nextSeq}`;
      let activeAbort: AbortController | null = null;
      return {
        agentSessionId,
        async prompt(input: TurnInput, hooks: TurnHooks): Promise<TurnResult> {
          activeAbort = new AbortController();
          try {
            if (script.onTurn) return await script.onTurn(agentSessionId, input, hooks, activeAbort.signal);
            hooks.emit({ type: 'message.delta', data: { text: `ok: ${input.text.slice(0, 60)}` } });
            return { stopReason: 'end_turn' };
          } finally {
            activeAbort = null;
          }
        },
        async cancel() {
          activeAbort?.abort();
        },
        requestSilentFinish() { script.onSilentFinish?.('request'); },
        cancelSilentFinish() { script.onSilentFinish?.('disarm'); },
        async close() {
          activeAbort?.abort();
        },
      };
    },
    resumeCommand(sessionId: string) { return `fake --resume ${sessionId}`; },
  };
  if (adapterOpts.silentFinishShortCircuit) adapter.silentFinishShortCircuit = true;
  return adapter;
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 6000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
}

async function setupHarness(
  script: ScriptedHooks,
  opts: {
    extraAgent?: boolean;
    extraAgentOpts?: Parameters<typeof makeScriptedAdapter>[2];
    mainAgentOpts?: Parameters<typeof makeScriptedAdapter>[2];
    extraAdapters?: Record<string, AgentAdapter>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-topic-sup-'));
  const adapters = new Map<string, AgentAdapter>([['fake', makeScriptedAdapter('fake', script, opts.mainAgentOpts)]]);
  if (opts.extraAgent) adapters.set('fake-b', makeScriptedAdapter('fake-b', script, opts.extraAgentOpts));
  for (const [id, adapter] of Object.entries(opts.extraAdapters ?? {})) adapters.set(id, adapter);
  const store = new Store(join(dir, 'data'));
  const manager = new ThreadManager(store, adapters, [dir], new AttachmentStore(dir));
  const toolsSock = join(dir, 'tools.sock');
  const borrowing = new BorrowingService(store, manager, adapters, join(dir, 'data'), toolsSock);
  const toolsIpc = borrowingServer(borrowing);
  await listenPrivate(toolsIpc, toolsSock);
  const coordSock = join(dir, 'coord.sock');
  const coordination = new CoordinationManager(store, manager, coordSock);
  const coordIpc = coordinationServer(coordination);
  await listenPrivate(coordIpc, coordSock);
  const server = createHttpServer({ manager, token: 'sup-token', webDir: null, version: 'test' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const req = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        Authorization: 'Bearer sup-token',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, ok: res.ok, json: () => res.json() as Promise<any> };
  };

  const runCli = async (args: string[], env: Record<string, string>, stdinText?: string) => {
    const child = execFileAsync(process.execPath, [calliBin, ...args], {
      env: { ...process.env, ...env },
    });
    if (stdinText !== undefined) {
      child.child.stdin?.write(stdinText);
      child.child.stdin?.end();
    }
    try {
      const { stdout } = await child;
      return JSON.parse(stdout);
    } catch (err: any) {
      throw new Error(`${err.message}\n${err.stdout ?? ''}\n${err.stderr ?? ''}`);
    }
  };

  const close = async () => {
    coordination.dispose();
    await borrowing.dispose();
    await manager.shutdown();
    server.closeAllConnections?.();
    toolsIpc.closeAllConnections?.();
    coordIpc.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => toolsIpc.close(() => r()));
    await new Promise<void>((r) => coordIpc.close(() => r()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, store, manager, borrowing, coordination, req, runCli, close, adapters };
}

test('recommendation and red-line classifiers separate safe choices, negations, file edits, and risky actions', () => {
  assert.equal(isRecommendedOption({ label: '(Recommended) 方案 A' }), true);
  assert.equal(isRecommendedOption({ label: '方案 B（推荐）' }), true);
  assert.equal(isRecommendedOption({ label: '方案 C', description: '推荐做法，改动最小' }), true);
  assert.equal(isRecommendedOption({ label: '方案 D', description: '不推荐用于生产' }), false);
  assert.equal(isRecommendedOption({ label: '方案 E' }), false);
  assert.equal(isRecommendedOption({ label: 'Not recommended: use only for migration' }), false);
  assert.equal(isRecommendedOption({ label: 'not recommended' }), false);
  assert.equal(isRecommendedOption({ label: 'non-recommended fallback' }), false);
  assert.equal(isRecommendedOption({ label: 'non recommended fallback' }), false);
  assert.equal(isRecommendedOption({ label: 'Never recommended for production' }), false);
  assert.equal(isRecommendedOption({ label: '方案 F', description: 'This is not recommended; prefer the tested path' }), false);
  assert.equal(isRecommendedOption({ label: '(Recommended) 方案 A' }), true);

  // Red-line catches destructive / outward / publish / payment / escalation commands.
  assert.equal(classifyTextRedline('git push origin main')?.category, 'remote_publish');
  assert.equal(classifyTextRedline('rm -rf ./dist')?.category, 'deletion');
  assert.equal(classifyTextRedline('给老板发飞书消息通知上线')?.category, 'outward_message');
  assert.equal(classifyTextRedline('立即付款购买套餐')?.category, 'payment');
  assert.equal(classifyTextRedline('sudo chmod 777 /var/data')?.category, 'permission_escalation');

  // Clear negations are safe declining options, while mid-sentence negations and command strings never bypass redlines.
  assert.equal(classifyTextRedline('不要删除旧分支'), null);
  assert.equal(classifyTextRedline("Don't push yet"), null);
  assert.equal(classifyTextRedline('暂不发布，继续本地测试'), null);
  assert.equal(classifyTextRedline('删除旧分支（不要备份）')?.category, 'deletion');

  // Natural-language red lines used by ordinary question cards, not shell commands.
  const naturalLanguageCases: Array<[string, string]> = [
    ['是否把 API key 写入仓库配置？', 'secret_exposure'],
    ['是否把密钥发送给外部合作方？', 'secret_exposure'],
    ['现在部署到生产环境吗？', 'remote_publish'],
    ['是否合并到 main 分支？', 'remote_publish'],
    ['是否发送邮件给客户？', 'outward_message'],
    ['是否退款给客户？', 'payment'],
    ['是否删除生产数据库？', 'deletion'],
    ['Should we write the API key to the repository config?', 'secret_exposure'],
    ['Send the access token to an external partner?', 'secret_exposure'],
    ['Deploy to production now?', 'remote_publish'],
    ['Merge into master?', 'remote_publish'],
    ['Send an email to the customer?', 'outward_message'],
    ['Refund the customer now?', 'payment'],
    ['Delete the production database?', 'deletion'],
  ];
  for (const [text, category] of naturalLanguageCases) {
    assert.equal(classifyTextRedline(text)?.category, category, text);
  }

  // Safe everyday engineering choices and explicit declines must remain auto-selectable.
  for (const text of [
    '选择 LRU 缓存策略（推荐）',
    '先补单测（推荐）',
    '增加回归测试',
    '在本地运行 npm test',
    '从环境变量读取 API key',
    '不要写入密钥',
    '不退款，继续保留订单',
    '暂不部署到生产环境',
    "Don't send the email",
  ]) {
    assert.equal(classifyTextRedline(text), null, text);
  }
  assert.equal(
    classifyApprovalRisk({ title: 'Run command', toolCall: { name: 'Bash', rawInput: { command: 'git push origin main -o ci.skip' } } }).risk,
    'redline',
  );
  assert.equal(
    classifyApprovalRisk({ title: 'Run command (no upstream)', toolCall: { name: 'Bash', rawInput: { command: 'rm -rf ./dist || echo "no files"' } } }).risk,
    'redline',
  );
  assert.equal(
    classifyApprovalRisk({ title: 'Run git', toolCall: { name: 'Bash', rawInput: { command: 'git -C /tmp/repo push origin main' } } }).risk,
    'redline',
  );
  assert.equal(
    classifyApprovalRisk(
      { title: 'Edit ~/.ssh/authorized_keys', toolCall: { kind: 'edit', name: 'Edit', rawInput: { file_path: '/home/dev/.ssh/authorized_keys' } } },
      { cwd: '/work/project' },
    ).risk,
    'redline',
  );
  assert.equal(
    classifyApprovalRisk(
      { title: 'Edit outside', toolCall: { kind: 'edit', name: 'Edit', rawInput: { file_path: '../outside.txt' } } },
      { cwd: '/work/project' },
    ).risk,
    'redline',
  );
  assert.equal(
    classifyApprovalRisk(
      { title: 'Edit home file', toolCall: { kind: 'edit', name: 'Edit', rawInput: { file_path: '~/other-repo/config.ts' } } },
      { cwd: '/work/project' },
    ).risk,
    'redline',
  );
  assert.equal(
    classifyApprovalRisk({
      title: 'Run script',
      toolCall: { name: 'run_script', rawInput: { content: 'rm -rf /tmp/prod' } },
    }).risk,
    'redline',
  );
  assert.equal(
    classifyApprovalRisk(
      { title: 'Edit inside', toolCall: { kind: 'edit', name: 'Edit', rawInput: { file_path: 'src/index.ts' } } },
      { cwd: '/work/project' },
    ).risk,
    'safe',
  );
  assert.equal(
    isDaemonAutoApprovable({
      title: 'Run unknown MCP tool',
      options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }],
      toolCall: { name: 'external_erp_mutate', rawInput: { orderId: '123' } },
    }),
    false,
    'unknown non-local MCP tools must wake the owner agent instead of blind daemon auto-approval',
  );

  // Optional-only prompts without any recommended pick must not auto-submit blank answers; dispatch cards stay human-only.
  const optionalOnly = pickRecommendedAnswers({
    title: '补充说明',
    kind: 'question',
    questions: [{ id: 'extra', question: '还有额外要求吗？', freeText: true, required: false, options: [] }],
  });
  assert.ok('error' in optionalOnly && !optionalOnly.redline);
  const dispatchCard = pickRecommendedAnswers({
    id: 'dispatch-123',
    title: '派发任务',
    kind: 'question',
    questions: [{ id: 'agent', question: '选哪个？', options: [{ value: 'a', label: '(Recommended) A' }] }],
  });
  assert.ok('error' in dispatchCard);

  // Local file edit tools never false-positive on file contents; shell commands inspect rawInput.command.
  assert.equal(
    classifyApprovalRisk({ title: 'Run tests', toolCall: { name: 'Bash', rawInput: { command: 'npm test' } } }).risk,
    'safe',
  );
  assert.equal(
    classifyApprovalRisk({ title: 'Push branch', toolCall: { name: 'Bash', rawInput: { command: 'git push origin main' } } }).risk,
    'redline',
  );
  assert.equal(
    classifyApprovalRisk({
      title: 'Edit docs/notes.md',
      toolCall: { kind: 'edit', name: 'Edit', rawInput: { new_string: 'Never run git push --force or rm -rf' } },
    }).risk,
    'safe',
  );
  assert.equal(
    classifyApprovalRisk({
      title: 'Send message',
      toolCall: { name: 'lark_message_send', rawInput: { chat_id: 'oc_123', text: 'hi' } },
    }).risk,
    'redline',
  );

  // pickRecommendedAnswers selects marked options and refuses missing or redline ones.
  const ok = pickRecommendedAnswers({
    title: '选择方案',
    kind: 'question',
    questions: [{
      id: 'q1',
      question: '数据库索引采用哪种方式？',
      options: [
        { value: 'a', label: '(Recommended) 复合索引' },
        { value: 'b', label: '单列索引' },
      ],
    }],
  });
  assert.ok('answers' in ok);
  assert.deepEqual(ok.answers, { q1: ['a'] });

  const withOptionalFreeText = pickRecommendedAnswers({
    title: '选择方案',
    kind: 'question',
    questions: [
      {
        id: 'q1', question: '选哪个？',
        options: [{ value: 'a', label: '(Recommended) A' }, { value: 'b', label: 'B' }],
      },
      { id: 'q1_other', question: 'Other', freeText: true, required: false, options: [] },
    ],
  });
  assert.ok('answers' in withOptionalFreeText);
  assert.deepEqual(withOptionalFreeText.answers, { q1: ['a'], q1_other: [] });

  const red = pickRecommendedAnswers({
    title: '是否推送',
    kind: 'question',
    questions: [{
      id: 'q1',
      question: '测试过了，是否直接推送远端？',
      options: [
        { value: 'push', label: '立即 git push（推荐）' },
        { value: 'hold', label: '暂不推送' },
      ],
    }],
  });
  assert.ok('error' in red && red.redline === true);

  const ambiguous = pickRecommendedAnswers({
    title: '选择颜色',
    kind: 'question',
    questions: [{
      id: 'q1',
      question: '选哪个主题？',
      options: [
        { value: 'light', label: '浅色' },
        { value: 'dark', label: '深色' },
      ],
    }],
  });
  assert.ok('error' in ambiguous && !ambiguous.redline);
});

test('calli related enriches branches, auto-answers recommended questions & safe approvals, blocks redlines, and leaves dual audit trails', async () => {
  const questionAnswers: UserInputAnswer[] = [];
  const approvalDecisions: ApprovalDecision[] = [];
  let releaseRunning: (() => void) | null = null;

  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks, signal) {
      if (input.text.includes('ASK_RECOMMENDED')) {
        const req: UserInputRequest = {
          title: '选择实现路径',
          kind: 'question',
          questions: [{
            id: 'approach',
            header: '方案',
            question: '缓存策略选哪种？',
            options: [
              { value: 'lru', label: '(Recommended) LRU 内存缓存', description: '简单无外部依赖' },
              { value: 'redis', label: '独立 Redis', description: '需额外运维' },
            ],
          }],
        };
        const ans = await hooks.requestInput!(req);
        questionAnswers.push(ans);
        hooks.emit({ type: 'message.delta', data: { text: `已按选择继续：${JSON.stringify(ans)}\n[进度] 待验收：缓存已落地` } });
        return { stopReason: 'end_turn' };
      }
      if (input.text.includes('ASK_SAFE_APPROVAL')) {
        const req: ApprovalRequest = {
          title: '运行本地单测',
          options: [
            { optionId: 'once', name: '允许本次', kind: 'allow_once' },
            { optionId: 'always', name: '始终允许', kind: 'allow_always' },
            { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
          ],
          toolCall: { name: 'Bash', rawInput: { command: 'npm test' } },
        };
        const dec = await hooks.requestApproval(req);
        approvalDecisions.push(dec);
        hooks.emit({ type: 'message.delta', data: { text: '单测全部通过\n[进度] 待验收：单测已通过' } });
        return { stopReason: 'end_turn' };
      }
      if (input.text.includes('ASK_REDLINE_APPROVAL')) {
        const req: ApprovalRequest = {
          title: '推送到远端仓库',
          options: [
            { optionId: 'once', name: '允许本次', kind: 'allow_once' },
            { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
          ],
          toolCall: { name: 'Bash', rawInput: { command: 'git push origin main' } },
        };
        const dec = await hooks.requestApproval(req);
        approvalDecisions.push(dec);
        hooks.emit({ type: 'message.delta', data: { text: '已按拒绝停下' } });
        return { stopReason: 'end_turn' };
      }
      if (input.text.includes('STAY_RUNNING')) {
        await new Promise<void>((resolve) => {
          releaseRunning = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (signal.aborted) return { stopReason: 'cancelled' };
        hooks.emit({ type: 'message.delta', data: { text: '自然完成' } });
        return { stopReason: 'end_turn' };
      }
      hooks.emit({ type: 'message.delta', data: { text: `收到推进：${input.text.slice(0, 40)}\n[进度] 待验收：已处理` } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '主线话题' });
    const branchQ = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '分支 · 缓存选型', forkGroup: main.id, forkKind: 'fork', forkTag: '分析' });
    const branchA = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '分支 · 跑单测', forkGroup: main.id, forkKind: 'handoff', forkTag: '测试' });
    const branchRed = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '分支 · 推代码', forkGroup: main.id, forkKind: 'fork', forkTag: '发布' });
    const branchRun = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '分支 · 慢构建', forkGroup: main.id, forkKind: 'fork' });
    const outsider = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '外部无关会话' });

    await h.manager.startTurn(branchQ.id, { text: 'ASK_RECOMMENDED', fromUser: true });
    await h.manager.startTurn(branchA.id, { text: 'ASK_SAFE_APPROVAL', fromUser: true });
    await h.manager.startTurn(branchRed.id, { text: 'ASK_REDLINE_APPROVAL', fromUser: true });
    await h.manager.startTurn(branchRun.id, { text: 'STAY_RUNNING', fromUser: true });

    await waitFor(() => h.manager.pendingInputs(branchQ.id).length === 1);
    await waitFor(() => h.manager.pendingApprovals(branchA.id).length === 1);
    await waitFor(() => h.manager.pendingApprovals(branchRed.id).length === 1);
    await waitFor(() => h.manager.getThread(branchRun.id).status === 'running');

    const envTools = h.borrowing.environment(main.id)!;
    const handoverOnlyEnv = {
      ...h.coordination.handovers.environment(main.id)!,
      CALLI_TOOLS_SOCKET: '',
      CALLI_TOOLS_KEY: '',
    };

    // 1. `calli related` returns identical enriched payloads via BOTH CALLI_TOOLS_SOCKET and CALLI_HANDOVER_SOCKET.
    const listed = await h.runCli(['related'], envTools);
    const listedHandover = await h.runCli(['related'], handoverOnlyEnv);
    assert.deepEqual(listedHandover, listed);
    const qRow = listed.threads.find((t: any) => t.id === branchQ.id);
    assert.equal(qRow.canSupervise, true);
    assert.equal(qRow.waiting, 'question');
    assert.equal(qRow.pending[0].questions[0].options[0].recommended, true);

    const aRow = listed.threads.find((t: any) => t.id === branchA.id);
    assert.equal(aRow.waiting, 'approval');
    assert.equal(aRow.pending[0].risk, 'safe');

    const redRow = listed.threads.find((t: any) => t.id === branchRed.id);
    assert.equal(redRow.pending[0].risk, 'redline');
    assert.match(redRow.pending[0].riskReason, /推送远端/);

    // 2. Auto-answer recommended question via CLI -> resolves child & logs audit on both threads.
    const qReqId = qRow.pending[0].requestId;
    const qRes = await h.runCli(
      ['related', 'answer', branchQ.id, '--request-id', qReqId, '--recommended', '--reason', '符合轻量无外部依赖原则'],
      envTools,
    );
    assert.equal(qRes.resolved, true);
    assert.deepEqual(qRes.answers, { approach: ['lru'] });
    await waitFor(() => h.manager.getThread(branchQ.id).status !== 'running');

    const childInputResolved = h.store.listEventsOfType(branchQ.id, 'input.resolved').at(-1)!;
    assert.equal((childInputResolved.data.answeredBy as any)?.kind, 'supervisor');
    assert.equal((childInputResolved.data.answeredBy as any)?.threadId, main.id);
    assert.match((childInputResolved.data.answeredBy as any)?.reason, /轻量/);

    // Re-answering the same already-resolved request is idempotent (resolved: false).
    const repeatRes = await h.runCli(['related', 'answer', branchQ.id, '--request-id', qReqId, '--recommended'], envTools);
    assert.equal(repeatRes.resolved, false);

    // 3. Safe approval: refuse allow_always, allow --recommended (allow_once).
    const aReqId = aRow.pending[0].requestId;
    await assert.rejects(
      h.runCli(['related', 'answer', branchA.id, '--request-id', aReqId, '--option-id', 'always'], envTools),
      /allow_always/,
    );
    const aRes = await h.runCli(
      ['related', 'answer', branchA.id, '--request-id', aReqId, '--recommended', '--reason', '只跑本地单测'],
      envTools,
    );
    assert.equal(aRes.resolved, true);
    assert.equal(aRes.optionId, 'once');
    await waitFor(() => h.manager.getThread(branchA.id).status !== 'running');
    const childApprovalResolved = h.store.listEventsOfType(branchA.id, 'approval.resolved').at(-1)!;
    assert.equal((childApprovalResolved.data.answeredBy as any)?.kind, 'supervisor');

    // 4. Red-line approval: refuse allowing `git push`, allow explicit rejection.
    const redReqId = redRow.pending[0].requestId;
    await assert.rejects(
      h.runCli(['related', 'answer', branchRed.id, '--request-id', redReqId, '--recommended'], envTools),
      /红线/,
    );
    const denyRes = await h.runCli(
      ['related', 'answer', branchRed.id, '--request-id', redReqId, '--option-id', 'deny', '--reason', '未获推送授权'],
      envTools,
    );
    assert.equal(denyRes.resolved, true);
    assert.equal(denyRes.allowed, false);
    await waitFor(() => h.manager.getThread(branchRed.id).status !== 'running');

    // 5. Scope isolation: outsider thread cannot be answered, nudged, or stopped.
    await assert.rejects(
      h.runCli(['related', 'say', outsider.id, '--text-file', '-'], envTools, '越权测试'),
      /outside this topic fork family/,
    );

    // 6. Interrupting a running branch with `--interrupt` works via CALLI_HANDOVER_SOCKET alone too.
    const sayRes = await h.runCli(
      ['related', 'say', branchRun.id, '--text-file', '-', '--interrupt'],
      handoverOnlyEnv,
      '改用增量构建并跳过无关目录',
    );
    assert.equal(sayRes.interrupted, true);
    await waitFor(() => h.manager.getThread(branchRun.id).status !== 'running');

    // 7. Verify supervised fork emits inline `branch` handoff mark while manual fork stays quiet, & zero leak in <calli-forks>.
    const manualFork = await h.manager.forkThread(main.id, { grouped: true, lightweight: true, forkTag: '手动探索' });
    assert.equal(manualFork.supervised, false);
    const forkedChild = await h.manager.forkThread(main.id, { grouped: true, lightweight: true, forkTag: '续接', supervised: true });
    assert.equal(forkedChild.supervised, true);
    const actions = h.store.listEventsOfType(main.id, 'supervision.action').map((e) => e.data);
    assert.ok(!actions.some((a) => a.action === 'branch' && a.targetId === manualFork.id), 'manual fork must not emit supervision branch card');
    assert.ok(actions.some((a) => a.action === 'branch' && a.targetId === forkedChild.id && a.tag === '续接'));
    assert.equal(actions.filter((a) => a.action === 'answer').length, 3);
    const sayAction = actions.find((a) => a.action === 'say')!;
    assert.equal(sayAction.interrupted, true);
    assert.equal(sayAction.targetId, branchRun.id);

    await h.manager.startTurn(main.id, { text: '帮我汇总', fromUser: true });
    await waitFor(() => h.manager.getThread(main.id).status !== 'running');
    const mainPrompt = String(h.store.listEventsOfType(main.id, 'turn.started').at(-1)!.data.text);
    assert.match(mainPrompt, /<calli-forks>[\s\S]*calli related answer[\s\S]*<\/calli-forks>/);
    assert.equal(askedText(mainPrompt), '帮我汇总');
  } finally {
    releaseRunning?.();
    await h.close();
  }
});

test('an armed watch immediately answers recommended optional questions and safe single-use approvals without waking the owner', async () => {
  const questionAnswers: UserInputAnswer[] = [];
  const approvalDecisions: ApprovalDecision[] = [];
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks) {
      if (input.text.includes('AUTO_QUESTION')) {
        const answer = await hooks.requestInput!({
          title: '选方案', kind: 'question',
          questions: [
            { id: 'q1', question: '选哪个？', options: [
              { value: 'a', label: '(Recommended) A' }, { value: 'b', label: 'B' },
            ] },
            { id: 'q1_other', question: 'Other', freeText: true, required: false, options: [] },
          ],
        });
        questionAnswers.push(answer);
      } else if (input.text.includes('AUTO_APPROVAL')) {
        const decision = await hooks.requestApproval({
          title: '运行本地单测',
          options: [
            { optionId: 'once', name: '允许本次', kind: 'allow_once' },
            { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
          ],
          toolCall: { name: 'Bash', rawInput: { command: 'npm test' } },
        });
        approvalDecisions.push(decision);
      }
      hooks.emit({ type: 'message.delta', data: { text: 'done\n[进度] 待验收：完成' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '主线' });
    const q = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '提问分支', forkGroup: main.id, forkKind: 'fork', supervised: true });
    const a = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '审批分支', forkGroup: main.id, forkKind: 'fork', supervised: true });
    const manualAsk = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '手动追问', forkGroup: main.id, forkKind: 'ask' });
    h.manager.topicSupervision.watch(main.id, { mode: 'on' });

    await h.manager.startTurn(q.id, { text: 'AUTO_QUESTION', fromUser: true });
    await h.manager.startTurn(a.id, { text: 'AUTO_APPROVAL', fromUser: true });
    await h.manager.startTurn(manualAsk.id, { text: 'AUTO_APPROVAL', fromUser: true });
    await waitFor(() => h.manager.pendingInputs(q.id).length === 1);
    await waitFor(() => h.manager.pendingApprovals(a.id).length === 1);
    await waitFor(() => h.manager.pendingApprovals(manualAsk.id).length === 1);

    await h.manager.topicSupervision.checkWatch(main.id, 'event');

    await waitFor(() => questionAnswers.length === 1 && approvalDecisions.length === 1);
    assert.deepEqual(JSON.parse(JSON.stringify(questionAnswers[0])), { answers: { q1: ['a'], q1_other: [] } });
    assert.deepEqual(approvalDecisions[0], { optionId: 'once' });
    await waitFor(() => h.manager.getThread(q.id).status !== 'running');
    await waitFor(() => h.manager.getThread(a.id).status !== 'running');
    assert.equal(h.manager.pendingApprovals(manualAsk.id).length, 1, 'unsupervised manual ask must not be auto-approved');
    await h.manager.cancelTurn(manualAsk.id);
    assert.equal(h.store.listTurns(main.id).length, 0, 'safe requests should not consume an owner wakeup');
    const actions = h.store.listEventsOfType(main.id, 'supervision.action').map(e => e.data);
    assert.equal(actions.filter(x => x.action === 'answer').length, 2);

    // When autoApprove is disabled in Dispatch Settings, safe approvals stay pending for the owner instead of auto-answering.
    await h.manager.topicSupervision.patchDispatchSettings({ autoApprove: false });
    const allowedBefore = approvalDecisions.filter((d) => 'optionId' in d).length;
    await h.manager.startTurn(a.id, { text: 'AUTO_APPROVAL', fromUser: true });
    await waitFor(() => h.manager.pendingApprovals(a.id).length === 1);
    await h.manager.topicSupervision.checkWatch(main.id, 'event');
    assert.equal(approvalDecisions.filter((d) => 'optionId' in d).length, allowedBefore);
    assert.equal(h.manager.pendingApprovals(a.id).length, 1);
    await h.manager.cancelTurn(a.id);
  } finally {
    await h.close();
  }
});

test('first dispatch asks for an agent and remember scope, then the saved thread default dispatches directly and arms supervision', async () => {
  const h = await setupHarness({}, { extraAgent: true });
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '主线' });
    const envTools = h.borrowing.environment(main.id)!;
    const pending = h.runCli(['related', 'spawn', '--tag', '派发', '--text', '第一条任务'], envTools);
    const input = await waitFor(() => h.manager.pendingInputs(main.id)[0]);
    assert.deepEqual(input.request.questions.filter(q => q.required !== false).map(q => q.id), ['agent', 'remember']);
    assert.deepEqual(input.request.questions[0].options.map(o => o.value), ['fake', 'fake-b']);
    assert.equal(input.request.dispatch?.task, '第一条任务');
    assert.equal(input.request.dispatch?.defaultAgent, 'fake');
    assert.equal(input.request.dispatch?.defaultWorktree, false);
    assert.ok(input.request.dispatch?.agentDefaults['fake-b']);
    h.manager.inputs.answer(input.inputId, {
      answers: { agent: ['fake-b'], remember: ['thread'] },
    }, true);
    const first = await pending;
    assert.equal(first.agent, 'fake-b');
    assert.equal(first.dispatchDefault.scope, 'thread');
    assert.equal(h.manager.topicSupervision.view(main.id)?.active, true);

    const second = await h.runCli(['related', 'spawn', '--text', '第二条任务'], envTools);
    assert.equal(second.agent, 'fake-b');
    assert.equal(h.manager.pendingInputs(main.id).length, 0);
    const saved = h.store.hubSetting<any>('topicDispatch.defaults', null);
    assert.equal(saved.threads[main.id].agent, 'fake-b');
  } finally {
    await h.close();
  }
});

test('single-card dispatch applies inline model/effort/permission and global remember supersedes stale thread override across threads', async () => {
  const h = await setupHarness({}, {
    extraAgent: true,
    mainAgentOpts: {
      capabilities: { permissionModes: ['ask', 'auto_edit', 'full_access'], defaultPermissionMode: 'ask', models: true, effortLevels: ['low', 'high'] },
      models: [{ id: 'm-main', label: 'Main Model', efforts: ['low', 'high'], isDefault: true }],
    },
    extraAgentOpts: {
      capabilities: { permissionModes: ['ask', 'auto_edit', 'full_access'], defaultPermissionMode: 'ask', models: true, effortLevels: ['low', 'high'] },
      models: [
        { id: 'm-default', label: 'Default', efforts: ['low', 'high'], isDefault: true },
        { id: 'm-fast', label: 'Fast', efforts: ['low', 'high'] },
      ],
    },
  });
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '主线 A' });
    const main2 = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '主线 B' });
    const envMain = h.borrowing.environment(main.id)!;
    const envMain2 = h.borrowing.environment(main2.id)!;

    // 1. First card saves thread-scoped inline config (agent + model + effort + permission).
    const firstPending = h.runCli(['related', 'spawn', '--text', '单卡配置任务一'], envMain);
    const firstInput = await waitFor(() => h.manager.pendingInputs(main.id)[0]);
    h.manager.inputs.answer(firstInput.inputId, {
      answers: {
        agent: ['fake-b'],
        remember: ['thread'],
        model: ['m-fast'],
        effort: ['high'],
        permission: ['auto_edit'],
        worktree: ['false'],
      },
    }, true);
    const first = await firstPending;
    assert.equal(first.agent, 'fake-b');
    assert.equal(first.model, 'm-fast');
    assert.equal(first.effort, 'high');
    assert.equal(first.permissionMode, 'auto_edit');
    assert.equal(first.dispatchDefault.scope, 'thread');

    // 2. User opens --choose and saves a global default -> clears this thread's stale override and enables global autoDispatch.
    const globalPending = h.runCli(['related', 'spawn', '--choose', '--text', '单卡切换为全局默认'], envMain);
    const globalInput = await waitFor(() => h.manager.pendingInputs(main.id)[0]);
    assert.equal(globalInput.request.dispatch?.defaultAgent, 'fake-b');
    assert.equal(globalInput.request.dispatch?.defaultModel, 'm-fast');
    assert.equal(globalInput.request.dispatch?.defaultPermission, 'auto_edit');
    h.manager.inputs.answer(globalInput.inputId, {
      answers: {
        agent: ['fake'],
        remember: ['global'],
        model: ['__default__'],
        effort: ['__default__'],
        permission: ['full_access'],
        worktree: ['false'],
      },
    }, true);
    const second = await globalPending;
    assert.equal(second.agent, 'fake');
    assert.equal(second.permissionMode, 'full_access');
    assert.equal(second.dispatchDefault.scope, 'global');

    const saved = h.store.hubSetting<any>('topicDispatch.defaults', null);
    assert.equal(saved.threads[main.id], undefined, 'global remember should supersede this thread override');
    assert.equal(saved.global.agent, 'fake');
    assert.equal(saved.global.permissionMode, 'full_access');
    assert.equal(saved.autoDispatch, true);

    // 3. Subsequent dispatches on BOTH the same thread and a brand-new thread launch directly without prompting.
    const directSame = await h.runCli(['related', 'spawn', '--text', '主线 A 直派'], envMain);
    assert.equal(directSame.agent, 'fake');
    assert.equal(directSame.permissionMode, 'full_access');
    assert.equal(h.manager.pendingInputs(main.id).length, 0);

    const directOther = await h.runCli(['related', 'spawn', '--text', '主线 B 直派'], envMain2);
    assert.equal(directOther.agent, 'fake');
    assert.equal(directOther.permissionMode, 'full_access');
    assert.equal(h.manager.pendingInputs(main2.id).length, 0);
  } finally {
    await h.close();
  }
});

test('continuous watch wakes main thread on branch block, deduplicates, supports recurring loop across restart, and auto-retires on completion', async () => {
  const mainWakeups: string[] = [];
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks) {
      if (input.text.includes('<calli-supervision-wake>')) {
        mainWakeups.push(input.text);
        hooks.emit({ type: 'message.delta', data: { text: '已巡检处理' } });
        return { stopReason: 'end_turn' };
      }
      if (input.text.includes('BLOCK_ME')) {
        hooks.emit({ type: 'message.delta', data: { text: '卡在方案选择\n[进度] 需要你：请选方案 A 或 B' } });
        return { stopReason: 'end_turn' };
      }
      if (input.text.includes('FINISH_NOW')) {
        hooks.emit({
          type: 'message.delta',
          data: {
            text: '全部改好\n[进度] 待验收：THIN_WAKE_SUMMARY 已完成\n<calli-result>{"summary":"THIN_WAKE_SUMMARY 已完成","evidence":["src/final.ts:99"],"verified":["typecheck"],"unverified":[],"risks":[]}</calli-result>',
          },
        });
        return { stopReason: 'end_turn' };
      }
      hooks.emit({ type: 'message.delta', data: { text: '全部改好\n[进度] 待验收：测试通过' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '主线' });
    const branch = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '子分支', forkGroup: main.id, forkKind: 'fork', supervised: true });
    const envTools = h.borrowing.environment(main.id)!;

    // 1. Arm event-driven watch via CLI & inspect via HTTP GET /api/threads/:id/supervision.
    const armed = await h.runCli(['related', 'watch', 'on', '--goal', '盯着子分支把修复做完'], envTools);
    assert.equal(armed.watch.active, true);
    assert.equal(armed.watch.mode, 'watch');
    const getRes = await h.req('GET', `/api/threads/${main.id}/supervision`);
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.watch.active, true);
    assert.equal(getBody.threads[0].id, branch.id);

    // 2. Branch settles blocked -> checkWatch wakes main once; second call with unchanged state deduplicates.
    await h.manager.startTurn(branch.id, { text: 'BLOCK_ME', fromUser: true });
    await waitFor(() => h.manager.getThread(branch.id).status !== 'running');
    const woke1 = await h.manager.topicSupervision.checkWatch(main.id, 'event');
    assert.equal(woke1, true);
    await waitFor(() => h.manager.getThread(main.id).status !== 'running');
    assert.equal(mainWakeups.length, 1);
    assert.match(mainWakeups[0], /若子分支仍在运行，直接调 `calli related finish --visibility silent --summary "\.\.\."` 结束本轮/);
    assert.match(mainWakeups[0], /交由后台 `watch` 自动唤醒；不要调用自身的 `schedule`\/定时器或 `sleep` 挂起当前轮轮询/);

    const wokeDup = await h.manager.topicSupervision.checkWatch(main.id, 'event');
    assert.equal(wokeDup, false);

    // 3. Branch finishes (`review` / `done`) -> watch auto-retires and sends one final wrap-up wake.
    await h.manager.startTurn(branch.id, { text: 'FINISH_NOW', fromUser: true });
    await waitFor(() => h.manager.getThread(branch.id).status !== 'running');
    const wokeFinal = await h.manager.topicSupervision.checkWatch(main.id, 'event');
    assert.equal(wokeFinal, true);
    await waitFor(() => h.manager.getThread(main.id).status !== 'running');
    assert.equal(h.manager.topicSupervision.view(main.id), null);
    const finalWake = mainWakeups.at(-1) ?? '';
    assert.match(finalWake, /THIN_WAKE_SUMMARY 已完成/, 'completion wake uses the thin-result summary');
    assert.match(finalWake, /src\/final\.ts:99/, 'completion wake includes precise evidence');
    assert.doesNotMatch(finalWake, /<calli-result>/, 'raw protocol block is not dumped into the main context');

    // 4. Recurring loop via HTTP PUT, persisted across a simulated daemon restart (new TopicSupervision instance).
    const putRes = await h.req('PUT', `/api/threads/${main.id}/supervision`, {
      intervalMinutes: 10,
      goal: '每 10 分钟检查 PR 状态',
      maxAttempts: 4,
    });
    assert.equal(putRes.status, 200);
    const putBody = await putRes.json();
    assert.equal(putBody.watch.mode, 'loop');
    assert.equal(putBody.watch.intervalMinutes, 10);

    // Force due in persisted settings and verify a freshly constructed TopicSupervision picks it up.
    const saved = h.store.hubSetting<Record<string, any>>('topicSupervision.watches', {});
    saved[main.id].nextAt = new Date(Date.now() - 1000).toISOString();
    h.store.saveHubSetting('topicSupervision.watches', saved);

    const restarted = new TopicSupervision(h.store, h.manager, 60_000, 50, 60_000);
    await restarted.tick();
    await waitFor(() => h.manager.getThread(main.id).status !== 'running');
    assert.equal(restarted.view(main.id)?.attempts, 1);
    restarted.dispose();

    // 5. Silent finish action records visibility: 'silent' cleanly.
    const finRes = await h.runCli(
      ['related', 'finish', '--visibility', 'silent', '--summary', '本轮已代答 1 项并推进子分支'],
      envTools,
    );
    assert.equal(finRes.visibility, 'silent');

    // 6. HTTP DELETE stops watch cleanly.
    const delRes = await h.req('DELETE', `/api/threads/${main.id}/supervision`);
    assert.equal(delRes.status, 200);
    assert.equal(h.manager.topicSupervision.view(main.id), null);
  } finally {
    await h.close();
  }
});

test('silent supervision finish arms the adapter cancel and still ends the turn quietly without an error card', async () => {
  const calls: string[] = [];
  let release!: (result: TurnResult) => void;
  let announceEntered!: () => void;
  const entered = new Promise<void>(resolve => { announceEntered = resolve; });
  const h = await setupHarness({
    async onTurn() {
      announceEntered();
      return new Promise<TurnResult>(resolve => { release = resolve; });
    },
    onSilentFinish: action => calls.push(action),
  }, { mainAgentOpts: { silentFinishShortCircuit: true } });
  try {
    const thread = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '静默督办 Lead' });
    const started = await h.manager.startTurn(thread.id, { text: 'SILENT_FINISH_WIRING', fromUser: false, scheduled: true });
    assert.ok('turnId' in started);
    await entered;

    h.manager.topicSupervision.finish(thread.id, { visibility: 'silent', summary: '安静巡检完成' });
    h.manager.topicSupervision.finish(thread.id, { visibility: 'user', summary: '改为可见收尾' });
    h.manager.topicSupervision.finish(thread.id, { visibility: 'silent', summary: '最终仍静默' });
    assert.deepEqual(calls, ['request', 'disarm', 'request'], 'visible finish promotes/disarms; a later silent finish re-arms');

    release({ stopReason: 'end_turn' });
    const done = await waitFor(() => h.store.listEventsOfType(thread.id, 'turn.done')
      .find(event => event.turnId === started.turnId));
    assert.equal(done.data.stopReason, 'end_turn');
    assert.equal(done.data.quiet, true);
    assert.equal(done.data.wasCancelled, undefined);
    assert.equal(h.store.listEventsOfType(thread.id, 'turn.error').length, 0);
    const actions = h.store.listEventsOfType(thread.id, 'supervision.action');
    assert.equal(actions.filter(event => event.data.action === 'finish' && event.data.visibility === 'silent').length, 2);
  } finally {
    release?.({ stopReason: 'cancelled' });
    await h.close();
  }
});

test('real related finish CLI arms fake agy cancel and stores a quiet normal turn.done', { timeout: 25_000 }, async () => {
  const logDir = mkdtempSync(join(tmpdir(), 'calli-agy-chain-rpc-'));
  const rpcLog = join(logDir, 'rpc.jsonl');
  const agy = new AgyAdapter([process.execPath, join(here, 'fixtures/fake-agy.mjs')], {
    FAKE_AGY_RPC_LOG: rpcLog,
    FAKE_AGY_SILENT_FINISH_HOLD_MS: '3000',
  });
  const h = await setupHarness({}, { extraAdapters: { agy } });
  try {
    const thread = await h.manager.createThread({
      agent: 'agy', cwd: h.dir, title: '真实 CLI 静默督办', permissionMode: 'ask',
    });
    const started = await h.manager.startTurn(thread.id, {
      text: 'SILENT_FINISH_TAIL_ERROR', fromUser: false, scheduled: true,
    });
    assert.ok('turnId' in started);
    await waitFor(() => h.store.listEventsOfType(thread.id, 'tool.start')
      .some(event => event.data.id === 'sf-finish'));

    const finished = await h.runCli(
      ['related', 'finish', '--visibility', 'silent', '--summary', '真实 CLI 静默完成'],
      h.borrowing.environment(thread.id)!,
    );
    assert.equal(finished.visibility, 'silent');

    const done = await waitFor(() => h.store.listEventsOfType(thread.id, 'turn.done')
      .find(event => event.turnId === started.turnId), 8_000);
    assert.equal(done.data.stopReason, 'end_turn');
    assert.equal(done.data.quiet, true);
    assert.equal(h.store.listEventsOfType(thread.id, 'turn.error').length, 0);
    const calls = readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.equal(calls.filter(call => call.method === 'session/cancel' && call.params?._meta?.path === 'silent_finish').length, 1);
  } finally {
    await h.close();
    rmSync(logDir, { recursive: true, force: true });
  }
});

test('calli related spawn & takeover enable sub-agent delegation, child-to-root isolation, and zero-bloat fresh supervision prompts', async () => {
  let releaseStuck: (() => void) | null = null;
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks, signal) {
      if (askedText(input.text).includes('STUCK_TASK')) {
        await new Promise<void>((resolve) => {
          releaseStuck = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (signal.aborted) return { stopReason: 'cancelled' };
        hooks.emit({ type: 'message.delta', data: { text: '自然结束' } });
        return { stopReason: 'end_turn' };
      }
      hooks.emit({ type: 'message.delta', data: { text: `已接手执行：${input.text.slice(0, 60)}\n[进度] 待验收：已完成` } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '全新主对话' });

    // 1. Fresh thread with 0 branches: ordinary chat gets ZERO <calli-forks> tokens.
    await h.manager.startTurn(main.id, { text: '今天天气不错，随便聊聊架构', fromUser: true });
    await waitFor(() => h.manager.getThread(main.id).status !== 'running');
    const plainPrompt = String(h.store.listEventsOfType(main.id, 'turn.started').at(-1)!.data.text);
    assert.doesNotMatch(plainPrompt, /<calli-forks>/);

    // 2. Fresh thread with explicit supervision prompt DOES receive spawn/takeover capability hint cleanly.
    const supAsk = '帮我督办这件事：需要时可拆出接力分支或派子分支推进并盯完';
    await h.manager.startTurn(main.id, { text: supAsk, fromUser: true });
    await waitFor(() => h.manager.getThread(main.id).status !== 'running');
    const supPrompt = String(h.store.listEventsOfType(main.id, 'turn.started').at(-1)!.data.text);
    assert.match(supPrompt, /<calli-forks>[\s\S]*calli related spawn[\s\S]*<\/calli-forks>/);
    assert.equal(askedText(supPrompt), supAsk);

    // 3. Main chat spawns a worker branch (stuck) with acceptance criteria and a second pure worker branch.
    const mainEnv = h.borrowing.environment(main.id)!;
    const worker = await h.runCli(
      ['related', 'spawn', '--tag', '排查', '--done', '定位 OOM 根因', '--done', '补回归测试', '--text', 'STUCK_TASK 排查内存泄漏'],
      mainEnv,
    );
    assert.equal(worker.action, 'spawn');
    assert.equal(worker.tag, '排查');
    assert.match(worker.doneWhen, /定位 OOM 根因/);
    assert.equal(h.manager.getThread(worker.id).supervised, true);
    await waitFor(() => h.manager.getThread(worker.id).status === 'running');

    const childB = await h.runCli(
      ['related', 'spawn', '--tag', '核对', '--text-file', '-'],
      mainEnv,
      '核对配置接线',
    );
    assert.equal(childB.action, 'spawn');
    assert.equal(childB.tag, '核对');
    await waitFor(() => h.manager.getThread(childB.id).status !== 'running');

    // Child prompt gets read-only <calli-forks> + worker scope note, NEVER spawn/watch/supervise commands.
    const childPrompt = String(h.store.listEventsOfType(childB.id, 'turn.started').at(-1)!.data.text);
    assert.match(childPrompt, /只读参考/);
    assert.match(childPrompt, /不要派生子分支/);
    assert.doesNotMatch(childPrompt, /calli related spawn|calli related watch|calli related say/);

    // 4. Single-level enforcement: child branches stay read-only on BOTH root and siblings; all write/supervise ops fail 403.
    const subEnv = h.borrowing.environment(childB.id)!;
    const subListing = await h.runCli(['related'], subEnv);
    const rootEntry = subListing.threads.find((t: any) => t.id === main.id);
    const siblingEntry = subListing.threads.find((t: any) => t.id === worker.id);
    assert.equal(rootEntry.canSupervise, false);
    assert.equal(siblingEntry.canSupervise, false);
    assert.equal(subListing.watch, null);

    await assert.rejects(
      () => h.runCli(['related', 'say', main.id, '--text-file', '-'], subEnv, '试图反向指挥主对话'),
      /子分支仅负责执行当前任务/,
    );
    await assert.rejects(
      () => h.runCli(['related', 'say', worker.id, '--text-file', '-'], subEnv, '试图横向指挥兄弟'),
      /子分支仅负责执行当前任务/,
    );
    await assert.rejects(
      () => h.runCli(['related', 'spawn', '--text', '试图套娃派生'], subEnv),
      /子分支仅负责执行当前任务/,
    );
    await assert.rejects(
      () => h.runCli(['related', 'takeover', worker.id], subEnv),
      /子分支仅负责执行当前任务/,
    );
    await assert.rejects(
      () => h.runCli(['related', 'watch', 'on'], subEnv),
      /子分支仅负责执行当前任务/,
    );
    const childWatchHttp = await h.req('PUT', `/api/threads/${childB.id}/supervision`, { goal: '非法挂督办' });
    assert.equal(childWatchHttp.status, 403);

    // Legacy watch persisted on a child branch self-heals on restart and never exposes view().
    const legacyWatches = h.store.hubSetting<Record<string, any>>('topicSupervision.watches', {});
    legacyWatches[childB.id] = {
      ownerId: childB.id, mode: 'watch', intervalMinutes: null, goal: 'legacy',
      maxAttempts: 12, attempts: 0, nextAt: null, lastFingerprint: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    h.store.saveHubSetting('topicSupervision.watches', legacyWatches);
    assert.equal(h.manager.topicSupervision.view(childB.id), null);
    const healer = new TopicSupervision(h.store, h.manager, 60_000, 50, 60_000);
    healer.start();
    assert.equal(h.store.hubSetting<Record<string, any>>('topicSupervision.watches', {})[childB.id], undefined);
    healer.dispose();

    // 5. Taking over a running branch requires --interrupt; with --interrupt it stops source, transfers supervision & doneWhen, and hands off cleanly.
    await assert.rejects(
      () => h.runCli(['related', 'takeover', worker.id, '--text', '直接接手'], mainEnv),
      /--interrupt/,
    );
    const taken = await h.runCli(
      ['related', 'takeover', worker.id, '--tag', '接手', '--interrupt', '--text-file', '-'],
      mainEnv,
      '跳过阻塞步骤，直接补齐回归单测',
    );
    assert.equal(taken.action, 'takeover');
    assert.equal(taken.fromId, worker.id);
    assert.equal(taken.interrupted, true);
    assert.match(taken.doneWhen, /定位 OOM 根因/);
    await waitFor(() => h.manager.getThread(taken.id).status !== 'running');
    assert.equal(h.manager.getThread(taken.id).forkGroup, main.id, 'takeover stays flat under topic root');
    assert.equal(h.manager.getThread(taken.id).supervised, true);
    assert.equal(h.manager.getThread(worker.id).supervised, false, 'superseded branch yields supervision to takeover successor');

    // 6. Accepting a verified branch marks it done and records a structured accept action.
    const accepted = await h.runCli(['related', 'accept', taken.id, '--note', '回归测试全绿'], mainEnv);
    assert.equal(accepted.action, 'accept');
    assert.equal(accepted.done, true);
    assert.ok(h.manager.getThread(taken.id).doneAt, 'accept marks branch doneAt');
    const acceptAction = h.store.listEventsOfType(main.id, 'supervision.action').map((e) => e.data).find((d) => d.action === 'accept');
    assert.equal(acceptAction?.targetId, taken.id);
    assert.equal(acceptAction?.note, '回归测试全绿');

    // Main thread recorded all 3 inline branch handoff actions (2 spawns + 1 takeover).
    const branchActions = h.store.listEventsOfType(main.id, 'supervision.action')
      .map((e) => e.data)
      .filter((d) => d.action === 'branch');
    assert.equal(branchActions.length, 3);
    assert.ok(branchActions.some((a) => a.targetId === taken.id && a.wake === 'continued'));
  } finally {
    releaseStuck?.();
    await h.close();
  }
});

test('dispatch settings API, --choose override, draft preferences, cross-agent permission, stale-model fallback, abort cleanup, and main-chat review loop', async () => {
  const wakePrompts: string[] = [];
  const h = await setupHarness(
    {
      async onTurn(_sessionId, input, hooks) {
        if (input.text.includes('<calli-supervision-wake>')) {
          wakePrompts.push(input.text);
          hooks.emit({ type: 'message.delta', data: { text: '主对话已完成核验并汇总' } });
          return { stopReason: 'end_turn' };
        }
        hooks.emit({ type: 'message.delta', data: { text: '子任务已完成\n[进度] 待验收：单测已通过' } });
        return { stopReason: 'end_turn' };
      },
    },
    {
      extraAgent: true,
      mainAgentOpts: {
        capabilities: { permissionModes: ['ask', 'auto_edit'], defaultPermissionMode: 'ask', effortLevels: ['high'], modelSwitch: true },
        models: [{ id: 'main-m1', label: 'Main M1', efforts: ['high'], isDefault: true }],
      },
      extraAgentOpts: {
        capabilities: {
          permissionModes: ['ask', 'auto_edit', 'full_access'],
          defaultPermissionMode: 'full_access',
          effortLevels: ['high', 'xhigh'],
          modelSwitch: true,
        },
        models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['high', 'xhigh'], isDefault: true }],
      },
    },
  );

  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '主对话', model: 'main-m1', effort: 'high', permissionMode: 'ask' });
    const envTools = h.borrowing.environment(main.id)!;

    // 1. Explicit --agent reads draftModelPreferences (model + effort) and uses target's defaultPermissionMode (full_access).
    await h.manager.patchDraftModelPreference({ agent: 'fake-b', model: 'gemini-4-neon', effort: 'xhigh' });
    const explicit = await h.runCli(['related', 'spawn', '--agent', 'fake-b', '--text', '用 Neon xhigh 跑任务'], envTools);
    assert.equal(explicit.agent, 'fake-b');
    assert.equal(explicit.model, 'gemini-4-neon');
    assert.equal(explicit.effort, 'xhigh');
    assert.equal(explicit.permissionMode, 'full_access');

    // 2. Same-agent spawn without draft preference still inherits main thread's model & effort.
    const sameAgent = await h.runCli(['related', 'spawn', '--agent', 'fake', '--text', '同实例继承测试'], envTools);
    assert.equal(sameAgent.agent, 'fake');
    assert.equal(sameAgent.model, 'main-m1');
    assert.equal(sameAgent.effort, 'high');

    // 3. Settings API configures global default (Agent + Model + Effort + Permission) with autoDispatch: true -> direct spawn without card.
    const patchRes = await h.req('PATCH', '/api/dispatch-settings', {
      global: { agent: 'fake-b', model: 'gemini-4-neon', effort: 'xhigh', permissionMode: 'auto_edit' },
      autoDispatch: true,
      autoApprove: true,
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.global.agent, 'fake-b');
    assert.equal(patched.global.permissionMode, 'auto_edit');
    assert.equal(patched.autoDispatch, true);

    const direct = await h.runCli(['related', 'spawn', '--text', '全局默认直派任务'], envTools);
    assert.equal(direct.agent, 'fake-b');
    assert.equal(direct.model, 'gemini-4-neon');
    assert.equal(direct.effort, 'xhigh');
    assert.equal(direct.permissionMode, 'auto_edit');
    assert.equal(direct.dispatchDefault.scope, 'global');
    assert.equal(h.manager.pendingInputs(main.id).length, 0);

    // 4. --choose forces the dispatch card EVEN when a global/thread default is already saved, and remembers thread override.
    const rechoosePending = h.runCli(['related', 'spawn', '--choose', '--text', '强制重选任务'], envTools);
    const card = await waitFor(() => h.manager.pendingInputs(main.id)[0]);
    assert.equal(card.request.questions[0].options[0].value, 'fake-b', 'current default agent floats first on the choice card');
    h.manager.inputs.answer(card.inputId, { answers: { agent: ['fake'], remember: ['thread'] } }, true);
    const rechosen = await rechoosePending;
    assert.equal(rechosen.agent, 'fake');
    assert.equal(rechosen.dispatchDefault.scope, 'thread');

    // 5. Clearing thread override via PATCH /api/dispatch-settings falls back to global; stale saved model falls back cleanly instead of 400.
    h.store.saveHubSetting('topicDispatch.defaults', {
      threads: { [main.id]: { agent: 'fake-b', model: 'retired-model-id', effort: 'xhigh', permissionMode: 'full_access', rememberedAt: new Date().toISOString() } },
      global: { agent: 'fake-b', model: 'gemini-4-neon', effort: 'xhigh', permissionMode: 'full_access', rememberedAt: new Date().toISOString() },
      autoDispatch: true,
      autoApprove: true,
    });
    const staleFallback = await h.runCli(['related', 'spawn', '--text', '陈旧模型降级测试'], envTools);
    assert.equal(staleFallback.agent, 'fake-b');
    assert.equal(staleFallback.model, null);

    const clearRes = await h.req('PATCH', '/api/dispatch-settings', { clearThreadId: main.id, autoDispatch: false });
    assert.equal(clearRes.status, 200);
    const afterClear = await clearRes.json();
    assert.equal(afterClear.threads[main.id], undefined);
    assert.equal(afterClear.autoDispatch, false);

    // 6. Disconnecting / aborting an in-flight dispatch card immediately cancels the pending card so no ghost spawn occurs.
    const ac = new AbortController();
    const abortedSpawn = h.manager.topicSupervision.spawn(main.id, { text: '断开取消测试' }, ac.signal);
    const ghostCard = await waitFor(() => h.manager.pendingInputs(main.id)[0]);
    assert.ok(ghostCard.request.id?.startsWith('dispatch-'));
    ac.abort();
    await assert.rejects(() => abortedSpawn, /派发请求已中断|已取消派发/);
    assert.equal(h.manager.pendingInputs(main.id).length, 0);

    // 7. When branches settle at `review`, main chat receives a verification/acceptance wake (and `say` re-arms supervision).
    await waitFor(() => h.manager.getThread(staleFallback.id).status !== 'running');
    const woke = await h.manager.topicSupervision.checkWatch(main.id, 'event');
    assert.equal(woke, true);
    await waitFor(() => wakePrompts.length > 0 && h.manager.getThread(main.id).status !== 'running');
    assert.match(wakePrompts[0], /主对话直接完成验收/);
    assert.equal(h.manager.topicSupervision.view(main.id), null, 'watch retires after acceptance wake');

    // Pushing back with `calli related say` re-arms supervision automatically.
    await h.runCli(['related', 'say', staleFallback.id, '--text-file', '-'], envTools, '请补充边界测试');
    assert.equal(h.manager.topicSupervision.view(main.id)?.active, true);
  } finally {
    await h.close();
  }
});

test('supervision queue replaces pending nudges in place, prioritizes human turns, backs off during human cooldown, and stays decoupled from coordination', async () => {
  let releaseBusy: (() => void) | null = null;
  const deliveredOrder: string[] = [];
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks, signal) {
      const asked = askedText(input.text);
      if (asked.includes('LONG_WORK')) {
        await new Promise<void>((resolve) => {
          releaseBusy = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (signal.aborted) return { stopReason: 'cancelled' };
        hooks.emit({ type: 'message.delta', data: { text: '长任务结束' } });
        return { stopReason: 'end_turn' };
      }
      deliveredOrder.push(asked);
      hooks.emit({ type: 'message.delta', data: { text: `处理完成：${asked.slice(0, 40)}` } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '主线对话' });
    const mainEnv = h.borrowing.environment(main.id)!;
    const child = await h.runCli(['related', 'spawn', '--tag', '实现', '--text', 'LONG_WORK 写插件'], mainEnv);
    await waitFor(() => h.manager.getThread(child.id).status === 'running');

    // 1. Three consecutive `calli related say` nudges collapse to ONE in-place queued entry (latest text wins).
    await h.runCli(['related', 'say', child.id, '--text-file', '-'], mainEnv, '第一次推进：查 runner');
    await h.runCli(['related', 'say', child.id, '--text-file', '-'], mainEnv, '第二次推进：查出站');
    await h.runCli(['related', 'say', child.id, '--text-file', '-'], mainEnv, '第三次推进：只保留最新指令');
    const afterThreeSays = h.manager.threadView(child.id).queued;
    assert.equal(afterThreeSays.length, 1, 'repeated supervision nudges must replace in place instead of stacking');
    assert.match(afterThreeSays[0]!.text, /第三次推进：只保留最新指令/);

    // 2. Human turn sent via HTTP jumps AHEAD of the queued supervision nudge and activates human-present cooldown.
    const humanRes = await h.req('POST', `/api/threads/${child.id}/turns`, { text: 'wecom plugin 写了吗？', queue: true });
    assert.equal(humanRes.status, 202);
    const afterHuman = h.manager.threadView(child.id).queued;
    assert.equal(afterHuman.length, 2);
    assert.equal(afterHuman[0]!.text, 'wecom plugin 写了吗？', 'human turn must jump ahead of supervision nudge');
    assert.match(afterHuman[1]!.text, /第三次推进：只保留最新指令/);

    // Subsequent supervision say while human is active reports userActive=true and stays behind human turn.
    const fourthSay = await h.runCli(['related', 'say', child.id, '--text-file', '-'], mainEnv, '第四次推进：仍在人后');
    assert.equal(fourthSay.userActive, true);
    const afterFourth = h.manager.threadView(child.id).queued;
    assert.equal(afterFourth.length, 2);
    assert.equal(afterFourth[0]!.text, 'wecom plugin 写了吗？');
    assert.match(afterFourth[1]!.text, /第四次推进：仍在人后/);

    // Releasing the busy turn delivers human turn BEFORE supervision nudge!
    releaseBusy?.();
    await waitFor(() => deliveredOrder.length >= 2 && h.manager.getThread(child.id).status !== 'running');
    assert.equal(deliveredOrder[0], 'wecom plugin 写了吗？');
    assert.match(deliveredOrder[1]!, /第四次推进：仍在人后/);

    // 3. During human cooldown, routine idle checkWatch backs off instead of waking main.
    const wokeWhileUserActive = await h.manager.topicSupervision.checkWatch(main.id, 'event');
    assert.equal(wokeWhileUserActive, false, 'watch must yield while user recently spoke in child branch');

    // 4. Side-chat ask refuses supervision until explicitly adopted via PATCH; detaching clears supervised.
    const ask = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '划词追问', forkGroup: main.id, forkKind: 'ask' });
    await assert.rejects(
      () => h.runCli(['related', 'say', ask.id, '--text-file', '-'], mainEnv, '别动划词追问'),
      /划词追问会话默认不纳入督办/,
    );
    const adoptRes = await h.req('PATCH', `/api/threads/${ask.id}`, { supervised: true });
    assert.equal(adoptRes.status, 200);
    assert.equal((await adoptRes.json()).supervised, true);
    const detachRes = await h.req('PATCH', `/api/threads/${ask.id}`, { forkGroup: null });
    assert.equal(detachRes.status, 200);
    assert.equal((await detachRes.json()).supervised, false);

    // 5. Explicit collaboration thread keeps single-track <calli-coordination> without calli related spawn cross-bleed.
    const collabRoot = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '协作主控' });
    await h.coordination.enable(collabRoot.id, { directories: [h.dir], agents: ['fake'] });
    await h.manager.startTurn(collabRoot.id, { text: '帮我督办并派活写测试', fromUser: true });
    await waitFor(() => h.manager.getThread(collabRoot.id).status !== 'running');
    const collabPrompt = String(h.store.listEventsOfType(collabRoot.id, 'turn.started').at(-1)!.data.text);
    assert.match(collabPrompt, /<calli-coordination>/);
    assert.doesNotMatch(collabPrompt, /calli related spawn/, 'collaboration prompt must not dual-track calli related spawn');
  } finally {
    releaseBusy?.();
    await h.close();
  }
});

test('supervised children stay muted on unread/notice, wake supervisor on child notice, and silent supervision finishes quietly', async () => {
  const wakePrompts: string[] = [];
  let finishSilentOwnerId: string | null = null;
  let silentSupervision: TopicSupervision | null = null;
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks) {
      if (input.text.includes('<calli-supervision-wake>')) {
        wakePrompts.push(input.text);
        if (finishSilentOwnerId && silentSupervision) {
          silentSupervision.finish(finishSilentOwnerId, { visibility: 'silent', summary: '已静默转交核验' });
        }
        hooks.emit({ type: 'message.delta', data: { text: '安静巡检完成' } });
        return { stopReason: 'end_turn' };
      }
      hooks.emit({ type: 'message.delta', data: { text: '子任务结果\n[进度] 待验收：单测通过' } });
      return { stopReason: 'end_turn' };
    },
  });
  silentSupervision = h.manager.topicSupervision;

  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '主线' });
    const mainEnv = h.borrowing.environment(main.id)!;

    // 1. Spawned supervised child finishes its hub-driven turn WITHOUT marking child unread, and carries mute prompt rule.
    const spawned = await h.runCli(['related', 'spawn', '--tag', '执行', '--text', '完成子任务并回报'], mainEnv);
    await waitFor(() => h.manager.getThread(spawned.id).status !== 'running');
    assert.equal(h.store.getThread(spawned.id)?.unread, false, 'supervised child completion must not mark child unread');
    const childStartPrompt = String(h.store.listEventsOfType(spawned.id, 'turn.started').at(-1)!.data.text);
    assert.match(childStartPrompt, /不要调用 `calli notify`/);

    // 2. Child calling notice() stays muted (no unread) and wakes the supervising root with its message.
    await h.manager.updateThread(main.id, { unread: false });
    finishSilentOwnerId = main.id;
    h.manager.notice(spawned.id, '发现配置冲突，需要主对话决定');
    assert.equal(h.store.getThread(spawned.id)?.unread, false);
    const woke = await h.manager.topicSupervision.checkWatch(main.id, 'event');
    assert.equal(woke, true);
    await waitFor(() => h.manager.getThread(main.id).status !== 'running');
    assert.match(wakePrompts.at(-1) ?? '', /发现配置冲突，需要主对话决定/);
    // Silent finish marked the root turn quiet -> root stays read (unread: false) with quiet: true on turn.done.
    assert.equal(h.store.getThread(main.id)?.unread, false, 'silent supervision finish must keep root unread=false');
    const lastRootDone = h.store.listEventsOfType(main.id, 'turn.done').at(-1);
    assert.equal(lastRootDone?.data.quiet, true);

    // 3. Direct human message in the child still marks unread on finish, and accept() clears unread cleanly.
    await h.manager.startTurn(spawned.id, { text: '我手动问你一句', fromUser: true });
    await waitFor(() => h.manager.getThread(spawned.id).status !== 'running');
    assert.equal(h.store.getThread(spawned.id)?.unread, true);
    await h.runCli(['related', 'accept', spawned.id, '--note', '已核验'], mainEnv);
    assert.equal(h.store.getThread(spawned.id)?.unread, false);
    assert.ok(h.store.getThread(spawned.id)?.doneAt);
  } finally {
    await h.close();
  }
});

test('manual handoff continuations (supervised=false) can dispatch & supervise workers while dispatched workers and asks remain locked', async () => {
  const h = await setupHarness({
    async onTurn(_sessionId, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: '已完成\n[进度] 待验收：单测全过' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const originalRoot = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '🛠️读技术方案并开始写代码' });
    // User hands off / switches agent into a continuation session (forkGroup = originalRoot.id, supervised = false).
    const handoff = await h.manager.createThread({
      agent: 'fake',
      cwd: h.dir,
      title: '继续，晚上我的要求，完成被动逻辑',
      forkedFrom: originalRoot.id,
      forkGroup: originalRoot.id,
      forkKind: 'handoff',
    });
    assert.equal(handoff.supervised, false);

    // 1. Handoff continuation receives full supervision prompt & can spawn a supervised worker.
    await h.manager.startTurn(handoff.id, { text: '帮我派发子分支实现插件', fromUser: true });
    await waitFor(() => h.manager.getThread(handoff.id).status !== 'running');
    const handoffPrompt = String(h.store.listEventsOfType(handoff.id, 'turn.started').at(-1)!.data.text);
    assert.match(handoffPrompt, /calli related spawn/);

    const handoffEnv = h.borrowing.environment(handoff.id)!;
    const worker = await h.runCli(
      ['related', 'spawn', '--tag', 'wecom-plugin', '--done', '完成插件输出源码', '--text', '实现企微插件'],
      handoffEnv,
    );
    assert.equal(worker.action, 'spawn');
    assert.equal(h.manager.getThread(worker.id).forkGroup, originalRoot.id);
    assert.equal(h.manager.getThread(worker.id).forkedFrom, handoff.id);
    assert.equal(h.manager.getThread(worker.id).supervised, true);
    assert.equal(h.manager.topicSupervision.view(handoff.id)?.active, true, 'watch arms on the handoff supervisor');
    assert.equal(h.manager.topicSupervision.supervisorOf(worker.id)?.id, handoff.id, 'worker supervisor resolves to handoff, not stale root');
    await waitFor(() => h.manager.getThread(worker.id).status !== 'running');

    // Handoff cannot accidentally steer the original topic root as a child.
    await assert.rejects(
      () => h.runCli(['related', 'say', originalRoot.id, '--text-file', '-'], handoffEnv, '反向操控根会话'),
      /不能把话题主对话当作子分支/,
    );

    // 2. The dispatched worker (supervised=true) is STILL locked as a pure worker (403 on spawn/watch/say).
    const workerEnv = h.borrowing.environment(worker.id)!;
    await assert.rejects(
      () => h.runCli(['related', 'spawn', '--text', '禁止套娃'], workerEnv),
      /受督办子分支仅负责执行当前任务/,
    );
    await assert.rejects(
      () => h.runCli(['related', 'watch', 'on'], workerEnv),
      /受督办子分支仅负责执行当前任务/,
    );

    // 3. Quick side-chat ask (forkKind='ask') also remains locked from spawning.
    const ask = await h.manager.createThread({
      agent: 'fake',
      cwd: h.dir,
      title: '划词追问',
      forkGroup: originalRoot.id,
      forkKind: 'ask',
    });
    const askEnv = h.borrowing.environment(ask.id)!;
    await assert.rejects(
      () => h.runCli(['related', 'spawn', '--text', '追问里不能派活'], askEnv),
      /受督办子分支仅负责执行当前任务/,
    );
  } finally {
    await h.close();
  }
});

test('supervisedBy blocks cross-owner theft, parallel handoff recruitment, and interference with active supervisors', async () => {
  const h = await setupHarness({
    async onTurn(_sessionId, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const root = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '话题根' });
    const handoff = async (title: string) => h.manager.createThread({
      agent: 'fake',
      cwd: h.dir,
      title,
      forkedFrom: root.id,
      forkGroup: root.id,
      forkKind: 'handoff',
    });
    const a = await handoff('平行 handoff A');
    const b = await handoff('平行 handoff B');
    const c = await handoff('平行 handoff C');
    const workerA = await h.manager.forkThread(a.id, {
      grouped: true, lightweight: true, forkKind: 'fork', forkTag: 'A 的 worker', supervised: true,
    });
    const workerB = await h.manager.forkThread(b.id, {
      grouped: true, lightweight: true, forkKind: 'fork', forkTag: 'B 的 worker', supervised: true,
    });
    const sup = h.manager.topicSupervision;

    assert.equal(workerA.supervisedBy, a.id, 'spawned worker records its actual owner');
    assert.equal(workerB.supervisedBy, b.id);
    assert.equal(sup.supervisorOf(workerA.id)?.id, a.id);
    assert.equal(sup.supervisorOf(workerB.id)?.id, b.id);

    // A cannot answer/say/accept/stop B's worker.
    assert.throws(
      () => sup.answer(a.id, { target: workerB.id, requestId: 'missing-request' }),
      /该子分支当前由其他会话督办/,
    );
    await assert.rejects(
      () => sup.say(a.id, { target: workerB.id, text: '抢单' }),
      /该子分支当前由其他会话督办/,
    );
    await assert.rejects(
      () => sup.accept(a.id, { target: workerB.id }),
      /该子分支当前由其他会话督办/,
    );
    await assert.rejects(
      () => sup.stop(a.id, { target: workerB.id }),
      /该子分支当前由其他会话督办/,
    );
    assert.equal(h.store.getThread(workerB.id)?.supervisedBy, b.id, 'failed theft never rewrites ownership');

    // C is an idle independent peer with no children: A still cannot recruit it.
    assert.throws(
      () => sup.answer(a.id, { target: c.id, requestId: 'missing-request' }),
      /平行手动分支彼此独立/,
    );
    await assert.rejects(
      () => sup.say(a.id, { target: c.id, text: '征召平级' }),
      /平行手动分支彼此独立/,
    );
    await assert.rejects(
      () => sup.accept(a.id, { target: c.id }),
      /平行手动分支彼此独立/,
    );
    await assert.rejects(
      () => sup.stop(a.id, { target: c.id }),
      /平行手动分支彼此独立/,
    );
    assert.equal(h.store.getThread(c.id)?.supervised, false);

    // B owns unfinished workerB: neither the root nor A may steer or enroll B.
    for (const owner of [root.id, a.id]) {
      await assert.rejects(
        () => sup.stop(owner, { target: b.id }),
        /该分支正在独立督办自己的子任务/,
      );
    }
    const enrollB = await h.req('PATCH', `/api/threads/${b.id}`, { supervised: true });
    assert.equal(enrollB.status, 409);

    // C holding an active watch is equally untouchable until the watch stops.
    sup.watch(c.id, { mode: 'on' });
    await assert.rejects(
      () => sup.stop(root.id, { target: c.id }),
      /该分支正在独立督办自己的子任务/,
    );
    const enrollC = await h.req('PATCH', `/api/threads/${c.id}`, { supervised: true });
    assert.equal(enrollC.status, 409);
    sup.disableWatch(c.id, false);

    // The root can still adopt an unassigned idle branch, and adoption persists the root owner.
    await sup.say(root.id, { target: c.id, text: '话题根接管' });
    assert.equal(h.store.getThread(c.id)?.supervised, true);
    assert.equal(h.store.getThread(c.id)?.supervisedBy, root.id);

    // Releasing supervision clears the owner link.
    await h.manager.updateThread(c.id, { supervised: false });
    assert.equal(h.store.getThread(c.id)?.supervised, false);
    assert.equal(h.store.getThread(c.id)?.supervisedBy, null);
  } finally {
    await h.close();
  }
});

test('watch wakeups and related listings follow supervisedBy instead of broadcasting to every same-topic handoff', async () => {
  const previousCoalesce = process.env.CALLI_TOPIC_SUPERVISE_COALESCE_MS;
  process.env.CALLI_TOPIC_SUPERVISE_COALESCE_MS = '40';
  let releaseBlock: (() => void) | null = null;
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks, signal) {
      if (input.text.includes('BLOCK_OWNERSHIP_TEST')) {
        await new Promise<void>((resolve) => {
          releaseBlock = resolve;
          // The harness closes through cancellation; unblock then too.
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { stopReason: 'cancelled' };
      }
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const root = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '话题根' });
    const makeHandoff = (title: string) => h.manager.createThread({
      agent: 'fake', cwd: h.dir, title, forkedFrom: root.id, forkGroup: root.id, forkKind: 'handoff',
    });
    const a = await makeHandoff('watch handoff A');
    const b = await makeHandoff('watch handoff B');
    const workerA = await h.manager.forkThread(a.id, {
      grouped: true, lightweight: true, forkKind: 'fork', supervised: true,
    });
    const workerB = await h.manager.forkThread(b.id, {
      grouped: true, lightweight: true, forkKind: 'fork', supervised: true, firstMessage: 'BLOCK_OWNERSHIP_TEST',
    });
    await waitFor(() => h.manager.getThread(workerB.id)?.status === 'running');

    const sup = h.manager.topicSupervision;
    // Persist B's watch first: the old implementation returned the first same-group watch owner.
    sup.watch(b.id, { mode: 'on' });
    sup.watch(a.id, { mode: 'on' });
    assert.equal(sup.supervisorOf(workerA.id)?.id, a.id, 'watch insertion order cannot change workerA ownership');
    assert.equal(sup.supervisorOf(workerB.id)?.id, b.id);

    const wakeTurns = (ownerId: string) => h.store.listEventsOfType(ownerId, 'turn.started')
      .filter((event) => String(event.data.text ?? '').includes('<calli-supervision-wake>')).length;

    h.manager.notice(workerA.id, 'only A should hear this');
    await waitFor(() => wakeTurns(a.id) >= 1, 5000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(wakeTurns(b.id), 0, 'workerA notice must not wake parallel handoff B');

    const listingA = sup.related(a.id);
    const rowA = listingA.threads.find((item) => item.id === workerA.id)!;
    const rowB = listingA.threads.find((item) => item.id === workerB.id)!;
    assert.equal(rowA.canSupervise, true);
    assert.equal(rowA.supervisedBy, a.id);
    assert.equal(rowB.canSupervise, false);
    assert.equal(rowB.supervisedBy, b.id);

    const listingB = sup.related(b.id);
    const rowAForB = listingB.threads.find((item) => item.id === workerA.id)!;
    assert.equal(rowAForB.canSupervise, false);
  } finally {
    releaseBlock?.();
    if (previousCoalesce === undefined) delete process.env.CALLI_TOPIC_SUPERVISE_COALESCE_MS;
    else process.env.CALLI_TOPIC_SUPERVISE_COALESCE_MS = previousCoalesce;
    await h.close();
  }
});

test('legacy supervised rows fall back forkedFrom then forkGroup, and PATCH adoption picks the same owner', async () => {
  const h = await setupHarness({
    async onTurn(_sessionId, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const root = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '话题根' });
    const handoff = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: '手动 handoff', forkedFrom: root.id, forkGroup: root.id, forkKind: 'handoff',
    });
    const legacyFromParent = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: '旧数据：forkedFrom handoff',
      forkedFrom: handoff.id, forkGroup: root.id, forkKind: 'fork', supervised: true, supervisedBy: null,
    });
    const legacyFromRoot = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: '旧数据：无 forkedFrom',
      forkGroup: root.id, forkKind: 'fork', supervised: true, supervisedBy: null,
    });
    const sup = h.manager.topicSupervision;
    assert.equal(sup.effectiveSupervisorId(h.store.getThread(legacyFromParent.id)), handoff.id);
    assert.equal(sup.supervisorOf(legacyFromParent.id)?.id, handoff.id);
    assert.equal(sup.effectiveSupervisorId(h.store.getThread(legacyFromRoot.id)), root.id);
    assert.equal(sup.supervisorOf(legacyFromRoot.id)?.id, root.id);

    const otherRoot = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '另一个话题根' });
    const crossTopicOwner = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: '显式 owner 跨话题',
      forkGroup: root.id, forkKind: 'fork', supervised: true, supervisedBy: otherRoot.id,
    });
    assert.equal(sup.effectiveSupervisorId(h.store.getThread(crossTopicOwner.id)), null);
    const pureWorkerOwner = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: '显式 owner 是纯 worker',
      forkGroup: root.id, forkKind: 'fork', supervised: true, supervisedBy: legacyFromParent.id,
    });
    assert.equal(sup.effectiveSupervisorId(h.store.getThread(pureWorkerOwner.id)), null);

    const claimedByParent = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: '待纳入：forkedFrom handoff',
      forkedFrom: handoff.id, forkGroup: root.id, forkKind: 'fork',
    });
    const adoptByParent = await h.req('PATCH', `/api/threads/${claimedByParent.id}`, { supervised: true });
    assert.equal(adoptByParent.status, 200);
    assert.equal((await adoptByParent.json()).supervisedBy, handoff.id);

    const claimedByRoot = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: '待纳入：无 forkedFrom', forkGroup: root.id, forkKind: 'handoff',
    });
    const adoptByRoot = await h.req('PATCH', `/api/threads/${claimedByRoot.id}`, { supervised: true });
    assert.equal(adoptByRoot.status, 200);
    assert.equal((await adoptByRoot.json()).supervisedBy, root.id);

    const released = await h.req('PATCH', `/api/threads/${claimedByRoot.id}`, { supervised: false });
    assert.equal(released.status, 200);
    assert.equal((await released.json()).supervisedBy, null);
  } finally {
    await h.close();
  }
});

test('an old threads table gains supervised_by losslessly on open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'calli-supervised-by-migration-'));
  const dataDir = join(dir, 'data');
  const base = { agent: 'fake', cwd: dir, permissionMode: 'ask', model: null, effort: null } as const;
  let store = new Store(dataDir);
  try {
    store.createThread({ id: 'root', title: 'root', ...base });
    store.createThread({
      id: 'legacy-child', title: 'legacy child', ...base,
      forkGroup: 'root', forkKind: 'fork', supervised: true, supervisedBy: 'root',
    });
  } finally {
    store.close();
  }

  const raw = new DatabaseSync(join(dataDir, 'hub.db'));
  try {
    raw.exec('ALTER TABLE threads DROP COLUMN supervised_by');
  } finally {
    raw.close();
  }

  store = new Store(dataDir);
  try {
    const child = store.getThread('legacy-child');
    assert.equal(child?.supervised, true, 'supervised flag survives the old schema');
    assert.equal(child?.supervisedBy, null, 'missing column reads as legacy NULL');
    assert.equal(store.getThread('root')?.title, 'root');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archived handoff owner falls back to the topic root for events, watches, summaries and mute routing', async () => {
  const h = await setupHarness({
    async onTurn(_sessionId, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const root = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '话题根' });
    const makeHandoff = (title: string) => h.manager.createThread({
      agent: 'fake', cwd: h.dir, title, forkedFrom: root.id, forkGroup: root.id, forkKind: 'handoff',
    });
    const handoffA = await makeHandoff('即将归档的 A');
    const handoffB = await makeHandoff('平行 B');
    const workerA = await h.manager.forkThread(handoffA.id, {
      grouped: true, lightweight: true, forkKind: 'fork', supervised: true,
    });
    const sup = h.manager.topicSupervision;

    await h.manager.updateThread(handoffA.id, { archived: true });
    assert.equal(sup.effectiveSupervisorId(h.store.getThread(workerA.id)), root.id);
    assert.equal(sup.supervisorOf(workerA.id)?.id, root.id);
    assert.equal(sup.isMutedChild(workerA.id), true, 'root fallback keeps the child muted');
    await assert.rejects(
      () => sup.say(handoffB.id, { target: workerA.id, text: '不许趁机抢单' }),
      /其他会话督办/,
      'archived A must not transfer ownership to parallel B',
    );

    const rootRow = sup.related(root.id).threads.find((item) => item.id === workerA.id)!;
    assert.equal(rootRow.canSupervise, true);
    assert.equal(rootRow.supervisedBy, root.id);

    sup.watch(root.id, { mode: 'on' });
    const status = sup.watch(root.id, { mode: 'status' });
    assert.equal(status.counts.total, 1, 'root summary counts the fallen handoff worker');

    h.manager.notice(workerA.id, '归档后仍由根督办');
    assert.equal(await sup.checkWatch(root.id, 'event'), true, 'root checkWatch handles the worker');
  } finally {
    await h.close();
  }
});

test('auto-fork and direct forks from pure workers preserve the real supervisor instead of the old worker', async () => {
  const h = await setupHarness({
    async onTurn(_sessionId, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: '续跑完成' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const root = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '话题根' });
    const handoffA = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: 'handoff A',
      forkedFrom: root.id, forkGroup: root.id, forkKind: 'handoff',
    });
    const rootWorker = await h.manager.forkThread(root.id, {
      grouped: true, lightweight: true, forkKind: 'fork', supervised: true,
    });
    const rootNext = await h.manager.executeAutoFork(rootWorker.id, { agent: 'fake' });
    assert.equal(rootNext.supervisedBy, root.id);
    assert.equal(h.store.getThread(rootWorker.id)?.supervised, false);
    assert.equal(h.manager.topicSupervision.isActiveSupervisor(rootWorker.id), false);

    const aWorker = await h.manager.forkThread(handoffA.id, {
      grouped: true, lightweight: true, forkKind: 'fork', supervised: true,
    });
    const aNext = await h.manager.executeAutoFork(aWorker.id, { agent: 'fake' });
    assert.equal(aNext.supervisedBy, handoffA.id);
    assert.equal(h.store.getThread(aWorker.id)?.supervised, false);
    assert.equal(h.manager.topicSupervision.isActiveSupervisor(aWorker.id), false);

    const directSource = await h.manager.forkThread(handoffA.id, {
      grouped: true, lightweight: true, forkKind: 'fork', supervised: true,
    });
    const directChild = await h.manager.forkThread(directSource.id, {
      grouped: true, lightweight: true, forkKind: 'fork', supervised: true,
    });
    assert.equal(directChild.supervisedBy, handoffA.id, 'direct worker fork must not capture its source worker id');
    assert.equal(h.manager.topicSupervision.isActiveSupervisor(directSource.id), false);
  } finally {
    await h.close();
  }
});

test('an idle finished read-only reviewer does not permanently lock its owner as an active supervisor', async () => {
  const h = await setupHarness({
    async onTurn(_sessionId, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: '未发现阻断问题' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const root = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '话题根' });
    const handoffA = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: 'handoff A',
      forkedFrom: root.id, forkGroup: root.id, forkKind: 'handoff',
    });
    const target = await h.manager.forkThread(handoffA.id, {
      grouped: true, lightweight: true, forkKind: 'fork', firstMessage: '实现任务',
    });
    await waitFor(() => h.store.listEventsOfType(target.id, 'turn.done').length > 0);
    await waitFor(() => h.manager.getThread(target.id)?.status !== 'running' && !h.manager.activeTurnId(target.id));
    const sup = h.manager.topicSupervision;
    await sup.accept(handoffA.id, { target: target.id });

    const review = await sup.startReview(handoffA.id, { target: target.id, agent: 'fake' });
    const reviewerId = String(review.reviewerThreadId);
    await waitFor(() => h.manager.getThread(reviewerId)?.status !== 'running', 8000);
    sup.disableWatch(handoffA.id, false);

    assert.equal(h.store.getThread(reviewerId)?.status, 'idle');
    assert.equal(sup.isActiveSupervisor(handoffA.id), false);
  } finally {
    await h.close();
  }
});

test('accept records the acting owner and cross-topic forkGroup moves recompute supervisedBy', async () => {
  const h = await setupHarness({
    async onTurn(_sessionId, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const rootA = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '话题 A' });
    const rootB = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '话题 B' });
    const handoffA = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: 'A 的 handoff',
      forkedFrom: rootA.id, forkGroup: rootA.id, forkKind: 'handoff',
    });
    const unclaimed = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: '待根验收',
      forkedFrom: handoffA.id, forkGroup: rootA.id, forkKind: 'fork',
    });
    const sup = h.manager.topicSupervision;
    await sup.accept(rootA.id, { target: unclaimed.id });
    assert.equal(h.store.getThread(unclaimed.id)?.supervisedBy, rootA.id, 'accept must attribute the actor, not forkedFrom');

    const moving = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: '跨话题移动',
      forkedFrom: handoffA.id, forkGroup: rootA.id, forkKind: 'fork', supervised: true, supervisedBy: handoffA.id,
    });
    const moved = await h.req('PATCH', `/api/threads/${moving.id}`, { forkGroup: rootB.id });
    assert.equal(moved.status, 200);
    assert.equal((await moved.json()).supervisedBy, rootB.id, 'moving to topic B recomputes an ineligible old owner');

    const leadChild = await h.manager.createThread({
      agent: 'fake', cwd: h.dir, title: 'lead 续跑子分支',
      forkGroup: rootA.id, forkKind: 'handoff', supervised: true, supervisedBy: rootA.id,
    });
    h.store.reparentForkGroup(rootA.id, rootB.id);
    assert.equal(h.store.getThread(leadChild.id)?.forkGroup, rootB.id);
    assert.equal(h.store.getThread(leadChild.id)?.supervisedBy, rootB.id);
  } finally {
    await h.close();
  }
});

test('delegate switch and explicit speech force fresh fork instructions without leaking into displayed messages', async () => {
  const h = await setupHarness({
    async onTurn(_sessionId, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '派发识别' });
    const invalid = await h.req('POST', `/api/threads/${main.id}/turns`, { text: 'bad flag', delegate: 'yes' });
    assert.equal(invalid.status, 400);

    const send = async (text: string, delegate?: boolean) => {
      await h.manager.startTurn(main.id, { text, fromUser: true, ...(delegate === undefined ? {} : { delegate }) });
      await waitFor(() => h.manager.getThread(main.id).status !== 'running');
      const started = h.store.listEventsOfType(main.id, 'turn.started').at(-1)!;
      return { prompt: String(started.data.text), display: String(started.data.displayText ?? ''), data: started.data };
    };

    const supervision = await send('督促一下');
    assert.match(supervision.prompt, /<calli-forks>[\s\S]*calli related spawn[\s\S]*<\/calli-forks>/);
    assert.doesNotMatch(supervision.prompt, /<calli-dispatch>/);
    const forkBlock = supervision.prompt.match(/<calli-forks>[\s\S]*?<\/calli-forks>/)![0];
    assert.match(forkBlock, /不要调用自身的 `schedule`\/定时器或 `sleep` 挂起当前轮去轮询子分支/);
    assert.match(forkBlock, /calli related watch on --interval/);
    assert.equal(new Injections(h.store).needed(main.id, 'forks', forkBlock), false, 'the unchanged block is inside its normal deduplication window');

    const spoken = await send('派agent修复');
    assert.match(spoken.prompt, /<calli-forks>/, 'explicit speech bypasses the unchanged-block dedupe');
    assert.match(spoken.prompt, /<calli-dispatch>[\s\S]*检测到用户明确要求派给子 Agent[\s\S]*<\/calli-dispatch>/);
    assert.doesNotMatch(spoken.prompt, /用户已开启本轮/);
    assert.equal(new Injections(h.store).needed(main.id, 'forks', forkBlock), false);

    const switched = await send('修复这个问题', true);
    assert.match(switched.prompt, /<calli-forks>/, 'the switch also bypasses fork-block dedupe');
    assert.match(switched.prompt, /<calli-dispatch>[\s\S]*用户已开启本轮「派给子 Agent」开关[\s\S]*calli related spawn --worktree[\s\S]*<\/calli-dispatch>/);

    for (const [text, result] of [['督促一下', supervision], ['派agent修复', spoken], ['修复这个问题', switched]] as const) {
      assert.equal(askedText(result.prompt), text);
      assert.equal(result.display, text);
      assert.doesNotMatch(result.display, /<calli-(?:dispatch|forks)>/);
    }
    for (const result of [spoken, switched]) {
      assert.match(result.prompt, /派完即结束本轮，由 Calli 后台 `watch` 自动唤醒/);
      assert.match(result.prompt, /不要调用自身的 `schedule`\/定时器或 `sleep` 挂起当前轮轮询子分支/);
    }

    const plain = await send('今天天气不错');
    assert.doesNotMatch(plain.prompt, /<calli-forks>|<calli-dispatch>/);

    const slash = await send('/dispatch 修复', true);
    assert.doesNotMatch(slash.prompt, /<calli-forks>|<calli-dispatch>/, 'slash commands never receive hidden arguments');

    const worker = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '执行分支', forkGroup: main.id, forkKind: 'ask' });
    await h.manager.startTurn(worker.id, { text: '派agent修复', fromUser: true, delegate: true });
    await waitFor(() => h.manager.getThread(worker.id).status !== 'running');
    const workerPrompt = String(h.store.listEventsOfType(worker.id, 'turn.started').at(-1)!.data.text);
    assert.doesNotMatch(workerPrompt, /<calli-dispatch>|calli related spawn/);

    const withBranches = await send('督促一下分支进度');
    const branchFork = withBranches.prompt.match(/<calli-forks>[\s\S]*?<\/calli-forks>/)![0];
    assert.match(branchFork, /同话题关联分支/);
    assert.match(branchFork, /派发或推进子分支后直接结束本轮[\s\S]*不要调用自身的 `schedule`\/定时器或 `sleep` 挂起当前轮去轮询子分支/);
    assert.match(branchFork, /需要定期巡检请用 `calli related watch on --interval`/);

    const collab = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '协作主控' });
    await h.coordination.enable(collab.id, { directories: [h.dir], agents: ['fake'] });
    await h.manager.startTurn(collab.id, { text: '派agent修复', fromUser: true, delegate: true });
    await waitFor(() => h.manager.getThread(collab.id).status !== 'running');
    const collabPrompt = String(h.store.listEventsOfType(collab.id, 'turn.started').at(-1)!.data.text);
    assert.match(collabPrompt, /<calli-coordination>/);
    assert.doesNotMatch(collabPrompt, /<calli-dispatch>|calli related spawn/);
  } finally {
    await h.close();
  }
});

test('defaultDelegate persists through the settings API and is injected only into root conversations', async () => {
  const h = await setupHarness({
    async onTurn(_sessionId, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const initial = await (await h.req('GET', '/api/dispatch-settings')).json();
    assert.equal(initial.defaultDelegate, false);

    const invalid = await h.req('PATCH', '/api/dispatch-settings', { defaultDelegate: 'yes' });
    assert.equal(invalid.status, 400);
    const invalidOverride = await h.req('PATCH', '/api/dispatch-settings', { threadDefaultDelegate: { threadId: 'root', enabled: 'yes' } });
    assert.equal(invalidOverride.status, 400);

    const enabledResponse = await h.req('PATCH', '/api/dispatch-settings', { defaultDelegate: true });
    assert.equal(enabledResponse.status, 200);
    const enabled = await enabledResponse.json();
    assert.equal(enabled.defaultDelegate, true);
    assert.equal(h.store.hubSetting<any>('topicDispatch.defaults', null).defaultDelegate, true);

    const replacedResponse = await h.req('PUT', '/api/dispatch-settings', {
      threads: {}, global: null, autoDispatch: false, autoApprove: true, defaultDelegate: true,
    });
    assert.equal(replacedResponse.status, 200);
    assert.equal((await replacedResponse.json()).defaultDelegate, true);
    assert.equal((await (await h.req('GET', '/api/dispatch-settings')).json()).defaultDelegate, true);

    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '默认派发根对话' });
    const send = async (id: string, text: string, options: {
      delegate?: boolean;
      fromUser?: boolean;
      human?: boolean;
      scheduled?: boolean;
      proactive?: boolean;
      channel?: import('../src/events.js').TurnChannel;
    } = {}) => {
      await h.manager.startTurn(id, {
        text,
        fromUser: options.fromUser ?? true,
        ...(options.delegate === undefined ? {} : { delegate: options.delegate }),
        ...(options.human === undefined ? {} : { human: options.human }),
        ...(options.scheduled === undefined ? {} : { scheduled: options.scheduled }),
        ...(options.proactive === undefined ? {} : { proactive: options.proactive }),
        ...(options.channel ? { channel: options.channel } : {}),
      });
      await waitFor(() => h.manager.getThread(id).status !== 'running');
      const started = h.store.listEventsOfType(id, 'turn.started').at(-1)!;
      return { prompt: String(started.data.text), display: String(started.data.displayText ?? '') };
    };

    const root = await send(main.id, '修复一个非极简问题');
    assert.match(root.prompt, /<calli-dispatch-default>[\s\S]*calli related spawn[\s\S]*<\/calli-dispatch-default>/);
    assert.doesNotMatch(root.prompt, /<calli-dispatch>/);
    const defaultBlock = root.prompt.match(/<calli-dispatch-default>[\s\S]*?<\/calli-dispatch-default>/)![0];
    assert.match(defaultBlock, /派完即结束本轮，由 Calli 后台 `watch` 自动唤醒/);
    assert.match(defaultBlock, /不要调用自身的 `schedule`\/定时器或 `sleep` 挂起当前轮轮询子分支/);
    assert.equal(askedText(root.prompt), '修复一个非极简问题');
    assert.equal(root.display, '修复一个非极简问题');
    assert.doesNotMatch(root.display, /<calli-dispatch-default>/);

    const nextRoot = await send(main.id, '继续处理另一个任务');
    assert.match(nextRoot.prompt, /<calli-dispatch-default>/, 'the short reminder is present on every eligible root turn');

    const spoken = await send(main.id, '派agent修复');
    assert.match(spoken.prompt, /<calli-dispatch>[\s\S]*检测到用户明确要求派给子 Agent/);
    assert.doesNotMatch(spoken.prompt, /<calli-dispatch-default>/);

    const switched = await send(main.id, '修复这个问题', { delegate: true });
    assert.match(switched.prompt, /<calli-dispatch>[\s\S]*用户已开启本轮「派给子 Agent」开关/);
    assert.doesNotMatch(switched.prompt, /<calli-dispatch-default>/);

    const slash = await send(main.id, '/compact');
    assert.doesNotMatch(slash.prompt, /<calli-dispatch-default>|<calli-dispatch>/);

    const wake = await send(main.id, '<calli-supervision-wake>\n请验收已完成的工作。\n</calli-supervision-wake>', { fromUser: false });
    assert.doesNotMatch(wake.prompt, /<calli-dispatch-default>/);

    const scheduled = await send(main.id, '执行定时任务', { fromUser: true, scheduled: true });
    const proactive = await send(main.id, '执行主动跟进', { fromUser: true, proactive: true });
    const workerReport = await send(main.id, '处理工作线程汇报', { fromUser: false, channel: { kind: 'worker', count: 1 } });
    const larkSignals = await send(main.id, '处理飞书系统信号', { fromUser: false, channel: { kind: 'lark', count: 1 } });
    const mixedBatch = await send(main.id, '处理合并批次', {
      fromUser: true,
      channel: { kind: 'mixed', count: 2, parts: [{ kind: 'person', text: '处理合并批次' }, { kind: 'worker', count: 1 }] },
    });
    for (const [label, result] of Object.entries({ scheduled, proactive, workerReport, larkSignals, mixedBatch })) {
      assert.doesNotMatch(result.prompt, /<calli-dispatch-default>/, `${label} is not an ordinary human turn`);
    }
    const externalHuman = await send(main.id, '处理来自飞书的人工消息', { fromUser: false, human: true });
    assert.match(externalHuman.prompt, /<calli-dispatch-default>/, 'authenticated external human messages remain eligible');

    const childInputs = [
      { title: '受督办执行分支', forkGroup: main.id, forkKind: 'fork' as const, supervised: true },
      { title: '手动分叉分支', forkGroup: main.id, forkKind: 'fork' as const, supervised: false },
      { title: '划词追问分支', forkGroup: main.id, forkKind: 'ask' as const, supervised: false },
      { title: '无话题组的旧执行分支', forkKind: 'fork' as const },
      { title: '仅含 forkedFrom 的历史 fork', forkedFrom: main.id },
    ];
    for (const input of childInputs) {
      const child = await h.manager.createThread({ agent: 'fake', cwd: h.dir, ...input });
      if (input.title === '无话题组的旧执行分支') h.store.updateThread(child.id, { supervised: true });
      const forced = await h.req('PATCH', '/api/dispatch-settings', { threadDefaultDelegate: { threadId: child.id, enabled: true } });
      assert.equal(forced.status, 200);
      const result = await send(child.id, '修复一个非极简问题');
      assert.doesNotMatch(result.prompt, /<calli-dispatch-default>/, `${input.title} must never receive the default spawn instruction`);
    }

    await h.req('PATCH', '/api/dispatch-settings', { defaultDelegate: false });
    const enabledForThread = await h.req('PATCH', '/api/dispatch-settings', { threadDefaultDelegate: { threadId: main.id, enabled: true } });
    assert.equal(enabledForThread.status, 200);
    assert.equal((await enabledForThread.json()).threadDelegateOverrides[main.id], true);
    const threadEnabled = await send(main.id, '处理这个会话的新需求');
    assert.match(threadEnabled.prompt, /<calli-dispatch-default>/);

    await h.req('PATCH', '/api/dispatch-settings', { defaultDelegate: true });
    const hiddenForThread = await h.req('PATCH', '/api/dispatch-settings', { threadDefaultDelegate: { threadId: main.id, enabled: false } });
    assert.equal((await hiddenForThread.json()).threadDelegateOverrides[main.id], false);
    const threadDisabled = await send(main.id, '这个会话单独关闭');
    assert.doesNotMatch(threadDisabled.prompt, /<calli-dispatch-default>/);

    const otherRoot = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '跟随全局的根对话' });
    const globalEnabled = await send(otherRoot.id, '另一个根对话跟随全局');
    assert.match(globalEnabled.prompt, /<calli-dispatch-default>/);

    await h.req('PATCH', '/api/dispatch-settings', { threadDefaultDelegate: { threadId: main.id, enabled: null } });
    const inherited = await send(main.id, '清除覆写后跟随全局');
    assert.match(inherited.prompt, /<calli-dispatch-default>/);

    const disabledResponse = await h.req('PATCH', '/api/dispatch-settings', { defaultDelegate: false });
    assert.equal((await disabledResponse.json()).defaultDelegate, false);
    const disabled = await send(main.id, '再处理一个任务');
    assert.doesNotMatch(disabled.prompt, /<calli-dispatch-default>/);
  } finally {
    await h.close();
  }
});

test('queued turns preserve the delegate flag through HTTP enqueue and queue replay', async () => {
  let releaseFirst: (() => void) | null = null;
  let markEntered: (() => void) | null = null;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks) {
      if (input.text.includes('QUEUE_BLOCK')) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; markEntered?.(); });
      }
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '排队派发' });
    await h.manager.startTurn(main.id, { text: 'QUEUE_BLOCK', fromUser: true });
    await entered;

    const queued = await h.req('POST', `/api/threads/${main.id}/turns`, { text: 'QUEUED_DELEGATE', queue: true, delegate: true });
    assert.equal(queued.status, 202);
    assert.equal((await queued.json()).queued, true);
    releaseFirst?.();
    await waitFor(() => h.store.listEventsOfType(main.id, 'turn.started').length >= 2 && h.manager.getThread(main.id).status !== 'running');

    const started = h.store.listEventsOfType(main.id, 'turn.started').at(-1)!;
    const prompt = String(started.data.text);
    assert.match(prompt, /QUEUED_DELEGATE/);
    assert.match(prompt, /<calli-forks>/);
    assert.match(prompt, /<calli-dispatch>[\s\S]*用户已开启本轮/);
    assert.equal(started.data.displayText, 'QUEUED_DELEGATE');
  } finally {
    releaseFirst?.();
    await h.close();
  }
});

test('accepted branches learn only after friction and inject lessons without changing displayText', async () => {
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks) {
      if (input.text.includes('ERROR_TASK')) return { stopReason: 'error', error: 'simulated failure' };
      hooks.emit({ type: 'message.delta', data: { text: '已完成\n[进度] 待验收：测试通过' } });
      return { stopReason: 'end_turn' };
    },
  });
  h.store.saveHubSetting(PROJECT_LESSONS_SETTINGS_KEY, { enabled: true });
  let extractionCalls = 0;
  const extractionPrompts: string[] = [];
  let releaseFirstExtraction: (() => void) | null = null;
  let firstExtractionGate: Promise<void> | null = new Promise<void>((resolve) => { releaseFirstExtraction = resolve; });
  h.manager.askOnce = async (_agent: string, prompt: string) => {
    extractionCalls += 1;
    extractionPrompts.push(prompt);
    if (extractionCalls === 1 && firstExtractionGate) {
      const gate = firstExtractionGate;
      firstExtractionGate = null;
      await gate;
    }
    return JSON.stringify([{ kind: 'improvement', text: '下次先补失败用例并跑回归测试。' }]);
  };
  const turnEnds = (id: string) => h.store.listEventsOfType(id, 'turn.done').length
    + h.store.listEventsOfType(id, 'turn.error').length;
  const waitTurns = (id: string, count: number) => waitFor(() => turnEnds(id) >= count);
  const firstStart = (id: string) => waitFor(() => h.store.listEventsOfType(id, 'turn.started').at(-1) ?? null);

  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '教训验收主对话' });
    const env = h.borrowing.environment(main.id)!;
    const spawn = (text: string) => h.runCli(['related', 'spawn', '--text', text], env);
    const accept = (id: string, note?: string) => h.runCli(
      ['related', 'accept', id, ...(note ? ['--note', note] : [])], env,
    );

    // 1. One clean turn accepted immediately: zero model call and zero lesson files.
    const smooth = await spawn('SMOOTH_TASK');
    await waitTurns(smooth.id, 1);
    await accept(smooth.id, '一次通过');
    await h.manager.projectLessons.flushPending();
    assert.equal(extractionCalls, 0);
    assert.equal(existsSync(join(h.dir, 'data', 'project-lessons')), false);

    // 2. A kicked-back branch has friction: acceptance extracts in the background and persists JSONL.
    const rework = await spawn('REWORK_TASK');
    await waitTurns(rework.id, 1);
    await h.runCli(['related', 'say', rework.id, '--text-file', '-'], env, '补上失败用例');
    await waitTurns(rework.id, 2);
    // The extraction model is blocked on purpose: accept must still return within two seconds.
    let acceptTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        accept(rework.id, '已修复回归'),
        new Promise<never>((_resolve, reject) => {
          acceptTimer = setTimeout(() => reject(new Error('accept waited for lesson extraction')), 2000);
        }),
      ]);
    } finally {
      clearTimeout(acceptTimer);
      releaseFirstExtraction?.();
    }
    await h.manager.projectLessons.flushPending();
    assert.equal(extractionCalls, 1);
    assert.match(extractionPrompts[0]!, /补上失败用例/);
    const learned = await h.manager.projectLessons.list({ cwd: h.dir });
    assert.equal(learned.lessons.length, 1);
    assert.equal(learned.lessons[0]!.sources[0], rework.id);

    // Accepting the same branch again is idempotent.
    await accept(rework.id);
    await h.manager.projectLessons.flushPending();
    assert.equal(extractionCalls, 1);

    // 3. A turn.error also counts as friction.
    const errored = await spawn('ERROR_TASK');
    await waitTurns(errored.id, 1);
    await accept(errored.id);
    await h.manager.projectLessons.flushPending();
    assert.equal(extractionCalls, 2);
    assert.match(extractionPrompts[1]!, /simulated failure|发生过运行错误/);

    // 4. The next spawn carries the hidden block in agent input, not in the user-visible message.
    const next = await spawn('NEXT_TASK');
    const nextStart = await firstStart(next.id);
    assert.match(String(nextStart.data.text), /<calli-project-lessons>[\s\S]*先补失败用例[\s\S]*<\/calli-project-lessons>/);
    assert.doesNotMatch(String(nextStart.data.displayText ?? ''), /<calli-project-lessons>/);
    assert.equal(String(nextStart.data.displayText), 'NEXT_TASK');
    await waitTurns(next.id, 1);

    // 5. Off means no extraction and no injection, while existing lessons stay listable.
    h.manager.projectLessons.saveSettings({ enabled: false });
    const off = await spawn('OFF_TASK');
    const offStart = await firstStart(off.id);
    assert.doesNotMatch(String(offStart.data.text), /<calli-project-lessons>/);
    await waitTurns(off.id, 1);
    await h.runCli(['related', 'say', off.id, '--text-file', '-'], env, '关闭后也不学习');
    await waitTurns(off.id, 2);
    await accept(off.id);
    await h.manager.projectLessons.flushPending();
    assert.equal(extractionCalls, 2);
    assert.equal((await h.manager.projectLessons.list({ cwd: h.dir })).lessons.length, 1);

    // The same CLI works with the thread-scoped tools socket used by `calli related`.
    const cliView = await h.runCli(['lessons', 'list', '--cwd', h.dir], env);
    assert.equal(cliView.lessons.length, 1);
    const removed = await h.runCli(['lessons', 'delete', cliView.lessons[0].id, '--cwd', h.dir], env);
    assert.equal(removed.deleted, true);
    assert.equal((await h.runCli(['lessons', 'list', '--cwd', h.dir], env)).lessons.length, 0);
  } finally {
    await h.close();
  }
});

test('review permission resolution never turns unsupported ask into an automatic write mode', () => {
  assert.deepEqual(
    resolveReviewPermission({ agentId: 'ask-agent', supported: ['ask', 'auto_edit'] }),
    { permissionMode: 'ask', gate: 'ask' },
  );
  assert.deepEqual(
    resolveReviewPermission({ agentId: 'pi', supported: [] }),
    { permissionMode: null, gate: 'none' },
  );
  assert.throws(
    () => resolveReviewPermission({ agentId: 'edit-agent', supported: ['auto_edit'] }),
    (error: any) => error.status === 400 && /不支持 ask/.test(error.message),
  );
  assert.deepEqual(
    resolveReviewPermission({ agentId: 'edit-agent', supported: ['auto_edit'], requestedMode: 'auto_edit' }),
    { permissionMode: 'auto_edit', gate: 'fallback' },
  );
  assert.deepEqual(
    resolveReviewPermission({ agentId: 'edit-agent', supported: ['auto_edit'], allowFallback: true }),
    { permissionMode: 'auto_edit', gate: 'fallback' },
  );
});

test('independent review returns 409 while the target branch is still running', async () => {
  let release: (() => void) | null = null;
  const h = await setupHarness({
    async onTurn(_sessionId, input, _hooks, signal) {
      if (askedText(input.text).includes('HOLD_REVIEW_TARGET')) {
        await new Promise<void>((resolve) => {
          release = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return signal.aborted ? { stopReason: 'cancelled' } : { stopReason: 'end_turn' };
      }
      return { stopReason: 'end_turn' };
    },
  });
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '盲审运行中主对话' });
    const child = await h.manager.forkThread(main.id, {
      grouped: true,
      lightweight: true,
      supervised: true,
      forkTag: '实现',
      firstMessage: 'HOLD_REVIEW_TARGET',
    });
    await waitFor(() => h.manager.getThread(child.id).status === 'running');

    const response = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/review`, { agent: 'fake' });
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.match(String(body.error), /仍在运行/);
    assert.deepEqual(h.store.hubSetting('topicSupervision.reviews', {}), {});

    release?.();
    await waitFor(() => h.manager.getThread(child.id).status !== 'running');
  } finally {
    release?.();
    await h.close();
  }
});

test('review start prefers ask agents, requires explicit downgrade, and audits ungated agents', async () => {
  const prompts: string[] = [];
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks) {
      prompts.push(String(input.text));
      if (String(input.text).includes('你是独立盲审员')) {
        hooks.emit({
          type: 'message.delta',
          data: { text: '[盲审结论]\n{"verdict":"PASS","p0Count":0,"p1Count":0,"summary":"ok","checks":{"code":"pass","visual":"n/a","interactive":"n/a"}}\n[/盲审结论]' },
        });
      }
      return { stopReason: 'end_turn' };
    },
  }, {
    extraAgent: true,
    extraAgentOpts: { capabilities: { permissionModes: ['auto_edit'], defaultPermissionMode: 'auto_edit' } },
  });
  try {
    const main = await h.manager.createThread({ agent: 'fake-b', cwd: h.dir, title: '权限盲审主对话' });
    const child = await h.manager.forkThread(main.id, {
      agent: 'fake-b', grouped: true, lightweight: true, supervised: true, forkTag: '实现', firstMessage: 'implement review permissions',
    });
    await waitFor(() => h.manager.getThread(child.id).status !== 'running');
    h.manager.topicSupervision.watch(main.id, { mode: 'off' });
    const env = h.borrowing.environment(main.id)!;

    const rejected = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/review`, { agent: 'fake-b' });
    assert.equal(rejected.status, 400);
    assert.match(String((await rejected.json()).error), /不支持 ask/);
    assert.equal(h.manager.topicSupervision.reviewFor(child.id), null, 'a rejected permission mode creates no reviewer');

    // Even when the owner is ungated and appears in the candidate list, a real ask gate wins.
    h.adapters.get('fake-b')!.capabilities.permissionModes = [];
    const preferredResponse = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/review`, {});
    assert.equal(preferredResponse.status, 202);
    const preferred = await preferredResponse.json();
    assert.equal(h.manager.getThread(preferred.reviewerThreadId).agent, 'fake', 'an ask-capable agent wins over the owner/policy default');
    assert.equal(h.manager.getThread(preferred.reviewerThreadId).permissionMode, 'ask');
    const askRecord = await waitFor(() => {
      const review = h.manager.topicSupervision.reviewFor(child.id);
      return review?.status === 'passed' ? review : null;
    });
    assert.equal(askRecord.permissionGate, 'ask');
    assert.equal(askRecord.autoApprove, false);

    h.adapters.get('fake-b')!.capabilities.permissionModes = ['auto_edit'];
    const downgraded = await h.runCli([
      'related', 'review', child.id, '--agent', 'fake-b', '--permission', 'auto_edit',
    ], env);
    assert.equal(downgraded.action, 'review');
    assert.equal(h.manager.getThread(downgraded.reviewerThreadId).permissionMode, 'auto_edit');
    const fallbackRecord = await waitFor(() => {
      const review = h.manager.topicSupervision.reviewFor(child.id);
      return review?.reviewerThreadId === downgraded.reviewerThreadId && review.status === 'passed' ? review : null;
    });
    assert.equal(fallbackRecord.permissionGate, 'fallback');

    h.adapters.get('fake-b')!.capabilities.permissionModes = [];
    const ungatedResponse = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/review`, { agent: 'fake-b' });
    assert.equal(ungatedResponse.status, 202);
    const ungated = await ungatedResponse.json();
    const ungatedRecord = await waitFor(() => {
      const review = h.manager.topicSupervision.reviewFor(child.id);
      return review?.reviewerThreadId === ungated.reviewerThreadId && review.status === 'passed' ? review : null;
    });
    assert.equal(ungatedRecord.permissionGate, 'none');
    assert.equal(ungatedRecord.autoApprove, false);
    const ungatedPrompt = prompts.find((text) => text.includes('你是独立盲审员') && text.includes('当前 agent 没有权限确认门禁'));
    assert.ok(ungatedPrompt, 'the ungated limitation is explicit in the reviewer prompt');

    assert.throws(
      () => h.manager.topicSupervision.answer(main.id, { target: preferred.reviewerThreadId, requestId: 'missing' }),
      /盲审员没有主对话代答/,
    );

    // The persistent turn marker still identifies a reviewer if its journal record is evicted,
    // while an ordinary implementation branch that merely uses the same tag is not misclassified.
    const manual = await h.manager.forkThread(main.id, {
      agent: 'fake-b', grouped: true, lightweight: true, supervised: true,
      forkTag: '盲审', firstMessage: 'ordinary branch with a duplicate display tag',
    });
    await waitFor(() => h.manager.getThread(manual.id).status !== 'running');
    h.store.saveHubSetting('topicSupervision.reviews', {});
    assert.equal(h.manager.topicSupervision.isReviewer(preferred.reviewerThreadId), true);
    assert.equal(h.manager.topicSupervision.isReviewer(manual.id), false);
    assert.throws(
      () => h.manager.topicSupervision.answer(main.id, { target: manual.id, requestId: '' }),
      /--request-id is required/,
    );
  } finally {
    await h.close();
  }
});

test('review API and CLI create a context-free reviewer and persist its structured verdict', async () => {
  const prompts: string[] = [];
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks) {
      prompts.push(String(input.text));
      if (String(input.text).includes('你是独立盲审员')) {
        hooks.emit({
          type: 'message.delta',
          data: {
            text: [
              '已核对实际 diff 与测试证据。',
              '[进度] 待验收：盲审结论已给出',
              '[盲审结论]',
              '{"verdict":"CHANGES_REQUESTED","p0Count":1,"p1Count":2,"summary":"缺少空密码回归测试","checks":{"code":"fail","visual":"n/a","interactive":"n/a"}}',
              '[/盲审结论]',
            ].join('\n'),
          },
        });
        return { stopReason: 'end_turn' };
      }
      hooks.emit({ type: 'message.delta', data: { text: `完成：${askedText(input.text).slice(0, 40)}` } });
      return { stopReason: 'end_turn' };
    },
  });
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '盲审主对话' });
    await h.manager.startTurn(main.id, { text: 'MAIN_SESSION_ANCHOR_SECRET', fromUser: true });
    await waitFor(() => h.manager.getThread(main.id).status !== 'running');
    const env = h.borrowing.environment(main.id)!;

    const child = await h.runCli([
      'related', 'spawn', '--tag', '登录修复', '--done', '空密码有提示', '--text', 'ORIGINAL_TASK_SECRET_FIRST',
    ], env);
    await waitFor(() => h.manager.getThread(child.id).status !== 'running');
    h.manager.topicSupervision.watch(main.id, { mode: 'off' });

    // Later conversation history must not leak into the independent reviewer's opening prompt.
    await h.manager.startTurn(child.id, { text: 'SECRET_HISTORY_DETAIL', fromUser: true });
    await waitFor(() => h.manager.getThread(child.id).status !== 'running');

    const response = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/review`, { agent: 'fake' });
    assert.equal(response.status, 202);
    const created = await response.json();
    assert.ok(created.reviewerThreadId, 'response names the reviewer branch');
    assert.equal(created.targetId, child.id);

    const listing = await waitFor(async () => {
      const res = await h.req('GET', `/api/threads/${main.id}/related`);
      assert.equal(res.status, 200);
      const body = await res.json();
      const item = body.threads.find((thread: any) => thread.id === child.id);
      return item?.review?.status === 'changes_requested' ? body : null;
    });
    const item = listing.threads.find((thread: any) => thread.id === child.id);
    assert.equal(item.reviewStatus, 'changes_requested');
    assert.equal(item.review.p0Count, 1);
    assert.equal(item.review.p1Count, 2);
    assert.equal(item.review.checks.code, 'fail');
    assert.equal(item.review.checks.visual, 'n/a');
    assert.match(item.reviewChecksLabel, /代码:失败/);
    assert.match(item.reviewChecksLabel, /视觉:n\/a/);
    assert.match(item.review.summary, /空密码/);
    assert.match(item.reviewLabel, /待返工/);
    assert.match(item.reviewLabel, /P0:1/);

    const targetView = await (await h.req('GET', `/api/threads/${child.id}`)).json();
    assert.equal(targetView.review.status, 'changes_requested');
    assert.equal(targetView.reviewStatus, 'changes_requested');
    const threadList = await (await h.req('GET', '/api/threads')).json();
    const listedTarget = threadList.find((thread: any) => thread.id === child.id);
    assert.equal(listedTarget.review.status, 'changes_requested');
    assert.equal(listedTarget.reviewStatus, 'changes_requested');
    const reviewerView = await (await h.req('GET', `/api/threads/${created.reviewerThreadId}`)).json();
    assert.equal(reviewerView.reviewTargetId, child.id);
    assert.equal(reviewerView.reviewStatus, 'changes_requested');

    const reviewPrompt = await waitFor(() => prompts.find((text) => text.includes('你是独立盲审员')));
    assert.match(reviewPrompt, /ORIGINAL_TASK_SECRET_FIRST/);
    assert.match(reviewPrompt, /空密码有提示/);
    assert.doesNotMatch(reviewPrompt, /SECRET_HISTORY_DETAIL/);
    assert.doesNotMatch(reviewPrompt, /MAIN_SESSION_ANCHOR_SECRET/, 'source-thread Q&A anchors must not leak into review');
    assert.doesNotMatch(reviewPrompt, /<calli-fork-anchor>|<calli-forks>|<calli-project-lessons>|<calli-progress>/);
    assert.match(reviewPrompt, /严格只读/);

    // The real CLI parses `related review <id> --agent ...` through the same socket command path.
    await assert.rejects(
      () => h.runCli(['related', 'review', child.id, '--bogus', 'x'], env),
      /Invalid argument: --bogus/,
    );
    const cliReview = await h.runCli(['related', 'review', child.id, '--agent', 'fake'], env);
    assert.equal(cliReview.action, 'review');
    assert.ok(cliReview.reviewerThreadId);
    assert.notEqual(cliReview.reviewerThreadId, created.reviewerThreadId);

    await waitFor(async () => {
      const res = await h.req('GET', `/api/threads/${main.id}/related`);
      const body = await res.json();
      const current = body.threads.find((thread: any) => thread.id === child.id)?.review;
      return current?.reviewerThreadId === cliReview.reviewerThreadId && current.status === 'changes_requested';
    });
  } finally {
    await h.close();
  }
});

test('review turn errors converge, re-review preserves reviewer IDs, and old reviewer events cannot settle the new run', async () => {
  let reviewCalls = 0;
  let releaseSecond: (() => void) | null = null;
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks) {
      if (String(input.text).includes('你是独立盲审员')) {
        reviewCalls++;
        if (reviewCalls === 1) throw new Error('REVIEW_PROVIDER_DOWN');
        if (reviewCalls === 2) await new Promise<void>((resolve) => { releaseSecond = resolve; });
        hooks.emit({
          type: 'message.delta',
          data: { text: '[盲审结论]\n{"verdict":"CHANGES_REQUESTED","p0Count":2,"p1Count":0,"summary":"current reviewer verdict","checks":{"code":"fail","visual":"n/a","interactive":"n/a"}}\n[/盲审结论]' },
        });
      }
      return { stopReason: 'end_turn' };
    },
  });
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '异常盲审主对话' });
    const child = await h.manager.forkThread(main.id, {
      grouped: true, lightweight: true, supervised: true, forkTag: '实现', firstMessage: 'implement review error handling',
    });
    await waitFor(() => h.manager.getThread(child.id).status !== 'running');
    h.manager.topicSupervision.watch(main.id, { mode: 'off' });

    const firstResponse = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/review`, { agent: 'fake' });
    assert.equal(firstResponse.status, 202);
    const first = await firstResponse.json();
    const failed = await waitFor(() => {
      const review = h.manager.topicSupervision.reviewFor(child.id);
      return review?.status === 'inconclusive' ? review : null;
    });
    assert.match(failed.summary ?? '', /REVIEW_PROVIDER_DOWN/);
    assert.equal(failed.p0Count, null);
    assert.equal(failed.checks, null);

    const secondResponse = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/review`, { agent: 'fake' });
    assert.equal(secondResponse.status, 202, 'an errored review must not leave a permanent 409 running state');
    const second = await secondResponse.json();
    assert.notEqual(second.reviewerThreadId, first.reviewerThreadId);
    await waitFor(() => releaseSecond);

    // A later turn in the superseded reviewer matches the historical ID, but must not finish the
    // currently running record. Its empty/free-form answer would otherwise make it inconclusive.
    await h.manager.startTurn(first.reviewerThreadId, { text: 'LATE_OLD_REVIEW_TURN', fromUser: true });
    await waitFor(() => h.manager.getThread(first.reviewerThreadId).status !== 'running');
    const afterOldEvent = h.manager.topicSupervision.reviewFor(child.id);
    assert.equal(afterOldEvent?.status, 'running');
    assert.equal(afterOldEvent.reviewerThreadId, second.reviewerThreadId);

    releaseSecond?.();
    releaseSecond = null;
    const current = await waitFor(() => {
      const review = h.manager.topicSupervision.reviewFor(child.id);
      return review?.reviewerThreadId === second.reviewerThreadId && review.status === 'changes_requested' ? review : null;
    });
    assert.equal(current.p0Count, 2);
    assert.match(current.summary ?? '', /current reviewer verdict/);
    assert.deepEqual(
      new Set(current.reviewerThreadIds),
      new Set([first.reviewerThreadId, second.reviewerThreadId]),
    );

    const oldReviewerView = await (await h.req('GET', `/api/threads/${first.reviewerThreadId}`)).json();
    assert.equal(oldReviewerView.reviewTargetId, child.id, 'historical reviewer identity survives re-review');
    assert.equal(oldReviewerView.reviewStatus, 'changes_requested');
    const nested = await h.req('POST', `/api/threads/${main.id}/related/${first.reviewerThreadId}/review`, { agent: 'fake' });
    assert.equal(nested.status, 403);
    assert.throws(
      () => h.manager.topicSupervision.answer(main.id, { target: first.reviewerThreadId, requestId: 'missing' }),
      /盲审员没有主对话代答/,
    );

    const related = await (await h.req('GET', `/api/threads/${main.id}/related`)).json();
    const oldReviewerItem = related.threads.find((thread: any) => thread.id === first.reviewerThreadId);
    assert.equal(oldReviewerItem.reviewTargetId, child.id);
  } finally {
    releaseSecond?.();
    await h.close();
  }
});

test('drift check returns 409 while the target branch is running and persists no record', async () => {
  let release: (() => void) | null = null;
  const h = await setupHarness({
    async onTurn(_sessionId, input, _hooks, signal) {
      if (askedText(input.text).includes('HOLD_DRIFT_TARGET')) {
        await new Promise<void>((resolve) => {
          release = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return signal.aborted ? { stopReason: 'cancelled' } : { stopReason: 'end_turn' };
      }
      return { stopReason: 'end_turn' };
    },
  });
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '漂移运行中主对话' });
    const child = await h.manager.forkThread(main.id, {
      grouped: true,
      lightweight: true,
      supervised: true,
      forkTag: '实现',
      firstMessage: 'HOLD_DRIFT_TARGET',
    });
    await waitFor(() => h.manager.getThread(child.id).status === 'running');

    const response = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/drift`, { agent: 'fake' });
    assert.equal(response.status, 409);
    assert.match(String((await response.json()).error), /仍在运行/);
    assert.deepEqual(h.store.hubSetting('topicSupervision.drifts', {}), {});
  } finally {
    release?.();
    await h.close();
  }
});

test('thin results reach related; drift API and CLI stay context-free, read-only and persistent', async () => {
  const prompts: string[] = [];
  let driftCalls = 0;
  const thinAnswer = '实现完成\n<calli-result>{"summary":"THIN_RELATED_SUMMARY","evidence":["src/real.ts:77"],"verified":["npm run typecheck"],"unverified":["手机端"],"risks":["旧数据"]}</calli-result>';
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks) {
      const text = String(input.text);
      prompts.push(text);
      if (text.includes('你是独立的防漂移检查员')) {
        driftCalls++;
        const verdict = driftCalls === 1
          ? { verdict: 'drifted', score: 'minor_gap', summary: 'DRIFT_GAP_SUMMARY', gaps: ['漏掉验收中的手机端'], nextAction: 'correct' }
          : { verdict: 'aligned', score: 'on_track', summary: 'DRIFT_ALIGNED_SUMMARY', gaps: [], nextAction: 'accept' };
        hooks.emit({ type: 'message.delta', data: { text: `核对完成\n<calli-drift>${JSON.stringify(verdict)}</calli-drift>` } });
        return { stopReason: 'end_turn' };
      }
      if (text.includes('THIN_ORIGINAL_TASK') || text.includes('SECRET_CHILD_HISTORY')) {
        hooks.emit({ type: 'message.delta', data: { text: thinAnswer } });
        return { stopReason: 'end_turn' };
      }
      hooks.emit({ type: 'message.delta', data: { text: '主对话已记录' } });
      return { stopReason: 'end_turn' };
    },
  }, {
    extraAgent: true,
    extraAgentOpts: { capabilities: { permissionModes: ['auto_edit'], defaultPermissionMode: 'auto_edit' } },
  });

  try {
    const repo = join(h.dir, 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    await execFileAsync('git', ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, 'src/real.ts'), 'export const value = 1;\n');
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', ['-C', repo, '-c', 'user.name=Calli Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init']);
    writeFileSync(join(repo, 'src/real.ts'), 'export const value = 2;\nexport const extra = true;\n');

    const main = await h.manager.createThread({ agent: 'fake', cwd: repo, title: '漂移主对话' });
    await h.manager.startTurn(main.id, { text: 'MAIN_SECRET_HISTORY', fromUser: true });
    await waitFor(() => h.manager.getThread(main.id).status !== 'running');
    const env = h.borrowing.environment(main.id)!;

    const child = await h.runCli([
      'related', 'spawn', '--agent', 'fake', '--tag', '登录修复', '--done', '必须支持手机端', '--text', 'THIN_ORIGINAL_TASK',
    ], env);
    await waitFor(() => h.manager.getThread(child.id).status !== 'running');
    h.manager.topicSupervision.watch(main.id, { mode: 'off' });

    const spawnPrompt = prompts.find((text) => text.includes('THIN_ORIGINAL_TASK'));
    assert.ok(spawnPrompt);
    assert.match(spawnPrompt, /【薄结果交付】/);
    assert.match(spawnPrompt, /<calli-result>/);

    const relatedRes = await h.req('GET', `/api/threads/${main.id}/related`);
    const relatedBody = await relatedRes.json();
    const relatedChild = relatedBody.threads.find((thread: any) => thread.id === child.id);
    assert.equal(relatedChild.thinResult.summary, 'THIN_RELATED_SUMMARY');
    assert.deepEqual(relatedChild.thinResult.evidence, ['src/real.ts:77']);
    assert.equal(relatedChild.thinResult.structured, true);
    assert.equal(relatedChild.lastReplyPreview, 'THIN_RELATED_SUMMARY');

    // Later source-thread chatter must not enter the checker's context.
    await h.manager.startTurn(child.id, { text: 'SECRET_CHILD_HISTORY', fromUser: true });
    await waitFor(() => h.manager.getThread(child.id).status !== 'running');

    // An auto_edit-only agent is never silently selected for a read-only drift check.
    const rejected = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/drift`, { agent: 'fake-b' });
    assert.equal(rejected.status, 400);
    assert.match(String((await rejected.json()).error), /不支持 ask/);
    assert.equal(h.manager.topicSupervision.driftFor(child.id), null);
    const statusBefore = await execFileAsync('git', ['-C', repo, 'status', '--short']);

    const response = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/drift`, { agent: 'fake' });
    assert.equal(response.status, 202);
    const created = await response.json();
    assert.ok(created.checkerThreadId);
    assert.equal(h.manager.getThread(created.checkerThreadId).permissionMode, 'ask');
    assert.equal(h.manager.topicSupervision.driftFor(child.id)?.permissionGate, 'ask');

    const drifted = await waitFor(async () => {
      const res = await h.req('GET', `/api/threads/${main.id}/related/${child.id}/drift`);
      const body = await res.json();
      return body.drift?.status === 'done' && body.drift.verdict === 'drifted' ? body.drift : null;
    });
    assert.equal(drifted.nextAction, 'correct');
    assert.match(drifted.summary, /DRIFT_GAP_SUMMARY/);
    assert.deepEqual(drifted.gaps, ['漏掉验收中的手机端']);
    assert.match(drifted.checkedAt, /^\d{4}-/);

    const driftPrompt = prompts.find((text) => text.includes('你是独立的防漂移检查员'));
    assert.ok(driftPrompt);
    assert.match(driftPrompt, /THIN_ORIGINAL_TASK/);
    assert.match(driftPrompt, /必须支持手机端/);
    assert.match(driftPrompt, /src\/real\.ts/);
    assert.match(driftPrompt, /THIN_RELATED_SUMMARY/);
    assert.doesNotMatch(driftPrompt, /SECRET_CHILD_HISTORY/);
    assert.doesNotMatch(driftPrompt, /MAIN_SECRET_HISTORY/);
    assert.doesNotMatch(driftPrompt, /<calli-fork-anchor>|<calli-forks>|<calli-project-lessons>|<calli-progress>/);
    assert.doesNotMatch(driftPrompt, /【薄结果交付】/, 'checker input carries the parsed result, not another delivery instruction');

    const targetView = await (await h.req('GET', `/api/threads/${child.id}`)).json();
    assert.equal(targetView.drift.verdict, 'drifted');
    assert.equal(targetView.driftTargetId, null);
    const checkerId = created.checkerThreadId;
    const checkerPromptsBeforeCli = prompts.filter((text) => text.includes('你是独立的防漂移检查员')).length;
    assert.throws(
      () => h.manager.topicSupervision.answer(main.id, { target: checkerId, requestId: 'missing' }),
      /盲审员没有主对话代答/,
    );

    await assert.rejects(
      () => h.runCli(['related', 'drift', child.id, '--bogus', 'x'], env),
      /Invalid argument: --bogus/,
    );
    const cliDrift = await h.runCli(['related', 'drift', child.id, '--agent', 'fake'], env);
    assert.equal(cliDrift.action, 'drift');
    assert.ok(cliDrift.checkerThreadId);
    assert.equal(prompts.filter((text) => text.includes('你是独立的防漂移检查员')).length, checkerPromptsBeforeCli + 1);

    const aligned = await waitFor(async () => {
      const res = await h.req('GET', `/api/threads/${main.id}/related`);
      const body = await res.json();
      const current = body.threads.find((thread: any) => thread.id === child.id)?.drift;
      return current?.checkerThreadId === cliDrift.checkerThreadId
        && current.status === 'done'
        && current.verdict === 'aligned' ? current : null;
    });
    assert.equal(aligned.nextAction, 'accept');
    assert.deepEqual(aligned.gaps, []);

    const statusAfter = await execFileAsync('git', ['-C', repo, 'status', '--short']);
    assert.equal(statusAfter.stdout, statusBefore.stdout, 'read-only checks do not alter the target worktree');
  } finally {
    await h.close();
  }
});

test('drift check rejects write modes before creating a checker and allows only genuinely ungated agents', async () => {
  const prompts: string[] = [];
  const h = await setupHarness({
    async onTurn(_sessionId, input, hooks) {
      prompts.push(String(input.text));
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      return { stopReason: 'end_turn' };
    },
  }, {
    extraAgent: true,
    extraAgentOpts: { capabilities: { permissionModes: ['auto_edit'], defaultPermissionMode: 'auto_edit' } },
  });
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '漂移权限主对话' });
    const child = await h.manager.forkThread(main.id, {
      agent: 'fake', grouped: true, lightweight: true, supervised: true, forkTag: '实现',
    });
    const threadCount = async () => (await (await h.req('GET', '/api/threads')).json()).length;
    const before = await threadCount();

    for (const extra of [
      { permissionMode: 'full_access' },
      { permissionMode: 'auto_edit' },
      { permissionMode: 'auto_edit', allowUngated: true },
      { permissionMode: 'auto_edit', allowPermissionFallback: true },
    ]) {
      const response = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/drift`, { agent: 'fake-b', ...extra });
      assert.equal(response.status, 400, JSON.stringify(extra));
      assert.match(String((await response.json()).error), /严格只读|不支持 ask/);
      assert.equal(h.manager.topicSupervision.driftFor(child.id), null);
      assert.equal(await threadCount(), before, `rejected request must create no checker: ${JSON.stringify(extra)}`);
    }

    h.adapters.get('fake-b')!.capabilities.permissionModes = [];
    const ungatedDenied = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/drift`, { agent: 'fake-b' });
    assert.equal(ungatedDenied.status, 400);
    assert.match(String((await ungatedDenied.json()).error), /allowUngated/);
    assert.equal(await threadCount(), before);

    const allowed = await h.req('POST', `/api/threads/${main.id}/related/${child.id}/drift`, { agent: 'fake-b', allowUngated: true });
    assert.equal(allowed.status, 202);
    const record = h.manager.topicSupervision.driftFor(child.id);
    assert.equal(record?.permissionGate, 'none');
    assert.equal(record?.autoApprove, false);
    await waitFor(() => prompts.some((text) => text.includes('你是独立的防漂移检查员') && text.includes('当前 agent 没有权限确认门禁')));
  } finally {
    await h.close();
  }
});

test('concurrent drift starts for one target create exactly one checker', async () => {
  const h = await setupHarness({
    async onTurn(_sessionId, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      return { stopReason: 'end_turn' };
    },
  });
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '漂移并发主对话' });
    const child = await h.manager.forkThread(main.id, {
      agent: 'fake', grouped: true, lightweight: true, supervised: true, forkTag: '实现',
    });
    const [first, second] = await Promise.allSettled([
      h.manager.topicSupervision.startDriftCheck(main.id, { target: child.id, agent: 'fake' }),
      h.manager.topicSupervision.startDriftCheck(main.id, { target: child.id, agent: 'fake' }),
    ]);
    assert.equal(first.status, 'fulfilled');
    assert.equal(second.status, 'rejected');
    assert.equal((second as PromiseRejectedResult).reason?.status, 409);

    const threads = await (await h.req('GET', '/api/threads')).json();
    const checkers = threads.filter((thread: any) => thread.forkTag === '漂移检查');
    assert.equal(checkers.length, 1);
    const record = h.manager.topicSupervision.driftFor(child.id);
    assert.equal(record?.checkerThreadIds.length, 1);
    assert.equal(record?.checkerThreadId, checkers[0].id);
  } finally {
    await h.close();
  }
});

test('active topic branches allow spawn, takeover, and review beyond 12 unfinished children', async () => {
  const h = await setupHarness({
    async onTurn(_sessionId, _input, hooks) {
      hooks.emit({ type: 'message.delta', data: { text: 'ok' } });
      return { stopReason: 'end_turn' };
    },
  });
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '无上限分支主对话' });
    const childIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const child = await h.manager.createThread({
        agent: 'fake',
        cwd: h.dir,
        title: `活跃分支-${i}`,
        forkGroup: main.id,
        forkKind: 'fork',
        supervised: true,
      });
      childIds.push(child.id);
    }

    const spawned = await h.manager.topicSupervision.spawn(main.id, {
      agent: 'fake',
      text: 'thirteenth active branch must succeed without 409',
    });
    assert.ok(spawned.id, 'spawn succeeds with 12 unfinished branches');

    const takenOver = await h.manager.topicSupervision.takeover(main.id, {
      target: childIds[0]!,
      agent: 'fake',
      text: 'takeover beyond 12 active branches must succeed without 409',
    });
    assert.ok(takenOver.id, 'takeover succeeds with 13 unfinished branches');

    const review = await h.manager.topicSupervision.startReview(main.id, {
      target: childIds[1]!,
      agent: 'fake',
    });
    assert.ok(review.reviewerThreadId, 'review succeeds with 14 unfinished branches');

    const createdIds = [String(spawned.id), String(takenOver.id), String(review.reviewerThreadId)];
    assert.equal(new Set(createdIds).size, 3);
    const children = h.manager.forkFamilyList(main.id).threads.filter((t) => t.kind !== 'root');
    assert.equal(children.length, 15, 'all 12 initial branches plus spawn, takeover, and review exist');
  } finally {
    await h.close();
  }
});
