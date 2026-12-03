import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { AgentRegistry } from '../src/agents.js';
import { AttachmentStore } from '../src/attachments.js';
import { CoordinationManager, coordinationServer } from '../src/coordination.js';
import { createHttpServer, listenPrivate } from '../src/http.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import { askedText } from '../src/util.js';

const here = dirname(fileURLToPath(import.meta.url));

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'calli-fork-subchat-'));
  const registry = new AgentRegistry(
    ['pi-a', 'pi-b'].map((id) => ({
      id,
      adapter: 'pi',
      label: id,
      command: [process.execPath, join(here, 'fixtures/fake-pi.mjs')],
    })),
    null,
  );
  const store = new Store(join(dir, 'data'));
  const manager = new ThreadManager(store, registry.adapters, [dir], new AttachmentStore(dir));
  const coordination = new CoordinationManager(store, manager, join(dir, 'coord.sock'));
  const ipc = coordinationServer(coordination);
  const server = createHttpServer({ manager, token: 'fork-subchat-token', webDir: null, version: 'test' });
  await listenPrivate(ipc, join(dir, 'coord.sock'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const req = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        Authorization: 'Bearer fork-subchat-token',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, ok: res.ok, json: () => res.json() as Promise<any> };
  };

  const idle = async (id: string) => {
    for (let i = 0; i < 300; i++) {
      if (manager.getThread(id).status !== 'running') return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`thread ${id} did not become idle`);
  };

  const close = async () => {
    coordination.dispose();
    await manager.shutdown();
    server.closeAllConnections?.();
    ipc.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => ipc.close(() => r()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, store, manager, coordination, req, idle, close };
}

