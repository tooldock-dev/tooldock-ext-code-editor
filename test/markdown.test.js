'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const MarkdownIt = require('markdown-it');
const R = require('../ui/md-render');

const render = (text, opts) => R.create(MarkdownIt, opts).render(text);

test('Markdown 預覽：文件裡的 HTML 一律當成文字，不會執行', () => {
  const html = render('<script>alert(1)</script>\n\n段落 <b>粗</b> <img src=x onerror=alert(1)>');
  assert.ok(!/<script/i.test(html), html);
  assert.ok(!/<b>/.test(html), html);
  assert.ok(!/<img src=x/.test(html), html);
  assert.match(html, /&lt;script&gt;/);
});

test('Markdown 預覽：javascript: 連結不會變成連結', () => {
  const html = render('[按我](javascript:alert(1))');
  assert.ok(!/href="javascript:/i.test(html), html);
});

test('Markdown 預覽：GFM 表格、刪除線、自動連結', () => {
  const html = render('| 項目 | 數量 |\n|---|---:|\n| A | 12 |\n\n~~刪除~~ https://example.com');
  assert.match(html, /<table/);
  assert.match(html, /<td style="text-align:right">12<\/td>/);
  assert.match(html, /<s>刪除<\/s>/);
  assert.match(html, /<a href="https:\/\/example.com">/);
});

test('Markdown 預覽：待辦清單顯示成不能點的核取方塊', () => {
  const html = render('- [ ] 未完成\n- [x] 已完成\n- 一般項目');
  assert.match(html, /<li class="task-item"[^>]*><input type="checkbox" disabled> 未完成/);
  assert.match(html, /<li class="task-item"[^>]*><input type="checkbox" disabled checked> 已完成/);
  assert.match(html, /<li[^>]*>一般項目/);
  assert.ok(!/\[ \]/.test(html), html);
});

test('Markdown 預覽：獨立一行的 <!-- pagebreak --> 顯示成分頁線，其他 HTML 註解照樣當文字', () => {
  const html = render('第一頁\n\n<!-- pagebreak -->\n\n第二頁\n<!-- 註解 -->');
  assert.match(html, /<div class="page-break"[^>]*><\/div>/);
  assert.match(html, /&lt;!-- 註解 --&gt;/);
});

test('Markdown 預覽：最上層的區塊帶原始行號（data-line，從 1 起算）', () => {
  const html = render('# 標題\n\n段落\n\n```js\nx\n```\n');
  assert.match(html, /<h1 data-line="1">/);
  assert.match(html, /<p data-line="3">/);
  assert.match(html, /<code[^>]*data-line="5"|<pre[^>]*data-line="5"/);
});

test('Markdown 預覽：本機圖片改成 data-local 由後端讀取，網路圖片照常顯示', () => {
  const html = render('![圖](<./img/a b.png>) ![網](https://x.test/b.png) ![絕對](C:/pic/c.png) ![資料](data:image/png;base64,AAAA)');
  assert.match(html, /<img data-local="\.\/img\/a%20b\.png" alt="圖">/);
  assert.match(html, /<img src="https:\/\/x\.test\/b\.png" alt="網">/);
  assert.match(html, /<img data-local="C:\/pic\/c\.png" alt="絕對">/);
  assert.match(html, /<img src="data:image\/png;base64,AAAA" alt="資料">/);
  assert.ok(!/<img src="\.\/img/.test(html), html);
});

test('Markdown 預覽：程式碼區塊交給 highlight 上色，認不出的語言不上色', () => {
  const highlight = (code, lang) => (lang === 'js' ? `<span class="hl">${code}</span>` : '');
  const html = render('```js\nlet a\n```\n\n```zzz\n<x>\n```', { highlight });
  assert.match(html, /<span class="hl">let a\n<\/span>/);
  assert.match(html, /&lt;x&gt;/);
});

test('Markdown 預覽：fenceLangs 列出文件用到的程式碼語言', () => {
  const md = R.create(MarkdownIt);
  assert.deepEqual(md.fenceLangs('```js\n1\n```\n\n```Python title\n2\n```\n\n```\n3\n```\n\n```js\n4\n```'), ['js', 'python']);
});

test('Markdown 預覽：isMarkdown 依副檔名判斷', () => {
  assert.equal(R.isMarkdown('README.md'), true);
  assert.equal(R.isMarkdown('a/b/Note.MARKDOWN'), true);
  assert.equal(R.isMarkdown('a.txt'), false);
  assert.equal(R.isMarkdown(null), false);
});

test('mermaid 區塊：輸出佔位 div，不當成程式碼上色', () => {
  const html = render('```mermaid\ngraph TD\nA-->B\n```\n', { highlight: () => '<span>x</span>' });
  assert.match(html, /<div class="mermaid-src"[^>]*>graph TD\nA--&gt;B\n<\/div>/);
  assert.ok(!/<pre/.test(html), html);
});

test('mermaid 區塊：原始碼跳脫', () => {
  const html = render('```mermaid\n<script>x</script>\n```\n');
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.ok(!/<script/.test(html), html);
});

test('mermaid 區塊：保留行號（分割模式捲動對齊用）', () => {
  const html = render('# t\n\n```mermaid\ngraph TD\n```\n');
  assert.match(html, /<div class="mermaid-src" data-line="3">/);
});

test('fenceLangs 不含 mermaid（不需要載入語法上色）', () => {
  assert.deepEqual(R.create(MarkdownIt).fenceLangs('```mermaid\na\n```\n```js\nb\n```\n'), ['js']);
});
