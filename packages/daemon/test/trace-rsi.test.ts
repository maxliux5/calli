import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.js';
import { createHttpServer } from '../src/http.js';
import type { ThreadManager } from '../src/threads.js';
import type { EventType } from '../src/events.js';
import {
  TRACE_RSI_MAX_REPORTS,
  TRACE_RSI_SETTINGS_KEY,
  readTraceRsiState,
  runAndSaveTraceRsi,
  sanitizeTraceText,
  scanTraceRsi,
} from '../src/trace-rsi.js';

const execFileAsync = promisify(execFile);
const CALLI_BIN = fileURLToPath(new URL('../bin/calli', import.meta.url));
const NOW_MS = Date.parse('2026-12-21T16:00:00.000Z');
const ago = (minutes: number): string => new Date(NOW_MS - minutes * 60_000).toISOString();

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'calli-trace-rsi-'));
  const store = new Store(dir);
  return {
    dir,
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function addThread(store: Store, id: string, options: {
  agent?: string;
  model?: string | null;
  title?: string;
  createdAt?: string;
} = {}): void {
  store.createThread({
    id,
    agent: options.agent ?? 'claude',
    cwd: join(tmpdir(), 'calli-trace-rsi'),
    title: options.title ?? id,
    permissionMode: 'auto_edit',
    model: options.model ?? null,
    effort: null,
  });
  store.db.prepare('UPDATE threads SET created_at = ? WHERE id = ?')
    .run(options.createdAt ?? ago(60 * 24 * 14), id);
}

function addRawEvent(
  store: Store,
  threadId: string,
  turnId: string | null,
  type: EventType | string,
  data: Record<string, unknown>,
  ts: string,
): number {
  const event = store.appendEvent(threadId, turnId, type as EventType, data);
  store.db.prepare('UPDATE events SET ts = ? WHERE thread_id = ? AND seq = ?')
    .run(ts, threadId, event.seq);
  return event.seq;
}

test('empty window produces zero findings and honest markdown message', () => {
  const f = fixture();
  try {
    addThread(f.store, 't-empty');
    addRawEvent(f.store, 't-empty', 'u1', 'turn.started', { text: 'hello' }, ago(30));
    addRawEvent(f.store, 't-empty', 'u1', 'turn.done', { stopReason: 'end_turn' }, ago(29));

    const report = scanTraceRsi(f.store, { hours: 24, now: NOW_MS });
    assert.equal(report.findings.length, 0);
    assert.equal(report.softfailObserved, false);
    assert.equal(report.stats.turnsStarted, 1);
    assert.equal(report.stats.turnErrors, 0);
    assert.match(report.markdown, /窗口内未发现异常信号/);
    assert.doesNotMatch(report.markdown, /异常信号聚类与改进提案草稿/);
  } finally {
    f.cleanup();
  }
});

test('clusters all 6 bad signal classes from real SQLite events with threadId:seq citations', () => {
  const f = fixture();
  try {
    addThread(f.store, 'th-err-1', { agent: 'claude', model: 'sonnet-4', title: 'Error Thread 1' });
    addThread(f.store, 'th-err-2', { agent: 'codex', model: 'gpt-5', title: 'Error Thread 2' });
    addThread(f.store, 'th-int', { agent: 'pi', model: 'gemini', title: 'Friction Chat' });

    // 1. turn_error cluster (normalized across UUIDs, paths, ports; 4 hits across 2 threads -> capped at 3 samples)
    const errRefs: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const seq = addRawEvent(f.store, 'th-err-1', `e${i}`, 'turn.error', {
        code: 'timeout',
        message: `request timed out at /var/log/job-${i}/run.log for 123e4567-e89b-12d3-a456-42661417400${i} port :808${i}`,
      }, ago(120 - i * 5));
      errRefs.push(`th-err-1:${seq}`);
    }
    addRawEvent(f.store, 'th-err-2', 'e3', 'turn.error', {
      code: 'timeout',
      message: 'request timed out at /tmp/other/a/run.log for 123e4567-e89b-12d3-a456-426614174099 port :9001',
    }, ago(90));

    // 2. approval_friction: long wait resolved (>=15m), pending (>=15m), rejected, plus ignored auto/readonly/short
    const longSeq = addRawEvent(f.store, 'th-err-1', 'a-long', 'approval.request', {
      approvalId: 'ap-long',
      title: 'deploy prod',
      toolCall: { rawInput: { command: 'bash scripts/deploy.sh' } },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
    }, ago(80));
    addRawEvent(f.store, 'th-err-1', 'a-long', 'approval.resolved', {
      approvalId: 'ap-long',
      decision: { optionId: 'allow' },
    }, ago(60)); // 20m wait

    addRawEvent(f.store, 'th-err-2', 'a-pend', 'approval.request', {
      approvalId: 'ap-pend',
      title: 'deploy prod',
      toolCall: { rawInput: { command: 'bash scripts/deploy.sh' } },
      options: [{ optionId: 'allow', kind: 'allow_once' }],
    }, ago(40)); // unresolved 40m

    const rejSeq = addRawEvent(f.store, 'th-err-1', 'a-rej', 'approval.request', {
      approvalId: 'ap-rej',
      title: 'rm dangerous',
      toolCall: { rawInput: { command: 'rm -rf /data/app/build' } },
      options: [{ optionId: 'opt_no', kind: 'reject_once' }],
    }, ago(30));
    addRawEvent(f.store, 'th-err-1', 'a-rej', 'approval.resolved', {
      approvalId: 'ap-rej',
      decision: { optionId: 'opt_no' },
    }, ago(29));

    // Ignored: short wait approved, autoResolved, readonly_gate
    addRawEvent(f.store, 'th-err-1', 'a-ok', 'approval.request', {
      approvalId: 'ap-ok',
      title: 'short ok',
      toolCall: { rawInput: { command: 'echo hi' } },
    }, ago(10));
    addRawEvent(f.store, 'th-err-1', 'a-ok', 'approval.resolved', {
      approvalId: 'ap-ok',
      decision: { optionId: 'allow_once' },
    }, ago(9));
    addRawEvent(f.store, 'th-err-1', 'a-auto', 'approval.request', {
      approvalId: 'ap-auto',
      title: 'git status',
      autoResolved: true,
    }, ago(50));
    addRawEvent(f.store, 'th-err-1', 'a-gate', 'approval.request', {
      approvalId: 'ap-gate',
      title: 'cat file',
    }, ago(50));
    addRawEvent(f.store, 'th-err-1', 'a-gate', 'approval.resolved', {
      approvalId: 'ap-gate',
      decision: { optionId: 'reject' },
      answeredBy: { kind: 'readonly_gate' },
    }, ago(49));

    // 3. compact_anomaly: autoCompact timeout + circuitOpen + failed context.compaction
    addRawEvent(f.store, 'th-err-1', 'c1', 'turn.done', {
      autoCompact: true,
      autoCompactOutcome: 'timeout',
      outcome: 'timeout',
      reasonCode: 'compact_timeout',
      ineffectiveStreak: 1,
      circuitOpen: false,
    }, ago(70));
    addRawEvent(f.store, 'th-err-1', 'c2', 'turn.done', {
      autoCompact: true,
      autoCompactOutcome: 'completed',
      outcome: 'completed',
      reasonCode: 'compaction_loop_detected',
      ineffectiveStreak: 2,
      circuitOpen: true,
    }, ago(55));
    addRawEvent(f.store, 'th-err-2', 'c3', 'context.compaction', {
      automatic: true,
      status: 'failed',
      error: 'compactor crashed',
    }, ago(45));

    // 4. resilience_churn: turn.retry and turn.failover
    addRawEvent(f.store, 'th-err-1', null, 'turn.retry', { attempt: 1, max: 2 }, ago(52));
    addRawEvent(f.store, 'th-err-1', null, 'turn.retry', { attempt: 2, max: 2 }, ago(51));
    addRawEvent(f.store, 'th-err-1', null, 'turn.failover', {
      failedTurnId: 'e1',
      target: { agent: 'codex', model: 'gpt-5' },
      forkedThreadId: 'th-err-2',
    }, ago(50));

    // 5. softfail: synthetic softfail event (no hard dependency on external branch)
    const sfSeq = addRawEvent(f.store, 'th-err-2', 'sf1', 'turn.softfail', {
      reason: 'zero_progress_loop',
      message: 'same tool args repeated 4 times',
    }, ago(35));

    // 6. user_interrupts: 3 cancels within 10 minutes (with duplicate done+interrupted on turn u2)
    addRawEvent(f.store, 'th-int', 'u1', 'turn.started', { text: 'fix bug' }, ago(20));
    addRawEvent(f.store, 'th-int', 'u1', 'turn.interrupted', { code: 'interrupted' }, ago(19));
    addRawEvent(f.store, 'th-int', 'u2', 'turn.started', { text: 'fix bug properly' }, ago(16));
    addRawEvent(f.store, 'th-int', 'u2', 'turn.interrupted', { code: 'interrupted' }, ago(15));
    addRawEvent(f.store, 'th-int', 'u2', 'turn.done', { stopReason: 'cancelled' }, ago(15));
    addRawEvent(f.store, 'th-int', 'u3', 'turn.started', { text: 'just run tests' }, ago(13));
    addRawEvent(f.store, 'th-int', 'u3', 'turn.error', { code: 'cancelled', message: 'cancelled by user' }, ago(12));

    // Non-burst thread: only 2 cancels in 10 minutes -> must NOT trigger user_interrupts
    addRawEvent(f.store, 'th-err-2', 'nb1', 'turn.done', { stopReason: 'cancelled' }, ago(18));
    addRawEvent(f.store, 'th-err-2', 'nb2', 'turn.done', { stopReason: 'cancelled' }, ago(17));

    const report = scanTraceRsi(f.store, { hours: 24, now: NOW_MS });

    assert.equal(report.softfailObserved, true);
    assert.ok(report.bySignal.turn_error >= 1, 'turn_error clustered');
    assert.ok(report.bySignal.approval_friction >= 2, 'approval_friction clusters deploy + rm');
    assert.ok(report.bySignal.compact_anomaly >= 2, 'compact_anomaly clusters timeout + circuit + native fail');
    assert.equal(report.bySignal.resilience_churn, 1, 'resilience_churn grouped by agent/model');
    assert.equal(report.bySignal.softfail, 1, 'softfail clustered');
    assert.equal(report.bySignal.user_interrupts, 1, 'only th-int crosses >=3 interrupts in 10m');

    const errFinding = report.findings.find((item) => item.signal === 'turn_error' && item.meta?.code === 'timeout');
    assert.ok(errFinding);
    assert.equal(errFinding.count, 4);
    assert.equal(errFinding.affectedThreads, 2);
    assert.equal(errFinding.samples.length, 3, 'samples capped at 3');
    assert.deepEqual(errFinding.samples.map((s) => s.ref), errRefs);

    const deployFinding = report.findings.find((item) => item.signal === 'approval_friction' && item.pattern.includes('deploy.sh'));
    assert.ok(deployFinding);
    assert.equal(deployFinding.count, 2);
    assert.equal(deployFinding.meta?.longWaitCount, 1);
    assert.equal(deployFinding.meta?.pendingCount, 1);
    assert.equal(deployFinding.severity, 'high');
    assert.ok(deployFinding.samples.some((s) => s.ref === `th-err-1:${longSeq}`));

    const rmFinding = report.findings.find((item) => item.signal === 'approval_friction' && item.pattern.includes('rm -rf'));
    assert.ok(rmFinding);
    assert.equal(rmFinding.meta?.rejectedCount, 1);
    assert.ok(rmFinding.samples.some((s) => s.ref === `th-err-1:${rejSeq}`));

    const circuitFinding = report.findings.find((item) => item.signal === 'compact_anomaly' && item.meta?.circuitOpen === true);
    assert.ok(circuitFinding);
    assert.equal(circuitFinding.severity, 'high');

    const churnFinding = report.findings.find((item) => item.signal === 'resilience_churn');
    assert.ok(churnFinding);
    assert.equal(churnFinding.pattern, 'claude/sonnet-4');
    assert.equal(churnFinding.meta?.retryCount, 2);
    assert.equal(churnFinding.meta?.failoverCount, 1);
    assert.equal(churnFinding.severity, 'high');

    const sfFinding = report.findings.find((item) => item.signal === 'softfail');
    assert.ok(sfFinding);
    assert.equal(sfFinding.samples[0]?.ref, `th-err-2:${sfSeq}`);

    const intFinding = report.findings.find((item) => item.signal === 'user_interrupts');
    assert.ok(intFinding);
    assert.equal(intFinding.meta?.peakIn10m, 3, 'duplicate cancel events on u2 deduplicated');

    assert.match(report.markdown, /现象：/);
    assert.match(report.markdown, /次数\/分母：/);
    assert.match(report.markdown, /原始出处：/);
    assert.match(report.markdown, /建议排查方向：/);
    assert.ok(report.markdown.includes(`th-err-2:${sfSeq}`));
  } finally {
    f.cleanup();
  }
});