test('grouped fork keeps same cwd, supports optional firstMessage and forkTag, and enables bidirectional on-demand history', async () => {
  const h = await setup();
  try {
    // 1. Create root thread + unrelated thread
    const root = await h.manager.createThread({ agent: 'pi-a', cwd: h.dir, title: '主线重构' });
    await h.manager.startTurn(root.id, { text: '先定主线架构方案', fromUser: true });
    await h.idle(root.id);

    const outsider = await h.manager.createThread({ agent: 'pi-a', cwd: h.dir, title: '无关会话' });
    await h.manager.startTurn(outsider.id, { text: '机密内容', fromUser: true });
    await h.idle(outsider.id);

    // 2. Grouped fork without firstMessage (opens idle, ready for new topic)
    const forkARes = await h.req('POST', `/api/threads/${root.id}/fork`, { grouped: true, forkTag: '分析 one page' });
    assert.equal(forkARes.status, 201);
    const forkA = await forkARes.json();
    assert.equal(forkA.cwd, h.dir);
    assert.equal(forkA.forkGroup, root.id);
    assert.equal(forkA.forkTag, '分析 one page');
    assert.equal(forkA.title, '分析 one page');
    assert.equal(forkA.status, 'idle');

    // User chats on a different topic in forkA
    await h.manager.startTurn(forkA.id, { text: '帮我分析 one page 里的指标口径', fromUser: true });
    await h.idle(forkA.id);

    // 3. Grouped fork WITH firstMessage (starts running in background)
    const forkBRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      forkTag: '写代码',
      firstMessage: '给回执补齐状态字段和单测',
    });
    assert.equal(forkBRes.status, 201);
    const forkB = await forkBRes.json();
    assert.equal(forkB.forkGroup, root.id);
    assert.equal(forkB.forkTag, '写代码');
    await h.idle(forkB.id);
    assert.ok(
      h.store.listEvents(forkB.id, 0, -1).some((e) => e.type === 'turn.started' && String(e.data.text).includes('给回执补齐状态字段和单测')),
      'firstMessage starts a turn in the forked sub-conversation',
    );

    // 4. PATCH forkTag updates & clears cleanly
    const patchRes = await h.req('PATCH', `/api/threads/${forkA.id}`, { forkTag: '指标分析' });
    assert.equal(patchRes.status, 200);
    assert.equal((await patchRes.json()).forkTag, '指标分析');

    // 5. Bidirectional on-demand history reading within the fork family, denied for outsiders
    const rootReadsA = (await h.manager.references.command(root.id, { op: 'history', target: forkA.id, userInputs: true })) as any;
    assert.ok(Array.isArray(rootReadsA.inputs) && rootReadsA.inputs.some((i: any) => String(i.text).includes('指标口径')));

    const bReadsA = (await h.manager.references.command(forkB.id, { op: 'history', target: forkA.id, userInputs: true })) as any;
    assert.ok(Array.isArray(bReadsA.inputs) && bReadsA.inputs.some((i: any) => String(i.text).includes('指标口径')));

    const aReadsRoot = (await h.manager.references.command(forkA.id, { op: 'history', target: root.id, userInputs: true })) as any;
    assert.ok(Array.isArray(aReadsRoot.inputs) && aReadsRoot.inputs.some((i: any) => String(i.text).includes('主线架构方案')));

    await assert.rejects(
      h.manager.references.command(root.id, { op: 'history', target: outsider.id, userInputs: true }),
      /outside handover chain/,
    );
    await assert.rejects(
      h.manager.references.command(outsider.id, { op: 'history', target: forkA.id, userInputs: true }),
      /outside handover chain/,
    );

    // 6. <calli-forks> directory block is injected into prompt and stripped from askedText / preview
    await h.manager.startTurn(root.id, { text: '主线继续', fromUser: true });
    await h.idle(root.id);
    const rootTurn = h.store.listEvents(root.id, 0, -1).filter((e) => e.type === 'turn.started').at(-1)!;
    const rawPrompt = String(rootTurn.data.text);
    assert.match(rawPrompt, /<calli-forks>[\s\S]*\[指标分析\][\s\S]*<\/calli-forks>/);
    assert.match(rawPrompt, /<calli-forks>[\s\S]*\[写代码\][\s\S]*<\/calli-forks>/);
    assert.equal(askedText(rawPrompt), '主线继续');
    assert.equal(h.store.getThread(root.id)!.preview, '主线继续');

    // 7. Continuing from a fork inherits forkGroup & forkTag; family stays readable
    const handed = await h.manager.forkThread(forkB.id, {
      agent: 'pi-b',
      grouped: true,
      lightweight: true,
      continueFromSource: true,
      forkKind: 'handoff',
      forkTag: forkB.forkTag,
      firstMessage: '继续写代码',
    });
    await h.idle(handed.id);
    assert.equal(handed.forkGroup, root.id);
    assert.equal(handed.forkTag, '写代码');
    assert.ok(h.manager.forkFamilyIds(root.id).has(handed.id));
    assert.ok(h.manager.forkFamilyIds(handed.id).has(forkA.id));

    // 8. Lightweight grouped fork starts a fresh agent session without copying history,
    //    yet still belongs to the fork family and reads the lead thread on demand.
    const lightRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkTag: '轻量讨论',
    });
    assert.equal(lightRes.status, 201);
    const light = await lightRes.json();
    assert.equal(light.forkGroup, root.id);
    assert.equal(light.forkTag, '轻量讨论');
    assert.equal(light.agentSessionId, null);
    assert.equal(h.store.listEventsOfType(light.id, 'turn.started').length, 0);

    await h.manager.startTurn(light.id, { text: '只聊轻量新话题', fromUser: true });
    await h.idle(light.id);
    const lightTurn = h.store.listEventsOfType(light.id, 'turn.started').at(-1)!;
    assert.match(String(lightTurn.data.text), /<calli-forks>[\s\S]*主线重构[\s\S]*<\/calli-forks>/);
    const lightReadsRoot = (await h.manager.references.command(light.id, { op: 'history', target: root.id, userInputs: true })) as any;
    assert.ok(Array.isArray(lightReadsRoot.inputs) && lightReadsRoot.inputs.some((i: any) => String(i.text).includes('主线架构方案')));
  } finally {
    await h.close();
  }
});

