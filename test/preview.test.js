'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const preview = require('../backend/preview');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

async function withTmp(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ce-prev-')));
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); preview._reset(); }
}
const write = (dir, rel, data) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), data); };

test('預覽圖片：相對於 Markdown 檔案的路徑，轉成 data: URL（含 %20 與中文檔名）', () => withTmp((dir) => {
  write(dir, 'docs/img/a b.png', PNG);
  write(dir, 'docs/img/圖.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const file = path.join(dir, 'docs', 'README.md');
  const url = preview.assetDataUrl({ file, src: './img/a%20b.png', root: dir });
  assert.equal(url, `data:image/png;base64,${PNG.toString('base64')}`);
  const svg = preview.assetDataUrl({ file, src: encodeURI('img/圖.svg'), root: dir });
  assert.match(svg, /^data:image\/svg\+xml;base64,/);
  // ?query、#hash 不影響
  assert.equal(preview.assetDataUrl({ file, src: 'img/a%20b.png?v=2#x', root: dir }), url);
}));

test('預覽圖片：專案底下的上層資料夾可以；跳出專案、或不是圖片時拒絕', () => withTmp((dir) => {
  const proj = path.join(dir, 'proj');
  write(proj, 'logo.png', PNG);
  write(dir, 'secret.png', PNG);
  write(proj, 'notes.txt', 'x');
  write(proj, 'docs/a.md', '# a');
  const file = path.join(proj, 'docs', 'a.md');
  assert.match(preview.assetDataUrl({ file, src: '../logo.png', root: proj }), /^data:image\/png/);
  assert.throws(() => preview.assetDataUrl({ file, src: '../../secret.png', root: proj }), /不在/);
  assert.throws(() => preview.assetDataUrl({ file, src: path.join(dir, 'secret.png'), root: proj }), /不在/);
  assert.throws(() => preview.assetDataUrl({ file, src: '../notes.txt', root: proj }), /不支援/);
  assert.throws(() => preview.assetDataUrl({ file, src: '../none.png', root: proj }), /找不到/);
}));

test('預覽圖片：沒有專案時限制在 Markdown 檔案所在的資料夾', () => withTmp((dir) => {
  write(dir, 'a/pic.png', PNG);
  write(dir, 'b.png', PNG);
  const file = path.join(dir, 'a', 'x.md');
  assert.match(preview.assetDataUrl({ file, src: 'pic.png', root: null }), /^data:image\/png/);
  assert.throws(() => preview.assetDataUrl({ file, src: '../b.png', root: null }), /不在/);
}));

test('預覽圖片：超過上限時拒絕；檔案修改後重新讀取', () => withTmp((dir) => {
  write(dir, 'big.png', Buffer.alloc(2048));
  const file = path.join(dir, 'a.md');
  assert.throws(() => preview.assetDataUrl({ file, src: 'big.png', root: dir, max: 1024 }), /超過/);
  write(dir, 'p.png', PNG);
  const a = preview.assetDataUrl({ file, src: 'p.png', root: dir });
  const later = new Date(Date.now() + 5000);
  fs.writeFileSync(path.join(dir, 'p.png'), Buffer.concat([PNG, Buffer.from([1])]));
  fs.utimesSync(path.join(dir, 'p.png'), later, later);
  const b = preview.assetDataUrl({ file, src: 'p.png', root: dir });
  assert.notEqual(a, b);
}));

test('圖片分頁：readImage 回傳 base64、MIME、大小與修改時間；超過上限只回傳 tooLarge', () => withTmp((dir) => {
  write(dir, 'a.png', PNG);
  write(dir, 'b.JPG', PNG);
  const r = preview.readImage(path.join(dir, 'a.png'));
  assert.equal(r.mime, 'image/png');
  assert.equal(r.base64, PNG.toString('base64'));
  assert.equal(r.size, PNG.length);
  assert.equal(r.name, 'a.png');
  assert.ok(r.mtime > 0);
  assert.equal(preview.readImage(path.join(dir, 'b.JPG')).mime, 'image/jpeg');
  const big = preview.readImage(path.join(dir, 'a.png'), { max: 4 });
  assert.equal(big.tooLarge, true);
  assert.equal(big.base64, undefined);
  assert.throws(() => preview.readImage(path.join(dir, 'none.png')), /找不到/);
  write(dir, 'x.txt', 'x');
  assert.throws(() => preview.readImage(path.join(dir, 'x.txt')), /不支援/);
}));

test('圖片分頁：畫面判斷的副檔名和後端一致（SVG 以文字開啟，不在其中）', () => {
  const C = require('../ui/code-core');
  const exts = Object.keys(preview.IMAGE_MIME).filter((e) => e !== 'svg').sort();
  assert.deepEqual([...C.IMAGE_EXTS].sort(), exts);
  assert.equal(C.isImageName('a/b/Logo.PNG'), true);
  assert.equal(C.isImageName('icon.svg'), false);
  assert.equal(C.isImageName('notes.txt'), false);
  assert.equal(C.isImageName(null), false);
});

test('PDF 分頁：readPdf 回傳 base64；上限 50 MB；不是 PDF 時拒絕', () => withTmp((dir) => {
  const PDF = Buffer.from('%PDF-1.4\n%%EOF\n');
  write(dir, 'a.pdf', PDF);
  const r = preview.readPdf(path.join(dir, 'a.pdf'));
  assert.equal(r.mime, 'application/pdf');
  assert.equal(r.base64, PDF.toString('base64'));
  assert.equal(r.size, PDF.length);
  assert.equal(preview.MAX_PDF, 50 * 1024 * 1024);
  const big = preview.readPdf(path.join(dir, 'a.pdf'), { max: 4 });
  assert.equal(big.tooLarge, true);
  assert.equal(big.base64, undefined);
  write(dir, 'a.png', PNG);
  assert.throws(() => preview.readPdf(path.join(dir, 'a.png')), /不是 PDF/);
  assert.throws(() => preview.readPdf(path.join(dir, 'none.pdf')), /找不到/);
}));
