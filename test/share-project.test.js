'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../ui/code-core');

const GIT = { extId: 'git-tool', name: 'Git 工具', title: '在 Git 工具開啟', icon: '🌿' };
const OTHER = { extId: 'deploy', name: '部署工具', title: '部署這個專案', icon: '🚀' };
const kinds = (items) => items.map((it) => (it === '-' ? '-' : it.kind));

test('分享專案選單：每個接收端一行，接著是本機動作', () => {
  const items = C.shareProjectMenu([GIT, OTHER], { mac: false });
  assert.deepEqual(kinds(items), ['receiver', 'receiver', '-', 'terminal', 'reveal', 'copyPath']);
  assert.equal(items[0].extId, 'git-tool');
  assert.equal(items[0].label, '🌿 Git 工具：在 Git 工具開啟');
  assert.equal(items[1].label, '🚀 部署工具：部署這個專案');
  assert.equal(items[4].label, '在檔案總管中顯示');
  assert.equal(C.shareProjectMenu([GIT], { mac: true })[3].label, '在 Finder 中顯示');
});

test('分享專案選單：只有一個接收端時也列出來，讓使用者自己選', () => {
  const items = C.shareProjectMenu([GIT], { mac: false });
  assert.deepEqual(kinds(items), ['receiver', '-', 'terminal', 'reveal', 'copyPath']);
});

test('分享專案選單：沒有接收端時提示可以安裝的工具，本機動作照常提供', () => {
  const items = C.shareProjectMenu([], { mac: false });
  assert.deepEqual(kinds(items), ['none', '-', 'terminal', 'reveal', 'copyPath']);
  assert.match(items[0].label, /沒有可以接收專案的工具/);
});

test('分享專案選單：排除程式碼編輯器自己、缺少欄位時用名稱代替', () => {
  const self = { extId: 'code-editor', name: '程式碼編輯器', title: '在程式碼編輯器開啟', icon: '💻' };
  const bare = { extId: 'x', name: 'X 工具' };
  const items = C.shareProjectMenu([self, bare], { mac: false });
  assert.deepEqual(kinds(items), ['receiver', '-', 'terminal', 'reveal', 'copyPath']);
  assert.equal(items[0].label, 'X 工具');
});

test('分享專案選單：local: false（檔案樹的資料夾右鍵）只列接收端', () => {
  assert.deepEqual(kinds(C.shareProjectMenu([GIT, OTHER], { local: false })), ['receiver', 'receiver']);
  assert.deepEqual(kinds(C.shareProjectMenu([], { local: false })), ['none']);
});

test('專案交換包：git-tool.project v1 的 name、path，帶檔案時加上相對路徑與行號', () => {
  assert.deepEqual(C.projectPayload({ name: 'app', root: '/w/app' }), { name: 'app', path: '/w/app' });
  assert.deepEqual(
    C.projectPayload({ name: 'app', root: '/w/app', file: 'src/a.js', line: 12 }),
    { name: 'app', path: '/w/app', file: 'src/a.js', line: 12 },
  );
  // 行號不合理時不帶；沒有檔案時也不帶行號
  assert.deepEqual(C.projectPayload({ name: 'app', root: '/w/app', file: 'a.js', line: 0 }), { name: 'app', path: '/w/app', file: 'a.js' });
  assert.deepEqual(C.projectPayload({ name: 'app', root: '/w/app', line: 3 }), { name: 'app', path: '/w/app' });
});
