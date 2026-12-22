import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LarkResearchCoordinator,
  mentionResearchThreadOptions,
  type MentionThreadOptions,
} from '../src/lark-research.js';
import type { LarkResearchContext } from '../src/channels/lark-self-trigger.js';
import type { MentionDraftPermissionMode } from '../src/channels/lark-mention-draft.js';
import { parseResearchTrigger } from '../src/research-trigger.js';

const ALL = ['ask', 'auto_edit', 'full_access'];

function options(
  modes: string[] | undefined,
  mode: MentionDraftPermissionMode,
  workModes?: string[],
  approvals?: boolean,
): MentionThreadOptions {
  return mentionResearchThreadOptions({
    ...(modes !== undefined ? { permissionModes: modes } : {}),
    ...(workModes ? { workModes } : {}),
    ...(approvals !== undefined ? { approvals } : {}),
  }, mode);
}

test('mention permission matrix never upgrades and follows the specified downgrade order', () => {
  assert.deepEqual(options(ALL, 'readonly_auto'), { permissionMode: 'ask', readonlyAuto: true });
  assert.deepEqual(options(ALL, 'ask'), { permissionMode: 'ask' });
  assert.deepEqual(options(ALL, 'auto_edit'), { permissionMode: 'auto_edit' });
  assert.deepEqual(options(ALL, 'full_access'), { permissionMode: 'full_access' });

  assert.deepEqual(options(['ask'], 'auto_edit'), { permissionMode: 'ask' });
  assert.deepEqual(options(['ask'], 'full_access'), { permissionMode: 'ask' });
  assert.deepEqual(options(['auto_edit'], 'full_access'), { permissionMode: 'auto_edit' });
  assert.deepEqual(options(['auto_edit', 'full_access'], 'full_access'), { permissionMode: 'full_access' });

  assert.throws(() => options(['full_access'], 'auto_edit'), /research_permission_unavailable/, 'never upgrades auto_edit to full_access');
  assert.throws(() => options(['full_access'], 'readonly_auto'), /research_permission_unavailable/);
  assert.throws(() => options(['auto_edit', 'full_access'], 'readonly_auto'), /research_permission_unavailable/);
  assert.throws(() => options(['auto_edit', 'full_access'], 'ask'), /research_permission_unavailable/);

  assert.deepEqual(options([], 'auto_edit'), {}, 'an explicitly advertised empty list keeps the agent own default when approvals exist');
  assert.deepEqual(options([], 'auto_edit', undefined, true), {});
  assert.deepEqual(options([], 'full_access'), {});
  assert.deepEqual(options(undefined, 'full_access'), {});
  assert.throws(() => options(undefined, 'auto_edit'), /research_permission_unavailable/, 'unknown capabilities never inherit a possibly full-access global default');
  assert.throws(() => options(undefined, 'auto_edit', ['plan'], false), /research_permission_unavailable/);
  assert.deepEqual(options([], 'auto_edit', ['plan'], false), { workMode: 'plan' },
    'pi has no approvals: plan is the only non-writable fallback');
  assert.throws(() => options([], 'auto_edit', ['execute'], false), /research_permission_unavailable/);
  assert.throws(() => options([], 'auto_edit', undefined, false), /research_permission_unavailable/);
  assert.throws(() => options([], 'readonly_auto'), /research_permission_unavailable/);
  assert.throws(() => options([], 'ask'), /research_permission_unavailable/);

  assert.deepEqual(options([], 'readonly_auto', ['plan']), { workMode: 'plan' });
  assert.deepEqual(options(['auto_edit'], 'ask', ['plan']), { workMode: 'plan', permissionMode: 'auto_edit' });
  assert.deepEqual(options(['auto_edit'], 'readonly_auto', ['plan']), { workMode: 'plan', permissionMode: 'auto_edit' },
    'plan fallback has no ask gate and therefore no readonlyAuto flag');
  assert.throws(() => options(['full_access'], 'ask', ['plan']), /research_permission_unavailable/);
  assert.deepEqual(options(['ask'], 'readonly_auto', ['plan']), { permissionMode: 'ask', readonlyAuto: true },
    'ask wins before the plan fallback');
});

function mentionContext(): LarkResearchContext {
  const message = {
    id: 'om_mention_trigger', text: '请查一下这个问题', sender: '同事', chatId: 'oc_test', chatName: '测试群',
    at: null, url: null, threadId: null, rootId: null, parentId: null,
  };
  return {
    trigger: message, parent: null, before: [], links: [], imageCount: 0, images: [],
    title: '[调研] 请查一下这个问题', kind: 'mention_draft',
  };
}

