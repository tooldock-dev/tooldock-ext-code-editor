'use strict';
/**
 * 常見語言 LSP 伺服器目錄與檔案／專案偵測。
 *
 * 支援 12 種常見語言伺服器：
 *   - 網頁與前端：typescript, vue, html, css, json
 *   - 後端與腳本：python (pyright), go (gopls), java (jdt.ls 既有), bash, yaml
 *   - 系統語言：rust (rust-analyzer), clangd (C/C++)
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', '.DS_Store', '__pycache__',
  'target', 'dist', 'build', 'out', '.next', '.nuxt', '.expo',
  '.gradle', '.dart_tool', '.venv', 'venv', 'env', 'Pods',
  'DerivedData', '.build', 'coverage', 'bower_components', '.devloop',
  '.cache', '.turbo', '.idea', '.vscode',
]);

function extOf(filePath) {
  const base = path.basename(String(filePath || '')).toLowerCase();
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot + 1) : '';
}

function resolveVueTsdk(root, dataDir) {
  const candidates = [];
  if (root) candidates.push(path.join(root, 'node_modules', 'typescript', 'lib'));
  if (dataDir) {
    candidates.push(path.join(dataDir, 'lsp', 'vue', 'node_modules', 'typescript', 'lib'));
    candidates.push(path.join(dataDir, 'lsp', 'typescript', 'node_modules', 'typescript', 'lib'));
  }
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'tsserverlibrary.js')) || fs.existsSync(path.join(dir, 'typescript.js'))) {
      return dir;
    }
  }
  return '';
}

function looksLikeCppHeader(text) {
  if (!text) return false;
  const sample = String(text).slice(0, 8192);
  return /^\s*(?:namespace\s+\w+|class\s+\w+|template\s*<|using\s+namespace\s+|extern\s+"C\+\+"|#\s*include\s*<(?:iostream|vector|string|memory|map|unordered_map|algorithm|functional|optional|variant|span)>)/m.test(sample);
}

function jsTsLanguageId(file) {
  const ext = extOf(file);
  if (ext === 'tsx') return 'typescriptreact';
  if (ext === 'jsx') return 'javascriptreact';
  if (['ts', 'mts', 'cts'].includes(ext)) return 'typescript';
  return 'javascript';
}

function cssLanguageId(file) {
  const ext = extOf(file);
  if (ext === 'scss' || ext === 'sass') return 'scss';
  if (ext === 'less') return 'less';
  return 'css';
}

function jsonLanguageId(file) {
  const base = path.basename(String(file || '')).toLowerCase();
  const ext = extOf(file);
  if (ext === 'jsonc' || ext === 'json5' || base === 'tsconfig.json' || base === 'jsconfig.json' || /^tsconfig\..*\.json$/.test(base)) {
    return 'jsonc';
  }
  return 'json';
}

function cppLanguageId(file, text) {
  const ext = extOf(file);
  if (ext === 'c') return 'c';
  if (ext === 'h') return looksLikeCppHeader(text) ? 'cpp' : 'c';
  if (['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx', 'ino'].includes(ext)) return 'cpp';
  return 'cpp';
}

const CATALOG = [
  {
    id: 'typescript',
    name: 'TypeScript / JavaScript',
    shortLabel: 'TS',
    category: 'web',
    primary: true,
    extensions: ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'],
    filenames: [],
    shebangs: [/^#!.*\b(?:node|deno|bun|ts-node|tsx)\b/],
    markers: ['tsconfig.json', 'jsconfig.json', 'package.json', 'deno.json', 'bun.lockb'],
    pkgDeps: ['typescript', 'react', 'next', 'vite', 'express', 'fastify', 'nestjs'],
    languageIdFor: jsTsLanguageId,
    binaries: ['typescript-language-server'],
    args: ['--stdio'],
    triggerChars: ['.'],
    install: {
      strategy: 'npm',
      group: 'typescript',
      packages: ['typescript-language-server', 'typescript'],
      bin: 'typescript-language-server',
    },
    manualCommands(platform = process.platform) {
      return [
        'npm install -g typescript-language-server typescript',
        ...(platform === 'darwin' ? ['brew install typescript-language-server'] : []),
      ];
    },
    settings: {
      typescript: { suggest: { autoImports: true } },
      javascript: { suggest: { autoImports: true } },
    },
    buildInitOptions: () => ({ hostInfo: 'tooldock-code-editor' }),
  },
  {
    id: 'vue',
    name: 'Vue (Volar)',
    shortLabel: 'Vue',
    category: 'web',
    primary: true,
    extensions: ['vue'],
    filenames: ['nuxt.config.ts', 'nuxt.config.js'],
    shebangs: [],
    markers: ['nuxt.config.ts', 'nuxt.config.js', 'volar.config.js'],
    pkgDeps: ['vue', 'nuxt', '@vue/runtime-core', 'vitepress'],
    languageIdFor: () => 'vue',
    binaries: ['vue-language-server'],
    args: ['--stdio'],
    triggerChars: ['.', '<', '/', ':', '"'],
    install: {
      strategy: 'npm',
      group: 'vue',
      packages: ['@vue/language-server', 'typescript'],
      bin: 'vue-language-server',
    },
    manualCommands() {
      return ['npm install -g @vue/language-server typescript'];
    },
    settings: {},
    buildInitOptions({ root, dataDir } = {}) {
      const tsdk = resolveVueTsdk(root, dataDir);
      return {
        typescript: tsdk ? { tsdk } : {},
        vue: { hybridMode: false },
      };
    },
  },
  {
    id: 'html',
    name: 'HTML',
    shortLabel: 'HTML',
    category: 'web',
    primary: true,
    extensions: ['html', 'htm', 'xhtml'],
    filenames: [],
    shebangs: [],
    markers: ['index.html'],
    pkgDeps: [],
    languageIdFor: () => 'html',
    binaries: ['vscode-html-language-server'],
    args: ['--stdio'],
    triggerChars: ['<', '/', '.', '='],
    install: {
      strategy: 'npm',
      group: 'vscode-langservers-extracted',
      packages: ['vscode-langservers-extracted'],
      bin: 'vscode-html-language-server',
    },
    manualCommands() {
      return ['npm install -g vscode-langservers-extracted'];
    },
    settings: {
      html: {
        format: { enable: true },
        validate: { scripts: true, styles: true },
        autoClosingTags: true,
      },
    },
    buildInitOptions: () => ({ provideFormatter: true }),
  },
  {
    id: 'css',
    name: 'CSS / SCSS / Less',
    shortLabel: 'CSS',
    category: 'web',
    primary: true,
    extensions: ['css', 'scss', 'sass', 'less'],
    filenames: [],
    shebangs: [],
    markers: ['tailwind.config.js', 'tailwind.config.ts', 'postcss.config.js', 'postcss.config.cjs'],
    pkgDeps: ['sass', 'less', 'tailwindcss'],
    languageIdFor: cssLanguageId,
    binaries: ['vscode-css-language-server'],
    args: ['--stdio'],
    triggerChars: [':', '.', '-', '/'],
    install: {
      strategy: 'npm',
      group: 'vscode-langservers-extracted',
      packages: ['vscode-langservers-extracted'],
      bin: 'vscode-css-language-server',
    },
    manualCommands() {
      return ['npm install -g vscode-langservers-extracted'];
    },
    settings: {
      css: { validate: true },
      scss: { validate: true },
      less: { validate: true },
    },
    buildInitOptions: () => ({ provideFormatter: true }),
  },
  {
    id: 'json',
    name: 'JSON / JSONC',
    shortLabel: 'JSON',
    category: 'web',
    primary: false, // 單一 JSON 設定檔不主動跳橫幅打擾
    extensions: ['json', 'jsonc', 'json5', 'webmanifest'],
    filenames: ['.eslintrc.json', '.prettierrc.json', 'tsconfig.json', 'jsconfig.json'],
    shebangs: [],
    markers: [],
    pkgDeps: [],
    languageIdFor: jsonLanguageId,
    binaries: ['vscode-json-language-server'],
    args: ['--stdio'],
    triggerChars: ['"', ':'],
    install: {
      strategy: 'npm',
      group: 'vscode-langservers-extracted',
      packages: ['vscode-langservers-extracted'],
      bin: 'vscode-json-language-server',
    },
    manualCommands() {
      return ['npm install -g vscode-langservers-extracted'];
    },
    settings: {
      json: { validate: { enable: true } },
    },
    buildInitOptions: () => ({ provideFormatter: true }),
  },
  {
    id: 'python',
    name: 'Python (Pyright)',
    shortLabel: 'Python',
    category: 'backend',
    primary: true,
    extensions: ['py', 'pyw', 'pyi'],
    filenames: [],
    shebangs: [/^#!.*\bpython[23]?(?:\.\d+)?\b/],
    markers: ['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile', 'pyrightconfig.json', 'uv.lock'],
    pkgDeps: [],
    languageIdFor: () => 'python',
    binaries: ['pyright-langserver', 'basedpyright-langserver'],
    args: ['--stdio'],
    triggerChars: ['.'],
    install: {
      strategy: 'npm',
      group: 'python',
      packages: ['pyright'],
      bin: 'pyright-langserver',
    },
    manualCommands(platform = process.platform) {
      return [
        'npm install -g pyright',
        'pip install pyright',
        ...(platform === 'darwin' ? ['brew install pyright'] : []),
      ];
    },
    settings: {
      python: {
        analysis: {
          autoSearchPaths: true,
          useLibraryCodeForTypes: true,
          diagnosticMode: 'openFilesOnly',
        },
      },
    },
    buildInitOptions: () => ({}),
  },
  {
    id: 'go',
    name: 'Go (gopls)',
    shortLabel: 'Go',
    category: 'backend',
    primary: true,
    extensions: ['go'],
    filenames: ['go.mod', 'go.sum', 'go.work'],
    shebangs: [],
    markers: ['go.mod', 'go.work'],
    pkgDeps: [],
    languageIdFor: () => 'go',
    binaries: ['gopls'],
    args: ['serve'],
    triggerChars: ['.'],
    install: {
      strategy: 'go',
      group: 'go',
      package: 'golang.org/x/tools/gopls@latest',
      bin: 'gopls',
    },
    manualCommands(platform = process.platform) {
      return [
        'go install golang.org/x/tools/gopls@latest',
        ...(platform === 'darwin' ? ['brew install gopls'] : []),
      ];
    },
    settings: {
      gopls: {
        analyses: { unusedparams: true },
        staticcheck: false,
      },
    },
    buildInitOptions: () => ({}),
  },
  {
    id: 'java',
    name: 'Java (Eclipse jdt.ls)',
    shortLabel: 'Java',
    category: 'backend',
    primary: true,
    extensions: ['java'],
    filenames: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
    shebangs: [],
    markers: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
    pkgDeps: [],
    languageIdFor: () => 'java',
    binaries: [],
    args: [],
    triggerChars: ['.'],
    install: {
      strategy: 'jdtls',
      group: 'jdtls',
    },
    manualCommands(platform = process.platform) {
      return platform === 'darwin'
        ? ['brew install jdtls']
        : ['請在「Java 環境」或此面板點擊一鍵下載官方 Eclipse jdt.ls（需要 Java 21+）'];
    },
    settings: {},
    buildInitOptions: () => ({}),
  },
  {
    id: 'bash',
    name: 'Bash / Shell',
    shortLabel: 'Bash',
    category: 'backend',
    primary: true,
    extensions: ['sh', 'bash', 'zsh', 'ksh'],
    filenames: ['.bashrc', '.bash_profile', '.zshrc', '.profile', '.zprofile'],
    shebangs: [/^#!.*\b(?:ba|z|k)?sh\b/],
    markers: [],
    pkgDeps: [],
    languageIdFor: () => 'shellscript',
    binaries: ['bash-language-server'],
    args: ['start'],
    triggerChars: ['$', '-', '/'],
    install: {
      strategy: 'npm',
      group: 'bash',
      packages: ['bash-language-server'],
      bin: 'bash-language-server',
    },
    manualCommands(platform = process.platform) {
      return [
        'npm install -g bash-language-server',
        ...(platform === 'darwin' ? ['brew install bash-language-server'] : []),
      ];
    },
    settings: {
      bashIde: { globPattern: '*@(.sh|.inc|.bash|.command|.zsh)' },
    },
    buildInitOptions: () => ({}),
  },
  {
    id: 'yaml',
    name: 'YAML',
    shortLabel: 'YAML',
    category: 'backend',
    primary: false, // 單一 YAML 設定檔不主動跳橫幅打擾
    extensions: ['yml', 'yaml'],
    filenames: [],
    shebangs: [],
    markers: [],
    pkgDeps: [],
    languageIdFor: () => 'yaml',
    binaries: ['yaml-language-server'],
    args: ['--stdio'],
    triggerChars: [':', ' '],
    install: {
      strategy: 'npm',
      group: 'yaml',
      packages: ['yaml-language-server'],
      bin: 'yaml-language-server',
    },
    manualCommands(platform = process.platform) {
      return [
        'npm install -g yaml-language-server',
        ...(platform === 'darwin' ? ['brew install yaml-language-server'] : []),
      ];
    },
    settings: {
      yaml: { validate: true, hover: true, completion: true },
    },
    buildInitOptions: () => ({}),
  },
  {
    id: 'rust',
    name: 'Rust (rust-analyzer)',
    shortLabel: 'Rust',
    category: 'systems',
    primary: true,
    extensions: ['rs'],
    filenames: ['cargo.toml', 'cargo.lock', 'rust-toolchain', 'rust-toolchain.toml'],
    shebangs: [],
    markers: ['Cargo.toml', 'Cargo.lock', 'rust-toolchain', 'rust-toolchain.toml'],
    pkgDeps: [],
    languageIdFor: () => 'rust',
    binaries: ['rust-analyzer'],
    args: [],
    triggerChars: ['.', ':'],
    install: {
      strategy: 'github-release',
      group: 'rust',
      repo: 'rust-lang/rust-analyzer',
      bin: 'rust-analyzer',
    },
    manualCommands(platform = process.platform) {
      return [
        'rustup component add rust-analyzer',
        ...(platform === 'darwin' ? ['brew install rust-analyzer'] : []),
      ];
    },
    settings: {
      'rust-analyzer': {
        checkOnSave: true,
      },
    },
    buildInitOptions: () => ({}),
  },
  {
    id: 'clangd',
    name: 'C / C++ (clangd)',
    shortLabel: 'C/C++',
    category: 'systems',
    primary: true,
    extensions: ['c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx', 'ino'],
    filenames: ['cmakelists.txt', 'compile_commands.json', 'meson.build'],
    shebangs: [],
    markers: ['CMakeLists.txt', 'compile_commands.json', 'meson.build', '.clangd', '.clang-format'],
    pkgDeps: [],
    languageIdFor: cppLanguageId,
    binaries: ['clangd'],
    args: ['--background-index'],
    triggerChars: ['.', '>', ':'],
    install: {
      strategy: 'github-release',
      group: 'clangd',
      repo: 'clangd/clangd',
      bin: 'clangd',
    },
    manualCommands(platform = process.platform) {
      if (platform === 'darwin') return ['brew install llvm', 'xcode-select --install'];
      if (platform === 'win32') return ['winget install LLVM.LLVM'];
      return ['sudo apt install clangd', 'sudo dnf install clang-tools-extra'];
    },
    settings: {},
    buildInitOptions: () => ({}),
  },
];

const CATALOG_BY_ID = Object.fromEntries(CATALOG.map((s) => [s.id, s]));

const EXT_INDEX = new Map();
const FILENAME_INDEX = new Map();
for (const spec of CATALOG) {
  for (const ext of spec.extensions) {
    if (!EXT_INDEX.has(ext)) EXT_INDEX.set(ext, []);
    EXT_INDEX.get(ext).push(spec);
  }
  for (const fn of spec.filenames) {
    const key = fn.toLowerCase();
    if (!FILENAME_INDEX.has(key)) FILENAME_INDEX.set(key, []);
    FILENAME_INDEX.get(key).push(spec);
  }
}

/** 依檔名、副檔名與內容（shebang / C++ header）猜測最適用的 LSP */
function matchFile(filePath, { text = '' } = {}) {
  if (!filePath) return { primary: null, companions: [], languageId: '', reason: '' };
  const base = path.basename(String(filePath));
  const baseLower = base.toLowerCase();
  const ext = extOf(base);

  let matched = [];
  let reason = '';

  if (FILENAME_INDEX.has(baseLower)) {
    matched = FILENAME_INDEX.get(baseLower);
    reason = `符合特殊檔名 ${base}`;
  } else if (ext && EXT_INDEX.has(ext)) {
    matched = EXT_INDEX.get(ext);
    reason = `符合副檔名 .${ext}`;
  } else if (text) {
    const firstLine = String(text).split(/\r?\n/, 1)[0] || '';
    if (firstLine.startsWith('#!')) {
      for (const spec of CATALOG) {
        if (spec.shebangs.some((re) => re.test(firstLine))) {
          matched = [spec];
          reason = `符合腳本 shebang：${firstLine.slice(0, 48)}`;
          break;
        }
      }
    }
  }

  if (!matched.length) return { primary: null, companions: [], languageId: '', reason: '' };
  const primary = matched[0];
  const companions = matched.slice(1);
  const languageId = primary.languageIdFor(filePath, text);
  if (primary.id === 'clangd' && ext === 'h' && languageId === 'cpp') {
    reason = '符合 .h 標頭檔（內容含 C++ 語法）';
  }
  return { primary: primary.id, companions: companions.map((s) => s.id), languageId, reason };
}

