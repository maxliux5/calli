import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, forwardRef, memo } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { analyzeTableMetrics, tableTextWeight } from '../src/markdown-table.js';
import { MarkdownTable } from '../src/components/MarkdownTable.js';
import { isInScrolledHorizontalContainer } from '../src/hooks.js';

const src = join(import.meta.dirname, '..', 'src');
const read = (path: string) => readFileSync(join(src, path), 'utf8');

function metricsFor(headers: string[], rows: string[][], hasSpans = false) {
  return analyzeTableMetrics(headers, rows, hasSpans);
}

test('table text weight collapses whitespace and counts CJK and full-width characters double', () => {
  assert.equal(tableTextWeight('Workbench pos=2038'), 18);
  assert.equal(tableTextWeight('  a \n\t b  '), 3);
  assert.equal(tableTextWeight('   '), 0);
  assert.equal(tableTextWeight('中文，Workbench pos=2038'), 24);
  assert.equal(tableTextWeight('あ 한 Ａ'), 8);
  assert.equal(tableTextWeight('😀'), 2, 'emoji count as wide pictographs');
});

test('column widths use header and longest body weights, with floors and caps', () => {
  const compact = metricsFor(['A', 'B', 'C', 'D'], [['x', 'y', 'z', 'w']]);
  assert.deepEqual(compact.colMaxWeights, [1, 1, 1, 1]);
  assert.deepEqual(compact.colMinWidthsPx, [56, 56, 56, 56]);
  assert.equal(compact.tableMinWidthPx, 520, 'four columns always keep the 520px phone scroll floor');

  const longHeader = metricsFor(['H'.repeat(100)], [['x']]);
  assert.deepEqual(longHeader.colMinWidthsPx, [144], 'header width is capped at 144px');

  const longCell = metricsFor(['A'], [['x'.repeat(500)]]);
  assert.deepEqual(longCell.colMinWidthsPx, [240], 'body cell width is capped at 240px');

  const medium = metricsFor(['A', 'B'], [['x'.repeat(40), 'y'.repeat(40)]]);
  assert.deepEqual(medium.colMinWidthsPx, [146, 146]);

  const sixty = metricsFor(['A', 'B'], [['x'.repeat(60), 'y'.repeat(60)]]);
  assert.deepEqual(sixty.colMinWidthsPx, [170, 170]);
  assert.equal(sixty.tableMinWidthPx, null, 'sum exactly 340 stays without a table min width');

  const seventy = metricsFor(['A', 'B'], [['x'.repeat(70), 'y'.repeat(70)]]);
  assert.deepEqual(seventy.colMinWidthsPx, [182, 182]);
  assert.equal(seventy.tableMinWidthPx, 364);
  assert.equal(seventy.showMobileToggle, true);
});

test('short two-column tables get neither a min width nor a mobile toggle', () => {
  const metrics = metricsFor(['项目', '值'], [['状态', '完成'], ['分支', 'fix/markdown']]);
  assert.equal(metrics.colCount, 2);
  assert.equal(metrics.rowCount, 2);
  assert.equal(metrics.tableMinWidthPx, null);
  assert.equal(metrics.defaultCardOnMobile, false);
  assert.equal(metrics.showMobileToggle, false);
});

test('compact four-column status tables stay in table mode but may offer the switch', () => {
  const metrics = metricsFor(
    ['分支', '状态', '最近动作', '下一步'],
    [
      ['集成回归', '运行中', '重复读取 task-ledger.ts', '核对回归日志'],
      ['历史归档', '已完成', '提交测试报告', '等待验收'],
    ],
  );
  assert.equal(metrics.defaultCardOnMobile, false);
  assert.equal(metrics.showMobileToggle, true);
  assert.equal(metrics.tableMinWidthPx, 520);
});

