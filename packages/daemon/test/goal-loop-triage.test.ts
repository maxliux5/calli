import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import type { FeishuChatMessage, GoalLoopAlertPayload, GoalSuggestion } from '../src/goal-loop.js';
import {
  isNoiseText,
  parseTriageDecisions,
  pickTriageTarget,
  rulePreFilter,
  triageCandidates,
  type TriageCandidate,
  type TriageContext,
} from '../src/goal-loop-triage.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import { Workdirs } from '../src/workdirs.js';

const CAPS: AgentCapabilities = {
  resume: true,
  approvals: true,
  permissionModes: ['ask', 'auto_edit'],
  defaultPermissionMode: 'ask',
  effortLevels: [],
  modelSwitch: true,
  images: false,
  coordination: true,
};

function makeFakeAdapter(
  id: string,
  onTurn: (input: TurnInput, hooks: TurnHooks) => Promise<TurnResult>,
  modelList: Array<{ id: string; label: string }> = [],
): AgentAdapter {
  let seq = 0;
  return {
    id,
    label: id,
    capabilities: CAPS,
    async available() { return true; },
    async models() { return modelList; },
    async start(opts: StartOptions): Promise<AgentSession> {
      const agentSessionId = opts.resumeSessionId ?? `s-${++seq}`;
      return {
        agentSessionId,
        async prompt(input: TurnInput, hooks: TurnHooks): Promise<TurnResult> {
          return onTurn(input, hooks);
        },
        async cancel() {},
        async close() {},
      };
    },
    resumeCommand(sid: string) { return `fake --resume ${sid}`; },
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

function makeHarness(
  onTurn: (input: TurnInput, hooks: TurnHooks) => Promise<TurnResult>,
  opts: { models?: Array<{ id: string; label: string }> } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-gl-triage-'));
  const dataDir = join(dir, 'data');
  const store = new Store(dataDir);
  const adapters = new Map<string, AgentAdapter>([['fake', makeFakeAdapter('fake', onTurn, opts.models)]]);
  const manager = new ThreadManager(
    store,
    adapters,
    new Workdirs([dir], join(dir, 'dirs.json'), join(dir, 'scratch')),
    new AttachmentStore(dir),
  );
  const close = async () => {
    await manager.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, dataDir, store, manager, close };
}

const baseCtx: TriageContext = {
  objective: '提升 Goal Loop 信号去噪准确率并修复登录态过期问题',
  doneWhen: '单测全绿',
  items: [{ id: 't1', title: '修复 OAuth 刷新竞态', status: 'running' }],
  suggestions: [{ title: '优化移动端输入框间距', status: 'new' }],
};

function makeCand(partial: Partial<TriageCandidate> & { fingerprint: string; title: string }): TriageCandidate {
  return {
    sourceId: 's1',
    sourceKind: 'feishu_chat',
    sourceLabel: '反馈群',
    detail: partial.title,
    evidence: `ev:${partial.fingerprint}`,
    priority: 'medium',
    ...partial,
  };
}

test('rulePreFilter drops stickers/filler noise, skips exact fingerprints, and merges normalized duplicates', () => {
  assert.equal(isNoiseText(''), true);
  assert.equal(isNoiseText('[Sticker]'), true);
  assert.equal(isNoiseText('[Image:img_abc123]'), true);
  assert.equal(isNoiseText('收到'), true);
  assert.equal(isNoiseText('+1'), true);
  assert.equal(isNoiseText('1'), true);
  assert.equal(isNoiseText('登录态刷新失败 401'), false);

  const existing = new Set(['fp-old']);
  const res = rulePreFilter([
    makeCand({ fingerprint: 'fp-old', title: '已存在建议' }),
    makeCand({ fingerprint: 'fp-sticker', title: '[Sticker]', detail: '' }),
    makeCand({ fingerprint: 'fp-chatter', title: '收到', detail: '收到' }),
    makeCand({ fingerprint: 'fp-a', title: 'Fix token refresh 401', detail: '401 error on token', evidence: 'm1' }),
    makeCand({ fingerprint: 'fp-b', title: 'fix token refresh 401!', detail: '401 error on token', evidence: 'm2' }),
  ], existing);

  assert.equal(res.skippedDuplicates, 1);
  assert.equal(res.filteredNoise, 2);
  assert.equal(res.mergedDuplicates, 1);
  assert.equal(res.survivors.length, 1);
  assert.equal(res.survivors[0]!.evidence, 'm1 ; m2');
});

test('parseTriageDecisions supports plain JSON and fenced code blocks, returning null on invalid output', () => {
  const plain = parseTriageDecisions('{"decisions":[{"index":0,"keep":true,"risk":"needs_human","reason":"UI 决策"}]}');
  assert.equal(plain?.length, 1);
  assert.equal(plain?.[0]?.risk, 'needs_human');

  const fenced = parseTriageDecisions('结果如下：\n```json\n{"decisions":[{"index":1,"keep":false,"reason":"闲聊"}]}\n```\n完成');
  assert.equal(fenced?.length, 1);
  assert.equal(fenced?.[0]?.keep, false);

  assert.equal(parseTriageDecisions('not json at all'), null);
  assert.equal(parseTriageDecisions('{"wrong":[]}'), null);
});

test('pickTriageTarget prefers autotitle settings, then lightweight models like gemini-helium/flash', async () => {
  const fromAutotitle = await pickTriageTarget({
    askOnce: async () => '',
    getAutotitleSettings: () => ({ agent: 'fast-agent', model: 'flash-lite' }),
    listAgents: async () => [{ id: 'heavy' }, { id: 'fast-agent' }],
  });
  assert.deepEqual(fromAutotitle, { agent: 'fast-agent', model: 'flash-lite' });

  const fromLightModel = await pickTriageTarget({
    askOnce: async () => '',
    getAutotitleSettings: () => ({ agent: null, model: null }),
    listAgents: async () => [{ id: 'agy', available: true, capabilities: { modelSwitch: true } }],
    listModels: async () => [
      { id: 'claude-opus', label: 'Opus' },
      { id: 'gemini-helium', label: 'Gemini Helium' },
    ],
  });
  assert.deepEqual(fromLightModel, { agent: 'agy', model: 'gemini-helium' });

  const noneAvailable = await pickTriageTarget({
    askOnce: async () => '',
    listAgents: async () => [],
  });
  assert.equal(noneAvailable, null);
});

test('triageCandidates filters noise, merges same-batch duplicates, routes risk, and preserves omitted items', async () => {
  let seenPrompt = '';
  let seenOpts: Record<string, unknown> | undefined;

  const result = await triageCandidates(
    [
      makeCand({ fingerprint: 'c0', title: '群友午饭聊吃啥', detail: '今天中午吃拉面还是麻辣烫' }),
      makeCand({ fingerprint: 'c1', title: 'Safari 登录页报 401', detail: '刷新后掉登', evidence: 'feishu:1' }),
      makeCand({ fingerprint: 'c2', title: 'iOS 登录状态丢失报错', detail: '同样是 401 掉登', evidence: 'feishu:2' }),
      makeCand({ fingerprint: 'c3', title: '建议重构首页视觉风格', detail: '涉及配色与信息层级取舍', evidence: 'feishu:3' }),
      makeCand({ fingerprint: 'c4', title: '未被模型显式提及的有效信号', detail: '应保守保留', evidence: 'feishu:4' }),
    ],
    baseCtx,
    new Set(),
    {
      listAgents: async () => [{ id: 'agy', available: true, capabilities: { modelSwitch: true } }],
      listModels: async () => [{ id: 'gemini-flash', label: 'Flash' }],
      askOnce: async (_agent, prompt, opts) => {
        seenPrompt = prompt;
        seenOpts = opts as Record<string, unknown>;
        return JSON.stringify({
          decisions: [
            // Intentionally put keep:false on c2 BEFORE mergeWith:[2] on c1 to verify merge precedence.
            { index: 2, keep: false, reason: '重复' },
            { index: 0, keep: false, reason: '与目标无关的闲聊' },
            {
              index: 1,
              keep: true,
              mergeWith: [2],
              title: '修复 Safari/iOS 登录态 401 掉登',
              detail: '合并两位用户反馈的同类登录失效问题',
              priority: 'high',
              risk: 'routine',
              reason: '明确 bug 修复',
            },
            {
              index: 3,
              keep: true,
              title: '评估首页视觉重构方向',
              priority: 'medium',
              risk: 'needs_human',
              reason: '涉及 UI 审美与方向取舍',
            },
          ],
        });
      },
    },
  );

  assert.equal(result.triageMode, 'model');
  assert.equal(result.filteredNoise, 1);
  assert.equal(result.mergedDuplicates, 1);
  assert.equal(seenOpts?.model, 'gemini-flash');
  assert.equal(seenOpts?.recordPrompt, false);
  assert.equal(seenOpts?.timeoutMs, 25_000);
  assert.ok(seenPrompt.includes(baseCtx.objective));
  assert.ok(seenPrompt.includes('修复 OAuth 刷新竞态'));
  assert.ok(seenPrompt.includes('优化移动端输入框间距'));

  assert.equal(result.accepted.length, 3);
  const bug = result.accepted.find((c) => c.title.includes('401 掉登'))!;
  assert.equal(bug.priority, 'high');
  assert.equal(bug.risk, 'routine');
  assert.equal(bug.evidence, 'feishu:1 ; feishu:2');
  assert.equal(bug.triageNote, '明确 bug 修复');

  const ui = result.accepted.find((c) => c.title.includes('视觉重构'))!;
  assert.equal(ui.risk, 'needs_human');
  assert.equal(ui.triageNote, '涉及 UI 审美与方向取舍');

  const omitted = result.accepted.find((c) => c.fingerprint === 'c4');
  assert.ok(omitted);
});

test('triageCandidates degrades gracefully to rule_fallback on error, timeout, or bad JSON without losing signals', async () => {
  const candidates = [
    makeCand({ fingerprint: 'f1', title: '[Sticker]', detail: '' }),
    makeCand({ fingerprint: 'f2', title: '修复 webhook 重试风暴', detail: '需要指数退避' }),
  ];

  // Throw error
  const onError = await triageCandidates(candidates, baseCtx, new Set(), {
    listAgents: async () => [{ id: 'fake', available: true }],
    askOnce: async () => { throw new Error('network down'); },
  });
  assert.equal(onError.triageMode, 'rule_fallback');
  assert.equal(onError.filteredNoise, 1);
  assert.equal(onError.accepted.length, 1);

  // Bad JSON
  const onBadJson = await triageCandidates(candidates, baseCtx, new Set(), {
    listAgents: async () => [{ id: 'fake', available: true }],
    askOnce: async () => 'sorry, cannot format as json',
  });
  assert.equal(onBadJson.triageMode, 'rule_fallback');
  assert.equal(onBadJson.accepted.length, 1);

  // Simulated timeout rejection
  const onTimeout = await triageCandidates(candidates, baseCtx, new Set(), {
    listAgents: async () => [{ id: 'fake', available: true }],
    askOnce: async () => { throw new Error('timed out after 25000ms'); },
  });
  assert.equal(onTimeout.triageMode, 'rule_fallback');
  assert.equal(onTimeout.accepted.length, 1);
});

test('feishu_chat incremental collection filters chatter/bots/stickers, caps at 40, passes cursor, and isolates errors', async () => {
  const h = makeHarness(
    async (input, hooks) => {
      if (input.text.includes('Goal Loop 的外部信号去噪初筛器')) {
        hooks.emit({
          type: 'message.delta',
          data: {
            text: JSON.stringify({
              decisions: [
                { index: 0, keep: false, reason: '无关日常闲聊' },
                {
                  index: 1,
                  keep: true,
                  title: '修复群反馈的导出按钮无响应 bug',
                  detail: '用户点击导出 CSV 无任何响应',
                  priority: 'high',
                  risk: 'routine',
                  reason: '明确功能 bug',
                },
                {
                  index: 2,
                  keep: true,
                  title: '决策是否下线旧版报表页',
                  detail: '影响老客户使用习惯',
                  priority: 'medium',
                  risk: 'needs_human',
                  reason: '产品方向取舍',
                },
              ],
            }),
          },
        });
      }
      return { stopReason: 'end_turn' };
    },
    { models: [{ id: 'gemini-helium', label: 'Gemini Helium' }] },
  );

  try {
    const thread = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'Feishu Collect' });
    h.manager.goalLoop.put(thread.id, { objective: '修复线上 bug 并推进改版', autoAdvance: false, items: [] });
    const { source } = h.manager.goalLoop.addSource(thread.id, {
      kind: 'feishu_chat',
      label: '用户反馈群',
      config: { chatId: 'oc_feedback_1' },
    });
    const { source: brokenSource } = h.manager.goalLoop.addSource(thread.id, {
      kind: 'feishu_chat',
      label: '无权限群',
      config: { chatId: 'oc_no_perm' },
    });

    const seenSince: Array<string | undefined> = [];
    const messages: FeishuChatMessage[] = [
      { id: 'm-del', text: 'deleted msg', deleted: true },
      { id: 'm-bot', text: '每日播报汇总卡片', senderType: 'app', msgType: 'interactive' },
      { id: 'm-sticker', text: '[Sticker]', msgType: 'sticker' },
      { id: 'm-short', text: '收到' },
      { id: 'm-chatter', text: '大家今天下午喝奶茶吗', sender: '张三' },
      { id: 'm-bug', text: '导出 CSV 按钮点了没反应，Console 报 TypeError', sender: '李四', at: '2026-12-22T01:00:00.000Z' },
      { id: 'm-decision', text: '旧版报表页下个月还要不要保留？老客户还在用', sender: '王五', at: '2026-12-22T01:05:00.000Z' },
    ];

    h.manager.goalLoop.setFeishuCollector(async ({ chatId, since }) => {
      if (chatId === 'oc_no_perm') throw new Error('lark-cli failed: permission denied');
      seenSince.push(since);
      return messages;
    });

    const res1 = await h.manager.goalLoop.collectSignals(thread.id);
    assert.equal(seenSince[0], undefined);
    assert.equal(res1.triageMode, 'model');
    assert.equal(res1.collected, 2);
    assert.equal(res1.filteredNoise, 1);
    assert.equal(res1.errors.length, 1);
    assert.equal(res1.errors[0]!.sourceId, brokenSource.id);
    assert.match(res1.goalLoop.sources.find((s) => s.id === brokenSource.id)?.lastError ?? '', /permission denied/);
    assert.equal(res1.goalLoop.sources.find((s) => s.id === source.id)?.lastCount, 2);

    const bugSug = res1.goalLoop.suggestions.find((s: GoalSuggestion) => s.title.includes('导出按钮'))!;
    assert.equal(bugSug.risk, 'routine');
    assert.equal(bugSug.priority, 'high');
    assert.match(bugSug.evidence, /feishu:oc_feedback_1:m-bug/);

    const decSug = res1.goalLoop.suggestions.find((s: GoalSuggestion) => s.title.includes('旧版报表页'))!;
    assert.equal(decSug.risk, 'needs_human');
    assert.equal(decSug.triageNote, '产品方向取舍');

    // Second collect sends lastCollectedAt cursor as `since`.
    const res2 = await h.manager.goalLoop.collectSignals(thread.id, { sourceId: source.id });
    assert.ok(seenSince[1], 'second collect passes lastCollectedAt as since cursor');
    assert.equal(res2.collected, 0);
    assert.equal(res2.skippedDuplicates, 2);
    assert.equal(res2.triageMode, 'model');
  } finally {
    await h.close();
  }
});

