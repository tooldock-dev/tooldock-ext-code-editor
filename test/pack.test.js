'use strict';
// 打包內容：畫面在執行時才載入的檔案一定要打包進 .tbx。
// tooldock-cli 預設排除任何一層的 dist/ 資料夾，.tbxignore 也無法加回來（1.5.0 因此漏掉 markdown-it，Markdown 預覽無法使用）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { collect } = require('tooldock-cli/lib/pack');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('打包內容：畫面執行時載入的檔案都會打包', () => {
  const packed = new Set(collect(root).map((f) => f.name));
  const ui = ['ui/app.js', 'ui/java.js', 'ui/java-lsp.js', 'ui/lsp.js', 'ui/pdf-view.js', 'ui/index.html'].map(read).join('\n');

  // index.html 的 <script>／<link> 與 JS 裡寫死的 src、import（本機相對路徑）
  const refs = new Set();
  for (const m of ui.matchAll(/(?:src|href)\s*=\s*["']([^"'$`]+)["']/g)) refs.add(m[1]);
  for (const m of ui.matchAll(/import\(\s*['"]([^'"$`]+)['"]\s*\)/g)) refs.add(m[1]);
  const local = [...refs].filter((r) => !/^[a-z][\w+.-]*:/i.test(r) && !r.startsWith('#') && /\.(m?js|css)$/.test(r));
  assert.ok(local.some((r) => r.includes('markdown-it')), '應該找到 markdown-it 的載入路徑');
  for (const r of local) {
    const rel = path.posix.normalize(path.posix.join('ui', r));
    assert.ok(packed.has(rel), `${rel} 沒有被打包（畫面引用 ${r}）`);
  }

  // 動態組出路徑的資源：highlight.js 語言、pdf.js 的 worker 與字型資料
  for (const f of [
    'node_modules/highlight.js/es/languages/javascript.js',
    'node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
    'ui/vendor/mermaid.min.js',
    // Java 執行／偵錯：後端在執行時才載入的模組與 JUnit Console Launcher
    'backend/java/debugger.js',
    'backend/java/lsp-rpc.js',
    'backend/java/lsp-install.js',
    'backend/java/lsp-client.js',
    'backend/java/lsp-manager.js',
    'backend/java/jdk-install.js',
    'backend/cache.js',
    'backend/trigram-index.js',
    'backend/index-worker.js',
    'backend/java/abi.js',
    'backend/java/build-cache.js',
    'backend/lsp/protocol.js',
    'backend/lsp/catalog.js',
    'backend/lsp/installer.js',
    'backend/lsp/client.js',
    'backend/lsp/manager.js',
    'ui/java-lsp.js',
    'ui/lsp.js',
    'vendor/junit-platform-console-standalone-1.11.4.jar',
    'vendor/JUNIT-LICENSE.md',
  ]) assert.ok(packed.has(f), `${f} 沒有被打包`);
  for (const d of ['cmaps/', 'standard_fonts/']) {
    assert.ok([...packed].some((f) => f.startsWith(`node_modules/pdfjs-dist/${d}`)), `pdfjs-dist/${d} 沒有被打包`);
  }
});

test('打包內容：ui/vendor/markdown-it.min.js 與安裝的 markdown-it 版本一致', () => {
  const vendored = fs.readFileSync(path.join(root, 'ui/vendor/markdown-it.min.js'));
  const installed = fs.readFileSync(require.resolve('markdown-it/dist/markdown-it.min.js'));
  assert.ok(vendored.equals(installed), 'markdown-it 升級後請執行 npm run vendor 更新 ui/vendor/markdown-it.min.js');
});

test('打包內容：ui/vendor/mermaid.min.js 與安裝的 mermaid 版本一致', () => {
  const vendored = fs.readFileSync(path.join(root, 'ui/vendor/mermaid.min.js'));
  const installed = fs.readFileSync(require.resolve('mermaid/dist/mermaid.min.js'));
  assert.ok(vendored.equals(installed), 'mermaid 升級後請執行 npm run vendor 更新 ui/vendor/mermaid.min.js');
});
