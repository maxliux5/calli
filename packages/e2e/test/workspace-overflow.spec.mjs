import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startDaemon, launchBrowser, openUi, api } from '../harness.mjs';

test('sidebar workspace filter folds overflow directories into a "+N" searchable popover on desktop and phone', async () => {
  const daemon = await startDaemon();
  const browser = await launchBrowser();
  const shotsDir = process.env.CALLI_E2E_SHOTS_DIR || '';
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });

  try {
    const names = [
      'zeta-analytics',
      'omega-gateway',
      'billing-api',
      'remote-agent-hub',
      'agent-assets',
      'billing-core',
      'search-ranker',
      'docs-portal',
    ];
    for (let i = 0; i < names.length; i++) {
      const dir = join(daemon.workdir, names[i]);
      mkdirSync(dir, { recursive: true });
      const res = await api(daemon, '/api/threads', {
        method: 'POST',
        body: JSON.stringify({
          agent: 'claude',
          cwd: dir,
          title: `任务 ${names[i]}`,
        }),
      });
      assert.equal(res.status, 201);
      const created = await res.json();
      assert.ok(created.id);
      if (i === 0) {
        // Trigger a live approval wait in the oldest directory before creating newer directories
        // so it reliably sits behind "+N" and bubbles its attention dot onto the overflow button.
        const msgRes = await api(daemon, `/api/threads/${created.id}/turns`, {
          method: 'POST',
          body: JSON.stringify({ text: 'approve' }),
        });
        assert.ok(msgRes.ok, `POST message failed (${msgRes.status})`);
        for (const deadline = Date.now() + 8_000; ; ) {
          const list = await (await api(daemon, '/api/threads')).json();
          if (list.find((t) => t.id === created.id)?.waiting) break;
          if (Date.now() > deadline) throw new Error('waiting thread did not enter waiting state');
          await new Promise((r) => setTimeout(r, 40));
        }
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    // 1. Desktop light (pure white default) & dark
    for (const colorScheme of ['light', 'dark']) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme });
      const page = await ctx.newPage();
      await openUi(page, daemon);
      await page.locator('.sidebar-ws-pills').waitFor();
      await page.waitForTimeout(200);

      // Every visible pill fits cleanly inside .sidebar-ws-track with no half-clipped trailing chip.
      const geom = await page.evaluate(() => {
        const track = document.querySelector('.sidebar-ws-track');
        const more = document.querySelector('.sidebar-ws-more');
        const pills = [...document.querySelectorAll('.sidebar-ws-track .sidebar-ws-pill')];
        const trackRect = track.getBoundingClientRect();
        return {
          pillCount: pills.length,
          clipped: pills.filter((p) => p.getBoundingClientRect().right > trackRect.right + 1).map((p) => p.textContent),
          moreText: more?.textContent?.trim() ?? '',
          moreHasDot: Boolean(more?.querySelector('.sidebar-ws-dot')),
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.equal(geom.overflowX, false, `no horizontal overflow on desktop ${colorScheme}`);
      assert.deepEqual(geom.clipped, [], `no workspace pill clipped in half on desktop ${colorScheme}`);
      assert.match(geom.moreText, /^\+\d+$/, `overflow trigger shows +N (got "${geom.moreText}")`);
      assert.equal(geom.moreHasDot, true, 'hidden waiting directory propagates its attention dot onto +N');

      if (shotsDir && colorScheme === 'light') {
        await page.screenshot({ path: join(shotsDir, 'workspace-desktop-light-strip.png') });
      }

      // Open "+N" popover, search for a hidden workspace, pick it, verify promotion + thread filtering.
      await page.locator('button.sidebar-ws-more').click();
      const pop = page.locator('.sidebar-ws-pop');
      await pop.waitFor();
      await page.waitForTimeout(220);
      if (shotsDir) {
        await page.screenshot({ path: join(shotsDir, `workspace-desktop-${colorScheme}-popover.png`) });
      }

      const search = pop.locator('.sidebar-ws-search');
      await search.waitFor();
      await search.fill('zeta');
      const matchRow = pop.locator('.sidebar-ws-pop-row', { hasText: 'zeta-analytics' });
      await matchRow.waitFor();
      await matchRow.click();
      await pop.waitFor({ state: 'detached' });

      // Picked overflow directory is promoted to the visible strip as active and filters the sidebar list.
      await page.locator('.sidebar-ws-track .sidebar-ws-pill.active', { hasText: 'zeta-analytics' }).waitFor();
      const visibleThreads = await page.locator('.thread-groups .thread-title').allTextContents();
      assert.deepEqual(visibleThreads, ['任务 zeta-analytics']);

      // Clicking "全部" clears the filter and restores all directories' threads.
      await page.locator('button.sidebar-ws-pill.is-all').click();
      await page.locator('button.sidebar-ws-pill.is-all.active').waitFor();
      const restoredCount = await page.locator('.thread-groups .thread-title').count();
      assert.equal(restoredCount, names.length);

      await ctx.close();
    }

    // 2. Phone pure-white light (isMobile: true, hasTouch: true)
    const pCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      colorScheme: 'light',
    });
    const pPage = await pCtx.newPage();
    await openUi(pPage, daemon);
    await pPage.getByRole('button', { name: '打开线程列表', exact: true }).tap();
    await pPage.locator('.sidebar-ws-pills').waitFor();
    await pPage.waitForTimeout(450);

    const pGeom = await pPage.evaluate(() => {
      const scroll = document.querySelector('.sidebar-scroll');
      const track = document.querySelector('.sidebar-ws-track');
      const more = document.querySelector('button.sidebar-ws-more');
      const pills = [...document.querySelectorAll('.sidebar-ws-track .sidebar-ws-pill')];
      const trackRect = track.getBoundingClientRect();
      return {
        clipped: pills.filter((p) => p.getBoundingClientRect().right > trackRect.right + 1).map((p) => p.textContent),
        moreHeight: more ? more.getBoundingClientRect().height : 0,
        moreText: more?.textContent?.trim() ?? '',
        sidebarOverflowX: scroll ? scroll.scrollWidth > scroll.clientWidth + 1 : false,
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    assert.equal(pGeom.overflowX, false, 'no horizontal overflow on phone');
    assert.equal(pGeom.sidebarOverflowX, false, 'hidden metric strip never widens .sidebar-scroll on phone');
    assert.deepEqual(pGeom.clipped, [], 'no workspace pill clipped on phone');
    assert.ok(pGeom.moreHeight >= 32, `phone +N touch target >= 32px (got ${pGeom.moreHeight})`);
    assert.match(pGeom.moreText, /^\+\d+$/);

    await pPage.locator('button.sidebar-ws-more').tap();
    const pPop = pPage.locator('.sidebar-ws-pop');
    await pPop.waitFor();
    await pPage.waitForTimeout(220);
    if (shotsDir) {
      await pPage.screenshot({ path: join(shotsDir, 'workspace-phone-light-popover.png') });
    }
    await pPop.locator('.sidebar-ws-pop-row', { hasText: 'zeta-analytics' }).tap();
    await pPop.waitFor({ state: 'detached' });
    await pPage.locator('.sidebar-ws-track .sidebar-ws-pill.active', { hasText: 'zeta-analytics' }).waitFor();
    await pCtx.close();
  } finally {
    await browser.close();
    await daemon.stop();
  }
});
