'use strict';
/* Trigram＋CJK Bigram 倒排索引、Regex 字面量萃取器、LRU 內容快取與 findLiteralInText 等價性測試 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const C = require('../ui/code-core');
const { TrigramIndex, ContentCache, extractRegexQuery } = require('../backend/trigram-index');
const symbols = require('../backend/symbols');
const search = require('../backend/search');

async function withTmp(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ce-sperf-')));
  try { return await fn(dir); } finally { symbols.forget(dir, { purge: true }); fs.rmSync(dir, { recursive: true, force: true }); }
}
const write = (dir, rel, data) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), data); };

test('TrigramIndex：ASCII trigram、CJK bigram、增量更新、compact 與二進位序列化', () => {
  const idx = new TrigramIndex({ maxCacheBytes: 1024 * 1024 });
  idx.addOrUpdate('a.java', { text: 'public class BeanFactory { void getBean() {} }' });
  idx.addOrUpdate('b.java', { text: 'public class UserService { void findUser() {} }' });
  idx.addOrUpdate('c.md', { text: '跨檔案搜尋與編譯速度提升說明' });
  idx.addOrUpdate('d.txt', { text: null, unknown: true });

  // ASCII 查詢（大小寫折疊）
  const q1 = idx.query({ query: 'beanfactory' });
  assert.deepEqual(q1.rels.sort(), ['a.java', 'd.txt'], 'unknown 檔 d.txt 必須保留，b.java/c.md 排除');
  assert.equal(q1.pruned, 2);

  // 不存在的字詞只留 unknown
  const qMiss = idx.query({ query: 'zzqqNotExist' });
  assert.deepEqual(qMiss.rels, ['d.txt']);

  // CJK 中文查詢（bigram）
  const qZh = idx.query({ query: '搜尋' });
  assert.deepEqual(qZh.rels.sort(), ['c.md', 'd.txt']);
  assert.equal(qZh.pruned, 2);

  // 過短的查詢（< 3 ASCII 或 < 2 CJK）回傳 null
  assert.equal(idx.query({ query: 'ab' }), null);
  assert.equal(idx.query({ query: '搜' }), null);

  // 更新與刪除
  idx.addOrUpdate('b.java', { text: 'public class UserService { void getBean() {} }' });
  idx.remove('a.java');
  assert.deepEqual(idx.query({ query: 'getBean' }).rels.sort(), ['b.java', 'd.txt']);

  // 序列化 / 反序列化
  const buf = idx.serialize({ cacheVersion: 'test:1', root: '/proj' });
  const idx2 = new TrigramIndex({ maxCacheBytes: 0 });
  assert.equal(idx2.deserialize(buf, { cacheVersion: 'wrong', root: '/proj' }), false);
  assert.equal(idx2.deserialize(buf, { cacheVersion: 'test:1', root: '/proj' }), true);
  assert.deepEqual(idx2.query({ query: 'getBean' }).rels.sort(), ['b.java', 'd.txt']);
  assert.deepEqual(idx2.query({ query: '編譯速度' }).rels.sort(), ['c.md', 'd.txt']);

  // 大量寫入觸發自動 compact()（門檻 256，於第 256 筆壓縮後僅剩 320 - 256 + 1 = 65 筆以內）
  for (let i = 0; i < 320; i++) {
    idx.addOrUpdate(`gen/f${i}.js`, { text: `const item_${i} = value_${i};\n` });
  }
  assert.ok(idx.dirtyDocs.size < 256, '超過門檻應已自動 compact');
  assert.deepEqual(idx.query({ query: 'item_250' }).rels.sort(), ['d.txt', 'gen/f250.js']);
});

test('extractRegexQuery：保守性與常用模式萃取', () => {
  assert.deepEqual(extractRegexQuery('get\\w+Bean'), [['get', 'Bean']]);
  assert.deepEqual(extractRegexQuery('fooBar|bazQux'), [['fooBar'], ['bazQux']]);
  assert.deepEqual(extractRegexQuery('a?bcdef'), [['bcdef']]);
  assert.deepEqual(extractRegexQuery('foo\\.bar'), [['foo.bar']]);
  assert.deepEqual(extractRegexQuery('(?:alpha|beta)Gamma'), [['alpha', 'Gamma'], ['beta', 'Gamma']]);
  assert.deepEqual(extractRegexQuery('prefix(?=lookahead)suffix'), [['prefix', 'suffix']]);
  assert.deepEqual(extractRegexQuery('foo[0-9]+barBaz'), [['foo', 'barBaz']]);
  assert.deepEqual(extractRegexQuery('跨檔案.*速度'), [['跨檔案', '速度']]);

  // 無法安全剪枝時回傳 null
  assert.equal(extractRegexQuery('foo|.*'), null);
  assert.equal(extractRegexQuery('a.*b'), null);
  assert.equal(extractRegexQuery('ab|cd'), null);
  assert.equal(extractRegexQuery('foo?bar?'), null);

  // 驗證零漏報：對多種文字與 regex 組合，有匹配的文件一定要通過 trigram query
  const texts = [
    'getUserBean() and getOrderBean()',
    'fooBar bazQux alphaGamma betaGamma',
    'foo.bar foo123barBaz',
    '跨檔案搜尋引擎速度超快',
    'prefixlookaheadsuffix',
  ];
  const idx = new TrigramIndex();
  texts.forEach((t, i) => idx.addOrUpdate(`f${i}.txt`, { text: t }));
  const patterns = ['get\\w+Bean', 'fooBar|bazQux', 'foo\\.bar', '(?:alpha|beta)Gamma', 'prefix(?=lookahead)suffix', 'foo[0-9]+barBaz', '跨檔案.*速度'];
  for (const pat of patterns) {
    const re = new RegExp(pat, 'gim');
    const cand = idx.query({ query: pat, regex: true });
    assert.ok(cand, pat);
    const set = new Set(cand.rels);
    texts.forEach((t, i) => {
      if (C.findInText(t, re).matches.length > 0) {
        assert.ok(set.has(`f${i}.txt`), `pattern=${pat} 漏掉了 f${i}.txt`);
      }
    });
  }
});

test('ContentCache：LRU 淘汰、上限調整與失效', () => {
  const c = new ContentCache(10);
  c.set('a', { text: '1234', bytes: 4 });
  c.set('b', { text: '5678', bytes: 4 });
  assert.equal(c.get('a').text, '1234'); // a 變成最近使用
  c.set('c', { text: '9012', bytes: 4 }); // 淘汰 b
  assert.equal(c.get('b'), null);
  assert.equal(c.get('a').text, '1234');
  assert.equal(c.get('c').text, '9012');
  c.setMaxBytes(4);
  assert.equal(c.bytes <= 4, true);
  c.setMaxBytes(0);
  assert.equal(c.map.size, 0);
});

test('findLiteralInText：與 findInText（RegExp）結果 100% 一致', () => {
  const texts = [
    'foo bar FOO\nfoo_bar baz\ngetUser(foo) foo\n',
    'line1\n  needle  \nneedle\nmyneedle needlex\n',
    '跨檔案搜尋 搜尋結果\n第二行搜尋\n',
    'multi\nline\nmatch\nend',
    'a'.repeat(80) + 'TARGET' + 'b'.repeat(140) + '\n',
  ];
  const queries = ['foo', 'FOO', 'needle', '搜尋', 'line\nmatch', 'TARGET'];
  for (const text of texts) {
    for (const query of queries) {
      for (const caseSens of [false, true]) {
        for (const word of [false, true]) {
          const re = C.searchRegex({ query, caseSens, word });
          const expected = C.findInText(text, re, { limit: 1000 });
          const actual = C.findLiteralInText(text, { query, caseSens, word, limit: 1000 });
          assert.deepEqual(actual, expected, JSON.stringify({ query, caseSens, word, text: text.slice(0, 20) }));
        }
      }
    }
  }
  // 截斷 limit 一致
  const rep = 'foo '.repeat(20);
  assert.deepEqual(
    C.findLiteralInText(rep, { query: 'foo', limit: 5 }),
    C.findInText(rep, C.searchRegex({ query: 'foo' }), { limit: 5 }),
  );
  // 特殊 Unicode 大小寫折疊（ı / İ）應回傳 null 讓呼叫端安全退回 RegExp
  assert.equal(C.findLiteralInText('İstanbul', { query: 'i', caseSens: false }), null);
});

test('端到端：Regex 與中文搜尋在 Trigram＋內容快取下與無索引完全一致，且 .tri 隨存檔保存與清除', () => withTmp(async (dir) => {
  const dataDir = path.join(dir, 'data');
  const proj = path.join(dir, 'proj');
  symbols.configure({ dataDir, watch: false });
  write(proj, 'src/a.java', 'public class Alpha { void getOrderBean() {} }\n');
  write(proj, 'src/b.java', 'public class Beta { void getUserBean() {} }\n');
  write(proj, 'src/c.md', '這個編輯器支援跨檔案搜尋加速與編譯加速\n');
  write(proj, 'src/d.txt', 'nothing special here\n');

  const scope = { exclude: '', patterns: '', gitignore: false };
  await symbols.refresh(proj, scope);
  const idx = await symbols.wordFilter(proj, scope);
  assert.ok(idx);

  for (const q of [
    { query: 'get\\w+Bean', regex: true },
    { query: 'Alpha|Beta', regex: true },
    { query: '跨檔案搜尋' },
    { query: 'getUserBean', caseSens: true },
    { query: 'zzNoMatch' },
  ]) {
    const plain = await search.search(proj, q, scope);
    const fast = await search.search(proj, q, scope, null, idx);
    assert.deepEqual(
      fast.files.map((f) => [f.rel, f.matches.map((m) => [m.line, m.col, m.text])]),
      plain.files.map((f) => [f.rel, f.matches.map((m) => [m.line, m.col, m.text])]),
      JSON.stringify(q),
    );
    assert.equal(fast.indexed, true, `應該使用索引剪枝：${JSON.stringify(q)}`);
  }

  // 確認 .tri 側車已寫入磁碟，purge 後一併刪除
  symbols.close();
  const triFile = symbols._triCacheFile(proj);
  const jsonFile = symbols._cacheFile(proj);
  assert.ok(fs.existsSync(jsonFile));
  assert.ok(fs.existsSync(triFile));
  symbols.forget(proj, { purge: true });
  assert.equal(fs.existsSync(jsonFile), false);
  assert.equal(fs.existsSync(triFile), false);
}));

test('searchCacheBytes = 0（停用記憶體快取）：平行冷建置仍完整建立 Trigram 索引並正確剪枝', () => withTmp(async (dir) => {
  const dataDir = path.join(dir, 'data');
  const proj = path.join(dir, 'proj');
  symbols.configure({ dataDir, watch: false, searchCacheBytes: 0 });
  try {
    // >= 200 檔以觸發 index-worker.js 平行建置路徑
    for (let i = 0; i < 220; i++) {
      const marker = i === 17 || i === 180 ? 'UniqueTrigramNeedle' : 'CommonFillerToken';
      write(proj, `src/F${i}.java`, `public class F${i} { void m() { String s = "${marker}"; } }\n`);
    }
    const scope = { exclude: '', patterns: '', gitignore: false };
    await symbols.refresh(proj, scope);
    const st = symbols.indexStats(proj);
    assert.ok(st.trigram.asciiKeys > 0, `停用快取仍應建立 ASCII trigram：${JSON.stringify(st.trigram)}`);
    assert.equal(st.trigram.cacheBytes, 0, '停用快取時記憶體內容快取應為 0');
    const idx = await symbols.wordFilter(proj, scope);
    const fast = await search.search(proj, { query: 'UniqueTrigramNeedle', caseSens: true }, scope, null, idx);
    assert.equal(fast.total, 2);
    assert.equal(fast.indexed, true);
    assert.ok(fast.pruned >= 210, `應該剪枝大多數檔案，實際 pruned=${fast.pruned}`);
  } finally {
    symbols.configure({ searchCacheBytes: 128 * 1024 * 1024 });
  }
}));