test('time window boundary and copied history events are excluded', () => {
  const f = fixture();
  try {
    addThread(f.store, 't-win', { createdAt: ago(180) });
    // Before 2h window -> excluded
    addRawEvent(f.store, 't-win', 'old', 'turn.error', { code: 'old_err', message: 'outside window' }, ago(130));
    // After thread creation boundary check: copied history before created_at -> excluded
    addRawEvent(f.store, 't-win', 'copied', 'turn.error', { code: 'copied_err', message: 'before created_at' }, ago(200));
    // Inside 2h window -> included
    const inSeq = addRawEvent(f.store, 't-win', 'in', 'turn.error', { code: 'in_err', message: 'inside window' }, ago(30));

    const report = scanTraceRsi(f.store, { hours: 2, now: NOW_MS });
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0]?.meta?.code, 'in_err');
    assert.equal(report.findings[0]?.samples[0]?.ref, `t-win:${inSeq}`);
  } finally {
    f.cleanup();
  }
});

test('redacts tokens, keys, JWTs, emails and truncates long stack traces', () => {
  const f = fixture();
  try {
    addThread(f.store, 't-sec');
    const secret = 'sk-proj-1234567890abcdefghijklmnop';
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const rawMsg = [
      `Auth failed with ${secret} and Bearer abcdefghijklmnop1234 and api_key=supersecret999 and ${jwt} user@example.com ${'x'.repeat(200)}`,
      '    at Object.run (/app/src/index.ts:10:5)',
      '    at async main (/app/src/main.ts:42:3)',
    ].join('\n');

    addRawEvent(f.store, 't-sec', 's1', 'turn.error', { code: 'auth', message: rawMsg }, ago(10));
    const report = scanTraceRsi(f.store, { hours: 24, now: NOW_MS });
    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes(secret), 'sk token must be redacted');
    assert.ok(!serialized.includes('abcdefghijklmnop1234'), 'bearer token must be redacted');
    assert.ok(!serialized.includes('supersecret999'), 'api_key must be redacted');
    assert.ok(!serialized.includes(jwt), 'jwt must be redacted');
    assert.ok(!serialized.includes('user@example.com'), 'email must be masked');
    assert.ok(!serialized.includes('Object.run'), 'stack trace lines must be stripped');
    assert.ok((report.findings[0]?.samples[0]?.snippet.length ?? 999) <= 140, 'snippet truncated');
    assert.ok((report.findings[0]?.pattern.length ?? 999) <= 160, 'pattern truncated');

    const cleaned = sanitizeTraceText('Error: boom\n    at foo (a.ts:1:1)\n    at bar (b.ts:2:2)');
    assert.equal(cleaned, 'Error: boom');
  } finally {
    f.cleanup();
  }
});

