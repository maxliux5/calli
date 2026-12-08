import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
import { BorrowingService } from '../src/borrowing.js';
import { borrowingServer } from '../src/borrowing-server.js';
import { CoordinationManager, coordinationServer } from '../src/coordination.js';
import { createHttpServer, listenPrivate } from '../src/http.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import {
  classifyApprovalRisk,
  classifyTextRedline,
  isDaemonAutoApprovable,
  isRecommendedOption,
  pickRecommendedAnswers,
  TopicSupervision,
} from '../src/topic-supervision.js';
import { askedText } from '../src/util.js';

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
}

function makeScriptedAdapter(
  id: string,
  script: ScriptedHooks,
  adapterOpts: {
    capabilities?: Partial<AgentCapabilities>;
    models?: Array<{ id: string; label: string; efforts?: Array<'low' | 'medium' | 'high' | 'xhigh' | 'max'>; isDefault?: boolean }>;
  } = {},
): AgentAdapter {
  let nextSeq = 0;
  const capabilities: AgentCapabilities = { ...CAPS, ...(adapterOpts.capabilities ?? {}) };
  return {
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
        async close() {
          activeAbort?.abort();
        },
      };
    },
    resumeCommand(sessionId: string) { return `fake --resume ${sessionId}`; },
  };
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
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-topic-sup-'));
  const adapters = new Map<string, AgentAdapter>([['fake', makeScriptedAdapter('fake', script, opts.mainAgentOpts)]]);
  if (opts.extraAgent) adapters.set('fake-b', makeScriptedAdapter('fake-b', script, opts.extraAgentOpts));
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

  return { dir, store, manager, borrowing, coordination, req, runCli, close };
}

test('recommendation and red-line classifiers separate safe choices, negations, file edits, and risky actions', () => {
  assert.equal(isRecommendedOption({ label: '(Recommended) 方案 A' }), true);
  assert.equal(isRecommendedOption({ label: '方案 B（推荐）' }), true);
  assert.equal(isRecommendedOption({ label: '方案 C', description: '推荐做法，改动最小' }), true);
  assert.equal(isRecommendedOption({ label: '方案 D', description: '不推荐用于生产' }), false);
  assert.equal(isRecommendedOption({ label: '方案 E' }), false);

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

    // 7. Verify grouped fork emits inline `branch` handoff mark + structured `supervision.action` events & zero leak in <calli-forks>.
    const forkedChild = await h.manager.forkThread(main.id, { grouped: true, lightweight: true, forkTag: '续接' });
    const actions = h.store.listEventsOfType(main.id, 'supervision.action').map((e) => e.data);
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
    const q = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '提问分支', forkGroup: main.id, forkKind: 'fork' });
    const a = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '审批分支', forkGroup: main.id, forkKind: 'fork' });
    h.manager.topicSupervision.watch(main.id, { mode: 'on' });

    await h.manager.startTurn(q.id, { text: 'AUTO_QUESTION', fromUser: true });
    await h.manager.startTurn(a.id, { text: 'AUTO_APPROVAL', fromUser: true });
    await waitFor(() => h.manager.pendingInputs(q.id).length === 1);
    await waitFor(() => h.manager.pendingApprovals(a.id).length === 1);

    await h.manager.topicSupervision.checkWatch(main.id, 'event');

    await waitFor(() => questionAnswers.length === 1 && approvalDecisions.length === 1);
    assert.deepEqual(JSON.parse(JSON.stringify(questionAnswers[0])), { answers: { q1: ['a'], q1_other: [] } });
    assert.deepEqual(approvalDecisions[0], { optionId: 'once' });
    await waitFor(() => h.manager.getThread(q.id).status !== 'running');
    await waitFor(() => h.manager.getThread(a.id).status !== 'running');
    assert.equal(h.store.listTurns(main.id).length, 0, 'safe requests should not consume an owner wakeup');
    const actions = h.store.listEventsOfType(main.id, 'supervision.action').map(e => e.data);
    assert.equal(actions.filter(x => x.action === 'answer').length, 2);

    // When autoApprove is disabled in Dispatch Settings, safe approvals stay pending for the owner instead of auto-answering.
    await h.manager.topicSupervision.patchDispatchSettings({ autoApprove: false });
    await h.manager.startTurn(a.id, { text: 'AUTO_APPROVAL', fromUser: true });
    await waitFor(() => h.manager.pendingApprovals(a.id).length === 1);
    await h.manager.topicSupervision.checkWatch(main.id, 'event');
    assert.equal(approvalDecisions.length, 1);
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
      hooks.emit({ type: 'message.delta', data: { text: '全部改好\n[进度] 待验收：测试通过' } });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '主线' });
    const branch = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '子分支', forkGroup: main.id, forkKind: 'fork' });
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

    const wokeDup = await h.manager.topicSupervision.checkWatch(main.id, 'event');
    assert.equal(wokeDup, false);

    // 3. Branch finishes (`review` / `done`) -> watch auto-retires and sends one final wrap-up wake.
    await h.manager.startTurn(branch.id, { text: 'FINISH_NOW', fromUser: true });
    await waitFor(() => h.manager.getThread(branch.id).status !== 'running');
    const wokeFinal = await h.manager.topicSupervision.checkWatch(main.id, 'event');
    assert.equal(wokeFinal, true);
    await waitFor(() => h.manager.getThread(main.id).status !== 'running');
    assert.equal(h.manager.topicSupervision.view(main.id), null);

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

    // 3. Main chat spawns a worker branch (stuck) and a delegated supervisor sub-branch via real CLI.
    const mainEnv = h.borrowing.environment(main.id)!;
    const worker = await h.runCli(
      ['related', 'spawn', '--tag', '排查', '--text', 'STUCK_TASK 排查内存泄漏'],
      mainEnv,
    );
    assert.equal(worker.action, 'spawn');
    assert.equal(worker.tag, '排查');
    await waitFor(() => h.manager.getThread(worker.id).status === 'running');

    const subSup = await h.runCli(
      ['related', 'spawn', '--tag', '督办', '--text-file', '-'],
      mainEnv,
      '由你盯住同话题的排查分支并在必要时推进',
    );
    assert.equal(subSup.action, 'spawn');
    assert.equal(subSup.tag, '督办');
    await waitFor(() => h.manager.getThread(subSup.id).status !== 'running');

    // 4. Delegated sub-agent sees sibling worker as supervisable, NEVER root main thread!
    const subEnv = h.borrowing.environment(subSup.id)!;
    const subListing = await h.runCli(['related'], subEnv);
    const rootEntry = subListing.threads.find((t: any) => t.id === main.id);
    const siblingEntry = subListing.threads.find((t: any) => t.id === worker.id);
    assert.equal(rootEntry.canSupervise, false);
    assert.equal(siblingEntry.canSupervise, true);

    await assert.rejects(
      () => h.runCli(['related', 'say', main.id, '--text-file', '-'], subEnv, '试图反向指挥主对话'),
      /子分支不能反向干预主对话/,
    );
    await assert.rejects(
      () => h.runCli(['related', 'takeover', main.id], subEnv),
      /子分支不能反向干预主对话/,
    );

    // 5. Taking over a running branch requires --interrupt; with --interrupt it stops source and hands off cleanly.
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
    await waitFor(() => h.manager.getThread(taken.id).status !== 'running');
    assert.equal(h.manager.getThread(taken.id).forkGroup, main.id, 'takeover stays flat under topic root');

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
