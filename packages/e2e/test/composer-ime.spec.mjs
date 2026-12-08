import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startDaemon, openUi, launchBrowser } from '../harness.mjs';

let daemon;
let browser;
let page;

before(async () => {
  daemon = await startDaemon();
  browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  page = await context.newPage();
});

after(async () => {
  await browser?.close();
  await daemon?.stop();
});

test('IME confirmation Enter keeps the draft while an ordinary Enter sends it', async () => {
  await openUi(page, daemon);
  await page.locator('.composer .context-btn').first().click();
  await page.getByRole('menuitemradio', { name: /pi/ }).click();

  const input = page.locator('.composer textarea');
  await input.fill('输入法确认');
  await input.evaluate((element) => {
    // Safari can end composition before keydown, but keeps the legacy IME key code.
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, 'keyCode', { value: 229 });
    element.dispatchEvent(event);
  });

  await page.waitForTimeout(100);
  assert.equal(await input.inputValue(), '输入法确认', 'IME confirmation must not send the draft');

  await input.press('Enter');
  await page.getByText('hi there 输入法确认').waitFor({ timeout: 20_000 });
});

test('selection comment IME confirmation Enter keeps the card open while ordinary Enter adds the note', async () => {
  await page.evaluate(() => {
    const el = document.querySelector('.main .thread .markdown');
    const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
    const sel = window.getSelection();
    sel.removeAllRanges();
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, 7);
    sel.addRange(range);
  });
  await page.locator('.selection-menu button', { hasText: '注释' }).click();

  const commentInput = page.locator('.selection-comment');
  await commentInput.waitFor({ timeout: 5_000 });
  await commentInput.fill('我们通过lego进行隔离');

  // Safari 风格：compositionend 先触发导致 isComposing=false，但 keyCode 仍为 229。
  await commentInput.evaluate((element) => {
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, 'keyCode', { value: 229 });
    element.dispatchEvent(event);
  });

  // 标准 IME 组合态：isComposing=true 的回车。
  await commentInput.evaluate((element) => {
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    element.dispatchEvent(event);
  });

  // compositionstart/compositionend 期间的 Enter 与 Escape 都不应提交或关闭浮窗。
  await commentInput.evaluate((element) => {
    element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  });

  await page.waitForTimeout(100);
  assert.equal(await commentInput.isVisible(), true, 'IME confirmation must keep the selection comment card open');
  assert.equal(await commentInput.inputValue(), '我们通过lego进行隔离', 'IME confirmation must preserve the typed comment');
  assert.equal(await page.locator('.composer .note-strip').count(), 0, 'IME confirmation must not submit the note');

  await commentInput.press('Enter');
  await commentInput.waitFor({ state: 'detached', timeout: 5_000 });
  await page.locator('.composer .note-quote').waitFor({ timeout: 5_000 });
  assert.equal(await page.locator('.composer .note-comment').innerText(), '我们通过lego进行隔离');
});