test('lightweight fork succeeds while the source thread is running (including before its first turn finishes)', async () => {
  const h = await setup();
  try {
    // 1. Start a slow first turn so the root thread is actively running before any turn has completed.
    const root = await h.manager.createThread({ agent: 'pi-a', cwd: h.dir, title: '运行中主线' });
    await h.manager.startTurn(root.id, { text: 'slow 正在执行长任务', fromUser: true });
    for (let i = 0; i < 100 && h.manager.getThread(root.id).status !== 'running'; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(h.manager.getThread(root.id).status, 'running');

    // Full fork before agentSessionId exists (400) or while a later turn runs (409) is still refused.
    const fullBeforeSession = await h.req('POST', `/api/threads/${root.id}/fork`, { grouped: true });
    assert.ok(fullBeforeSession.status === 400 || fullBeforeSession.status === 409, `expected 400 or 409, got ${fullBeforeSession.status}`);

    // 2. Quick lightweight fork (no firstMessage) succeeds immediately while root is running.
    const quickRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
    });
    assert.equal(quickRes.status, 201);
    const quick = await quickRes.json();
    assert.equal(quick.forkGroup, root.id);
    assert.equal(quick.agentSessionId, null);
    assert.equal(quick.status, 'idle');
    assert.equal(h.manager.getThread(root.id).status, 'running');

    // 3. Lightweight fork with firstMessage runs concurrently in the background while root keeps running.
    const bgRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkTag: '并行查问题',
      firstMessage: '帮我查个无关的小问题',
    });
    assert.equal(bgRes.status, 201);
    const bg = await bgRes.json();
    await h.idle(bg.id);
    assert.equal(h.manager.getThread(root.id).status, 'running');

    const bgTurn = h.store.listEventsOfType(bg.id, 'turn.started').at(-1)!;
    assert.match(String(bgTurn.data.text), /<calli-forks>[\s\S]*运行中主线[\s\S]*运行中[\s\S]*<\/calli-forks>/);
    const bgReadsRoot = (await h.manager.references.command(bg.id, { op: 'history', target: root.id, userInputs: true })) as any;
    assert.ok(Array.isArray(bgReadsRoot.inputs) && bgReadsRoot.inputs.some((i: any) => String(i.text).includes('正在执行长任务')));

    // 4. fork-options accepts ?lightweight=1 cleanly.
    const optsRes = await h.req('GET', `/api/threads/${root.id}/fork-options?lightweight=1`);
    assert.equal(optsRes.status, 200);
    const opts = await optsRes.json();
    assert.equal(opts.worktree.available, false);

    // 5. After a turn finishes (agentSessionId established) and a second turn runs, full fork returns 409 while lightweight still returns 201.
    await h.manager.cancelTurn(root.id);
    await h.idle(root.id);
    await h.manager.startTurn(root.id, { text: '建立会话', fromUser: true });
    await h.idle(root.id);
    assert.ok(h.manager.getThread(root.id).agentSessionId);
    await h.manager.startTurn(root.id, { text: 'slow 二轮运行中', fromUser: true });
    for (let i = 0; i < 100 && h.manager.getThread(root.id).status !== 'running'; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal((await h.req('POST', `/api/threads/${root.id}/fork`, { grouped: true })).status, 409);
    assert.equal((await h.req('POST', `/api/threads/${root.id}/fork`, { grouped: true, lightweight: true })).status, 201);

    // Cleanly stop the slow turn on root.
    await h.manager.cancelTurn(root.id);
    await h.idle(root.id);
  } finally {
    await h.close();
  }
});

