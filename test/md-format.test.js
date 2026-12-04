'use strict';
// Markdown 編輯工具列的文字變換（code-core 的 mdFormat）
// 標記：«…» 是選取範圍、‸ 是游標（不用 [] 以免和 Markdown 語法混淆）
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../ui/code-core');

function parse(marked) {
  let text = '';
  let s = -1;
  let e = -1;
  for (const ch of marked) {
    if (ch === '«' || ch === '‸') s = text.length;
    if (ch === '»' || ch === '‸') e = text.length;
    if (ch !== '«' && ch !== '»' && ch !== '‸') text += ch;
  }
  return { text, s, e };
}
function mark(text, s, e) {
  if (s === e) return `${text.slice(0, s)}‸${text.slice(s)}`;
  return `${text.slice(0, s)}«${text.slice(s, e)}»${text.slice(e)}`;
}
function run(marked, cmd) {
  const { text, s, e } = parse(marked);
  const r = C.mdFormat(text, s, e, cmd);
  if (!r) return null;
  const out = text.slice(0, r.from) + r.insert + text.slice(r.to);
  return mark(out, r.selStart, r.selEnd);
}

test('行內樣式：包住選取的文字', () => {
  assert.equal(run('a «word» b', 'bold'), 'a **«word»** b');
  assert.equal(run('a «word» b', 'italic'), 'a *«word»* b');
  assert.equal(run('a «word» b', 'strike'), 'a ~~«word»~~ b');
  assert.equal(run('a «word» b', 'code'), 'a `«word»` b');
});

test('行內樣式：沒有選取時插入成對符號，游標在中間', () => {
  assert.equal(run('a ‸ b', 'bold'), 'a **‸** b');
  assert.equal(run('a ‸ b', 'code'), 'a `‸` b');
});

test('行內樣式：空的成對符號中再按一次就移除', () => {
  assert.equal(run('a **‸** b', 'bold'), 'a ‸ b');
});

test('行內樣式：選取在符號內側時取消', () => {
  assert.equal(run('a **«word»** b', 'bold'), 'a «word» b');
  assert.equal(run('a ~~«word»~~ b', 'strike'), 'a «word» b');
});

test('行內樣式：選取包含符號時取消', () => {
  assert.equal(run('a «**word**» b', 'bold'), 'a «word» b');
  assert.equal(run('a «`x`» b', 'code'), 'a «x» b');
});

test('斜體不會把粗體誤判成斜體', () => {
  assert.equal(run('«**word**»', 'italic'), '*«**word**»*');
  assert.equal(run('**«word»**', 'italic'), '***«word»***');
  assert.equal(run('***«word»***', 'italic'), '**«word»**');
  assert.equal(run('*«word»*', 'bold'), '***«word»***');
});

test('行首樣式：每一行加上清單符號，再按一次取消', () => {
  assert.equal(run('«a\nb»', 'ul'), '«- a\n- b»');
  assert.equal(run('«- a\n- b»', 'ul'), '«a\nb»');
  assert.equal(run('«a\nb»', 'ol'), '«1. a\n2. b»');
  assert.equal(run('«1. a\n2. b»', 'ol'), '«a\nb»');
  assert.equal(run('«a\nb»', 'task'), '«- [ ] a\n- [ ] b»');
  assert.equal(run('«a\nb»', 'quote'), '«> a\n> b»');
  assert.equal(run('«> a\n> b»', 'quote'), '«a\nb»');
});

test('行首樣式：單行時游標跟著文字移動', () => {
  assert.equal(run('ab‸c', 'ul'), '- ab‸c');
  assert.equal(run('- ab‸c', 'ul'), 'ab‸c');
});

test('行首樣式：清單種類互換時取代舊符號', () => {
  assert.equal(run('«- a\n- b»', 'ol'), '«1. a\n2. b»');
  assert.equal(run('«- [ ] a»', 'ul'), '«- a»');
});

test('行首樣式：選取包含結尾換行時不動到下一行', () => {
  assert.equal(run('«a\n»b', 'ul'), '- «a\n»b');
});

test('行首樣式：多行選取中的空白行保持不變', () => {
  assert.equal(run('«a\n\nb»', 'ul'), '«- a\n\n- b»');
  assert.equal(run('«a\n\nb»', 'ol'), '«1. a\n\n2. b»');
});

test('標題：設定層級、換層級、同層級取消', () => {
  assert.equal(run('ab‸c', 'h2'), '## ab‸c');
  assert.equal(run('## ‸x', 'h3'), '### ‸x');
  assert.equal(run('### ‸x', 'h3'), '‸x');
});

test('連結與圖片：選取的文字當成顯示文字，游標停在網址', () => {
  assert.equal(run('a «文字» b', 'link'), 'a [文字](‸) b');
  assert.equal(run('a «文字» b', 'image'), 'a ![文字](‸) b');
});

test('連結與圖片：沒有選取時插入範本並選取文字部分', () => {
  assert.equal(run('a ‸', 'link'), 'a [«連結文字»](https://)');
  assert.equal(run('‸', 'image'), '![«圖片說明»](圖片網址)');
});

test('程式碼區塊：包住選取的行，游標停在語言位置', () => {
  assert.equal(run('«a\nb»', 'codeblock'), '```‸\na\nb\n```');
  assert.equal(run('‸', 'codeblock'), '```‸\n\n```');
  assert.equal(run('ab‸', 'codeblock'), '```‸\nab\n```');
});

test('表格：在新的段落插入 3 欄 2 列範本，選取第一個欄位名稱', () => {
  const table = '| «欄位1» | 欄位2 | 欄位3 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |\n';
  assert.equal(run('‸', 'table'), table);
  assert.equal(run('ab‸', 'table'), `ab\n\n${table}`);
});

test('水平線與分頁：在新的一行插入，游標移到下一行', () => {
  assert.equal(run('abc‸', 'hr'), 'abc\n\n---\n‸');
  assert.equal(run('‸', 'hr'), '---\n‸');
  assert.equal(run('abc‸\ndef', 'pagebreak'), 'abc\n\n<!-- pagebreak -->\n‸\ndef');
});

test('不認得的指令回傳 null', () => {
  assert.equal(run('‸', 'nope'), null);
});

test('MD_TOOLS：工具列按鈕依序列出，每個指令都能執行', () => {
  const ids = C.MD_TOOLS.map(([id]) => id);
  assert.deepEqual(ids, ['bold', 'italic', 'strike', 'code', 'ul', 'ol', 'task', 'quote', 'link', 'image', 'table', 'codeblock', 'hr', 'pagebreak']);
  for (const [id, title] of C.MD_TOOLS) {
    assert.ok(title, id);
    assert.ok(C.mdFormat('x', 0, 1, id), id);
  }
});

test('水平線：段落下一行的空白行要先空一行，避免上一行變成 H2', () => {
  assert.equal(run('abc\n‸', 'hr'), 'abc\n\n---\n‸');
  assert.equal(run('abc\n\n‸', 'hr'), 'abc\n\n---\n‸');
  assert.equal(run('abc\n‸', 'table').startsWith('abc\n\n| '), true);
});

test('行內樣式：游標緊貼在結尾符號後面時不再插入符號', () => {
  assert.equal(run('**word**‸', 'bold'), null);
  assert.equal(run('a ~~x~~‸', 'strike'), null);
});
