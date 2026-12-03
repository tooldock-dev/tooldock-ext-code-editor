'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../ui/code-core');

test('PDF 縮放：符合寬度、符合頁面、固定倍率；限制在 10%～800%', () => {
  // 頁面 600×800 pt，可用空間 1200×900（扣掉邊距後）
  assert.equal(C.pdfScale('width', 600, 800, 1200, 900), 2);
  assert.equal(C.pdfScale('page', 600, 800, 1200, 900), 900 / 800);
  assert.equal(C.pdfScale(1.5, 600, 800, 1200, 900), 1.5);
  assert.equal(C.pdfScale('width', 600, 800, 30, 900), 0.1);
  assert.equal(C.pdfScale(20, 600, 800, 1200, 900), 8);
  assert.equal(C.pdfScale('width', 0, 0, 1200, 900), 1);
});

test('PDF 縮放：放大／縮小跳到下一個固定倍率', () => {
  assert.equal(C.pdfZoomStep(1, 1), 1.25);
  assert.equal(C.pdfZoomStep(1, -1), 0.75);
  assert.equal(C.pdfZoomStep(1.1, 1), 1.25);
  assert.equal(C.pdfZoomStep(1.1, -1), 1);
  assert.equal(C.pdfZoomStep(8, 1), 8);
  assert.equal(C.pdfZoomStep(0.1, -1), 0.1);
});

test('PDF 搜尋：不分大小寫，從目前位置往後找、繞回開頭；往前找', () => {
  const pages = ['Hello world', '第二頁沒有', 'hello again, HELLO'];
  assert.deepEqual(C.findInPages(pages, 'hello', { page: 0, index: -1 }), { page: 0, index: 0, count: 3 });
  assert.deepEqual(C.findInPages(pages, 'hello', { page: 0, index: 0 }), { page: 2, index: 0, count: 3 });
  assert.deepEqual(C.findInPages(pages, 'hello', { page: 2, index: 0 }), { page: 2, index: 13, count: 3 });
  assert.deepEqual(C.findInPages(pages, 'hello', { page: 2, index: 13 }), { page: 0, index: 0, count: 3 });
  assert.deepEqual(C.findInPages(pages, 'hello', { page: 0, index: 0 }, -1), { page: 2, index: 13, count: 3 });
  assert.deepEqual(C.findInPages(pages, '沒有', { page: 0, index: -1 }), { page: 1, index: 3, count: 1 });
  assert.equal(C.findInPages(pages, 'zzz', { page: 0, index: -1 }), null);
  assert.equal(C.findInPages(pages, '', { page: 0, index: -1 }), null);
});
