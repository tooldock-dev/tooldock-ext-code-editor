'use strict';
/**
 * 讀 pom.xml 裡和「原始碼放在哪裡」有關的設定（不執行 mvn，只解析文字）：
 *   - <build> 的 sourceDirectory、testSourceDirectory、resources、testResources，沒寫時從父 pom 繼承；
 *   - build-helper-maven-plugin 的 add-source／add-test-source 加上的資料夾；
 *   - ${project.basedir}、${basedir}、${project.build.directory} 與 <properties>（含父 pom 的）會代入，
 *     代入不了的路徑略過。
 * 不看 <profiles> 與 <pluginManagement>（是否啟用要看執行環境）。
 */
const fs = require('fs');
const path = require('path');

const strip = (t) => t.replace(/<!--[\s\S]*?-->/g, '').replace(/<profiles>[\s\S]*?<\/profiles>/g, '');
const block = (t, name) => { const m = t.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)); return m ? m[1] : ''; };
const blocks = (t, name) => [...t.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g'))].map((m) => m[1]);
const value = (t, name) => { const m = t.match(new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`)); return m ? m[1] : ''; };

function readText(dir) {
  try { return strip(fs.readFileSync(path.join(dir, 'pom.xml'), 'utf8')); } catch { return null; }
}

/** 父 pom 的資料夾：<parent><relativePath>，預設 ../pom.xml；沒有或空的 relativePath 就沒有 */
function parentDir(dir, text) {
  const p = block(text, 'parent');
  if (!p) return null;
  const rel = /<relativePath\s*\/>/.test(p) ? '' : (p.match(/<relativePath>/) ? value(p, 'relativePath') : '../pom.xml');
  if (!rel) return null;
  let f = path.resolve(dir, rel);
  if (!f.endsWith('.xml')) f = path.join(f, 'pom.xml');
  return fs.existsSync(f) ? path.dirname(f) : null;
}

/** <build> 本身（去掉 pluginManagement，避免讀到只是宣告的外掛設定） */
const buildOf = (text) => block(text, 'build').replace(/<pluginManagement>[\s\S]*?<\/pluginManagement>/g, '');

/** build-helper 的 add-source／add-test-source 資料夾 */
function helperSources(build, goal) {
  const out = [];
  for (const plugin of blocks(block(build, 'plugins'), 'plugin')) {
    if (value(plugin, 'artifactId') !== 'build-helper-maven-plugin') continue;
    for (const ex of blocks(plugin, 'execution')) {
      if (!new RegExp(`<goal>\\s*${goal}\\s*</goal>`).test(ex)) continue;
      out.push(...blocks(block(ex, 'sources'), 'source').map((s) => s.trim()));
    }
  }
  return out;
}

const resourceDirs = (build, outer, inner) => (build.includes(`<${outer}>`) ? blocks(block(build, outer), inner).map((r) => value(r, 'directory')).filter(Boolean) : null);

/**
 * 模組的原始碼設定：{ sources, testSources, resources, testResources }，都是絕對路徑（不管資料夾存不存在）。
 * 沒有 pom.xml 時回傳 null。
 */
function sourceLayout(mod) {
  const dir = path.resolve(mod);
  const chain = []; // 自己 → 父 → 祖父…
  for (let d = dir, i = 0; d && i < 10; i++) {
    const text = readText(d);
    if (text === null) break;
    chain.push({ dir: d, text, build: buildOf(text) });
    const p = parentDir(d, text);
    if (!p || chain.some((c) => c.dir === p)) break;
    d = p;
  }
  if (!chain.length) return null;

  // 屬性：子 pom 蓋過父 pom
  const propsMap = {};
  for (const c of [...chain].reverse()) {
    for (const m of block(c.text, 'properties').matchAll(/<([\w.-]+)>\s*([^<]*?)\s*<\/\1>/g)) propsMap[m[1]] = m[2];
  }
  const own = chain[0].text.replace(/<parent>[\s\S]*?<\/parent>/, '');
  const builtins = {
    'project.basedir': dir, basedir: dir, 'project.build.directory': path.join(dir, 'target'),
    'project.artifactId': value(own, 'artifactId'),
  };
  const interpolate = (v) => {
    let s = v;
    for (let i = 0; i < 5 && /\$\{/.test(s); i++) s = s.replace(/\$\{([\w.-]+)\}/g, (all, k) => (k in builtins ? builtins[k] : k in propsMap ? propsMap[k] : all));
    return /\$\{/.test(s) ? null : path.resolve(dir, s);
  };
  const resolveAll = (list) => [...new Set(list.map(interpolate).filter(Boolean))];

  // 第一個有寫的 pom 為準（子 pom 蓋過父 pom）；路徑都相對於這個模組
  const first = (pick) => { for (const c of chain) { const v = pick(c.build); if (v !== null && v !== '') return v; } return null; };
  const srcDir = first((b) => value(b, 'sourceDirectory') || null);
  const testDir = first((b) => value(b, 'testSourceDirectory') || null);
  const res = first((b) => resourceDirs(b, 'resources', 'resource'));
  const testRes = first((b) => resourceDirs(b, 'testResources', 'testResource'));
  // 外掛設定會繼承，同一個資料夾只算一次
  const extra = chain.flatMap((c) => helperSources(c.build, 'add-source'));
  const extraTest = chain.flatMap((c) => helperSources(c.build, 'add-test-source'));

  return {
    sources: resolveAll([srcDir || 'src/main/java', ...extra]),
    testSources: resolveAll([testDir || 'src/test/java', ...extraTest]),
    resources: resolveAll(res || ['src/main/resources']),
    testResources: resolveAll(testRes || ['src/test/resources']),
  };
}

/** pom.xml 的 <modules> 列出的子模組資料夾 */
function modules(dir) {
  const text = readText(dir);
  if (text === null) return [];
  return blocks(block(text, 'modules'), 'module').map((m) => path.resolve(dir, m.trim()));
}

/** 從 top 往下所有的子模組（含 top） */
function allModules(top, limit = 200) {
  const out = [];
  const visit = (d, depth) => {
    if (out.length >= limit || out.includes(d)) return;
    out.push(d);
    if (depth < 8) for (const m of modules(d)) if (fs.existsSync(path.join(m, 'pom.xml'))) visit(m, depth + 1);
  };
  visit(path.resolve(top), 0);
  return out;
}

const inside = (root, file) => { const r = path.relative(root, file); return r && !r.startsWith('..') && !path.isAbsolute(r); };

module.exports = { sourceLayout, modules, allModules, inside };
