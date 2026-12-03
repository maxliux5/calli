import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startDaemon, openUi, api, launchBrowser } from '../harness.mjs';

let daemon;
let browser;
let page;

const waitTurnDone = async (id, count = 1) => {
  for (let i = 0; i < 200; i++) {
    const [t, evs] = await Promise.all([
      (await api(daemon, `/api/threads/${id}`)).json(),
      (await api(daemon, `/api/threads/${id}/events`)).json(),
    ]);
    if (t.status === 'idle' && evs.filter((e) => e.type === 'turn.done').length >= count) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`thread ${id} did not finish turn ${count}`);
};

before(async () => {
  daemon = await startDaemon();
  browser = await launchBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  page = await ctx.newPage();
});

after(async () => {
  await browser?.close();
  await daemon?.stop();
});

test('Scheme A: flat Fork & Handoff menu, reply-footer (...) handoff, 12px topic drawer icons, promote-to-topic, and phone layout', async () => {
  const root = await (await api(daemon, '/api/threads', { method: 'POST', body: JSON.stringify({ agent: 'pi', cwd: daemon.workdir, title: '主线重构' }) })).json();
  await api(daemon, `/api/threads/${root.id}/turns`, { method: 'POST', body: JSON.stringify({ text: '主线第一轮讨论方案 A 与 C' }) });
  await waitTurnDone(root.id, 1);

  await openUi(page, daemon);
  await page.locator('.sidebar-inner').getByText('主线重构').first().click();
  await page.getByText('hi there 主线第一轮讨论方案 A 与 C').waitFor({ timeout: 10_000 });

  // Page menu has flat top-level "分叉" and "接力继续" (no "分叉与交接" or legacy "交接"), and "复制交接信息" inside "复制".
  await page.locator('.topbar-more').click();
  assert.equal(await page.getByRole('menuitem', { name: '分叉与交接' }).count(), 0);
  assert.equal(await page.getByRole('menuitem', { name: '交接', exact: true }).count(), 0);
  await page.getByRole('menuitem', { name: '分叉', exact: true }).waitFor();
  await page.getByRole('menuitem', { name: '接力继续', exact: true }).waitFor();
  await page.getByRole('menuitem', { name: '复制' }).click();
  await page.locator('.menu-branch').getByRole('menuitem', { name: '复制交接信息' }).waitFor();
  await page.keyboard.press('Escape');

  // Reply-footer (...) menu contains "接力继续" right beside the thumb.
  await page.locator('.message-actions button[aria-label="更多消息操作"]').last().click();
  await page.getByRole('menuitem', { name: '接力继续', exact: true }).click();
  const card = page.locator('.fork-subchat-dialog');
  await card.waitFor();

  // Codex composer sheet: clean "接力继续" heading, no jargon, 2 buttons.
  assert.equal((await card.locator('#fork-card-title').innerText()).trim(), '接力继续');
  assert.equal(await card.getByText(/轻量|省 Token/).count(), 0);
  await card.getByRole('button', { name: '接力继续' }).waitFor();
  await card.getByRole('button', { name: '取消' }).waitFor();

  const shotDir = process.env.CALLI_FORK_SHOTS;
  if (shotDir) {
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${shotDir}/card-light.png`, animations: 'disabled' });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${shotDir}/card-dark.png`, animations: 'disabled' });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  }

  // Typing a note inside the composer switches the primary button to "接力并发送".
  await card.locator('.fork-composer textarea').fill('子话题讨论');
  await card.getByRole('button', { name: '接力并发送' }).click();
  await card.waitFor({ state: 'detached', timeout: 10_000 });

  // Opens new handoff thread nested under parent topic with 12px handoff icon; anchor never leaks.
  await page.locator('.markdown').filter({ hasText: '子话题讨论' }).last().waitFor({ timeout: 10_000 });
  assert.equal(await page.locator('.row.user').count(), 1, 'no root turns replayed');
  assert.equal(await page.locator('.row.user').filter({ hasText: '<calli-fork-anchor>' }).count(), 0);
  await page.locator('.sidebar-inner .handover-member .handover-member-badge .fork-kind-ico[aria-label="接力继续"]').first().waitFor({ timeout: 10_000 });
  await page.locator('.sidebar-inner .handover-member', { hasText: '子话题讨论' }).locator('.handover-member-badge .agent-mark').first().waitFor({ timeout: 5_000 });

  // Reopen from root via topbar ... -> 接力继续, switch Agent to agy, and click "接力继续".
  await page.locator('.sidebar-inner').getByText('主线重构').first().click();
  await page.locator('.topbar-more').click();
  await page.getByRole('menuitem', { name: '接力继续', exact: true }).click();
  await card.waitFor();
  await card.locator('.fork-composer-bar .agent-btn').click();
  await page.locator('.pop-panel .pop-item', { hasText: /Antigravity|agy/i }).first().click();
  await card.getByRole('button', { name: '接力继续' }).click();
  await card.waitFor({ state: 'detached', timeout: 10_000 });

  // Continues immediately on the switched agent (agy) with 0-token anchor + paired calli history.
  await page.locator('.topbar-title', { hasText: '主线重构（继续）' }).waitFor({ timeout: 10_000 });
  await page.locator('.sidebar-inner .handover-member', { hasText: '主线重构（继续）' }).locator('.agent-mark[aria-label*="Antigravity"]').first().waitFor({ timeout: 5_000 });
  await page.locator('.markdown').filter({ hasText: 'echo:接着上面的事情继续做' }).last().waitFor({ timeout: 10_000 });
  assert.equal(await page.locator('.row.user').filter({ hasText: '<calli-fork-anchor>' }).count(), 0);

  const allThreads = await (await api(daemon, '/api/threads')).json();
  const continued = allThreads.find((t) => t.title === '主线重构（继续）');
  assert.ok(continued, 'continued handoff thread exists');
  assert.equal(continued.agent, 'agy');
  assert.equal(continued.forkGroup, root.id);
  assert.equal(continued.forkKind, 'handoff');
  const contEvents = await (await api(daemon, `/api/threads/${continued.id}/events`)).json();
  const firstStart = contEvents.find((e) => e.type === 'turn.started');
  assert.match(String(firstStart.data.text), /<calli-fork-anchor>/);
  assert.match(String(firstStart.data.text), /主线第一轮讨论方案 A 与 C/);
  assert.match(String(firstStart.data.text), new RegExp(`calli history ${root.id} --turns 6`));

  // Promote a derived child out to a standalone top-level topic via right-click menu.
  const childRow = page.locator('.sidebar-inner .handover-member', { hasText: '子话题讨论' }).first();
  await childRow.click({ button: 'right' });
  await page.locator('.menu-float').getByRole('menuitem', { name: '移出为独立话题', exact: true }).click();
  await page.locator('.sidebar-inner .thread-row', { hasText: '子话题讨论' }).first().waitFor({ timeout: 10_000 });

  // Phone viewport check: open card on 390px phone in light & dark, verify zero horizontal overflow.
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const pPage = await phoneCtx.newPage();
    await openUi(pPage, daemon);
    await pPage.locator('.topbar button').first().click();
    await pPage.locator('.sidebar-inner').getByText('主线重构').first().click();
    await pPage.locator('.topbar-more').click();
    await pPage.getByRole('menuitem', { name: '接力继续', exact: true }).click();
    await pPage.locator('.fork-subchat-dialog').waitFor();
    assert.equal(await pPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'no horizontal overflow on phone card');
    if (shotDir) {
      await pPage.waitForTimeout(300);
      await pPage.screenshot({ path: `${shotDir}/phone-card-light.png`, animations: 'disabled' });
      await pPage.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await pPage.waitForTimeout(200);
      await pPage.screenshot({ path: `${shotDir}/phone-card-dark.png`, animations: 'disabled' });
    }
  } finally {
    await phoneCtx.close();
  }
});