test('lightweight fork supports switching Agent/Model, injects 0-token Arm 2 anchor once, and updates <calli-forks> to paired history', async () => {
  const h = await setup();
  try {
    const root = await h.manager.createThread({ agent: 'pi-a', cwd: h.dir, title: '主线优化' });
    for (const msg of ['第1轮问题', '第2轮方案A与C', '第3轮确认约束', '第4轮最后进度']) {
      await h.manager.startTurn(root.id, { text: msg, fromUser: true });
      await h.idle(root.id);
    }

    // 1. Cross-agent lightweight fork with continueFromSource=true (even on a different agent pi-b)
    const contRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      agent: 'pi-b',
      continueFromSource: true,
    });
    assert.equal(contRes.status, 201);
    const cont = await contRes.json();
    assert.equal(cont.agent, 'pi-b');
    assert.equal(cont.forkGroup, root.id);
    assert.equal(cont.title, '主线优化（继续）');
    await h.idle(cont.id);

    const starts = h.store.listEventsOfType(cont.id, 'turn.started');
    assert.equal(starts.length, 1);
    const rawPrompt = String(starts[0].data.text);
    // Prompt carries 0-token Arm 2 paired last-3-turns Q&A anchor + paired `calli history --turns 6` pointer.
    assert.match(rawPrompt, /<calli-fork-anchor>/);
    assert.match(rawPrompt, /共 4 轮/);
    assert.doesNotMatch(rawPrompt, /第1轮问题/, 'anchor keeps only the last 3 turns');
    assert.match(rawPrompt, /第2轮方案A与C/);
    assert.match(rawPrompt, /第3轮确认约束/);
    assert.match(rawPrompt, /第4轮最后进度/);
    assert.match(rawPrompt, /hi there 第4轮最后进度/, 'anchor includes paired assistant answers');
    assert.match(rawPrompt, new RegExp(`calli history ${root.id} --turns 6`));
    // <calli-forks> also points to paired --turns 6 rather than --user-inputs alone.
    assert.match(rawPrompt, /<calli-forks>[\s\S]*--turns 6[\s\S]*<\/calli-forks>/);
    // Visible displayText & preview never leak <calli-fork-anchor>.
    assert.equal(askedText(rawPrompt), '接着上面的事情继续做');
    assert.equal(String(starts[0].data.displayText ?? ''), '接着上面的事情继续做');
    assert.equal(h.store.getThread(cont.id)!.preview, '接着上面的事情继续做');

    // Turn 2 on the same lightweight fork must NOT re-inject <calli-fork-anchor>.
    await h.manager.startTurn(cont.id, { text: '第二轮追问', fromUser: true });
    await h.idle(cont.id);
    const turn2Prompt = String(h.store.listEventsOfType(cont.id, 'turn.started').at(-1)!.data.text);
    assert.doesNotMatch(turn2Prompt, /<calli-fork-anchor>/);

    // Cross-agent lightweight fork can still read parent history on demand.
    const historyRead = (await h.manager.references.command(cont.id, { op: 'history', target: root.id, turns: 2 })) as any;
    assert.ok(Array.isArray(historyRead.turns) && historyRead.turns.length === 2);

    // Derived kinds (`fork`, `handoff`, `ask`) persist across fork/create and can be promoted out to top-level topics.
    assert.equal(cont.forkKind, 'handoff');
    const nativeRes = await h.req('POST', `/api/threads/${root.id}/fork`, { grouped: true, lightweight: false, forkKind: 'fork' });
    assert.equal(nativeRes.status, 201);
    const nativeFork = await nativeRes.json();
    assert.equal(nativeFork.forkGroup, root.id);
    assert.equal(nativeFork.forkKind, 'fork');

    const askRes = await h.req('POST', '/api/threads', {
      agent: 'pi-a',
      cwd: h.dir,
      title: '追问：默认标签',
      forkGroup: cont.id, // nesting under a child resolves flatly to the root topic
      forkKind: 'ask',
    });
    assert.equal(askRes.status, 201);
    const ask = await askRes.json();
    assert.equal(ask.forkGroup, root.id);
    assert.equal(ask.forkKind, 'ask');

    const promoteRes = await h.req('PATCH', `/api/threads/${ask.id}`, { forkGroup: null });
    assert.equal(promoteRes.status, 200);
    const promoted = await promoteRes.json();
    assert.equal(promoted.forkGroup, null);
    assert.equal(promoted.forkKind, null);
  } finally {
    await h.close();
  }
});

test('rejected model or forkTag validation with worktree leaves zero orphan git worktree, branch, or SQLite thread', async () => {
  const h = await setup();
  try {
    const repo = join(h.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(repo, 'README.md'), 'hello\n');
    git('add', 'README.md');
    git('commit', '-qm', 'initial');

    const root = await h.manager.createThread({ agent: 'pi-a', cwd: repo, title: 'Worktree 校验主线' });
    const worktreesBefore = git('worktree', 'list', '--porcelain');
    const branchesBefore = git('branch', '--list');
    const threadsBefore = h.manager.listThreads().length;

    const badModel = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      worktree: true,
      model: 'stale/removed-model',
    });
    assert.equal(badModel.status, 400);
    assert.equal(git('worktree', 'list', '--porcelain'), worktreesBefore);
    assert.equal(git('branch', '--list'), branchesBefore);
    assert.equal(h.manager.listThreads().length, threadsBefore);

    const badTag = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      worktree: true,
      forkTag: 'x'.repeat(41),
    });
    assert.equal(badTag.status, 400);
    assert.equal(git('worktree', 'list', '--porcelain'), worktreesBefore);
    assert.equal(git('branch', '--list'), branchesBefore);
    assert.equal(h.manager.listThreads().length, threadsBefore);

    const okRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      worktree: true,
      model: 'fake/plain',
    });
    assert.equal(okRes.status, 201);
    const created = await okRes.json();
    assert.equal(created.model, 'fake/plain');
    assert.ok(created.worktree?.root && existsSync(created.worktree.root));
    assert.ok(created.worktree?.branch);
    const worktreeCount = git('worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
    const branchCount = git('branch', '--list').trim().split('\n').filter(Boolean).length;
    assert.equal(worktreeCount, 2, 'main checkout plus exactly one linked worktree');
    assert.equal(branchCount, 2, 'main branch plus exactly one linked fork branch');
    assert.equal(h.manager.listThreads().length, threadsBefore + 1);
  } finally {
    await h.close();
  }
});

