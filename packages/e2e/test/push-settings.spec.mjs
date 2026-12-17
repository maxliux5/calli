// Push settings page: native Feishu bot setup, progressive disclosure, Popover pickers,
// quiet hours, privacy mode, persistence and layout rules across desktop/phone × light/dark.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startDaemon, openUi, launchBrowser, api } from '../harness.mjs';

const shotsDir = join(process.cwd(), 'shots', 'push-settings');

test('push settings supports native setup, Popover selectors, quiet hours, privacy mode and clean layout across viewports and themes', { timeout: 120_000 }, async () => {
  mkdirSync(shotsDir, { recursive: true });
  const daemon = await startDaemon();
  const browser = await launchBrowser();
  try {
    for (const mobile of [false, true]) {
      for (const theme of ['light', 'dark']) {
        const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 };
        const context = await browser.newContext({
          viewport,
          isMobile: mobile,
          hasTouch: mobile,
          colorScheme: theme,
          reducedMotion: 'reduce',
        });
        await context.addInitScript((mode) => {
          localStorage.setItem('calli.appearance', JSON.stringify({ mode, palette: 'pure' }));
        }, theme);
        const page = await context.newPage();
        page.setDefaultTimeout(10_000);
        const errors = [];
        const requests = [];
        page.on('pageerror', (err) => errors.push(err.message));
        page.on('request', (req) => requests.push(new URL(req.url()).pathname + new URL(req.url()).search));

        try {
          await openUi(page, daemon);
          await page.evaluate(() => { location.hash = '#/settings/push'; });
          const push = page.getByRole('region', { name: '推送', exact: true });
          await push.locator('[data-testid="push-connection-card"]').waitFor();

          // Fresh native view shows QR setup, never shows a bogus "发送失败" status or CLI recipient field.
          assert.equal(await push.getByRole('button', { name: '用飞书扫码创建机器人' }).isVisible(), true);
          assert.equal(await push.locator('text=发送失败').count(), 0);
          assert.equal(await push.locator('text=接收人').count(), 0);
          assert.equal(requests.filter((p) => p === '/api/push/status').length, 0, 'full push records stay unloaded initially');

          // Expand credential disclosure and check platform Popover fits viewport.
          await push.getByRole('button', { name: /已有飞书应用/ }).click();
          await push.locator('[data-testid="push-cred-form"]').waitFor();
          const tag = `${mobile ? 'phone' : 'desktop'}-${theme}`;
          await page.screenshot({ path: join(shotsDir, `top-${tag}.png`), animations: 'disabled' });
          await push.getByRole('button', { name: '平台', exact: true }).click();
          const platformMenu = page.getByRole('menu', { name: '平台' });
          await platformMenu.waitFor();
          const pRect = await platformMenu.boundingBox();
          assert.ok(pRect && pRect.x >= 0 && pRect.x + pRect.width <= viewport.width + 1, 'platform popover stays inside viewport');
          await platformMenu.getByRole('menuitemradio', { name: /Lark/ }).click();

          // Exercise Done mode, Nudge, Quiet Hours, and Privacy mode on desktop light first, verifying persistence.
          if (!mobile && theme === 'light') {
            await push.getByRole('button', { name: 'Agent 完成时', exact: true }).click();
            await page.getByRole('menu', { name: 'Agent 完成时' }).getByRole('menuitemradio', { name: '每次都通知' }).click();

            await push.getByRole('button', { name: '未回复卡片催办', exact: true }).click();
            await page.getByRole('menu', { name: '未回复卡片催办' }).getByRole('menuitemradio', { name: '30 分钟' }).click();

            const quietSwitch = push.getByRole('switch', { name: '免打扰时段', exact: true });
            await quietSwitch.click();
            await push.locator('[data-testid="push-quiet-range"]').waitFor();

            await push.getByRole('button', { name: '开始', exact: true }).click();
            await page.getByRole('menu', { name: '开始' }).getByRole('menuitemradio', { name: '22:00' }).click();

            const privacySwitch = push.getByRole('switch', { name: '隐私模式（仅标题与链接）', exact: true });
            await privacySwitch.click();

            await push.getByRole('button', { name: '保存', exact: true }).click();
            await push.getByRole('status').filter({ hasText: '已保存' }).waitFor();

            const persisted = await (await api(daemon, '/api/push/settings')).json();
            assert.equal(persisted.done, 'always');
            assert.equal(persisted.nudgeMinutes, 30);
            assert.equal(persisted.quietHours.enabled, true);
            assert.equal(persisted.quietHours.start, '22:00');
            assert.equal(persisted.privacyMode, true);
          }

          // Expand recent records and verify lazy load triggered.
          await push.getByRole('button', { name: /^最近/ }).click();
          await push.locator('.push-records').waitFor();
          assert.ok(requests.filter((p) => p === '/api/push/status').length >= 1);

          // Verify zero horizontal overflow even with credential form + quiet hours + records expanded.
          const overflow = await page.evaluate(() => {
            const doc = document.scrollingElement ?? document.documentElement;
            return doc.scrollWidth > doc.clientWidth + 1 ? `${doc.scrollWidth} > ${doc.clientWidth}` : null;
          });
          assert.equal(overflow, null, `${mobile ? 'phone' : 'desktop'}-${theme}: no horizontal overflow`);
          assert.deepEqual(errors, [], `${mobile ? 'phone' : 'desktop'}-${theme}: no page errors`);

          // Capture bottom view for visual inspection.
          await push.getByRole('button', { name: '发一条测试' }).scrollIntoViewIfNeeded();
          await page.screenshot({ path: join(shotsDir, `bottom-${tag}.png`), animations: 'disabled' });
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
    await daemon.stop();
  }
});
