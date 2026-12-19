'use strict';
/* global st, td, $, $$, esc, C, notice, fail, contextMenu, openFile, openVirtualJava, activeTab, codeTab, relOf, basename, dirname, save, isDirty, setting, srch, renderSearch, callsState, renderCalls, setSide, pushNav, openDefinition, showDefPicker, caretPoint, applyEdit, applySpanEdit, textWidth, ask, banner, renderTabs, updateTab, updateStatusBar, refreshDir, loadProject, IS_MAC, keyLabel */
/**
 * Java LSP（Eclipse jdt.ls）前端介面：
 *   - 選用／背景啟用：就緒前所有導覽照常走原本的符號索引，就緒後自動升級為型別精確的 LSP；
 *   - 即時診斷（錯誤／警告行標示與提示）；
 *   - 跳到定義（含 jdt:// 函式庫／JDK 原始碼唯讀分頁）；
 *   - 尋找參考（整合側欄「搜尋」結果）；
 *   - 呼叫階層（整合側欄「呼叫」面板）；
 *   - 自動完成（#lspComp）與懸停說明（#lspHover）；
 *   - 重新命名符號（F2）、快速修正／整理 Import（Code Actions）。
 */
(() => {
  const L = {
    pid: null,
    state: 'stopped', // stopped | starting | importing | ready | error
    message: '',
    error: '',
    info: null, // javaLspStatus 回傳值
    diags: new Map(), // 檔案絕對路徑 → diag[]
    synced: new Set(), // 已送出 didOpen 的檔案絕對路徑
    changeTimers: new Map(), // file → timer
    dl: null, // 下載進度 { phase, received, total, percent }
    comp: { open: false, items: [], sel: 0, view: null, tab: null, line: 1, col: 1, prefixStart: 0, seq: 0 },
    hover: { timer: null, seq: 0, open: false },
    sig: { open: false, seq: 0 },
    autoTried: new Set(), // 已經自動啟動過的專案 id
  };

  const isJavaFile = (t) => !!(t && t.kind === 'file' && !t.unavailable && t.lang === 'java' && t.file && !t.decompiled && !t.jdtUri);
  const isReady = () => L.state === 'ready' && !!st.pid;
  const activeClient = () => !!st.pid && ['starting', 'importing', 'ready'].includes(L.state);
  const kl = (id) => { const k = typeof keyLabel === 'function' ? keyLabel(id) : ''; return k ? `（${k}）` : ''; };

  function openJavaDocs() {
    return st.tabs
      .filter((t) => isJavaFile(t) && relOf(t.file) !== null)
      .map((t) => ({ file: t.file, text: t.view ? t.view.text : (t.savedText || '') }));
  }

  function openFilePaths() {
    return st.tabs.filter((t) => t.kind === 'file' && t.file && !t.unavailable && !t.jdtUri).map((t) => t.file);
  }

  /* ───────────── 狀態與環境 ───────────── */

  async function refreshStatus() {
    if (!st.pid) { L.info = null; L.state = 'stopped'; renderStatus(); return null; }
    try {
      const info = await td.invoke('javaLspStatus', { id: st.pid });
      L.info = info;
      L.state = info.state || 'stopped';
      L.message = info.message || '';
      L.error = info.error || '';
    } catch (err) {
      L.error = err.message || String(err);
    }
    renderStatus();
    renderEnvSection();
    return L.info;
  }

  function renderStatus() {
    const btn = $('#stLsp');
    if (!btn) return;
    const t = activeTab();
    const isJavaActive = isJavaFile(t) || !!(t && t.jdtUri);
    // 非 Java 分頁交由 LspUI 決定狀態列顯示
    if (!isJavaActive && window.LspUI && L.state === 'stopped') {
      window.LspUI.renderStatus();
      return;
    }
    const show = !!st.pid && (isJavaActive || L.state !== 'stopped');
    btn.hidden = !show;
    if (!show) return;

    btn.classList.remove('ready', 'busy', 'err', 'suggest');
    const curDiags = t && t.file ? (L.diags.get(t.file) || []) : [];
    const errs = curDiags.filter((d) => d.severity === 'error').length;
    const warns = curDiags.filter((d) => d.severity === 'warning').length;
    const countTxt = (errs || warns) ? ` ${errs ? `✖${errs}` : ''}${warns ? ` ⚠${warns}` : ''}` : '';

    if (L.dl) {
      btn.classList.add('busy');
      btn.textContent = L.dl.phase === 'extracting' ? '⚡ 解壓縮 jdt.ls…' : `⚡ 下載 jdt.ls ${L.dl.percent != null ? `${L.dl.percent}%` : ''}`;
      btn.title = '正在下載官方 Eclipse jdt.ls';
    } else if (L.state === 'ready') {
      btn.classList.add('ready');
      btn.textContent = `⚡ LSP${countTxt}`;
      btn.title = `Java LSP 就緒${L.info && L.info.server && L.info.server.version ? `（jdt.ls ${L.info.server.version}）` : ''}${errs || warns ? `｜錯誤 ${errs}、警告 ${warns}` : ''}（點一下開啟選單）`;
    } else if (L.state === 'starting' || L.state === 'importing') {
      btn.classList.add('busy');
      btn.textContent = L.state === 'starting' ? '⚡ LSP 啟動中…' : '⚡ LSP 匯入中…';
      btn.title = L.message || 'Java LSP 啟動中…';
    } else if (L.state === 'error') {
      btn.classList.add('err');
      btn.textContent = '⚡ LSP 錯誤';
      btn.title = L.error || L.message || 'Java LSP 發生錯誤';
    } else {
      btn.textContent = '⚡ LSP';
      btn.title = 'Java LSP 尚未啟動（點一下啟動或設定）';
    }
  }

  function sourceLabel(server) {
    if (!server) return '未偵測到';
    const map = { setting: '自訂路徑', managed: '編輯器管理', vscode: 'VS Code 擴充', system: '系統／Homebrew' };
    return `${map[server.source] || server.source}${server.version ? ` · ${server.version}` : ''}`;
  }

  function javaLabel(j) {
    if (!j) return '未偵測到（需要 Java 21+）';
    const map = { setting: '自訂路徑', 'vscode-jre': 'VS Code 內建 JRE', jdk: '系統 JDK' };
    return `Java ${j.version}${j.openj9 ? '（OpenJ9）' : ''}（${map[j.source] || j.source}）`;
  }

  function renderEnvSection() {
    const box = $('#jeLspField');
    if (!box) return;
    const info = L.info;
    const stText = {
      stopped: '未啟動',
      starting: '啟動中…',
      importing: L.message || '匯入專案中…',
      ready: '就緒',
      error: `錯誤：${L.error || L.message}`,
    }[L.state] || L.state;
    const stEl = $('#jeLspState');
    if (stEl) {
      stEl.textContent = `狀態：${stText}`;
      stEl.className = `je-hint${L.state === 'error' ? ' err' : ''}`;
    }
    const srvEl = $('#jeLspServer');
    if (srvEl) srvEl.textContent = `jdt.ls：${info ? sourceLabel(info.server) : '檢查中…'}`;
    const jreEl = $('#jeLspJava');
    if (jreEl) jreEl.textContent = `LSP 用 Java：${info ? javaLabel(info.toolingJava) : '檢查中…'}`;

    const startBtn = $('#jeLspStart');
    const stopBtn = $('#jeLspStop');
    const cleanBtn = $('#jeLspClean');
    const dlBtn = $('#jeLspDownload');
    const running = ['starting', 'importing', 'ready'].includes(L.state);
    if (startBtn) startBtn.hidden = running;
    if (stopBtn) stopBtn.hidden = !running;
    if (cleanBtn) cleanBtn.disabled = !info || !info.server;
    if (dlBtn) {
      dlBtn.disabled = !!L.dl;
      dlBtn.textContent = L.dl ? (L.dl.phase === 'extracting' ? '解壓縮中…' : `下載中 ${L.dl.percent != null ? `${L.dl.percent}%` : ''}`) : (info && info.server && info.server.source === 'managed' ? '更新官方 jdt.ls' : '下載官方 jdt.ls');
    }
    const progWrap = $('#jeLspProg');
    const progBar = $('#jeLspProgBar');
    if (progWrap && progBar) {
      progWrap.hidden = !L.dl;
      if (L.dl) progBar.style.width = `${L.dl.percent != null ? L.dl.percent : 20}%`;
    }
  }

  async function start() {
    if (!st.pid) { notice('請先開啟專案'); return; }
    L.state = 'starting';
    L.message = '正在啟動 Java LSP（jdt.ls）…';
    L.error = '';
    renderStatus();
    renderEnvSection();
    try {
      const info = await td.invoke('javaLspStart', { id: st.pid, openDocs: openJavaDocs() });
      L.info = info;
      L.state = info.state;
      L.message = info.message;
      L.error = info.error;
      L.synced.clear();
      for (const d of openJavaDocs()) L.synced.add(d.file);
      notice('正在背景啟動 Java LSP（就緒前會先使用原本的索引）');
    } catch (err) {
      L.state = 'error';
      L.error = err.message || String(err);
      fail(err);
    }
    renderStatus();
    renderEnvSection();
  }

  async function stop() {
    if (!st.pid) return;
    await td.invoke('javaLspStop', { id: st.pid });
    L.state = 'stopped';
    L.message = '';
    L.error = '';
    L.synced.clear();
    L.diags.clear();
    redecorateAll();
    renderStatus();
    renderEnvSection();
    notice('已停止 Java LSP');
  }

  async function restart(clean = false) {
    if (!st.pid) return;
    L.diags.clear();
    L.synced.clear();
    redecorateAll();
    try {
      const info = await td.invoke('javaLspRestart', { id: st.pid, clean, openDocs: openJavaDocs() });
      L.info = info;
      L.state = info.state;
      L.message = info.message;
      L.error = info.error;
      for (const d of openJavaDocs()) L.synced.add(d.file);
      notice(clean ? '已清除 workspace 並重新啟動 Java LSP' : '正在重新啟動 Java LSP');
    } catch (err) {
      L.state = 'error';
      L.error = err.message || String(err);
      fail(err);
    }
    renderStatus();
    renderEnvSection();
  }

  async function download() {
    if (L.dl) return;
    L.dl = { phase: 'downloading', received: 0, total: 0, percent: 0 };
    renderStatus();
    renderEnvSection();
    try {
      const res = await td.invoke('javaLspDownload', { id: st.pid || undefined });
      if (res && res.status) L.info = res.status;
      notice(`已下載官方 jdt.ls${res && res.server && res.server.version ? ` ${res.server.version}` : ''}`);
    } catch (err) {
      fail(err);
    } finally {
      L.dl = null;
      await refreshStatus();
    }
  }

  function statusMenu(e) {
    const running = ['starting', 'importing', 'ready'].includes(L.state);
    const items = [];
    if (!running) items.push(['▶ 啟動 Java LSP（jdt.ls）', () => start()]);
    else {
      items.push(['⟳ 重新啟動 Java LSP', () => restart(false)]);
      items.push(['🧹 清除 workspace 並重啟', () => restart(true)]);
      items.push(['■ 停止 Java LSP', () => stop()]);
    }
    if (isReady()) {
      items.push('-', [`問題清單…${kl('lspProblems')}`, () => openProblems()]);
      items.push([`格式化文件${kl('lspFormat')}`, () => formatDocument()]);
      items.push([`整理 Import${kl('lspOrganizeImports')}`, () => organizeImports()]);
      items.push([`快速修正…${kl('lspCodeAction')}`, () => codeActions()]);
    }
    items.push('-', [L.dl ? '下載官方 jdt.ls 中…' : '下載／更新官方 jdt.ls…', () => download()]);
    items.push(['管理／清除快取…', () => { if (window.JavaUI) window.JavaUI.openEnv().then(() => { const el = $('#jeCacheField'); if (el) el.scrollIntoView({ block: 'nearest' }); }); }]);
    items.push(['管理所有 LSP 與自動安裝輔助…', () => { if (window.LspUI) window.LspUI.openPanel(); }]);
    items.push(['Java 環境設定…', () => { if (window.JavaUI) window.JavaUI.openEnv(); }]);
    contextMenu(e, items);
  }

  /* ───────────── 文件同步 ───────────── */

  function onProjectSwitch(pid) {
    if (L.pid === pid) return;
    L.pid = pid;
    L.state = 'stopped';
    L.message = '';
    L.error = '';
    L.info = null;
    L.diags.clear();
    L.synced.clear();
    for (const timer of L.changeTimers.values()) clearTimeout(timer);
    L.changeTimers.clear();
    closeCompletion();
    closeHover();
    closeSignature();
    if (pid) refreshStatus().catch(() => {});
    else renderStatus();
  }

  function onOpen(tab) {
    if (!isJavaFile(tab) || !st.pid || relOf(tab.file) === null) return;
    if (L.state === 'stopped' && setting('javaLspAutoStart', false) && !L.autoTried.has(st.pid)) {
      L.autoTried.add(st.pid);
      start().catch(() => {});
      return;
    }
    if (!activeClient() || L.synced.has(tab.file)) return;
    L.synced.add(tab.file);
    td.invoke('javaLspSync', { id: st.pid, op: 'open', file: tab.file, text: tab.view ? tab.view.text : '' }).catch(() => {});
  }

  function onChange(tab) {
    if (!isJavaFile(tab) || !st.pid || !activeClient() || relOf(tab.file) === null) return;
    if (!L.synced.has(tab.file)) { onOpen(tab); return; }
    clearTimeout(L.changeTimers.get(tab.file));
    const timer = setTimeout(() => {
      L.changeTimers.delete(tab.file);
      flushChange(tab).catch(() => {});
    }, 200);
    L.changeTimers.set(tab.file, timer);
  }

  async function flushChange(tab) {
    if (!isJavaFile(tab) || !st.pid || !activeClient()) return;
    const timer = L.changeTimers.get(tab.file);
    if (timer) { clearTimeout(timer); L.changeTimers.delete(tab.file); }
    const text = tab.view ? tab.view.text : '';
    const op = L.synced.has(tab.file) ? 'change' : 'open';
    L.synced.add(tab.file);
    await td.invoke('javaLspSync', { id: st.pid, op, file: tab.file, text }).catch(() => {});
  }

  function onSave(tab) {
    if (!isJavaFile(tab) || !st.pid || !activeClient()) return;
    clearTimeout(L.changeTimers.get(tab.file));
    L.changeTimers.delete(tab.file);
    td.invoke('javaLspSync', { id: st.pid, op: 'save', file: tab.file, text: tab.view ? tab.view.text : '' }).catch(() => {});
  }

  function onClose(tab) {
    if (!isJavaFile(tab) || !st.pid) return;
    clearTimeout(L.changeTimers.get(tab.file));
    L.changeTimers.delete(tab.file);
    if (L.synced.delete(tab.file) && activeClient()) {
      td.invoke('javaLspSync', { id: st.pid, op: 'close', file: tab.file }).catch(() => {});
    }
  }

  /* ───────────── 診斷標示 ───────────── */

  function decorate(view) {
    const t = view.tab;
    for (const r of $$('.l.lsp-err, .l.lsp-warn', view.pre)) r.classList.remove('lsp-err', 'lsp-warn');
    for (const g of $$('.gm.lsp-d', view.pre)) g.remove();
    if (!isJavaFile(t) || view.large) return;
    const list = L.diags.get(t.file);
    if (!list || !list.length) return;
    const rows = view.pre.children;
    const byLine = new Map();
    for (const d of list) {
      if (d.severity !== 'error' && d.severity !== 'warning') continue;
      const cur = byLine.get(d.line);
      if (!cur || (d.severity === 'error' && cur.sev !== 'error')) {
        byLine.set(d.line, { sev: d.severity, msgs: [d.message] });
      } else if (cur.sev === d.severity) {
        cur.msgs.push(d.message);
      }
    }
    for (const [line, info] of byLine) {
      const row = rows[line - 1];
      if (!row) continue;
      row.classList.add(info.sev === 'error' ? 'lsp-err' : 'lsp-warn');
      row.insertAdjacentHTML('beforeend', `<span class="gm lsp-d ${info.sev}" title="${esc(info.msgs.join('\n'))}"></span>`);
    }
  }

  function redecorateFile(file) {
    for (const t of st.tabs) {
      if (t.kind === 'file' && t.view && (!file || t.file === file)) decorate(t.view);
    }
  }

  function redecorateAll() { redecorateFile(null); }

  /* ───────────── 定義／參考／呼叫階層 ───────────── */

  function cursorPos(view, pos) {
    const offset = pos === undefined ? view.ta.selectionStart : pos;
    return C.cursorInfo(view.ta.value, offset);
  }

  async function openLocation(loc) {
    if (loc.file) {
      await openDefinition({ file: loc.file, rel: loc.rel || loc.file, name: '', line: loc.line, col: loc.col });
      return;
    }
    if (loc.uri && loc.uri.startsWith('jdt:')) {
      const res = await td.invoke('javaLspClassContent', { id: st.pid, uri: loc.uri });
      await openVirtualJava(loc.uri, loc.name || 'JDK.java', res.text || '', loc.line, loc.col);
    }
  }

  async function definition(t, pos, at) {
    if (!isJavaFile(t) || !isReady()) return false;
    await flushChange(t);
    const { line, col } = cursorPos(t.view, pos);
    let r;
    try { r = await td.invoke('javaLspDefinition', { id: st.pid, file: t.file, line, col }); } catch { return false; }
    const items = r && Array.isArray(r.items) ? r.items : [];
    if (!items.length) return false;
    if (items.length === 1) {
      await openLocation(items[0]);
      return true;
    }
    // 使用既有的 #defPick，並讓 jdt:// 虛擬檔案也能點擊開啟
    const list = items.map((x) => ({
      ...x,
      kind: x.virtual ? '函式庫' : '定義',
      name: x.name || '',
      text: x.text || '',
      openFn: () => openLocation(x),
    }));
    showDefPicker('定義', list, at || caretPoint(t));
    return true;
  }

  async function references(t = codeTab()) {
    if (!isJavaFile(t) || !isReady()) return false;
    await flushChange(t);
    const w = C.wordAt(t.view.ta.value, t.view.ta.selectionStart, t.lang);
    const { line, col } = cursorPos(t.view);
    const timer = setTimeout(() => notice('正在以 Java LSP 尋找參考…'), 250);
    let r;
    try { r = await td.invoke('javaLspReferences', { id: st.pid, file: t.file, line, col, includeDeclaration: false }); } finally { clearTimeout(timer); }
    const items = (r && Array.isArray(r.items) ? r.items : []).filter((x) => x.file);
    const byFile = new Map();
    for (const loc of items) {
      if (!byFile.has(loc.file)) byFile.set(loc.file, { file: loc.file, rel: loc.rel || basename(loc.file), readOnly: false, matches: [] });
      const raw = loc.lineText || loc.text || '';
      const targetName = w ? w.name : '';
      const idx = Math.max(0, loc.col - 1);
      const len = targetName && raw.slice(idx, idx + targetName.length) === targetName ? targetName.length : Math.max(1, (loc.endCol || loc.col + 1) - loc.col);
      byFile.get(loc.file).matches.push({
        line: loc.line,
        col: loc.col,
        start: 0,
        end: 0,
        text: raw.slice(idx, idx + len) || targetName,
        before: raw.slice(0, idx),
        after: raw.slice(idx + len),
        cut: false,
        multi: false,
        off: false,
      });
    }
    srch.query = { query: w ? w.name : '', regex: false, word: true, caseSens: true };
    srch.running = false;
    srch.result = { files: [...byFile.values()], total: items.length, truncated: false, lsp: true };
    setSide('search');
    renderSearch();
    notice(`Java LSP 找到 ${items.length} 處參考（${byFile.size} 個檔案）`);
    return true;
  }

  async function showCallHierarchy(t = codeTab()) {
    if (!isJavaFile(t) || !isReady()) return false;
    await flushChange(t);
    const { line, col } = cursorPos(t.view);
    const r = await td.invoke('javaLspCallHierarchy', { id: st.pid, op: 'prepare', file: t.file, line, col });
    const items = r && Array.isArray(r.items) ? r.items : [];
    if (!items.length) return false;
    const item = items[0];
    callsState.root = {
      name: item.name,
      owner: item.detail || '',
      kind: item.kind,
      file: item.file,
      rel: item.rel,
      line: item.line,
      col: item.col,
      children: null,
      open: true,
      depth: 0,
      calls: [],
      lsp: true,
      dir: 'incoming',
      lspItem: item.raw,
    };
    setSide('calls');
    await loadCallers(callsState.root);
    return true;
  }

  async function loadCallers(node) {
    if (!node || !node.lsp || !node.lspItem || !isReady()) return;
    node.loading = true;
    renderCalls();
    const seq = callsState.seq;
    const t0 = Date.now();
    const dir = (callsState.root && callsState.root.dir) || 'incoming';
    try {
      const r = await td.invoke('javaLspCallHierarchy', { id: st.pid, op: dir, item: node.lspItem });
      if (seq !== callsState.seq) return;
      const ancestors = [];
      for (let p = node; p; p = p.parent) ancestors.push(`${p.owner}.${p.name}`);
      node.children = (r.items || []).map((entry) => {
        const target = dir === 'outgoing' ? entry.to : entry.from;
        const key = `${target.detail || ''}.${target.name}`;
        const calls = (entry.fromRanges || []).map((rg) => ({ line: rg.line, col: rg.col, text: target.text || '' }));
        return {
          parent: node,
          depth: node.depth + 1,
          likely: true,
          rel: target.rel || target.name,
          file: target.file,
          calls: calls.length ? calls : [{ line: target.line, col: target.col, text: target.text || '' }],
          name: target.name,
          owner: target.detail || '',
          kind: target.kind,
          line: target.line,
          col: target.col,
          top: false,
          recursive: ancestors.includes(key),
          children: null,
          open: false,
          lsp: true,
          lspItem: target.raw,
        };
      });
      node.stats = { scanned: node.children.length, files: node.children.length, ms: Date.now() - t0 };
    } catch (err) {
      node.error = err.message || String(err);
    }
    node.loading = false;
    renderCalls();
  }

  async function implementation(t = codeTab(), pos = undefined, at = null) {
    if (!isJavaFile(t) || !isReady()) { notice('Java LSP 尚未就緒'); return false; }
    await flushChange(t);
    const { line, col } = cursorPos(t.view, pos);
    const r = await td.invoke('javaLspImplementation', { id: st.pid, file: t.file, line, col });
    const items = r && Array.isArray(r.items) ? r.items : [];
    if (!items.length) { notice('找不到實作類別或方法'); return false; }
    if (items.length === 1) { await openLocation(items[0]); return true; }
    showDefPicker('實作', items.map((x) => ({ ...x, kind: x.virtual ? '函式庫' : '實作', name: x.name || '', text: x.text || '', openFn: () => openLocation(x) })), at || caretPoint(t));
    return true;
  }

  async function typeDefinition(t = codeTab(), pos = undefined, at = null) {
    if (!isJavaFile(t) || !isReady()) { notice('Java LSP 尚未就緒'); return false; }
    await flushChange(t);
    const { line, col } = cursorPos(t.view, pos);
    const r = await td.invoke('javaLspTypeDefinition', { id: st.pid, file: t.file, line, col });
    const items = r && Array.isArray(r.items) ? r.items : [];
    if (!items.length) { notice('找不到型別定義'); return false; }
    if (items.length === 1) { await openLocation(items[0]); return true; }
    showDefPicker('型別定義', items.map((x) => ({ ...x, kind: x.virtual ? '函式庫' : '型別', name: x.name || '', text: x.text || '', openFn: () => openLocation(x) })), at || caretPoint(t));
    return true;
  }

  async function workspaceSymbols(query) {
    if (!isReady() || !query) return [];
    const r = await td.invoke('javaLspWorkspaceSymbols', { id: st.pid, query });
    return ((r && r.items) || []).map((x) => ({
      ...x,
      kind: x.kind || '符號',
      owner: x.owner || '',
      text: x.text || '',
      openFn: () => openLocation(x),
    }));
  }

  async function documentSymbols(t = codeTab(), q = '') {
    if (!isJavaFile(t) || !isReady()) return [];
    await flushChange(t);
    const r = await td.invoke('javaLspDocumentSymbols', { id: st.pid, file: t.file });
    const items = ((r && r.items) || []).map((x) => ({
      ...x,
      kind: x.kind || '符號',
      owner: x.owner || '',
      text: x.text || '',
      openFn: () => openLocation(x),
    }));
    if (!q) return items;
    const pq = C.parseSymbolQuery(q);
    return items.map((s) => ({ ...s, score: C.symbolScore(s, pq) })).filter((s) => s.score >= 0).sort((a, b) => b.score - a.score || a.line - b.line);
  }

  /* ───────────── 座標換算 ───────────── */

  function caretCoords(view, offset = view.ta.selectionStart) {
    const text = view.ta.value;
    const { line, col } = C.cursorInfo(text, offset);
    const row = view.pre.children[line - 1];
    const boxRect = view.box.getBoundingClientRect();
    const cs = getComputedStyle(view.ta);
    const gut = parseFloat(cs.paddingLeft) || 0;
    const ls = C.lineStart(text, line);
    const tabStr = ' '.repeat(Number(setting('tabSize', 4)) || 4);
    const before = text.slice(ls, ls + col - 1).replace(/\t/g, tabStr);
    const x = boxRect.left + gut + textWidth(before, `${cs.fontSize} ${cs.fontFamily}`);
    const y = row ? row.getBoundingClientRect().bottom + 2 : boxRect.top + 24;
    return { x, y, line, col };
  }

  function posFromMouse(view, clientX, clientY) {
    const rows = view.pre.children;
    if (!rows.length) return null;
    const preTop = view.pre.getBoundingClientRect().top;
    let lo = 0;
    let hi = rows.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (rows[m].offsetTop <= clientY - preTop) lo = m;
      else hi = m - 1;
    }
    const line = lo + 1;
    const text = view.ta.value;
    const ls = C.lineStart(text, line);
    let le = text.indexOf('\n', ls);
    if (le < 0) le = text.length;
    const lineText = text.slice(ls, le);
    const cs = getComputedStyle(view.ta);
    const gut = parseFloat(cs.paddingLeft) || 0;
    const relX = clientX - view.box.getBoundingClientRect().left - gut;
    if (relX < 0) return null;
    const font = `${cs.fontSize} ${cs.fontFamily}`;
    const tabStr = ' '.repeat(Number(setting('tabSize', 4)) || 4);
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i <= lineText.length; i++) {
      const w = textWidth(lineText.slice(0, i).replace(/\t/g, tabStr), font);
      const d = Math.abs(w - relX);
      if (d < bestDist) { bestDist = d; best = i; }
      if (w > relX + 12) break;
    }
    return { line, col: best + 1, offset: ls + best };
  }

  /* ───────────── 自動完成 ───────────── */

  async function triggerCompletion(t = codeTab(), triggerCharacter = '') {
    if (!isJavaFile(t) || !isReady() || t.view.ta.readOnly) return;
    await flushChange(t);
    const view = t.view;
    const pos = view.ta.selectionStart;
    const { line, col } = C.cursorInfo(view.ta.value, pos);
    const w = C.wordAt(view.ta.value, pos, t.lang);
    const prefixStart = w && w.end >= pos ? w.start : pos;
    const seq = ++L.comp.seq;
    let r;
    try {
      r = await td.invoke('javaLspCompletion', { id: st.pid, file: t.file, line, col, triggerCharacter });
    } catch { return; }
    if (seq !== L.comp.seq) return;
    const items = r && Array.isArray(r.items) ? r.items : [];
    if (!items.length) { closeCompletion(); return; }
    L.comp = { open: true, items, sel: 0, view, tab: t, line, col, prefixStart, seq };
    renderCompletion();
    const box = $('#lspComp');
    const pt = caretCoords(view, prefixStart);
    box.hidden = false;
    const rect = box.getBoundingClientRect();
    box.style.left = `${Math.max(4, Math.min(pt.x, innerWidth - rect.width - 8))}px`;
    box.style.top = `${pt.y + rect.height > innerHeight - 8 ? Math.max(4, pt.y - rect.height - 24) : pt.y}px`;
  }

  function renderCompletion() {
    const box = $('#lspComp');
    if (!box) return;
    box.innerHTML = L.comp.items.map((it, i) => (
      `<button class="item lc${i === L.comp.sel ? ' on' : ''}" data-i="${i}" title="${esc(it.detail || it.label)}">`
      + `<span class="kd">${esc(it.kind || '')}</span>`
      + `<span class="nm">${esc(it.label)}</span>`
      + `${it.detail ? `<span class="dt">${esc(it.detail)}</span>` : ''}</button>`
    )).join('');
    const on = $('.lc.on', box);
    if (on) on.scrollIntoView({ block: 'nearest' });
  }

  function closeCompletion() {
    const box = $('#lspComp');
    if (box) box.hidden = true;
    L.comp.open = false;
    L.comp.seq++;
  }

  async function acceptCompletion(index = L.comp.sel) {
    const item = L.comp.items[index];
    const view = L.comp.view;
    const tab = L.comp.tab;
    closeCompletion();
    if (!item || !view || !tab) return;
    let resolved = item;
    if (item.raw && (!item.additionalTextEdits || !item.additionalTextEdits.length)) {
      try { resolved = await td.invoke('javaLspCompletionResolve', { id: st.pid, item: item.raw }); } catch { /* 使用原本項目 */ }
    }
    const text = view.ta.value;
    let from = L.comp.prefixStart;
    let to = view.ta.selectionEnd;
    if (resolved.textEdit) {
      from = C.lineStart(text, resolved.textEdit.line) + resolved.textEdit.col - 1;
      to = C.lineStart(text, resolved.textEdit.endLine) + resolved.textEdit.endCol - 1;
    }
    const insert = resolved.insertText || resolved.label;
    const caret = from + (typeof resolved.cursorOffset === 'number' ? resolved.cursorOffset : insert.length);
    applyEdit(view, { from, to, insert, selStart: caret, selEnd: caret });
    if (resolved.additionalTextEdits && resolved.additionalTextEdits.length) {
      // 由後往前套用額外編輯（例如 auto-import）
      const edits = [...resolved.additionalTextEdits].sort((a, b) => (b.endLine - a.endLine) || (b.endCol - a.endCol));
      for (const e of edits) {
        const cur = view.ta.value;
        const ef = C.lineStart(cur, e.line) + e.col - 1;
        const et = C.lineStart(cur, e.endLine) + e.endCol - 1;
        const keep = view.ta.selectionStart + (ef <= view.ta.selectionStart ? e.newText.length - (et - ef) : 0);
        applyEdit(view, { from: ef, to: et, insert: e.newText, selStart: keep, selEnd: keep });
      }
    }
  }

  function onKey(e, view) {
    if (L.sig.open && e.key === 'Escape' && !L.comp.open) {
      e.preventDefault();
      e.stopPropagation();
      closeSignature();
      return true;
    }
    if (!L.comp.open) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = L.comp.items.length;
      L.comp.sel = (L.comp.sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
      renderCompletion();
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      acceptCompletion(L.comp.sel).catch(fail);
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeCompletion();
      closeSignature();
      return true;
    }
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
      closeCompletion();
    }
    return false;
  }

  /* ───────────── 懸停說明與 Markdown 渲染 ───────────── */

  function renderInlineMd(raw) {
    let s = esc(raw);
    const codes = [];
    s = s.replace(/`([^`]+)`/g, (_m, code) => `\u0000${codes.push(`<code>${code}</code>`) - 1}\u0001`);
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, url) => `<span class="hv-link" title="${url}">${label}</span>`);
    s = s.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    s = s.replace(/\*([^*]+)\*/g, '<i>$1</i>');
    return s.replace(/\u0000(\d+)\u0001/g, (_m, i) => codes[Number(i)]);
  }

  function renderHoverMarkdown(text) {
    const blocks = [];
    const src = String(text || '').replace(/\r\n/g, '\n');
    const re = /```[\w-]*\n([\s\S]*?)```/g;
    let last = 0;
    let m;
    const pushProse = (seg) => {
      const trimmed = seg.trim();
      if (!trimmed) return;
      const lines = trimmed.split('\n');
      const out = [];
      let inList = false;
      for (const line of lines) {
        const li = /^\s*[-*]\s+(.*)$/.exec(line);
        if (li) {
          if (!inList) { out.push('<ul>'); inList = true; }
          out.push(`<li>${renderInlineMd(li[1])}</li>`);
        } else {
          if (inList) { out.push('</ul>'); inList = false; }
          if (line.trim()) out.push(`<p>${renderInlineMd(line)}</p>`);
        }
      }
      if (inList) out.push('</ul>');
      blocks.push(out.join(''));
    };
    while ((m = re.exec(src))) {
      pushProse(src.slice(last, m.index));
      blocks.push(`<pre class="hv-code">${esc(m[1].replace(/\n$/, ''))}</pre>`);
      last = re.lastIndex;
    }
    pushProse(src.slice(last));
    return `<div class="hv-md">${blocks.join('')}</div>`;
  }

  async function showHover(t = codeTab(), pos = null, at = null) {
    if (!isJavaFile(t) || !isReady()) return;
    await flushChange(t);
    const pt = pos || cursorPos(t.view);
    const seq = ++L.hover.seq;
    const diagsHere = (L.diags.get(t.file) || []).filter((d) => d.line === pt.line);
    let hv = null;
    try { hv = await td.invoke('javaLspHover', { id: st.pid, file: t.file, line: pt.line, col: pt.col }); } catch { hv = null; }
    if (seq !== L.hover.seq) return;
    if (!hv && !diagsHere.length) { closeHover(); return; }
    const box = $('#lspHover');
    const parts = [];
    for (const d of diagsHere) {
      parts.push(`<div class="hv-d ${esc(d.severity)}">${d.severity === 'error' ? '✖' : '⚠'} ${esc(d.message)}</div>`);
    }
    if (hv && hv.text) {
      parts.push(hv.markdown ? renderHoverMarkdown(hv.text) : `<pre class="hv-body">${esc(hv.text)}</pre>`);
    }
    box.innerHTML = parts.join('');
    box.hidden = false;
    L.hover.open = true;
    const coords = at || caretCoords(t.view);
    const rect = box.getBoundingClientRect();
    box.style.left = `${Math.max(4, Math.min(coords.x, innerWidth - rect.width - 8))}px`;
    box.style.top = `${coords.y + rect.height > innerHeight - 8 ? Math.max(4, coords.y - rect.height - 24) : coords.y}px`;
  }

  function closeHover() {
    clearTimeout(L.hover.timer);
    L.hover.timer = null;
    L.hover.seq++;
    L.hover.open = false;
    const box = $('#lspHover');
    if (box) box.hidden = true;
  }

  /* ───────────── 參數提示（Signature Help） ───────────── */

  function renderSignatureLabel(sig, activeIdx) {
    const label = sig.label || '';
    const params = sig.parameters || [];
    const p = params[activeIdx];
    if (!p || p.label == null) return esc(label);
    if (Array.isArray(p.label) && p.label.length === 2) {
      const [s, e] = p.label;
      return `${esc(label.slice(0, s))}<b class="sig-act">${esc(label.slice(s, e))}</b>${esc(label.slice(e))}`;
    }
    const needle = String(p.label);
    const i = needle ? label.indexOf(needle) : -1;
    if (i < 0) return esc(label);
    return `${esc(label.slice(0, i))}<b class="sig-act">${esc(needle)}</b>${esc(label.slice(i + needle.length))}`;
  }

  async function triggerSignatureHelp(t = codeTab(), triggerCharacter = '') {
    if (!isJavaFile(t) || !isReady()) return;
    await flushChange(t);
    const { line, col } = cursorPos(t.view);
    const seq = ++L.sig.seq;
    let res = null;
    try { res = await td.invoke('javaLspSignatureHelp', { id: st.pid, file: t.file, line, col, triggerCharacter }); } catch { return; }
    if (seq !== L.sig.seq) return;
    if (!res || !Array.isArray(res.signatures) || !res.signatures.length) { closeSignature(); return; }
    const sigIdx = Math.max(0, Math.min(res.signatures.length - 1, res.activeSignature || 0));
    const sig = res.signatures[sigIdx];
    const pIdx = sig.activeParameter !== undefined ? sig.activeParameter : (res.activeParameter || 0);
    const box = $('#lspSig');
    const count = res.signatures.length > 1 ? `<span class="sig-cnt">${sigIdx + 1}/${res.signatures.length}</span>` : '';
    const doc = sig.documentation ? `<div class="sig-doc">${esc(sig.documentation.slice(0, 200))}</div>` : '';
    box.innerHTML = `<div class="sig-line">${count}${renderSignatureLabel(sig, pIdx)}</div>${doc}`;
    box.hidden = false;
    L.sig.open = true;
    const pt = caretCoords(t.view);
    const rect = box.getBoundingClientRect();
    box.style.left = `${Math.max(4, Math.min(pt.x, innerWidth - rect.width - 8))}px`;
    const rowTop = pt.y - 24;
    box.style.top = `${rowTop - rect.height - 4 >= 4 ? rowTop - rect.height - 4 : pt.y}px`;
  }

  function closeSignature() {
    L.sig.seq++;
    L.sig.open = false;
    const box = $('#lspSig');
    if (box) box.hidden = true;
  }

  /* ───────────── 格式化 ───────────── */

  async function formatDocument(t = codeTab()) {
    if (!isJavaFile(t)) { notice('請先開啟 Java 檔案'); return; }
    if (!isReady()) { notice('Java LSP 尚未就緒'); return; }
    if (t.view.ta.readOnly) { notice('唯讀檔案無法格式化'); return; }
    await flushChange(t);
    const s = t.view.ta.selectionStart;
    const e = t.view.ta.selectionEnd;
    let range = null;
    if (e > s) {
      const a = C.cursorInfo(t.view.ta.value, s);
      const b = C.cursorInfo(t.view.ta.value, e);
      range = { line: a.line, col: a.col, endLine: b.line, endCol: b.col };
    }
    const edits = await td.invoke('javaLspFormat', {
      id: st.pid,
      file: t.file,
      range,
      tabSize: Number(setting('tabSize', 4)) || 4,
      insertSpaces: !!setting('insertSpaces', true),
    });
    if (!Array.isArray(edits) || !edits.length) { notice('程式碼已符合格式'); return; }
    const old = t.view.text;
    const next = applyEditsLocal(old, edits);
    if (next !== old) {
      applySpanEdit(t.view, old, next);
      notice(range ? '已格式化選取範圍' : '已格式化 Java 程式碼');
    } else {
      notice('程式碼已符合格式');
    }
  }

  /* ───────────── 問題清單（Problems）與跳轉 ───────────── */

  const SEV_ORDER = { error: 0, warning: 1, info: 2, hint: 3 };

  function allProblems() {
    const out = [];
    for (const [file, list] of L.diags) {
      for (const d of list) out.push({ file, rel: relOf(file) || basename(file), ...d });
    }
    out.sort((a, b) => ((SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9)) || a.rel.localeCompare(b.rel) || a.line - b.line || a.col - b.col);
    return out;
  }

  const problemCount = () => {
    let n = 0;
    for (const list of L.diags.values()) n += list.length;
    return n;
  };

  const errorCount = () => {
    let n = 0;
    for (const list of L.diags.values()) for (const d of list) if (d.severity === 'error') n++;
    return n;
  };

  function renderProblems() {
    const box = $('#rp-problems');
    if (!box) return;
    const list = allProblems();
    if (!list.length) {
      box.innerHTML = `<div class="rp-empty">${isReady() ? '沒有錯誤或警告 ✔' : '啟動 Java LSP 後會即時列出錯誤與警告'}</div>`;
      return;
    }
    const groups = new Map();
    for (const p of list) {
      if (!groups.has(p.file)) groups.set(p.file, []);
      groups.get(p.file).push(p);
    }
    box.innerHTML = [...groups].map(([file, items]) => (
      `<div class="pb-grp"><div class="pb-file" title="${esc(file)}"><span class="pb-name">${esc(basename(file))}</span><span class="pb-dir">${esc(dirname(items[0].rel))}</span><span class="pb-cnt">${items.length}</span></div>`
      + items.map((p) => (
        `<div class="pb-row" data-file="${esc(p.file)}" data-line="${p.line}" data-col="${p.col}" title="${esc(p.message)}">`
        + `<span class="pb-sev ${esc(p.severity)}">${p.severity === 'error' ? '✖' : p.severity === 'warning' ? '⚠' : 'ℹ'}</span>`
        + `<span class="pb-msg">${esc(p.message)}</span>`
        + `<span class="pb-loc">${p.line}:${p.col}</span></div>`
      )).join('')
      + '</div>'
    )).join('');
  }

  function openProblems() {
    if (window.JavaUI) window.JavaUI.selectView('problems');
  }

  async function jumpProblem(dir = 1) {
    const list = allProblems();
    if (!list.length) { notice('沒有錯誤或警告'); return; }
    const t = codeTab();
    const curFile = t && t.file;
    const curPos = t && t.view ? cursorPos(t.view) : { line: 0, col: 0 };
    const ordered = [...list].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.col - b.col);
    let idx = 0;
    if (curFile) {
      if (dir > 0) {
        idx = ordered.findIndex((p) => p.file > curFile || (p.file === curFile && (p.line > curPos.line || (p.line === curPos.line && p.col > curPos.col))));
        if (idx < 0) idx = 0;
      } else {
        idx = -1;
        for (let i = ordered.length - 1; i >= 0; i--) {
          const p = ordered[i];
          if (p.file < curFile || (p.file === curFile && (p.line < curPos.line || (p.line === curPos.line && p.col < curPos.col)))) { idx = i; break; }
        }
        if (idx < 0) idx = ordered.length - 1;
      }
    }
    const target = ordered[idx];
    await openFile(target.file, { line: target.line, col: target.col });
    notice(`${target.severity === 'error' ? '錯誤' : '警告'}（${idx + 1}/${ordered.length}）：${target.message}`, target.severity === 'error' ? 'err' : '');
  }

  /* ───────────── 重新命名與快速修正 ───────────── */

  async function applyOpenEditsResult(res, label) {
    if (!res) return;
    for (const [file, edits] of Object.entries(res.openEdits || {})) {
      const tab = st.tabs.find((x) => x.kind === 'file' && x.file === file && !x.unavailable);
      if (!tab || !tab.view) continue;
      const old = tab.view.text;
      const next = applyEditsLocal(old, edits);
      if (next !== old) applySpanEdit(tab.view, old, next);
    }
    if (Array.isArray(res.renamedFiles) && res.renamedFiles.length) {
      for (const { oldFile, newFile } of res.renamedFiles) {
        const tab = st.tabs.find((x) => x.kind === 'file' && x.file === oldFile);
        if (tab) {
          tab.file = newFile;
          tab.name = basename(newFile);
          tab.title = newFile;
          updateTab(tab);
        }
        const rel = relOf(newFile);
        if (rel !== null) await refreshDir(dirname(rel)).catch(() => {});
      }
      renderTabs();
      updateStatusBar();
    }
    const diskCount = (res.diskFiles || []).length;
    const openCount = Object.keys(res.openEdits || {}).length;
    if (diskCount && res.undoId) {
      banner(`${label}：已修改 ${openCount + diskCount} 個檔案（${diskCount} 個寫入硬碟）`, [
        ['復原硬碟變更', async () => {
          const u = await td.invoke('undo', res.undoId);
          notice(`已復原 ${u.restored.length} 個檔案`);
        }],
      ]);
    } else if (openCount || diskCount) {
      notice(`${label}：已修改 ${openCount + diskCount} 個檔案`);
    }
  }

  function applyEditsLocal(text, edits) {
    const src = String(text);
    const lineStarts = [0];
    for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) lineStarts.push(i + 1);
    const offsetOf = (line, col) => {
      const li = Math.max(0, Math.min(lineStarts.length - 1, (Number(line) || 1) - 1));
      const start = lineStarts[li];
      const nextStart = li + 1 < lineStarts.length ? lineStarts[li + 1] : src.length;
      let end = nextStart;
      if (end > start && src.charCodeAt(end - 1) === 10) end--;
      if (end > start && src.charCodeAt(end - 1) === 13) end--;
      return Math.max(start, Math.min(end, start + Math.max(0, (Number(col) || 1) - 1)));
    };
    const sorted = [...edits].sort((a, b) => (b.endLine - a.endLine) || (b.endCol - a.endCol) || (b.line - a.line) || (b.col - a.col));
    let out = src;
    for (const e of sorted) {
      const from = offsetOf(e.line, e.col);
      const to = offsetOf(e.endLine, e.endCol);
      out = out.slice(0, from) + String(e.newText || '') + out.slice(Math.max(from, to));
    }
    return out;
  }

  async function rename(t = codeTab()) {
    if (!isJavaFile(t)) { notice('請先開啟 Java 檔案'); return; }
    if (!isReady()) { notice('Java LSP 尚未就緒，請先從狀態列「⚡ LSP」啟動'); return; }
    await flushChange(t);
    const { line, col } = cursorPos(t.view);
    const w = C.wordAt(t.view.ta.value, t.view.ta.selectionStart, t.lang);
    let placeholder = w ? w.name : '';
    try {
      const prep = await td.invoke('javaLspPrepareRename', { id: st.pid, file: t.file, line, col });
      if (prep && prep.placeholder) placeholder = prep.placeholder;
    } catch (err) {
      fail(err);
      return;
    }
    const newName = await ask('重新命名符號', placeholder, { hint: '同時更新所有引用這個符號的 Java 檔案' });
    if (!newName || newName === placeholder) return;
    const res = await td.invoke('javaLspRename', { id: st.pid, file: t.file, line, col, newName, openFiles: openFilePaths() });
    await applyOpenEditsResult(res, `重新命名為 ${newName}`);
  }

  async function runCodeAction(action) {
    let act = action;
    if (!act.edit && !act.command && act.raw) {
      try {
        const resolved = await td.invoke('javaLspCodeActionResolve', { id: st.pid, action: act.raw });
        if (resolved) act = resolved;
      } catch { /* 改試 command */ }
    }
    if (act.edit) {
      const res = await td.invoke('javaLspApplyEdit', { id: st.pid, edit: act.edit, label: act.title, openFiles: openFilePaths() });
      await applyOpenEditsResult(res, act.title);
      return true;
    }
    if (act.command && act.command.command) {
      const r = await td.invoke('javaLspExecuteCommand', {
        id: st.pid,
        command: act.command.command,
        arguments: act.command.arguments || [],
        label: act.title,
        openFiles: openFilePaths(),
      });
      if (r && r.applied) await applyOpenEditsResult(r.applied, act.title);
      else notice(`已執行：${act.title}`);
      return true;
    }
    notice(`此快速修正目前不支援：${act.title}`);
    return false;
  }

  async function codeActions(t = codeTab(), at = null) {
    if (!isJavaFile(t)) { notice('請先開啟 Java 檔案'); return; }
    if (!isReady()) { notice('Java LSP 尚未就緒'); return; }
    await flushChange(t);
    const start = C.cursorInfo(t.view.ta.value, t.view.ta.selectionStart);
    const end = C.cursorInfo(t.view.ta.value, t.view.ta.selectionEnd);
    const diags = (L.diags.get(t.file) || []).filter((d) => d.line <= end.line && d.endLine >= start.line);
    const actions = await td.invoke('javaLspCodeActions', {
      id: st.pid, file: t.file, line: start.line, col: start.col, endLine: end.line, endCol: end.col, diagnostics: diags,
    });
    const list = (actions || []).filter((a) => a.edit || a.command || a.raw);
    if (!list.length) { notice('這裡沒有可用的快速修正'); return; }
    const pt = at || caretCoords(t.view);
    contextMenu({ clientX: pt.x, clientY: pt.y, preventDefault() {} }, list.map((a) => [a.title, () => runCodeAction(a)]));
  }

  async function organizeImports(t = codeTab()) {
    if (!isJavaFile(t)) { notice('請先開啟 Java 檔案'); return; }
    if (!isReady()) { notice('Java LSP 尚未就緒'); return; }
    await flushChange(t);
    const actions = await td.invoke('javaLspCodeActions', {
      id: st.pid, file: t.file, line: 1, col: 1, endLine: 1, endCol: 1, only: ['source.organizeImports'],
    });
    const target = (actions || []).find((a) => a.edit || a.command || a.raw);
    if (!target) { notice('Import 已經整理好了'); return; }
    await runCodeAction({ ...target, title: '整理 Import' });
  }

  /* ───────────── 綁定 ───────────── */

  function bind() {
    td.on('javaLspStatus', (e) => {
      const p = st.projects.find((x) => x.id === st.pid);
      if (!p || !e || e.root !== p.root) return;
      L.state = e.state;
      L.message = e.message || '';
      L.error = e.error || '';
      if (e.state === 'ready') {
        L.synced.clear();
        for (const d of openJavaDocs()) {
          L.synced.add(d.file);
          td.invoke('javaLspSync', { id: st.pid, op: 'open', file: d.file, text: d.text }).catch(() => {});
        }
        notice('Java LSP（jdt.ls）已就緒');
      }
      renderStatus();
      renderEnvSection();
    });

    td.on('javaLspDiagnostics', (e) => {
      if (!e || !e.file) return;
      if (Array.isArray(e.diagnostics) && e.diagnostics.length) L.diags.set(e.file, e.diagnostics);
      else L.diags.delete(e.file);
      redecorateFile(e.file);
      renderStatus();
      if (window.JavaUI) window.JavaUI.renderHead();
      if (!$('#rp-problems').hidden) {
        if (window.LspUI) window.LspUI.renderProblems();
        else renderProblems();
      }
    });

    const probBox = $('#rp-problems');
    if (probBox) {
      probBox.addEventListener('click', (e) => {
        const row = e.target.closest('.pb-row');
        if (!row) return;
        openFile(row.dataset.file, { line: Number(row.dataset.line) || 1, col: Number(row.dataset.col) || 1 }).catch(fail);
      });
    }

    td.on('javaLspDownloadProgress', (p) => {
      L.dl = p;
      renderStatus();
      renderEnvSection();
    });

    const stBtn = $('#stLsp');
    if (stBtn) stBtn.onclick = (e) => statusMenu(e);

    const bindBtn = (id, fn) => { const el = $(id); if (el) el.onclick = () => Promise.resolve(fn()).catch(fail); };
    bindBtn('#jeLspStart', () => start());
    bindBtn('#jeLspStop', () => stop());
    bindBtn('#jeLspClean', () => restart(true));
    bindBtn('#jeLspDownload', () => download());

    const comp = $('#lspComp');
    if (comp) {
      comp.addEventListener('mousedown', (e) => e.preventDefault());
      comp.addEventListener('click', (e) => {
        if (!L.comp.open) return;
        const b = e.target.closest('.lc');
        if (b) acceptCompletion(Number(b.dataset.i)).catch(fail);
      });
    }

    // 編輯器內輸入 '.' 自動觸發完成
    $('#stage').addEventListener('input', (e) => {
      if (e.target.tagName !== 'TEXTAREA') return;
      const t = codeTab();
      if (!isJavaFile(t) || !isReady()) return;
      if (e.data === '.') triggerCompletion(t, '.').catch(() => {});
      else if (e.data === '(' || e.data === ',') {
        closeCompletion();
        triggerSignatureHelp(t, e.data).catch(() => {});
      }
      else if (e.data === ')') closeSignature();
      else if (L.comp.open) {
        if (e.data && /^[\w$]$/.test(e.data)) triggerCompletion(t, '').catch(() => {});
        else closeCompletion();
      }
      if (L.hover.open) closeHover();
    });

    // 滑鼠懸停觸發 hover tooltip
    $('#stage').addEventListener('mousemove', (e) => {
      if (!isReady() || e.target.tagName !== 'TEXTAREA') { return; }
      const t = codeTab();
      if (!isJavaFile(t) || e.target !== t.view.ta) return;
      clearTimeout(L.hover.timer);
      L.hover.timer = setTimeout(() => {
        const p = posFromMouse(t.view, e.clientX, e.clientY);
        if (p) showHover(t, p, { x: e.clientX, y: e.clientY + 18 }).catch(() => {});
      }, 450);
    });
    $('#stage').addEventListener('mouseleave', () => { if (L.hover.open || L.hover.timer) closeHover(); });
    $('#stage').addEventListener('scroll', () => {
      if (L.hover.open || L.hover.timer) closeHover();
      if (L.comp.open) closeCompletion();
      if (L.sig.open) closeSignature();
    }, true);

    // Java 編輯區右鍵選單
    $('#stage').addEventListener('contextmenu', (e) => {
      if (e.target.tagName !== 'TEXTAREA') return;
      const t = codeTab();
      if (!isJavaFile(t) || e.target !== t.view.ta) return;
      const items = [];
      if (isReady()) {
        items.push(
          [`跳到定義${kl('definition')}`, () => definition(t, undefined, { x: e.clientX, y: e.clientY + 14 }).catch(fail)],
          [`跳到實作${kl('lspImplementation')}`, () => implementation(t, undefined, { x: e.clientX, y: e.clientY + 14 }).catch(fail)],
          [`跳到型別定義${kl('lspTypeDefinition')}`, () => typeDefinition(t, undefined, { x: e.clientX, y: e.clientY + 14 }).catch(fail)],
          [`尋找參考${kl('references')}`, () => references(t).catch(fail)],
          [`呼叫階層${kl('callHierarchy')}`, () => showCallHierarchy(t).catch(fail)],
          [`檢視型別說明${kl('lspHover')}`, () => showHover(t, null, { x: e.clientX, y: e.clientY + 14 }).catch(fail)],
          '-',
          [`重新命名符號${kl('lspRename')}`, () => rename(t).catch(fail)],
          [`快速修正…${kl('lspCodeAction')}`, () => codeActions(t, { x: e.clientX, y: e.clientY + 14 }).catch(fail)],
          [`整理 Import${kl('lspOrganizeImports')}`, () => organizeImports(t).catch(fail)],
          [`格式化文件${kl('lspFormat')}`, () => formatDocument(t).catch(fail)],
        );
      } else {
        items.push([L.state === 'starting' || L.state === 'importing' ? 'Java LSP 啟動中…' : '⚡ 啟動 Java LSP（jdt.ls）', () => start()]);
      }
      contextMenu(e, items);
    });
  }

  window.JavaLspUI = {
    isReady,
    isOpen: () => L.comp.open || L.hover.open || L.sig.open,
    closePopups: () => { closeCompletion(); closeHover(); closeSignature(); },
    refreshStatus,
    renderStatus,
    renderEnvSection,
    start,
    stop,
    restart,
    download,
    onProjectSwitch,
    onOpen,
    onChange,
    flushChange,
    onSave,
    onClose,
    decorate,
    definition,
    implementation,
    typeDefinition,
    references,
    workspaceSymbols,
    documentSymbols,
    showCallHierarchy,
    loadCallers,
    triggerCompletion,
    triggerSignatureHelp,
    showHover,
    formatDocument,
    rename,
    codeActions,
    organizeImports,
    problemCount,
    errorCount,
    allProblems,
    statusMenu,
    renderProblems,
    openProblems,
    jumpProblem,
    onKey,
    _state: L,
  };

  bind();
})();
