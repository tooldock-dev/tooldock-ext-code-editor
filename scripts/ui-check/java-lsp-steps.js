'use strict';
/**
 * Java LSP 真實畫面操作測試（Playwright + Chromium + 真正的後端 + 真實 Eclipse jdt.ls）。
 *
 * 執行方式：
 *   NODE_PATH=<playwright所在node_modules> node scripts/ui-check/harness.js <Java專案資料夾> <截圖資料夾> scripts/ui-check/java-lsp-steps.js
 */
const fs = require('fs');
const path = require('path');

function assert(cond, msg) {
  if (!cond) throw new Error(`斷言失敗：${msg}`);
}

async function placeCaret(page, needle, offset = 0) {
  const pos = await page.evaluate(([n, off]) => {
    const t = codeTab();
    if (!t || !t.view) throw new Error('沒有開啟的程式碼分頁');
    const text = t.view.ta.value;
    const i = text.indexOf(n);
    if (i < 0) throw new Error(`找不到文字：${n}`);
    const p = i + off;
    t.view.ta.focus();
    t.view.ta.setSelectionRange(p, p);
    t.view.onCaret();
    t.view.reveal(true);
    return p;
  }, [needle, offset]);
  return pos;
}

async function setTabText(page, text) {
  await page.evaluate((val) => {
    const t = codeTab();
    const ta = t.view.ta;
    ta.focus();
    ta.value = val;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    t.view.render(true);
  }, text);
}

