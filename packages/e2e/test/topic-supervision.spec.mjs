// End-to-end visual & interactive verification of Persona-style topic main-chat supervision:
// inline live branch handoff cards (with 3+ fold), unified expandable auto-answer capsule,
// collapsed steering instruction with downward expand + copy, silent background fold,
// faded loop wakeup banner above clean 3-pill dock, real in-place approval resolution inside
// Needs-You popover, child attribution trace, and real desktop/mobile × light/dark screenshots.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startDaemon, openUi, api, launchBrowser } from '../harness.mjs';

let daemon;
let browser;
const shotsDir = join(import.meta.dirname, '..', 'shots', 'topic-supervision');

before(async () => {
  mkdirSync(shotsDir, { recursive: true });
  // The harness defaults to this repo's web/dist; an explicit CALLI_WEB_DIR lets UI checks run
  // against a temporary build without touching the dist served by the live hub.
  daemon = await startDaemon(process.env.CALLI_WEB_DIR ? { CALLI_WEB_DIR: process.env.CALLI_WEB_DIR } : {});
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await daemon?.stop();
});

function seedSupervisionScenario(dbPath, mainId, branchRunId, branchDoneId) {
  const db = new DatabaseSync(dbPath);
  const now = new Date('2026-12-04T14:00:00.000Z').toISOString();
  const nextSeq = (threadId) => {
    const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE thread_id = ?').get(threadId);
    return Number(row.n) + 1;
  };
  const append = (threadId, turnId, type, data, ts = now) => {
    const seq = nextSeq(threadId);
    db.prepare('INSERT INTO events (thread_id, seq, turn_id, type, ts, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(threadId, seq, turnId, type, ts, JSON.stringify(data));
    db.prepare('DELETE FROM history_coverage WHERE thread_id = ?').run(threadId);
    db.prepare('DELETE FROM history_rows WHERE thread_id = ?').run(threadId);
    db.prepare('DELETE FROM history_details WHERE thread_id = ?').run(threadId);
    db.prepare('DELETE FROM history_turns WHERE thread_id = ?').run(threadId);
  };

  // Mark branchDone as done and branchRun as in-progress with report.
  db.prepare('UPDATE threads SET done_at = ? WHERE id = ?').run(now, branchDoneId);
  db.prepare('UPDATE threads SET report = ? WHERE id = ?')
    .run(JSON.stringify({ stage: 'doing', note: '正在跑集成回归测试', at: now }), branchRunId);

  // Main thread Turn 1: summary + 2 Persona-style inline branch handoff cards + 4 merged auto-answers + interrupted steering card.
  append(mainId, 'sup-t1', 'turn.started', { text: '帮我督促一下接力分支，卡住的按推荐选了，不要回显全文' });
  append(mainId, 'sup-t1', 'tool.start', { id: 'tool-1', kind: 'execute', title: 'calli related', status: 'completed' });
  append(mainId, 'sup-t1', 'tool.end', { id: 'tool-1', kind: 'execute', title: 'calli related', status: 'completed', output: '{}' });
  append(mainId, 'sup-t1', 'message.delta', {
    text: '已巡检全部 3 条接力分支：\n- **分支 · 集成回归**：已自动批准 4 项本地测试并打断纠偏，正在继续跑回归。\n- **分支 · 历史归档**：已完成。\n- **分支 · 推送确认**：正等待你确认权限，可在下方「要你处理」直接就地批准或拒绝。',
  });
  append(mainId, 'sup-t1', 'supervision.action', {
    action: 'branch',
    targetId: branchRunId,
    targetTitle: '分支 · 集成回归',
    tag: '续接',
    forkKind: 'handoff',
    wake: 'continued',
    at: now,
  });
  append(mainId, 'sup-t1', 'supervision.action', {
    action: 'branch',
    targetId: branchDoneId,
    targetTitle: '分支 · 历史归档',
    tag: '续接',
    forkKind: 'handoff',
    wake: 'continued',
    at: now,
  });
  for (let i = 1; i <= 4; i++) {
    append(mainId, 'sup-t1', 'supervision.action', {
      action: 'answer',
      targetId: branchRunId,
      targetTitle: '分支 · 集成回归',
      requestId: `req-${i}`,
      requestKind: 'approval',
      question: `允许执行本地测试步骤 #${i}`,
      picked: '允许本次',
      allowed: true,
      reason: `属于原任务本地验证范围（步骤 ${i}）`,
      at: now,
    });
  }
  append(mainId, 'sup-t1', 'supervision.action', {
    action: 'say',
    targetId: branchRunId,
    targetTitle: '分支 · 集成回归',
    interrupted: true,
    text: '请从现有已验证的 diff 继续，完成刚才的修复。\n只剩 PR 评论修复和回归验证，不要重新跑无关的全量编译。\n先核对增量单测是否全部通过，再补一条边界用例。\n完成后直接回报最终测试通过数和入口截图。',
    at: now,
  });
  append(mainId, 'sup-t1', 'supervision.action', {
    action: 'accept',
    targetId: branchDoneId,
    targetTitle: '分支 · 历史归档',
    note: '回归单测已核验',
    at: now,
  });
  append(mainId, 'sup-t1', 'turn.done', { stopReason: 'end_turn' });

  // Main thread Turn 2: silent background check turn (folds into one muted pill).
  append(mainId, 'sup-t2', 'turn.started', {
    text: '<calli-supervision-wake>\nloop check\n</calli-supervision-wake>',
    displayText: '循环唤醒 · 每小时定时查看 PR 问题',
    channel: { kind: 'supervise', count: 2, mode: 'loop', label: '循环唤醒 · 每小时定时查看 PR 问题' },
  });
  append(mainId, 'sup-t2', 'tool.start', { id: 'tool-2', kind: 'execute', title: 'calli related', status: 'completed' });
  append(mainId, 'sup-t2', 'tool.end', { id: 'tool-2', kind: 'execute', title: 'calli related', status: 'completed', output: '{}' });
  append(mainId, 'sup-t2', 'supervision.action', {
    action: 'finish',
    visibility: 'silent',
    summary: '回归测试运行正常，无新增阻塞',
    at: '2026-12-04T14:30:00.000Z',
  });
  append(mainId, 'sup-t2', 'turn.done', { stopReason: 'end_turn' });

  // Child thread: show supervisor-attributed resolved question & approval traces.
  append(branchRunId, 'child-t1', 'turn.started', { text: '运行回归并确认缓存方案' });
  append(branchRunId, 'child-t1', 'input.request', {
    inputId: 'child-in-1',
    title: '选择缓存方案',
    kind: 'question',
    questions: [{
      id: 'cache',
      header: '缓存',
      question: '采用哪种缓存策略？',
      options: [{ value: 'lru', label: '(Recommended) LRU 内存缓存' }, { value: 'redis', label: 'Redis' }],
    }],
  });
  append(branchRunId, 'child-t1', 'input.resolved', {
    inputId: 'child-in-1',
    answer: { answers: { cache: ['lru'] } },
    answeredBy: { kind: 'supervisor', threadId: mainId, title: '主线 · Workbench 主对话', reason: '按推荐项选择' },
  });
  append(branchRunId, 'child-t1', 'approval.request', {
    approvalId: 'child-ap-1',
    title: 'npm test',
    options: [{ optionId: 'once', name: '允许本次', kind: 'allow_once' }],
    toolCall: {},
  });
  append(branchRunId, 'child-t1', 'approval.resolved', {
    approvalId: 'child-ap-1',
    decision: { optionId: 'once' },
    answeredBy: { kind: 'supervisor', threadId: mainId, title: '主线 · Workbench 主对话', reason: '本地单测' },
  });
  append(branchRunId, 'child-t1', 'message.delta', { text: '已按 LRU 方案完成并跑通本地单测。' });
  append(branchRunId, 'child-t1', 'turn.done', { stopReason: 'end_turn' });

  db.close();
}

test('topic main-chat supervision matches Persona UX: inline branch cards, unified answer capsule, faded loop bar, in-place approval, and desktop/mobile light/dark', async () => {
  const postJson = async (path, body) => {
    const res = await api(daemon, path, { method: 'POST', body: JSON.stringify(body) });
    const data = await res.json();
    assert.ok(res.ok, `${path} failed (${res.status}): ${JSON.stringify(data)}`);
    return data;
  };
  const patchTitle = async (id, title) => {
    const res = await api(daemon, `/api/threads/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) });
    assert.ok(res.ok, `PATCH /api/threads/${id} failed (${res.status})`);
  };

  // Create main thread, 3 supervised child branches, and 1 unsupervised manual fork (must stay out of the dock).
  const main = await postJson('/api/threads', { agent: 'pi', cwd: daemon.workdir, title: '主线 · Workbench 主对话' });
  const branchQ = await postJson(`/api/threads/${main.id}/fork`, {
    grouped: true,
    lightweight: true,
    supervised: true,
    agent: 'claude',
    forkTag: '发布',
    firstMessage: 'approve',
  });
  const branchRun = await postJson(`/api/threads/${main.id}/fork`, { grouped: true, lightweight: true, supervised: true, forkTag: '续接' });
  const branchDone = await postJson(`/api/threads/${main.id}/fork`, { grouped: true, lightweight: true, supervised: true, forkTag: '续接' });
  const manualFork = await postJson(`/api/threads/${main.id}/fork`, { grouped: true, lightweight: true, forkKind: 'fork', forkTag: '手动分叉' });
  await patchTitle(branchQ.id, '分支 · 推送确认');
  await patchTitle(branchRun.id, '分支 · 集成回归');
  await patchTitle(branchDone.id, '分支 · 历史归档');
  await patchTitle(manualFork.id, '手动平行探索');

  // Wait until branchQ actually blocks on a real live approval.
  for (let i = 0; i < 60; i++) {
    const snap = await (await api(daemon, `/api/threads/${main.id}/supervision`)).json();
    const q = snap.threads.find((item) => item.id === branchQ.id);
    if (q?.pending?.length > 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const initialSnap = await (await api(daemon, `/api/threads/${main.id}/supervision`)).json();
  assert.equal(initialSnap.threads.find((item) => item.id === branchQ.id)?.pending?.length, 1, 'branchQ must hold a live pending approval');

  seedSupervisionScenario(join(daemon.dataDir, 'hub.db'), main.id, branchRun.id, branchDone.id);

  // Arm recurring supervision loop via real HTTP PUT route.
  const armRes = await api(daemon, `/api/threads/${main.id}/supervision`, {
    method: 'PUT',
    body: JSON.stringify({ intervalMinutes: 60, goal: '每小时定时查看 PR 问题并推进修复', maxAttempts: 12 }),
  });
  assert.equal(armRes.status, 200);

  // Desktop 1440×900 (light & dark)
  const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await desktopCtx.newPage();
  await openUi(page, daemon);
  await page.goto(`${daemon.base}/#/thread/${encodeURIComponent(main.id)}`);
  await page.locator('.tsup-answer-box', { hasText: '主对话已代答 4 项' }).waitFor({ timeout: 10_000 });

  // 1. 3+ initial fork events fold behind one pill, while Turn 1's 2 inline branch cards render directly like Persona Screenshot 1.
  await page.locator('.tsup-pill', { hasText: '已接力 3 个分支' }).waitFor();
  assert.equal(await page.locator('.tsup-handoff-card').count(), 2);
  await page.locator('.tsup-handoff-card', { hasText: '分支 · 历史归档' }).waitFor();

  // 2. Unified expandable auto-answer capsule: 4 consecutive answers merged into ONE capsule; clicking expands in place.
  assert.equal(await page.locator('.tsup-answer-box', { hasText: '主对话已代答 4 项' }).count(), 1);
  await page.locator('.tsup-answer-toggle', { hasText: '主对话已代答 4 项' }).click();
  await page.locator('.tsup-answer-box.open .tsup-detail-item').nth(3).waitFor();
  assert.equal(await page.locator('.tsup-answer-box.open .tsup-detail-item').count(), 4);

  // 3. Collapsed instruction card shows interrupted mark + 3-line clamp + expand toggle + copy button when open.
  await page.locator('.tsup-interrupt-label', { hasText: '已打断' }).waitFor();
  await page.locator('.tsup-say-head', { hasText: '@分支 · 集成回归' }).waitFor();
  const expandBtn = page.locator('.tsup-expand-btn');
  await expandBtn.waitFor();
  assert.match(await expandBtn.innerText(), /展开/);
  await expandBtn.click();
  assert.match(await expandBtn.innerText(), /收起/);
  await page.locator('.tsup-copy-btn', { hasText: '复制' }).waitFor();
  await expandBtn.click();
  assert.match(await expandBtn.innerText(), /展开/);
  await page.locator('.tsup-watch-line', { hasText: '已验收分支「分支 · 历史归档」· 回归单测已核验' }).waitFor();

  // 4. Silent background turn folded into ONE borderless routine line.
  const silentPill = page.locator('.tsup-silent-wrap > .tsup-pill');
  await silentPill.waitFor();
  assert.match(await silentPill.innerText(), /回归测试运行正常/);

  // 5. Persona Screenshot 1 dock: faded loop wakeup bar above clean 3 status pills.
  const dock = page.locator('.tsup-dock');
  await dock.waitFor();
  await dock.locator('.tsup-dock-watch-bar', { hasText: /循环唤醒.*每小时定时查看 PR 问题/ }).waitFor();
  await dock.locator('.tsup-dock-pill', { hasText: '要你处理 1' }).waitFor();
  await dock.locator('.tsup-dock-pill', { hasText: '进行中 1' }).waitFor();
  await dock.locator('.tsup-dock-pill', { hasText: '已完成 1' }).waitFor();

  // 6. Desktop '+' menu exposes "督办" (invoke-only: pre-fills supervision prompt & focuses composer).
  await page.locator('.composer-add').click();
  const desktopSupItem = page.locator('.command-menu button[role="option"]', { hasText: '督办' });
  await desktopSupItem.waitFor({ timeout: 5_000 });
  await desktopSupItem.click();
  const desktopDraft = await page.locator('.composer-box textarea').inputValue();
  assert.match(desktopDraft, /督促一下当前子分支.*派新子分支或接手推进/);
  await page.locator('.composer-box textarea').fill('');

  // Also works via '/' slash command search on desktop (replaces '/督办' cleanly without leaving the slash query).
  await page.locator('.composer-box textarea').fill('/督办');
  const slashSupItem = page.locator('.command-menu button[role="option"]', { hasText: '督办' });
  await slashSupItem.waitFor({ timeout: 5_000 });
  await slashSupItem.click();
  const slashDraft = await page.locator('.composer-box textarea').inputValue();
  assert.doesNotMatch(slashDraft, /^\/督办/);
  assert.match(slashDraft, /督促一下当前子分支/);
  await page.locator('.composer-box textarea').fill('');

  const deskOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  assert.equal(deskOverflow, false, 'desktop must not overflow horizontally');

  // Capture desktop light screenshot (with unified answer capsule expanded).
  await page.screenshot({ path: join(shotsDir, 'desktop-light.png') });

  // Collapse answer capsule, switch to dark, open Needs-You popover, verify REAL live in-place approval card!
  await page.locator('.tsup-answer-toggle', { hasText: '主对话已代答 4 项' }).click();
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await dock.locator('.tsup-dock-pill', { hasText: '要你处理 1' }).click();
  await page.locator('.tsup-branch-card', { hasText: '分支 · 推送确认' }).waitFor();
  await page.locator('.tsup-inline-req .tsup-inline-btn').first().waitFor({ timeout: 5_000 });
  await page.waitForTimeout(240);
  await page.screenshot({ path: join(shotsDir, 'desktop-dark-popover.png') });

  // Click into child thread via `@分支 · 集成回归`, verify supervisor attribution trace AND single-level clean view (no dock, no '+' supervise item, menu offers remove from supervision).
  await page.keyboard.press('Escape');
  await page.locator('.tsup-say-head button', { hasText: '@分支 · 集成回归' }).click();
  await page.locator('.trace-line', { hasText: '主对话代答' }).waitFor({ timeout: 10_000 });
  await page.locator('.trace-line', { hasText: '主对话代批' }).waitFor({ timeout: 10_000 });
  assert.equal(await page.locator('.tsup-dock').count(), 0, 'child branch must not render family supervision dock');
  await page.locator('.composer-add').click();
  assert.equal(await page.locator('.command-menu button[role="option"]', { hasText: '督办' }).count(), 0, 'child branch must not offer supervise action');
  await page.keyboard.press('Escape');
  await page.locator('.topbar-more').click();
  await page.getByRole('menuitem', { name: '移出主对话督办', exact: true }).waitFor();
  await page.keyboard.press('Escape');

  // Visit manual fork (supervised=false): excluded from main dock, can still open '+' supervise menu on its own, and menu offers "纳入主对话督办".
  await page.goto(`${daemon.base}/#/thread/${encodeURIComponent(manualFork.id)}`);
  await page.locator('.topbar-title', { hasText: '手动平行探索' }).waitFor({ timeout: 10_000 });
  await page.locator('.composer-add').click();
  await page.locator('.command-menu button[role="option"]', { hasText: '督办' }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.topbar-more').click();
  await page.getByRole('menuitem', { name: '纳入主对话督办', exact: true }).waitFor();
  await page.keyboard.press('Escape');

  await desktopCtx.close();

  // Mobile 390×844 (light & dark) + real IN-PLACE approval resolution + stop watch via faded bar!
  const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mpage = await mobileCtx.newPage();
  await openUi(mpage, daemon);
  await mpage.goto(`${daemon.base}/#/thread/${encodeURIComponent(main.id)}`);
  await mpage.locator('.tsup-answer-box', { hasText: '主对话已代答 4 项' }).waitFor({ timeout: 10_000 });
  await mpage.locator('.tsup-dock').waitFor();

  const mobOverflow = await mpage.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  assert.equal(mobOverflow, false, 'mobile must not overflow horizontally');
  const smallSupTargets = await mpage.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll('.tsup-dock button, .tsup-row button, .tsup-silent-wrap button')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.height < 32 || r.width < 32) out.push(`${el.className}: ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return out;
  });
  assert.deepEqual(smallSupTargets, [], `supervision mobile controls below 32px: ${smallSupTargets.join(', ')}`);
  await mpage.screenshot({ path: join(shotsDir, 'mobile-light.png') });

  await mpage.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await mpage.waitForTimeout(200);
  await mpage.screenshot({ path: join(shotsDir, 'mobile-dark.png') });

  // Resolve branchQ's REAL live approval IN PLACE right inside the Needs-You popover!
  await mpage.locator('.tsup-dock-pill', { hasText: '要你处理 1' }).click();
  const allowBtn = mpage.locator('.tsup-inline-req .tsup-inline-btn.primary').first();
  await allowBtn.waitFor({ timeout: 5_000 });
  await allowBtn.click();
  // Wait for the Needs-You badge to clear live as branchQ resolves its real approval.
  await mpage.waitForFunction(() => !document.querySelector('.tsup-dock-pill.attention'), { timeout: 8_000 });
  const afterApprove = await (await api(daemon, `/api/threads/${main.id}/supervision`)).json();
  assert.equal(afterApprove.threads.find((item) => item.id === branchQ.id)?.pending?.length, 0, 'in-place approval must resolve on daemon');

  // Close Needs-You popover and stop supervision watch directly from the faded loop bar.
  await mpage.keyboard.press('Escape');
  await mpage.locator('.tsup-dock-watch-bar').click();
  await mpage.locator('.tsup-watch-stop').click();
  await mpage.waitForFunction(() => !document.querySelector('.tsup-dock-watch-bar'), { timeout: 5_000 });
  const afterStop = await (await api(daemon, `/api/threads/${main.id}/supervision`)).json();
  assert.equal(afterStop.watch, null);

  // Mobile '+' menu exposes "督办" and pre-fills composer cleanly on both branched and fresh threads.
  await mpage.locator('.composer-add').click();
  const mobileSupItem = mpage.locator('.composer-add-menu button[role="menuitem"]', { hasText: '督办' });
  await mobileSupItem.waitFor({ timeout: 5_000 });
  await mpage.waitForTimeout(200);
  await mpage.screenshot({ path: join(shotsDir, 'mobile-plus-menu.png') });
  await mobileSupItem.click();
  const mobileDraft = await mpage.locator('.composer-box textarea').inputValue();
  assert.match(mobileDraft, /督促一下当前子分支.*派新子分支或接手推进/);

  // Fresh thread with 0 branches: '+' menu still offers "督办" with fresh delegation prompt.
  const fresh = await postJson('/api/threads', { agent: 'pi', cwd: daemon.workdir, title: '全新无分支主对话' });
  await mpage.goto(`${daemon.base}/#/thread/${encodeURIComponent(fresh.id)}`);
  await mpage.locator('.composer-add').waitFor({ timeout: 10_000 });
  await mpage.locator('.composer-add').click();
  await mpage.locator('.composer-add-menu button[role="menuitem"]', { hasText: '督办' }).click();
  const freshDraft = await mpage.locator('.composer-box textarea').inputValue();
  assert.match(freshDraft, /帮我督办这件事.*拆出子分支执行并盯完/);

  await mobileCtx.close();
});

test('LoopX-style patrol card, flat dispatch card with metadata/reason, and Mist Blue dock work in light theme', async () => {
  const postJson = async (path, body) => {
    const res = await api(daemon, path, { method: 'POST', body: JSON.stringify(body) });
    assert.equal(res.status, 201, `POST ${path} failed: ${res.status}`);
    return res.json();
  };
  const main = await postJson('/api/threads', { agent: 'pi', cwd: daemon.workdir, title: '方案A 督办派发验收' });
  const branchWait = await postJson(`/api/threads/${main.id}/fork`, {
    grouped: true,
    lightweight: true,
    supervised: true,
    agent: 'claude',
    forkTag: '迁移',
    firstMessage: 'approve',
  });
  await api(daemon, `/api/threads/${branchWait.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ title: '替换多图缩略条与画廊灯箱' }),
  });
  for (let i = 0; i < 60; i++) {
    const snap = await (await api(daemon, `/api/threads/${main.id}/supervision`)).json();
    if (snap.threads.find((item) => item.id === branchWait.id)?.pending?.length > 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const waitSnap = await (await api(daemon, `/api/threads/${main.id}/supervision`)).json();
  assert.equal(waitSnap.threads.find((item) => item.id === branchWait.id)?.pending?.length, 1, 'branchWait must hold a live approval');
  await api(daemon, `/api/threads/${main.id}/supervision`, {
    method: 'PUT',
    body: JSON.stringify({ intervalMinutes: 30, goal: '持续巡检子分支状态', maxAttempts: 8 }),
  });

  const db = new DatabaseSync(join(daemon.dataDir, 'hub.db'));
  const nextSeq = () => Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE thread_id = ?').get(main.id).n) + 1;
  const append = (turnId, type, data, ts) => {
    db.prepare('INSERT INTO events (thread_id, seq, turn_id, type, ts, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(main.id, nextSeq(), turnId, type, ts, JSON.stringify(data));
    db.prepare('DELETE FROM history_coverage WHERE thread_id = ?').run(main.id);
    db.prepare('DELETE FROM history_rows WHERE thread_id = ?').run(main.id);
    db.prepare('DELETE FROM history_turns WHERE thread_id = ?').run(main.id);
  };
  append('p-t1', 'turn.started', { text: '派发图片模块与督办升级任务' }, '2026-12-07T02:51:00.000Z');
  append('p-t1', 'message.delta', { text: '已派发子分支并开启持续督办，进展如下：' }, '2026-12-07T02:51:05.000Z');
  append('p-t1', 'supervision.action', {
    action: 'branch',
    targetId: branchWait.id,
    targetTitle: '替换多图缩略条与画廊灯箱',
    forkKind: 'fork',
    wake: 'created',
    at: '2026-12-07T02:51:06.000Z',
  }, '2026-12-07T02:51:06.000Z');
  append('p-t1', 'turn.done', { stopReason: 'end_turn' }, '2026-12-07T02:51:07.000Z');

  append('p-t2', 'turn.started', {
    text: '<calli-supervision-wake>\npatrol check\n</calli-supervision-wake>',
    displayText: '定时巡检 · 检查接力分支',
    channel: { kind: 'supervise', count: 1, mode: 'loop', label: '定时巡检 · 检查接力分支' },
  }, '2026-12-07T02:52:00.000Z');
  append('p-t2', 'message.delta', {
    text: [
      '### 巡检结论',
      '',
      '**巡检发现异常**：集成回归分支连续 5 次读取同一文件，疑似陷入循环。',
      '',
      '| 分支 | 状态 | 最近动作 | 下一步 |',
      '| --- | --- | --- | --- |',
      '| 集成回归 | 运行中 | 重复读取 packages/daemon/src/task-ledger.ts | 核对回归日志 |',
      '| 历史归档 | 已完成 | 提交测试报告 | 等待验收 |',
      '| 推送确认 | 待处理 | 等待发布授权 | 需要你确认 |',
      '| 桌面验收 | 进行中 | 检查表格和截图 | 补充移动端验证 |',
      '',
      '- 已暂停重复读取，保留现有测试进度。',
      '- 其余分支未发现新增阻塞，下一轮继续核对回归结果。',
    ].join('\n'),
  }, '2026-12-07T02:52:02.000Z');
  append('p-t2', 'turn.done', { stopReason: 'end_turn' }, '2026-12-07T02:52:03.000Z');
  db.close();

  const outDir = process.env.CALLI_E2E_SHOTS_DIR || shotsDir;
  mkdirSync(outDir, { recursive: true });
  for (const mobile of [false, true]) {
    const name = mobile ? 'phone' : 'desktop';
    const ctx = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1400, height: 900 },
      isMobile: mobile,
      hasTouch: mobile,
      colorScheme: 'light',
    });
    const page = await ctx.newPage();
    try {
      await openUi(page, daemon);
      await page.goto(`${daemon.base}/#/thread/${encodeURIComponent(main.id)}`);

      // Flat dispatch card shows supervising chip, execution metadata, detail button & waiting reason banner.
      const card = page.locator('.tsup-handoff-card.is-waiting').first();
      await card.waitFor({ timeout: 10_000 });
      await card.locator('.tsup-sup-chip', { hasText: '督办中' }).waitFor();
      await card.locator('.tsup-dispatch-meta').waitFor();
      await card.locator('.tsup-dispatch-detail-btn', { hasText: '详情' }).waitFor();
      await card.locator('.tsup-dispatch-reason.is-warn', { hasText: '等待你的确认或授权' }).waitFor();

      // Patrol anomaly card renders with @督办巡检 tag, category chip and a real 4-column report.
      const patrol = page.getByTestId('supervision-patrol-card');
      await patrol.waitFor({ timeout: 10_000 });
      await patrol.locator('.tsup-patrol-tag', { hasText: '@督办巡检' }).waitFor();
      await patrol.locator('.tsup-patrol-chip', { hasText: '巡检发现异常' }).waitFor();
      const patrolBody = patrol.locator('.tsup-patrol-body');
      const toggle = patrol.locator('.tsup-patrol-toggle');
      const table = patrol.locator('.markdown table').first();
      const heading = patrol.locator('.markdown h3').first();
      await table.waitFor({ state: 'attached' });
      assert.equal(await table.locator('thead th').count(), 4, 'patrol report table must have 4 columns');

      const normalTypography = await page.locator('.row.assistant .markdown').evaluateAll((nodes) => {
        const el = nodes.find((node) => !node.closest('.tsup-patrol-card'));
        if (!el) return null;
        const style = getComputedStyle(el);
        return { fontSize: style.fontSize, lineHeight: style.lineHeight };
      });
      assert.ok(normalTypography, 'an ordinary assistant answer should provide the typography baseline');

      const measure = () => patrol.evaluate((el) => {
        const body = el.querySelector('.tsup-patrol-body');
        const tableEl = el.querySelector('.tsup-patrol-body table');
        const scrollEl = el.querySelector('.tsup-patrol-body .md-table-wrap') || tableEl;
        const thread = el.closest('.thread');
        const cardStyle = getComputedStyle(el);
        const bodyStyle = getComputedStyle(body);
        const tableStyle = getComputedStyle(scrollEl);
        const cardRect = el.getBoundingClientRect();
        const tableRect = scrollEl.getBoundingClientRect();
        return {
          cardWidth: cardRect.width,
          cardClientWidth: el.clientWidth,
          cardScrollWidth: el.scrollWidth,
          threadWidth: thread.getBoundingClientRect().width,
          bodyHeight: body.getBoundingClientRect().height,
          fontSize: bodyStyle.fontSize,
          lineHeight: bodyStyle.lineHeight,
          paddingLeft: parseFloat(cardStyle.paddingLeft),
          tableLeft: tableRect.left - cardRect.left,
          tableRight: cardRect.right - tableRect.right,
          tableClientWidth: scrollEl.clientWidth,
          tableScrollWidth: scrollEl.scrollWidth,
          tableOverflowX: tableStyle.overflowX,
          pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        };
      });

      // Collapsed by default: full conversation-column width and ordinary assistant body type.
      assert.match(await patrolBody.getAttribute('class'), /\bclamped\b/);
      assert.equal(await heading.isVisible(), false, 'collapsed preview keeps the first paragraph, not the heading');
      assert.equal(await table.isVisible(), false, 'collapsed preview hides the table instead of cutting through it');
      await patrol.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(120);
      const collapsed = await measure();
      assert.ok(Math.abs(collapsed.cardWidth - collapsed.threadWidth) <= 1,
        `card ${collapsed.cardWidth} should fill thread ${collapsed.threadWidth}`);
      assert.ok(collapsed.cardWidth > (mobile ? 300 : 700), `unexpected narrow card: ${collapsed.cardWidth}`);
      assert.equal(collapsed.fontSize, normalTypography.fontSize, 'patrol body must use ordinary answer font size');
      assert.equal(collapsed.lineHeight, normalTypography.lineHeight, 'patrol body must use ordinary answer line height');
      assert.equal(collapsed.pageOverflow, false, 'collapsed patrol must not overflow the page');
      assert.ok(collapsed.cardScrollWidth <= collapsed.cardClientWidth + 1, 'collapsed content must not leak out of the card');
      await page.screenshot({ path: join(outDir, `patrol-${name}-collapsed-light.png`) });
      await patrol.screenshot({ path: join(outDir, `patrol-${name}-collapsed-card-light.png`) });

      // Expanded: the table stays inside the card and scrolls internally if the phone is too narrow.
      await toggle.click();
      await page.waitForFunction(() => !document.querySelector('.tsup-patrol-body.clamped'));
      await patrol.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(120);
      const expanded = await measure();
      assert.match(await toggle.innerText(), /收起/);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      assert.equal(await heading.isVisible(), true, 'expanded report shows its heading');
      assert.ok(expanded.bodyHeight > collapsed.bodyHeight + 8, 'expanded report should be taller than the clamp');
      assert.ok(Math.abs(expanded.cardWidth - collapsed.cardWidth) <= 1, 'expanding must not change card width');
      assert.ok(expanded.tableLeft >= expanded.paddingLeft - 1, 'table starts inside card padding');
      assert.ok(expanded.tableRight >= expanded.paddingLeft - 1, 'table ends inside card padding');
      assert.equal(expanded.pageOverflow, false, 'expanded table must not overflow the page');
      assert.ok(expanded.cardScrollWidth <= expanded.cardClientWidth + 1, 'expanded table must not leak out of the card');
      assert.equal(expanded.tableOverflowX, 'auto');
      if (!mobile) {
        assert.ok(expanded.tableScrollWidth <= expanded.tableClientWidth + 1,
          `desktop 4-column table should fit without inner scrolling: ${expanded.tableScrollWidth}/${expanded.tableClientWidth}`);
      } else {
        assert.ok(expanded.tableScrollWidth > expanded.tableClientWidth + 1,
          `phone 4-column table should keep its minimum width and scroll internally: ${expanded.tableScrollWidth}/${expanded.tableClientWidth}`);
        const tableFrame = patrol.locator('.md-table-wrap');
        const scrollLeft = await tableFrame.evaluate((el) => {
          el.scrollLeft = 80;
          return el.scrollLeft;
        });
        assert.ok(scrollLeft > 0, 'phone table frame must actually scroll horizontally');
        await tableFrame.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
        const fourthVisible = await table.locator('th').nth(3).evaluate((th) => {
          const frame = th.closest('.md-table-wrap').getBoundingClientRect();
          const cell = th.getBoundingClientRect();
          return cell.left >= frame.left - 1 && cell.right <= frame.right + 1;
        });
        assert.equal(fourthVisible, true, 'scrolling the phone table right must reveal the fourth column');
        await patrol.screenshot({ path: join(outDir, 'patrol-phone-table-right-light.png') });
        await tableFrame.evaluate((el) => { el.scrollLeft = 0; });
      }
      const stableHeight = await patrolBody.evaluate((el) => new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(el.getBoundingClientRect().height)));
      }));
      assert.ok(Math.abs(stableHeight - expanded.bodyHeight) <= 1, 'expanded card height should be stable');
      await page.screenshot({ path: join(outDir, `patrol-${name}-expanded-light.png`) });
      await patrol.screenshot({ path: join(outDir, `patrol-${name}-expanded-card-light.png`) });

      if (!mobile) {
        // Exercise both ends of the desktop reading measure without depending on sidebar breakpoints.
        const main = page.locator('.main');
        for (const width of [780, 960]) {
          await main.evaluate((el, w) => el.style.setProperty('--content-w', `${w}px`), width);
          await page.waitForFunction((w) => {
            const thread = document.querySelector('.thread');
            return thread && Math.abs(thread.getBoundingClientRect().width - w) <= 2;
          }, width, { timeout: 5000 });
          const fit = await measure();
          assert.ok(Math.abs(fit.cardWidth - fit.threadWidth) <= 1, `${width}px: card fills the column`);
          assert.ok(fit.tableScrollWidth <= fit.tableClientWidth + 1,
            `${width}px column should show the 4-column table without inner scrolling: ${fit.tableScrollWidth}/${fit.tableClientWidth}`);
          assert.equal(fit.pageOverflow, false, `${width}px: no page overflow`);
        }
        await main.evaluate((el) => el.style.removeProperty('--content-w'));
        await page.waitForFunction(() => {
          const card = document.querySelector('.tsup-patrol-card');
          return card && card.getBoundingClientRect().width > 850;
        }, null, { timeout: 5000 });
        await page.waitForTimeout(150);
      }

      // The pending request is either in the dock or, on trees with the global queue, the bar above the composer.
      await page.waitForFunction(() => Boolean(
        document.querySelector('.pdecision-bar')
        || document.querySelector('.tsup-dock-pill.is-needs.attention'),
      ));
      const geom = await page.evaluate(() => ({
        bg: getComputedStyle(document.body).backgroundColor,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      }));
      assert.equal(geom.bg, 'rgb(255, 255, 255)');
      assert.equal(geom.overflow, false);
      await page.screenshot({ path: join(outDir, `supervision-${name}-light.png`) });

      // Dark expanded and collapsed states use the same geometry.
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await page.waitForTimeout(160);
      await patrol.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: join(outDir, `patrol-${name}-expanded-dark.png`) });
      await patrol.screenshot({ path: join(outDir, `patrol-${name}-expanded-card-dark.png`) });
      await toggle.click();
      await page.waitForFunction(() => document.querySelector('.tsup-patrol-body.clamped'));
      await patrol.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(120);
      assert.match(await toggle.innerText(), /展开/);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      const darkCollapsed = await measure();
      assert.equal(darkCollapsed.pageOverflow, false);
      assert.ok(Math.abs(darkCollapsed.cardWidth - collapsed.cardWidth) <= 1);
      await page.screenshot({ path: join(outDir, `patrol-${name}-collapsed-dark.png`) });
      await patrol.screenshot({ path: join(outDir, `patrol-${name}-collapsed-card-dark.png`) });
    } finally {
      await ctx.close();
    }
  }
});
