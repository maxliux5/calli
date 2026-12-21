import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startDaemon, openUi, api, launchBrowser } from '../harness.mjs';

async function waitIdle(daemon, threadId) {
  const deadline = Date.now() + 10_000;
  while ((await (await api(daemon, `/api/threads/${threadId}`)).json()).status === 'running') {
    assert.ok(Date.now() < deadline, 'turn finished in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function addTextNote(page, textToSelect, initialComment, expectedCount) {
  const found = await page.evaluate((needle) => {
    const root = document.querySelector('.main .thread .markdown');
    if (!root) return false;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const idx = node.textContent.indexOf(needle);
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + needle.length);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return true;
      }
    }
    return false;
  }, textToSelect);
  assert.equal(found, true, `found text to select: ${textToSelect}`);
  await page.locator('.selection-menu button', { hasText: '注释' }).click();
  const commentInput = page.locator('.selection-comment');
  await commentInput.waitFor({ timeout: 5_000 });
  if (initialComment) await commentInput.fill(initialComment);
  await commentInput.press('Enter');
  await commentInput.waitFor({ state: 'detached', timeout: 5_000 });
  await page.locator('.composer .notes .note-strip').nth(expectedCount - 1).waitFor({ timeout: 5_000 });
}

test('inline editing works for text notes across desktop & phone (light & dark) including IME, Escape, A->B switch, direct Send, and thread switch', async () => {
  const shotsDir = process.env.TC61_SHOTS_DIR || '';
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });

  let daemon, browser;
  try {
    daemon = await startDaemon();
    browser = await launchBrowser();

    const post = (path, body) => api(daemon, path, { method: 'POST', body: JSON.stringify(body) });
    const threadA = await (await post('/api/threads', { agent: 'pi', cwd: daemon.workdir })).json();
    const threadB = await (await post('/api/threads', { agent: 'pi', cwd: daemon.workdir })).json();

    await post(`/api/threads/${threadA.id}/turns`, {
      text: '第一句验证划词注释编辑；第二句验证切条不丢改动与直接发送。',
    });
    await waitIdle(daemon, threadA.id);

    await post(`/api/threads/${threadB.id}/turns`, {
      text: '第二个线程用来验证切换线程会清空编辑态。',
    });
    await waitIdle(daemon, threadB.id);

    for (const mobile of [false, true]) {
      for (const colorScheme of ['light', 'dark']) {
        const context = await browser.newContext({
          viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
          isMobile: mobile,
          hasTouch: mobile,
          colorScheme,
        });
        try {
          const page = await context.newPage();
          await openUi(page, daemon);
          if (mobile) await page.locator('.menu-btn').click();
          await page.locator('.thread-item', { hasText: '第一句验证划词注释编辑' }).click();
          await page.locator('.main .thread .markdown').first().waitFor({ timeout: 5_000 });

          // Add 2 text notes: #1 empty comment, #2 with existing comment.
          await addTextNote(page, '第一句验证划词注释编辑', '', 1);
          await addTextNote(page, '第二句验证切条不丢改动', '初始说明', 2);

          const notes = page.locator('.composer .notes .note-strip');
          assert.equal(await notes.count(), 2, 'two text notes added');
          assert.equal(await notes.nth(0).locator('.note-edit-btn').isVisible(), true, 'empty text note shows edit button');
          assert.equal(await notes.nth(1).locator('.note-edit-btn').isVisible(), true, 'text note with comment shows edit button');

          // Tap/click .note-body on empty text note #1 to enter inline edit mode.
          await notes.nth(0).locator('.note-body').click();
          const input0 = notes.nth(0).locator('.note-edit-input');
          await input0.waitFor({ state: 'visible', timeout: 5_000 });
          assert.equal(await input0.evaluate((el) => document.activeElement === el), true, 'inline input is focused');
          const placeholder = await input0.getAttribute('placeholder');
          assert.ok(placeholder && !/这张图|this image|画像/.test(placeholder), `placeholder should be note-type-agnostic, got: ${placeholder}`);

          // Layout & mobile zoom/touch target assertions while editing.
          const metrics = await page.evaluate(() => {
            const input = document.querySelector('.composer .note-edit-input');
            const editBtn = document.querySelector('.composer .note-edit-btn');
            const removeBtn = document.querySelector('.composer .quote-remove');
            const editRect = editBtn?.getBoundingClientRect();
            const removeRect = removeBtn?.getBoundingClientRect();
            return {
              fontSize: input ? parseFloat(getComputedStyle(input).fontSize) : 0,
              overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              editW: editRect?.width ?? 0,
              editH: editRect?.height ?? 0,
              removeW: removeRect?.width ?? 0,
              removeH: removeRect?.height ?? 0,
              deltaY: editRect && removeRect ? Math.abs(editRect.top - removeRect.top) : 999,
            };
          });
          assert.ok(metrics.overflow <= 1, `horizontal overflow ${metrics.overflow}px on ${mobile ? 'phone' : 'desktop'}/${colorScheme}`);
          assert.ok(metrics.deltaY <= 1, `edit and remove buttons misaligned by ${metrics.deltaY}px`);
          if (mobile) {
            assert.ok(metrics.fontSize >= 16, `mobile .note-edit-input font-size ${metrics.fontSize}px must be >= 16px to avoid iOS Safari auto-zoom`);
            assert.ok(metrics.editW >= 32 && metrics.editH >= 32, `mobile edit button too small: ${metrics.editW}x${metrics.editH}`);
            assert.ok(metrics.removeW >= 32 && metrics.removeH >= 32, `mobile remove button too small: ${metrics.removeW}x${metrics.removeH}`);
          }

          if (shotsDir) {
            await input0.fill('补充说明：这段需要核实口径');
            await page.screenshot({
              animations: 'disabled',
              path: join(shotsDir, `${mobile ? 'phone' : 'desktop'}-${colorScheme}.png`),
            });
          }

          // 1) Escape discards draft without saving on blur and focuses main textarea.
          await input0.fill('不该保存的草稿');
          await input0.press('Escape');
          await input0.waitFor({ state: 'detached', timeout: 5_000 });
          assert.equal(await notes.nth(0).locator('.note-comment').count(), 0, 'Escape must discard unsaved draft');
          assert.equal(await page.locator('.composer textarea').evaluate((el) => document.activeElement === el), true, 'Escape returns focus to main textarea');

          // 2) IME composition guards both Enter and Escape (including Safari keyCode 229).
          await notes.nth(0).locator('.note-edit-btn').click();
          await input0.waitFor({ state: 'visible', timeout: 5_000 });
          await input0.fill('组字确认测试');
          await input0.evaluate((el) => {
            el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
            el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
            el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
            // Safari post-compositionend Enter with keyCode 229
            const safariEnter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
            Object.defineProperty(safariEnter, 'keyCode', { value: 229 });
            el.dispatchEvent(safariEnter);
            // Standard isComposing=true Enter
            el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
          });
          await page.waitForTimeout(80);
          assert.equal(await input0.isVisible(), true, 'IME Enter/Escape must not commit or close inline editor');
          assert.equal(await input0.inputValue(), '组字确认测试');

          // Ordinary Enter commits.
          await input0.press('Enter');
          await input0.waitFor({ state: 'detached', timeout: 5_000 });
          assert.equal(await notes.nth(0).locator('.note-comment').textContent(), '组字确认测试');

          // 3) Cursor placed at end when editing note with existing comment via edit button.
          await notes.nth(1).locator('.note-edit-btn').click();
          const input1 = notes.nth(1).locator('.note-edit-input');
          await input1.waitFor({ state: 'visible', timeout: 5_000 });
          const sel = await input1.evaluate((el) => ({ start: el.selectionStart, end: el.selectionEnd, len: el.value.length }));
          assert.equal(sel.start, sel.len, 'caret starts at end of existing comment');
          assert.equal(sel.end, sel.len, 'caret ends at end of existing comment');

          // 4) Switching directly from note #2 to note #1 preserves note #2's edit.
          await input1.fill('二号先改后切');
          await notes.nth(0).locator('.note-body').click();
          await input0.waitFor({ state: 'visible', timeout: 5_000 });
          assert.equal(await notes.nth(1).locator('.note-comment').textContent(), '二号先改后切', 'switching A -> B must save A');

          // Clicking inside the already-active input must not reset caret position.
          await input0.evaluate((el) => el.setSelectionRange(1, 1));
          const len0 = (await input0.inputValue()).length;
          await input0.click({ position: { x: 24, y: 12 } });
          const activeCaret = await input0.evaluate((el) => ({
            active: document.activeElement === el,
            start: el.selectionStart,
            end: el.selectionEnd,
          }));
          assert.equal(activeCaret.active, true, 'clicking inside active input keeps focus');
          assert.ok(activeCaret.start < len0, `clicking inside active input must not reset caret to end (${activeCaret.start}/${len0})`);

          // Blur saves edited comment when focus leaves to main textarea.
          await input0.fill('失焦保存验证');
          await page.locator('.composer textarea').click();
          await input0.waitFor({ state: 'detached', timeout: 5_000 });
          assert.equal(await notes.nth(0).locator('.note-comment').textContent(), '失焦保存验证', 'blur saves inline edit');

          // 5) Switching thread resets editing state without leaking across draft keys.
          await notes.nth(0).locator('.note-edit-btn').click();
          await input0.waitFor({ state: 'visible', timeout: 5_000 });
          await input0.fill('未提交草稿');
          if (mobile) await page.locator('.menu-btn').click();
          await page.locator('.thread-item', { hasText: '第二个线程用来验证' }).click();
          await page.locator('.main .thread .markdown').first().waitFor({ timeout: 5_000 });
          assert.equal(await page.locator('.composer .note-edit-input').count(), 0, 'thread switch clears editing state');

          // Switch back to thread A; blur committed note #1 or cleared edit state cleanly, no open input remains.
          if (mobile) await page.locator('.menu-btn').click();
          await page.locator('.thread-item', { hasText: '第一句验证划词注释编辑' }).click();
          await page.locator('.composer .notes .note-strip').nth(1).waitFor({ timeout: 5_000 });
          assert.equal(await page.locator('.composer .note-edit-input').count(), 0, 'returning to thread A starts with no stale editor open');

          // 6) Clear a comment to whitespace -> empty, then refill on #1 and test direct Send while editing (mobile light + desktop light).
          await notes.nth(0).locator('.note-edit-btn').click();
          await input0.waitFor({ state: 'visible', timeout: 5_000 });
          await input0.fill('   ');
          await input0.press('Enter');
          await input0.waitFor({ state: 'detached', timeout: 5_000 });
          assert.equal(await notes.nth(0).locator('.note-comment').count(), 0, 'whitespace edit clears comment');

          if (colorScheme === 'light') {
            await notes.nth(0).locator('.note-body').click();
            await input0.waitFor({ state: 'visible', timeout: 5_000 });
            const expectedText = mobile ? '手机直点发送最新说明' : '桌面直点发送最新说明';
            await input0.fill(expectedText);
            // Directly click/tap Send WITHOUT blurring or pressing Enter first.
            if (mobile) await page.locator('.composer .send-btn').tap();
            else await page.locator('.composer .send-btn').click();
            await waitIdle(daemon, threadA.id);
            const latestUser = page.locator('.row.user').last();
            await latestUser.locator('.notes-chip').waitFor({ timeout: 5_000 });
            await latestUser.locator('.notes-chip').click();
            assert.equal(await latestUser.locator('.sent-notes .note-strip').first().locator('.note-comment').textContent(), expectedText, 'direct send must include unsaved inline edit');

            // Verify raw thread event payload keeps exact [注释 N] / 评论： protocol.
            const eventsRes = await (await api(daemon, `/api/threads/${threadA.id}/events`)).json();
            const rawEvents = Array.isArray(eventsRes) ? eventsRes : (eventsRes.events ?? eventsRes.items ?? []);
            const userTexts = rawEvents
              .map((entry) => entry?.data?.text ?? entry?.text ?? '')
              .filter((txt) => typeof txt === 'string' && txt.length > 0);
            assert.ok(
              userTexts.some((txt) => txt.includes('[注释 1]') && txt.includes(`评论：${expectedText}`)),
              `outgoing message must keep protocol format with ${expectedText}, got: ${JSON.stringify(userTexts.slice(-2))}`,
            );
          } else {
            // Clear draft notes cleanly so the next matrix pass starts clean.
            while (await page.locator('.composer .quote-remove').count()) {
              await page.locator('.composer .quote-remove').first().click();
            }
            await page.waitForTimeout(450);
          }
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser?.close();
    await daemon?.stop();
  }
});