test('dense multi-column tables default to cards on phones through either density trigger', () => {
  const byAverage = metricsFor(
    ['方案', '优点', '代价'],
    [['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60)]],
  );
  assert.equal(byAverage.maxCellWeight, 60);
  assert.equal(byAverage.avgRowWeight, 180);
  assert.equal(byAverage.defaultCardOnMobile, true, 'average row weight threshold is inclusive');

  const byMax = metricsFor(
    ['方案', '状态', '备注'],
    [['长'.repeat(45), '运行中', '短']],
  );
  assert.equal(byMax.maxCellWeight, 90);
  assert.ok(byMax.avgRowWeight < 180);
  assert.equal(byMax.defaultCardOnMobile, true, 'longest-cell threshold is inclusive');

  const longFour = metricsFor(
    ['选项', '实现', '收益', '风险'],
    [['长'.repeat(50), '长'.repeat(50), '长'.repeat(50), '长'.repeat(50)]],
  );
  assert.equal(longFour.defaultCardOnMobile, true);
  assert.equal(longFour.showMobileToggle, true);
  assert.deepEqual(longFour.colMinWidthsPx, [180, 180, 180, 180]);
  assert.equal(longFour.tableMinWidthPx, 720, 'four columns shrink to the desktop budget');
});

test('four long columns fit 720px while five genuinely wide columns keep scrolling', () => {
  const four = metricsFor(
    ['A', 'B', 'C', 'D'],
    [['x'.repeat(120), 'x'.repeat(120), 'x'.repeat(120), 'x'.repeat(120)]],
  );
  assert.deepEqual(four.colMinWidthsPx, [180, 180, 180, 180]);
  assert.equal(four.colMinWidthsPx.reduce((sum, width) => sum + width, 0), 720);
  assert.equal(four.tableMinWidthPx, 720);

  const withShortColumn = metricsFor(
    ['A', 'B', 'C', 'D'],
    [['x'.repeat(120), 'x'.repeat(120), 'x'.repeat(120), 'x']],
  );
  assert.equal(withShortColumn.colMinWidthsPx[3], 56, 'a short column stays at its own floor');
  assert.ok(withShortColumn.colMinWidthsPx.reduce((sum, width) => sum + width, 0) <= 720);

  const five = metricsFor(
    ['A', 'B', 'C', 'D', 'E'],
    [Array(5).fill('x'.repeat(120))],
  );
  assert.deepEqual(five.colMinWidthsPx, [240, 240, 240, 240, 240]);
  assert.equal(five.tableMinWidthPx, 1200);
});

test('cell widths are monotonic across the 12/13 weight boundary', () => {
  const widths: number[] = [];
  for (let weight = 0; weight <= 80; weight++) {
    widths.push(analyzeTableMetrics([''], [['x'.repeat(weight)]], false).colMinWidthsPx[0]);
  }
  assert.equal(widths[12], 112);
  for (let i = 1; i < widths.length; i++) {
    assert.ok(widths[i] >= widths[i - 1], `width shrank from weight ${i - 1} to ${i}: ${widths[i - 1]} → ${widths[i]}`);
  }
});

test('merged cells and empty tables downgrade the card and toggle behavior', () => {
  const longRows = [['长'.repeat(50), '长'.repeat(50), '长'.repeat(50)]];
  const spans = metricsFor(['A', 'B', 'C'], longRows, true);
  assert.equal(spans.defaultCardOnMobile, false);
  assert.equal(spans.showMobileToggle, false);
  assert.ok(spans.tableMinWidthPx !== null, 'sizing still applies to spanned tables');

  const noRows = metricsFor(['A', 'B', 'C'], []);
  assert.equal(noRows.rowCount, 0);
  assert.equal(noRows.defaultCardOnMobile, false);
  assert.equal(noRows.showMobileToggle, false);
});

function renderTable(options: { headerStyle?: React.CSSProperties } = {}) {
  const headers = ['选项', '说明', '状态', '备注'];
  return renderToStaticMarkup(
    createElement(
      MarkdownTable,
      null,
      createElement('thead', null, createElement('tr', null, headers.map((text, index) => (
        createElement('th', { key: text, style: index === 0 ? options.headerStyle : undefined }, text)
      )))),
      createElement('tbody', null, createElement('tr', null,
        createElement('td', { key: 'first' }, createElement('strong', null, '方案 A')),
        createElement('td', { key: 'blank' }, '   '),
        createElement('td', { key: 'image' }, createElement('img', { src: 'shot.png', alt: '' })),
        createElement('td', { key: 'code' }, createElement('code', null, 'pos=2038')),
      )),
    ),
  );
}

test('shared renderer labels body cells, marks only blank cells, and preserves inline children', () => {
  const html = renderTable();
  assert.match(html, /data-label="选项"/);
  assert.match(html, /data-label="说明"/);
  assert.match(html, /data-empty="1"/);
  assert.doesNotMatch(html, /data-label="状态"[^>]*data-empty="1"|data-empty="1"[^>]*data-label="状态"/, 'image cell is not empty');
  assert.match(html, /<strong>方案 A<\/strong>/);
  assert.match(html, /<img src="shot\.png"/);
  assert.match(html, /<code>pos=2038<\/code>/);
  assert.match(html, /<table style="min-width:520px"/);
  assert.match(html, /<th style="min-width:70px">选项<\/th>/, 'header and longest body cell are both considered');
  assert.match(html, /<th style="min-width:56px">说明<\/th>/);
});

test('an author-provided th minWidth wins over the computed floor', () => {
  const html = renderTable({ headerStyle: { minWidth: 200 } });
  assert.match(html, /<th style="min-width:200px"/);
});

/** Makes useIsNarrow() return true during server rendering, where effects do not run. */
function renderAsNarrow(run: () => string): string {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const matchMedia = (query: string) => ({
    matches: query.includes('max-width: 640px'),
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false; },
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { matchMedia } });
  try {
    return run();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

interface StructureOptions {
  headerRows?: number;
  tfoot?: boolean;
  bodyTh?: boolean;
  headers?: string[];
}

function renderLongStructure(options: StructureOptions = {}) {
  const headers = options.headers ?? ['A', 'B', 'C'];
  const headerRowCount = options.headerRows ?? 1;
  const headerRows = Array.from({ length: headerRowCount }, (_, row) => (
    createElement('tr', { key: `head-${row}` }, headers.map((header, index) => (
      createElement('th', { key: `${row}-${index}` }, header)
    )))
  ));
  const bodyRow = createElement('tr', null, headers.map((_, index) => (
    options.bodyTh && index === 0
      ? createElement('th', { key: index }, '长'.repeat(50))
      : createElement('td', { key: index }, '长'.repeat(50))
  )));
  const children = [
    createElement('thead', { key: 'thead' }, headerRows),
    createElement('tbody', { key: 'tbody' }, bodyRow),
  ];
  if (options.tfoot) {
    children.push(createElement('tfoot', { key: 'tfoot' }, createElement('tr', null, (
      headers.map((_, index) => createElement('td', { key: index }, '合计'))
    ))));
  }
  return renderAsNarrow(() => renderToStaticMarkup(createElement(MarkdownTable, null, ...children)));
}

test('dense ordinary tables render as cards on a narrow screen', () => {
  const html = renderLongStructure();
  assert.match(html, /data-table-view="card"/);
  assert.match(html, /class="md-table-bar"/);
  assert.match(html, /<button[^>]*aria-pressed="true"[^>]*>卡片<\/button>/);
});

test('complex structures stay table-only without a switch bar', () => {
  const scenarios: Array<[string, StructureOptions]> = [
    ['a footer', { tfoot: true }],
    ['multiple header rows', { headerRows: 2 }],
    ['no header row', { headerRows: 0 }],
    ['a body header cell', { bodyTh: true }],
    ['all-empty headers', { headers: ['', '  ', ''] }],
  ];
  for (const [name, options] of scenarios) {
    const html = renderLongStructure(options);
    assert.match(html, /data-table-view="table"/, name);
    assert.doesNotMatch(html, /class="md-table-bar"/, `${name}: no switch bar`);
  }
});

test('empty individual headers do not produce data-label attributes', () => {
  const html = renderToStaticMarkup(createElement(
    MarkdownTable,
    null,
    createElement('thead', null, createElement('tr', null,
      createElement('th', null, '选项'),
      createElement('th', null, '   '),
      createElement('th', null, '备注'),
    )),
    createElement('tbody', null, createElement('tr', null,
      createElement('td', null, 'A'),
      createElement('td', null, 'B'),
      createElement('td', null, 'C'),
    )),
  ));
  assert.match(html, /data-label="选项"/);
  assert.match(html, /data-label="备注"/);
  assert.doesNotMatch(html, /data-label=""/);
});

test('KaTeX source annotations and aria-hidden visual layers do not duplicate header text', () => {
  const mathHeader = createElement('span', { className: 'katex' },
    createElement('span', { className: 'katex-mathml' },
      createElement('span', null, 'P99'),
      createElement('annotation', { encoding: 'application/x-tex' }, 'P_{99}')),
    createElement('span', { className: 'katex-html', 'aria-hidden': true }, 'P99'),
    createElement('span', { 'aria-hidden': 'true' }, 'hidden duplicate'),
  );
  const html = renderToStaticMarkup(createElement(
    MarkdownTable,
    null,
    createElement('thead', null, createElement('tr', null,
      createElement('th', null, mathHeader),
      createElement('th', null, '说明'),
    )),
    createElement('tbody', null, createElement('tr', null,
      createElement('td', null, '值'),
      createElement('td', null, 'x'),
    )),
  ));
  assert.match(html, /data-label="P99"/);
  assert.doesNotMatch(html, /data-label="P99P_\{99\}P99"/);
  assert.equal(html.match(/data-label="P99"/g)?.length, 1);
});

test('checkboxes and memo/forwardRef content are not marked empty', () => {
  const MemoEmpty = memo(function MemoEmpty() { return null; });
  const ForwardEmpty = forwardRef<HTMLSpanElement>(function ForwardEmpty(_props, _ref) { return null; });
  const html = renderToStaticMarkup(createElement(
    MarkdownTable,
    null,
    createElement('thead', null, createElement('tr', null,
      createElement('th', null, 'A'),
      createElement('th', null, 'B'),
      createElement('th', null, 'C'),
    )),
    createElement('tbody', null, createElement('tr', null,
      createElement('td', null, createElement('input', { type: 'checkbox' })),
      createElement('td', null, createElement(MemoEmpty)),
      createElement('td', null, createElement(ForwardEmpty)),
    )),
  ));
  const cells = html.match(/<td\b[^>]*>/g) ?? [];
  assert.equal(cells.length, 3);
  for (const cell of cells) assert.doesNotMatch(cell, /data-empty="1"/, cell);
});

test('all four GFM markdown entry points use the shared table renderer', () => {
  const entries = [
    'components/ThreadView.tsx',
    'components/FilesPanel.tsx',
    'components/SkillsPage.tsx',
    'extensions/ui.tsx',
  ];
  for (const path of entries) {
    const code = read(path);
    assert.match(code, /import \{ MarkdownTable \} from '[^']*MarkdownTable'/, `${path} imports MarkdownTable`);
    assert.match(code, /table:\s*MarkdownTable/, `${path} maps the table component`);
  }
  assert.doesNotMatch(read('components/ThreadView.tsx'), /function MarkdownTable/);
  assert.match(read('main.tsx'), /components\/markdown-table\.css/);

  const css = read('components/markdown-table.css');
  assert.match(css, /\.md-table-wrap th,[\s\S]*?\.md-table-wrap td/);
  assert.match(css, /overflow-wrap:\s*break-word/);
  assert.match(css, /word-break:\s*normal/);
  assert.match(css, /text-align:\s*left\s*!important/, 'GFM numeric alignment must not misalign card fields');
  assert.match(css, /td\[data-label\]:not\(\[data-label=''\]\)::before/);
  assert.match(css, /color-mix\(in srgb, var\(--text\) 8%, transparent\)/);
  assert.match(css, /min-width:\s*38px/);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|rgba?\(/, 'new table CSS uses variables, not raw colours');
  assert.doesNotMatch(read('components/supervision-feed.css'), /nth-child\(4\)[\s\S]*?min-width:\s*600px/);

  const memoryCss = readFileSync(join(src, '..', '..', 'ext-memory', 'src', 'memory.css'), 'utf8');
  assert.doesNotMatch(memoryCss, /\.memory-document \.md table/, 'lazy memory styles must not override the shared table display/scroll contract');

  const extensionUi = read('extensions/ui.tsx');
  assert.match(extensionUi, /const EXTENSION_REMARK_PLUGINS/);
  assert.match(extensionUi, /const EXTENSION_MARKDOWN_COMPONENTS/);
});

test('a touch inside a horizontally scrolled table suppresses only the closed-drawer edge gesture', () => {
  const target = (scrollLeft: number | null) => ({
    closest(selector: string) {
      assert.equal(selector, '.md-table-wrap');
      return scrollLeft === null ? null : { scrollLeft };
    },
  }) as unknown as Element;

  assert.equal(isInScrolledHorizontalContainer(target(80)), true);
  assert.equal(isInScrolledHorizontalContainer(target(0)), false);
  assert.equal(isInScrolledHorizontalContainer(target(null)), false);
  assert.equal(isInScrolledHorizontalContainer(null), false);
});
