import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { PushService, type PushDecisionAction } from '../src/push.js';
import { TaskSupervision } from '../src/task-supervision.js';
import {
  buildAgentDoneCard,
  buildDecisionBriefCard,
  buildResolvedCard,
  buildSuperagentBatchCard,
  splitSummaryBlocks,
  toCliCard,
  validateCardNesting,
  type BuiltCard,
} from '../src/lark/card.js';

const APP_ID = 'cli_card_decisions';
const OWNER = 'ou_card_owner';
const STRANGER = 'ou_card_stranger';
const CHAT = 'oc_card_test';
const NOW = Date.parse('2026-12-18T03:00:00Z');

function pause(ms = 10): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function cardAction(row: { decisionId: string }, choice = 'ok', operator = OWNER, messageId = 'om_card_1') {
  return {
    event: {
      operator: { open_id: operator },
      context: { open_message_id: messageId, open_chat_id: CHAT },
      action: { value: { a: 'cd', id: row.decisionId, choice } },
    },
  };
}

async function click(push: PushService, row: { decisionId: string }, choice = 'ok', operator = OWNER) {
  return (push as any).handleWsCardAction(cardAction(row, choice, operator));
}

function callbackValues(value: unknown, out: Array<Record<string, string>> = []): Array<Record<string, string>> {
  if (Array.isArray(value)) {
    for (const child of value) callbackValues(child, out);
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  const row = value as Record<string, any>;
  if (Array.isArray(row.behaviors)) {
    for (const behavior of row.behaviors) {
      if (behavior?.type === 'callback' && behavior.value && typeof behavior.value === 'object') {
        out.push(Object.fromEntries(Object.entries(behavior.value).map(([k, v]) => [k, String(v)])));
      }
    }
  }
  if (row.tag === 'overflow' && Array.isArray(row.options)) {
    for (const option of row.options) {
      const params = new URLSearchParams(String(option?.value ?? ''));
      out.push(Object.fromEntries(params.entries()));
    }
  }
  for (const child of Object.values(row)) callbackValues(child, out);
  return out;
}

function callbackButtons(value: unknown, out: Array<Record<string, any>> = []): Array<Record<string, any>> {
  if (Array.isArray(value)) {
    for (const child of value) callbackButtons(child, out);
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  const row = value as Record<string, any>;
  if (row.tag === 'button' && row.behaviors?.some((behavior: any) => behavior?.type === 'callback')) out.push(row);
  for (const child of Object.values(row)) callbackButtons(child, out);
  return out;
}

function assertGrey(response: any, expected: string): Record<string, unknown> {
  assert.ok(response?.card, 'callback should replace the card');
  const raw = response.card.data as Record<string, any>;
  assert.equal(raw.header?.template, 'grey');
  const json = JSON.stringify(raw);
  assert.ok(json.includes(expected), `grey card should include ${expected}`);
  assert.ok(!json.includes('"type":"callback"'), 'resolved card must not keep callback buttons');
  assert.ok(json.includes('[打开会话]('), 'resolved card keeps the open-thread link');
  assert.deepEqual(validateCardNesting(raw), []);
  return raw;
}

interface Harness {
  dir: string;
  store: Store;
  manager: any;
  push: PushService;
  runs: any[];
  answers: Array<{ id: string; answer: string }>;
  dismissals: string[];
  starts: Array<{ threadId: string; input: any }>;
  updates: Array<{ threadId: string; patch: any }>;
  startImpl: () => Promise<{ turnId: string } | { queued: true; id: string }>;
  close: () => void;
  thread: (id: string, archived?: boolean) => string;
  saveSettings: (patch: Record<string, unknown>) => void;
  queuedCard: (key: string) => BuiltCard;
  sendThreadDecision: (key: string, targetId: string, extra?: Partial<PushDecisionAction>) => { row: any; card: BuiltCard };
}

function setup(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'calli-card-decisions-'));
  const store = new Store(dir);
  const runs: any[] = [];
  const answers: Array<{ id: string; answer: string }> = [];
  const dismissals: string[] = [];
  const starts: Array<{ threadId: string; input: any }> = [];
  const updates: Array<{ threadId: string; patch: any }> = [];
  let startImpl: Harness['startImpl'] = async () => ({ turnId: `turn_${starts.length + 1}` });

  const manager: any = {
    subscribe: () => () => undefined,
    topicSupervision: {
      attachPush() {}, detachPush() {}, isSupervisedBranch: () => false,
    },
    personal: {
      router: { status: () => ({ threadId: 'router-1' }) },
      proactive: {
        runs: () => runs,
        answer: async (id: string, answer: string) => {
          answers.push({ id, answer });
          const run = runs.find(item => item.id === id);
          if (run) run.status = 'answered';
          return run;
        },
        dismiss: async (id: string) => {
          dismissals.push(id);
          const run = runs.find(item => item.id === id);
          if (run) run.status = 'discarded';
          return run;
        },
      },
    },
    updateThread: async (threadId: string, patch: any) => {
      updates.push({ threadId, patch });
      if (patch.archived === false) store.updateThread(threadId, { archivedAt: null });
    },
    startTurn: async (threadId: string, input: any) => {
      starts.push({ threadId, input });
      return startImpl();
    },
  };

  const push = new PushService(store, manager, { now: () => NOW, retryMs: 1 });
  // Keep the built card in the in-memory queue for rendering assertions; no network in these tests.
  (push as any).drain = async () => undefined;
  (push as any).ensureNativeClient = () => null;

  const saveSettings = (patch: Record<string, unknown>) => {
    const current = store.hubSetting<Record<string, unknown>>('push', {});
    store.saveHubSetting('push', {
      enabled: true,
      transport: 'native',
      appId: APP_ID,
      recipient: OWNER,
      baseUrl: 'https://calli.example',
      done: 'always',
      doneDelaySeconds: 0,
      quietHours: { enabled: false, start: '00:00', end: '00:00', timeZone: 'Asia/Shanghai' },
      ...current,
      ...patch,
    });
  };
  saveSettings({});

  const thread = (id: string, archived = false) => {
    if (!store.getThread(id)) {
      store.createThread({
        id, agent: 'claude', cwd: dir, title: id,
        permissionMode: 'auto_edit', model: null, effort: null,
      });
    }
    if (archived) store.updateThread(id, { archivedAt: new Date(NOW - 1000).toISOString() });
    return id;
  };

  const queuedCard = (key: string): BuiltCard => {
    const item = (push as any).queue.find((entry: any) => entry.record.key === key);
    assert.ok(item, `queued card ${key}`);
    return item.card as BuiltCard;
  };

  let closed = false;

  const sendThreadDecision = (key: string, targetId: string, extra: Partial<PushDecisionAction> = {}) => {
    const action: PushDecisionAction = {
      kind: 'thread',
      targetId,
      threadTitle: targetId,
      kindLabel: '待拍板',
      askedSummary: '是否按建议继续？',
      instruction: '已确认，请按建议继续执行。',
      ...extra,
    };
    push.sendDecisionBrief(key, '待决策', '是否按建议继续？', 'router-1', null, undefined, action);
    const row = store.getLarkCardDecisionByKey(key, APP_ID)!;
    assert.ok(row);
    return { row, card: queuedCard(key) };
  };

  return {
    dir, store, manager, push, runs, answers, dismissals, starts, updates,
    get startImpl() { return startImpl; },
    set startImpl(fn) { startImpl = fn; },
    close() {
      if (closed) return;
      closed = true;
      push.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
    thread, saveSettings, queuedCard, sendThreadDecision,
  };
}

test('proactive brief renders recommended/secondary/overflow options and each choice starts proactive.answer once', async () => {
  const h = setup();
  try {
    const options = [
      { id: 'opt-1', label: '先补证据' },
      { id: 'opt-2', label: '直接修复' },
      { id: 'opt-3', label: '暂缓观察' },
      { id: 'opt-4', label: '另开任务' },
    ];
    for (const [index, choice] of ['opt-2', 'opt-3'].entries()) {
      const runId = `run_${index + 1}`;
      h.runs.push({ id: runId, status: 'asking', kind: 'investigate', brief: { options, recommendedId: 'opt-2' } });
      const key = `proactive-brief:${runId}`;
      h.push.sendDecisionBrief(key, '深度调查结论', '**可选方案**\n1. 先补证据\n2. 直接修复', 'router-1', null, undefined, {
        kind: 'proactive', targetId: runId, options, recommendedId: 'opt-2',
        threadTitle: '深度调查结论', kindLabel: '调查决策', askedSummary: '调查摘要', openThreadId: 'router-1',
      });
      const row = h.store.getLarkCardDecisionByKey(key, APP_ID)!;
      const card = h.queuedCard(key);
      const values = callbackValues(card.raw).filter(value => value.a === 'cd' && value.id === row.decisionId);
      assert.ok(values.some(value => value.choice === 'opt-2'), 'recommended callback');
      assert.ok(values.some(value => value.choice === 'opt-4'), 'overflow callback for fourth option');
      const optionButtons = callbackButtons(card.raw)
        .filter(button => button.behaviors[0]?.value?.a === 'cd' && button.behaviors[0]?.value?.choice?.startsWith('opt-'));
      assert.equal(optionButtons[0]?.behaviors[0]?.value?.choice, 'opt-2', 'recommended option comes first');
      assert.equal(optionButtons[0]?.type, 'primary');
      assert.ok(optionButtons.slice(1).every(button => button.type === 'default'));
      assert.ok(card.json.includes('暂不执行'));
      assert.ok(card.json.includes('"content":"打开会话"},"type":"default"'), 'a concrete assistant thread opens the conversation');
      assert.ok(card.json.includes('https://calli.example/#/thread/router-1'));
      assert.ok(!card.json.includes('打开助手'));

      const response = await click(h.push, row, choice);
      assert.deepEqual(h.answers.at(-1), { id: runId, answer: choice });
      assertGrey(response, `✓ 已允许${choice === 'opt-2' ? ' · 直接修复' : ' · 暂缓观察'}`);
      assert.equal(h.store.getLarkCardDecision(row.decisionId, APP_ID)?.status, 'allowed');
      assert.equal(h.store.getLarkCardDecision(row.decisionId, APP_ID)?.result, '已开始运行');
    }
    assert.equal(h.answers.length, 2);
  } finally { h.close(); }
});

test('proactive 暂不执行 dismisses without answer/start and becomes ✓ 已取消', async () => {
  const h = setup();
  try {
    h.runs.push({ id: 'run_cancel', status: 'asking', kind: 'investigate', brief: { options: [] } });
    const key = 'proactive-brief:run_cancel';
    h.push.sendDecisionBrief(key, '待决策', '是否继续', 'router-1', null, undefined, {
      kind: 'proactive', targetId: 'run_cancel', askedSummary: '是否继续',
    });
    const row = h.store.getLarkCardDecisionByKey(key, APP_ID)!;
    const response = await click(h.push, row, 'cancel');
    assert.deepEqual(h.dismissals, ['run_cancel']);
    assert.equal(h.answers.length, 0);
    assertGrey(response, '✓ 已取消');
    assert.equal(h.store.getLarkCardDecision(row.decisionId, APP_ID)?.status, 'cancelled');
  } finally { h.close(); }
});

test('SuperAgent batch confirm restores archived target, starts it, and reports queued when busy', async () => {
  const h = setup();
  try {
    const archived = h.thread('worker_archived', true);
    h.push.sendSuperagentBatch('batch_archived', '1 件待你处理', '请确认是否继续', 'router-1', {
      threadId: archived, routerId: 'router-1', recommendation: '按修复方案执行', kind: 'review',
    });
    let row = h.store.getLarkCardDecisionByKey('batch_archived', APP_ID)!;
    let card = h.queuedCard('batch_archived');
    assert.ok(callbackValues(card.raw).some(value => value.a === 'cd' && value.choice === 'ok'));
    assert.ok(card.json.includes('https://calli.example/#/thread/worker_archived'));
    assert.ok(card.json.includes('"content":"打开会话"},"type":"default"'));
    let response = await click(h.push, row, 'ok');
    assert.equal(h.updates[0]?.threadId, archived);
    assert.equal(h.updates[0]?.patch.archived, false);
    assert.equal(h.starts[0]?.threadId, archived);
    assert.equal(h.starts[0]?.input.text, '已确认，请继续推进。');
    assert.ok(!h.starts[0]?.input.text.includes('按修复方案执行'));
    assert.equal(h.starts[0]?.input.queue, true);
    assertGrey(response, '已开始运行');

    const busy = h.thread('worker_busy');
    h.startImpl = async () => ({ queued: true, id: 'queued_1' });
    h.push.sendSuperagentBatch('batch_busy', '待验收', '请确认', 'router-1', {
      threadId: busy, routerId: 'router-1', recommendation: '继续收尾', kind: 'review',
    });
    row = h.store.getLarkCardDecisionByKey('batch_busy', APP_ID)!;
    card = h.queuedCard('batch_busy');
    assert.ok(card.json.includes('确定'));
    response = await click(h.push, row, 'ok');
    assert.equal(h.starts.at(-1)?.threadId, busy);
    assertGrey(response, '已排队等待运行');
  } finally { h.close(); }
});

test('SuperAgent wires only review actions; native pending needs_user reminders get no cd action', () => {
  const h = setup();
  try {
    h.store.saveHubSetting('superagent.settings', { notifyMergeMs: 0 });
    const supervision = new TaskSupervision(h.store, {} as any, {
      router: { status: () => ({ threadId: 'router-1' }) },
    } as any);
    const calls: any[][] = [];
    supervision.attachPush({
      sendSuperagentBatch: (...args: any[]) => {
        calls.push(args);
        return { result: 'queued' };
      },
    } as any);
    supervision.queueDecisionNotice({
      key: 'notice_wire_review', matterId: 'matter_1', title: '待验收',
      kind: 'review', detail: '验收证据已核对', recommendation: '按方案 A 执行', threadId: 'worker_review',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.[3], 'router-1');
    assert.deepEqual(calls[0]?.[4], {
      threadId: 'worker_review',
      routerId: 'router-1',
      recommendation: '按方案 A 执行',
      kind: 'review',
    });

    supervision.queueDecisionNotice({
      key: 'notice_wire_pending', matterId: 'matter_1', title: '待批准',
      kind: 'needs_user', detail: '等待批准：危险命令（不应进入提示词）', recommendation: '允许一次', threadId: 'worker_pending',
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.[4], undefined, 'pure pending approval batch has no generic thread action');
    supervision.dispose();

    h.push.sendSuperagentBatch('batch_needs_user', '待批准', '等待原生审批', 'router-1', {
      threadId: 'worker_pending', routerId: 'router-1', kind: 'needs_user',
    });
    assert.equal(h.store.getLarkCardDecisionByKey('batch_needs_user', APP_ID), null);
    assert.ok(!callbackValues(h.queuedCard('batch_needs_user').raw).some(value => value.a === 'cd'));
  } finally { h.close(); }
});

test('AgentDone [进度] 需要你 gets 确定/暂不执行; confirm starts next turn and cancel does not', async () => {
  const h = setup();
  try {
    const confirmThread = h.thread('worker_needs_confirm');
    h.store.updateThread(confirmThread, { unread: true, status: 'idle' });
    h.store.appendEvent(confirmThread, 'turn_needs_1', 'turn.started', { text: '修复' });
    h.store.appendEvent(confirmThread, 'turn_needs_1', 'tool.start', { id: 'tool_1' });
    h.store.appendEvent(confirmThread, 'turn_needs_1', 'tool.start', { id: 'tool_2' });
    h.store.appendEvent(confirmThread, 'turn_previous', 'tool.start', { id: 'tool_old' });
    h.store.appendEvent(confirmThread, 'turn_needs_1', 'message.delta', {
      text: '两个方案需要你拍板。\n[进度] 需要你：选 A 还是 B',
    });
    h.store.appendEvent(confirmThread, 'turn_needs_1', 'turn.done', {});
    h.saveSettings({ transport: 'cli' }); // Exercise the same settleDone card path without native digest I/O.
    (h.push as any).settleDone(confirmThread, 'turn_needs_1', 991, 1000);
    const confirmKey = `${confirmThread}:991`;
    const confirmCard = h.queuedCard(confirmKey);
    assert.equal((confirmCard.raw.header as any).template, 'orange');
    assert.ok(confirmCard.json.includes('需要你'));
    assert.ok(confirmCard.json.includes('调用了 2 次工具'), 'only tool starts in the finishing turn are counted');
    assert.ok(confirmCard.json.includes('"content":"打开会话"},"type":"default"'));
    let row = h.store.getLarkCardDecisionByKey(confirmKey, APP_ID)!;
    assert.ok(callbackValues(confirmCard.raw).some(value => value.a === 'cd' && value.choice === 'ok'));

    h.saveSettings({ transport: 'native' });
    let response = await click(h.push, row, 'ok');
    assert.equal(h.starts.length, 1);
    assert.equal(h.starts[0]?.threadId, confirmThread);
    assert.match(h.starts[0]?.input.text, /选 A 还是 B/);
    assertGrey(response, '✓ 已允许');

    const cancelThread = h.thread('worker_needs_cancel');
    h.store.updateThread(cancelThread, { unread: true, status: 'idle' });
    h.store.appendEvent(cancelThread, 'turn_needs_2', 'turn.started', { text: '调查' });
    h.store.appendEvent(cancelThread, 'turn_needs_2', 'message.delta', {
      text: '需要你确认是否继续。\n[进度] 需要你：是否继续',
    });
    h.store.appendEvent(cancelThread, 'turn_needs_2', 'turn.done', {});
    h.saveSettings({ transport: 'cli' });
    (h.push as any).settleDone(cancelThread, 'turn_needs_2', 992, 1000);
    const cancelKey = `${cancelThread}:992`;
    row = h.store.getLarkCardDecisionByKey(cancelKey, APP_ID)!;
    h.saveSettings({ transport: 'native' });
    response = await click(h.push, row, 'cancel');
    assert.equal(h.starts.length, 1, 'cancel must not start a turn');
    assertGrey(response, '✓ 已取消');
  } finally { h.close(); }
});

test('needs-you AgentDone stays independent when later ordinary completions update the digest', async () => {
  const h = setup();
  try {
    const decisionThread = h.thread('worker_digest_decision');
    const normalThread1 = h.thread('worker_digest_normal_1');
    const normalThread2 = h.thread('worker_digest_normal_2');
    const sent: Array<{ messageId: string; content: string }> = [];
    const updates: Array<{ messageId: string; content: string }> = [];
    const client = {
      sendMessage: async (_type: string, _recipient: string, _kind: string, content: string) => {
        const messageId = `om_sent_${sent.length + 1}`;
        sent.push({ messageId, content });
        return { messageId, chatId: CHAT };
      },
      updateCard: async (messageId: string, content: string) => { updates.push({ messageId, content }); },
    };
    (h.push as any).ensureNativeClient = () => client;
    const settings = (h.push as any).settings();
    const entry = (threadId: string, answer: string) => ({
      threadId, threadTitle: threadId, agent: 'claude', durationMs: 1000,
      answer, openUrl: `https://calli.example/#/thread/${threadId}`, toolCount: 3, atMs: NOW,
    });

    await (h.push as any).deliverAgentDoneNative(
      entry(decisionThread, '需要你拍板。\n[进度] 需要你：选择方案'), 'digest_decision_1', settings,
    );
    const decisionMessageId = sent[0]!.messageId;
    const decisionRow = h.store.getLarkCardDecisionByKey('digest_decision_1', APP_ID)!;
    assert.ok(JSON.parse(sent[0]!.content).body.elements.some((el: any) => JSON.stringify(el).includes('"a":"cd"')));
    assert.ok(sent[0]!.content.includes('调用了 3 次工具'));

    await (h.push as any).deliverAgentDoneNative(entry(normalThread1, '普通完成 1'), 'digest_normal_1', settings);
    await (h.push as any).deliverAgentDoneNative(entry(normalThread2, '普通完成 2'), 'digest_normal_2', settings);

    assert.equal(sent.length, 2, 'decision card and first ordinary card are separate messages');
    assert.equal(updates.length, 1, 'second ordinary entry updates the ordinary digest');
    assert.equal(updates[0]!.messageId, sent[1]!.messageId);
    assert.ok(updates.every(update => update.messageId !== decisionMessageId), 'decision card is never digest-overwritten');

    (h.push as any).patchDecisionCard = async () => undefined;
    const response = await click(h.push, decisionRow, 'ok');
    assertGrey(response, '✓ 已允许');
    assert.equal(h.starts.length, 1);
    assert.equal(h.starts[0]?.threadId, decisionThread);
  } finally { h.close(); }
});

test('TC29 confirmed-reply research cards never acquire generic cd controls or decision rows', async () => {
  const h = setup();
  try {
    h.push.putConfirmedReplySettings({
      enabled: true, executor: 'local', command: '/bin/true', timeoutSeconds: 5, maxDraftChars: 400,
    });
    const key = 'research:tc29:1';
    h.push.sendDecisionBrief(key, '调研结果', '事实已核查。\n建议回复：可以发。', 'router-1', null, {
      chatId: 'oc_source_group',
      chatName: '原群',
      replyToMessageId: 'om_source_1',
      sourceThreadId: 'router-1',
    }, {
      kind: 'thread', targetId: 'router-1', askedSummary: '调研结果',
    });
    const card = h.queuedCard(key);
    const values = callbackValues(card.raw);
    assert.ok(values.some(value => value.a === 'cr_confirm'), 'TC29 confirm preserved');
    assert.ok(values.some(value => value.a === 'cr_cancel'), 'TC29 cancel preserved');
    assert.ok(!values.some(value => value.a === 'cd'), 'no generic decision action mixed in');
    assert.equal(h.store.getLarkCardDecisionByKey(key, APP_ID), null);
  } finally { h.close(); }
});

test('concurrent double click starts once; terminal state survives PushService restart; stranger is rejected', async () => {
  const h = setup();
  let releaseStart: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { releaseStart = resolve; });
  h.startImpl = async () => { await gate; return { turnId: 'turn_once' }; };
  try {
    const target = h.thread('worker_concurrent');
    const { row } = h.sendThreadDecision('concurrent-key', target);

    const strangerResponse = await click(h.push, row, 'ok', STRANGER);
    assert.equal(strangerResponse.toast?.type, 'warning');
    assert.equal(h.store.getLarkCardDecision(row.decisionId, APP_ID)?.status, 'pending');
    assert.equal(h.starts.length, 0);

    const first = click(h.push, row, 'ok');
    await pause();
    const second = await click(h.push, row, 'ok');
    assert.match(second.toast?.content ?? '', /正在执行/);
    assert.equal(h.starts.length, 1);
    releaseStart();
    const firstResponse = await first;
    assertGrey(firstResponse, '✓ 已允许');
    assert.equal(h.starts.length, 1);

    h.push.dispose();
    const restarted = new PushService(h.store, h.manager, { now: () => NOW });
    (restarted as any).ensureNativeClient = () => null;
    try {
      const retry = await click(restarted, row, 'ok');
      assert.equal(retry.toast?.content, '已处理过，不会重复执行');
      assertGrey(retry, '✓ 已允许');
      assert.equal(h.starts.length, 1, 'restart does not replay an allowed decision');
      assert.equal(h.answers.length, 0);
    } finally {
      restarted.dispose();
    }
  } finally {
    releaseStart();
    h.close();
  }
});

test('start failure rolls executing back to pending and never returns a fake allowed card', async () => {
  const h = setup();
  try {
    const target = h.thread('worker_failure');
    const { row } = h.sendThreadDecision('failure-key', target);
    h.startImpl = async () => { throw new Error('agent unavailable'); };

    const failed = await click(h.push, row, 'ok');
    assert.equal(failed.toast?.type, 'error');
    assert.equal(failed.card, undefined, 'failed launch keeps the original actionable card');
    let stored = h.store.getLarkCardDecision(row.decisionId, APP_ID)!;
    assert.equal(stored.status, 'pending');
    assert.equal(stored.result, null);

    h.startImpl = async () => ({ turnId: 'turn_retry' });
    const retried = await click(h.push, row, 'ok');
    assertGrey(retried, '✓ 已允许');
    stored = h.store.getLarkCardDecision(row.decisionId, APP_ID)!;
    assert.equal(stored.status, 'allowed');
    assert.equal(h.starts.length, 2, 'the failed attempt is retryable, then only the successful one is allowed');
  } finally { h.close(); }
});

test('cancelling an already-handled proactive run shows info/已处理 instead of allowed success', async () => {
  const h = setup();
  try {
    h.runs.push({ id: 'run_handled_elsewhere', status: 'answered', kind: 'investigate', brief: { options: [] } });
    const key = 'proactive_handled_elsewhere';
    h.push.sendDecisionBrief(key, '调查决策', '摘要', 'router-1', null, undefined, {
      kind: 'proactive', targetId: 'run_handled_elsewhere', askedSummary: '',
    });
    const row = h.store.getLarkCardDecisionByKey(key, APP_ID)!;
    const response = await click(h.push, row, 'cancel');
    assert.equal(response.toast?.type, 'info');
    assert.equal(response.toast?.content, '该决策已在其他入口处理');
    assert.equal(h.dismissals.length, 0);
    assert.equal(h.answers.length, 0);
    const raw = assertGrey(response, '✓ 已处理');
    assert.ok(!JSON.stringify(raw).includes('已允许'));
    const stored = h.store.getLarkCardDecision(row.decisionId, APP_ID)!;
    assert.equal(stored.status, 'cancelled');
    assert.equal(stored.result, '该决策已在其他入口处理');
  } finally { h.close(); }
});

test('completion failure after a successful start never rolls the decision back to pending', async () => {
  const h = setup();
  try {
    const target = h.thread('worker_completion_failure');
    const { row } = h.sendThreadDecision('completion-failure-key', target);
    const original = h.store.completeLarkCardDecision.bind(h.store);
    let failures = 0;
    (h.store as any).completeLarkCardDecision = (...args: any[]) => {
      if (failures++ === 0) throw new Error('disk full after turn accepted');
      return original(...args as [string, string, 'allowed' | 'cancelled', string | null, number?]);
    };
    const response = await click(h.push, row, 'ok');
    assert.equal(response.toast?.type, 'info');
    assert.match(response.toast?.content ?? '', /操作已执行/);
    assert.equal(h.starts.length, 1);
    const stored = h.store.getLarkCardDecision(row.decisionId, APP_ID)!;
    assert.equal(stored.status, 'executing', 'no release after the side effect succeeded');
  } finally { h.close(); }
});

test('missing thread/run becomes an invalid terminal card; deleting a thread removes only pending decisions', async () => {
  const h = setup();
  try {
    const missingThread = h.sendThreadDecision('missing-thread-key', 'thread_no_longer_exists');
    let response = await click(h.push, missingThread.row, 'ok');
    assert.equal(response.toast?.type, 'info');
    const raw = assertGrey(response, '已失效');
    assert.ok(JSON.stringify(raw).includes('— 已失效'));
    assert.equal(h.starts.length, 0);
    let stored = h.store.getLarkCardDecision(missingThread.row.decisionId, APP_ID)!;
    assert.equal(stored.status, 'cancelled');
    assert.equal(stored.result, '目标已不存在，决策已失效');
    response = await click(h.push, missingThread.row, 'ok');
    assert.equal(response.toast?.content, '该决策已失效');
    assert.equal(h.starts.length, 0);

    h.runs.length = 0;
    const proactiveKey = 'missing-proactive-run';
    h.push.sendDecisionBrief(proactiveKey, '调查决策', '摘要', 'router-1', null, undefined, {
      kind: 'proactive', targetId: 'run_no_longer_exists', askedSummary: '',
    });
    const proactiveRow = h.store.getLarkCardDecisionByKey(proactiveKey, APP_ID)!;
    response = await click(h.push, proactiveRow, 'ok');
    assertGrey(response, '已失效');
    assert.equal(h.answers.length, 0);

    const liveThread = h.thread('worker_deleted_pending');
    const pending = h.sendThreadDecision('delete-thread-pending', liveThread);
    h.store.deleteThread(liveThread);
    assert.equal(h.store.getLarkCardDecision(pending.row.decisionId, APP_ID), null);
  } finally { h.close(); }
});

test('summary titles lose inline emphasis, informational sections are not 待决, CLI strips callbacks, resolved card keeps multiline summary', () => {
  const body = [
    '## 结论',
    '1. 第一条结论。',
    '2. **倪志强查到的「画像实验」属实，`口径` 已核实**，可以继续推进。',
    '## 关键证据与出处',
    '- 原文记录与链接',
    '## 核验',
    '核对了原始消息和实验记录。',
    '## 可选方案',
    '1. **直接修复**：现在改',
    '2. **暂缓**：等明天',
  ].join('\n');
  const blocks = splitSummaryBlocks(body, true);
  const conclusion = blocks.find(block => block.title.includes('倪志强查到'))!;
  assert.ok(conclusion);
  assert.ok(!conclusion.title.includes('**'));
  assert.ok(!conclusion.title.includes('`'));
  assert.equal(conclusion.level, 'done');
  assert.equal(blocks.find(block => block.section === '关键证据与出处')?.level, 'info');
  assert.equal(blocks.find(block => block.section === '核验')?.level, 'done');
  const option = blocks.find(block => block.section === '可选方案' && block.level === 'action');
  assert.ok(option, 'option section remains 待决');

  const falsePositives = splitSummaryBlocks('筛选 30 分钟\n回复 3 天内\n精选 10 条', true);
  assert.equal(falsePositives[0]?.level, 'info', 'time/filter/count phrases are not option replies');
  const realChoice = splitSummaryBlocks('请回复方案 1', true);
  assert.equal(realChoice[0]?.level, 'action', '回复方案 1 remains a real choice instruction');

  const openUrl = 'https://calli.example/#/thread/worker_1';
  const card = buildDecisionBriefCard({
    title: '调查决策', body, openUrl, nowMs: NOW,
    decision: { id: 'decision_cli_1', options: [{ choice: 'opt-1', label: '确定', primary: true }] },
  });
  assert.deepEqual(validateCardNesting(card.raw), []);
  const cli = toCliCard(card, openUrl);
  assert.ok(!cli.json.includes('"type":"callback"'));
  assert.ok(!cli.json.includes('"tag":"overflow"'));
  assert.ok(cli.json.includes(openUrl));
  assert.deepEqual(validateCardNesting(cli.raw), []);

  const desk = buildDecisionBriefCard({
    title: '助手汇总', body: '今天完成 3 项', openUrl: 'https://calli.example/#/desk', nowMs: NOW,
  });
  assert.ok(desk.json.includes('"content":"打开助手"},"type":"default"'));
  assert.ok(!desk.json.includes('打开会话'));
  const overridden = buildSuperagentBatchCard({
    title: '助手汇总', body: '今天完成 3 项', openUrl, openLabel: '查看任务', nowMs: NOW,
  });
  assert.ok(overridden.json.includes('查看任务'));

  const resolved = buildResolvedCard({
    threadTitle: '调查决策', kindLabel: '调查决策',
    askedSummary: '第一行：已核实结论。\n第二行：保留摘要。',
    outcome: '已允许 · 直接修复', statusNote: '已开始运行', openUrl,
  });
  assert.ok(resolved.json.includes('第一行：已核实结论。'));
  assert.ok(resolved.json.includes('第二行：保留摘要。'));
  assert.ok(resolved.json.includes('✓ 已允许 · 直接修复'));
  assert.ok(resolved.json.includes('已开始运行'));
  const summaryElement = ((resolved.raw.body as any).elements as any[])
    .find(el => el.tag === 'markdown' && String(el.content).includes('第一行'));
  const summaryLines = String(summaryElement.content).split('\n');
  assert.equal(summaryLines.length, 2);
  assert.ok(summaryLines.every(line => line.startsWith("<font color='grey'>") && line.endsWith('</font>')));

  const privacy = buildAgentDoneCard({
    threadTitle: '待决策', agent: 'claude', durationMs: 1000, time: '10:00', nowMs: NOW,
    answer: 'secret body', openUrl, privacyMode: true, canReply: true,
    needsDecision: true, decision: { id: 'decision_privacy_1' },
  });
  assert.ok(privacy.json.includes('有待你决定的事项，请打开会话或点击下方确认'));
  assert.ok(!privacy.json.includes('任务已完成'));
});