test('retains at most 14 snapshots newest first under traceRsi.reports', () => {
  const f = fixture();
  try {
    addThread(f.store, 't-snap');
    const ids: string[] = [];
    for (let i = 0; i < 18; i += 1) {
      const report = runAndSaveTraceRsi(f.store, { hours: 24, now: NOW_MS + i * 60_000 });
      ids.push(report.id);
    }
    const raw = f.store.hubSetting<unknown[]>(TRACE_RSI_SETTINGS_KEY, []);
    assert.equal(raw.length, TRACE_RSI_MAX_REPORTS);
    assert.equal(TRACE_RSI_MAX_REPORTS, 14);
    const state = readTraceRsiState(f.store);
    assert.equal(state.count, 14);
    assert.equal(state.history.length, 14);
    assert.equal(state.latest?.id, ids[17]);
    assert.equal(state.history[0]?.id, ids[17]);
    assert.equal(state.history[13]?.id, ids[4]);
  } finally {
    f.cleanup();
  }
});

test('HTTP routes enforce auth, validate hours, persist snapshots, and work via calli rsi-report CLI', async () => {
  const f = fixture();
  let server: ReturnType<typeof createHttpServer> | null = null;
  try {
    addThread(f.store, 't-http', { agent: 'claude' });
    const seq = addRawEvent(f.store, 't-http', 'h1', 'turn.error', {
      code: 'network',
      message: 'connection reset by peer',
    }, new Date(Date.now() - 5 * 60_000).toISOString());

    const token = 'test-trace-rsi-token';
    const manager = { store: f.store } as unknown as ThreadManager;
    server = createHttpServer({ manager, token, webDir: null, version: 'test' });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // Auth required
    assert.equal((await fetch(`${base}/api/observability/trace-rsi`)).status, 401);
    assert.equal((await fetch(`${base}/api/observability/trace-rsi/run`, { method: 'POST' })).status, 401);

    // Empty initial state
    const initialRes = await fetch(`${base}/api/observability/trace-rsi`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(initialRes.status, 200);
    const initial = await initialRes.json() as { latest: unknown; history: unknown[]; count: number };
    assert.equal(initial.latest, null);
    assert.equal(initial.count, 0);
    assert.deepEqual(initial.history, []);

    // Parameter validation
    for (const badBody of [
      { hours: 0 },
      { hours: 169 },
      { hours: -1 },
      { hours: 1.5 },
      { hours: '24' },
      { hours: null },
      [],
    ]) {
      const bad = await fetch(`${base}/api/observability/trace-rsi/run`, {
        method: 'POST',
        headers,
        body: JSON.stringify(badBody),
      });
      assert.equal(bad.status, 400, `expected 400 for body ${JSON.stringify(badBody)}`);
    }

    // Valid run via HTTP
    const runRes = await fetch(`${base}/api/observability/trace-rsi/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ hours: 24 }),
    });
    assert.equal(runRes.status, 200);
    const created = await runRes.json() as { id: string; findings: Array<{ samples: Array<{ ref: string }> }>; markdown: string };
    assert.equal(created.findings.length, 1);
    assert.equal(created.findings[0]?.samples[0]?.ref, `t-http:${seq}`);

    // GET reflects saved snapshot
    const afterRes = await fetch(`${base}/api/observability/trace-rsi`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(afterRes.status, 200);
    const after = await afterRes.json() as { latest: { id: string }; history: Array<{ id: string }>; count: number };
    assert.equal(after.count, 1);
    assert.equal(after.latest.id, created.id);
    assert.equal(after.history[0]?.id, created.id);

    // CLI Markdown output
    const cliMd = await execFileAsync(process.execPath, [CALLI_BIN, 'rsi-report', '--hours', '6'], {
      env: { ...process.env, CALLI_URL: base, CALLI_TOKEN: token },
    });
    assert.match(cliMd.stdout, /Calli Trace RSI 复盘报告（近 6 小时）/);
    assert.ok(cliMd.stdout.includes(`t-http:${seq}`));

    // CLI JSON output
    const cliJson = await execFileAsync(process.execPath, [CALLI_BIN, 'rsi-report', '--hours', '12', '--json'], {
      env: { ...process.env, CALLI_URL: base, CALLI_TOKEN: token },
    });
    const parsed = JSON.parse(cliJson.stdout) as { hours: number; findings: unknown[] };
    assert.equal(parsed.hours, 12);
    assert.equal(parsed.findings.length, 1);

    // CLI invalid hours exits non-zero
    await assert.rejects(
      execFileAsync(process.execPath, [CALLI_BIN, 'rsi-report', '--hours', '200'], {
        env: { ...process.env, CALLI_URL: base, CALLI_TOKEN: token },
      }),
    );
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    f.cleanup();
  }
});
