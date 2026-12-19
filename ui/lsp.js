'use strict';
/* global st, td, $, $$, esc, C, notice, fail, contextMenu, copyText, openFile, activeTab, codeTab, relOf, basename, dirname, isDirty, setting, srch, renderSearch, callsState, renderCalls, setSide, openDefinition, showDefPicker, caretPoint, applyEdit, applySpanEdit, textWidth, ask, banner, renderTabs, updateTab, updateStatusBar, refreshDir, keyLabel */
/**
 * 通用多語言 LSP 與檔案偵測自動安裝輔助介面：
 *   - 依專案與開啟的檔案自動猜測適用的 LSP（TS/JS、Vue、HTML、CSS、JSON、Python、Go、Java、Bash、YAML、Rust、C/C++）
 *   - 缺少時於狀態列與橫幅提示一鍵安裝（免權限隔離安裝於擴充資料目錄，可於設定開啟自動安裝）
 *   - 提供 #lspPanel 管理面板：檢視偵測理由、一鍵安裝全部建議、啟動／重啟／停止／移除／複製手動指令
 *   - 就緒後接管該語言的診斷、跳到定義／實作／型別定義、尋找參考、呼叫階層、自動完成、參數提示、Hover、重新命名、快速修正、格式化
 *   - Java 仍由既有 window.JavaLspUI 處理，兩者共用問題面板與狀態列 #stLsp 按鈕
 */
