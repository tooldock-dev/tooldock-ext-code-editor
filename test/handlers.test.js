'use strict';
/* 畫面呼叫的後端方法（td.invoke('名稱'…)）都要在 backend/index.js 用 h('名稱'…) 註冊 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('畫面呼叫的每個後端方法都有註冊', () => {
  const ui = ['ui/app.js', 'ui/java.js', 'ui/java-lsp.js', 'ui/lsp.js', 'ui/pdf-view.js'].map(read).join('\n');
  const called = new Set([...ui.matchAll(/td\.invoke\(\s*'([A-Za-z0-9_]+)'/g)].map((m) => m[1]));
  // readDoc 依副檔名選 'decompile' 或 'read'
  for (const m of ui.matchAll(/td\.invoke\([^)]*\?\s*'([A-Za-z0-9_]+)'\s*:\s*'([A-Za-z0-9_]+)'/g)) { called.add(m[1]); called.add(m[2]); }
  const registered = new Set([...read('backend/index.js').matchAll(/\bh\(\s*'([A-Za-z0-9_]+)'/g)].map((m) => m[1]));
  assert.ok(called.size > 20, `只找到 ${called.size} 個呼叫，比對規則可能失效`);
  const missing = [...called].filter((n) => !registered.has(n)).sort();
  assert.deepEqual(missing, [], `畫面呼叫了但後端沒有註冊：${missing.join('、')}`);
});