function coordinatorSetup(input: {
  mode?: MentionDraftPermissionMode;
  omitSettings?: boolean;
  capabilities?: { approvals?: boolean; permissionModes?: string[]; workModes?: string[] };
  hosts?: unknown;
  targetHost?: string;
} = {}) {
  const creates: any[] = [];
  const starts: any[] = [];
  const agents = [{ id: 'fixture', available: true, capabilities: input.capabilities ?? { permissionModes: ALL } }];
  const manager = {
    personal: { resolvedSettings: async () => ({ agent: 'fixture', model: 'model-a', directory: '/tmp/fake-personal' }) },
    lark: {
      settings: () => ({ selfTriggers: { ...(input.targetHost ? { targetHost: input.targetHost } : {}) } }),
      ...(!input.omitSettings ? { mentionDraftSettings: () => ({ permissionMode: input.mode ?? 'readonly_auto' }) } : {}),
    },
    listAgents: async () => agents,
    createThread: async (value: any) => { creates.push(value); return { id: 'research-1' }; },
    canSeeImages: async () => false,
    checkImages: async () => undefined,
    startTurn: async (_id: string, value: any) => { starts.push(value); return { turnId: 'turn-1' }; },
    subscribe: () => () => {},
  };
  const coordinator = new LarkResearchCoordinator(
    { listTurnEvents: () => [] } as any,
    manager as any,
    { sendResearchBrief: () => undefined } as any,
    undefined,
    input.hosts as any,
    { remotePollIntervalMs: 60_000 },
  );
  return { coordinator, creates, starts };
}

test('local mention research stores readonlyAuto inside researchTrigger and keeps it out of createThread top level', async () => {
  const h = coordinatorSetup();
  try {
    await h.coordinator.start(mentionContext());
    assert.equal(h.creates.length, 1);
    assert.equal(h.creates[0].permissionMode, 'ask');
    assert.equal(h.creates[0].readonlyAuto, undefined);
    assert.deepEqual(h.creates[0].researchTrigger,
      { phrase: '请查一下这个问题', kind: 'mention_draft', readonlyAuto: true, chatId: 'oc_test', senderId: '同事' });
    assert.equal(h.starts[0].proactive, true);
  } finally { h.coordinator.dispose(); }

  const ask = coordinatorSetup({ mode: 'ask' });
  try {
    await ask.coordinator.start(mentionContext());
    assert.equal(ask.creates[0].permissionMode, 'ask');
    assert.deepEqual(ask.creates[0].researchTrigger, { phrase: '请查一下这个问题', kind: 'mention_draft', chatId: 'oc_test', senderId: '同事' });
    assert.equal(ask.creates[0].researchTrigger.readonlyAuto, undefined);
  } finally { ask.coordinator.dispose(); }

  const fallback = coordinatorSetup({ omitSettings: true });
  try {
    await fallback.coordinator.start(mentionContext());
    assert.equal(fallback.creates[0].researchTrigger.readonlyAuto, true, 'older test mocks without settings default to readonly_auto');
  } finally { fallback.coordinator.dispose(); }

  for (const mode of ['auto_edit', 'full_access'] as const) {
    const h = coordinatorSetup({ mode });
    try {
      await h.coordinator.start(mentionContext());
      assert.equal(h.creates[0].permissionMode, mode);
      assert.equal(h.creates[0].researchTrigger.readonlyAuto, undefined);
    } finally { h.coordinator.dispose(); }
  }
});