test('verifyCmd Stop Hook gates turn.done: exit 0 appends [verify ok], non-zero retries then blocks and triggers alert', async () => {
  const h = makeHarness(async (_input, hooks) => {
    hooks.emit({ type: 'message.delta', data: { text: 'worker claims done' } });
    return { stopReason: 'end_turn' };
  });

  try {
    const thread = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: 'Verify Hook Test' });
    const alerts: GoalLoopAlertPayload[] = [];
    h.manager.goalLoop.setAlertHandler((alert) => alerts.push(alert));

    // 1. Passing real verifyCmd via default /bin/sh runner marks done with [verify ok].
    h.manager.goalLoop.put(thread.id, {
      objective: 'Verify pass path',
      autoAdvance: false,
      maxItemAttempts: 2,
      items: [{ id: 't1', title: 'Passing check', verifyCmd: 'node -e "process.exit(0)"' }],
    });
    await h.manager.goalLoop.action(thread.id, 'start');
    const passed = await waitFor(() => {
      const l = h.manager.goalLoop.get(thread.id);
      return l && l.status === 'done' ? l : null;
    });
    assert.equal(passed.items[0]!.status, 'done');
    assert.match(passed.items[0]!.evidence ?? '', /\[verify ok\]/);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.status, 'done');

    // 2. Failing real verifyCmd refuses done, records lastError, retries, circuit-breaks blocked, triggers alert.
    alerts.length = 0;
    h.manager.goalLoop.put(thread.id, {
      objective: 'Verify fail path',
      status: 'planning',
      autoAdvance: true,
      maxItemAttempts: 2,
      roundsUsed: 0,
      items: [{ id: 't1', title: 'Failing check', verifyCmd: 'node -e "console.error(\'test red: 1 failed\'); process.exit(2)"' }],
    });
    await h.manager.goalLoop.action(thread.id, 'start');
    const blocked = await waitFor(() => {
      const l = h.manager.goalLoop.get(thread.id);
      return l && l.status === 'blocked' ? l : null;
    });
    assert.equal(blocked.items[0]!.status, 'blocked');
    assert.equal(blocked.items[0]!.attempts, 2);
    assert.match(blocked.items[0]!.lastError ?? '', /verify failed \(exit 2\)/);
    assert.match(blocked.items[0]!.lastError ?? '', /test red: 1 failed/);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.status, 'blocked');
    assert.match(alerts[0]!.reason ?? '', /verify failed \(exit 2\)/);

    // 3. Injected verifyRunner timeout also blocks cleanly and records timeout summary.
    alerts.length = 0;
    h.manager.goalLoop.setVerifyRunner(async () => ({ exitCode: 1, timedOut: true, stderr: 'hang waiting on lock' }));
    h.manager.goalLoop.put(thread.id, {
      objective: 'Verify timeout path',
      status: 'planning',
      autoAdvance: false,
      maxItemAttempts: 1,
      roundsUsed: 0,
      items: [{ id: 't1', title: 'Timeout check', verifyCmd: 'sleep 999' }],
    });
    await h.manager.goalLoop.action(thread.id, 'start');
    const timedOutLoop = await waitFor(() => {
      const l = h.manager.goalLoop.get(thread.id);
      return l && l.status === 'blocked' ? l : null;
    });
    assert.match(timedOutLoop.items[0]!.lastError ?? '', /verify timed out: hang waiting on lock/);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.status, 'blocked');
  } finally {
    await h.close();
  }
});
