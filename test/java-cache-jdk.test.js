'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const jdkInstall = require('../backend/java/jdk-install');
const jdks = require('../backend/java/jdks');
const cache = require('../backend/cache');

const makeTmp = (prefix = 'cache-jdk-test-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const sha1Prefix = (s, len) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, len);

function makeFakeJdk(dir, version = '21.0.5', macLayout = false) {
  const home = macLayout ? path.join(dir, 'Contents', 'Home') : dir;
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  const javaBin = path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  const javacBin = path.join(home, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac');
  fs.writeFileSync(javaBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
  fs.writeFileSync(javacBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'release'), `JAVA_VERSION="${version}"\nIMPLEMENTOR="Eclipse Adoptium"\n`);
  return home;
}

test('jdk-install：Adoptium 下載網址與 macOS Contents/Home 結構偵測', () => {
  assert.match(jdkInstall.adoptiumUrl(21, 'darwin', 'arm64'), /\/21\/ga\/mac\/aarch64\/jdk\/hotspot/);
  assert.match(jdkInstall.adoptiumUrl(17, 'linux', 'x64'), /\/17\/ga\/linux\/x64\/jdk\/hotspot/);
  assert.match(jdkInstall.adoptiumUrl(8, 'win32', 'x64'), /\/8\/ga\/windows\/x64\/jdk\/hotspot/);

  const prev = process.env.TOOLDOCK_JDK_URL_TEMPLATE;
  process.env.TOOLDOCK_JDK_URL_TEMPLATE = 'http://mirror.local/jdk-{feature}-{os}-{arch}.tar.gz';
  try {
    assert.equal(jdkInstall.adoptiumUrl(21, 'darwin', 'arm64'), 'http://mirror.local/jdk-21-mac-aarch64.tar.gz');
  } finally {
    if (prev === undefined) delete process.env.TOOLDOCK_JDK_URL_TEMPLATE;
    else process.env.TOOLDOCK_JDK_URL_TEMPLATE = prev;
  }

  const tmp = makeTmp();
  try {
    const macExtract = path.join(tmp, 'extract-mac');
    const expectedHome = makeFakeJdk(path.join(macExtract, 'jdk-21.0.5+11'), '21.0.5', true);
    assert.equal(jdkInstall.locateJdkHome(macExtract), expectedHome);

    const stdExtract = path.join(tmp, 'extract-std');
    const expectedStd = makeFakeJdk(path.join(stdExtract, 'jdk-17.0.10'), '17.0.10', false);
    assert.equal(jdkInstall.locateJdkHome(stdExtract), expectedStd);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('jdk-install：downloadJdk 可從本機 HTTP 下載、轉址、解壓縮並讓 jdks.discover 找到', async () => {
  const tmp = makeTmp();
  const fixture = path.join(tmp, 'fixture');
  const dataDir = path.join(tmp, 'data');
  makeFakeJdk(path.join(fixture, 'jdk-21.0.5+11'), '21.0.5', process.platform === 'darwin');
  const archive = path.join(tmp, 'temurin-21.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', fixture, '.']);
  const payload = fs.readFileSync(archive);

  const server = http.createServer((req, res) => {
    if (req.url === '/go') {
      res.writeHead(302, { Location: '/jdk.tar.gz' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': payload.length });
    res.end(payload);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const phases = [];
  try {
    const installed = await jdkInstall.downloadJdk({
      dataDir,
      feature: 21,
      url: `http://127.0.0.1:${port}/go`,
      onProgress: (p) => phases.push(p.phase),
    });
    assert.equal(installed.feature, 21);
    assert.equal(installed.version, '21.0.5');
    assert.equal(installed.javac, true);
    assert.equal(installed.managed, true);
    assert.ok(phases.includes('downloading'));
    assert.ok(phases.includes('extracting'));

    jdks.configure({ managedDir: path.join(dataDir, 'jdks') });
    const discovered = await jdks.discover();
    assert.ok(discovered.some((j) => j.home === installed.home), 'jdks.discover 應自動找到下載的 JDK');
    await assert.rejects(() => jdkInstall.downloadJdk({ dataDir, feature: 19 }), /不支援下載 JDK 19/);
  } finally {
    jdks.configure({ managedDir: null });
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cache：inspect、分項與全部清除（保留下載元件與專案設定）、prune 清理殘留與過期項目', async () => {
  const tmp = makeTmp();
  const dataDir = path.join(tmp, 'data');
  const projectRoot = path.join(tmp, 'proj');
  const staleRoot = path.join(tmp, 'old-proj');

  const write = (p, content) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };

  // 可清理的快取
  const activeSym = path.join(dataDir, 'symbols', `${sha1Prefix(projectRoot, 20)}.json`);
  const staleSym = path.join(dataDir, 'symbols', `${sha1Prefix(staleRoot, 20)}.json`);
  write(activeSym, 'a'.repeat(100));
  write(staleSym, 'b'.repeat(200));
  const oldTime = new Date(Date.now() - 40 * 86400 * 1000);
  fs.utimesSync(staleSym, oldTime, oldTime);

  write(path.join(dataDir, 'javacd', 'abc', 'JavacServer.class'), 'c'.repeat(150));
  const activeWs = path.join(dataDir, 'jdtls', 'workspaces', sha1Prefix(projectRoot, 16), 'meta');
  const staleWs = path.join(dataDir, 'jdtls', 'workspaces', sha1Prefix(staleRoot, 16));
  write(activeWs, 'd'.repeat(120));
  write(path.join(staleWs, 'meta'), 'e'.repeat(120));
  fs.utimesSync(staleWs, oldTime, oldTime);
  write(path.join(dataDir, 'jdtls', 'config', 'cfg1', 'config.ini'), 'f'.repeat(80));
  write(path.join(projectRoot, '.devloop', 'run', 'classes', 'A.class'), 'g'.repeat(90));

  // 必須保留的下載元件與專案設定檔
  const jdtlsBin = path.join(dataDir, 'jdtls', 'current', 'plugins', 'launcher.jar');
  const jdkBin = path.join(dataDir, 'jdks', 'temurin-21', 'bin', 'java');
  const devloopProps = path.join(projectRoot, '.devloop', 'devloop.properties');
  write(jdtlsBin, 'keep-jdtls');
  write(jdkBin, 'keep-jdk');
  write(devloopProps, 'javaHome=/some/jdk\n');

  // 殘留暫存檔
  const orphanPart = path.join(dataDir, 'jdks', 'download-21.part');
  const orphanExtract = path.join(dataDir, 'jdtls', 'extract-123', 'tmp');
  write(orphanPart, 'partial');
  write(orphanExtract, 'tmp');

  try {
    const infoBefore = cache.inspect({ dataDir, projectRoot });
    assert.equal(infoBefore.symbols.bytes, 300);
    assert.equal(infoBefore.javacd.bytes, 150);
    assert.equal(infoBefore.jdtls.bytes, 320);
    assert.equal(infoBefore.projectRun.bytes, 90);
    assert.equal(infoBefore.totalBytes, 860);
    assert.ok(infoBefore.downloads.jdtlsBin.bytes > 0);
    assert.ok(infoBefore.downloads.jdks.bytes > 0);

    // prune 只刪殘留與超過 30 天的舊快取
    const pruned = cache.prune({ dataDir, activeRoots: [projectRoot], maxAgeDays: 30 });
    assert.ok(pruned.removed >= 4);
    assert.equal(fs.existsSync(orphanPart), false);
    assert.equal(fs.existsSync(orphanExtract), false);
    assert.equal(fs.existsSync(staleSym), false);
    assert.equal(fs.existsSync(staleWs), false);
    assert.equal(fs.existsSync(activeSym), true);
    assert.equal(fs.existsSync(activeWs), true);

    // 清除全部快取：驗證 hook 被呼叫、下載元件與專案設定完整保留
    const hooksCalled = [];
    const cleared = await cache.clear({
      scopes: ['all'],
      dataDir,
      projectRoot,
      hooks: {
        beforeClearSymbols: () => hooksCalled.push('symbols'),
        beforeClearJavacd: () => hooksCalled.push('javacd'),
        beforeClearJdtls: () => hooksCalled.push('jdtls'),
      },
    });
    assert.deepEqual(hooksCalled.sort(), ['javacd', 'jdtls', 'symbols']);
    assert.equal(cleared.info.totalBytes, 0);
    assert.equal(fs.existsSync(jdtlsBin), true, '官方 jdt.ls 程式本體必須保留');
    assert.equal(fs.existsSync(jdkBin), true, '下載的 JDK 必須保留');
    assert.equal(fs.existsSync(devloopProps), true, '專案 devloop.properties 必須保留');
    assert.equal(fs.existsSync(path.join(projectRoot, '.devloop', 'run')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BackgroundCache：同專案去重複預熱並正常清理計時器', async () => {
  const bg = new cache.BackgroundCache();
  let calls = 0;
  try {
    assert.equal(bg.warmup('/tmp/proj-a', { symbolsRefresh: () => { calls++; }, delayMs: 20 }), true);
    assert.equal(bg.warmup('/tmp/proj-a', { symbolsRefresh: () => { calls++; }, delayMs: 20 }), false);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(calls, 1);
    bg.forget('/tmp/proj-a');
    assert.equal(bg.warmup('/tmp/proj-a', { symbolsRefresh: () => { calls++; }, delayMs: 20 }), true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(calls, 2);
  } finally {
    bg.dispose();
  }
});