test('reply-footer fork icon does Codex 1-click native fork and nests under parent topic with 12px fork icon', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  execFileSync('git', ['init', '-b', 'main'], { cwd: daemon.workdir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: daemon.workdir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: daemon.workdir, stdio: 'ignore' });
  writeFileSync(join(daemon.workdir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: daemon.workdir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: daemon.workdir, stdio: 'ignore' });

  const topic = await (await api(daemon, '/api/threads', { method: 'POST', body: JSON.stringify({ agent: 'pi', cwd: daemon.workdir, title: '两轮对话' }) })).json();
  await api(daemon, `/api/threads/${topic.id}/turns`, { method: 'POST', body: JSON.stringify({ text: '第一轮问题' }) });
  await waitTurnDone(topic.id, 1);

  await openUi(page, daemon);
  await page.locator('.sidebar-inner').getByText('两轮对话').first().click();
  await page.getByText('hi there 第一轮问题').waitFor({ timeout: 10_000 });

  // Clicking reply-footer fork icon performs 1-click native fork with zero modal, grouped under parent topic.
  await page.locator('.message-actions button[aria-label="分叉"]').last().click();
  assert.equal(await page.locator('.fork-subchat-dialog').count(), 0);
  await page.locator('.topbar-title', { hasText: '两轮对话（分叉）' }).waitFor({ timeout: 10_000 });
  await page.getByText('hi there 第一轮问题').waitFor({ timeout: 5_000 });
  const topicToggle = page.locator('.sidebar-inner .handover-group', { hasText: '两轮对话' }).locator('.handover-toggle').first();
  await topicToggle.locator('.stack-line .stack-chip').first().waitFor({ timeout: 5_000 });
  assert.equal(await topicToggle.getByText(/并行/).count(), 0, 'drawer toggle uses Coding Agent icon stack instead of text label');
  await page.locator('.sidebar-inner .handover-member .fork-kind-ico[aria-label="原生分叉"]').first().waitFor({ timeout: 5_000 });
  await page.locator('.sidebar-inner .handover-member', { hasText: '两轮对话（分叉）' }).locator('.agent-mark').first().waitFor({ timeout: 5_000 });

  const forked = (await (await api(daemon, '/api/threads')).json()).find((t) => t.title === '两轮对话（分叉）');
  assert.equal(forked.forkGroup, topic.id);
  assert.equal(forked.forkKind, 'fork');
});

