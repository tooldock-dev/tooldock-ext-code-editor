'use strict';
/* global st, td, $, $$, esc, C, notice, fail, contextMenu, openFile, activeTab, codeTab, project, relOf, absOf, keyLabel, store, basename, save, isDirty, copyText, IS_MAC */
/**
 * Java 執行與偵錯（畫面）：
 *   - 行號列：點行號放／取消中斷點；main 與 JUnit 測試旁有 ▶，點了選「執行」或「偵錯」；
 *   - 下方的執行面板：每次執行一個分頁；主控台（可輸入、堆疊可以點）、偵錯（執行緒、堆疊、變數樹）、測試結果；
 *   - Java 環境：每個專案指定 JDK（JDK 8、17、21… 並存）、VM 選項、程式參數，存在專案的 .devloop 資料夾；
 *   - 附加偵錯器到執行中的程式（devloop 啟動的 Spring Boot 預設 127.0.0.1:5005）。
 * 依賴 app.js 的全域函式；app.js 在 CodeView 繪製、行號列按下、狀態列更新、儲存專案狀態時呼叫這裡。
 */
(() => {
  const OUT_MAX = 2_000_000; // 每次執行保留的主控台文字
  const J = {
    bps: new Map(), // 檔案（絕對路徑）→ Set(行號，從 1 起)
    verified: new Map(), // 偵錯中已綁定的中斷點：檔案 → Set(行號)
    runs: new Map(), // runId → { info, out, stopped, tests, frame, vars }
    order: [], // 面板分頁順序
    cur: null, // 面板顯示的 runId
    last: null, // 上一次的啟動參數
    env: null, // 目前專案的 Java 環境（javaEnv）
    exec: null, // 偵錯停下的位置 { file, line }
    view: 'console', // 面板顯示：console | debug | tests
  };

  const isJava = (t) => !!(t && t.kind === 'file' && !t.unavailable && t.lang === 'java' && t.file);
  const rowsOf = (view) => view.pre.children;
  const kl = (id) => { const k = keyLabel(id); return k ? `（${k}）` : ''; };
  const short = (cls) => cls.split('.').pop().replace(/\$/g, '.');

  /* ───────────── 行號列：中斷點與 ▶ ───────────── */

  /** 編輯後中斷點跟著行移動：比對上次的內容，改動處之後的中斷點加減行數 */
  function shiftBps(view) {
    const file = view.tab.file;
    const prev = view.javaText;
    const cur = view.ta.value;
    view.javaText = cur;
    const set = J.bps.get(file);
    if (prev === undefined || prev === cur || !set || !set.size) return;
    let i = 0;
    const n = Math.min(prev.length, cur.length);
    while (i < n && prev.charCodeAt(i) === cur.charCodeAt(i)) i++;
    const changeLine = (prev.slice(0, i).match(/\n/g) || []).length + 1; // 改動開始的行（1 起）
    const delta = (cur.match(/\n/g) || []).length - (prev.match(/\n/g) || []).length;
    if (!delta) return;
    const next = new Set();
    for (const b of set) {
      if (b <= changeLine) next.add(b);
      else if (delta < 0 && b <= changeLine - delta) next.add(changeLine); // 被刪掉的行：移到改動的那一行
      else next.add(b + delta);
    }
    J.bps.set(file, next);
    sendBps(file);
    saveStateSoon();
  }

  /** CodeView 繪製後：加上 ▶、中斷點、目前執行的行 */
  function decorate(view) {
    const t = view.tab;
    const java = isJava(t) && !view.large;
    view.el.classList.toggle('java', java);
    for (const g of $$('.gm', view.pre)) g.remove();
    for (const r of $$('.l.exec', view.pre)) r.classList.remove('exec');
    if (!java) { view.runTargets = []; return; }
    shiftBps(view);
    const text = view.ta.value;
    view.runTargets = text.length < 400000 ? C.javaRunTargets(text) : [];
    const rows = rowsOf(view);
    const mark = (line, cls, html = '', title = '') => {
      const r = rows[line - 1];
      if (!r) return;
      r.insertAdjacentHTML('beforeend', `<span class="gm ${cls}"${title ? ` title="${esc(title)}"` : ''}>${html}</span>`);
    };
    const seen = new Set();
    for (const tg of view.runTargets) {
      if (seen.has(tg.line)) continue;
      seen.add(tg.line);
      mark(tg.line, `rt ${tg.kind}`, tg.kind === 'testClass' ? '⏵⏵' : '▶', targetTitle(tg));
    }
    const ver = J.verified.get(t.file);
    const debugging = [...J.runs.values()].some((r) => r.info.debug && r.info.state === 'running');
    for (const b of J.bps.get(t.file) || []) mark(b, `bp${debugging && !(ver && ver.has(b)) ? ' unv' : ''}`, '', debugging && !(ver && ver.has(b)) ? '中斷點（這一行沒有可以停下來的程式碼，或類別還沒載入）' : '中斷點');
    if (J.exec && J.exec.file === t.file && rows[J.exec.line - 1]) {
      rows[J.exec.line - 1].classList.add('exec');
      mark(J.exec.line, 'ex', '➜');
    }
  }

  function targetTitle(tg) {
    if (tg.kind === 'main') return `執行或偵錯 ${short(tg.className)}.main`;
    if (tg.kind === 'testClass') return `執行或偵錯 ${short(tg.className)} 的所有測試`;
    return `執行或偵錯測試 ${tg.method}`;
  }

  function redecorate(file) {
    for (const t of st.tabs) if (t.kind === 'file' && t.view && (!file || t.file === file)) decorate(t.view);
  }

  /** 滑鼠位置 → 行號（1 起；自動換行時也可以用） */
  function lineAtY(view, y) {
    const rows = rowsOf(view);
    if (!rows.length) return 0;
    const top = view.pre.getBoundingClientRect().top;
    let lo = 0;
    let hi = rows.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (rows[m].offsetTop <= y - top) lo = m; else hi = m - 1; }
    return lo + 1;
  }

  /** 是否點在行號列（回傳 { line, onArrow }） */
  function gutterHit(e, view) {
    if (!isJava(view.tab) || view.large) return null;
    const gut = parseFloat(getComputedStyle(view.ta).paddingLeft) || 0;
    const x = e.clientX - view.box.getBoundingClientRect().left;
    if (x < 0 || x > gut - 4) return null;
    const line = lineAtY(view, e.clientY);
    return line ? { line, onArrow: x < 20 } : null;
  }

  /** 行號列按下：▶ 打開執行選單，其他位置切換中斷點 */
  function gutterDown(e, view) {
    if (e.button !== 0 || e.altKey || e.shiftKey || e.metaKey || e.ctrlKey) return;
    const hit = gutterHit(e, view);
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    const tg = (view.runTargets || []).filter((x) => x.line === hit.line);
    if (hit.onArrow && tg.length) { runMenu(e, tg, view.tab.file); return; }
    toggleBreakpoint(view.tab.file, hit.line);
  }

  function gutterMenu(e, view) {
    const hit = gutterHit(e, view);
    if (!hit) return false;
    const file = view.tab.file;
    const has = (J.bps.get(file) || new Set()).has(hit.line);
    const items = [[`${has ? '移除' : '加入'}中斷點${kl('toggleBreakpoint')}`, () => toggleBreakpoint(file, hit.line)]];
    if (J.bps.get(file) && J.bps.get(file).size) items.push(['移除這個檔案的所有中斷點', () => { J.bps.delete(file); sendBps(file); redecorate(file); saveStateSoon(); }]);
    const run = pausedRun();
    if (run) items.push('-', [`執行到這一行${kl('dbgRunToCursor')}`, () => debugOp('runTo', { file, line: hit.line })]);
    for (const tg of (view.runTargets || []).filter((x) => x.line === hit.line)) items.push('-', ...runItems(tg, file));
    contextMenu(e, items);
    return true;
  }

  function runItems(tg, file) {
    const name = tg.kind === 'main' ? short(tg.className) : tg.kind === 'testClass' ? `${short(tg.className)}（全部測試）` : `${tg.method}()`;
    return [
      [`▶ 執行 ${name}`, () => start(tg, file, false)],
      [`🐞 偵錯 ${name}`, () => start(tg, file, true)],
    ];
  }

  function runMenu(e, targets, file) {
    const items = [];
    for (const tg of targets) items.push(...runItems(tg, file));
    items.push('-');
    if (J.env && J.env.kind === 'maven') items.push(['📦 同步 Maven 相依套件', () => syncMaven(file)]);
    items.push(['Java 環境…', () => openEnv()]);
    contextMenu(e, items);
  }

  function toggleBreakpoint(file, line) {
    const set = J.bps.get(file) || new Set();
    if (set.has(line)) set.delete(line); else set.add(line);
    if (set.size) J.bps.set(file, set); else J.bps.delete(file);
    sendBps(file);
    redecorate(file);
    saveStateSoon();
  }

  function toggleBreakpointAtCaret() {
    const t = codeTab();
    if (!isJava(t)) { notice('中斷點只能放在 Java 檔案'); return; }
    toggleBreakpoint(t.file, t.view.caretLine() + 1);
  }

  const bpTimers = new Map();
  function sendBps(file) {
    clearTimeout(bpTimers.get(file));
    bpTimers.set(file, setTimeout(() => {
      bpTimers.delete(file);
      td.invoke('javaBreakpoints', { file, lines: [...(J.bps.get(file) || [])] }).catch(fail);
    }, 150));
  }

  /* ───────────── 執行 ───────────── */

  /** 游標所在的目標：游標之前最近的測試方法或測試類別；都沒有時用 main */
  function targetAtCaret(t) {
    const list = t.view.runTargets || C.javaRunTargets(t.view.text);
    if (!list.length) return null;
    const line = t.view.caretLine() + 1;
    const before = list.filter((x) => x.line <= line && x.kind !== 'main');
    const main = list.find((x) => x.kind === 'main');
    // 游標在 main 方法之後（且沒有更近的測試）就用 main
    if (main && main.line <= line && !before.some((x) => x.line > main.line)) return main;
    return before[before.length - 1] || main || list.find((x) => x.kind === 'testClass') || list[0];
  }

  async function runAtCaret(debug) {
    const t = codeTab();
    if (!isJava(t)) { notice('請開啟有 main 方法或 JUnit 測試的 Java 檔案'); return; }
    const tg = targetAtCaret(t);
    if (!tg) { notice('這個檔案沒有 main 方法或 JUnit 測試'); return; }
    await start(tg, t.file, debug);
  }

  /** 執行前先儲存專案中修改過的檔案（和 IntelliJ 一樣） */
  async function saveDirty() {
    for (const t of st.tabs.filter((x) => isDirty(x) && x.file && relOf(x.file) !== null)) {
      if (!(await save(t))) throw new Error(`「${t.name}」沒有儲存，取消執行`);
    }
  }

  async function start(tg, file, debug, { rebuild = false } = {}) {
    if (!st.pid) { notice('請先開啟專案'); return; }
    await saveDirty();
    const kind = tg.kind === 'main' ? 'main' : 'test';
    const args = { id: st.pid, file, kind, className: tg.className, method: tg.kind === 'test' ? tg.method : '', debug: !!debug, rebuild };
    J.last = { ...args, tg };
    showPanel(true);
    const info = await td.invoke('javaRun', args);
    adopt(info);
    select(info.runId, 'console');
  }

  /** 手動同步 Maven 相依套件：獨立的工作（自己的分頁），不執行程式 */
  async function syncMaven(file) {
    if (!st.pid) { notice('請先開啟專案'); return; }
    const t = codeTab();
    const f = file || (isJava(t) ? t.file : '');
    showPanel(true);
    const info = await td.invoke('javaMavenSync', { id: st.pid, file: f });
    adopt(info);
    select(info.runId, 'console');
  }

  async function rerun(debug) {
    if (!J.last) { await runAtCaret(debug); return; }
    await start(J.last.tg, J.last.file, debug === undefined ? J.last.debug : debug);
  }

  async function stop(runId = J.cur) {
    if (!runId) return;
    await td.invoke('javaStop', runId);
  }

  async function stopAll() {
    const live = [...J.runs.values()].filter((r) => isLive(r));
    if (!live.length) { notice('沒有執行中的程式'); return; }
    const cur = J.runs.get(J.cur);
    await stop(cur && isLive(cur) ? J.cur : live[live.length - 1].info.runId);
  }

  const isLive = (r) => ['building', 'running', 'waiting'].includes(r.info.state);
  const pausedRun = () => { const r = J.runs.get(J.cur); if (r && r.stopped) return r; return [...J.runs.values()].find((x) => x.stopped) || null; };

  /** invoke 回傳的是開始時的狀態：事件可能比它先到（例如已經在等 Maven 同步），已有較新的狀態時不覆蓋 */
  function adopt(info) { return J.runs.get(info.runId) || track(info); }

  function track(info) {
    let r = J.runs.get(info.runId);
    if (!r) {
      r = { info, out: '', stopped: null, tests: null, frame: 0, vars: null };
      J.runs.set(info.runId, r);
      J.order.push(info.runId);
    } else r.info = { ...r.info, ...info };
    return r;
  }

  /* ───────────── 後端事件 ───────────── */

  function onRun(info) {
    const r = track(info);
    if (info.state === 'exited' || info.state === 'failed') {
      if (r.stopped) { r.stopped = null; clearExec(); }
      if (J.cur === info.runId) renderDebug();
    }
    if (!J.cur) J.cur = info.runId;
    renderHead();
    renderStatus();
    redecorate();
  }

  function onOutput({ runId, stream, text }) {
    const r = J.runs.get(runId);
    if (!r) return;
    r.out += `\u0000${stream}\u0001${text}`;
    if (r.out.length > OUT_MAX) r.out = r.out.slice(r.out.indexOf('\u0000', r.out.length - OUT_MAX * 0.8));
    if (J.cur === runId && J.view === 'console') appendConsole(stream, text);
  }

  async function onDebug(e) {
    const r = J.runs.get(e.runId);
    if (!r) return;
    if (e.type === 'stopped') {
      r.stopped = e;
      r.frame = 0;
      J.cur = e.runId;
      showPanel(true);
      J.view = 'debug';
      renderHead();
      renderBody();
      await gotoFrame(r, 0);
      const why = e.reason === 'exception' ? `未處理的例外${e.exception ? `：${e.exception.type}` : ''}` : e.reason === 'breakpoint' ? '停在中斷點' : e.reason === 'pause' ? '已暫停' : '';
      notice(`${why}${why ? '：' : ''}${e.frames[0] ? `${e.frames[0].name}（第 ${e.frames[0].line} 行）` : ''}`);
    } else if (e.type === 'continued' || e.type === 'terminated') {
      r.stopped = null;
      clearExec();
      if (e.type === 'terminated') J.verified.clear();
      if (J.cur === e.runId) { renderHead(); renderDebug(); }
      redecorate();
    } else if (e.type === 'breakpoints') {
      J.verified.set(e.file, new Set(e.breakpoints.filter((b) => b.verified).map((b) => b.line)));
      redecorate(e.file);
    }
    renderStatus();
  }

  function onTests({ runId, results }) {
    const r = J.runs.get(runId);
    if (!r) return;
    r.tests = results;
    if (J.cur === runId) { J.view = 'tests'; renderHead(); renderBody(); }
  }

  function onDiagnostics({ runId, diagnostics }) {
    const r = J.runs.get(runId);
    if (r) r.diagnostics = diagnostics;
    const first = diagnostics.find((d) => d.severity === 'error');
    if (first) notice(`編譯錯誤：${basename(first.file)} 第 ${first.line} 行：${first.message}`, 'err');
  }

  /* ───────────── 偵錯操作 ───────────── */

  async function debugOp(op, arg = {}) {
    const r = op === 'pause' ? J.runs.get(J.cur) : pausedRun();
    if (!r) { notice(op === 'pause' ? '沒有偵錯中的程式' : '程式沒有暫停'); return; }
    if (op === 'runTo' && !arg.file) {
      const t = codeTab();
      if (!isJava(t)) { notice('請把游標放在 Java 檔案中要停下來的行'); return; }
      arg = { file: t.file, line: t.view.caretLine() + 1 };
    }
    await td.invoke('javaDebug', { runId: r.info.runId, op, ...arg });
  }

  function clearExec() {
    if (!J.exec) return;
    const f = J.exec.file;
    J.exec = null;
    redecorate(f);
  }

  async function gotoFrame(r, i) {
    r.frame = i;
    const f = r.stopped && r.stopped.frames[i];
    if (!f) return;
    clearExec();
    if (f.file) {
      J.exec = { file: f.file, line: f.line };
      try {
        const t = await openFile(f.file, { line: f.line });
        if (t && t.view) decorate(t.view);
      } catch (err) { fail(err); }
    }
    renderFrames(r);
    loadVars(r, f.handle);
  }

  async function loadVars(r, handle) {
    const box = $('#rpVars');
    if (!box) return;
    box.innerHTML = '<div class="rp-empty">讀取變數…</div>';
    try {
      const vars = await td.invoke('javaDebug', { runId: r.info.runId, op: 'variables', handle });
      box.innerHTML = '';
      box.append(...vars.map((v) => varNode(r, v)));
      if (!vars.length) box.innerHTML = '<div class="rp-empty">沒有變數</div>';
    } catch (err) { box.innerHTML = `<div class="rp-empty">${esc(err.message)}</div>`; }
  }

  function varNode(r, v) {
    const el = document.createElement('div');
    el.className = 'vn';
    const row = document.createElement('div');
    row.className = 'vr';
    row.innerHTML = `<span class="vt">${v.handle ? '▸' : ''}</span><span class="vk">${esc(v.name)}</span>${v.type ? `<span class="vy">${esc(v.type)}</span>` : ''}<span class="vv">${esc(v.value)}</span>`;
    row.title = `${v.name}${v.type ? `: ${v.type}` : ''} = ${v.value}`;
    el.append(row);
    if (v.handle) {
      let kids = null;
      row.onclick = async () => {
        if (kids) { kids.hidden = !kids.hidden; $('.vt', row).textContent = kids.hidden ? '▸' : '▾'; return; }
        kids = document.createElement('div');
        kids.className = 'vk-kids';
        kids.innerHTML = '<div class="rp-empty">…</div>';
        el.append(kids);
        $('.vt', row).textContent = '▾';
        try {
          const list = await td.invoke('javaDebug', { runId: r.info.runId, op: 'variables', handle: v.handle });
          kids.innerHTML = list.length ? '' : '<div class="rp-empty">（沒有欄位）</div>';
          kids.append(...list.map((x) => varNode(r, x)));
        } catch (err) { kids.innerHTML = `<div class="rp-empty">${esc(err.message)}</div>`; }
      };
    }
    row.oncontextmenu = (e) => contextMenu(e, [
      ['複製值', () => copyText(v.copy !== undefined ? v.copy : v.value)],
      ['複製名稱', () => copyText(v.name)],
    ]);
    return el;
  }

  /* ───────────── 面板 ───────────── */

  function showPanel(on = $('#runPanel').hidden) {
    $('#runPanel').hidden = !on;
    store.set('runPanel', on);
    if (on) { renderHead(); renderBody(); }
    renderStatus();
  }

  function select(runId, view) {
    J.cur = runId;
    if (view) J.view = view;
    renderHead();
    renderBody();
  }

  const STATE_ICON = { building: '⏳', running: '●', waiting: '…', exited: '■', failed: '✖' };

  function renderHead() {
    if ($('#runPanel').hidden) return;
    const tabs = $('#rpTabs');
    tabs.innerHTML = J.order.map((id) => {
      const r = J.runs.get(id);
      const i = r.info;
      const icon = r.stopped ? '⏸' : i.state === 'exited' ? (i.exitCode === 0 ? '✔' : '■') : STATE_ICON[i.state] || '';
      const cls = r.stopped ? 'paused' : i.state === 'exited' ? (i.exitCode === 0 ? 'ok' : 'bad') : i.state;
      const tip = i.kind === 'maven' ? `mvn dependency:build-classpath：${i.module || ''}` : (i.className || i.title);
      return `<button class="rp-tab${id === J.cur ? ' on' : ''}" data-run="${id}" title="${esc(tip)}${i.jdk ? `（JDK ${esc(i.jdk)}）` : ''}"><span class="st ${cls}">${icon}</span>${i.debug ? '🐞 ' : ''}${i.kind === 'maven' ? '📦 ' : ''}${esc(i.title)}<span class="x" data-close="${id}" title="關閉">✕</span></button>`;
    }).join('') || '<span class="rp-empty">在 main 或測試旁的 ▶ 選擇執行或偵錯</span>';
    const r = J.runs.get(J.cur);
    const live = r && isLive(r);
    const paused = !!(r && r.stopped);
    const dbg = !!(r && r.info.debug && live);
    const set = (id, on, title) => { const b = $(id); b.disabled = !on; if (title) b.title = title; };
    set('#rpRerun', !!J.last || !!codeTab(), `重新執行${kl('javaRerun')}`);
    set('#rpRedebug', !!J.last || !!codeTab(), `重新偵錯${kl('javaRedebug')}`);
    set('#rpStop', live, `停止${kl('javaStop')}`);
    for (const [id, cmd, title] of [['#rpResume', 'dbgResume', '繼續執行'], ['#rpStepOver', 'dbgStepOver', '跳過（下一行）'], ['#rpStepInto', 'dbgStepInto', '進入方法'], ['#rpStepOut', 'dbgStepOut', '跳出方法'], ['#rpRunTo', 'dbgRunToCursor', '執行到游標']]) {
      set(id, paused, `${title}${kl(cmd)}`);
    }
    set('#rpPause', dbg && !paused, `暫停${kl('dbgPause')}`);
    $('#rpDbgTools').hidden = !(r && r.info.debug);
    for (const b of $$('#rpViews button')) {
      b.classList.toggle('on', b.dataset.view === J.view);
      if (b.dataset.view === 'debug') b.hidden = !(r && r.info.debug);
      if (b.dataset.view === 'tests') {
        b.hidden = !(r && (r.info.kind === 'test'));
        const t = r && r.info.tests;
        b.textContent = t ? `測試 ${t.total - t.failed - t.skipped}/${t.total}` : '測試';
        b.classList.toggle('bad', !!(t && t.failed));
      }
      if (b.dataset.view === 'problems') {
        const hasJava = !!window.JavaLspUI;
        const hasGen = !!window.LspUI;
        const n = (hasJava ? window.JavaLspUI.problemCount() : 0) + (hasGen ? window.LspUI.problemCount() : 0);
        const errs = (hasJava ? window.JavaLspUI.errorCount() : 0) + (hasGen ? window.LspUI.errorCount() : 0);
        const ready = (hasJava && window.JavaLspUI.isReady()) || (hasGen && window.LspUI.hasAnyReady());
        b.hidden = !((hasJava || hasGen) && (ready || n > 0));
        b.textContent = n ? `問題 ${n}` : '問題';
        b.classList.toggle('bad', errs > 0);
      }
    }
    if ((J.view === 'debug' && !(r && r.info.debug)) || (J.view === 'tests' && !(r && r.info.kind === 'test')) || (J.view === 'problems' && !window.JavaLspUI && !window.LspUI)) { J.view = 'console'; renderHead(); }
  }

  function renderBody() {
    if ($('#runPanel').hidden) return;
    for (const v of ['console', 'debug', 'tests', 'problems']) $(`#rp-${v}`).hidden = J.view !== v;
    if (J.view === 'console') renderConsole();
    else if (J.view === 'debug') renderDebug();
    else if (J.view === 'problems') {
      if (window.LspUI) window.LspUI.renderProblems();
      else if (window.JavaLspUI) window.JavaLspUI.renderProblems();
    }
    else renderTests();
  }

  /* 主控台 */

  /** 主控台文字 → HTML：檔案:行號、堆疊（at a.B.c(B.java:12)）可以點 */
  function linkify(text) {
    let h = esc(text);
    // 堆疊：at [模組/]a.b.C.method(C.java:12)
    h = h.replace(/\bat ((?:[\w.$@-]+\/)?)([\w$.]+)\.([\w$&;<>]+)\(([\w$]+\.java):(\d+)\)/g, (m, modl, cls, meth, src, line) => `at ${modl}${cls}.${meth}(<a class="src" data-cls="${cls}" data-src="${src}" data-line="${line}">${src}:${line}</a>)`);
    // javac 的錯誤：/絕對路徑/A.java:12（前面是行首或空白）
    h = h.replace(/(^|[\s'"])((?:[A-Za-z]:)?[\\/][^\s:&;<>]*?\.java):(\d+)/gm, (m, pre, file, line) => `${pre}<a class="src" data-file="${file}" data-line="${line}">${file}:${line}</a>`);
    return h;
  }

  function appendConsole(stream, text) {
    const pre = $('#rpOut');
    if (!pre || $('#runPanel').hidden) return;
    const atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
    const span = document.createElement('span');
    span.className = `o-${stream}`;
    span.innerHTML = linkify(text);
    pre.append(span);
    // 太多節點時重繪
    if (pre.childElementCount > 4000) { renderConsole(); return; }
    if (atEnd) pre.scrollTop = pre.scrollHeight;
  }

  function renderConsole() {
    const pre = $('#rpOut');
    const r = J.runs.get(J.cur);
    pre.innerHTML = '';
    if (!r) return;
    const parts = r.out.split('\u0000').filter(Boolean);
    const merged = [];
    for (const p of parts) {
      const i = p.indexOf('\u0001');
      const stream = p.slice(0, i);
      const text = p.slice(i + 1);
      if (merged.length && merged[merged.length - 1][0] === stream) merged[merged.length - 1][1] += text;
      else merged.push([stream, text]);
    }
    pre.innerHTML = merged.map(([s, t]) => `<span class="o-${s}">${linkify(t)}</span>`).join('');
    pre.scrollTop = pre.scrollHeight;
    const live = r.info.state === 'running' && r.info.kind !== 'attach' && r.info.kind !== 'maven';
    $('#rpIn').hidden = !live;
  }

  async function openSource(a) {
    const line = Number(a.dataset.line) || 1;
    if (a.dataset.file) { await openFile(a.dataset.file, { line }); return; }
    // 類別 + 檔名 → 專案中的檔案（依 package 路徑）
    const cls = a.dataset.cls.replace(/\$.*$/, '');
    const pkg = cls.split('.').slice(0, -1).join('/');
    const tail = `${pkg ? `${pkg}/` : ''}${a.dataset.src}`;
    if (!st.fileList) st.fileList = await td.invoke('listFiles', st.pid);
    const hits = st.fileList.files.filter((f) => f === tail || f.endsWith(`/${tail}`));
    if (!hits.length) { notice(`專案中找不到 ${tail}（可能是函式庫的類別）`); return; }
    hits.sort((x, y) => (/\/test\//.test(x) - /\/test\//.test(y)) || x.length - y.length);
    await openFile(absOf(hits[0]), { line });
  }

  /* 偵錯 */

  function renderDebug() {
    if ($('#runPanel').hidden || J.view !== 'debug') return;
    const r = J.runs.get(J.cur);
    const box = $('#rp-debug');
    if (!r || !r.info.debug) { box.innerHTML = '<div class="rp-empty">這次執行沒有在偵錯</div>'; return; }
    if (!r.stopped) {
      const st0 = r.info.state === 'running' ? '程式執行中：在行號上點一下放中斷點，或按「暫停」' : r.info.state === 'waiting' ? '等程式重新啟動後自動附加…' : '偵錯已結束';
      box.innerHTML = `<div class="rp-empty">${esc(st0)}</div>`;
      return;
    }
    const s = r.stopped;
    box.innerHTML = `<div class="rp-frames"><select id="rpThread" title="執行緒">${(s.threads || []).map((t) => `<option value="${esc(t.id)}"${t.id === s.threadId ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select><div id="rpFrames" class="list"></div></div><div class="rp-vars"><div class="rp-sub">變數</div><div id="rpVars"></div></div>`;
    if (s.exception) box.insertAdjacentHTML('afterbegin', `<div class="rp-exc">未處理的例外：${esc(s.exception.value)}（${esc(s.exception.type)}）</div>`);
    $('#rpThread').onchange = async (e) => {
      try {
        const frames = await td.invoke('javaDebug', { runId: r.info.runId, op: 'frames', thread: e.target.value });
        r.stopped = { ...r.stopped, threadId: e.target.value, frames };
        await gotoFrame(r, 0);
      } catch (err) { fail(err); }
    };
    renderFrames(r);
    const f = s.frames[r.frame];
    if (f) loadVars(r, f.handle);
  }

  function renderFrames(r) {
    const box = $('#rpFrames');
    if (!box || !r.stopped) return;
    // JVM 內部的隱藏框架（lambda、MethodHandle 的 0x… 類別）不列出
    box.innerHTML = r.stopped.frames.map((f, i) => (hiddenFrame(f) ? '' : `<div class="fr${i === r.frame ? ' on' : ''}${f.file ? '' : ' lib'}" data-frame="${i}" title="${esc(f.className)}"><span>${esc(f.name)}</span><span class="fl">${f.file ? `${esc(basename(f.file))}:${f.line}` : `第 ${f.line} 行`}</span></div>`)).join('') || '<div class="rp-empty">沒有堆疊（執行緒在原生程式碼中）</div>';
  }

  const hiddenFrame = (f) => /^0x[0-9a-f]+\./i.test(f.name) || /\$\$Lambda|LambdaForm\$|^java\.lang\.invoke\.LambdaForm/.test(f.className);

  /* 測試結果 */

  function renderTests() {
    const box = $('#rp-tests');
    const r = J.runs.get(J.cur);
    if (!r || !r.tests) { box.innerHTML = `<div class="rp-empty">${r && isLive(r) ? '測試執行中…' : '沒有測試結果（可能是編譯失敗，請看主控台）'}</div>`; return; }
    const tests = r.tests;
    const n = (s) => tests.filter((t) => t.status === s).length;
    const time = tests.reduce((a, t) => a + t.time, 0);
    const groups = new Map();
    for (const t of tests) { if (!groups.has(t.className)) groups.set(t.className, []); groups.get(t.className).push(t); }
    const icon = { passed: '<span class="ok">✔</span>', failed: '<span class="bad">✖</span>', skipped: '<span class="skip">⊘</span>' };
    box.innerHTML = `<div class="rp-sum">${icon.passed} ${n('passed')} 通過　${icon.failed} ${n('failed')} 失敗　${icon.skipped} ${n('skipped')} 略過　·　${time.toFixed(2)} 秒</div>${
      [...groups].map(([cls, list]) => `<div class="tg"><div class="tc">${esc(short(cls))}</div>${list.map((t, i) => `<div class="tr ${t.status}" data-cls="${esc(cls)}" data-name="${esc(t.name)}" data-i="${tests.indexOf(t)}">${icon[t.status]}<span class="tn">${esc(t.name)}</span><span class="tt">${(t.time * 1000).toFixed(0)} ms</span>${t.message ? `<div class="tm">${esc(t.message)}</div>` : ''}</div>${t.detail && t.status === 'failed' ? `<pre class="td" hidden>${linkify(t.detail)}</pre>` : ''}`).join('')}</div>`).join('')}`;
  }

  async function openTest(row) {
    const r = J.runs.get(J.cur);
    const t = r.tests[Number(row.dataset.i)];
    const next = row.nextElementSibling;
    if (next && next.classList.contains('td')) next.hidden = !next.hidden;
    const method = t.name.replace(/\(.*$/, '').replace(/^\[\d+\]\s*/, '');
    const file = r.info.file;
    if (!file) return;
    const tab = await openFile(file);
    const tg = C.javaRunTargets(tab.view.text).find((x) => x.kind === 'test' && x.method === method && x.className === t.className);
    if (tg) tab.view.gotoLine(tg.line);
  }

  /* ───────────── Java 環境 ───────────── */

  async function loadEnv(refresh = false) {
    if (!st.pid) { J.env = null; renderStatus(); return null; }
    try { J.env = await td.invoke('javaEnv', { id: st.pid, refresh }); } catch (err) { J.env = { error: err.message, jdks: [], config: {} }; }
    renderStatus();
    return J.env;
  }

  function jdkLabel(j) {
    if (j.missing) return `（找不到）${j.home}`;
    return `JDK ${j.version}${j.vendor ? ` · ${j.vendor}` : ''}${j.javac ? '' : '（只有 JRE，不能編譯）'} — ${j.home}`;
  }

  async function openEnv() {
    if (!st.pid) { notice('請先開啟專案'); return; }
    const env = await loadEnv();
    const box = $('#javaEnv');
    const c = env.config || {};
    const cur = env.jdk;
    const opts = [`<option value="">自動（${cur && cur.source !== 'project' ? `目前是 JDK ${esc(cur.version)}` : 'JAVA_HOME 或最新的 JDK'}）</option>`];
    let found = false;
    for (const j of env.jdks) {
      const sel = c.javaHome && (j.home === c.javaHome);
      if (sel) found = true;
      opts.push(`<option value="${esc(j.home)}"${sel ? ' selected' : ''}${j.missing ? ' disabled' : ''}>${esc(jdkLabel(j))}</option>`);
    }
    if (c.javaHome && !found) opts.push(`<option value="${esc(c.javaHome)}" selected>${esc(c.javaHome)}${cur && cur.source === 'project' ? `（JDK ${esc(cur.version)}）` : '（找不到）'}</option>`);
    $('#jeJdk').innerHTML = opts.join('');
    $('#jeNow').textContent = env.error ? env.error : cur ? `目前使用 JDK ${cur.version}（${{ project: '專案設定', setting: '擴充設定「java 執行檔」', JAVA_HOME: 'JAVA_HOME', auto: '自動選擇' }[cur.source] || ''}）：${cur.home}` : '找不到 JDK：請安裝 JDK 或按「加入 JDK…」';
    $('#jeNow').classList.toggle('err', !!env.error || !cur);
    for (const k of ['vmOptions', 'programArgs', 'testVmOptions', 'env', 'workDir']) $(`#je-${k}`).value = c[k] || '';
    $('#jeFastStart').checked = !/^(false|0|no|off)$/i.test(String(c.fastStart || '').trim());
    $('#jeWhere').textContent = `設定存在專案的 ${env.configDir}（JDK 寫在 devloop.properties，和 devloop 共用；其他寫在 editor.properties）。${env.kind === 'maven' ? 'Maven 專案：相依套件由獨立的「📦 Maven 相依套件」工作用 mvn 取得（第一次或 pom.xml 改過時執行會自動啟動並等它完成，也可以按下方按鈕手動同步）；執行本身只用 javac 編譯改過的檔案。' : '一般專案：lib/、libs/ 裡的 jar 會加入 classpath。'}`;
    $('#jeMvn').hidden = env.kind !== 'maven';
    $('#jeHost').value = store.get('attachHost', '127.0.0.1');
    $('#jePort').value = store.get('attachPort', 5005);
    box.hidden = false;
    if (window.JavaLspUI) window.JavaLspUI.renderEnvSection();
    loadCacheInfo().catch(() => {});
    $('#jeJdk').focus();
  }

  function closeEnv() { $('#javaEnv').hidden = true; }

  async function saveEnv() {
    const config = { javaHome: $('#jeJdk').value };
    for (const k of ['vmOptions', 'programArgs', 'testVmOptions', 'env', 'workDir']) config[k] = $(`#je-${k}`).value;
    config.fastStart = $('#jeFastStart').checked ? '' : 'false';
    await td.invoke('javaSetConfig', { id: st.pid, config });
    closeEnv();
    const env = await loadEnv();
    notice(env && env.jdk ? `已儲存：這個專案使用 JDK ${env.jdk.version}` : '已儲存');
  }

  function fmtBytes(n) {
    const b = Number(n) || 0;
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
    return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function renderCacheInfo(info) {
    const el = $('#jeCacheInfo');
    if (!el || !info) return;
    const dlTotal = (info.downloads && info.downloads.jdks ? info.downloads.jdks.bytes : 0)
      + (info.downloads && info.downloads.jdtlsBin ? info.downloads.jdtlsBin.bytes : 0);
    el.textContent = `合計可清理：${fmtBytes(info.totalBytes)}（符號索引 ${fmtBytes(info.symbols.bytes)}・常駐 javac ${fmtBytes(info.javacd.bytes)}・Java LSP ${fmtBytes(info.jdtls.bytes)}・專案編譯 ${fmtBytes(info.projectRun.bytes)}）${dlTotal ? `｜已下載元件（保留）：${fmtBytes(dlTotal)}` : ''}`;
  }

  async function loadCacheInfo() {
    if (!st.pid) return null;
    try {
      const info = await td.invoke('cacheInfo', { id: st.pid });
      renderCacheInfo(info);
      return info;
    } catch { return null; }
  }

  async function clearCache(scopes) {
    if (!st.pid) { notice('請先開啟專案'); return; }
    const res = await td.invoke('cacheClear', { id: st.pid, scopes });
    if (res && res.info) renderCacheInfo(res.info);
    if (window.JavaLspUI) window.JavaLspUI.refreshStatus().catch(() => {});
    notice(`已清除快取，釋放 ${fmtBytes(res ? res.freedBytes : 0)}`);
  }

  async function warmupCache() {
    if (!st.pid) { notice('請先開啟專案'); return; }
    await td.invoke('cacheWarmup', { id: st.pid });
    notice('已在背景預熱專案快取');
  }

  let jdkDownloading = false;
  async function downloadJdk() {
    if (jdkDownloading) return;
    const feature = Number($('#jeDlVer').value) || 21;
    jdkDownloading = true;
    const btn = $('#jeDlJdk');
    const prog = $('#jeJdkProg');
    const bar = $('#jeJdkProgBar');
    if (btn) { btn.disabled = true; btn.textContent = `下載 JDK ${feature}…`; }
    if (prog) prog.hidden = false;
    if (bar) bar.style.width = '5%';
    try {
      const res = await td.invoke('javaDownloadJdk', { id: st.pid, feature });
      if (J.env) J.env = { ...J.env, jdks: res.jdks };
      await openEnv();
      if (res && res.jdk && $('#jeJdk')) $('#jeJdk').value = res.jdk.home;
      if (window.JavaLspUI) window.JavaLspUI.refreshStatus().catch(() => {});
      notice(`已下載並安裝 Temurin JDK ${res.jdk.version}`);
    } catch (err) {
      fail(err);
    } finally {
      jdkDownloading = false;
      if (btn) { btn.disabled = false; btn.textContent = '下載 JDK'; }
      if (prog) prog.hidden = true;
    }
  }

  async function addJdk() {
    const r = await td.dialog.open({ title: '選擇 JDK 資料夾（含 bin/java）', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return;
    const res = await td.invoke('javaAddJdk', r.filePaths[0]);
    J.env = { ...J.env, jdks: res.jdks };
    await openEnv();
    $('#jeJdk').value = res.jdk.home;
    notice(`已加入 JDK ${res.jdk.version}`);
  }

  async function attach() {
    const host = $('#jeHost').value.trim() || '127.0.0.1';
    const port = Number($('#jePort').value) || 5005;
    store.set('attachHost', host);
    store.set('attachPort', port);
    closeEnv();
    showPanel(true);
    const info = await td.invoke('javaAttach', { id: st.pid, host, port, reattach: $('#jeReattach').checked });
    adopt(info);
    select(info.runId, 'debug');
  }

  /* ───────────── 狀態列與專案 ───────────── */

  function renderStatus() {
    const b = $('#stJava');
    const t = activeTab();
    const show = !!st.pid && (isJava(t) || J.runs.size > 0 || (window.JavaLspUI && window.JavaLspUI.problemCount() > 0));
    b.hidden = !show;
    // 第一次看到 Java 檔：背景啟動常駐 javac 並暖機（每個專案一次），按下執行時就不用等它啟動
    if (st.pid && isJava(t) && J.warmed !== st.pid) {
      J.warmed = st.pid;
      td.invoke('javaPrewarm', { id: st.pid }).catch(() => {});
    }
    if (show) {
      const j = J.env && J.env.jdk;
      b.textContent = j ? `☕ JDK ${j.feature || j.version}` : '☕ Java';
      b.title = `Java 環境${j ? `：JDK ${j.version}（${j.home}）` : ''}`;
      b.classList.toggle('err', !!(J.env && (J.env.error || !J.env.jdk)));
    }
    const live = [...J.runs.values()].filter(isLive).length;
    const r = $('#stRun');
    r.hidden = !(J.runs.size || isJava(t));
    r.textContent = live ? `▶ 執行中 ${live}` : '▶ 執行';
    r.classList.toggle('on', !$('#runPanel').hidden);
    r.title = `執行與偵錯面板${kl('javaPanel')}`;
    if (window.JavaLspUI) window.JavaLspUI.renderStatus();
    else if (window.LspUI) window.LspUI.renderStatus();
  }

  /** 儲存專案狀態：中斷點（專案相對路徑） */
  function stateOf() {
    const out = {};
    for (const [file, set] of J.bps) {
      const rel = relOf(file);
      if (rel !== null && set.size) out[rel] = [...set].sort((a, b) => a - b);
    }
    return out;
  }

  /** 切換專案：換成新專案的中斷點，並通知後端 */
  function loadState(bps) {
    for (const file of J.bps.keys()) td.invoke('javaBreakpoints', { file, lines: [] }).catch(() => {});
    J.bps.clear();
    J.verified.clear();
    if (bps && typeof bps === 'object') {
      for (const [rel, lines] of Object.entries(bps)) {
        if (!Array.isArray(lines)) continue;
        const file = absOf(rel);
        J.bps.set(file, new Set(lines.map(Number).filter((n) => n > 0)));
        sendBps(file);
      }
    }
    J.env = null;
    loadEnv().catch(() => {});
  }

  const saveStateSoon = () => { if (typeof window.saveStateSoon === 'function') window.saveStateSoon(); };

  /* ───────────── 綁定 ───────────── */

  function bind() {
    td.on('javaRun', onRun);
    td.on('javaOutput', onOutput);
    td.on('javaDebug', (e) => onDebug(e).catch(fail));
    td.on('javaTests', onTests);
    td.on('javaDiagnostics', onDiagnostics);
    td.on('javaJdkDownloadProgress', (p) => {
      const btn = $('#jeDlJdk');
      const prog = $('#jeJdkProg');
      const bar = $('#jeJdkProgBar');
      if (prog) prog.hidden = false;
      if (bar) bar.style.width = `${p && p.percent != null ? p.percent : 20}%`;
      if (btn && p) {
        btn.textContent = p.phase === 'extracting' ? '解壓縮中…' : `下載中 ${p.percent != null ? `${p.percent}%` : ''}`;
      }
    });

    $('#rpTabs').addEventListener('click', (e) => {
      const x = e.target.closest('[data-close]');
      if (x) {
        const id = Number(x.dataset.close);
        const r = J.runs.get(id);
        if (r && isLive(r)) stop(id).catch(fail);
        J.runs.delete(id);
        J.order = J.order.filter((n) => n !== id);
        if (J.cur === id) J.cur = J.order[J.order.length - 1] || null;
        renderHead(); renderBody(); renderStatus();
        return;
      }
      const b = e.target.closest('[data-run]');
      if (b) select(Number(b.dataset.run));
    });
    $('#rpViews').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) { J.view = b.dataset.view; renderHead(); renderBody(); } });
    const act = (id, fn) => { $(id).onclick = () => Promise.resolve(fn()).catch(fail); };
    act('#rpRerun', () => rerun(false));
    act('#rpRedebug', () => rerun(true));
    act('#rpStop', () => stop());
    act('#rpResume', () => debugOp('resume'));
    act('#rpPause', () => debugOp('pause'));
    act('#rpStepOver', () => debugOp('over'));
    act('#rpStepInto', () => debugOp('into'));
    act('#rpStepOut', () => debugOp('out'));
    act('#rpRunTo', () => debugOp('runTo'));
    act('#rpEnv', () => openEnv());
    act('#rpClear', async () => {
      for (const id of [...J.order]) {
        const r = J.runs.get(id);
        if (!isLive(r)) { J.runs.delete(id); J.order = J.order.filter((n) => n !== id); }
      }
      if (!J.runs.has(J.cur)) J.cur = J.order[J.order.length - 1] || null;
      await td.invoke('javaClearRuns');
      renderHead(); renderBody(); renderStatus();
    });
    act('#rpClose', () => showPanel(false));
    $('#rp-console').addEventListener('click', (e) => { const a = e.target.closest('a.src'); if (a) openSource(a).catch(fail); });
    $('#rp-tests').addEventListener('click', (e) => {
      const a = e.target.closest('a.src');
      if (a) { openSource(a).catch(fail); return; }
      const row = e.target.closest('.tr');
      if (row) openTest(row).catch(fail);
    });
    $('#rp-debug').addEventListener('click', (e) => {
      const f = e.target.closest('[data-frame]');
      const r = J.runs.get(J.cur);
      if (f && r) gotoFrame(r, Number(f.dataset.frame)).catch(fail);
    });
    $('#rpInput').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      const text = `${e.target.value}\n`;
      e.target.value = '';
      const r = J.runs.get(J.cur);
      if (!r) return;
      onOutput({ runId: r.info.runId, stream: 'in', text });
      td.invoke('javaInput', { runId: r.info.runId, text }).catch(fail);
    });
    // 面板高度
    const setH = (h) => document.documentElement.style.setProperty('--run-h', `${Math.max(90, Math.min(innerHeight * 0.8, h))}px`);
    setH(store.get('runH', 240));
    $('#runSplit').addEventListener('mousedown', (e) => {
      e.preventDefault();
      const y0 = e.clientY;
      const h0 = $('#runPanel').getBoundingClientRect().height;
      const move = (ev) => setH(h0 + y0 - ev.clientY);
      const up = (ev) => {
        removeEventListener('mousemove', move);
        removeEventListener('mouseup', up);
        store.set('runH', Math.max(90, h0 + y0 - ev.clientY));
      };
      addEventListener('mousemove', move);
      addEventListener('mouseup', up);
    });
    $('#stJava').onclick = () => openEnv().catch(fail);
    $('#stRun').onclick = () => showPanel();
    // Java 環境對話框
    $('#jeForm').onsubmit = (e) => { e.preventDefault(); saveEnv().catch(fail); };
    $('#jeCancel').onclick = closeEnv;
    $('#jeAdd').onclick = () => addJdk().catch(fail);
    $('#jeRefresh').onclick = async () => { await loadEnv(true); await openEnv(); notice(`找到 ${J.env.jdks.filter((j) => !j.missing).length} 個 JDK`); };
    $('#jeDlJdk').onclick = () => downloadJdk().catch(fail);
    $('#jeCacheWarm').onclick = () => warmupCache().catch(fail);
    $('#jeCacheClearLsp').onclick = () => clearCache(['jdtls']).catch(fail);
    $('#jeCacheClearSym').onclick = () => clearCache(['symbols']).catch(fail);
    $('#jeCacheClearRun').onclick = () => clearCache(['projectRun']).catch(fail);
    $('#jeCacheClearAll').onclick = () => clearCache(['all']).catch(fail);
    $('#jeAttach').onclick = () => attach().catch(fail);
    $('#jeMvn').onclick = () => { closeEnv(); syncMaven().catch(fail); };
    $('#javaEnv').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeEnv(); } });
    // 行號列的右鍵選單
    $('#stage').addEventListener('contextmenu', (e) => {
      const t = codeTab();
      if (t && e.target === t.view.ta && gutterMenu(e, t.view)) e.stopPropagation();
    }, true);
    if (store.get('runPanel', false)) showPanel(true);
  }

  window.JavaUI = {
    decorate, gutterDown, toggleBreakpointAtCaret, runAtCaret, rerun, stopAll, debugOp, showPanel, openEnv,
    renderStatus, renderHead, selectView: (view) => { J.view = view; showPanel(true); }, stateOf, loadState, isJava,
    paused: () => !!pausedRun(),
    debugging: () => [...J.runs.values()].some((r) => r.info.debug && isLive(r)),
    _state: J,
  };
  bind();
})();
