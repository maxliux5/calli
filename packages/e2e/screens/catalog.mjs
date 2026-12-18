// The screens every UI change is looked at and measured on: each core page, at phone and desktop
// widths, light and dark. A new page or a new async area gets an entry here, so screens.mjs
// photographs it and test/ui-rules.spec.mjs holds it to the layout rules.
import { TOKEN } from '../harness.mjs';
import { prepareDesktopPassword, openDesktopPassword } from './desktop-password.mjs';

export const VIEWPORTS = [
  { id: 'phone', width: 390, height: 844, mobile: true },
  { id: 'desktop', width: 1440, height: 900, mobile: false },
];

export const THEMES = ['light', 'dark'];

const pendingFixture = {
  total: 2,
  observedAt: '2026-12-10T02:00:00.000Z',
  items: [
    {
      kind: 'approval', requestId: 'catalog-approval-1', threadId: 'catalog-source', threadTitle: 'Sample Dedup Check', threadUpdatedAt: '2026-12-10T02:00:00.000Z',
      title: 'Run read-only dedup query', command: 'python3 dedup.py --batch-a --batch-b', risk: 'safe',
      options: [{ optionId: 'once', name: '允许这一次', kind: 'allow_once' }, { optionId: 'session', name: '本会话不再询问', kind: 'allow_always' }],
    },
    {
      kind: 'question', requestId: 'catalog-question-1', threadId: 'catalog-source-2', threadTitle: 'Document Audit Check', threadUpdatedAt: '2026-12-10T01:40:00.000Z',
      title: '是否交付', questions: [{ id: 'q1', question: '128 条样例已通过质检，是否现在交付？', options: [{ value: 'yes', label: '直接交付', recommended: true }, { value: 'wait', label: '先看清单' }] }],
    },
  ],
};

const larkMessagesFixture = [{
  id: 'om_catalog_1', chatId: 'oc_catalog', chatName: 'Sample Data Pipeline', sender: 'Alex Lin',
  at: '2026-12-10T02:00:00.000Z', url: 'https://applink.feishu.cn/client/message/om_catalog_1',
  text: '新批次有 10k 条样例，按链接与文件指纹去重后再看汇总量。', msgType: 'text',
}];

const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const stubPending = page => page.route('**/api/personal/pending', route => json(route, pendingFixture));

/**
 * `hash(seed)` is the address the screen opens at; `ready` is a selector that is on screen once
 * its content has arrived; `phone` runs after load on a phone (opening the drawer, for one).
 * `prepare` installs isolated fixtures before navigation; `open` reveals an area inside the page.
 */
export const SCREENS = [
  {
    id: 'thread',
    name: '对话',
    hash: (seed) => `#/thread/${encodeURIComponent(seed.threads.rich.id)}`,
    ready: '.work-toggle',
  },
  {
    id: 'thread-error',
    name: '出错的对话',
    hash: (seed) => `#/thread/${encodeURIComponent(seed.threads.failed.id)}`,
    ready: '.composer',
  },
  {
    id: 'thread-pending',
    name: '待拍板集中栏',
    hash: (seed) => `#/thread/${encodeURIComponent(seed.threads.rich.id)}`,
    ready: '.pdecision-bar',
    prepare: stubPending,
    open: async (page) => {
      await page.locator('.pdecision-more').click();
      await page.locator('.pdecision-pop').waitFor();
    },
  },
  {
    id: 'thread-lark-search',
    name: '飞书消息派活',
    hash: (seed) => `#/thread/${encodeURIComponent(seed.threads.rich.id)}`,
    ready: '.composer',
    prepare: async (page) => {
      await page.route('**/api/personal/pending', route => json(route, { total: 0, items: [], observedAt: new Date().toISOString() }));
      await page.route('**/api/personal/channels/lark/search?kind=messages*', route => json(route, larkMessagesFixture));
    },
    open: async (page) => {
      await page.getByRole('button', { name: '引用会话或目录', exact: true }).click();
      await page.getByRole('tab', { name: /飞书消息/ }).click();
      await page.locator('.reference-search').fill('去重');
      await page.locator('.lark-result').waitFor();
    },
  },
  {
    id: 'desktop-password',
    name: '桌面密码',
    hash: (seed) => `#/thread/${encodeURIComponent(seed.threads.rich.id)}`,
    ready: '.composer',
    prepare: prepareDesktopPassword,
    open: openDesktopPassword,
  },
  {
    id: 'threads',
    name: '线程列表',
    hash: (seed) => `#/thread/${encodeURIComponent(seed.threads.rich.id)}`,
    ready: '.thread-row',
    phone: async (page) => {
      await page.locator('.menu-btn').first().click();
      await page.locator('.app.drawer-open').waitFor();
    },
    desktopSkip: true, // the desktop list is already in the thread screen
  },
  { id: 'settings', name: '设置', hash: () => '#/settings', ready: '.settings-page' },
  { id: 'settings-push', name: '推送通知设置', hash: () => '#/settings/push', ready: '.push-card' },
  { id: 'settings-dispatch', name: '任务派发设置', hash: () => '#/settings/dispatch', ready: '.dispatch-settings-block' },
  { id: 'settings-assistant', name: '助手与蜂群设置', hash: () => '#/settings/assistant', ready: '[data-testid="swarm-settings-section"]' },
  { id: 'agents', name: '智能体', hash: () => '#/agents', ready: '.main' },
  { id: 'activity', name: '活动', hash: () => '#/activity', ready: '.main' },
  { id: 'schedules', name: '定时任务', hash: () => '#/schedules', ready: '.main' },
  { id: 'todos', name: '待办', hash: () => '#/todos', ready: '.main' },
];