test('handoff works while running, fork is disabled in menu, and quick done / swipe-right-to-done keep working', { timeout: 120_000 }, async () => {
  const runningThread = await (await api(daemon, '/api/threads', {
    method: 'POST',
    body: JSON.stringify({ agent: 'pi', cwd: daemon.workdir, title: '长任务主线' }),
  })).json();
  await api(daemon, `/api/threads/${runningThread.id}/turns`, { method: 'POST', body: JSON.stringify({ text: '第一轮结果' }) });
  await waitTurnDone(runningThread.id, 1);
  await api(daemon, `/api/threads/${runningThread.id}/turns`, { method: 'POST', body: JSON.stringify({ text: 'slow 持续运行中' }) });
  for (let i = 0; i < 100; i++) {
    const t = await (await api(daemon, `/api/threads/${runningThread.id}`)).json();
    if (t.status === 'running') break;
    await new Promise((r) => setTimeout(r, 20));
  }

  try {
    await openUi(page, daemon);
    await page.locator('.sidebar-inner').getByText('长任务主线').first().click();
    await page.getByText('hi there 第一轮结果').waitFor({ timeout: 10_000 });

    // While running: top-level "分叉" is disabled, while "接力继续" is enabled.
    await page.locator('.topbar-more').click();
    assert.equal(await page.getByRole('menuitem', { name: '分叉', exact: true }).isDisabled(), true);
    const handoffMenu = page.getByRole('menuitem', { name: '接力继续', exact: true });
    assert.equal(await handoffMenu.isDisabled(), false);
    await handoffMenu.click();

    const card = page.locator('.fork-subchat-dialog');
    await card.waitFor();
    await card.locator('.fork-composer textarea').fill('运行中子话题');
    await card.getByRole('button', { name: '接力并发送' }).click();
    await card.waitFor({ state: 'detached', timeout: 10_000 });
    await page.locator('.markdown').filter({ hasText: '运行中子话题' }).last().waitFor({ timeout: 10_000 });

    // Sidebar context menu opens "接力继续" while source is running.
    const rootRow = page.locator('.sidebar-inner .thread-row', { hasText: '长任务主线' }).first();
    await rootRow.hover();
    await rootRow.locator('.row-quick[aria-label="标记为已完成"]').waitFor({ timeout: 5_000 });
    await rootRow.click({ button: 'right' });
    await page.locator('.menu-float').getByRole('menuitem', { name: '接力继续', exact: true }).click();
    await card.waitFor({ timeout: 5_000 });
    await card.getByRole('button', { name: '取消' }).click();
    await card.waitFor({ state: 'detached', timeout: 5_000 });

    // Mobile swipe-right to mark done still works cleanly.
    const swipeTarget = await (await api(daemon, '/api/threads', {
      method: 'POST',
      body: JSON.stringify({ agent: 'pi', cwd: daemon.workdir, title: '手机右滑完成测试' }),
    })).json();
    const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const pPage = await phoneCtx.newPage();
      await openUi(pPage, daemon);
      await pPage.locator('.topbar button').first().click();
      const mRow = pPage.locator('.sidebar-inner .thread-row', { hasText: '手机右滑完成测试' }).first();
      await mRow.waitFor({ timeout: 10_000 });
      await mRow.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const y = rect.top + rect.height / 2;
        const touch = (x) => new Touch({ identifier: 1, target: el, clientX: x, clientY: y, pageX: x, pageY: y });
        el.dispatchEvent(new TouchEvent('touchstart', { touches: [touch(60)], targetTouches: [touch(60)], changedTouches: [touch(60)], bubbles: true, cancelable: true }));
        for (let i = 1; i <= 6; i++) {
          const x = 60 + (95 * i) / 6;
          el.dispatchEvent(new TouchEvent('touchmove', { touches: [touch(x)], targetTouches: [touch(x)], changedTouches: [touch(x)], bubbles: true, cancelable: true }));
        }
        el.dispatchEvent(new TouchEvent('touchend', { touches: [], targetTouches: [], changedTouches: [touch(155)], bubbles: true, cancelable: true }));
      });
      await pPage.waitForFunction(async (id) => {
        const res = await fetch(`/api/threads/${id}`, { headers: { Authorization: `Bearer ${localStorage.getItem('calli.token')}` } });
        return Boolean((await res.json()).doneAt);
      }, swipeTarget.id, { timeout: 10_000 });
    } finally {
      await phoneCtx.close();
    }
  } finally {
    await api(daemon, `/api/threads/${runningThread.id}/cancel`, { method: 'POST' }).catch(() => undefined);
  }
});

