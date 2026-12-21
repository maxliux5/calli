import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { AgyAdapter, cloneAgySession, parseAgyInlineError } from '../src/adapters/agy.js';
import type { EmittedEvent } from '../src/events.js';
import type { AgentSession, TurnHooks } from '../src/adapters/types.js';
const fixture = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));

test('agy ACP: settings and compact stay in one process, queries do not enter the conversation, old IDs resume', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-acp-'));
  const log = join(cwd, 'rpc.jsonl');
  const adapter = new AgyAdapter([process.execPath, fixture], { FAKE_AGY_RPC_LOG: log });
  const events: EmittedEvent[] = [];
  let approvals = 0;
  const hooks: TurnHooks = { emit: e => events.push(e), requestApproval: async () => { approvals++; return { optionId: 'allow' }; } };
  const s = await adapter.start({ cwd, resumeId: 'old-conversation', model: 'fast', effort: 'low' });
  const prompt = (text: string) => s.prompt({ text, images: [] }, hooks);
  try {
    assert.equal(adapter.capabilities.compact, true);
    await prompt('hello');
    await s.setModel!('big-thinking');
    await s.setEffort!('high');
    await s.setPermissionMode!('ask');
    await prompt('run a command');
    assert.equal(approvals, 1);
    await s.setPermissionMode!('full_access');
    await prompt('run a command');
    assert.equal(approvals, 1, 'full access grants the offered allow option without asking again');
    await s.setWorkMode!('plan');
    await prompt('plan-draft');
    assert.ok(events.some(e => e.type === 'plan.completed'));
    await s.setWorkMode!('execute');
    await prompt('/usage');
    events.length = 0;
    await prompt('/compact');
    assert.deepEqual(events.map(e => e.type), ['tool.start', 'usage.updated', 'tool.end']);
    assert.equal(events[2].data.status, 'completed');
    assert.equal(events[1].data.used, 250);
    events.length = 0;
    await prompt('usage-drop');
    assert.ok(!events.some(e => e.type === 'context.compaction'), 'a decline is not an automatic compaction signal');
    events.length = 0;
    assert.equal((await prompt('/compact fail')).stopReason, 'error');
    assert.equal(events.at(-1)?.data.status, 'failed');
    events.length = 0;
    const pending = prompt('/compact slow');
    await s.waitForSubmission!();
    await s.cancel();
    assert.equal((await pending).stopReason, 'cancelled');
    assert.equal(events.at(-1)?.data.status, 'failed');
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(new Set(calls.map(c => c.pid)).size, 1);
    assert.ok(calls.some(c => c.method === 'session/resume' && c.params.sessionId === 'old-conversation'));
    assert.ok(!calls.some(c => c.method === 'session/new'));
    assert.ok(!calls.some(c => c.method === 'session/prompt' && c.params.prompt.some((p: any) => p.text === '/usage')));
    assert.deepEqual(calls.filter(c => c.method === 'session/set_config_option').map(c => [c.params.configId, c.params.value]),
      [['model', 'fast'], ['thought_level', 'low'], ['model', 'big-thinking'], ['thought_level', 'high']]);
  } finally { await s.close(); rmSync(cwd, { recursive: true, force: true }); }
});