/** Every screen × viewport × theme the catalog covers. */
export function* shots() {
  for (const screen of SCREENS) for (const viewport of VIEWPORTS) {
    if (!viewport.mobile && screen.desktopSkip) continue;
    for (const theme of THEMES) yield { screen, viewport, theme };
  }
}

/** A signed-in page in the given viewport and theme, recording layout shifts from its first paint. */
export async function newScreenPage(browser, viewport, theme) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    isMobile: viewport.mobile,
    hasTouch: viewport.mobile,
    colorScheme: theme,
    reducedMotion: 'reduce',
  });
  await context.addInitScript(([mode, token]) => {
    localStorage.setItem('calli.appearance', JSON.stringify({ mode, palette: 'pure' }));
    localStorage.setItem('calli.token', token);
    window.__shifts = [];
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.hadRecentInput) continue;
          window.__shifts.push({
            at: Math.round(entry.startTime),
            value: entry.value,
            nodes: (entry.sources ?? []).map((s) => s.node && s.node.nodeType === 1
              ? `${s.node.tagName.toLowerCase()}${s.node.className && typeof s.node.className === 'string' ? '.' + s.node.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`
              : '#text'),
          });
        }
      }).observe({ type: 'layout-shift', buffered: true });
    } catch { /* an engine without layout-shift entries records none */ }
  }, [theme, TOKEN]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  return page;
}

/** Opens a screen and waits for its content and a quiet second after it. */
export async function openScreen(page, seed, screen, viewport) {
  if (screen.prepare) await screen.prepare(page);
  await page.goto(`${seed.daemon.base}/${screen.hash(seed)}`);
  await page.locator(screen.ready).first().waitFor({ state: 'attached' });
  if (viewport.mobile && screen.phone) await screen.phone(page);
  if (screen.open) await screen.open(page);
  await page.waitForTimeout(1000);
}

/**
 * What the layout rules measure on the screen as it stands:
 * - shift: the summed layout-shift score since load (input-driven shifts excluded), and its sources;
 * - overflow: the page scrolls sideways, or visible boxes stick out past the right edge unclipped;
 * - smallTargets: on a phone, controls smaller than 32px either way (reported, not a hard rule).
 */
export function measure(page, viewport) {
  return page.evaluate((mobile) => {
    const shifts = window.__shifts ?? [];
    const shift = shifts.reduce((sum, s) => sum + s.value, 0);
    const width = window.innerWidth;
    const doc = document.scrollingElement ?? document.documentElement;
    const describe = (el) => `${el.tagName.toLowerCase()}${typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`;
    const clipped = (el) => {
      for (let p = el.parentElement; p; p = p.parentElement) {
        const style = getComputedStyle(p);
        if (style.overflowX !== 'visible' && p.getBoundingClientRect().right <= width + 1) return true;
        if (style.position === 'fixed') break;
      }
      return false;
    };
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0;
    };
    const sticking = [];
    for (const el of document.body.querySelectorAll('*')) {
      const r = el.getBoundingClientRect();
      if (r.right <= width + 1 || r.left >= width) continue;
      if (!visible(el) || clipped(el)) continue;
      sticking.push(`${describe(el)} → ${Math.round(r.right)}px`);
      if (sticking.length >= 5) break;
    }
    const smallTargets = [];
    if (mobile) {
      for (const el of document.querySelectorAll('button, a[href], [role="button"], [role="menuitem"], input, textarea')) {
        if (!visible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > width) continue;
        if (r.width < 32 || r.height < 32) smallTargets.push(`${el.getAttribute('aria-label') || describe(el)} ${Math.round(r.width)}×${Math.round(r.height)}`);
      }
    }
    return {
      shift: Math.round(shift * 1000) / 1000,
      shiftSources: [...new Set(shifts.filter((s) => s.value >= 0.005).flatMap((s) => s.nodes))].slice(0, 6),
      overflow: doc.scrollWidth > doc.clientWidth + 1 ? [`page scrolls sideways: ${doc.scrollWidth} > ${doc.clientWidth}`, ...sticking] : sticking,
      smallTargets,
    };
  }, viewport.mobile);
}
