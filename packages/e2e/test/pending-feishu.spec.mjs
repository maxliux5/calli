import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startDaemon, openUi, api, launchBrowser, repoRoot } from '../harness.mjs';

let daemon, browser;
const shots = process.env.CALLI_E2E_SHOTS_DIR;

before(async () => {
  daemon = await startDaemon({ CALLI_AGENTS_JSON: JSON.stringify({ agents: [{ id: 'codex', adapter: 'codex', command: [process.execPath, join(repoRoot, 'daemon/test/fixtures/fake-codex.mjs')] }] }) });
  browser = await launchBrowser();
  if (shots) mkdirSync(shots, { recursive: true });
});
after(async () => { await browser?.close(); await daemon?.stop(); });

async function createThread(title) {
  const response = await api(daemon, '/api/threads', { method: 'POST', body: JSON.stringify({ agent: 'codex', title, cwd: daemon.workdir, permissionMode: 'ask' }) });
  assert.equal(response.status, 201);
  return response.json();
}

async function startApproval(thread) {
  assert.equal((await api(daemon, `/api/threads/${thread.id}/turns`, { method: 'POST', body: JSON.stringify({ text: 'long-approve' }) })).status, 202);
  for (let i = 0; i < 150; i++) {
    const events = await (await api(daemon, `/api/threads/${thread.id}/events`)).json();
    const request = events.find(event => event.type === 'approval.request');
    if (request) return request;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.fail('approval did not arrive');
}

async function openThread(page, thread, mobile) {
  await openUi(page, daemon);
  if (mobile) await page.locator('.menu-btn').click();
  await page.locator('.thread-title', { hasText: thread.title }).first().click();
  await page.locator('.composer textarea').waitFor();
}

const larkFixture = [{
  id: 'om_search_e2e', chatId: 'oc_watch', chatName: 'Sample Data Pipeline', sender: 'Alex Lin',
  at: '2026-12-10T02:00:00.000Z', url: 'https://applink.feishu.cn/client/message/om_search_e2e',
  text: '新批次有 10k 条样例，按链接与文件指纹去重后再看汇总量。', msgType: 'text',
}];

test('global pending bar follows requests from another thread and resolves them on desktop and phone', { timeout: 180000 }, async () => {
  for (const mobile of [false, true]) for (const colorScheme of ['light', 'dark']) {
    const label = `${mobile ? 'phone' : 'desktop'}-${colorScheme}`;
    const source = await createThread(`待审批来源 ${label}`);
    await startApproval(source);
    const target = await createThread(`空闲目标 ${label}`);
    const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 820 }, isMobile: mobile, hasTouch: mobile, colorScheme });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await openThread(page, target, mobile);

      const bar = page.locator('.pdecision-bar');
      await bar.waitFor();
      assert.match(await bar.innerText(), new RegExp(`待审批来源 ${label}`));
      assert.match(await bar.innerText(), /待批准|高风险审批/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${label}: no horizontal overflow`);

      await page.locator('.pdecision-more').click();
      const pop = page.locator('.pdecision-pop');
      await pop.waitFor();
      const bounds = await pop.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width };
      });
      assert.ok(bounds.left >= 0 && bounds.right <= (mobile ? 390 : 1280) + 1, `${label}: popover width ${JSON.stringify(bounds)}`);
      assert.ok(bounds.top >= 0 && bounds.bottom <= (mobile ? 844 : 820) + 1, `${label}: popover stays in viewport ${JSON.stringify(bounds)}`);
      if (shots) await page.screenshot({ path: join(shots, `pending-${label}.png`), animations: 'disabled' });

      await pop.locator('.pdecision-act.primary').first().click();
      await bar.waitFor({ state: 'detached' });
      const queue = await (await api(daemon, '/api/personal/pending')).json();
      assert.equal(queue.total, 0, `${label}: approval resolved through the bar`);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
});

test('assistant composer exposes the same Lark-only dispatch tab', { timeout: 60000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: 'light' });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    await page.route('**/api/personal/channels/lark/search?kind=messages*', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(larkFixture) }));
    await openUi(page, daemon);
    await page.evaluate(() => { location.hash = '#/desk'; });
    await page.locator('.chat-composer .composer').waitFor();
    await page.getByRole('button', { name: '从飞书消息派活', exact: true }).click();
    const tabs = page.getByRole('tab');
    assert.equal(await tabs.count(), 1, 'assistant does not gain unrelated reference kinds');
    await tabs.first().getByText('飞书消息').waitFor();
    await page.getByRole('textbox', { name: '搜索飞书消息关键词' }).fill('去重');
    await page.locator('.lark-result').waitFor();
  } finally {
    await context.close();
  }
});

test('Lark tab searches messages and sends exact source text to the main conversation', { timeout: 90000 }, async () => {
  const thread = await createThread('飞书派活入口');
  for (const mobile of [false, true]) {
    const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 820 }, isMobile: mobile, hasTouch: mobile, colorScheme: 'light' });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      await page.route('**/api/personal/channels/lark/search?kind=messages*', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(larkFixture) }));
      let dispatched = null;
      await page.route('**/api/personal/say', async route => {
        dispatched = route.request().postDataJSON();
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ threadId: 'router-e2e' }) });
      });
      await openThread(page, thread, mobile);
      await page.getByRole('button', { name: '引用会话或目录', exact: true }).click();
      await page.getByRole('tab', { name: /飞书消息/ }).click();
      await page.getByRole('textbox', { name: '搜索飞书消息关键词' }).fill('去重');
      const result = page.locator('.lark-result');
      await result.waitFor();
      assert.match(await result.innerText(), /新批次有 10k 条样例/);
      assert.match(await result.innerText(), /Sample Data Pipeline/);
      if (shots) await page.screenshot({ path: join(shots, `lark-search-${mobile ? 'phone' : 'desktop'}-light.png`), animations: 'disabled' });
      await result.click();
      await page.waitForFunction(() => location.hash === '#/desk');
      assert.ok(dispatched?.text.includes('新批次有 10k 条样例'));
      assert.ok(dispatched?.text.includes('https://applink.feishu.cn/client/message/om_search_e2e'));
    } finally {
      await context.close();
    }
  }
});
