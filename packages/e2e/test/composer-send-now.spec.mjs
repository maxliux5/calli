import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startDaemon, openUi, api, launchBrowser } from '../harness.mjs';

let daemon;
let browser;

before(async () => {
  daemon = await startDaemon();
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await daemon?.stop();
});

const waitIdle = async (threadId) => {
  for (let i = 0; i < 300; i++) {
    const t = await (await api(daemon, `/api/threads/${threadId}`)).json();
    if (t.status !== 'running' && t.queued.length === 0) return t;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`thread ${threadId} did not settle`);
};

const turnTexts = async (threadId) => {
  const evs = await (await api(daemon, `/api/threads/${threadId}/events`)).json();
  return evs
    .filter((e) => e.type === 'turn.started')
    .map((e) => String(e.data.displayText ?? e.data.text ?? '').split('\n\n<calli-')[0].trim());
};

test('Cmd/Ctrl+Enter interrupts running turn to send immediately ahead of queue, while Shift+Enter and IME stay safe', { timeout: 120_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  try {
    const thread = await (await api(daemon, '/api/threads', {
      method: 'POST',
      body: JSON.stringify({ agent: 'pi', cwd: daemon.workdir, title: '快捷键插队测试' }),
    })).json();

    await openUi(page, daemon);
    await page.evaluate((id) => { location.hash = `#/thread/${id}`; }, thread.id);

    const textarea = page.locator('.composer textarea').last();
    await textarea.waitFor();

    // 1. When idle, Meta+Enter sends immediately.
    await textarea.click();
    await textarea.fill('idle cmd enter');
    await textarea.press('Meta+Enter');
    await page.getByText('hi there idle cmd enter').waitFor({ timeout: 10_000 });
    await waitIdle(thread.id);

    // 2. Start a slow running turn and queue one normal message with plain Enter.
    await textarea.click();
    await textarea.fill('slow base turn');
    await textarea.press('Enter');
    await page.locator('.composer .send-btn.stop').waitFor({ timeout: 10_000 });

    await textarea.fill('queued later');
    await textarea.press('Enter');
    await page.locator('.composer .queue-item', { hasText: 'queued later' }).waitFor({ timeout: 10_000 });

    // 3. Shift+Enter inserts a newline without sending; IME Meta+Enter does not send.
    await textarea.fill('cut line1');
    await textarea.press('Shift+Enter');
    await textarea.type('line2');
    assert.equal(await textarea.inputValue(), 'cut line1\nline2');
    await textarea.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'x' }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, isComposing: true, bubbles: true, cancelable: true }));
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'x' }));
    });
    assert.equal(await textarea.inputValue(), 'cut line1\nline2', 'IME Meta+Enter must not submit prematurely');

    // 4. Meta+Enter interrupts the slow turn and runs ahead of "queued later".
    await textarea.press('Meta+Enter');
    await waitIdle(thread.id);

    const texts = await turnTexts(thread.id);
    assert.deepEqual(texts, ['idle cmd enter', 'slow base turn', 'cut line1\nline2', 'queued later']);

    // 5. Control+Enter also interrupts and cuts ahead of a waiting message.
    await textarea.fill('slow second');
    await textarea.press('Enter');
    await page.locator('.composer .send-btn.stop').waitFor({ timeout: 10_000 });
    await textarea.fill('queued second');
    await textarea.press('Enter');
    await page.locator('.composer .queue-item', { hasText: 'queued second' }).waitFor({ timeout: 10_000 });

    await textarea.fill('ctrl cut-in');
    await textarea.press('Control+Enter');
    await waitIdle(thread.id);

    const texts2 = await turnTexts(thread.id);
    assert.deepEqual(texts2.slice(-3), ['slow second', 'ctrl cut-in', 'queued second']);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
