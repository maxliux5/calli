import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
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
  assert.equal(longFour.tableMinWidthPx, 868);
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
  assert.match(html, /<th style="min-width:73px">选项<\/th>/, 'header and longest body cell are both considered');
  assert.match(html, /<th style="min-width:58px">说明<\/th>/);
});

test('an author-provided th minWidth wins over the computed floor', () => {
  const html = renderTable({ headerStyle: { minWidth: 200 } });
  assert.match(html, /<th style="min-width:200px"/);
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
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|rgba?\(/, 'new table CSS uses variables, not raw colours');
  assert.doesNotMatch(read('components/supervision-feed.css'), /nth-child\(4\)[\s\S]*?min-width:\s*600px/);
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
