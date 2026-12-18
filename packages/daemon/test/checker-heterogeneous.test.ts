import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentSession,
  PermissionMode,
} from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import { DISPATCH_DEFAULTS_KEY } from '../src/dispatch-defaults.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import { agentFamily } from '../src/topic-supervision.js';

const allModes: PermissionMode[] = ['ask', 'auto_edit'];
let adapterSeq = 0;

function makeAdapter(id: string, permissionModes: PermissionMode[]): AgentAdapter {
  const capabilities: AgentCapabilities = {
    resume: true,
    approvals: true,
    permissionModes,
    defaultPermissionMode: permissionModes[0] ?? null,
    effortLevels: ['low', 'high', 'max', 'xhigh'],
    models: true,
    images: false,
    coordination: true,
  };
  return {
    id,
    label: id,
    capabilities,
    async available() { return true; },
    async models() {
      return [{
        id: `${id}-model`,
        label: `${id} model`,
        efforts: ['low', 'high', 'max', 'xhigh'] as const,
        isDefault: true,
      }];
    },
    async start(): Promise<AgentSession> {
      const agentSessionId = `session-${++adapterSeq}`;
      return {
        agentSessionId,
        async prompt() { return { stopReason: 'end_turn' as const }; },
        async cancel() {},
        async close() {},
      };
    },
    resumeCommand(sessionId: string) { return `fake --resume ${sessionId}`; },
  };
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 8000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for condition');
}

type AgentMetaInput = { id: string; adapter?: string; hidden?: boolean };

