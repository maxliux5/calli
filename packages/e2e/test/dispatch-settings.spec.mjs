import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startDaemon, launchBrowser, api, TOKEN } from '../harness.mjs';

test('Settings -> Task dispatch configures global default, toggles auto-dispatch/auto-approve, manages thread overrides, and stays clean on desktop & phone in light & dark themes', async () => {
  const daemon = await startDaemon();
  const browser = await launchBrowser();
  const shotsDir = process.env.CALLI_E2E_SHOTS_DIR || '';
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });

  try {
    // Seed a thread with a remembered per-thread override so the override list is visible and testable.
    const createdRes = await api(daemon, '/api/threads', {
      method: 'POST',
      body: JSON.stringify({ agent: 'claude', cwd: daemon.workdir, title: '主对话验收任务' }),
    });
    assert.equal(createdRes.status, 201);
    const thread = await createdRes.json();

    const seedPatch = await api(daemon, '/api/dispatch-settings', {
      method: 'PATCH',
      body: JSON.stringify({
        global: { agent: 'agy', model: null, effort: null, permissionMode: 'full_access' },
        autoDispatch: true,
        autoApprove: true,
        thread: {
          threadId: thread.id,
          choice: { agent: 'claude', model: null, effort: null, permissionMode: 'auto_edit' },
        },
      }),
    });
    assert.equal(seedPatch.status, 200);

    // 1. Desktop (light + dark) and Phone (light + dark): verify layout, zero overflow, zero page errors, capture screenshots.
    const views = [
      { id: 'desktop', viewport: { width: 1440, height: 900 }, mobile: false },
      { id: 'phone', viewport: { width: 390, height: 844 }, mobile: true },
    ];
    for (const view of views) {
      for (const theme of ['light', 'dark']) {
        const ctx = await browser.newContext({
          viewport: view.viewport,
          isMobile: view.mobile,
          hasTouch: view.mobile,
          colorScheme: theme,
        });
        await ctx.addInitScript(([mode, token]) => {
          localStorage.setItem('calli.appearance', JSON.stringify({ mode, palette: 'pure' }));
          localStorage.setItem('calli.token', token);
        }, [theme, TOKEN]);
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));

        await page.goto(`${daemon.base}/#/settings/dispatch`);
        await page.locator('[data-testid="dispatch-settings-section"]').waitFor();
        await page.waitForTimeout(250);

        const metrics = await page.evaluate(() => ({
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          autoDispatch: document.querySelector('[data-testid="dispatch-settings-auto-dispatch"]')?.getAttribute('aria-checked'),
          autoApprove: document.querySelector('[data-testid="dispatch-settings-auto-approve"]')?.getAttribute('aria-checked'),
          overrideCount: document.querySelectorAll('.dispatch-settings-thread-row').length,
        }));
        assert.equal(metrics.overflowX, false, `no horizontal overflow on ${view.id} ${theme}`);
        assert.equal(metrics.autoDispatch, 'true');
        assert.equal(metrics.autoApprove, 'true');
        assert.equal(metrics.overrideCount, 1);
        assert.deepEqual(errors, [], `no page errors on ${view.id} ${theme}`);

        if (shotsDir) {
          await page.screenshot({ path: join(shotsDir, `dispatch-settings-${view.id}-${theme}.png`) });
        }
        await ctx.close();
      }
    }

    // 2. Interactive test on desktop: switch agent, toggle auto-dispatch & auto-approve, clear thread override, reload & verify persistence.
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    await ctx.addInitScript(([token]) => {
      localStorage.setItem('calli.appearance', JSON.stringify({ mode: 'light', palette: 'pure' }));
      localStorage.setItem('calli.token', token);
    }, [TOKEN]);
    const page = await ctx.newPage();
    await page.goto(`${daemon.base}/#/settings/dispatch`);
    await page.locator('[data-testid="dispatch-settings-section"]').waitFor();

    // Switch default agent via Popover.
    await page.locator('.dispatch-settings-agent-btn').click();
    await page.locator('[data-agent-id="claude"]').click();
    await page.waitForTimeout(150);

    // Toggle auto-approve off then back on, toggle auto-dispatch off.
    await page.locator('[data-testid="dispatch-settings-auto-dispatch"]').click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator('[data-testid="dispatch-settings-auto-dispatch"]').getAttribute('aria-checked'), 'false');

    // Clear per-thread override row.
    await page.locator('.dispatch-settings-clear-btn').click();
    await page.locator('[data-testid="dispatch-settings-threads"]').waitFor({ state: 'detached' });

    // Reload and confirm persisted state from daemon.
    await page.reload();
    await page.locator('[data-testid="dispatch-settings-section"]').waitFor();
    const persisted = await (await api(daemon, '/api/dispatch-settings')).json();
    assert.equal(persisted.global.agent, 'claude');
    assert.equal(persisted.autoDispatch, false);
    assert.equal(persisted.autoApprove, true);
    assert.deepEqual(persisted.threads, {});

    // Reset global default.
    await page.locator('[data-testid="dispatch-settings-reset"]').click();
    await page.locator('[data-testid="dispatch-settings-reset"]').waitFor({ state: 'detached' });
    const afterReset = await (await api(daemon, '/api/dispatch-settings')).json();
    assert.equal(afterReset.global, null);
    assert.equal(afterReset.autoDispatch, false);

    await ctx.close();
  } finally {
    await browser.close();
    await daemon.stop();
  }
});