(() => {
  const M = {
    pid: null,
    detection: null, // lspDetect 回傳 { root, recommended, others, all, settings }
    byId: new Map(), // serverId -> server entry
    fileRecs: new Map(), // file -> recommendation { server, languageId, reason }
    diags: new Map(), // file -> diag[]
    synced: new Map(), // serverId -> Set<file>
    changeTimers: new Map(), // file -> timer
    progress: new Map(), // group|id -> { phase, message, percent }
    dismissed: {}, // serverId -> true（持久化於 storage）
    sessionDismissed: new Set(), // 此次工作階段略過的 serverId
    autoStartTried: new Set(), // `${pid}::${serverId}`
    autoInstallTried: new Set(), // `${serverId}`
    lastBannerFor: '',
    comp: { open: false, serverId: '', items: [], sel: 0, view: null, tab: null, line: 1, col: 1, prefixStart: 0, seq: 0 },
    hover: { timer: null, seq: 0, open: false },
    sig: { open: false, seq: 0 },
    detectSeq: 0,
  };

  const isJavaTab = (t) => !!(t && t.kind === 'file' && !t.unavailable && (t.lang === 'java' || t.jdtUri) && !t.decompiled);
  const isCodeFile = (t) => !!(t && t.kind === 'file' && !t.unavailable && t.file && !t.decompiled && !t.jdtUri);
  const kl = (id) => { const k = typeof keyLabel === 'function' ? keyLabel(id) : ''; return k ? `（${k}）` : ''; };
  const openFilePaths = () => st.tabs.filter((t) => t.kind === 'file' && t.file && !t.unavailable && !t.jdtUri).map((t) => t.file);

  function serverForTab(t = activeTab()) {
    if (!isCodeFile(t) || isJavaTab(t)) return null;
    const rec = M.fileRecs.get(t.file);
    if (rec && rec.server && rec.server.id && rec.server.id !== 'java') {
      return M.byId.get(rec.server.id) || rec.server;
    }
    return null;
  }

  function readyServerForTab(t = codeTab()) {
    const s = serverForTab(t);
    return s && s.state === 'ready' ? s : null;
  }

  function hasAnyReady() {
    for (const s of M.byId.values()) if (s.id !== 'java' && s.state === 'ready') return true;
    return false;
  }

  function openDocsForServer(serverId) {
    return st.tabs
      .filter((t) => isCodeFile(t) && relOf(t.file) !== null)
      .filter((t) => {
        const rec = M.fileRecs.get(t.file);
        return rec && rec.server && rec.server.id === serverId;
      })
      .map((t) => ({ file: t.file, text: t.view ? t.view.text : (t.savedText || '') }));
  }

  function sourceLabel(s) {
    if (!s || !s.installed) return '未安裝';
    const map = {
      setting: '自訂路徑',
      managed: '編輯器隔離安裝',
      project: '專案 node_modules',
      venv: '專案虛擬環境',
      vscode: 'VS Code 擴充',
      system: '系統／PATH',
    };
    return `${map[s.source] || s.source}${s.version ? ` · ${s.version}` : ''}`;
  }

  function stateLabel(s) {
    if (!s) return '未啟動';
    const prog = M.progress.get(s.id);
    if (prog && prog.phase !== 'done') {
      return prog.percent != null ? `安裝中 ${prog.percent}%` : (prog.message || '安裝中…');
    }
    if (s.installing) return '安裝中…';
    if (!s.installed) return s.missingPrerequisite ? `缺少 ${s.prerequisite}` : '未安裝';
    return {
      stopped: '已安裝（未啟動）',
      starting: s.message || '啟動中…',
      importing: s.message || '匯入專案中…',
      ready: '就緒',
      error: `錯誤：${s.error || s.message || '啟動失敗'}`,
    }[s.state] || s.state;
  }

  function setEntry(entry) {
    if (!entry || !entry.id) return;
    const prev = M.byId.get(entry.id) || {};
    M.byId.set(entry.id, { ...prev, ...entry });
  }

  /* ───────────── 偵測與狀態列 ───────────── */

  function syncDismissedFromInfo() {
    if (st.info && st.info.lspDismissed && typeof st.info.lspDismissed === 'object') {
      M.dismissed = { ...st.info.lspDismissed };
    }
  }

  async function detect(quiet = true) {
    if (!st.pid) {
      M.detection = null;
      M.byId.clear();
      renderStatus();
      renderPanel();
      return null;
    }
    const seq = ++M.detectSeq;
    try {
      const res = await td.invoke('lspDetect', { id: st.pid });
      if (seq !== M.detectSeq) return null;
      M.detection = res;
      M.byId.clear();
      for (const s of (res && res.all) || []) M.byId.set(s.id, s);
      // 同步 fileRecs 裡對應的 server 狀態
      for (const [f, rec] of M.fileRecs) {
        if (rec && rec.server && M.byId.has(rec.server.id)) rec.server = M.byId.get(rec.server.id);
      }
      renderStatus();
      renderPanel();
      if (window.JavaUI) window.JavaUI.renderHead();
      if (!quiet) {
        const missing = ((res && res.recommended) || []).filter((s) => !s.installed && s.primary).length;
        notice(missing ? `偵測到 ${res.recommended.length} 種語言，其中 ${missing} 個建議安裝 LSP` : '專案語言伺服器偵測完成');
      }
      return res;
    } catch (err) {
      if (!quiet) fail(err);
      return null;
    }
  }

  function renderStatus() {
    const btn = $('#stLsp');
    if (!btn) return;
    const t = activeTab();
    if (!st.pid) { btn.hidden = true; return; }
    // Java 分頁由 JavaLspUI 主導顯示
    if (isJavaTab(t)) {
      if (window.JavaLspUI) window.JavaLspUI.renderStatus();
      return;
    }
    const s = serverForTab(t);
    const prog = s ? M.progress.get(s.id) : null;
    const curDiags = t && t.file ? (M.diags.get(t.file) || []) : [];
    const errs = curDiags.filter((d) => d.severity === 'error').length;
    const warns = curDiags.filter((d) => d.severity === 'warning').length;
    const countTxt = (errs || warns) ? ` ${errs ? `✖${errs}` : ''}${warns ? ` ⚠${warns}` : ''}` : '';

    btn.classList.remove('ready', 'busy', 'err', 'suggest');
    if (!s) {
      // 顯示是否有建議安裝的其他語言，或保持隱藏
      const anyMissing = [...M.byId.values()].some((x) => x.detected && x.primary && !x.installed);
      const anyReady = hasAnyReady();
      if (!anyMissing && !anyReady) {
        // 若 Java LSP 在執行中，交回給 JavaLspUI 顯示
        if (window.JavaLspUI && ['starting', 'importing', 'ready', 'error'].includes(window.JavaLspUI._state.state)) {
          window.JavaLspUI.renderStatus();
          return;
        }
        btn.hidden = true;
        return;
      }
      btn.hidden = false;
      if (anyReady) {
        btn.classList.add('ready');
        btn.textContent = '⚡ LSP';
        btn.title = '點一下管理語言伺服器與安裝輔助';
      } else {
        btn.classList.add('suggest');
        btn.textContent = '⚡ LSP 建議';
        btn.title = '偵測到專案有尚未安裝的語言伺服器，點一下開啟管理面板';
      }
      return;
    }

    btn.hidden = false;
    if (prog && prog.phase !== 'done') {
      btn.classList.add('busy');
      btn.textContent = `⚡ 安裝 ${s.shortLabel}${prog.percent != null ? ` ${prog.percent}%` : '…'}`;
      btn.title = prog.message || `正在安裝 ${s.name} LSP`;
    } else if (!s.installed) {
      btn.classList.add('suggest');
      btn.textContent = `⚡ 安裝 ${s.shortLabel} LSP`;
      btn.title = s.missingPrerequisite
        ? `${s.name} LSP 未安裝（需先安裝 ${s.prerequisite}），點一下檢視安裝說明`
        : `偵測到 ${s.name}，尚未安裝 LSP（點一下一鍵安裝或管理）`;
    } else if (s.state === 'ready') {
      btn.classList.add('ready');
      btn.textContent = `⚡ ${s.shortLabel}${countTxt}`;
      btn.title = `${s.name} LSP 就緒（${sourceLabel(s)}）${errs || warns ? `｜錯誤 ${errs}、警告 ${warns}` : ''}`;
    } else if (s.state === 'starting') {
      btn.classList.add('busy');
      btn.textContent = `⚡ ${s.shortLabel} 啟動中…`;
      btn.title = s.message || `正在啟動 ${s.name} LSP`;
    } else if (s.state === 'error') {
      btn.classList.add('err');
      btn.textContent = `⚡ ${s.shortLabel} 錯誤`;
      btn.title = s.error || s.message || `${s.name} LSP 發生錯誤`;
    } else {
      btn.textContent = `⚡ ${s.shortLabel}`;
      btn.title = `${s.name} LSP 已安裝（未啟動），點一下啟動或管理`;
    }
  }

  function statusMenu(e) {
    const t = activeTab();
    if (isJavaTab(t) && window.JavaLspUI) {
      window.JavaLspUI.statusMenu(e);
      return;
    }
    const s = serverForTab(t);
    const items = [];
    if (s) {
      if (!s.installed) {
        if (!s.missingPrerequisite) items.push([`⬇ 一鍵安裝 ${s.name} LSP`, () => install(s.id, { autoStart: true })]);
        if (s.manualCommands && s.manualCommands.length) {
          items.push([`複製安裝指令：${s.manualCommands[0]}`, () => copyText(s.manualCommands[0]).then(() => notice('已複製安裝指令'))]);
        }
      } else if (s.state === 'ready' || s.state === 'starting') {
        items.push([`⟳ 重新啟動 ${s.shortLabel} LSP`, () => restart(s.id)]);
        items.push([`■ 停止 ${s.shortLabel} LSP`, () => stop(s.id)]);
      } else {
        items.push([`▶ 啟動 ${s.name} LSP`, () => start(s.id)]);
      }
      if (s.state === 'ready') {
        items.push('-', [`問題清單…${kl('lspProblems')}`, () => openProblems()]);
        items.push([`格式化文件${kl('lspFormat')}`, () => formatDocument(t)]);
        items.push([`整理 Import${kl('lspOrganizeImports')}`, () => organizeImports(t)]);
        items.push([`快速修正…${kl('lspCodeAction')}`, () => codeActions(t)]);
      }
      items.push('-');
    }
    items.push(['管理所有 LSP 與自動安裝輔助…', () => openPanel()]);
    items.push(['重新掃描專案語言', () => detect(false)]);
    contextMenu(e, items);
  }

  /* ───────────── 自動建議、安裝與啟停 ───────────── */

  function maybeSuggestInstall(server, reason) {
    if (!server || server.installed || server.id === 'java') return;
    if (setting('lspAutoSuggest', true) === false) return;
    if (M.dismissed[server.id] || M.sessionDismissed.has(server.id)) return;
    const bannerKey = `${st.pid}::${server.id}`;
    if (M.lastBannerFor === bannerKey) return;
    M.lastBannerFor = bannerKey;

    if (server.missingPrerequisite) {
      const cmd = (server.manualCommands && server.manualCommands[0]) || '';
      banner(`偵測到 ${server.name}（${reason}），安裝 LSP 需要 ${server.prerequisite}。`, [
        ...(cmd ? [['複製指令', () => copyText(cmd).then(() => notice(`已複製：${cmd}`))]] : []),
        ['管理 LSP…', () => openPanel()],
        ['略過', () => M.sessionDismissed.add(server.id)],
        ['不再提示', () => dismiss(server.id, true)],
      ]);
      return;
    }

    banner(`偵測到 ${server.name}（${reason}），尚未安裝對應的 LSP 語言伺服器。`, [
      ['一鍵安裝', () => install(server.id, { autoStart: true }).catch(fail), 'primary'],
      ['管理所有 LSP…', () => openPanel()],
      ['略過', () => M.sessionDismissed.add(server.id)],
      ['不再提示', () => dismiss(server.id, true)],
    ]);
  }

  async function dismiss(serverId, value = true) {
    const map = await td.invoke('lspDismiss', { serverId, value });
    M.dismissed = map || {};
    if (st.info) st.info.lspDismissed = M.dismissed;
    if (value) notice('已設為不再提示此語言伺服器（仍可隨時從管理面板安裝）');
  }

  async function start(serverId) {
    if (!st.pid) return;
    if (serverId === 'java' && window.JavaLspUI) { await window.JavaLspUI.start(); return; }
    const s = M.byId.get(serverId);
    if (s) setEntry({ id: serverId, state: 'starting', message: `正在啟動 ${s.name} LSP…`, error: '' });
    renderStatus();
    renderPanel();
    try {
      const entry = await td.invoke('lspStart', { id: st.pid, serverId, openDocs: openDocsForServer(serverId) });
      setEntry(entry);
      const set = M.synced.get(serverId) || new Set();
      for (const d of openDocsForServer(serverId)) set.add(d.file);
      M.synced.set(serverId, set);
    } catch (err) {
      setEntry({ id: serverId, state: 'error', error: err.message || String(err) });
      fail(err);
    }
    renderStatus();
    renderPanel();
    if (window.JavaUI) window.JavaUI.renderHead();
  }

  async function stop(serverId) {
    if (!st.pid) return;
    if (serverId === 'java' && window.JavaLspUI) { await window.JavaLspUI.stop(); return; }
    await td.invoke('lspStop', { id: st.pid, serverId });
    setEntry({ id: serverId, state: 'stopped', message: '', error: '' });
    M.synced.delete(serverId);
    for (const [f, list] of [...M.diags]) {
      const next = list.filter((d) => d.serverId !== serverId);
      if (next.length) M.diags.set(f, next);
      else M.diags.delete(f);
    }
    redecorateAll();
    renderStatus();
    renderPanel();
    if (window.JavaUI) window.JavaUI.renderHead();
    const s = M.byId.get(serverId);
    notice(`已停止 ${s ? s.name : serverId} LSP`);
  }

  async function restart(serverId) {
    if (!st.pid) return;
    if (serverId === 'java' && window.JavaLspUI) { await window.JavaLspUI.restart(false); return; }
    M.synced.delete(serverId);
    try {
      const entry = await td.invoke('lspRestart', { id: st.pid, serverId, openDocs: openDocsForServer(serverId) });
      setEntry(entry);
      const set = new Set();
      for (const d of openDocsForServer(serverId)) set.add(d.file);
      M.synced.set(serverId, set);
      notice(`已重新啟動 ${entry.name} LSP`);
    } catch (err) {
      setEntry({ id: serverId, state: 'error', error: err.message || String(err) });
      fail(err);
    }
    renderStatus();
    renderPanel();
  }

  async function install(serverId, { autoStart = true } = {}) {
    const s = M.byId.get(serverId);
    M.progress.set(serverId, { phase: 'installing', message: `準備安裝 ${s ? s.name : serverId}…`, percent: null });
    renderStatus();
    renderPanel();
    try {
      const res = await td.invoke('lspInstall', { id: st.pid || undefined, serverId });
      if (res && res.detection) {
        M.detection = res.detection;
        M.byId.clear();
        for (const item of res.detection.all || []) M.byId.set(item.id, item);
        for (const rec of M.fileRecs.values()) {
          if (rec && rec.server && M.byId.has(rec.server.id)) rec.server = M.byId.get(rec.server.id);
        }
      }
      M.progress.delete(serverId);
      const latest = M.byId.get(serverId);
      notice(`已安裝 ${latest ? latest.name : serverId} LSP`);
      if (autoStart && st.pid && serverId !== 'java') {
        await start(serverId);
      } else if (serverId === 'java' && window.JavaLspUI) {
        await window.JavaLspUI.refreshStatus();
      }
    } catch (err) {
      M.progress.delete(serverId);
      fail(err);
    }
    renderStatus();
    renderPanel();
  }

  async function installAllRecommended() {
    const targets = ((M.detection && M.detection.recommended) || [])
      .filter((s) => s.primary && !s.installed && !s.missingPrerequisite);
    if (!targets.length) { notice('沒有需要自動安裝的建議 LSP'); return; }
    // 依 group 去重，避免重複安裝 vscode-langservers-extracted
    const doneIds = new Set();
    for (const s of targets) {
      if (doneIds.has(s.id)) continue;
      await install(s.id, { autoStart: s.id !== 'java' });
      doneIds.add(s.id);
    }
    await detect(true);
    notice('已完成建議 LSP 的安裝');
  }

  async function uninstall(serverId) {
    const s = M.byId.get(serverId);
    try {
      const res = await td.invoke('lspUninstall', { id: st.pid || undefined, serverId });
      if (res && res.detection) {
        M.detection = res.detection;
        M.byId.clear();
        for (const item of res.detection.all || []) M.byId.set(item.id, item);
      }
      notice(`已移除擴充管理的 ${s ? s.name : serverId} LSP`);
    } catch (err) {
      fail(err);
    }
    renderStatus();
    renderPanel();
  }

  /* ───────────── 管理面板 #lspPanel ───────────── */

  function renderServerRow(s) {
    const prog = M.progress.get(s.id);
    const busy = !!(prog && prog.phase !== 'done') || s.installing;
    const confBadge = s.detected
      ? `<span class="lsp-conf ${esc(s.confidence || 'low')}">${s.confidence === 'high' ? '高度推薦' : s.confidence === 'medium' ? '建議' : '選用'}</span>`
      : '';
    const stateCls = s.state === 'ready' ? 'ok' : s.state === 'error' ? 'err' : busy || s.state === 'starting' ? 'busy' : '';
    const manual = (s.manualCommands && s.manualCommands[0]) || '';
    const acts = [];
    if (!s.installed) {
      if (!s.missingPrerequisite) {
        acts.push(`<button type="button" class="sm primary" data-lsp-act="install" data-id="${esc(s.id)}"${busy ? ' disabled' : ''}>${busy ? '安裝中…' : '一鍵安裝'}</button>`);
      }
      if (manual) {
        acts.push(`<button type="button" class="sm secondary" data-lsp-act="copy" data-cmd="${esc(manual)}" title="${esc(manual)}">複製指令</button>`);
      }
    } else {
      if (s.state === 'ready' || s.state === 'starting' || s.state === 'importing') {
        acts.push(`<button type="button" class="sm secondary" data-lsp-act="restart" data-id="${esc(s.id)}">重啟</button>`);
        acts.push(`<button type="button" class="sm secondary" data-lsp-act="stop" data-id="${esc(s.id)}">停止</button>`);
      } else {
        acts.push(`<button type="button" class="sm secondary" data-lsp-act="start" data-id="${esc(s.id)}">啟動</button>`);
      }
      if (s.source === 'managed') {
        acts.push(`<button type="button" class="sm secondary" data-lsp-act="uninstall" data-id="${esc(s.id)}" title="僅移除擴充隔離目錄內的檔案">移除</button>`);
      }
    }
    const progHtml = busy
      ? `<div class="lsp-prog"><div style="width:${prog && prog.percent != null ? prog.percent : 35}%"></div></div>`
      : '';
    const meta = [];
    if (s.reason) meta.push(esc(s.reason));
    meta.push(`來源：${esc(sourceLabel(s))}`);
    if (s.missingPrerequisite && !s.installed) meta.push(`需要：${esc(s.prerequisite)}`);
    return (
      `<div class="lsp-row" data-id="${esc(s.id)}">`
      + `<div class="lsp-main">`
      + `<div class="lsp-title"><b>${esc(s.name)}</b>${confBadge}<span class="lsp-st ${stateCls}">${esc(stateLabel(s))}</span></div>`
      + `<div class="lsp-meta">${meta.join(' ｜ ')}</div>`
      + `${progHtml}`
      + `${manual && !s.installed ? `<div class="lsp-cmd">手動安裝：<code>${esc(manual)}</code></div>` : ''}`
      + `</div>`
      + `<div class="lsp-acts">${acts.join('')}</div>`
      + `</div>`
    );
  }

  function renderPanel() {
    const panel = $('#lspPanel');
    if (!panel || panel.hidden) return;
    const body = $('#lspBody');
    if (!body) return;
    if (!M.detection) {
      body.innerHTML = '<div class="lsp-empty">尚未偵測專案語言，請點「重新掃描專案」</div>';
      return;
    }
    const rec = M.detection.recommended || [];
    const others = M.detection.others || [];
    const missingCount = rec.filter((s) => s.primary && !s.installed && !s.missingPrerequisite).length;
    const installAllBtn = $('#lspInstallAll');
    if (installAllBtn) {
      installAllBtn.disabled = missingCount === 0;
      installAllBtn.textContent = missingCount ? `一鍵安裝建議 (${missingCount})` : '建議皆已安裝';
    }
    const parts = [];
    parts.push('<div class="lsp-sec">本專案偵測到的語言與建議</div>');
    if (rec.length) {
      parts.push(rec.map(renderServerRow).join(''));
    } else {
      parts.push('<div class="lsp-empty">未在此專案偵測到支援的程式碼檔案，你仍可在下方手動安裝常見語言伺服器。</div>');
    }
    parts.push('<div class="lsp-sec">其他支援的常見語言</div>');
    parts.push(others.map(renderServerRow).join(''));
    body.innerHTML = parts.join('');
  }

  async function openPanel() {
    const panel = $('#lspPanel');
    if (!panel) return;
    panel.hidden = false;
    renderPanel();
    await detect(true);
    renderPanel();
  }

  function closePanel() {
    const panel = $('#lspPanel');
    if (panel) panel.hidden = true;
  }

  /* ───────────── 文件同步與生命週期 ───────────── */

  function onProjectSwitch(pid) {
    if (M.pid === pid) return;
    M.pid = pid;
    M.detection = null;
    M.byId.clear();
    M.fileRecs.clear();
    M.diags.clear();
    M.synced.clear();
    M.lastBannerFor = '';
    for (const timer of M.changeTimers.values()) clearTimeout(timer);
    M.changeTimers.clear();
    closeCompletion();
    closeHover();
    closeSignature();
    if (pid) {
      syncDismissedFromInfo();
      detect(true).catch(() => {});
    } else {
      renderStatus();
    }
  }

  async function onOpen(tab) {
    if (!isCodeFile(tab) || isJavaTab(tab) || !st.pid || relOf(tab.file) === null) {
      renderStatus();
      return;
    }
    const text = tab.view ? tab.view.text : (tab.savedText || '');
    let rec;
    try {
      rec = await td.invoke('lspForFile', { id: st.pid, file: tab.file, text });
    } catch {
      renderStatus();
      return;
    }
    if (!rec || !rec.server || rec.server.id === 'java') {
      renderStatus();
      return;
    }
    M.fileRecs.set(tab.file, rec);
    setEntry(rec.server);
    const server = M.byId.get(rec.server.id) || rec.server;
    renderStatus();

    if (!server.installed) {
      if (setting('lspAutoInstall', false) && !server.missingPrerequisite && !M.autoInstallTried.has(server.id)) {
        M.autoInstallTried.add(server.id);
        install(server.id, { autoStart: true }).catch(() => {});
      } else {
        maybeSuggestInstall(server, rec.reason);
      }
      return;
    }

    const startKey = `${st.pid}::${server.id}`;
    if (server.state === 'stopped' && setting('lspAutoStart', true) !== false && !M.autoStartTried.has(startKey)) {
      M.autoStartTried.add(startKey);
      start(server.id).catch(() => {});
      return;
    }

    if (server.state === 'ready' || server.state === 'starting') {
      const set = M.synced.get(server.id) || new Set();
      if (!set.has(tab.file)) {
        set.add(tab.file);
        M.synced.set(server.id, set);
        td.invoke('lspSync', { id: st.pid, serverId: server.id, op: 'open', file: tab.file, text }).catch(() => {});
      }
    }
  }

  function onActivate(tab) {
    renderStatus();
    if (!isCodeFile(tab) || isJavaTab(tab) || !st.pid || relOf(tab.file) === null) return;
    if (!M.fileRecs.has(tab.file)) {
      onOpen(tab).catch(() => {});
    } else {
      const rec = M.fileRecs.get(tab.file);
      const s = rec && rec.server ? (M.byId.get(rec.server.id) || rec.server) : null;
      if (s && !s.installed && s.primary) maybeSuggestInstall(s, rec.reason);
    }
  }

  function onChange(tab) {
    const s = serverForTab(tab);
    if (!s || !st.pid || !['starting', 'ready'].includes(s.state) || relOf(tab.file) === null) return;
    const set = M.synced.get(s.id) || new Set();
    if (!set.has(tab.file)) { onOpen(tab).catch(() => {}); return; }
    clearTimeout(M.changeTimers.get(tab.file));
    const timer = setTimeout(() => {
      M.changeTimers.delete(tab.file);
      flushChange(tab).catch(() => {});
    }, 200);
    M.changeTimers.set(tab.file, timer);
  }

  async function flushChange(tab) {
    const s = serverForTab(tab);
    if (!s || !st.pid || !['starting', 'ready'].includes(s.state)) return;
    const timer = M.changeTimers.get(tab.file);
    if (timer) { clearTimeout(timer); M.changeTimers.delete(tab.file); }
    const text = tab.view ? tab.view.text : '';
    const set = M.synced.get(s.id) || new Set();
    const op = set.has(tab.file) ? 'change' : 'open';
    set.add(tab.file);
    M.synced.set(s.id, set);
    await td.invoke('lspSync', { id: st.pid, serverId: s.id, op, file: tab.file, text }).catch(() => {});
  }

  function onSave(tab) {
    const s = serverForTab(tab);
    if (!s || !st.pid || !['starting', 'ready'].includes(s.state)) return;
    clearTimeout(M.changeTimers.get(tab.file));
    M.changeTimers.delete(tab.file);
    td.invoke('lspSync', { id: st.pid, serverId: s.id, op: 'save', file: tab.file, text: tab.view ? tab.view.text : '' }).catch(() => {});
  }

  function onClose(tab) {
    if (!isCodeFile(tab) || !st.pid) return;
    clearTimeout(M.changeTimers.get(tab.file));
    M.changeTimers.delete(tab.file);
    const rec = M.fileRecs.get(tab.file);
    M.fileRecs.delete(tab.file);
    const sid = rec && rec.server && rec.server.id;
    if (!sid || sid === 'java') return;
    const set = M.synced.get(sid);
    if (set && set.delete(tab.file)) {
      td.invoke('lspSync', { id: st.pid, serverId: sid, op: 'close', file: tab.file }).catch(() => {});
    }
  }

  /* ───────────── 診斷標示與問題面板 ───────────── */

  function decorate(view) {
    const t = view.tab;
    if (!isCodeFile(t) || isJavaTab(t) || view.large) return;
    for (const r of $$('.l.lsp-err, .l.lsp-warn', view.pre)) r.classList.remove('lsp-err', 'lsp-warn');
    for (const g of $$('.gm.lsp-d', view.pre)) g.remove();
    const list = M.diags.get(t.file);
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

  const SEV_ORDER = { error: 0, warning: 1, info: 2, hint: 3 };

  function ownProblems() {
    const out = [];
    for (const [file, list] of M.diags) {
      for (const d of list) out.push({ file, rel: relOf(file) || basename(file), ...d });
    }
    return out;
  }

  function combinedProblems() {
    const javaList = (window.JavaLspUI && typeof window.JavaLspUI.allProblems === 'function')
      ? window.JavaLspUI.allProblems()
      : [];
    const list = [...javaList, ...ownProblems()];
    list.sort((a, b) => ((SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9)) || a.rel.localeCompare(b.rel) || a.line - b.line || a.col - b.col);
    return list;
  }

  const problemCount = () => {
    let n = 0;
    for (const list of M.diags.values()) n += list.length;
    return n;
  };

  const errorCount = () => {
    let n = 0;
    for (const list of M.diags.values()) for (const d of list) if (d.severity === 'error') n++;
    return n;
  };

  function renderProblems() {
    const box = $('#rp-problems');
    if (!box) return;
    const list = combinedProblems();
    if (!list.length) {
      const anyReady = hasAnyReady() || (window.JavaLspUI && window.JavaLspUI.isReady());
      box.innerHTML = `<div class="rp-empty">${anyReady ? '沒有錯誤或警告 ✔' : '啟動 LSP 語言伺服器後會即時列出錯誤與警告'}</div>`;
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
        + `<span class="pb-loc">${p.source ? `[${esc(p.source)}] ` : ''}${p.line}:${p.col}</span></div>`
      )).join('')
      + '</div>'
    )).join('');
  }

  function openProblems() {
    if (window.JavaUI) window.JavaUI.selectView('problems');
  }

  async function jumpProblem(dir = 1) {
    const list = combinedProblems();
    if (!list.length) { notice('沒有錯誤或警告'); return; }
    const t = codeTab();
    const curFile = t && t.file;
    const curPos = t && t.view ? C.cursorInfo(t.view.ta.value, t.view.ta.selectionStart) : { line: 0, col: 0 };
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

  /* ───────────── 座標與浮動視窗 ───────────── */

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

  /* ───────────── 語言功能 ───────────── */

  function cursorPos(view, pos) {
    return C.cursorInfo(view.ta.value, pos === undefined ? view.ta.selectionStart : pos);
  }

  async function openLocation(loc) {
    if (loc.file) {
      await openDefinition({ file: loc.file, rel: loc.rel || loc.file, name: '', line: loc.line, col: loc.col });
    }
  }

  async function definition(t, pos, at) {
    const s = readyServerForTab(t);
    if (!s) return false;
    await flushChange(t);
    const { line, col } = cursorPos(t.view, pos);
    let r;
    try { r = await td.invoke('lspDefinition', { id: st.pid, serverId: s.id, file: t.file, line, col }); } catch { return false; }
    const items = (r && Array.isArray(r.items) ? r.items : []).filter((x) => x.file);
    if (!items.length) return false;
    if (items.length === 1) { await openLocation(items[0]); return true; }
    showDefPicker('定義', items.map((x) => ({ ...x, kind: '定義', name: x.name || '', text: x.text || '', openFn: () => openLocation(x) })), at || caretPoint(t));
    return true;
  }

  async function implementation(t = codeTab(), pos = undefined, at = null) {
    if (isJavaTab(t) && window.JavaLspUI) return window.JavaLspUI.implementation(t, pos, at);
    const s = readyServerForTab(t);
    if (!s) { notice('此檔案的 LSP 尚未就緒'); return false; }
    await flushChange(t);
    const { line, col } = cursorPos(t.view, pos);
    const r = await td.invoke('lspImplementation', { id: st.pid, serverId: s.id, file: t.file, line, col });
    const items = (r && Array.isArray(r.items) ? r.items : []).filter((x) => x.file);
    if (!items.length) { notice('找不到實作'); return false; }
    if (items.length === 1) { await openLocation(items[0]); return true; }
    showDefPicker('實作', items.map((x) => ({ ...x, kind: '實作', name: x.name || '', text: x.text || '', openFn: () => openLocation(x) })), at || caretPoint(t));
    return true;
  }

  async function typeDefinition(t = codeTab(), pos = undefined, at = null) {
    if (isJavaTab(t) && window.JavaLspUI) return window.JavaLspUI.typeDefinition(t, pos, at);
    const s = readyServerForTab(t);
    if (!s) { notice('此檔案的 LSP 尚未就緒'); return false; }
    await flushChange(t);
    const { line, col } = cursorPos(t.view, pos);
    const r = await td.invoke('lspTypeDefinition', { id: st.pid, serverId: s.id, file: t.file, line, col });
    const items = (r && Array.isArray(r.items) ? r.items : []).filter((x) => x.file);
    if (!items.length) { notice('找不到型別定義'); return false; }
    if (items.length === 1) { await openLocation(items[0]); return true; }
    showDefPicker('型別定義', items.map((x) => ({ ...x, kind: '型別', name: x.name || '', text: x.text || '', openFn: () => openLocation(x) })), at || caretPoint(t));
    return true;
  }

  async function references(t = codeTab()) {
    const s = readyServerForTab(t);
    if (!s) return false;
    await flushChange(t);
    const w = C.wordAt(t.view.ta.value, t.view.ta.selectionStart, t.lang);
    const { line, col } = cursorPos(t.view);
    const r = await td.invoke('lspReferences', { id: st.pid, serverId: s.id, file: t.file, line, col, includeDeclaration: false });
    const items = (r && Array.isArray(r.items) ? r.items : []).filter((x) => x.file);
    const byFile = new Map();
    for (const loc of items) {
      if (!byFile.has(loc.file)) byFile.set(loc.file, { file: loc.file, rel: loc.rel || basename(loc.file), readOnly: false, matches: [] });
      const raw = loc.lineText || loc.text || '';
      const targetName = w ? w.name : '';
      const idx = Math.max(0, loc.col - 1);
      const len = targetName && raw.slice(idx, idx + targetName.length) === targetName ? targetName.length : Math.max(1, (loc.endCol || loc.col + 1) - loc.col);
      byFile.get(loc.file).matches.push({
        line: loc.line, col: loc.col, start: 0, end: 0,
        text: raw.slice(idx, idx + len) || targetName,
        before: raw.slice(0, idx), after: raw.slice(idx + len),
        cut: false, multi: false, off: false,
      });
    }
    srch.query = { query: w ? w.name : '', regex: false, word: true, caseSens: true };
    srch.running = false;
    srch.result = { files: [...byFile.values()], total: items.length, truncated: false, lsp: true };
    setSide('search');
    renderSearch();
    notice(`${s.shortLabel} LSP 找到 ${items.length} 處參考（${byFile.size} 個檔案）`);
    return true;
  }

  async function workspaceSymbols(query) {
    if (!hasAnyReady() || !query) return [];
    const r = await td.invoke('lspWorkspaceSymbols', { id: st.pid, query });
    return ((r && r.items) || []).map((x) => ({
      ...x, kind: x.kind || '符號', owner: x.owner || '', text: x.text || '', openFn: () => openLocation(x),
    }));
  }

  async function documentSymbols(t = codeTab(), q = '') {
    const s = readyServerForTab(t);
    if (!s) return [];
    await flushChange(t);
    const r = await td.invoke('lspDocumentSymbols', { id: st.pid, serverId: s.id, file: t.file });
    const items = ((r && r.items) || []).map((x) => ({
      ...x, kind: x.kind || '符號', owner: x.owner || '', text: x.text || '', openFn: () => openLocation(x),
    }));
    if (!q) return items;
    const pq = C.parseSymbolQuery(q);
    return items.map((x) => ({ ...x, score: C.symbolScore(x, pq) })).filter((x) => x.score >= 0).sort((a, b) => b.score - a.score || a.line - b.line);
  }

  async function showCallHierarchy(t = codeTab()) {
    const s = readyServerForTab(t);
    if (!s) return false;
    await flushChange(t);
    const { line, col } = cursorPos(t.view);
    const r = await td.invoke('lspCallHierarchy', { id: st.pid, serverId: s.id, op: 'prepare', file: t.file, line, col });
    const items = r && Array.isArray(r.items) ? r.items : [];
    if (!items.length) return false;
    const item = items[0];
    callsState.root = {
      name: item.name, owner: item.detail || '', kind: item.kind,
      file: item.file, rel: item.rel, line: item.line, col: item.col,
      children: null, open: true, depth: 0, calls: [],
      lsp: true, serverId: s.id, dir: 'incoming', lspItem: item.raw,
    };
    setSide('calls');
    await loadCallers(callsState.root);
    return true;
  }

  async function loadCallers(node) {
    if (!node || !node.lsp || !node.serverId || !node.lspItem) return;
    node.loading = true;
    renderCalls();
    const seq = callsState.seq;
    const t0 = Date.now();
    const dir = (callsState.root && callsState.root.dir) || 'incoming';
    try {
      const r = await td.invoke('lspCallHierarchy', { id: st.pid, serverId: node.serverId, op: dir, item: node.lspItem });
      if (seq !== callsState.seq) return;
      const ancestors = [];
      for (let p = node; p; p = p.parent) ancestors.push(`${p.owner}.${p.name}`);
      node.children = (r.items || []).map((entry) => {
        const target = dir === 'outgoing' ? entry.to : entry.from;
        const key = `${target.detail || ''}.${target.name}`;
        const calls = (entry.fromRanges || []).map((rg) => ({ line: rg.line, col: rg.col, text: target.text || '' }));
        return {
          parent: node, depth: node.depth + 1, likely: true,
          rel: target.rel || target.name, file: target.file,
          calls: calls.length ? calls : [{ line: target.line, col: target.col, text: target.text || '' }],
          name: target.name, owner: target.detail || '', kind: target.kind,
          line: target.line, col: target.col, top: false,
          recursive: ancestors.includes(key), children: null, open: false,
          lsp: true, serverId: node.serverId, lspItem: target.raw,
        };
      });
      node.stats = { scanned: node.children.length, files: node.children.length, ms: Date.now() - t0 };
    } catch (err) {
      node.error = err.message || String(err);
    }
    node.loading = false;
    renderCalls();
  }

  async function triggerCompletion(t = codeTab(), triggerCharacter = '') {
    if (isJavaTab(t) && window.JavaLspUI) { await window.JavaLspUI.triggerCompletion(t, triggerCharacter); return; }
    const s = readyServerForTab(t);
    if (!s || t.view.ta.readOnly) return;
    await flushChange(t);
    const view = t.view;
    const pos = view.ta.selectionStart;
    const { line, col } = C.cursorInfo(view.ta.value, pos);
    const w = C.wordAt(view.ta.value, pos, t.lang);
    const prefixStart = w && w.end >= pos ? w.start : pos;
    const seq = ++M.comp.seq;
    let r;
    try {
      r = await td.invoke('lspCompletion', { id: st.pid, serverId: s.id, file: t.file, line, col, triggerCharacter });
    } catch { return; }
    if (seq !== M.comp.seq) return;
    const items = r && Array.isArray(r.items) ? r.items : [];
    if (!items.length) { closeCompletion(); return; }
    M.comp = { open: true, serverId: s.id, items, sel: 0, view, tab: t, line, col, prefixStart, seq };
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
    box.innerHTML = M.comp.items.map((it, i) => (
      `<button class="item lc${i === M.comp.sel ? ' on' : ''}" data-i="${i}" title="${esc(it.detail || it.label)}">`
      + `<span class="kd">${esc(it.kind || '')}</span>`
      + `<span class="nm">${esc(it.label)}</span>`
      + `${it.detail ? `<span class="dt">${esc(it.detail)}</span>` : ''}</button>`
    )).join('');
    const on = $('.lc.on', box);
    if (on) on.scrollIntoView({ block: 'nearest' });
  }

  function closeCompletion() {
    if (!M.comp.open) return;
    const box = $('#lspComp');
    if (box) box.hidden = true;
    M.comp.open = false;
    M.comp.seq++;
  }

  async function acceptCompletion(index = M.comp.sel) {
    const item = M.comp.items[index];
    const { view, tab, serverId, prefixStart } = M.comp;
    closeCompletion();
    if (!item || !view || !tab) return;
    let resolved = item;
    if (item.raw && (!item.additionalTextEdits || !item.additionalTextEdits.length)) {
      try { resolved = await td.invoke('lspCompletionResolve', { id: st.pid, serverId, item: item.raw }); } catch { /* 使用原本項目 */ }
    }
    const text = view.ta.value;
    let from = prefixStart;
    let to = view.ta.selectionEnd;
    if (resolved.textEdit) {
      from = C.lineStart(text, resolved.textEdit.line) + resolved.textEdit.col - 1;
      to = C.lineStart(text, resolved.textEdit.endLine) + resolved.textEdit.endCol - 1;
    }
    const insert = resolved.insertText || resolved.label;
    const caret = from + (typeof resolved.cursorOffset === 'number' ? resolved.cursorOffset : insert.length);
    applyEdit(view, { from, to, insert, selStart: caret, selEnd: caret });
    if (resolved.additionalTextEdits && resolved.additionalTextEdits.length) {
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

  function onKey(e) {
    if (M.sig.open && e.key === 'Escape' && !M.comp.open) {
      e.preventDefault(); e.stopPropagation(); closeSignature(); return true;
    }
    if (!M.comp.open) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = M.comp.items.length;
      M.comp.sel = (M.comp.sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
      renderCompletion();
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      acceptCompletion(M.comp.sel).catch(fail);
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation(); closeCompletion(); closeSignature(); return true;
    }
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
      closeCompletion();
    }
    return false;
  }

  async function showHover(t = codeTab(), pos = null, at = null) {
    if (isJavaTab(t) && window.JavaLspUI) { await window.JavaLspUI.showHover(t, pos, at); return; }
    const s = readyServerForTab(t);
    if (!s) return;
    await flushChange(t);
    const pt = pos || cursorPos(t.view);
    const seq = ++M.hover.seq;
    const diagsHere = (M.diags.get(t.file) || []).filter((d) => d.line === pt.line);
    let hv = null;
    try { hv = await td.invoke('lspHover', { id: st.pid, serverId: s.id, file: t.file, line: pt.line, col: pt.col }); } catch { hv = null; }
    if (seq !== M.hover.seq) return;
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
    M.hover.open = true;
    const coords = at || caretCoords(t.view);
    const rect = box.getBoundingClientRect();
    box.style.left = `${Math.max(4, Math.min(coords.x, innerWidth - rect.width - 8))}px`;
    box.style.top = `${coords.y + rect.height > innerHeight - 8 ? Math.max(4, coords.y - rect.height - 24) : coords.y}px`;
  }

  function closeHover() {
    clearTimeout(M.hover.timer);
    M.hover.timer = null;
    M.hover.seq++;
    if (!M.hover.open) return;
    M.hover.open = false;
    const box = $('#lspHover');
    if (box) box.hidden = true;
  }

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
    if (isJavaTab(t) && window.JavaLspUI) { await window.JavaLspUI.triggerSignatureHelp(t, triggerCharacter); return; }
    const s = readyServerForTab(t);
    if (!s) return;
    await flushChange(t);
    const { line, col } = cursorPos(t.view);
    const seq = ++M.sig.seq;
    let res = null;
    try { res = await td.invoke('lspSignatureHelp', { id: st.pid, serverId: s.id, file: t.file, line, col, triggerCharacter }); } catch { return; }
    if (seq !== M.sig.seq) return;
    if (!res || !Array.isArray(res.signatures) || !res.signatures.length) { closeSignature(); return; }
    const sigIdx = Math.max(0, Math.min(res.signatures.length - 1, res.activeSignature || 0));
    const sig = res.signatures[sigIdx];
    const pIdx = sig.activeParameter !== undefined ? sig.activeParameter : (res.activeParameter || 0);
    const box = $('#lspSig');
    const count = res.signatures.length > 1 ? `<span class="sig-cnt">${sigIdx + 1}/${res.signatures.length}</span>` : '';
    const doc = sig.documentation ? `<div class="sig-doc">${esc(sig.documentation.slice(0, 200))}</div>` : '';
    box.innerHTML = `<div class="sig-line">${count}${renderSignatureLabel(sig, pIdx)}</div>${doc}`;
    box.hidden = false;
    M.sig.open = true;
    const pt = caretCoords(t.view);
    const rect = box.getBoundingClientRect();
    box.style.left = `${Math.max(4, Math.min(pt.x, innerWidth - rect.width - 8))}px`;
    const rowTop = pt.y - 24;
    box.style.top = `${rowTop - rect.height - 4 >= 4 ? rowTop - rect.height - 4 : pt.y}px`;
  }

  function closeSignature() {
    M.sig.seq++;
    if (!M.sig.open) return;
    M.sig.open = false;
    const box = $('#lspSig');
    if (box) box.hidden = true;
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
          tab.file = newFile; tab.name = basename(newFile); tab.title = newFile; updateTab(tab);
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

  async function formatDocument(t = codeTab()) {
    if (isJavaTab(t) && window.JavaLspUI) { await window.JavaLspUI.formatDocument(t); return; }
    const s = readyServerForTab(t);
    if (!s) { notice('此檔案的 LSP 尚未就緒'); return; }
    if (t.view.ta.readOnly) { notice('唯讀檔案無法格式化'); return; }
    await flushChange(t);
    const s0 = t.view.ta.selectionStart;
    const e0 = t.view.ta.selectionEnd;
    let range = null;
    if (e0 > s0) {
      const a = C.cursorInfo(t.view.ta.value, s0);
      const b = C.cursorInfo(t.view.ta.value, e0);
      range = { line: a.line, col: a.col, endLine: b.line, endCol: b.col };
    }
    const edits = await td.invoke('lspFormat', {
      id: st.pid, serverId: s.id, file: t.file, range,
      tabSize: Number(setting('tabSize', 4)) || 4,
      insertSpaces: !!setting('insertSpaces', true),
    });
    if (!Array.isArray(edits) || !edits.length) { notice('程式碼已符合格式'); return; }
    const old = t.view.text;
    const next = applyEditsLocal(old, edits);
    if (next !== old) {
      applySpanEdit(t.view, old, next);
      notice(range ? '已格式化選取範圍' : `已格式化 ${s.shortLabel} 程式碼`);
    } else notice('程式碼已符合格式');
  }

  async function rename(t = codeTab()) {
    if (isJavaTab(t) && window.JavaLspUI) { await window.JavaLspUI.rename(t); return; }
    const s = readyServerForTab(t);
    if (!s) { notice('此檔案的 LSP 尚未就緒'); return; }
    await flushChange(t);
    const { line, col } = cursorPos(t.view);
    const w = C.wordAt(t.view.ta.value, t.view.ta.selectionStart, t.lang);
    let placeholder = w ? w.name : '';
    try {
      const prep = await td.invoke('lspPrepareRename', { id: st.pid, serverId: s.id, file: t.file, line, col });
      if (prep && prep.placeholder) placeholder = prep.placeholder;
    } catch (err) { fail(err); return; }
    const newName = await ask('重新命名符號', placeholder, { hint: `透過 ${s.name} LSP 同時更新所有引用` });
    if (!newName || newName === placeholder) return;
    const res = await td.invoke('lspRename', { id: st.pid, serverId: s.id, file: t.file, line, col, newName, openFiles: openFilePaths() });
    await applyOpenEditsResult(res, `重新命名為 ${newName}`);
  }

  async function runCodeAction(serverId, action) {
    let act = action;
    if (!act.edit && !act.command && act.raw) {
      try {
        const resolved = await td.invoke('lspCodeActionResolve', { id: st.pid, serverId, action: act.raw });
        if (resolved) act = resolved;
      } catch { /* 改試 command */ }
    }
    if (act.edit) {
      const res = await td.invoke('lspApplyEdit', { id: st.pid, edit: act.edit, label: act.title, openFiles: openFilePaths() });
      await applyOpenEditsResult(res, act.title);
      return true;
    }
    if (act.command && act.command.command) {
      const r = await td.invoke('lspExecuteCommand', {
        id: st.pid, serverId, command: act.command.command,
        arguments: act.command.arguments || [], label: act.title, openFiles: openFilePaths(),
      });
      if (r && r.applied) await applyOpenEditsResult(r.applied, act.title);
      else notice(`已執行：${act.title}`);
      return true;
    }
    notice(`此快速修正目前不支援：${act.title}`);
    return false;
  }

  async function codeActions(t = codeTab(), at = null) {
    if (isJavaTab(t) && window.JavaLspUI) { await window.JavaLspUI.codeActions(t, at); return; }
    const s = readyServerForTab(t);
    if (!s) { notice('此檔案的 LSP 尚未就緒'); return; }
    await flushChange(t);
    const start = C.cursorInfo(t.view.ta.value, t.view.ta.selectionStart);
    const end = C.cursorInfo(t.view.ta.value, t.view.ta.selectionEnd);
    const diags = (M.diags.get(t.file) || []).filter((d) => d.line <= end.line && d.endLine >= start.line);
    const actions = await td.invoke('lspCodeActions', {
      id: st.pid, serverId: s.id, file: t.file, line: start.line, col: start.col, endLine: end.line, endCol: end.col, diagnostics: diags,
    });
    const list = (actions || []).filter((a) => a.edit || a.command || a.raw);
    if (!list.length) { notice('這裡沒有可用的快速修正'); return; }
    const pt = at || caretCoords(t.view);
    contextMenu({ clientX: pt.x, clientY: pt.y, preventDefault() {} }, list.map((a) => [a.title, () => runCodeAction(s.id, a)]));
  }

  async function organizeImports(t = codeTab()) {
    if (isJavaTab(t) && window.JavaLspUI) { await window.JavaLspUI.organizeImports(t); return; }
    const s = readyServerForTab(t);
    if (!s) { notice('此檔案的 LSP 尚未就緒'); return; }
    await flushChange(t);
    const actions = await td.invoke('lspCodeActions', {
      id: st.pid, serverId: s.id, file: t.file, line: 1, col: 1, endLine: 1, endCol: 1, only: ['source.organizeImports'],
    });
    const target = (actions || []).find((a) => a.edit || a.command || a.raw);
    if (!target) { notice('Import 已經整理好了'); return; }
    await runCodeAction(s.id, { ...target, title: '整理 Import' });
  }

  /* ───────────── 事件綁定 ───────────── */

  function bind() {
    td.on('lspStatus', (e) => {
      const p = st.projects.find((x) => x.id === st.pid);
      if (!p || !e || e.root !== p.root) return;
      setEntry({ id: e.serverId, state: e.state, message: e.message || '', error: e.error || '' });
      if (e.state === 'ready') {
        const set = new Set();
        for (const d of openDocsForServer(e.serverId)) {
          set.add(d.file);
          td.invoke('lspSync', { id: st.pid, serverId: e.serverId, op: 'open', file: d.file, text: d.text }).catch(() => {});
        }
        M.synced.set(e.serverId, set);
        const s = M.byId.get(e.serverId);
        notice(`${s ? s.name : e.serverId} LSP 已就緒`);
      }
      renderStatus();
      renderPanel();
      if (window.JavaUI) window.JavaUI.renderHead();
    });

    td.on('lspDiagnostics', (e) => {
      if (!e || !e.file) return;
      const sid = e.serverId;
      const kept = (M.diags.get(e.file) || []).filter((d) => d.serverId !== sid);
      const next = [...kept, ...(Array.isArray(e.diagnostics) ? e.diagnostics : [])];
      if (next.length) M.diags.set(e.file, next);
      else M.diags.delete(e.file);
      redecorateFile(e.file);
      renderStatus();
      if (window.JavaUI) window.JavaUI.renderHead();
      if (!$('#rp-problems').hidden) renderProblems();
    });

    td.on('lspInstallProgress', (p) => {
      if (!p || !p.id) return;
      if (p.phase === 'done') M.progress.delete(p.id);
      else M.progress.set(p.id, p);
      renderStatus();
      renderPanel();
    });

    // 攔截 #stLsp 點擊（依目前分頁派發給 Java 或通用 LSP）
    const stBtn = $('#stLsp');
    if (stBtn) stBtn.onclick = (e) => statusMenu(e);

    // 面板控制
    const panel = $('#lspPanel');
    if (panel) {
      panel.addEventListener('click', (e) => {
        if (e.target === panel) { closePanel(); return; }
        const btn = e.target.closest('[data-lsp-act]');
        if (!btn) return;
        const act = btn.dataset.lspAct;
        const id = btn.dataset.id;
        if (act === 'install') install(id, { autoStart: true }).catch(fail);
        else if (act === 'start') start(id).catch(fail);
        else if (act === 'restart') restart(id).catch(fail);
        else if (act === 'stop') stop(id).catch(fail);
        else if (act === 'uninstall') uninstall(id).catch(fail);
        else if (act === 'copy') copyText(btn.dataset.cmd || '').then(() => notice('已複製安裝指令'));
      });
    }
    const closeBtn = $('#lspClose');
    if (closeBtn) closeBtn.onclick = () => closePanel();
    const rescanBtn = $('#lspRescan');
    if (rescanBtn) rescanBtn.onclick = () => detect(false);
    const installAllBtn = $('#lspInstallAll');
    if (installAllBtn) installAllBtn.onclick = () => installAllRecommended().catch(fail);

    // 共用自動完成點擊
    const comp = $('#lspComp');
    if (comp) {
      comp.addEventListener('click', (e) => {
        if (!M.comp.open) return;
        const b = e.target.closest('.lc');
        if (b) acceptCompletion(Number(b.dataset.i)).catch(fail);
      });
    }

    // 編輯器輸入觸發完成／參數提示
    $('#stage').addEventListener('input', (e) => {
      if (e.target.tagName !== 'TEXTAREA') return;
      const t = codeTab();
      const s = readyServerForTab(t);
      if (!s) return;
      const triggers = s.triggerChars || ['.'];
      if (e.data && triggers.includes(e.data)) {
        triggerCompletion(t, e.data).catch(() => {});
      } else if (e.data === '(' || e.data === ',') {
        closeCompletion();
        triggerSignatureHelp(t, e.data).catch(() => {});
      } else if (e.data === ')') {
        closeSignature();
      } else if (M.comp.open) {
        if (e.data && /^[\w$]$/.test(e.data)) triggerCompletion(t, '').catch(() => {});
        else closeCompletion();
      }
      if (M.hover.open) closeHover();
    });

    // 滑鼠懸停 hover
    $('#stage').addEventListener('mousemove', (e) => {
      if (e.target.tagName !== 'TEXTAREA') return;
      const t = codeTab();
      if (!readyServerForTab(t) || e.target !== t.view.ta) return;
      clearTimeout(M.hover.timer);
      M.hover.timer = setTimeout(() => {
        const p = posFromMouse(t.view, e.clientX, e.clientY);
        if (p) showHover(t, p, { x: e.clientX, y: e.clientY + 18 }).catch(() => {});
      }, 450);
    });
    $('#stage').addEventListener('mouseleave', () => { if (M.hover.open || M.hover.timer) closeHover(); });
    $('#stage').addEventListener('scroll', () => {
      if (M.hover.open || M.hover.timer) closeHover();
      if (M.comp.open) closeCompletion();
      if (M.sig.open) closeSignature();
    }, true);

    // 非 Java 程式碼編輯區右鍵選單
    $('#stage').addEventListener('contextmenu', (e) => {
      if (e.target.tagName !== 'TEXTAREA') return;
      const t = codeTab();
      if (!isCodeFile(t) || isJavaTab(t) || e.target !== t.view.ta) return;
      const s = serverForTab(t);
      if (!s) return;
      const items = [];
      if (s.state === 'ready') {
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
          '-',
        );
      } else if (!s.installed && !s.missingPrerequisite) {
        items.push([`⬇ 一鍵安裝 ${s.name} LSP`, () => install(s.id, { autoStart: true }).catch(fail)]);
      } else if (s.installed && s.state !== 'starting') {
        items.push([`▶ 啟動 ${s.name} LSP`, () => start(s.id).catch(fail)]);
      }
      items.push(['管理所有 LSP 與自動安裝輔助…', () => openPanel()]);
      contextMenu(e, items);
    });
  }

  window.LspUI = {
    isReady: (t = codeTab()) => !!readyServerForTab(t),
    hasAnyReady,
    isOpen: () => M.comp.open || M.hover.open || M.sig.open,
    closePopups: () => { closeCompletion(); closeHover(); closeSignature(); },
    detect,
    renderStatus,
    statusMenu,
    openPanel,
    closePanel,
    start,
    stop,
    restart,
    install,
    uninstall,
    onProjectSwitch,
    onOpen,
    onActivate,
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
    combinedProblems,
    renderProblems,
    openProblems,
    jumpProblem,
    onKey,
    _state: M,
  };

  bind();
})();
