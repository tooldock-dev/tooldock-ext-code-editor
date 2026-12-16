const path = require('path');
module.exports = async (page, out) => {
  const file = path.join(process.argv[2], 'spring-context/src/main/java/org/springframework/context/support/AbstractApplicationContext.java');
  await page.evaluate((f) => openFile(f), file);
  await page.waitForTimeout(600);
  // 游標放到 refresh() 方法定義
  const pos = await page.evaluate(() => { const t = codeTab(); const i = t.view.ta.value.indexOf('public void refresh() throws'); const p = i + 'public void '.length; t.view.ta.focus(); t.view.ta.setSelectionRange(p, p); t.view.onCaret(); t.view.reveal(true); return p; });
  console.log('caret', pos);
  const t0 = Date.now();
  await page.keyboard.press('Alt+Shift+H');
  await page.waitForFunction(() => document.querySelector('#callsHead .ch-sub') && !document.querySelector('#callsHead .ch-sub').textContent.includes('搜尋中'), null, { timeout: 30000 });
  console.log('呼叫階層第一次（含建立索引）ms', Date.now() - t0, await page.textContent('#callsHead'));
  // 展開第一個節點
  await page.click('#callsList .ch-node .tw');
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/calls.png` });
  console.log('節點數', await page.$$eval('#callsList .ch-node', (a) => a.length), (await page.$$eval('#callsList .ch-node', (a) => a.slice(0, 6).map((x) => x.textContent))).join(' | '));
  // 第二次（索引已建立）
  await page.evaluate(() => { const t = codeTab(); t.view.ta.focus(); });
  const t1 = Date.now();
  await page.click('#callsHead [data-act=refresh]');
  await page.waitForFunction(() => !document.querySelector('#callsHead .ch-sub').textContent.includes('搜尋中'));
  console.log('呼叫階層第二次 ms', Date.now() - t1, await page.textContent('#callsHead .ch-sub'));
  // 符號搜尋
  await page.evaluate(() => codeTab().view.ta.focus());
  await page.keyboard.press('Control+T');
  await page.keyboard.type('DefaultListableBeanFactory.getB');
  await page.waitForTimeout(900);
  console.log('符號搜尋：', await page.textContent('#symList .label'), (await page.$$eval('#symList .dp .row1', (a) => a.slice(0, 4).map((x) => x.textContent))).join(' | '));
  await page.screenshot({ path: `${out}/symbols.png` });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  console.log('開啟後的分頁：', await page.evaluate(() => basename(codeTab().file) + ':' + codeTab().view.caretLine()));
  // 檔案大綱
  await page.keyboard.press('Control+Shift+O');
  await page.waitForTimeout(300);
  await page.keyboard.type('getBean');
  await page.waitForTimeout(300);
  console.log('大綱：', await page.textContent('#symList .label'));
  await page.screenshot({ path: `${out}/outline.png` });
  await page.keyboard.press('Escape');
  // 跨檔案搜尋（索引）
  await page.keyboard.press('Control+Shift+F');
  await page.fill('#sQuery', 'resolveEmbeddedValue');
  const t2 = Date.now();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500);
  console.log('搜尋列：', await page.textContent('#sBar'), Date.now() - t2);
};