test('lightweight fork accepts images (with text or image-only), injects 0-token anchor, and rejects non-image models before creating threads', async () => {
  const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const h = await setup();
  try {
    const root = await h.manager.createThread({ agent: 'pi-a', cwd: h.dir, title: '接力带图主线' });
    await h.manager.startTurn(root.id, { text: '主线先排查接口', fromUser: true });
    await h.idle(root.id);

    // 1. Reject images on a text-only model BEFORE creating any thread.
    const threadsBefore = h.manager.listThreads().length;
    const badRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkKind: 'handoff',
      agent: 'pi-b',
      model: 'fake/plain',
      firstMessage: '看图',
      images: [{ data: PNG_1X1, mimeType: 'image/png' }],
    });
    assert.equal(badRes.status, 400);
    assert.equal(h.manager.listThreads().length, threadsBefore, 'rejected image fork must not leave an orphan thread');

    // 2. Text + image handoff stores the attachment and carries the 0-token anchor.
    const withTextRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkKind: 'handoff',
      agent: 'pi-b',
      firstMessage: '结合这张图继续定位',
      images: [{ data: PNG_1X1, mimeType: 'image/png' }],
    });
    assert.equal(withTextRes.status, 201);
    const withText = await withTextRes.json();
    assert.equal(withText.title, '结合这张图继续定位');
    await h.idle(withText.id);
    const withTextStart = h.store.listEventsOfType(withText.id, 'turn.started')[0];
    assert.ok(withTextStart);
    assert.equal(Array.isArray(withTextStart.data.images) && withTextStart.data.images.length, 1);
    assert.match(String(withTextStart.data.text), /<calli-fork-anchor>/);
    assert.equal(String(withTextStart.data.displayText ?? ''), '结合这张图继续定位');

    // 3. Image-only handoff (empty firstMessage) still injects the 0-token anchor and keeps displayText empty.
    const imageOnlyRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkKind: 'handoff',
      agent: 'pi-b',
      images: [{ data: PNG_1X1, mimeType: 'image/png' }],
    });
    assert.equal(imageOnlyRes.status, 201);
    const imageOnly = await imageOnlyRes.json();
    assert.equal(imageOnly.title, '接力带图主线（继续）');
    await h.idle(imageOnly.id);
    const imageOnlyStart = h.store.listEventsOfType(imageOnly.id, 'turn.started')[0];
    assert.ok(imageOnlyStart);
    assert.equal(Array.isArray(imageOnlyStart.data.images) && imageOnlyStart.data.images.length, 1);
    assert.match(String(imageOnlyStart.data.text), /<calli-fork-anchor>/);
    assert.match(String(imageOnlyStart.data.text), /主线先排查接口/);
    assert.equal(String(imageOnlyStart.data.displayText ?? ''), '');
  } finally {
    await h.close();
  }
});