test('long or empty mention triggers still preserve readonlyAuto and produce valid stored metadata', async () => {
  const longText = `帮忙查一下线上报警${'问题详情'.repeat(15)}`;
  const longContext = {
    ...mentionContext(),
    trigger: { ...mentionContext().trigger, text: longText },
  };
  const h = coordinatorSetup();
  try {
    await h.coordinator.start(longContext);
    assert.equal(h.creates[0].permissionMode, 'ask');
    assert.deepEqual(h.creates[0].researchTrigger, {
      phrase: [...longText].slice(0, 40).join('').trim(),
      kind: 'mention_draft',
      readonlyAuto: true,
      chatId: 'oc_test',
      senderId: '同事',
    });
    assert.deepEqual(parseResearchTrigger(h.creates[0].researchTrigger), h.creates[0].researchTrigger);
  } finally { h.coordinator.dispose(); }

  const remote = remoteHosts();
  const rh = coordinatorSetup({ hosts: remote.hosts, targetHost: 'devbox' });
  try {
    await rh.coordinator.start(longContext);
    const create = remote.calls.find(call => call.method === 'POST' && call.path === '/api/threads');
    assert.ok(create);
    assert.equal(create.body.researchTrigger.readonlyAuto, true);
    assert.equal([...create.body.researchTrigger.phrase].length, 40);
    assert.deepEqual(parseResearchTrigger(create.body.researchTrigger), create.body.researchTrigger);
  } finally { rh.coordinator.dispose(); }

  const emptyContext = {
    ...mentionContext(),
    title: '   ',
    trigger: { ...mentionContext().trigger, text: '   ' },
  };
  const eh = coordinatorSetup();
  try {
    await eh.coordinator.start(emptyContext);
    assert.deepEqual(eh.creates[0].researchTrigger, {
      phrase: '@提及调研',
      kind: 'mention_draft',
      readonlyAuto: true,
      chatId: 'oc_test',
      senderId: '同事',
    });
    assert.deepEqual(parseResearchTrigger(eh.creates[0].researchTrigger), eh.creates[0].researchTrigger);
  } finally { eh.coordinator.dispose(); }
});

function remoteHosts(capabilities: { approvals?: boolean; permissionModes?: string[]; workModes?: string[] } = { permissionModes: ALL }) {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const hosts = {
    list: () => [{ id: 'devbox', label: 'Devbox', status: 'online' as const }],
    call: async (_id: string, method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/api/agents') return [{ id: 'fixture', available: true, capabilities }];
      if (method === 'GET' && path === '/api/config') return { workdirs: ['/srv/workspace'], scratch: false };
      if (method === 'POST' && path === '/api/threads') return { id: 'remote-1' };
      if (method === 'POST' && path === '/api/threads/remote-1/turns') return { turnId: 'remote-turn-1' };
      throw new Error(`unexpected remote call ${method} ${path}`);
    },
  };
  return { hosts, calls };
}

test('remote mention research sends the same permission mapping and nested readonlyAuto flag', async () => {
  const expected = {
    readonly_auto: { permissionMode: 'ask', readonlyAuto: true },
    ask: { permissionMode: 'ask', readonlyAuto: false },
    auto_edit: { permissionMode: 'auto_edit', readonlyAuto: false },
    full_access: { permissionMode: 'full_access', readonlyAuto: false },
  } as const;
  for (const mode of ['readonly_auto', 'ask', 'auto_edit', 'full_access'] as const) {
    const remote = remoteHosts();
    const h = coordinatorSetup({ mode, hosts: remote.hosts, targetHost: 'devbox' });
    try {
      await h.coordinator.start(mentionContext());
      const create = remote.calls.find(call => call.method === 'POST' && call.path === '/api/threads');
      assert.ok(create);
      assert.equal(create.body.permissionMode, expected[mode].permissionMode, mode);
      assert.equal(create.body.readonlyAuto, undefined, `${mode} must not put readonlyAuto at the top level`);
      assert.deepEqual(create.body.researchTrigger, {
        phrase: '请查一下这个问题',
        kind: 'mention_draft',
        ...(expected[mode].readonlyAuto ? { readonlyAuto: true } : {}),
        chatId: 'oc_test',
        senderId: '同事',
      });
      const turn = remote.calls.find(call => call.method === 'POST' && call.path === '/api/threads/remote-1/turns');
      assert.equal(turn.body.proactive, true);
    } finally { h.coordinator.dispose(); }
  }
});

test('remote pi auto_edit falls back to plan mode instead of an approval-free execute default', async () => {
  const remote = remoteHosts({ approvals: false, permissionModes: [], workModes: ['execute', 'plan'] });
  const h = coordinatorSetup({ mode: 'auto_edit', hosts: remote.hosts, targetHost: 'devbox' });
  try {
    await h.coordinator.start(mentionContext());
    const create = remote.calls.find(call => call.method === 'POST' && call.path === '/api/threads');
    assert.ok(create);
    assert.equal(create.body.permissionMode, undefined);
    assert.equal(create.body.workMode, 'plan');
    assert.equal(create.body.researchTrigger.readonlyAuto, undefined);
  } finally { h.coordinator.dispose(); }
});