test('agy ACP: autonomous background turns without cost settle once quiet, but never while a tool is running', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-bg-'));
  const adapter = new AgyAdapter([process.execPath, fixture], { CALLI_ACP_BACKGROUND_IDLE_MS: '60' });
  const events: EmittedEvent[] = [];
  const bgEvents: EmittedEvent[] = [];
  const started: string[] = [];
  const finished: Array<{ id: string; stopReason: string }> = [];
  const hooks: TurnHooks = { emit: e => events.push(e), requestApproval: async () => ({ optionId: 'allow' }) };
  const waitFor = async (check: () => boolean, timeout = 3000) => {
    const end = Date.now() + timeout;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting for background turn');
      await new Promise(r => setTimeout(r, 15));
    }
  };
  const s = await adapter.start({ cwd });
  s.setSessionHooks?.({
    turnStarted: (id) => {
      started.push(id);
      return { emit: e => bgEvents.push(e), requestApproval: async () => ({ optionId: 'allow' }) };
    },
    turnFinished: (id, result) => { finished.push({ id, stopReason: result.stopReason }); },
  });
  try {
    // 1. Stray uncosted agent_message_chunk (e.g. quota warning) settles instead of hanging forever.
    const r1 = await s.prompt({ text: 'background-notice', images: [] }, hooks);
    assert.equal(r1.stopReason, 'end_turn');
    await waitFor(() => finished.length === 1);
    assert.equal(started.length, 1);
    assert.equal(finished[0].stopReason, 'end_turn');
    assert.ok(bgEvents.some(e => e.type === 'message.delta' && String(e.data.text).includes('quota reached')));

    // 2. A background tool lasting longer than backgroundIdleMs (120ms > 60ms) stays open until done.
    bgEvents.length = 0;
    const r2 = await s.prompt({ text: 'background-tool', images: [] }, hooks);
    assert.equal(r2.stopReason, 'end_turn');
    await waitFor(() => bgEvents.some(e => e.type === 'tool.start'));
    await new Promise(r => setTimeout(r, 85));
    assert.equal(finished.length, 1, 'must not finish while background tool is still in_progress');
    await waitFor(() => finished.length === 2);
    assert.equal(finished[1].stopReason, 'end_turn');
    assert.ok(bgEvents.some(e => e.type === 'tool.end' && e.data.status === 'completed'));
    assert.ok(bgEvents.some(e => e.type === 'message.delta' && e.data.text === 'background work done'));
  } finally {
    await s.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('agy fork: clones SQLite DB (WAL + protobuf BLOB UUIDs), brain and annotations, and rejects per-turn fork', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-fork-'));
  const agyHome = join(root, 'agy-home');
  const srcId = '11111111-2222-4333-8444-555555555555';
  const srcTraj = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  try {
    mkdirSync(join(agyHome, 'conversations'), { recursive: true });
    mkdirSync(join(agyHome, 'brain', srcId, 'scratch'), { recursive: true });
    mkdirSync(join(agyHome, 'annotations'), { recursive: true });
    writeFileSync(join(agyHome, 'brain', srcId, 'scratch', 'note.txt'), 'kept');
    writeFileSync(join(agyHome, 'annotations', `${srcId}.pbtxt`), 'title:"Original"\n');

    const srcDbPath = join(agyHome, 'conversations', `${srcId}.db`);
    const db = new DatabaseSync(srcDbPath);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER)');
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, step_payload BLOB)');
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)').run(srcTraj, srcId);
    const metaBlob = Buffer.concat([Buffer.from([0x0a, 0x24]), Buffer.from(srcId, 'utf8'), Buffer.from([0x12, 0x24]), Buffer.from(srcTraj, 'utf8')]);
    const payloadBlob = Buffer.from(`prefix-${srcId}-mid-${srcTraj}-suffix`, 'utf8');
    db.prepare('INSERT INTO steps VALUES (0, ?, ?)').run(metaBlob, payloadBlob);
    // Keep WAL active without closing before snapshot to verify VACUUM INTO sees WAL writes.
    const adapter = new AgyAdapter([process.execPath, fixture], { CALLI_AGY_HOME: agyHome });
    assert.equal(adapter.capabilities.fork, true);
    assert.equal(adapter.capabilities.forkInto, true);
    assert.equal(adapter.capabilities.forkAt, false);

    const copyId = await adapter.forkSession(srcId, root);
    db.close();
    assert.notEqual(copyId, srcId);
    assert.match(copyId, /^[0-9a-f-]{36}$/i);
    assert.equal(readFileSync(join(agyHome, 'brain', copyId, 'scratch', 'note.txt'), 'utf8'), 'kept');
    assert.equal(readFileSync(join(agyHome, 'annotations', `${copyId}.pbtxt`), 'utf8'), 'title:"Original"\n');

    const copyDb = new DatabaseSync(join(agyHome, 'conversations', `${copyId}.db`), { readOnly: true });
    try {
      const meta = copyDb.prepare('SELECT trajectory_id, cascade_id FROM trajectory_meta').get() as { trajectory_id: string; cascade_id: string };
      assert.equal(meta.cascade_id, copyId);
      assert.notEqual(meta.trajectory_id, srcTraj);
      assert.match(meta.trajectory_id, /^[0-9a-f-]{36}$/i);
      const step = copyDb.prepare('SELECT metadata, step_payload FROM steps WHERE idx = 0').get() as { metadata: Uint8Array; step_payload: Uint8Array };
      const copyMetaBuf = Buffer.from(step.metadata);
      assert.equal(copyMetaBuf.length, metaBlob.length, 'protobuf BLOB byte length must stay identical');
      assert.ok(copyMetaBuf.includes(Buffer.from(copyId, 'utf8')));
      assert.ok(copyMetaBuf.includes(Buffer.from(meta.trajectory_id, 'utf8')));
      assert.ok(!copyMetaBuf.includes(Buffer.from(srcId, 'utf8')));
      const copyPayloadStr = Buffer.from(step.step_payload).toString('utf8');
      assert.equal(copyPayloadStr, `prefix-${copyId}-mid-${meta.trajectory_id}-suffix`);
    } finally { copyDb.close(); }

    // Source DB remains untouched.
    const srcCheck = new DatabaseSync(srcDbPath, { readOnly: true });
    try {
      const orig = srcCheck.prepare('SELECT cascade_id FROM trajectory_meta').get() as { cascade_id: string };
      assert.equal(orig.cascade_id, srcId);
    } finally { srcCheck.close(); }

    await assert.rejects(adapter.forkSession(srcId, root, 'some-turn'), /only copy a whole conversation/);
    await assert.rejects(cloneAgySession(agyHome, 'missing-session', 'target-session'), /was not found/);
    assert.equal(existsSync(join(agyHome, 'conversations', 'target-session.db')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('agy full_access auto-approves permission prompts in both foreground and autonomous background turns, while auto_edit asks', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-bg-approval-'));
  const adapter = new AgyAdapter([process.execPath, fixture], { CALLI_ACP_BACKGROUND_IDLE_MS: '60' });
  const bgEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
  const bgApprovals: string[] = [];
  const finished: Array<{ id: string; stopReason: string }> = [];
  const s = await adapter.start({ cwd, permissionMode: 'full_access' });
  try {
    s.setSessionHooks({
      turnStarted: () => ({
        emit: ev => { bgEvents.push(ev as { type: string; data: Record<string, unknown> }); },
        requestApproval: async req => { bgApprovals.push(req.title); return { optionId: 'reject' }; },
      }),
      turnFinished: (id, res) => { finished.push({ id, stopReason: res.stopReason }); },
    });

    const r1 = await s.prompt(
      { text: 'background-approval', images: [] },
      { emit: () => {}, requestApproval: async () => { throw new Error('should not ask user in full_access'); } },
    );
    assert.equal(r1.stopReason, 'end_turn');
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const check = () => {
        if (finished.length === 1) return resolve();
        if (Date.now() > deadline) return reject(new Error('timed out waiting for background approval turn'));
        setTimeout(check, 25);
      };
      check();
    });
    assert.deepEqual(bgApprovals, [], 'full_access must auto-approve background permission requests without prompting');
    assert.ok(bgEvents.some(e => e.type === 'message.delta' && e.data.text === 'background approved'));

    // Switching down to auto_edit forwards permission requests to the caller's approval hook.
    await s.setPermissionMode!('auto_edit');
    let asked = 0;
    const r2 = await s.prompt(
      { text: 'run a command', images: [] },
      { emit: () => {}, requestApproval: async () => { asked++; return { optionId: 'allow' }; } },
    );
    assert.equal(r2.stopReason, 'end_turn');
    assert.equal(asked, 1, 'auto_edit still asks for approval');
  } finally {
    await s.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('agy models() deduplicates concurrent calls and serves expired cache immediately (stale-while-revalidate)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-swr-'));
  const script = join(dir, 'slow-agy.mjs');
  const countFile = join(dir, 'calls.txt');
  writeFileSync(script, [
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(countFile)}, 'x\\n');`,
    "setTimeout(() => { process.stdout.write('gemini-2.5-pro\\tGemini 2.5 Pro\\n'); }, 150);",
  ].join('\n'));
  try {
    const adapter = new AgyAdapter([process.execPath, script]);
    // Concurrent cold calls share a single subprocess.
    const [a, b] = await Promise.all([adapter.models(), adapter.models()]);
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
    assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').length, 1);

    // Expire the cache timestamp and verify the next call returns immediately without waiting 150ms.
    (adapter as unknown as { modelCache: { at: number; models: unknown[] } }).modelCache.at = 0;
    const t0 = Date.now();
    const stale = await adapter.models();
    const elapsed = Date.now() - t0;
    assert.equal(stale.length, 1);
    assert.ok(elapsed < 80, `expired cache should return immediately, took ${elapsed}ms`);

    // Background refresh eventually invokes the CLI a second time.
    await new Promise(r => setTimeout(r, 260));
    assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agy ACP: multi-step background loops stay in one turn across thinking/tool pauses, while silent work still settles on fallback', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-bg-multi-'));
  const adapter = new AgyAdapter([process.execPath, fixture], {
    CALLI_ACP_BACKGROUND_IDLE_MS: '50',
    CALLI_ACP_BACKGROUND_WORK_IDLE_MS: '260',
  });
  const bgEvents: EmittedEvent[] = [];
  const started: string[] = [];
  const finished: Array<{ id: string; stopReason: string; error?: string }> = [];
  const hooks: TurnHooks = { emit: () => {}, requestApproval: async () => ({ optionId: 'allow' }) };
  const waitFor = async (check: () => boolean, timeout = 3000) => {
    const end = Date.now() + timeout;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting for background turn');
      await new Promise(r => setTimeout(r, 15));
    }
  };
  const s = await adapter.start({ cwd });
  s.setSessionHooks?.({
    turnStarted: (id) => {
      started.push(id);
      return { emit: e => bgEvents.push(e), requestApproval: async () => ({ optionId: 'allow' }) };
    },
    turnFinished: (id, result) => { finished.push({ id, stopReason: result.stopReason, error: result.error }); },
  });
  try {
    // 1. Thought -> pause (>50ms) -> tool -> pause (>50ms) -> thought -> pause (>50ms) -> tool -> pause -> reply
    //    must stay a single background turn and settle quickly once the reply arrives.
    const r1 = await s.prompt({ text: 'background-multistep', images: [] }, hooks);
    assert.equal(r1.stopReason, 'end_turn');
    await waitFor(() => finished.length === 1);
    assert.equal(started.length, 1, 'multi-step background loop must not split into separate background turns');
    assert.equal(finished[0].stopReason, 'end_turn');
    assert.equal(bgEvents.filter(e => e.type === 'reasoning.delta').length, 2);
    assert.equal(bgEvents.filter(e => e.type === 'tool.start').length, 2);
    assert.equal(bgEvents.filter(e => e.type === 'tool.end').length, 2);
    assert.ok(bgEvents.some(e => e.type === 'message.delta' && e.data.text === 'multistep finished'));

    // 2. Background work that goes silent without speaking still settles on the work fallback timeout.
    bgEvents.length = 0;
    const r2 = await s.prompt({ text: 'background-silent-work', images: [] }, hooks);
    assert.equal(r2.stopReason, 'end_turn');
    await waitFor(() => bgEvents.some(e => e.type === 'tool.end'));
    await new Promise(r => setTimeout(r, 90));
    assert.equal(finished.length, 1, 'mid-loop silence must wait for the work settle window, not the short reply window');
    await waitFor(() => finished.length === 2);
    assert.equal(started.length, 2);
    assert.equal(finished[1].stopReason, 'end_turn');
  } finally {
    await s.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('agy ACP: a schedule-only wait is recognizable through real updates and cancellation clears it', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-schedule-wait-'));
  const adapter = new AgyAdapter([process.execPath, fixture], { FAKE_AGY_SCHEDULE_WAIT: '1' });
  const s = await adapter.start({ cwd });
  try {
    const pending = s.prompt(
      { text: 'schedule-wait', images: [] },
      { emit: () => {}, requestApproval: async () => ({ optionId: 'allow' }) },
    );
    const deadline = Date.now() + 5000;
    while (s.isWaitingOnlyOnSchedule?.() !== true) {
      if (Date.now() > deadline) throw new Error('schedule tool never became the only active tool');
      await new Promise(r => setTimeout(r, 15));
    }
    await s.cancel();
    assert.equal((await pending).stopReason, 'cancelled');
    assert.equal(s.isWaitingOnlyOnSchedule?.(), false);
  } finally {
    await s.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('agy ACP: trailing inline executor/provider error chunks surface as turn errors without mangling normal prose', async () => {
  assert.equal(
    parseAgyInlineError('\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n'),
    'NOT_FOUND (code 404): Requested entity was not found.',
  );
  assert.equal(
    parseAgyInlineError('\n⚠ agent executor error: generating and executing: stream reading error: tls: bad record\n'),
    'agent executor error: generating and executing: stream reading error: tls: bad record',
  );
  assert.equal(parseAgyInlineError('⚠ Individual quota reached.'), null);
  assert.equal(parseAgyInlineError('### 1. `⚠ NOT_FOUND (code 404): Requested entity was not found.`\n'), null);
  assert.equal(parseAgyInlineError('\n⚠️ **工作区提醒**：这是正常正文\n'), null);

  const cwd = mkdtempSync(join(tmpdir(), 'agy-inline-err-'));
  const adapter = new AgyAdapter([process.execPath, fixture], {
    CALLI_ACP_BACKGROUND_IDLE_MS: '50',
    CALLI_ACP_BACKGROUND_WORK_IDLE_MS: '400',
  });
  const events: EmittedEvent[] = [];
  const bgEvents: EmittedEvent[] = [];
  const finished: Array<{ id: string; stopReason: string; error?: string }> = [];
  const hooks: TurnHooks = { emit: e => events.push(e), requestApproval: async () => ({ optionId: 'allow' }) };
  const s = await adapter.start({ cwd });
  s.setSessionHooks?.({
    turnStarted: () => ({ emit: e => bgEvents.push(e), requestApproval: async () => ({ optionId: 'allow' }) }),
    turnFinished: (id, result) => { finished.push({ id, stopReason: result.stopReason, error: result.error }); },
  });
  try {
    // 1. Foreground turn ending with a framed 404 chunk becomes stopReason: 'error' without emitting raw warning text.
    const r1 = await s.prompt({ text: 'inline-error-404', images: [] }, hooks);
    assert.equal(r1.stopReason, 'error');
    assert.equal(r1.error, 'NOT_FOUND (code 404): Requested entity was not found.');
    assert.ok(events.some(e => e.type === 'message.delta' && e.data.text === 'progress before error'));
    assert.ok(!events.some(e => e.type === 'message.delta' && String(e.data.text).includes('NOT_FOUND')));

    // 2. Same text followed by more prose is flushed intact and ends normally (zero false positives).
    events.length = 0;
    const r2 = await s.prompt({ text: 'inline-error-mid-prose', images: [] }, hooks);
    assert.equal(r2.stopReason, 'end_turn');
    assert.equal(
      events.filter(e => e.type === 'message.delta').map(e => String(e.data.text)).join(''),
      '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\nThe line above is a quoted example.',
    );

    // 3. Background turn ending with an inline executor error settles quickly and surfaces as stopReason: 'error'.
    const r3 = await s.prompt({ text: 'background-inline-error', images: [] }, hooks);
    assert.equal(r3.stopReason, 'end_turn');
    const deadline = Date.now() + 2000;
    while (finished.length < 1) {
      if (Date.now() > deadline) throw new Error('timed out waiting for background inline error');
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(finished[0].stopReason, 'error');
    assert.equal(finished[0].error, 'agent executor error: generating and executing: stream reading error: tls: bad record');
    assert.ok(!bgEvents.some(e => e.type === 'message.delta' && String(e.data.text).includes('agent executor error')));
  } finally {
    await s.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

type SilentFinishSession = AgentSession & {
  requestSilentFinish?(): void;
  cancelSilentFinish?(): void;
};

test('agy silent finish: adversarial tail errors disappear only after the automatic cancel; manual cancel stays cancelled', { timeout: 20_000 }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-silent-tail-'));
  const rpcLog = join(cwd, 'rpc.jsonl');
  const adapter = new AgyAdapter([process.execPath, fixture], { FAKE_AGY_RPC_LOG: rpcLog });
  const session = await adapter.start({ cwd }) as SilentFinishSession;
  const requestApproval = async () => ({ optionId: 'allow' as const });
  const run = async (arm: 'silent' | 'manual' | null) => {
    let announce!: () => void;
    const seen = new Promise<void>(resolve => { announce = resolve; });
    const events: EmittedEvent[] = [];
    const pending = session.prompt({ text: 'SILENT_FINISH_TAIL_ERROR', images: [] }, {
      emit: ev => {
        events.push(ev);
        if (ev.type === 'tool.start' && ev.data.id === 'sf-finish') announce();
      },
      requestApproval,
    });
    await seen;
    if (arm === 'silent') session.requestSilentFinish?.();
    if (arm === 'manual') {
      session.requestSilentFinish?.();
      await session.cancel();
    }
    return { result: await pending, events };
  };
  try {
    // Without the short-circuit the fake really emits a framed API error after the finish tool.
    const baseline = await run(null);
    assert.equal(baseline.result.stopReason, 'error');
    assert.match(baseline.result.error ?? '', /UNAVAILABLE \(code 503\)/);

    const auto = await run('silent');
    assert.equal(auto.result.stopReason, 'end_turn');
    assert.equal((auto.result as { silentFinish?: boolean }).silentFinish, true);
    assert.ok(!auto.events.some(ev => ev.type === 'message.delta' && String(ev.data.text).includes('UNAVAILABLE')),
      'the cancelled error chunk is held back');

    const manual = await run('manual');
    assert.equal(manual.result.stopReason, 'cancelled', 'a real user stop after arming is not absorbed');

    const calls = readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const silentCancels = calls.filter(call => call.method === 'session/cancel' && call.params?._meta?.path === 'silent_finish');
    assert.equal(silentCancels.length, 1);
    assert.equal(calls.filter(call => call.method === 'session/cancel').length, 2);
  } finally {
    await session.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('agy silent finish: waits for a parallel sibling tool before cancelling', { timeout: 20_000 }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-silent-sibling-'));
  const rpcLog = join(cwd, 'rpc.jsonl');
  const adapter = new AgyAdapter([process.execPath, fixture], { FAKE_AGY_RPC_LOG: rpcLog });
  const session = await adapter.start({ cwd }) as SilentFinishSession;
  try {
    let announce!: () => void;
    const seen = new Promise<void>(resolve => { announce = resolve; });
    const pending = session.prompt({ text: 'SILENT_FINISH_SIBLING', images: [] }, {
      emit: ev => { if (ev.type === 'tool.start' && ev.data.id === 'sf-finish') announce(); },
      requestApproval: async () => ({ optionId: 'allow' }),
    });
    await seen;
    session.requestSilentFinish?.();
    const result = await pending;
    // The fixture rejects an early cancel with "sibling tool still running", which would surface
    // as stopReason: 'error' instead of this normal silent end.
    assert.equal(result.stopReason, 'end_turn');
    assert.equal((result as { silentFinish?: boolean }).silentFinish, true);

    // A later visible finish disarms the pending cancel, so the normal tail still runs.
    let announcePromoted!: () => void;
    const promotedSeen = new Promise<void>(resolve => { announcePromoted = resolve; });
    const promotedPending = session.prompt({ text: 'SILENT_FINISH_SIBLING', images: [] }, {
      emit: ev => { if (ev.type === 'tool.start' && ev.data.id === 'sf-finish') announcePromoted(); },
      requestApproval: async () => ({ optionId: 'allow' }),
    });
    await promotedSeen;
    session.requestSilentFinish?.();
    session.cancelSilentFinish?.();
    const promoted = await promotedPending;
    assert.equal(promoted.stopReason, 'end_turn');
    assert.equal((promoted as { silentFinish?: boolean }).silentFinish, undefined);

    const calls = readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.equal(calls.filter(call => call.method === 'session/cancel' && call.params?._meta?.path === 'silent_finish').length, 1);
  } finally {
    await session.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('agy silent finish: an unresolved approval blocks the cancel until it is answered', { timeout: 20_000 }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-silent-approval-'));
  const adapter = new AgyAdapter([process.execPath, fixture]);
  const session = await adapter.start({ cwd, permissionMode: 'ask' }) as SilentFinishSession;
  let releaseApproval!: (decision: { optionId: string }) => void;
  let announceApproval!: () => void;
  const approvalAsked = new Promise<void>(resolve => { announceApproval = resolve; });
  try {
    let announceFinish!: () => void;
    const finishSeen = new Promise<void>(resolve => { announceFinish = resolve; });
    let settled = false;
    const pending = session.prompt({ text: 'SILENT_FINISH_APPROVAL', images: [] }, {
      emit: ev => { if (ev.type === 'tool.start' && ev.data.id === 'sf-finish') announceFinish(); },
      requestApproval: () => {
        announceApproval();
        return new Promise(resolve => { releaseApproval = resolve; });
      },
    });
    void pending.then(() => { settled = true; });
    await finishSeen;
    await approvalAsked;
    session.requestSilentFinish?.();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(settled, false, 'must not cancel while the approval card is unresolved');
    releaseApproval({ optionId: 'allow' });
    const result = await pending;
    assert.equal(result.stopReason, 'end_turn');
    assert.equal((result as { silentFinish?: boolean }).silentFinish, true);
  } finally {
    releaseApproval?.({ optionId: 'reject' });
    await session.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