test('inline single-card DispatchSheet configures agent/permission/worktree, saves global default, and skips card on subsequent dispatches across desktop & phone light/dark', async () => {
  const daemon = await startDaemon();
  const browser = await launchBrowser();
  const shotsDir = process.env.CALLI_E2E_SHOTS_DIR || '';
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });

  const waitUntil = async (fn, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error('timed out waiting for E2E condition');
  };

  try {
    // Initialize daemon.workdir as a git repo so toggling New worktree creates a real git worktree.
    execFileSync('git', ['init', '-b', 'main'], { cwd: daemon.workdir, stdio: 'ignore' });
    writeFileSync(join(daemon.workdir, 'README.md'), '# Demo\n');
    execFileSync('git', ['add', 'README.md'], { cwd: daemon.workdir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], {
      cwd: daemon.workdir,
      stdio: 'ignore',
    });

    const mainRes = await api(daemon, '/api/threads', {
      method: 'POST',
      body: JSON.stringify({ agent: 'claude', cwd: daemon.workdir, title: '主对话单卡派发' }),
    });
    assert.equal(mainRes.status, 201);
    const main = await mainRes.json();

    const main2Res = await api(daemon, '/api/threads', {
      method: 'POST',
      body: JSON.stringify({ agent: 'claude', cwd: daemon.workdir, title: '新会话自动直派' }),
    });
    assert.equal(main2Res.status, 201);
    const main2 = await main2Res.json();

    // 1. Trigger a real `calli related spawn` from the main conversation so the daemon opens DispatchSheet.
    const directive1 = Buffer.from(JSON.stringify({
      args: ['related', 'spawn', '--tag', '修复', '--text-file', '-'],
      text: '修复支付回调重试幂等性问题，并补全并发回归单测',
    })).toString('base64');
    const start1 = await api(daemon, `/api/threads/${main.id}/turns`, {
      method: 'POST',
      body: JSON.stringify({ text: `CALLI_COMMAND:${directive1}` }),
    });
    assert.equal(start1.status, 202);

    // Wait until the daemon has emitted the pending dispatch prompt.
    await waitUntil(async () => {
      const res = await api(daemon, `/api/threads/${main.id}/history?limit=20`);
      const data = await res.json();
      return (data.events ?? []).some((e) => e.type === 'input.request' && e.data?.dispatch);
    });

    // 2. Inspect DispatchSheet visually across desktop & phone, light & dark themes.
    const views = [
      { id: 'desktop', viewport: { width: 1440, height: 900 }, mobile: false },
      { id: 'phone', viewport: { width: 390, height: 844 }, mobile: true },
    ];
    for (const view of views) {
      for (const theme of ['light', 'dark']) {
        const ctx = await browser.newContext({
          viewport: view.viewport,
          isMobile: view.mobile,
          hasTouch: view.mobile,
          colorScheme: theme,
        });
        await ctx.addInitScript(([mode, token]) => {
          localStorage.setItem('calli.appearance', JSON.stringify({ mode, palette: 'pure' }));
          localStorage.setItem('calli.token', token);
        }, [theme, TOKEN]);
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));

        await page.goto(`${daemon.base}/#/thread/${main.id}`);
        await page.locator('[data-testid="dispatch-sheet"]').waitFor();
        await page.waitForTimeout(250);

        const metrics = await page.evaluate(() => {
          const sheet = document.querySelector('[data-testid="dispatch-sheet"]');
          const task = document.querySelector('[data-testid="dispatch-card-task"]')?.textContent ?? '';
          const remember = document.querySelector('[data-testid="dispatch-card-remember-toggle"]')?.getAttribute('aria-checked');
          const buttons = [...(sheet?.querySelectorAll('button') ?? [])];
          const minButtonHeight = Math.min(...buttons.map((b) => Math.round(b.getBoundingClientRect().height)));
          return {
            overflowX: document.documentElement.scrollWidth > window.innerWidth,
            task,
            remember,
            minButtonHeight,
          };
        });
        assert.equal(metrics.overflowX, false, `no horizontal overflow on ${view.id} ${theme}`);
        assert.match(metrics.task, /修复支付回调重试幂等性问题/);
        assert.equal(metrics.remember, 'true');
        assert.ok(metrics.minButtonHeight >= 34, `touch targets >= 34px on ${view.id} ${theme}, got ${metrics.minButtonHeight}`);
        assert.deepEqual(errors, [], `no page errors on ${view.id} ${theme}`);

        if (shotsDir) {
          await page.screenshot({ path: join(shotsDir, `dispatch-card-${view.id}-${theme}.png`) });
        }
        await ctx.close();
      }
    }

    // 3. Interact with the card on phone touch context: switch Agent -> agy, Permission -> full_access,
    //    enable New worktree, switch remember scope -> global, and click Start dispatch.
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      colorScheme: 'light',
    });
    await ctx.addInitScript(([token]) => {
      localStorage.setItem('calli.appearance', JSON.stringify({ mode: 'light', palette: 'pure' }));
      localStorage.setItem('calli.token', token);
    }, [TOKEN]);
    const page = await ctx.newPage();
    await page.goto(`${daemon.base}/#/thread/${main.id}`);
    await page.locator('[data-testid="dispatch-sheet"]').waitFor();

    // Switch Agent to agy.
    await page.locator('[data-testid="dispatch-card-chips"] > div > button.dispatch-sheet-chip').first().click();
    await page.locator('[data-dispatch-agent="agy"]').click();

    // Switch Permission to full_access.
    await page.locator('[data-testid="dispatch-card-chips"] > div > button.dispatch-sheet-chip').nth(1).click();
    await page.locator('[data-dispatch-permission="full_access"]').click();

    // Toggle New worktree on.
    await page.locator('[data-testid="dispatch-card-worktree"]').click();
    assert.equal(await page.locator('[data-testid="dispatch-card-worktree"]').getAttribute('aria-pressed'), 'true');

    // Switch remember scope to global default.
    await page.locator('[data-testid="dispatch-card-scope-toggle"]').click();

    // Submit the single card.
    await page.locator('[data-testid="dispatch-card-submit"]').click();
    await page.locator('[data-testid="dispatch-sheet"]').waitFor({ state: 'detached' });

    // Wait for main turn to complete and child branch to be spawned.
    await waitUntil(async () => {
      const res = await api(daemon, `/api/threads/${main.id}`);
      const t = await res.json();
      return t.status !== 'running';
    });

    const settings = await (await api(daemon, '/api/dispatch-settings')).json();
    assert.equal(settings.global?.agent, 'agy');
    assert.equal(settings.global?.permissionMode, 'full_access');
    assert.equal(settings.global?.worktree, true);
    assert.equal(settings.autoDispatch, true);

    const threadsAfter1 = await (await api(daemon, '/api/threads')).json();
    const child1 = threadsAfter1.find((t) => t.forkGroup === main.id);
    assert.ok(child1, 'first dispatch created child branch');
    assert.equal(child1.agent, 'agy');
    assert.equal(child1.permissionMode, 'full_access');
    assert.ok(child1.worktree?.branch, 'first dispatch created a real git worktree');

    // Verify resolved trace in chat history stays clean (no raw __default__ sentinel).
    const trace = page.locator('.trace-line').first();
    await trace.waitFor();
    const traceText = await trace.textContent();
    assert.doesNotMatch(traceText ?? '', /__default__/);
    assert.match(traceText ?? '', /独立 worktree/);
    await ctx.close();

    // 4. Trigger a second `calli related spawn` on a brand-new thread -> must auto-dispatch directly with zero card!
    const directive2 = Buffer.from(JSON.stringify({
      args: ['related', 'spawn', '--tag', '验证', '--text-file', '-'],
      text: '二次自动直派验证',
    })).toString('base64');
    const start2 = await api(daemon, `/api/threads/${main2.id}/turns`, {
      method: 'POST',
      body: JSON.stringify({ text: `CALLI_COMMAND:${directive2}` }),
    });
    assert.equal(start2.status, 202);

    await waitUntil(async () => {
      const res = await api(daemon, `/api/threads/${main2.id}`);
      const t = await res.json();
      return t.status !== 'running';
    });

    const hist2 = await (await api(daemon, `/api/threads/${main2.id}/history?limit=20`)).json();
    assert.equal((hist2.events ?? []).some((e) => e.type === 'input.request'), false, 'second dispatch skipped the choice card');
    const threadsAfter2 = await (await api(daemon, '/api/threads')).json();
    const child2 = threadsAfter2.find((t) => t.forkGroup === main2.id);
    assert.ok(child2, 'second dispatch auto-created child branch');
    assert.equal(child2.agent, 'agy');
    assert.equal(child2.permissionMode, 'full_access');
    assert.ok(child2.worktree?.branch, 'second dispatch inherited remembered worktree setting');
  } finally {
    await browser.close();
    await daemon.stop();
  }
});
