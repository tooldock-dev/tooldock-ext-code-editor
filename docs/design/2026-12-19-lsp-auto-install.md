# 多語言 LSP 通用引擎與檔案偵測自動安裝輔助

日期：2026-12-19

## 目的

原本編輯器僅內建 Java LSP（Eclipse `jdt.ls`），其他語言依賴純文字符號索引。為了讓常見程式碼在開啟專案或檔案時能自動獲得型別精確的 LSP 輔助，同時維持「不強迫等待、不污染系統環境」的輕量原則，本設計建立：

1. **共用 LSP 協定轉換層**（`backend/lsp/protocol.js`）：抽離 `backend/java/lsp-client.js` 中的純轉換函式，讓 Java 與所有通用語言伺服器共用。
2. **常見語言目錄與偵測引擎**（`backend/lsp/catalog.js`）：涵蓋 12 種常見語言，依副檔名、特殊檔名、shebang、C/C++ 標頭檔語法與專案特徵檔自動猜測適用的 LSP。
3. **跨平台偵測與隔離目錄安裝器**（`backend/lsp/installer.js`）：優先沿用本機既有安裝，缺少時可在 `<dataDir>/lsp/` 免權限一鍵安裝（支援 `npm`、`go`、`github-release` 與既有 `jdt.ls` 委派）。
4. **通用多語言 LSP 用戶端與管理器**（`backend/lsp/client.js`、`backend/lsp/manager.js`）：以專案＋語言為單位並存多個伺服器，安全處理伺服器未宣告支援的 LSP 能力。
5. **非干擾的輔助安裝介面**（`ui/lsp.js`、`#lspPanel`）：狀態列與橫幅提示、一鍵安裝／安裝全部建議、啟停與移除、複製手動安裝指令，並與既有 `JavaLspUI` 共用問題面板與浮動視窗。

## 支援的語言伺服器清單

| ID | 語言／伺服器 | 分類 | 偵測特徵 | 主動提示橫幅 | 安裝策略 |
|---|---|---|---|---|---|
| `typescript` | TypeScript / JavaScript | web | `.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs`、`tsconfig.json`、`package.json`、`node` shebang | 是 | npm（`typescript-language-server` + `typescript`） |
| `vue` | Vue (Volar) | web | `.vue`、`nuxt.config.*`、`package.json` 含 `vue`/`nuxt` | 是 | npm（`@vue/language-server` + `typescript`） |
| `html` | HTML | web | `.html/.htm/.xhtml`、`index.html` | 是 | npm 共用群組 `vscode-langservers-extracted` |
| `css` | CSS / SCSS / Less | web | `.css/.scss/.sass/.less`、`tailwind.config.*` | 是 | npm 共用群組 `vscode-langservers-extracted` |
| `json` | JSON / JSONC | web | `.json/.jsonc/.json5`、`tsconfig.json` | 否（避免單一設定檔打擾） | npm 共用群組 `vscode-langservers-extracted` |
| `python` | Python (Pyright) | backend | `.py/.pyw/.pyi`、`pyproject.toml`、`requirements.txt`、`python` shebang | 是 | npm（`pyright`） |
| `go` | Go (`gopls`) | backend | `.go`、`go.mod`、`go.work` | 是 | `go install`（`GOBIN` 隔離於 `<dataDir>/lsp/go/bin`） |
| `java` | Java (Eclipse `jdt.ls`) | backend | `.java`、`pom.xml`、`build.gradle*` | 是 | 委派既有 `backend/java/lsp-install.js` |
| `bash` | Bash / Shell | backend | `.sh/.bash/.zsh/.ksh`、`.bashrc`、`sh/bash/zsh` shebang | 是 | npm（`bash-language-server`） |
| `yaml` | YAML | backend | `.yml/.yaml` | 否（避免單一設定檔打擾） | npm（`yaml-language-server`） |
| `rust` | Rust (`rust-analyzer`) | systems | `.rs`、`Cargo.toml`、`rust-toolchain*` | 是 | GitHub Release（平台對應 `.gz` / `.zip`） |
| `clangd` | C / C++ (`clangd`) | systems | `.c/.h/.cpp/.hpp...`、`CMakeLists.txt`、`compile_commands.json` | 是 | GitHub Release（平台對應 `.zip`） |

## 本機偵測優先順序

1. 自訂路徑設定 `codeEditor.lspPaths`（JSON 物件）
2. 擴充隔離安裝目錄 `<dataDir>/lsp/<group|id>`（Java 為 `<dataDir>/jdtls/current`）
3. 專案 `node_modules/.bin`
4. 專案 Python 虛擬環境（`.venv` / `venv`）
5. 系統 `PATH` 與常見安裝目錄（Homebrew、`~/go/bin`、`~/.cargo/bin`、`~/.local/bin`、LLVM 等）

## 隔離與安全設計

- 所有自動下載／安裝都放在 `<dataDir>/lsp/`，不會改動系統全域套件或專案的 `package.json`。
- `html`、`css`、`json` 共用 `vscode-langservers-extracted` 安裝群組，`LspManager` 依 `install.group` 對安裝 Promise 去重，避免重複下載。
- 快取清理（`backend/cache.js`）僅清理 `<dataDir>/lsp/` 下中斷殘留的 `.part`、`extract-*`、`old-*`，一律保留已安裝的伺服器本體。
- 預設 `codeEditor.lspAutoInstall` 為 `false`，必須由使用者點擊橫幅或管理面板中的「一鍵安裝」才會連網安裝；開啟後才會自動於背景安裝。
- 跨檔案重新命名與快速修正的硬碟寫回統一透過 `backend/edits.js`，支援一鍵復原。