test('handoff dialog supports pasting and picking images, blocks text-only models, and sends image-only handoffs', async () => {
  const PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const root = await (await api(daemon, '/api/threads', { method: 'POST', body: JSON.stringify({ agent: 'pi', cwd: daemon.workdir, title: '接力贴图主线' }) })).json();
  await api(daemon, `/api/threads/${root.id}/turns`, { method: 'POST', body: JSON.stringify({ text: '主线先分析截图上下文' }) });
  await waitTurnDone(root.id, 1);

  await openUi(page, daemon);
  await page.locator('.sidebar-inner').getByText('接力贴图主线').first().click();
  await page.getByText('hi there 主线先分析截图上下文').waitFor({ timeout: 10_000 });

  await page.locator('.topbar-more').click();
  await page.getByRole('menuitem', { name: '接力继续', exact: true }).click();
  const card = page.locator('.fork-subchat-dialog');
  await card.waitFor();

  // Wait for pi models to load so image-capability checks reflect the catalog.
  await card.locator('.fork-composer-model').click();
  await page.locator('.pop-panel .pop-item', { hasText: 'Plain' }).waitFor({ timeout: 5_000 });
  await page.keyboard.press('Escape');

  // Paste an image immediately into the dialog (without clicking textarea first).
  await card.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'pasted.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, PNG_1X1_B64);

  await card.locator('.fork-composer .attachments .attachment img').first().waitFor({ timeout: 5_000 });
  await card.getByRole('button', { name: '接力并发送' }).waitFor({ timeout: 5_000 });

  // Switching to text-only model Plain blocks sending images and surfaces the same warning as Composer.
  await card.locator('.fork-composer-model').click();
  await page.locator('.pop-panel .pop-item', { hasText: 'Plain' }).click();
  const alert = card.locator('.fork-image-note[role="alert"]');
  await alert.waitFor({ timeout: 5_000 });
  assert.match(await alert.innerText(), /Plain/);
  assert.equal(await card.getByRole('button', { name: '接力并发送' }).isDisabled(), true);
  assert.equal(await card.locator('.fork-attach-btn').isDisabled(), true);

  // Switching back to default model clears the warning and re-enables sending.
  await card.locator('.fork-composer-model').click();
  await page.locator('.pop-panel .pop-item', { hasText: '默认' }).click();
  assert.equal(await card.locator('.fork-image-note[role="alert"]').count(), 0);
  assert.equal(await card.getByRole('button', { name: '接力并发送' }).isDisabled(), false);

  // Removing the pasted image returns the button to plain "接力继续".
  await card.locator('.fork-composer .attachment-remove').first().click();
  assert.equal(await card.locator('.fork-composer .attachment').count(), 0);
  await card.getByRole('button', { name: '接力继续' }).waitFor({ timeout: 5_000 });

  // Pick an image via file input with empty textarea (image-only handoff) and send.
  await card.locator('input[type="file"]').setInputFiles({
    name: 'picked.png',
    mimeType: 'image/png',
    buffer: Buffer.from(PNG_1X1_B64, 'base64'),
  });
  await card.locator('.fork-composer .attachments .attachment img').first().waitFor({ timeout: 5_000 });
  const sendBtn = card.getByRole('button', { name: '接力并发送' });
  await sendBtn.waitFor({ timeout: 5_000 });
  await sendBtn.click();
  await card.waitFor({ state: 'detached', timeout: 10_000 });

  await page.locator('.topbar-title', { hasText: '接力贴图主线（继续）' }).waitFor({ timeout: 10_000 });
  await page.locator('.row.user .sent-images img').first().waitFor({ timeout: 10_000 });
  assert.equal(await page.locator('.row.user').filter({ hasText: '<calli-fork-anchor>' }).count(), 0);

  const created = (await (await api(daemon, '/api/threads')).json()).find((t) => t.title === '接力贴图主线（继续）');
  assert.ok(created, 'image-only handoff thread exists');
  await waitTurnDone(created.id, 1);
  const events = await (await api(daemon, `/api/threads/${created.id}/events`)).json();
  const start = events.find((e) => e.type === 'turn.started');
  assert.equal(start?.data?.images?.length, 1);
  assert.match(String(start?.data?.text ?? ''), /<calli-fork-anchor>/);
});

