'use strict';
/* 程式碼導覽：字詞索引（搜尋預先篩選）、檔案大綱、找呼叫者、符號搜尋 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const C = require('../ui/code-core');
const symbols = require('../backend/symbols');
const search = require('../backend/search');

async function withTmp(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ce-cnav-')));
  try { return await fn(dir); } finally { symbols.forget(dir); fs.rmSync(dir, { recursive: true, force: true }); }
}
const write = (dir, rel, data) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), data); };

test('字詞袋與預先篩選：英數字段落落在同一個字詞內，邊界正確', () => {
  const blob = C.wordBlob('repo.findById(id); // Über_größe x1');

  for (const w of ['repo', 'findbyid', 'id', 'x1']) assert.ok(blob.includes(`\n${w}\n`), w);
  const may = (q) => C.blobMayMatch(blob, C.wordNeedles(q));
  assert.ok(may({ query: 'findById' }));
  assert.ok(may({ query: 'ById' }), '子字串');
  assert.ok(may({ query: 'repo.find' }), '前段是字尾、後段是字首');
  assert.ok(!may({ query: 'repo.findX' }));
  assert.ok(may({ query: 'FINDBYID' }), '不分大小寫一律通過（實際比對再分）');
  assert.ok(!may({ query: 'find', word: true }), '整個字相符：find 不是完整的字');
  assert.ok(may({ query: 'id', word: true }));
  assert.ok(!may({ query: '.findById(z' }), 'z 必須是某個字的字首');
  assert.ok(may({ query: '.findById(x' }), 'x 是 x1 的字首');
  assert.equal(C.wordNeedles({ query: 'a.*b', regex: true }), null, '規則運算式不篩選');
  assert.equal(C.wordNeedles({ query: '中文 + -' }), null, '沒有英數字不篩選');
  assert.ok(C.blobMayMatch(null, ['\nx\n']), '不知道的檔案一律讀');
});

test('預先篩選不會漏掉結果：隨機查詢與逐檔比對相同', () => {
  const texts = ['getUser(id).name', 'a_b.c-d e$f', 'Über.getX()', 'foo\nbar  baz_qux', 'x=1;y=x+2'];
  const queries = ['get', 'User(', '.name', 'b.c', 'c-d e', '$f', 'r.get', 'X()', 'bar  baz', 'baz_q', '=x+', 'y=x', 'qux', 'o\nb'];
  for (const text of texts) {
    const blob = C.wordBlob(text);
    for (const query of queries) {
      for (const word of [false, true]) {
        for (const caseSens of [false, true]) {
          const found = C.findInText(text, C.searchRegex({ query, word, caseSens })).matches.length > 0;
          if (found) assert.ok(C.blobMayMatch(blob, C.wordNeedles({ query, word })), `${JSON.stringify(text)} ${JSON.stringify(query)} word=${word}`);
        }
      }
    }
  }
});

test('blankCode：註解與字串換成空白，位置不變', () => {
  const js = 'a("x(y)"); // b()\n/* c() */ d(`e(${f})`);';
  const b = C.blankCode(js, 'javascript');
  assert.equal(b.length, js.length);
  assert.ok(b.includes('a(') && b.includes('d(') && !b.includes('b()') && !b.includes('c()') && !b.includes('e('));
  assert.ok(!C.blankCode('x = "f()" # g()\n', 'python').includes('g()'));
  assert.ok(C.blankCode("fn a<'a>(x: &'a str) { b() }", 'rust').includes('b()'), "Rust 的 'a 不是字元");
  assert.ok(!C.blankCode('s = """\nf()\n"""\n', 'python').includes('f()'));
});

test('大綱：所在類別與範圍（Java、Python、JS）', () => {
  const java = 'class A {\n  void f() {\n    g();\n  }\n  static class B {\n    int h(int x) {\n      return 1;\n    }\n  }\n}\n';
  const o = C.outline(java, 'java').map((s) => `${s.kind}:${s.owner}.${s.name}`);
  assert.deepEqual(o, ['類別:.A', '方法:A.f', '類別:A.B', '方法:B.h']);
  const py = 'class K:\n    def m(self):\n        pass\n\ndef top():\n    pass\n';
  assert.deepEqual(C.outline(py, 'python').map((s) => `${s.owner}.${s.name}`), ['.K', 'K.m', '.top']);
  const js = 'class Shop {\n  total(items) {\n    return sum(items);\n  }\n}\nfunction sum(a) { return a.length; }\n';
  assert.deepEqual(C.outline(js, 'javascript').map((s) => `${s.owner}.${s.name}`), ['.Shop', 'Shop.total', '.sum']);
});

