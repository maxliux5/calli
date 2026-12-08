// Quoting a selected passage into the composer, and asking about one in the side chat.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startDaemon, openUi, launchBrowser, api } from '../harness.mjs';

let daemon;
let browser;
let page;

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

/** Picks out the first characters of the thread's first answer, the way a pointer drag would. */
async function selectStartOfAnswer(count) {
  await page.evaluate((n) => {
    const el = document.querySelector('.main .thread .markdown');
    const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
    const sel = window.getSelection();
    sel.removeAllRanges();
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, n);
    sel.addRange(range);
  }, count);
}

test('a selection in the answer becomes a quote in the composer and in the sent message', async () => {
  await openUi(page, daemon);
  await page.locator('.composer .context-btn').first().click();
  await page.getByRole('menuitemradio', { name: /^pi/ }).click();
  await page.locator('.composer textarea').click();
  await page.keyboard.type('quoteselect');
  await page.keyboard.press('Enter');
  await page.getByText('hi there quoteselect').waitFor({ timeout: 15_000 });

  await selectStartOfAnswer(7);
  await page.locator('.selection-menu').waitFor({ timeout: 5_000 });
  assert.equal(await page.locator('.selection-menu').innerText(), '注释\n拷贝\n在侧边栏提问');

  // Quoting closes the menu and parks the passage above what is typed.
  await page.locator('.selection-menu button', { hasText: '注释' }).click();
  await page.locator('.selection-add').click();
  await page.locator('.composer .note-quote').waitFor({ timeout: 5_000 });
  assert.equal(await page.locator('.composer .note-quote').innerText(), 'hi ther');
  assert.equal(await page.locator('.selection-menu').count(), 0);

  await page.locator('.composer textarea').click();
  await page.keyboard.type('why so');
  await page.keyboard.press('Enter');
  await page.locator('.row.user .notes-chip').last().click();
  await page.locator('.row.user .note-quote').last().waitFor({ timeout: 5_000 });
  assert.equal(await page.locator('.row.user .note-quote').last().innerText(), 'hi ther');
  assert.equal(await page.locator('.row.user .bubble').last().innerText(), 'why so');
  // Wait for the turn to finish: the side chat in the next test forks this thread, and a fork
  // has to wait for a running turn.
  await page.waitForFunction(
    () => [...document.querySelectorAll('.main .thread .markdown')].some((m) => m.textContent?.includes('hi there [注释 1]')),
    null,
    { timeout: 15_000 },
  );
});

test('a note number stays out of the glass bars the conversation scrolls under', async () => {
  // Root navigation starts a new thread; explicitly reopen the source created above.
  await openUi(page, daemon);
  await page.locator('.sidebar .thread-title').first().click();
  await page.getByText('hi there quoteselect').first().waitFor({ timeout: 15_000 });
  await selectStartOfAnswer(7);
  await page.locator('.selection-menu button', { hasText: '注释' }).click();
  await page.locator('.selection-add').click();
  await page.locator('.note-mark').waitFor({ timeout: 5_000 });

  // Give the thread room to scroll, then slide the passage up under the top bar.
  await page.evaluate(() => {
    const scroller = document.querySelector('.main > .scroller');
    const spacer = document.createElement('div');
    spacer.style.height = '3000px';
    scroller.appendChild(spacer);
  });
  const topbar = await page.locator('.main > .topbar').boundingBox();
  await page.evaluate((barBottom) => {
    const scroller = document.querySelector('.main > .scroller');
    const mark = document.querySelector('.note-mark').getBoundingClientRect();
    scroller.scrollTop += mark.top + mark.height / 2 - (barBottom - 10);
  }, topbar.y + topbar.height);
  await page.waitForFunction(() => !document.querySelector('.note-mark'), null, { timeout: 5_000 });

  // And back in the readable area it returns.
  await page.evaluate(() => { document.querySelector('.main > .scroller').scrollTop = 0; });
  await page.locator('.note-mark').waitFor({ timeout: 5_000 });
});

