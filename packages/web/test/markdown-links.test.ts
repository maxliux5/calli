import { test } from 'node:test';
import assert from 'node:assert/strict';
import remarkGfm from 'remark-gfm';
import React, { type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import { pathLinks, threadLinkIndex, threadMentions, trimAutolinkJunk } from '../src/markdown-links.js';
import { placeImages, stripPaths } from '../src/image-places.js';
import { imagePlaces } from '../src/timeline.js';
import { linkTarget } from '../src/paths.js';

const render = (text: string) =>
  renderToStaticMarkup(React.createElement(Markdown, { remarkPlugins: [remarkGfm, trimAutolinkJunk] }, text));

/** The answer with the paths in its sentences turned into links, every address kept as written. */
const linked = (text: string, plugins: NonNullable<ComponentProps<typeof Markdown>['remarkPlugins']> = [remarkGfm, pathLinks()]) =>
  renderToStaticMarkup(React.createElement(Markdown, { remarkPlugins: plugins, urlTransform: (url: string) => url }, text));

test('autolinks do not swallow emphasis markers or CJK punctuation', () => {
  const html = render('打开（或刷新）\n**http://192.0.2.10:8899/**（PID 3174724）：');
  assert.ok(!/%EF%BC%88/.test(html), 'no percent-encoded CJK inside the link: ' + html);
  assert.ok(html.includes('href="http://192.0.2.10:8899/"'), 'the link is the plain address: ' + html);
  assert.ok(html.includes('<strong>'), 'the emphasis is restored: ' + html);
  assert.ok(!/\*\*/.test(html), 'no literal markers remain: ' + html);
});

test('a plain autolink is left alone', () => {
  const html = render('see https://example.com/a for more');
  assert.ok(html.includes('href="https://example.com/a"'), html);
  assert.ok(html.includes('>https://example.com/a</a> for more'), html);
});

test('trailing CJK punctuation is handed back to the text', () => {
  const html = render('见 http://10.0.0.1:8899/，然后继续。');
  assert.ok(html.includes('href="http://10.0.0.1:8899/"'), html);
  assert.ok(html.includes('8899/</a>，然后继续。'), html);
});

test('balanced parentheses inside autolinks are preserved while wrapping parens stay outside', () => {
  const wiki = 'https://en.wikipedia.org/wiki/Foo_(bar)';
  assert.equal(render(`见 ${wiki}，继续`), `<p>见 <a href="${wiki}">${wiki}</a>，继续</p>`);
  assert.equal(render(`(${wiki})`), `<p>(<a href="${wiki}">${wiki}</a>)</p>`);
});

test('an explicit document link keeps its full label and HTTPS destination', () => {
  const label = '项目 Advisor / SystemOne 实验交接：换机器恢复与继续操作';
  const html = render(`交接文档：[${label}](https://docs.example.com/docx/handover)。`);
  assert.equal(html, `<p>交接文档：<a href="https://docs.example.com/docx/handover">${label}</a>。</p>`);
});

test('explicit links keep punctuation, stars, titles, and file destinations', () => {
  for (const [label, destination] of [
    ['报告（第一版），继续。', 'https://docs.example.com/report'],
    ['Download!', 'https://docs.example.com/download'],
    ['file_name*', './notes.md'],
    ['文件：第 12 行', '/work/notes.md#L12'],
  ]) {
    assert.equal(render(`[${label}](${destination} "Details")`), `<p><a href="${destination}" title="Details">${label}</a></p>`);
  }
});

test('an explicit link whose label equals its URL is not trimmed', () => {
  const address = 'https://example.com/报告，第一版。';
  assert.equal(render(`[${address}](${address})`), `<p><a href="https://example.com/%E6%8A%A5%E5%91%8A%EF%BC%8C%E7%AC%AC%E4%B8%80%E7%89%88%E3%80%82">${address}</a></p>`);
});

test('angle-bracket autolinks retain explicitly delimited punctuation', () => {
  const address = 'https://example.com/report!';
  assert.equal(render(`<${address}>`), `<p><a href="${address}">${address}</a></p>`);
});

test('reference links keep their full labels and destinations', () => {
  assert.equal(render('[文档：恢复步骤][doc]\n\n[doc]: https://docs.example.com/handover'), '<p><a href="https://docs.example.com/handover">文档：恢复步骤</a></p>');
});

test('www autolinks keep their HTTP prefix when punctuation is trimmed', () => {
  assert.equal(render('www.example.com/report，继续。'), '<p><a href="http://www.example.com/report">www.example.com/report</a>，继续。</p>');
});

test('literal autolink cleanup stays isolated from explicit links in the same paragraph', () => {
  assert.equal(render('[文档：恢复](https://docs.example.com/handover) 和 **https://example.com/report**（进程）'), '<p><a href="https://docs.example.com/handover">文档：恢复</a> 和 <strong><a href="https://example.com/report">https://example.com/report</a></strong>（进程）</p>');
});

test('a path written in a sentence opens its file, at the line when one is written', () => {
  const path = '/work/app/packages/web/src/threads.ts';
  assert.equal(linked(`相关判定代码：${path}:3055`), `<p>相关判定代码：<a href="${path}:3055">${path}:3055</a></p>`);
  for (const suffix of [':12', ':12:5', '#L12', '#L12-L20']) {
    assert.equal(linked(`见 /work/a.ts${suffix}。`), `<p>见 <a href="/work/a.ts${suffix}">/work/a.ts${suffix}</a>。</p>`);
  }
  // Where such a link leads: the file, with the line still on the path for the viewer to split off.
  assert.deepEqual(linkTarget(`${path}:3055`), { kind: 'file', path: `${path}:3055` });
});

test('each path is its own link, and the words around it are left alone', () => {
  assert.equal(linked('see /work/a.min.js and /work/b/c.d.ts.'), '<p>see <a href="/work/a.min.js">/work/a.min.js</a> and <a href="/work/b/c.d.ts">/work/b/c.d.ts</a>.</p>');
  assert.equal(linked('**/work/a.md**，再改/work/b.md的第二行'), '<p><strong><a href="/work/a.md">/work/a.md</a></strong>，再改<a href="/work/b.md">/work/b.md</a>的第二行</p>');
  assert.equal(linked('| file |\n| --- |\n| /work/a.md |'), '<table><thead><tr><th>file</th></tr></thead><tbody><tr><td><a href="/work/a.md">/work/a.md</a></td></tr></tbody></table>');
  assert.equal(linked('- /work/a.md\n- /work/b.md\n'), '<ul>\n<li><a href="/work/a.md">/work/a.md</a></li>\n<li><a href="/work/b.md">/work/b.md</a></li>\n</ul>');
});

test('what is not a file to open stays as written', () => {
  assert.equal(linked('`/work/a.md` 和 `/work/b.md:12`'), '<p><code>/work/a.md</code> 和 <code>/work/b.md:12</code></p>');
  assert.equal(linked('```\ncat /work/a.md\n```'), '<pre><code>cat /work/a.md\n</code></pre>');
  assert.equal(linked('[the plan](/work/a.md)'), '<p><a href="/work/a.md">the plan</a></p>');
  assert.equal(linked('see https://example.com/a/b.md and ftp://host/a/b.md'), '<p>see <a href="https://example.com/a/b.md">https://example.com/a/b.md</a> and ftp://host/a/b.md</p>');
  assert.equal(
    linked('docs/a.md ./docs/a.md x/y/a.md C:/work/a.md /work/src /api/threads /work/Makefile 3.14/2.72'),
    '<p>docs/a.md ./docs/a.md x/y/a.md C:/work/a.md /work/src /api/threads /work/Makefile 3.14/2.72</p>',
  );
});

test('a picture named in a sentence is shown, not linked', () => {
  const html = renderToStaticMarkup(React.createElement(Markdown, {
    remarkPlugins: [remarkGfm, pathLinks(), placeImages(imagePlaces('截图：/tmp/shots/light.png\n\n看完。'))],
    components: { div: (props: { className?: string; 'data-paths'?: unknown }) => React.createElement('i', null, `[${stripPaths(props)?.join(',')}]`) },
  }, '截图：/tmp/shots/light.png\n\n看完。'));
  assert.equal(html, '<p>截图：</p>\n<i>[/tmp/shots/light.png]</i>\n<p>看完。</p>');
});

test('paths and thread mentions link in the same sentence', () => {
  const id = '37958237-dd35-413c-8981-7d0b9ce55234';
  const html = linked(`见「督办的范围」(${id.slice(0, 8)})，代码在 /work/a.md:12。`, [remarkGfm, threadMentions(threadLinkIndex([{ id, title: '督办的范围' }])), pathLinks()]);
  assert.equal(html, `<p>见<a href="thread://${id}" title="督办的范围">「督办的范围」(37958237)</a>，代码在 <a href="/work/a.md:12">/work/a.md:12</a>。</p>`);
});
