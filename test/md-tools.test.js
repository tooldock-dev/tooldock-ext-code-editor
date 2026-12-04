'use strict';
// Markdown 編輯工具列：畫面元素與快捷鍵設定（畫面程式無法在 Node 執行，檢查原始碼）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('Markdown 工具列：index.html 在分頁列下方有 #mdTools', () => {
  const html = read('ui/index.html');
  const row = html.indexOf('id="tabRow"');
  const tools = html.indexOf('id="mdTools"');
  const stage = html.indexOf('id="stage"');
  assert.ok(row > 0 && tools > row && tools < stage, '#mdTools 應該在 #tabRow 之後、#stage 之前');
});

test('Markdown 工具列：粗體 Mod+B、斜體 Mod+I，只在 Markdown 分頁攔截', () => {
  const app = read('ui/app.js');
  assert.match(app, /const MD_KEYS = \{ bold: 'Mod\+B', italic: 'Mod\+I' \}/);
  // 快捷鍵派送要檢查 when，非 Markdown 檔按 Ctrl+B 不應被攔下
  assert.match(app, /if \(c\.when && !c\.when\(\)\) return false;/);
});

test('畫面程式：for…of 只能用在 $$()（$() 回傳單一元素，不能迭代）', () => {
  for (const f of ['ui/app.js', 'ui/pdf-view.js']) {
    const bad = read(f).split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => /\bof \$\(/.test(l));
    assert.deepEqual(bad, [], `${f}：${bad.map(([n]) => `第 ${n} 行`).join('、')} 用 for…of 迭代 $()`);
  }
});
