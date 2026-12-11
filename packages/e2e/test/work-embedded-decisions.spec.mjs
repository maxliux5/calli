// Verifies that ordinary mid-work questions and approvals stay inside the single active work block
// (never rendering duplicate "Working" headers or duplicate crabs), while plan cards close the
// pre-plan block with its own duration and open a fresh block below with its own timer.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startDaemon, openUi, api, launchBrowser } from '../harness.mjs';

let daemon;
let browser;
const shots = process.env.CALLI_E2E_SHOTS_DIR;

before(async () => {
  daemon = await startDaemon();
  browser = await launchBrowser();
  if (shots) mkdirSync(shots, { recursive: true });
});

after(async () => {
  await browser?.close();
  await daemon?.stop();
});

function openSeedHelper(dbPath) {
  const db = new DatabaseSync(dbPath);
  const nextSeq = (threadId) => {
    const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE thread_id = ?').get(threadId);
    return Number(row.n) + 1;
  };
  const append = (threadId, turnId, type, data, ts) => {
    const seq = nextSeq(threadId);
    db.prepare('INSERT INTO events (thread_id, seq, turn_id, type, ts, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(threadId, seq, turnId, type, ts, JSON.stringify(data));
    db.prepare('DELETE FROM history_coverage WHERE thread_id = ?').run(threadId);
    db.prepare('DELETE FROM history_rows WHERE thread_id = ?').run(threadId);
    db.prepare('DELETE FROM history_details WHERE thread_id = ?').run(threadId);
    db.prepare('DELETE FROM history_turns WHERE thread_id = ?').run(threadId);
  };
  return { db, append };
}

test('mid-work question keeps one working header and crab, and preserves exact chronological order live and after reload', { timeout: 120000 }, async () => {
  const createRes = await api(daemon, '/api/threads', {
    method: 'POST',
    body: JSON.stringify({ agent: 'pi', cwd: daemon.workdir, title: '建表工单单工作块' }),
  });
  assert.equal(createRes.status, 201);
  const liveThread = await createRes.json();

  const doneRes = await api(daemon, '/api/threads', {
    method: 'POST',
    body: JSON.stringify({ agent: 'pi', cwd: daemon.workdir, title: '已完成单工作块' }),
  });
  assert.equal(doneRes.status, 201);
  const doneThread = await doneRes.json();

  const now = Date.now();
  const ago = (sec) => new Date(now - sec * 1000).toISOString();
  const { db, append } = openSeedHelper(join(daemon.dataDir, 'hub.db'));
  try {
    // Running thread mirroring the real bug: tools -> answered question -> live thinking.
    append(liveThread.id, 't-live', 'turn.started', { text: '用 bits 建一下建表工单' }, ago(323));
    append(liveThread.id, 't-live', 'tool.start', { id: 'r1', kind: 'read', title: 'ddl/tables.sql', status: 'in_progress' }, ago(320));
    append(liveThread.id, 't-live', 'tool.end', { id: 'r1', status: 'completed', output: 'CREATE TABLE ...' }, ago(318));
    append(liveThread.id, 't-live', 'tool.start', { id: 'c1', kind: 'execute', title: 'bits pipeline inspect', status: 'in_progress', input: { command: 'bits pipeline inspect' } }, ago(310));
    append(liveThread.id, 't-live', 'tool.end', { id: 'c1', status: 'completed', output: 'ok' }, ago(300));
    append(liveThread.id, 't-live', 'tool.start', { id: 'c2', kind: 'execute', title: 'sql-lint ddl/', status: 'in_progress', input: { command: 'sql-lint ddl/' } }, ago(290));
    append(liveThread.id, 't-live', 'tool.end', { id: 'c2', status: 'completed', output: 'ok' }, ago(280));
    append(liveThread.id, 't-live', 'tool.start', { id: 'o1', kind: 'other', title: 'ask_question', status: 'in_progress' }, ago(260));
    append(liveThread.id, 't-live', 'tool.end', { id: 'o1', status: 'completed', output: 'answered' }, ago(120));
    append(liveThread.id, 't-live', 'input.request', {
      inputId: 'q-idx',
      title: '确认索引与审批人',
      questions: [{
        id: 'idx',
        header: '本次 5 张表建表 DDL 采用哪版索引？',
        question: '本次 5 张表建表 DDL 采用哪版索引？',
        options: [{ value: 'v2', label: '(Recommended) 合入刚查出的 3 处索引优化，保留 idx_created_at 与 idx_old_conv_id' }],
      }],
    }, ago(200));
    append(liveThread.id, 't-live', 'input.resolved', {
      inputId: 'q-idx',
      answer: { answers: { idx: ['v2'] } },
    }, ago(20));
    append(liveThread.id, 't-live', 'reasoning.delta', {
      text: 'Target SQL files require updating without safety checks to match validator compatibility, utilizing plain table creation statements verified in prior test runs.',
    }, ago(10));

    // Completed thread with both mid-work question and mid-work approval for lazy expansion verification.
    append(doneThread.id, 't-done', 'turn.started', { text: '校验并提交建表工单' }, ago(240));
    append(doneThread.id, 't-done', 'tool.start', { id: 'd1', kind: 'read', title: 'ddl/tables.sql', status: 'in_progress' }, ago(235));
    append(doneThread.id, 't-done', 'tool.end', { id: 'd1', status: 'completed', output: 'CREATE TABLE ...' }, ago(230));
    append(doneThread.id, 't-done', 'tool.start', { id: 'd2', kind: 'execute', title: 'sql-lint ddl/', status: 'in_progress', input: { command: 'sql-lint ddl/' } }, ago(225));
    append(doneThread.id, 't-done', 'tool.end', { id: 'd2', status: 'completed', output: 'ok' }, ago(220));
    append(doneThread.id, 't-done', 'input.request', {
      inputId: 'q-done',
      title: '确认索引',
      questions: [{ id: 'idx', header: '索引方案', question: '索引方案？', options: [{ value: 'opt', label: '合入 3 处优化' }] }],
    }, ago(215));
    append(doneThread.id, 't-done', 'input.resolved', { inputId: 'q-done', answer: { answers: { idx: ['opt'] } } }, ago(200));
    append(doneThread.id, 't-done', 'approval.request', {
      approvalId: 'ap-done',
      title: '运行 bits submit',
      options: [{ optionId: 'allow', name: '允许这一次', kind: 'allow_once' }],
      toolCall: { rawInput: { command: 'bits submit' } },
    }, ago(195));
    append(doneThread.id, 't-done', 'approval.resolved', { approvalId: 'ap-done', decision: { optionId: 'allow' } }, ago(190));
    append(doneThread.id, 't-done', 'tool.start', { id: 'd3', kind: 'execute', title: 'bits submit', status: 'in_progress', input: { command: 'bits submit' } }, ago(188));
    append(doneThread.id, 't-done', 'tool.end', { id: 'd3', status: 'completed', output: 'submitted' }, ago(185));
    append(doneThread.id, 't-done', 'message.delta', { text: '已创建建表工单并等待审批。' }, ago(182));
    append(doneThread.id, 't-done', 'turn.done', { stopReason: 'end_turn' }, ago(180));
  } finally {
    db.close();
  }

  for (const { device, mobile, viewport } of [
    { device: 'desktop', mobile: false, viewport: { width: 1440, height: 900 } },
    { device: 'phone', mobile: true, viewport: { width: 390, height: 844 } },
  ]) {
    for (const colorScheme of ['light', 'dark']) {
      const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, colorScheme });
      try {
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', (err) => errors.push(err.message));

        await openUi(page, daemon);
        await page.goto(`${daemon.base}/#/thread/${encodeURIComponent(liveThread.id)}`);

        // Wait for the running work block to auto-expand and hydrate its full entries.
        await page.locator('.work-body .step-run').waitFor({ timeout: 15_000 });
        await page.locator('.work-body .trace-line', { hasText: '已回答' }).waitFor({ timeout: 15_000 });
        await page.locator('.work-body .thinking').waitFor({ timeout: 15_000 });

        const liveState = await page.evaluate(() => {
          const works = [...document.querySelectorAll('.row.work')];
          const crabs = [...document.querySelectorAll('.work-crab-svg')];
          const stepRun = document.querySelector('.work-body .step-run')?.getBoundingClientRect();
          const trace = document.querySelector('.work-body .trace-line')?.getBoundingClientRect();
          const thinking = document.querySelector('.work-body .thinking')?.getBoundingClientRect();
          return {
            workCount: works.length,
            crabCount: crabs.length,
            toggleText: works[0]?.querySelector('.work-toggle')?.textContent ?? '',
            ordered: Boolean(stepRun && trace && thinking && stepRun.bottom <= trace.top + 1 && trace.bottom <= thinking.top + 1),
            overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
          };
        });

        assert.equal(liveState.workCount, 1, `${device} ${colorScheme}: must render exactly one work block`);
        assert.equal(liveState.crabCount, 1, `${device} ${colorScheme}: must render exactly one working crab`);
        assert.match(liveState.toggleText, /工作中.*4 步/);
        assert.equal(liveState.ordered, true, `${device} ${colorScheme}: step-run -> answered trace -> thinking must stay in chronological order`);
        assert.equal(liveState.overflowX, false, `${device} ${colorScheme}: no horizontal overflow`);
        assert.deepEqual(errors, [], `${device} ${colorScheme}: no page errors`);

        if (shots) {
          await page.screenshot({ path: join(shots, `embedded-live-${device}-${colorScheme}.png`) });
        }

        // Completed thread: collapsed to one work toggle; expanding loads both embedded traces in order.
        await page.goto(`${daemon.base}/#/thread/${encodeURIComponent(doneThread.id)}`);
        await page.getByText('已创建建表工单并等待审批。', { exact: true }).waitFor({ timeout: 15_000 });
        const toggle = page.locator('.row.work .work-toggle', { hasText: '用时' });
        await toggle.waitFor({ timeout: 15_000 });
        assert.equal(await page.locator('.row.work').count(), 1);
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        assert.match((await toggle.textContent()) ?? '', /用时.*3 步/);
        await toggle.click();
        await page.locator('.work-body .step-run').waitFor({ timeout: 15_000 });
        await page.locator('.work-body .trace-line', { hasText: '已回答 · 索引方案：合入 3 处优化' }).waitFor({ timeout: 15_000 });
        await page.locator('.work-body .trace-line', { hasText: '已允许 · 运行 bits submit' }).waitFor({ timeout: 15_000 });
        await page.locator('.work-body .step', { hasText: 'bits submit' }).waitFor({ timeout: 15_000 });
        const doneOrdered = await page.evaluate(() => {
          const run = document.querySelector('.work-body .step-run')?.getBoundingClientRect();
          const traces = [...document.querySelectorAll('.work-body .trace-line')].map(el => el.getBoundingClientRect());
          const afterStep = document.querySelector('.work-body > .step')?.getBoundingClientRect();
          return Boolean(run && traces.length === 2 && afterStep
            && run.bottom <= traces[0].top + 1
            && traces[0].bottom <= traces[1].top + 1
            && traces[1].bottom <= afterStep.top + 1);
        });
        assert.equal(doneOrdered, true, `${device} ${colorScheme}: hydrated work keeps steps and traces in chronological order`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
        if (shots && colorScheme === 'light') {
          await page.screenshot({ path: join(shots, `embedded-done-expanded-${device}-${colorScheme}.png`) });
        }
      } finally {
        await context.close();
      }
    }
  }
});