function parseExcludeSet(exclude) {
  const set = new Set(DEFAULT_SKIP_DIRS);
  if (!exclude) return set;
  for (const part of String(exclude).split(',')) {
    const item = part.trim();
    if (item && !item.includes('*') && !item.includes('/')) set.add(item);
  }
  return set;
}

function readPackageDeps(root) {
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) return new Set();
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const deps = new Set();
    for (const key of ['dependencies', 'devDependencies', 'peerDependencies']) {
      if (pkg && pkg[key] && typeof pkg[key] === 'object') {
        for (const name of Object.keys(pkg[key])) deps.add(name);
      }
    }
    return deps;
  } catch {
    return new Set();
  }
}

/**
 * 快速有界掃描專案，猜測可能需要安裝的 LSP。
 * 回傳依優先順序排序的推薦清單：{ id, name, shortLabel, category, primary, fileCount, markers, pkgDeps, confidence, reason }
 */
function detectProject(root, { exclude = '', maxFiles = 2000, maxDepth = 5 } = {}) {
  if (!root || !fs.existsSync(root)) return [];
  const skipDirs = parseExcludeSet(exclude);
  const stats = new Map();
  const ensure = (id) => {
    if (!stats.has(id)) {
      stats.set(id, { fileCount: 0, markers: new Set(), pkgDeps: new Set() });
    }
    return stats.get(id);
  };

  // 1. 檢查根目錄與常見特徵檔
  let rootEntries = [];
  try { rootEntries = fs.readdirSync(root); } catch { return []; }
  const rootSet = new Set(rootEntries);
  const rootLower = new Set(rootEntries.map((n) => n.toLowerCase()));
  for (const spec of CATALOG) {
    for (const marker of spec.markers) {
      if (rootSet.has(marker) || rootLower.has(marker.toLowerCase())) {
        ensure(spec.id).markers.add(marker);
      }
    }
  }

  // 2. 檢查 package.json 相依套件
  const deps = readPackageDeps(root);
  if (deps.size) {
    for (const spec of CATALOG) {
      for (const dep of spec.pkgDeps) {
        if (deps.has(dep)) ensure(spec.id).pkgDeps.add(dep);
      }
    }
  }

  // 3. 有界走訪資料夾統計各語言檔案數量
  let visited = 0;
  const walk = (dir, depth) => {
    if (visited >= maxFiles || depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (visited >= maxFiles) break;
      const name = e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (skipDirs.has(name) || name.startsWith('.') && name !== '.github') continue;
        walk(path.join(dir, name), depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      visited++;
      const lower = name.toLowerCase();
      // 順便偵測子資料夾的專案特徵檔（如 monorepo / backend/pom.xml）
      for (const spec of CATALOG) {
        for (const marker of spec.markers) {
          if (lower === marker.toLowerCase()) ensure(spec.id).markers.add(marker);
        }
      }
      const ext = extOf(name);
      const specs = FILENAME_INDEX.get(lower) || (ext ? EXT_INDEX.get(ext) : null);
      if (!specs) continue;
      for (const spec of specs) ensure(spec.id).fileCount++;
    }
  };
  walk(root, 0);

  // 4. 計算信心與繁體中文理由
  const results = [];
  for (const spec of CATALOG) {
    const st = stats.get(spec.id);
    if (!st) continue;
    const markers = [...st.markers];
    const pkgDeps = [...st.pkgDeps];
    if (!st.fileCount && !markers.length && !pkgDeps.length) continue;

    // 避免單一根目錄的 Makefile 誤推 C/C++（需要有 C/C++ 原始檔或 CMake/clangd/compile_commands）
    if (spec.id === 'clangd' && st.fileCount === 0 && !markers.some((m) => m !== 'Makefile')) continue;

    // 只有 JSON / YAML 時仍列出（confidence 為 low，primary 為 false）
    let confidence = 'low';
    if (markers.length > 0 && st.fileCount > 0) confidence = 'high';
    else if (pkgDeps.length > 0 && st.fileCount > 0) confidence = 'high';
    else if (markers.length > 0 || pkgDeps.length > 0 || st.fileCount >= 3) confidence = 'medium';
    else if (st.fileCount >= 1 && spec.primary) confidence = 'medium';

    const reasons = [];
    if (markers.length) reasons.push(`偵測到 ${markers.slice(0, 3).join('、')}`);
    if (pkgDeps.length) reasons.push(`相依包含 ${pkgDeps.slice(0, 3).join('、')}`);
    if (st.fileCount) reasons.push(`${st.fileCount} 個相關檔案`);

    results.push({
      id: spec.id,
      name: spec.name,
      shortLabel: spec.shortLabel,
      category: spec.category,
      primary: spec.primary,
      fileCount: st.fileCount,
      markers,
      pkgDeps,
      confidence,
      reason: reasons.join('，'),
    });
  }

  const confScore = { high: 3, medium: 2, low: 1 };
  results.sort((a, b) => (
    (Number(b.primary) - Number(a.primary))
    || (confScore[b.confidence] - confScore[a.confidence])
    || (b.fileCount - a.fileCount)
    || a.id.localeCompare(b.id)
  ));
  return results;
}

module.exports = {
  CATALOG,
  CATALOG_BY_ID,
  matchFile,
  detectProject,
  resolveVueTsdk,
  looksLikeCppHeader,
  DEFAULT_SKIP_DIRS,
};