test('asking in the side chat opens a thread of its own', async () => {
  const originalAnswer = await page.locator('.main .thread .markdown').first().innerText();
  await selectStartOfAnswer(7);
  await page.locator('.selection-menu').waitFor({ timeout: 5_000 });
  await page.locator('.selection-menu button', { hasText: '在侧边栏提问' }).click();
  await page.locator('.side-chat').waitFor({ timeout: 5_000 });

  // The passage is what the questions are about; nothing exists on the server yet.
  assert.equal(await page.locator('.side-chat-passage').innerText(), 'hi ther');
  assert.equal(await page.locator('.sidebar .thread-row').count(), 1);

  // The side chat starts on the source model but can choose its own before the first question.
  await api(daemon, '/api/draft-model-preferences', {
    method: 'PATCH',
    body: JSON.stringify({ agent: 'pi', model: 'fake/think', effort: 'low' }),
  });
  const sideModel = page.locator('.side-chat .model-control-trigger');
  await sideModel.filter({ hasText: 'Think' }).waitFor({ timeout: 10_000 });
  await sideModel.click();
  await page.locator('.model-control-panel .effort-model').click();
  await page.getByRole('menuitemradio', { name: /^Plain\b/ }).click();
  await page.keyboard.press('Escape');

  await page.locator('.side-chat textarea').click();
  await page.keyboard.type('go on');
  await page.keyboard.press('Enter');

  // The message carries the quote, and the side chat forks the conversation it came from: the
  // agent answers with the full history as context, while the panel shows only what is asked
  // here — one user turn, none of the inherited ones.
  await page.locator('.side-chat .row.user .notes-chip').click();
  await page.locator('.side-chat .row.user .note-quote').waitFor({ timeout: 5_000 });
  assert.equal(await page.locator('.side-chat .row.user .note-quote').innerText(), 'hi ther');
  assert.equal(await page.locator('.side-chat .row.user .bubble').last().innerText(), 'go on');
  assert.equal(await page.locator('.side-chat .row.user').count(), 1, 'inherited turns stay with the agent, not on the panel');
  // The side chat nests under its parent topic drawer instead of cluttering the root list.
  const drawerToggle = page.locator('.sidebar .handover-toggle').first();
  await drawerToggle.waitFor({ timeout: 10_000 });
  assert.equal(await page.locator('.sidebar .thread-row').count(), 1, 'root sidebar keeps only the parent topic');
  const sideThread = (await (await api(daemon, '/api/threads')).json()).find(thread => thread.title === '追问：hi ther');
  assert.equal(sideThread.forkKind, 'ask');
  assert.ok(sideThread.forkGroup, 'side chat is grouped under parent topic');
  assert.equal(sideThread.model, 'fake/plain');

  // After the thread exists, changing the model applies to the same thread rather than a new one,
  // and switching back to a model restores its remembered thinking effort.
  const patched = page.waitForResponse(response => response.request().method() === 'PATCH'
    && new URL(response.url()).pathname === `/api/threads/${sideThread.id}`);
  await sideModel.click();
  await page.getByRole('menuitemradio', { name: /^Think\b/ }).click();
  const patchedThread = await (await patched).json();
  assert.equal(patchedThread.model, 'fake/think');
  assert.equal(patchedThread.effort, 'low');
  assert.equal((await (await api(daemon, '/api/threads')).json()).filter(thread => thread.title === '追问：hi ther').length, 1);
  await page.locator('.side-chat-title').click();
  await page.locator('.model-control-panel').waitFor({ state: 'detached' });

  // The conversation it came from is untouched underneath.
  assert.equal(await page.locator('.main .thread .markdown').first().innerText(), originalAnswer);

  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.side-chat').count(), 0);

  // Expanding the parent topic drawer reveals the nested side chat with its 12px ask icon.
  if ((await drawerToggle.getAttribute('aria-expanded')) !== 'true') await drawerToggle.click();
  const nestedAsk = page.locator('.sidebar .handover-member', { hasText: 'hi ther' }).first();
  await nestedAsk.waitFor({ timeout: 5_000 });
  await nestedAsk.locator('.fork-kind-ico[aria-label="追问"]').waitFor({ timeout: 5_000 });
  assert.match(await nestedAsk.getAttribute('title'), /追问：hi ther/);
});