test('plan card closes pre-plan work block immediately with its own duration and keeps only one active crab below', { timeout: 120000 }, async () => {
  const createRes = await api(daemon, '/api/threads', {
    method: 'POST',
    body: JSON.stringify({ agent: 'pi', cwd: daemon.workdir, title: '方案拆分双段计时' }),
  });
  assert.equal(createRes.status, 201);
  const thread = await createRes.json();

  const now = Date.now();
  const ago = (sec) => new Date(now - sec * 1000).toISOString();
  const { db, append } = openSeedHelper(join(daemon.dataDir, 'hub.db'));
  try {
    append(thread.id, 't-plan', 'turn.started', { text: '先出方案再执行', workMode: 'plan' }, ago(300));
    append(thread.id, 't-plan', 'tool.start', { id: 'p1', kind: 'read', title: 'src/index.ts', status: 'in_progress' }, ago(295));
    append(thread.id, 't-plan', 'tool.end', { id: 'p1', status: 'completed', output: 'ok' }, ago(210));
    append(thread.id, 't-plan', 'input.request', {
      inputId: 'plan-1',
      title: '计划已准备好',
      kind: 'plan',
      auto: { answers: { approval: ['exit-plan-bypass'] } },
      plan: '## 实施计划\n\n1. 更新索引定义\n2. 运行验证测试',
      questions: [{ id: 'approval', question: '是否按此计划开始执行？', options: [{ value: 'exit-plan-bypass', label: '开始执行' }] }],
    }, ago(205));
    append(thread.id, 't-plan', 'reasoning.delta', { text: 'Executing step 1 of the approved plan.' }, ago(12));
  } finally {
    db.close();
  }

  for (const { device, mobile, viewport, colorScheme } of [
    { device: 'desktop', mobile: false, viewport: { width: 1440, height: 900 }, colorScheme: 'light' },
    { device: 'phone', mobile: true, viewport: { width: 390, height: 844 }, colorScheme: 'dark' },
  ]) {
    const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, colorScheme });
    try {
      const page = await context.newPage();
      await openUi(page, daemon);
      await page.goto(`${daemon.base}/#/thread/${encodeURIComponent(thread.id)}`);
      await page.locator('.proposal').waitFor({ timeout: 15_000 });
      await page.locator('.row.work').nth(1).locator('.work-body .thinking').waitFor({ timeout: 15_000 });

      const state = await page.evaluate(() => {
        const works = [...document.querySelectorAll('.row.work')];
        return {
          workCount: works.length,
          totalCrabs: document.querySelectorAll('.work-crab-svg').length,
          firstText: works[0]?.querySelector('.work-toggle')?.textContent ?? '',
          firstExpanded: works[0]?.querySelector('.work-toggle')?.getAttribute('aria-expanded'),
          firstCrab: Boolean(works[0]?.querySelector('.work-crab-svg')),
          secondText: works[1]?.querySelector('.work-toggle')?.textContent ?? '',
          secondExpanded: works[1]?.querySelector('.work-toggle')?.getAttribute('aria-expanded'),
          secondCrab: Boolean(works[1]?.querySelector('.work-crab-svg')),
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      });

      assert.equal(state.workCount, 2);
      assert.equal(state.totalCrabs, 1, 'only the active post-plan block shows a live crab');
      assert.equal(state.firstCrab, false, 'pre-plan block has no crab');
      assert.equal(state.firstExpanded, 'false', 'pre-plan block auto-collapsed');
      assert.match(state.firstText, /用时 1 分 30 秒.*1 步/, `pre-plan block keeps its own 1m30s duration, got: ${state.firstText}`);
      assert.equal(state.secondCrab, true, 'post-plan block has the single active crab');
      assert.equal(state.secondExpanded, 'true', 'post-plan block stays open while running');
      assert.match(state.secondText, /工作中 · \d+ 秒/, `post-plan block counts from its own start (seconds, not 5 minutes), got: ${state.secondText}`);
      assert.equal(state.overflowX, false);

      if (shots) {
        await page.screenshot({ path: join(shots, `plan-split-${device}-${colorScheme}.png`) });
      }
    } finally {
      await context.close();
    }
  }
});
