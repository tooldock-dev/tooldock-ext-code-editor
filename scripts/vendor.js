'use strict';
// 把畫面要載入的套件檔案複製到 ui/vendor。
// tooldock-cli 打包時會排除任何一層的 dist/ 資料夾，node_modules/<套件>/dist 裡的檔案進不了 .tbx，
// 所以這些套件放在 devDependencies，需要的檔案複製一份到 ui/vendor 並提交。升級套件後執行 npm run vendor。
const fs = require('fs');
const path = require('path');

const out = path.join(__dirname, '..', 'ui', 'vendor');
const files = [
  ['markdown-it/dist/markdown-it.min.js', 'markdown-it.min.js'],
  ['markdown-it/LICENSE', 'markdown-it.LICENSE'],
  ['mermaid/dist/mermaid.min.js', 'mermaid.min.js'],
  ['mermaid/LICENSE', 'mermaid.LICENSE'],
];
fs.mkdirSync(out, { recursive: true });
for (const [from, to] of files) {
  fs.copyFileSync(require.resolve(from), path.join(out, to));
  console.log(`${from} → ui/vendor/${to}`);
}