module.exports = async (page, out) => {
  fs.mkdirSync(out, { recursive: true });
  const root = process.argv[2];
  const pkgDir = path.join(root, 'src', 'main', 'java', 'demo');
  const appFile = path.join(pkgDir, 'App.java');
  const greeterFile = path.join(pkgDir, 'Greeter.java');
  const formalFile = path.join(pkgDir, 'FormalGreeter.java');
  const casualFile = path.join(pkgDir, 'CasualGreeter.java');
  const otherFile = path.join(pkgDir, 'Other.java');
  const cleanApp = fs.readFileSync(appFile, 'utf8');

  const log = (msg) => console.log(`[UI] ${msg}`);

  // 1. 開啟 App.java 並從「Java 環境」介面啟動 LSP
  log('1. 開啟 App.java 並透過「Java 環境」啟動 jdt.ls…');
  await page.evaluate((f) => openFile(f), appFile);
  await page.waitForSelector('#stLsp:not([hidden])', { timeout: 10000 });
  const initBtnText = await page.textContent('#stLsp');
  assert(initBtnText.includes('LSP'), `#stLsp 文字異常：${initBtnText}`);

  await page.click('#stJava');
  await page.waitForSelector('#javaEnv:not([hidden])', { timeout: 10000 });
  await page.waitForFunction(() => {
    const s = document.querySelector('#jeLspServer');
    const j = document.querySelector('#jeLspJava');
    return s && !s.textContent.includes('檢查中') && j && !j.textContent.includes('檢查中');
  }, null, { timeout: 15000 });
  // 驗證下載 JDK 與快取管理介面存在且運作正常
  assert(await page.isVisible('#jeDlVer'), '應顯示 JDK 下載版本選單');
  assert(await page.isVisible('#jeDlJdk'), '應顯示下載 JDK 按鈕');
  await page.waitForFunction(() => {
    const el = document.querySelector('#jeCacheInfo');
    return el && el.textContent.includes('合計可清理');
  }, null, { timeout: 10000 });
  await page.click('#jeCacheWarm');
  await page.waitForFunction(() => document.querySelector('#stNotice').textContent.includes('背景預熱'), null, { timeout: 5000 });
  log(`   快取資訊：${await page.textContent('#jeCacheInfo')}`);
  const srvTxt = await page.textContent('#jeLspServer');
  const jreTxt = await page.textContent('#jeLspJava');
  log(`   偵測：${srvTxt} ｜ ${jreTxt}`);
  assert(!srvTxt.includes('未偵測到'), `未偵測到 jdt.ls：${srvTxt}`);
  assert(!jreTxt.includes('未偵測到'), `未偵測到 Java 21+：${jreTxt}`);

  await page.click('#jeLspStart');
  await page.waitForTimeout(300);
  await page.click('#jeCancel');
  await page.waitForSelector('#stLsp.ready', { timeout: 90000 });
  log('   ✔ LSP 已就緒');

  // 2. 即時診斷 UI（警告 + 輸入錯誤 → 顯示紅行與狀態列錯誤數 → 還原）
  log('2. 測試即時診斷標示…');
  await page.waitForSelector('.view.code:not([hidden]) .l.lsp-warn', { timeout: 20000 });
  const warnText = await page.textContent('#stLsp');
  assert(warnText.includes('⚠'), `狀態列應顯示警告數，實際：${warnText}`);

  await placeCaret(page, 'App app = new App();', 0);
  await page.keyboard.type('int broken = "oops";');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.view.code:not([hidden]) .l.lsp-err', { timeout: 20000 });
  await page.waitForSelector('.view.code:not([hidden]) .gm.lsp-d.error', { timeout: 10000 });
  const errBtnText = await page.textContent('#stLsp');
  assert(errBtnText.includes('✖'), `狀態列應顯示錯誤數，實際：${errBtnText}`);
  await page.screenshot({ path: path.join(out, '01-diagnostics.png') });
  log(`   ✔ 偵測到錯誤與警告：${errBtnText}`);

  await setTabText(page, cleanApp);
  await page.waitForFunction(() => !document.querySelector('.view.code:not([hidden]) .l.lsp-err'), null, { timeout: 20000 });
  log('   ✔ 修復後錯誤標示消失');

  // 3. Hover 懸停說明（Alt+I，驗證 Markdown 已渲染）
  log('3. 測試 Hover Markdown 說明（Alt+I）…');
  await placeCaret(page, 'greeter.greet(', 'greeter.'.length + 1);
  await page.keyboard.press('Alt+i');
  await page.waitForSelector('#lspHover:not([hidden])', { timeout: 15000 });
  const hoverHtml = await page.innerHTML('#lspHover');
  const hoverText = await page.textContent('#lspHover');
  assert(hoverText.includes('greet') && hoverText.includes('String'), `Hover 內容異常：${hoverText}`);
  assert(hoverHtml.includes('hv-code') && !hoverText.includes('```'), `Hover 應渲染 Markdown 程式碼區塊，實際：${hoverHtml}`);
  await page.screenshot({ path: path.join(out, '02-hover.png') });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#lspHover').hidden, null, { timeout: 5000 });
  log('   ✔ Hover Markdown 顯示與 Escape 關閉正常');

  // 3b. Signature Help 參數提示（輸入 greeter.greet(）
  log('3b. 測試參數提示（Signature Help）…');
  await placeCaret(page, 'String msg = greeter.greet(names.get(0));', 'String msg = greeter.greet(names.get(0));'.length);
  await page.keyboard.press('Enter');
  await page.keyboard.type('greeter.greet(');
  await page.waitForSelector('#lspSig:not([hidden])', { timeout: 15000 });
  const sigText = await page.textContent('#lspSig');
  assert(sigText.includes('greet(') && sigText.includes('name'), `參數提示內容異常：${sigText}`);
  await page.screenshot({ path: path.join(out, '08-signature.png') });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#lspSig').hidden, null, { timeout: 5000 });
  await setTabText(page, cleanApp);
  await page.waitForTimeout(300);
  log('   ✔ Signature Help 顯示與 Escape 關閉正常');

  // 4. 自動完成（輸入 greeter. → 彈出選單 → 鍵盤確認）
  log('4. 測試自動完成（greeter.）…');
  await placeCaret(page, 'String msg = greeter.greet(names.get(0));', 'String msg = greeter.greet(names.get(0));'.length);
  await page.keyboard.press('Enter');
  await page.keyboard.type('greeter.');
  await page.waitForSelector('#lspComp:not([hidden]) .lc', { timeout: 20000 });
  const compLabels = await page.$$eval('#lspComp .lc .nm', (els) => els.map((e) => e.textContent));
  assert(compLabels.some((l) => l.startsWith('greet')), `自動完成應包含 greet，實際：${compLabels.slice(0, 10).join(', ')}`);
  await page.screenshot({ path: path.join(out, '03-autocomplete.png') });

  // 移動選取到 greet 項目並按 Enter 接受
  const greetIdx = compLabels.findIndex((l) => l.startsWith('greet'));
  for (let i = 0; i < greetIdx; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('#lspComp').hidden, null, { timeout: 5000 });
  await page.waitForTimeout(400);
  const afterComp = await page.evaluate(() => codeTab().view.ta.value);
  assert(afterComp.includes('greeter.greet(') && afterComp.split('greeter.greet').length >= 3, `接受自動完成後應插入 greeter.greet，實際：\n${afterComp}`);
  log(`   ✔ 自動完成列出 ${compLabels.length} 項並成功插入 greet`);
  await setTabText(page, cleanApp);
  await page.waitForTimeout(350);

  // 5. 跳到定義（F12 原始碼 + JDK jdt:// 虛擬分頁）
  log('5. 測試跳到定義（F12：原始碼 + jdt://）…');
  await placeCaret(page, 'greeter.greet(', 'greeter.'.length + 1);
  await page.keyboard.press('F12');
  await page.waitForFunction(() => codeTab() && codeTab().name === 'Greeter.java', null, { timeout: 15000 });
  log('   ✔ F12 跳到 Greeter.java');

  await page.evaluate((f) => openFile(f), appFile);
  await page.waitForFunction(() => codeTab() && codeTab().name === 'App.java', null, { timeout: 10000 });
  await placeCaret(page, 'String msg', 1);
  await page.keyboard.press('F12');
  await page.waitForFunction(() => activeTab() && activeTab().jdtUri && activeTab().jdtUri.startsWith('jdt:'), null, { timeout: 15000 });
  const virtualInfo = await page.evaluate(() => {
    const t = activeTab();
    return { name: t.name, jdtUri: t.jdtUri, readOnly: t.readOnly, file: t.file, hasString: t.view.ta.value.includes('class String') };
  });
  assert(virtualInfo.readOnly === true && virtualInfo.file === null && virtualInfo.hasString, `jdt:// 虛擬分頁異常：${JSON.stringify(virtualInfo)}`);
  await page.screenshot({ path: path.join(out, '04-jdk-definition.png') });
  await page.click('.tab.on .x');
  await page.waitForTimeout(200);
  log(`   ✔ F12 開啟 JDK 虛擬分頁：${virtualInfo.name}`);

  // 6. 尋找參考（Shift+F12）
  log('6. 測試尋找參考（Shift+F12）…');
  await page.evaluate((f) => openFile(f), greeterFile);
  await page.waitForFunction(() => codeTab() && codeTab().name === 'Greeter.java', null, { timeout: 10000 });
  await placeCaret(page, 'String greet(', 'String '.length + 1);
  await page.keyboard.press('Shift+F12');
  await page.waitForFunction(() => {
    const pane = document.querySelector('#searchPane');
    const res = document.querySelector('#sResults');
    return pane && !pane.hidden && res && res.textContent.includes('App.java');
  }, null, { timeout: 15000 });
  const refTxt = await page.textContent('#sResults');
  assert(refTxt.includes('App.java'), `參考結果應包含 App.java：${refTxt}`);
  assert(!refTxt.includes('Other.java'), `參考結果不應包含 Other.java：${refTxt}`);
  await page.screenshot({ path: path.join(out, '05-references.png') });
  log('   ✔ 參考清單只含 App.java，排除 Other.java');

  // 7. 呼叫階層（Alt+Shift+H）
  log('7. 測試呼叫階層（Alt+Shift+H）…');
  await placeCaret(page, 'String greet(', 'String '.length + 1);
  await page.keyboard.press('Alt+Shift+h');
  await page.waitForFunction(() => {
    const pane = document.querySelector('#callsPane');
    const list = document.querySelector('#callsList');
    return pane && !pane.hidden && list && list.textContent.includes('run');
  }, null, { timeout: 15000 });
  const callsTxt = await page.textContent('#callsList');
  assert(callsTxt.includes('run'), `呼叫階層應包含 run：${callsTxt}`);
  assert(!callsTxt.includes('callOther'), `呼叫階層不應包含 callOther：${callsTxt}`);
  await page.screenshot({ path: path.join(out, '06-call-hierarchy.png') });
  log('   ✔ 呼叫階層顯示 App#run，排除 Other#callOther');

  // 7b. 呼叫階層切換為 Outgoing（改看呼叫了誰）
  log('7b. 測試呼叫階層 Outgoing 切換…');
  await page.click('#callsHead [data-act=toggleDir]');
  await page.waitForFunction(() => document.querySelector('#callsHead').textContent.includes('呼叫了誰'), null, { timeout: 10000 });
  log('   ✔ 呼叫階層已切換為 Outgoing');

  // 7c. 跳到實作（Mod+F12 on Greeter#greet）
  log('7c. 測試跳到實作（Mod+F12）…');
  await placeCaret(page, 'String greet(', 'String '.length + 1);
  await page.keyboard.press('Meta+F12');
  await page.waitForSelector('#defPick:not([hidden])', { timeout: 15000 });
  const implPickTxt = await page.textContent('#defPick');
  assert(implPickTxt.includes('FormalGreeter.java') && implPickTxt.includes('CasualGreeter.java'), `實作清單異常：${implPickTxt}`);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#defPick').hidden, null, { timeout: 5000 });
  log('   ✔ 跳到實作列出 FormalGreeter 與 CasualGreeter');

  // 7d. 跳到型別定義（Alt+F12 on greeter in App.java）
  log('7d. 測試跳到型別定義（Alt+F12）…');
  await page.evaluate((f) => openFile(f), appFile);
  await page.waitForFunction(() => codeTab() && codeTab().name === 'App.java', null, { timeout: 10000 });
  await placeCaret(page, 'greeter.greet(', 2);
  await page.keyboard.press('Alt+F12');
  await page.waitForFunction(() => codeTab() && codeTab().name === 'Greeter.java', null, { timeout: 15000 });
  log('   ✔ 跳到型別定義開啟 Greeter.java');

  // 7e. 檔案大綱（Mod+Shift+O）與工作區符號（Mod+T）
  log('7e. 測試檔案大綱（LSP）與工作區符號…');
  await page.evaluate((f) => openFile(f), appFile);
  await page.waitForFunction(() => codeTab() && codeTab().name === 'App.java', null, { timeout: 10000 });
  await page.evaluate(() => codeTab().view.ta.focus());
  await page.keyboard.press('Meta+Shift+o');
  await page.waitForFunction(() => document.querySelector('#symList').textContent.includes('Java LSP'), null, { timeout: 15000 });
  await page.keyboard.press('Escape');
  await page.evaluate(() => codeTab().view.ta.focus());
  await page.keyboard.press('Meta+t');
  await page.keyboard.type('FormalGreeter');
  await page.waitForFunction(() => document.querySelector('#symList').textContent.includes('FormalGreeter.java'), null, { timeout: 15000 });
  await page.keyboard.press('Escape');
  log('   ✔ 檔案大綱與工作區符號整合正常');

  // 7f. 格式化（Alt+Shift+F）
  log('7f. 測試程式碼格式化（Alt+Shift+F）…');
  await page.evaluate((f) => openFile(f), appFile);
  await page.waitForFunction(() => codeTab() && codeTab().name === 'App.java', null, { timeout: 10000 });
  await setTabText(page, cleanApp.replace('App app = new App();', 'App   app=new   App();'));
  await page.waitForTimeout(300);
  await page.keyboard.press('Alt+Shift+f');
  await page.waitForFunction(() => codeTab().view.ta.value.includes('App app = new App();'), null, { timeout: 15000 });
  await setTabText(page, cleanApp);
  await page.waitForTimeout(250);
  log('   ✔ 格式化修正空白與對齊成功');

  // 7g. 問題面板（Mod+Shift+M）與跳到問題（Alt+F8）
  log('7g. 測試問題面板與跳到下一個問題…');
  await page.keyboard.press('Meta+Shift+m');
  await page.waitForSelector('#rp-problems:not([hidden]) .pb-row', { timeout: 15000 });
  await page.screenshot({ path: path.join(out, '09-problems.png') });
  await page.keyboard.press('Alt+F8');
  await page.waitForFunction(() => document.querySelector('#stNotice').textContent.includes('警告') || document.querySelector('#stNotice').textContent.includes('錯誤'), null, { timeout: 10000 });
  log('   ✔ 問題面板顯示與 Alt+F8 跳轉正常');

  // 8. 整理 Import（Alt+Shift+O）
  log('8. 測試整理 Import（Alt+Shift+O）…');
  await page.evaluate((f) => openFile(f), appFile);
  await page.waitForFunction(() => codeTab() && codeTab().name === 'App.java', null, { timeout: 10000 });
  await page.evaluate(() => codeTab().view.ta.focus());
  await page.keyboard.press('Alt+Shift+o');
  await page.waitForFunction(() => {
    const t = codeTab();
    return t && !t.view.ta.value.includes('java.util.Date') && t.view.ta.value.includes('java.util.List');
  }, null, { timeout: 15000 });
  log('   ✔ Alt+Shift+O 已移除未使用的 java.util.Date 並保留 List');

  // 9. 重新命名符號（F2 Modal + 跨檔更新 + 復原橫幅）
  log('9. 測試重新命名符號（F2）…');
  await page.evaluate((f) => openFile(f), greeterFile);
  await page.waitForFunction(() => codeTab() && codeTab().name === 'Greeter.java', null, { timeout: 10000 });
  await placeCaret(page, 'String greet(', 'String '.length + 1);
  await page.keyboard.press('F2');
  await page.waitForSelector('#modal:not([hidden])', { timeout: 10000 });
  const modalTitle = await page.textContent('#modalTitle');
  const modalVal = await page.inputValue('#modalInput');
  assert(modalTitle.includes('重新命名'), `Modal 標題異常：${modalTitle}`);
  assert(modalVal === 'greet', `Modal 預設值異常：${modalVal}`);
  await page.fill('#modalInput', 'sayHello');
  await page.click('#modalOk');

  await page.waitForFunction(() => {
    const banner = document.querySelector('#banner');
    const t = st.tabs.find((x) => x.name === 'Greeter.java');
    return banner && !banner.hidden && t && t.view.ta.value.includes('sayHello');
  }, null, { timeout: 20000 });
  const appRenamed = await page.evaluate(() => st.tabs.find((x) => x.name === 'App.java').view.ta.value);
  assert(appRenamed.includes('greeter.sayHello('), 'App.java 應更新為 greeter.sayHello(');
  assert(appRenamed.includes('new Other().greet('), 'App.java 中的 Other.greet 不得改名');
  assert(fs.readFileSync(formalFile, 'utf8').includes('sayHello'), 'FormalGreeter.java 應更新為 sayHello');
  assert(fs.readFileSync(casualFile, 'utf8').includes('sayHello'), 'CasualGreeter.java 應更新為 sayHello');
  assert(fs.readFileSync(otherFile, 'utf8').includes('String greet('), 'Other.java 不得改名');
  await page.screenshot({ path: path.join(out, '07-rename-banner.png') });
  log('   ✔ Rename 跨檔更新精確，復原橫幅已出現');

  // 點擊橫幅上的復原硬碟變更
  await page.click('#banner button');
  await page.waitForFunction(() => document.querySelector('#stNotice').textContent.includes('已復原'), null, { timeout: 10000 });
  assert(fs.readFileSync(formalFile, 'utf8').includes('String greet('), '復原後 FormalGreeter.java 應回到 greet');
  assert(fs.readFileSync(casualFile, 'utf8').includes('String greet('), '復原後 CasualGreeter.java 應回到 greet');
  log('   ✔ 硬碟變更復原成功');

  // 10. 編輯區右鍵選單與狀態列停止 LSP
  log('10. 測試右鍵選單與狀態列停止 LSP…');
  await page.evaluate((f) => openFile(f), appFile);
  await page.waitForFunction(() => codeTab() && codeTab().name === 'App.java', null, { timeout: 10000 });
  const taBox = await page.locator('.view.code:not([hidden]) textarea').boundingBox();
  await page.mouse.click(taBox.x + 220, taBox.y + 120, { button: 'right' });
  await page.waitForSelector('#ctxMenu:not([hidden])', { timeout: 5000 });
  const ctxText = await page.textContent('#ctxMenu');
  assert(ctxText.includes('跳到定義') && ctxText.includes('重新命名符號'), `右鍵選單缺少 LSP 項目：${ctxText}`);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#ctxMenu').hidden, null, { timeout: 5000 });

  await page.click('#stLsp');
  await page.waitForSelector('#ctxMenu:not([hidden])', { timeout: 5000 });
  await page.locator('#ctxMenu button', { hasText: '停止 Java LSP' }).click();
  await page.waitForFunction(() => !document.querySelector('#stLsp').classList.contains('ready'), null, { timeout: 15000 });
  log('   ✔ 右鍵選單與停止 LSP 正常');
  log('🎉 全部 10 項真實瀏覽器操作測試通過！');
};