test('lightweight fork inherits parent external references (even with firstMessage) and authorizes explicit fork references', async () => {
  const h = await setup();
  try {
    const externalB = await h.manager.createThread({ agent: 'pi-a', cwd: h.dir, title: '外部方案B' });
    await h.manager.startTurn(externalB.id, { text: '方案 B 讨论细节', fromUser: true });
    await h.idle(externalB.id);

    const externalC = await h.manager.createThread({ agent: 'pi-a', cwd: h.dir, title: '外部方案C' });
    await h.manager.startTurn(externalC.id, { text: '方案 C 讨论细节', fromUser: true });
    await h.idle(externalC.id);

    const root = await h.manager.createThread({ agent: 'pi-a', cwd: h.dir, title: '主线会话A' });
    const refB = h.manager.references.create({ kind: 'thread', sourceId: externalB.id });
    await h.manager.startTurn(root.id, { text: '参考外部方案B继续', references: [refB.id], fromUser: true });
    await h.idle(root.id);

    // 1. Invalid explicit reference ID is rejected BEFORE creating any orphan thread.
    const countBefore = h.manager.listThreads().length;
    const badRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkKind: 'handoff',
      firstMessage: '带无效引用',
      references: ['non-existent-ref-id'],
    });
    assert.equal(badRes.status, 404);
    assert.equal(h.manager.listThreads().length, countBefore);

    // 2. Handoff WITH firstMessage + explicit refC inherits parent refB AND authorizes refC.
    const refC = h.manager.references.create({ kind: 'thread', sourceId: externalC.id });
    const handoffRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkKind: 'handoff',
      agent: 'pi-b',
      firstMessage: '结合方案 B 和方案 C 给出最终结论',
      references: [refC.id],
    });
    assert.equal(handoffRes.status, 201);
    const child = await handoffRes.json();
    await h.idle(child.id);

    // Both inherited refB and newly attached refC are readable by the child thread.
    const readB = h.manager.references.read(child.id, { id: refB.id, userInputs: true }) as { inputs: Array<{ text: string }> };
    assert.ok(readB.inputs.some((i) => i.text.includes('方案 B 讨论细节')));
    const readC = h.manager.references.read(child.id, { id: refC.id, userInputs: true }) as { inputs: Array<{ text: string }> };
    assert.ok(readC.inputs.some((i) => i.text.includes('方案 C 讨论细节')));

    // The first turn prompt carries BOTH the explicit refC instruction and the inherited refB pointer inside <calli-fork-anchor>.
    const childStart = h.store.listEventsOfType(child.id, 'turn.started')[0];
    const prompt = String(childStart.data.text);
    assert.match(prompt, /<calli-fork-anchor>/);
    assert.match(prompt, new RegExp(`calli references ${refB.id} --user-inputs`));
    assert.match(prompt, new RegExp(`calli references ${refC.id} --user-inputs`));
  } finally {
    await h.close();
  }
});

test('fork validates and applies explicit thinking effort, supports resetting to null, and rejects unsupported values', async () => {
  const h = await setup();
  try {
    const root = await h.manager.createThread({ agent: 'pi-a', cwd: h.dir, title: '思考程度主线', model: 'fake/think', effort: 'high' });
    await h.manager.startTurn(root.id, { text: '主线先聊一下架构', fromUser: true });
    await h.idle(root.id);

    // 1. Explicit effort overrides default when switching agent/model in a handoff fork.
    const highRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkKind: 'handoff',
      agent: 'pi-b',
      model: 'fake/think',
      effort: 'max',
      firstMessage: '用最大思考深度继续',
    });
    assert.equal(highRes.status, 201);
    const highChild = await highRes.json();
    assert.equal(highChild.agent, 'pi-b');
    assert.equal(highChild.model, 'fake/think');
    assert.equal(highChild.effort, 'max');
    await h.idle(highChild.id);

    // 2. Explicit effort: null clears inherited effort even when staying on the same agent and model.
    const resetRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkKind: 'handoff',
      agent: 'pi-a',
      model: 'fake/think',
      effort: null,
    });
    assert.equal(resetRes.status, 201);
    const resetChild = await resetRes.json();
    assert.equal(resetChild.model, 'fake/think');
    assert.equal(resetChild.effort, null);

    // 3. Omitting effort keeps legacy inheritance behavior on the same agent + model.
    const inheritedRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkKind: 'handoff',
      agent: 'pi-a',
      model: 'fake/think',
    });
    assert.equal(inheritedRes.status, 201);
    const inheritedChild = await inheritedRes.json();
    assert.equal(inheritedChild.effort, 'high');

    // 4. Unsupported effort for a model or invalid effort type is rejected before creating any thread.
    const countBefore = h.manager.listThreads().length;
    const plainRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkKind: 'handoff',
      agent: 'pi-b',
      model: 'fake/plain',
      effort: 'high',
    });
    assert.equal(plainRes.status, 400);

    const bogusRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkKind: 'handoff',
      agent: 'pi-b',
      model: 'fake/think',
      effort: 'medium',
    });
    assert.equal(bogusRes.status, 400);

    const badTypeRes = await h.req('POST', `/api/threads/${root.id}/fork`, {
      grouped: true,
      lightweight: true,
      forkKind: 'handoff',
      agent: 'pi-b',
      model: 'fake/think',
      effort: 42,
    });
    assert.equal(badTypeRes.status, 400);
    assert.equal(h.manager.listThreads().length, countBefore);
  } finally {
    await h.close();
  }
});