async function setup(
  ids: string[],
  modes: Record<string, PermissionMode[]> = {},
  agentMeta: AgentMetaInput[] = [],
) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-checker-heterogeneous-'));
  const adapters = new Map(ids.map((id) => [id, makeAdapter(id, modes[id] ?? allModes)]));
  const store = new Store(join(dir, 'data'));
  const manager = new ThreadManager(store, adapters, [dir], new AttachmentStore(dir), () => agentMeta);
  return {
    dir,
    store,
    manager,
    adapters,
    saveCodingPolicy(agent: string) {
      store.saveHubSetting(DISPATCH_DEFAULTS_KEY, {
        threads: {},
        global: {
          agent,
          model: `${agent}-model`,
          effort: 'max',
          permissionMode: 'ask',
          rememberedAt: new Date().toISOString(),
        },
        autoDispatch: true,
        autoApprove: true,
        defaultDelegate: false,
        threadDelegateOverrides: {},
      });
    },
    async close() {
      await manager.shutdown();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type Harness = Awaited<ReturnType<typeof setup>>;

async function createTarget(
  h: Harness,
  opts: { owner: string; target: string; ownerModel?: string; ownerEffort?: string },
) {
  const main = await h.manager.createThread({
    agent: opts.owner,
    cwd: h.dir,
    title: 'main conversation',
    ...(opts.ownerModel ? { model: opts.ownerModel } : {}),
    ...(opts.ownerEffort ? { effort: opts.ownerEffort } : {}),
  });
  const child = await h.manager.forkThread(main.id, {
    agent: opts.target,
    grouped: true,
    lightweight: true,
    supervised: true,
    forkTag: 'implementation',
    firstMessage: `original task for ${opts.target}`,
    permissionMode: 'ask',
  });
  await waitFor(() => h.store.listEventsOfType(child.id, 'turn.done').length > 0
    && !h.manager.activeTurnId(child.id)
    && h.manager.getThread(child.id).status !== 'running');
  return { main, child };
}

async function finishChecker(h: Harness, threadId: string): Promise<void> {
  await waitFor(() => h.store.listEventsOfType(threadId, 'turn.done').length > 0
    && !h.manager.activeTurnId(threadId)
    && h.manager.getThread(threadId).status !== 'running');
}

test('agentFamily groups suffixed instances by CLI family', () => {
  assert.equal(agentFamily('claude-worker'), 'claude');
  assert.equal(agentFamily('claude-3'), 'claude');
  assert.equal(agentFamily('agy'), 'agy');
  assert.equal(agentFamily('agy2'), 'agy');
  assert.equal(agentFamily('agy-worker'), 'agy');
  assert.equal(agentFamily('codex'), 'codex');
  assert.equal(agentFamily('arbitrary-worker', 'codex'), 'codex');
});

test('review prefers the heterogeneous owner and does not reuse the coding model or effort', async () => {
  const h = await setup(['agy', 'codex', 'claude-worker', 'claude-3']);
  try {
    h.saveCodingPolicy('claude-worker');
    const { main, child } = await createTarget(h, {
      owner: 'agy',
      target: 'claude-worker',
      ownerModel: 'agy-model',
      ownerEffort: 'xhigh',
    });

    const result = await h.manager.topicSupervision.startReview(main.id, { target: child.id }) as any;
    const reviewer = h.manager.getThread(result.reviewerThreadId);
    assert.equal(reviewer.agent, 'agy');
    assert.notEqual(reviewer.agent, 'claude-worker');
    assert.notEqual(reviewer.agent, 'claude-3');
    assert.equal(reviewer.permissionMode, 'ask');
    assert.equal(reviewer.model, 'agy-model', 'the selected owner keeps its own model');
    assert.equal(reviewer.effort, 'xhigh', 'the selected owner keeps its own effort');
    await finishChecker(h, reviewer.id);
  } finally {
    await h.close();
  }
});

test('review avoids the target codex family and prefers a non-policy heterogeneous candidate', async () => {
  const h = await setup(['codex', 'claude-worker', 'agy']);
  try {
    h.saveCodingPolicy('claude-worker');
    const { main, child } = await createTarget(h, { owner: 'codex', target: 'codex' });

    const result = await h.manager.topicSupervision.startReview(main.id, { target: child.id }) as any;
    const reviewer = h.manager.getThread(result.reviewerThreadId);
    assert.equal(reviewer.agent, 'agy');
    assert.notEqual(reviewer.agent, 'codex');
    assert.notEqual(reviewer.agent, 'claude-worker', 'non-policy candidates rank before the saved coding default');
    assert.notEqual(reviewer.model, 'claude-worker-model');
    assert.notEqual(reviewer.effort, 'max');
    await finishChecker(h, reviewer.id);
  } finally {
    await h.close();
  }
});

test('a single available family falls back without failing', async () => {
  const h = await setup(['claude-worker']);
  try {
    h.saveCodingPolicy('claude-worker');
    const { main, child } = await createTarget(h, { owner: 'claude-worker', target: 'claude-worker' });

    const result = await h.manager.topicSupervision.startReview(main.id, { target: child.id }) as any;
    const reviewer = h.manager.getThread(result.reviewerThreadId);
    assert.equal(reviewer.agent, 'claude-worker');
    assert.equal(reviewer.model, 'claude-worker-model');
    assert.equal(reviewer.effort, 'max');
    assert.equal(reviewer.permissionMode, 'ask');
    await finishChecker(h, reviewer.id);
  } finally {
    await h.close();
  }
});

test('same-family fallback prefers the owner over the saved policy', async () => {
  const h = await setup(['claude-worker', 'claude-3']);
  try {
    h.saveCodingPolicy('claude-worker');
    const { main, child } = await createTarget(h, { owner: 'claude-3', target: 'claude-worker' });

    const result = await h.manager.topicSupervision.startReview(main.id, { target: child.id }) as any;
    const reviewer = h.manager.getThread(result.reviewerThreadId);
    assert.equal(reviewer.agent, 'claude-3');
    await finishChecker(h, reviewer.id);
  } finally {
    await h.close();
  }
});

test('explicit --agent wins over heterogeneous defaults and honors requested model/effort', async () => {
  const h = await setup(['agy', 'codex', 'claude-worker', 'claude-3']);
  try {
    h.saveCodingPolicy('claude-worker');
    const { main, child } = await createTarget(h, { owner: 'agy', target: 'claude-worker' });

    const result = await h.manager.topicSupervision.startReview(main.id, {
      target: child.id,
      agent: 'claude-3',
      model: 'claude-3-model',
      effort: 'high',
    }) as any;
    const reviewer = h.manager.getThread(result.reviewerThreadId);
    assert.equal(reviewer.agent, 'claude-3');
    assert.equal(reviewer.model, 'claude-3-model');
    assert.equal(reviewer.effort, 'high');
    await finishChecker(h, reviewer.id);
  } finally {
    await h.close();
  }
});

test('read-only ask gate wins over a heterogeneous write-only owner in drift and review', async () => {
  const h = await setup(
    ['codex', 'claude-worker', 'agy'],
    { codex: ['auto_edit'], 'claude-worker': allModes, agy: allModes },
  );
  try {
    h.saveCodingPolicy('codex');
    const { main, child } = await createTarget(h, { owner: 'codex', target: 'claude-worker' });

    const drift = await h.manager.topicSupervision.startDriftCheck(main.id, { target: child.id }) as any;
    const driftChecker = h.manager.getThread(drift.checkerThreadId);
    assert.equal(driftChecker.agent, 'agy');
    assert.equal(driftChecker.permissionMode, 'ask');
    assert.equal(h.manager.topicSupervision.driftFor(child.id)?.permissionGate, 'ask');
    await finishChecker(h, driftChecker.id);

    const review = await h.manager.topicSupervision.startReview(main.id, { target: child.id }) as any;
    const reviewer = h.manager.getThread(review.reviewerThreadId);
    assert.equal(reviewer.agent, 'agy');
    assert.equal(reviewer.permissionMode, 'ask');
    assert.equal(h.manager.topicSupervision.reviewFor(child.id)?.permissionGate, 'ask');
    await finishChecker(h, reviewer.id);
  } finally {
    await h.close();
  }
});

test('hidden or unavailable custom-named target keeps its adapter family', async () => {
  for (const state of ['hidden', 'unavailable'] as const) {
    const meta: AgentMetaInput[] = [
      { id: 'work-cc', adapter: 'claude', hidden: state === 'hidden' },
      { id: 'claude-3', adapter: 'claude' },
      { id: 'agy', adapter: 'agy' },
    ];
    const h = await setup(['work-cc', 'claude-3', 'agy'], {}, meta);
    try {
      if (state === 'unavailable') h.adapters.get('work-cc')!.available = async () => false;
      const { main, child } = await createTarget(h, { owner: 'claude-3', target: 'work-cc' });

      const result = await h.manager.topicSupervision.startReview(main.id, { target: child.id }) as any;
      const reviewer = h.manager.getThread(result.reviewerThreadId);
      assert.equal(reviewer.agent, 'agy', state);
      assert.notEqual(reviewer.agent, 'claude-3', `${state}: the target still belongs to the claude family`);
      assert.equal(reviewer.permissionMode, 'ask', state);
      await finishChecker(h, reviewer.id);
    } finally {
      await h.close();
    }
  }
});

test('heterogeneous candidates beat same-family siblings regardless of candidate order', async () => {
  const h = await setup(['claude-worker', 'claude-3', 'agy']);
  try {
    const { main, child } = await createTarget(h, {
      owner: 'claude-worker',
      target: 'claude-worker',
    });

    const result = await h.manager.topicSupervision.startReview(main.id, { target: child.id }) as any;
    const reviewer = h.manager.getThread(result.reviewerThreadId);
    assert.equal(reviewer.agent, 'agy');
    assert.notEqual(reviewer.agent, 'claude-3', 'a same-family sibling earlier in the list is not heterogeneous');
    await finishChecker(h, reviewer.id);
  } finally {
    await h.close();
  }
});

test('ask gate falls back to a same-family ask agent instead of a heterogeneous write-only agent', async () => {
  const h = await setup(
    ['codex', 'claude-worker', 'claude-3'],
    { codex: ['auto_edit'], 'claude-worker': allModes, 'claude-3': allModes },
  );
  try {
    h.saveCodingPolicy('codex');
    const { main, child } = await createTarget(h, { owner: 'claude-3', target: 'claude-worker' });

    const drift = await h.manager.topicSupervision.startDriftCheck(main.id, { target: child.id }) as any;
    const driftChecker = h.manager.getThread(drift.checkerThreadId);
    assert.equal(driftChecker.agent, 'claude-3');
    assert.equal(driftChecker.permissionMode, 'ask');
    assert.equal(h.manager.topicSupervision.driftFor(child.id)?.permissionGate, 'ask');
    await finishChecker(h, driftChecker.id);

    const review = await h.manager.topicSupervision.startReview(main.id, { target: child.id }) as any;
    const reviewer = h.manager.getThread(review.reviewerThreadId);
    assert.equal(reviewer.agent, 'claude-3');
    assert.equal(reviewer.permissionMode, 'ask');
    assert.equal(h.manager.topicSupervision.reviewFor(child.id)?.permissionGate, 'ask');
    await finishChecker(h, reviewer.id);
  } finally {
    await h.close();
  }
});