test('handoff dialog lets users pick thinking effort and paste portable thread references', async () => {
  const external = await (await api(daemon, '/api/threads', {
    method: 'POST',
    body: JSON.stringify({ agent: 'pi', cwd: daemon.workdir, title: '被引用外部会话' }),
  })).json();
  await api(daemon, `/api/threads/${external.id}/turns`, {
    method: 'POST',
    body: JSON.stringify({ text: '外部会话关键结论' }),
  });
  await waitTurnDone(external.id, 1);

  const root = await (await api(daemon, '/api/threads', {
    method: 'POST',
    body: JSON.stringify({ agent: 'pi', cwd: daemon.workdir, title: '思考程度与引用测试主线', model: 'fake/think', effort: 'low' }),
  })).json();
  await api(daemon, `/api/threads/${root.id}/turns`, {
    method: 'POST',
    body: JSON.stringify({ text: '主线先聊第一轮' }),
  });
  await waitTurnDone(root.id, 1);

  const info = await (await api(daemon, '/api/context-references/machine')).json();
  await openUi(page, daemon);
  await page.locator('.sidebar-inner').getByText('思考程度与引用测试主线').first().click();
  await page.getByText('hi there 主线先聊第一轮').waitFor({ timeout: 10_000 });

  await page.locator('.topbar-more').click();
  await page.getByRole('menuitem', { name: '接力继续', exact: true }).click();
  const card = page.locator('.fork-subchat-dialog');
  await card.waitFor();

  // Switch thinking effort from low -> high in the dialog toolbar.
  await card.locator('.fork-composer-effort').click();
  await page.locator('.pop-panel [role="menuitemradio"]', { hasText: /高|high/i }).first().click();

  // Paste a portable Calli thread pointer into the dialog textarea and verify it becomes a chip.
  const pointerText = `Calli: 被引用外部会话\ncalli://thread/${external.id}?machine=${encodeURIComponent(info.machineId)}`;
  await card.locator('.fork-composer textarea').evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, pointerText);
  await card.locator('.context-reference', { hasText: '被引用外部会话' }).waitFor({ timeout: 5_000 });

  await card.locator('.fork-composer textarea').fill('带着高思考和外部引用继续');
  await card.getByRole('button', { name: '接力并发送' }).click();
  await card.waitFor({ state: 'detached', timeout: 10_000 });

  const child = (await (await api(daemon, '/api/threads')).json()).find((t) => t.title === '带着高思考和外部引用继续');
  assert.ok(child, 'handoff thread created');
  assert.equal(child.effort, 'high');
  await waitTurnDone(child.id, 1);
  const events = await (await api(daemon, `/api/threads/${child.id}/events`)).json();
  const start = events.find((e) => e.type === 'turn.started');
  assert.match(String(start?.data?.text ?? ''), /calli references /);
});