test('呼叫點：呼叫者、方法參照、建構子，略過定義、註解、字串', () => {
  const java = [
    'class Svc {',
    '  /** getUser() */',
    '  User getUser(int id) { return repo.find(id); }',
    '  void run() {',
    '    String s = "getUser(";',
    '    User u = getUser(1);',
    '    list.forEach(this::getUser);',
    '    this.<User>getUser(2);',
    '  }',
    '}',
  ].join('\n');
  const sites = C.callSitesIn(java, 'java', 'getUser');
  assert.deepEqual(sites.map((s) => [s.line, s.caller && `${s.caller.owner}.${s.caller.name}`]), [[6, 'Svc.run'], [7, 'Svc.run'], [8, 'Svc.run']]);
  const g = C.groupCalls(sites);
  assert.equal(g.length, 1);
  assert.equal(g[0].calls.length, 3);
  const py = 'def a():\n    b()\n\ndef b():\n    pass\n\nb()\n';
  assert.deepEqual(C.callSitesIn(py, 'python', 'b').map((s) => [s.line, s.caller ? s.caller.name : null]), [[2, 'a'], [7, null]]);
  assert.deepEqual(C.callSitesIn('x', 'java', 'a b'), [], '不是名稱');
});

test('模糊比對與符號查詢', () => {
  assert.ok(C.fuzzyScore('getUser', 'getUser') > C.fuzzyScore('getUser', 'get'));
  assert.ok(C.fuzzyScore('getUser', 'get') > C.fuzzyScore('getUser', 'gU'));
  assert.ok(C.fuzzyScore('getUser', 'gU') > C.fuzzyScore('getUser', 'user'));
  assert.ok(C.fuzzyScore('getUser', 'user') > C.fuzzyScore('getUser', 'gtsr'));
  assert.equal(C.fuzzyScore('getUser', 'xyz'), -1);
  assert.deepEqual(C.parseSymbolQuery('Svc.get'), { owner: 'Svc', name: 'get' });
  assert.deepEqual(C.parseSymbolQuery('Svc#'), { owner: 'Svc', name: '' });
  assert.deepEqual(C.parseSymbolQuery('Svc::run'), { owner: 'Svc', name: 'run' });
  assert.deepEqual(C.parseSymbolQuery('run'), { owner: null, name: 'run' });
  assert.equal(C.symbolScore({ name: 'run', owner: 'Other' }, C.parseSymbolQuery('Svc.run')), -1);
  assert.ok(C.symbolScore({ name: 'run', owner: 'Svc' }, C.parseSymbolQuery('Svc.')) > 0);
});