test('a picture attached to the composer can be looked at full size before sending', async () => {
  await openUi(page, daemon);
  await page.locator('.composer .context-btn').first().click();
  await page.getByRole('menuitemradio', { name: /^pi/ }).click();
  // A one-pixel PNG, the same the fake agent keeps in its canned history.
  const dot = join(daemon.dataDir, 'dot.png');
  writeFileSync(dot, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
  await page.setInputFiles('.composer input[type=file]', dot);
  await page.locator('.attachment img').waitFor({ timeout: 5_000 });

  // Tapping the thumbnail opens the picture over everything; closing it changes nothing.
  await page.locator('.attachment-view').click();
  await page.locator('.lightbox').waitFor({ timeout: 3_000 });
  assert.match(await page.locator('.lightbox img').getAttribute('src'), /^blob:/);
  await page.keyboard.press('Escape');
  await page.locator('.lightbox').waitFor({ state: 'detached', timeout: 3_000 });
  assert.equal(await page.locator('.attachment img').count(), 1);

  // Removing the picture still works without opening the preview.
  await page.locator('.attachment-remove').click();
  await page.locator('.attachment img').waitFor({ state: 'detached', timeout: 3_000 });
});

test('side chat falls back to a referenced thread when native fork fails (e.g. agy running) and surfaces fatal send errors', async () => {
  await openUi(page, daemon);
  await page.locator('.sidebar .thread-title').first().click();
  await page.getByText('hi there quoteselect').first().waitFor({ timeout: 15_000 });

  // 模拟 agy 运行中或本地会话不可克隆导致 /fork 返回 400：点击发送应自动降级并成功发送。
  const rejectFork = (route) => route.fulfill({
    status: 400,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'agy can only fork a whole conversation' }),
  });
  await page.route('**/api/threads/*/fork', rejectFork);
  try {
    await selectStartOfAnswer(7);
    await page.locator('.selection-menu').waitFor({ timeout: 5_000 });
    await page.locator('.selection-menu button', { hasText: '在侧边栏提问' }).click();
    await page.locator('.side-chat').waitFor({ timeout: 5_000 });

    await page.locator('.side-chat textarea').fill('fallback works');
    await page.locator('.side-chat .send-btn').click();
    await page.locator('.side-chat .row.user .bubble').last().waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('.side-chat .row.user .bubble').last().innerText(), 'fallback works');
    assert.equal(await page.locator('.side-chat .side-chat-error').count(), 0);
  } finally {
    await page.unroute('**/api/threads/*/fork', rejectFork);
  }

  await page.keyboard.press('Escape');
  await page.locator('.side-chat').waitFor({ state: 'detached', timeout: 5_000 });

  // 不可降级错误（如创建线程/发消息失败）应在侧边栏内展示可见报错且保留草稿。
  const failCreate = (route) => {
    if (route.request().method() === 'POST') {
      return route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'side chat backend exploded' }),
      });
    }
    return route.continue();
  };
  await page.route('**/api/threads/*/fork', rejectFork);
  await page.route('**/api/threads', failCreate);
  try {
    await selectStartOfAnswer(7);
    await page.locator('.selection-menu').waitFor({ timeout: 5_000 });
    await page.locator('.selection-menu button', { hasText: '在侧边栏提问' }).click();
    await page.locator('.side-chat').waitFor({ timeout: 5_000 });

    await page.locator('.side-chat textarea').fill('keep my draft');
    await page.locator('.side-chat .send-btn').click();
    const errBanner = page.locator('.side-chat .side-chat-error');
    await errBanner.waitFor({ timeout: 5_000 });
    assert.match(await errBanner.innerText(), /side chat backend exploded/);
    assert.equal(await page.locator('.side-chat textarea').inputValue(), 'keep my draft');
  } finally {
    await page.unroute('**/api/threads/*/fork', rejectFork);
    await page.unroute('**/api/threads', failCreate);
  }
});