test('後端：找呼叫者、符號搜尋、類別成員、搜尋使用索引（結果與不用索引相同）', () => withTmp(async (dir) => {
  write(dir, 'src/Svc.java', 'package a;\npublic class Svc {\n  public User getUser(int id) { return null; }\n  void run() { getUser(1); }\n}\n');
  write(dir, 'src/Web.java', 'package a;\nclass Web {\n  private Svc svc;\n  void handle() {\n    svc.getUser(2);\n    svc.getUser(3);\n  }\n}\n');
  write(dir, 'src/Other.java', 'package b;\nclass Other {\n  void x() { cache.getUser(4); }\n}\n');
  write(dir, 'src/Sub.java', 'package c;\nclass Base2 {}\nclass Sub extends Base2 implements Serializable {}\nclass Leaf extends Sub {\n  void z() { getUser(5); }\n}\n');
  write(dir, 'src/Mid.java', 'package c;\nclass Mid extends Svc {}\n');
  write(dir, 'src/Use.java', 'package c;\nclass Use {\n  Mid m;\n  void w() { m.getUser(6); }\n}\n');
  write(dir, 'src/None.java', 'class None { void y() {} }\n');
  write(dir, 'docs/notes.md', 'call getUser() later\n');
  const scope = '';
  const r = await symbols.callers(dir, scope, { name: 'getUser', owner: 'Svc' });
  const got = r.items.map((g) => `${g.rel}:${g.caller.owner}.${g.caller.name}:${g.calls.length}:${g.likely ? 'likely' : 'other'}`);
  // Use.java 只提到 Svc 的子類別 Mid 也算很可能；Leaf 繼承的是無關的 Sub
  assert.deepEqual(got, ['src/Svc.java:Svc.run:1:likely', 'src/Use.java:Use.w:1:likely', 'src/Web.java:Web.handle:2:likely', 'src/Other.java:Other.x:1:other', 'src/Sub.java:Leaf.z:1:other']);
  assert.equal(r.stats.scanned, 5, 'None.java、Mid.java 與 Markdown 不讀');
  // 符號搜尋
  let s = await symbols.workspaceSymbols(dir, scope, { query: 'gU' });
  assert.equal(s.items[0].name, 'getUser');
  assert.equal(s.items[0].owner, 'Svc');
  s = await symbols.workspaceSymbols(dir, scope, { query: 'Web.' });
  assert.deepEqual(s.items.map((x) => x.name).sort(), ['handle', 'svc']);
  // 搜尋：索引尚未建立時回傳 null，建立後篩選
  symbols.forget(dir);
  assert.equal(await symbols.wordFilter(dir, scope), null);
  await new Promise((res) => setTimeout(res, 50));
  const idx = await symbols.wordFilter(dir, scope);
  assert.ok(idx);
  for (const q of [{ query: 'getUser' }, { query: 'svc.get' }, { query: 'GETUSER', caseSens: true }, { query: 'user', word: true }, { query: 'later' }]) {
    const a = await search.search(dir, q, scope);
    const b = await search.search(dir, q, scope, null, idx);
    assert.deepEqual(b.files.map((f) => [f.rel, f.matches.length]), a.files.map((f) => [f.rel, f.matches.length]), JSON.stringify(q));
    assert.ok(b.indexed);
  }
  const b = await search.search(dir, { query: 'getUser' }, scope, null, idx);
  assert.equal(b.searched, 6, '不含 getUser 的 None.java、Mid.java 沒有讀');
  assert.equal(b.pruned, 2);
  assert.ok(b.fromIndex, '範圍相同時沿用索引的檔案清單');
  assert.equal((await search.search(dir, { query: 'getUser' }, 'docs', null, idx)).fromIndex, false, '範圍不同時自己走資料夾');
  // 修改後立刻搜尋：索引先更新
  write(dir, 'src/None.java', 'class None { void y() { getUser(9); } }\n');
  fs.utimesSync(path.join(dir, 'src', 'None.java'), new Date(), new Date(Date.now() + 5000));
  const c = await search.search(dir, { query: 'getUser' }, scope, null, await symbols.wordFilter(dir, scope));
  assert.ok(c.files.some((f) => f.rel === 'src/None.java'));
  // 新增與刪除的檔案：沿用索引的檔案清單時也看得到
  write(dir, 'src/New.java', 'class New { void q() { getUser(10); } }\n');
  fs.rmSync(path.join(dir, 'src', 'Web.java'));
  const d = await search.search(dir, { query: 'getUser' }, scope, null, await symbols.wordFilter(dir, scope));
  assert.ok(d.fromIndex);
  assert.ok(d.files.some((f) => f.rel === 'src/New.java'));
  assert.ok(!d.files.some((f) => f.rel === 'src/Web.java'));
}));

test('沿用索引搜尋沒有結果時，索引建立後才出現的排除資料夾也算進略過數量', async () => withTmp(async (dir) => {
  const scope = { exclude: '', patterns: 'Pods/', gitignore: false };
  write(dir, 'src/a.js', 'const a = 1;\n');
  await symbols.refresh(dir, scope);
  const idx = await symbols.wordFilter(dir, scope);
  assert.ok(idx);
  write(dir, 'ios/Pods/lib.m', '// NEEDLE\n');
  const r = await search.search(dir, { query: 'NEEDLE' }, scope, null, idx);
  assert.ok(r.fromIndex);
  assert.equal(r.total, 0);
  assert.ok(r.ignored > 0, `略過數量：${r.ignored}`);
}));
