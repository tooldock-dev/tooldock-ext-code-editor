'use strict';
/**
 * Java 偵錯工作階段（建立在 jdwp.js 上）：中斷點、步進、暫停、執行到游標、堆疊、變數與物件展開。
 *
 * 中斷點以「檔案＋行號」設定：
 *   - 依檔案的 package 與檔名算出類別名稱（com.x.Foo），並要求 Foo 與 Foo$*（內部、匿名類別、lambda 所在類別）載入時通知；
 *   - 類別已經載入（附加到執行中的程式）就直接設定；
 *   - 在類別每個方法的行號表找出這一行的第一個位置，設定 BREAKPOINT。
 * 停下來時整個 VM 暫停（SUSPEND_ALL），和 IntelliJ 的預設相同。
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { TAG, EVENT, SUSPEND, STEP, indexOf, indexHex, isNull } = require('./jdwp');

const STEP_EXCLUDE = ['java.*', 'javax.*', 'jdk.*', 'sun.*', 'com.sun.*', 'kotlin.*', 'org.junit.platform.*'];
const MAX_CHILDREN = 200;
const MAX_STRING = 1000;
const BOXED = new Set(['Ljava/lang/Integer;', 'Ljava/lang/Long;', 'Ljava/lang/Short;', 'Ljava/lang/Byte;', 'Ljava/lang/Character;',
  'Ljava/lang/Boolean;', 'Ljava/lang/Float;', 'Ljava/lang/Double;']);

/** JVM 簽章 → Java 型別名稱：Ljava/util/List; → java.util.List，[I → int[] */
function typeName(sig) {
  let dims = 0;
  while (sig[dims] === '[') dims++;
  const base = sig.slice(dims);
  const prim = { B: 'byte', C: 'char', D: 'double', F: 'float', I: 'int', J: 'long', S: 'short', Z: 'boolean', V: 'void' }[base];
  const name = prim || base.slice(1, -1).replace(/\//g, '.');
  return name + '[]'.repeat(dims);
}
const simpleName = (sig) => { const n = typeName(sig); return n.slice(n.lastIndexOf('.') + 1).replace(/\$/g, '.'); };

/** 原始碼檔 → 頂層類別的完整名稱（讀 package 宣告；讀不到就用相對於原始碼資料夾的路徑） */
function classNameOf(file, roots = []) {
  const base = path.basename(file, path.extname(file));
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const m = text.match(/^\s*package\s+([\w.]+)\s*;/m);
    if (m) return `${m[1]}.${base}`;
    if (/^\s*(import|public|class|interface|enum|record|@)/m.test(text)) return base;
  } catch { /* 用路徑推算 */ }
  for (const r of roots) {
    const rel = path.relative(r, file);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.slice(0, -path.extname(rel).length).split(path.sep).join('.');
  }
  return base;
}

/** 字串值的顯示：加引號、跳脫換行、過長截斷 */
function quote(s) {
  const t = s.length > MAX_STRING ? `${s.slice(0, MAX_STRING)}…` : s;
  return `"${t.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"`;
}

class Debugger extends EventEmitter {
  /**
   * @param {object} o
   * @param {string[]} o.sourceRoots 原始碼資料夾（停下來時把類別對應回檔案）
   * @param {boolean} [o.breakOnUncaught] 未處理的例外時暫停
   */
  constructor({ sourceRoots = [], breakOnUncaught = true } = {}) {
    super();
    this.roots = sourceRoots;
    this.breakOnUncaught = breakOnUncaught;
    this.vm = null;
    this.bps = new Map();          // file → Map(line → { reqs: [{ kind, id }], verified })
    this.prepareReqs = new Map();  // file → [requestID]
    this.fileClasses = new Map();  // file → Map(typeID → { sig, tag })
    this.reqInfo = new Map();      // breakpoint requestID → { file, line, temp }
    this.cache = { sig: new Map(), methods: new Map(), lines: new Map(), vars: new Map(), src: new Map(), fields: new Map(), supers: new Map(), ifaces: new Map(), isa: new Map() };
    this.handles = new Map();
    this.nextHandle = 1;
    this.state = 'idle';           // idle | running | stopped | terminated
    this.stoppedThread = null;
    this.stepReq = null;
    this.tempReqs = new Set();
    this.attachMode = false;
  }

  /**
   * 開始偵錯。launched：VM 以 suspend=y 啟動，正在等待（設好中斷點後才繼續）；否則是附加到執行中的程式。
   */
  async attach(vm, { launched = false } = {}) {
    this.vm = vm;
    this.attachMode = !launched;
    vm.on('events', (evs) => this.onEvents(evs).catch((e) => this.emit('error', e)));
    vm.on('close', () => this.terminated());
    vm.on('error', () => {});
    if (this.breakOnUncaught) {
      await vm.request(EVENT.EXCEPTION, SUSPEND.ALL, [{ exception: { refType: null, caught: false, uncaught: true } }]).catch(() => {});
    }
    for (const file of this.bps.keys()) await this.bindFile(file, !launched);
    this.state = 'running';
    if (launched) await vm.resume();
    this.emit('continued', {});
  }

  terminated() {
    if (this.state === 'terminated') return;
    this.state = 'terminated';
    this.handles.clear();
    this.emit('terminated', {});
  }

  /* ───────────── 中斷點 ───────────── */

  /** 設定一個檔案的所有中斷點（取代舊的）；回傳 [{ line, verified }] */
  async setBreakpoints(file, lines) {
    file = path.resolve(file);
    const old = this.bps.get(file) || new Map();
    const want = new Set((lines || []).map(Number).filter((n) => n > 0));
    const next = new Map();
    for (const [line, bp] of old) {
      if (want.has(line)) next.set(line, bp);
      else if (this.vm) for (const r of bp.reqs) { this.reqInfo.delete(r.id); await this.vm.clearRequest(EVENT.BREAKPOINT, r.id); }
    }
    for (const line of want) if (!next.has(line)) next.set(line, { reqs: [], verified: false });
    if (next.size) this.bps.set(file, next); else this.bps.delete(file);
    if (this.vm && this.state !== 'terminated') {
      if (next.size) await this.bindFile(file, true);
      else await this.unbindFile(file);
    }
    return this.breakpointState(file);
  }

  breakpointState(file) {
    const m = this.bps.get(path.resolve(file));
    return m ? [...m].map(([line, bp]) => ({ line, verified: bp.verified })) : [];
  }

  /** 要求這個檔案的類別載入時通知；lookupLoaded：類別可能已經載入（附加、或執行中新增中斷點） */
  async bindFile(file, lookupLoaded) {
    const vm = this.vm;
    const cls = classNameOf(file, this.roots);
    if (!this.prepareReqs.has(file)) {
      const ids = [];
      for (const pattern of [cls, `${cls}$*`]) {
        ids.push(await vm.request(EVENT.CLASS_PREPARE, SUSPEND.EVENT_THREAD, [{ classMatch: pattern }]));
      }
      this.prepareReqs.set(file, ids);
    }
    if (lookupLoaded) {
      const sig = `L${cls.replace(/\./g, '/')};`;
      const loaded = [];
      for (const c of await vm.classesBySignature(sig)) loaded.push({ ...c, signature: sig });
      // 內部類別、匿名類別：只在已經有中斷點時才掃一次所有類別
      if (loaded.length) {
        const prefix = `${sig.slice(0, -1)}$`;
        for (const c of await this.allClassesCached()) if (c.signature.startsWith(prefix)) loaded.push(c);
      }
      for (const c of loaded) await this.bindClass(file, c.typeID, c.signature, c.refTypeTag);
    }
    this.emit('breakpoints', { file, breakpoints: this.breakpointState(file) });
  }

  async allClassesCached() {
    const now = Date.now();
    if (!this.allClassesAt || now - this.allClassesAt > 2000) {
      this.allClasses = await this.vm.allClasses();
      this.allClassesAt = now;
    }
    return this.allClasses;
  }

  async unbindFile(file) {
    for (const id of this.prepareReqs.get(file) || []) await this.vm.clearRequest(EVENT.CLASS_PREPARE, id);
    this.prepareReqs.delete(file);
    this.emit('breakpoints', { file, breakpoints: [] });
  }

  /** 在已載入的類別上設定這個檔案的中斷點 */
  async bindClass(file, typeID, signature, tag = 1) {
    let classes = this.fileClasses.get(file);
    if (!classes) this.fileClasses.set(file, (classes = new Map()));
    classes.set(typeID, { sig: signature, tag });
    const bps = this.bps.get(file);
    if (!bps) return;
    for (const [line, bp] of bps) {
      if (bp.reqs.some((r) => r.typeID === typeID)) continue;
      for (const loc of await this.locationsOf(typeID, tag, line)) {
        const id = await this.vm.request(EVENT.BREAKPOINT, SUSPEND.ALL, [{ location: loc }]);
        bp.reqs.push({ kind: EVENT.BREAKPOINT, id, typeID });
        this.reqInfo.set(id, { file, line });
        bp.verified = true;
      }
    }
  }

  /** 類別中第 line 行的程式位置（每個含有這一行的方法取第一個位置；lambda 會在另一個方法裡） */
  async locationsOf(typeID, tag, line) {
    const out = [];
    for (const m of await this.methodsOf(typeID)) {
      const lt = await this.lineTableOf(typeID, m.methodID);
      if (!lt) continue;
      let best = null;
      for (const e of lt.lines) if (e.line === line && (best === null || e.index < best)) best = e.index;
      if (best !== null) out.push({ typeTag: tag, classID: typeID, methodID: m.methodID, index: indexHex(best) });
    }
    return out;
  }

  async methodsOf(typeID) {
    if (!this.cache.methods.has(typeID)) this.cache.methods.set(typeID, await this.vm.methods(typeID));
    return this.cache.methods.get(typeID);
  }

  async lineTableOf(typeID, methodID) {
    const key = `${typeID}:${methodID}`;
    if (!this.cache.lines.has(key)) {
      // native、abstract 方法沒有行號表
      this.cache.lines.set(key, await this.vm.lineTable(typeID, methodID).catch(() => null));
    }
    return this.cache.lines.get(key);
  }

  async signatureOf(typeID) {
    if (!this.cache.sig.has(typeID)) this.cache.sig.set(typeID, await this.vm.signature(typeID));
    return this.cache.sig.get(typeID);
  }

  /* ───────────── 事件 ───────────── */

  async onEvents(events) {
    let stop = null;
    for (const e of events) {
      if (e.kind === EVENT.VM_DEATH) { this.terminated(); return; }
      if (e.kind === EVENT.CLASS_PREPARE) {
        for (const [file, ids] of this.prepareReqs) {
          if (!ids.includes(e.requestID)) continue;
          try { await this.bindClass(file, e.typeID, e.signature, e.refTypeTag); } catch { /* 類別可能已卸載 */ }
          this.emit('breakpoints', { file, breakpoints: this.breakpointState(file) });
        }
        if (e.suspendPolicy !== SUSPEND.NONE && !events.some((x) => x.kind !== EVENT.CLASS_PREPARE)) {
          await this.vm.cmd(11, 3, this.vm.w().obj(e.thread), 'ThreadReference.Resume').catch(() => {});
        }
        continue;
      }
      if (e.kind === EVENT.BREAKPOINT || e.kind === EVENT.SINGLE_STEP || e.kind === EVENT.EXCEPTION) {
        const reason = e.kind === EVENT.SINGLE_STEP ? 'step' : e.kind === EVENT.EXCEPTION ? 'exception' : 'breakpoint';
        if (!stop || reason === 'breakpoint') stop = { reason, thread: e.thread, exception: e.exception, requestID: e.requestID };
      }
    }
    if (!stop) return;
    if (this.stepReq !== null) { await this.vm.clearRequest(EVENT.SINGLE_STEP, this.stepReq); this.stepReq = null; }
    for (const id of this.tempReqs) { await this.vm.clearRequest(EVENT.BREAKPOINT, id); this.reqInfo.delete(id); }
    this.tempReqs.clear();
    await this.stopped(stop.reason, stop.thread, stop.exception);
  }

  async stopped(reason, thread, exception) {
    this.state = 'stopped';
    this.stoppedThread = thread;
    this.handles.clear();
    const info = { reason, threadId: thread, threadName: await this.vm.threadName(thread).catch(() => ''), frames: [] };
    info.frames = await this.frames(thread).catch(() => []);
    if (exception && !isNull(exception.value)) {
      const v = await this.format('例外', exception).catch(() => null);
      if (v) info.exception = v;
    }
    info.threads = await this.threads().catch(() => []);
    this.emit('stopped', info);
  }

  /* ───────────── 控制 ───────────── */

  ensureStopped() { if (this.state !== 'stopped') throw new Error('程式不在暫停中'); }

  async resume() {
    this.ensureStopped();
    this.handles.clear();
    this.state = 'running';
    this.emit('continued', {});
    await this.vm.resume();
  }

  async pause() {
    if (this.state !== 'running') return;
    await this.vm.suspend();
    const threads = await this.threads();
    const t = threads.find((x) => x.name === 'main') || threads.find((x) => !/^(Reference Handler|Finalizer|Signal Dispatcher|Common-Cleaner|Attach Listener|Notification Thread)$/.test(x.name)) || threads[0];
    if (t) await this.stopped('pause', t.id);
  }

  /** kind：'over' | 'into' | 'out' */
  async step(kind, thread = this.stoppedThread) {
    this.ensureStopped();
    const depth = { over: STEP.OVER, into: STEP.INTO, out: STEP.OUT }[kind];
    if (depth === undefined) throw new Error('步進方式不正確');
    const mods = [{ step: { thread, size: STEP.LINE, depth } }, { count: 1 }, ...STEP_EXCLUDE.map((c) => ({ classExclude: c }))];
    this.stepReq = await this.vm.request(EVENT.SINGLE_STEP, SUSPEND.ALL, mods);
    this.handles.clear();
    this.state = 'running';
    this.emit('continued', { step: kind });
    await this.vm.resume();
  }

  /** 執行到指定的行（設一次性的中斷點後繼續） */
  async runTo(file, line) {
    this.ensureStopped();
    file = path.resolve(file);
    const cls = classNameOf(file, this.roots);
    const sig = `L${cls.replace(/\./g, '/')};`;
    const prefix = `${sig.slice(0, -1)}$`;
    const classes = (await this.allClassesCached()).filter((c) => c.signature === sig || c.signature.startsWith(prefix));
    let n = 0;
    for (const c of classes) {
      for (const loc of await this.locationsOf(c.typeID, c.refTypeTag, line)) {
        const id = await this.vm.request(EVENT.BREAKPOINT, SUSPEND.ALL, [{ location: loc }, { count: 1 }]);
        this.tempReqs.add(id);
        this.reqInfo.set(id, { file, line, temp: true });
        n++;
      }
    }
    if (!n) throw new Error(`第 ${line} 行沒有可以停下來的程式碼（或類別還沒載入）`);
    await this.resume();
  }

  /** 結束偵錯：啟動的程式直接結束；附加的程式只中斷連線，程式繼續執行 */
  async stop() {
    if (!this.vm || this.state === 'terminated') return;
    try {
      if (this.attachMode) {
        await this.vm.dispose();
      } else {
        await this.vm.exit(1);
      }
    } catch { /* 已經結束 */ }
    this.vm.close();
    this.terminated();
  }

  /* ───────────── 執行緒與堆疊 ───────────── */

  async threads() {
    const ids = await this.vm.allThreads();
    const out = [];
    for (const id of ids.slice(0, 100)) {
      const name = await this.vm.threadName(id).catch(() => null);
      if (name !== null) out.push({ id, name });
    }
    return out;
  }

  /** 執行緒的堆疊（最多 100 層）：[{ handle, name, file, line, className }] */
  async frames(thread) {
    const list = await this.vm.frames(thread, 0, -1);
    const out = [];
    for (let depth = 0; depth < list.length && depth < 100; depth++) {
      const loc = list[depth].location;
      const sig = await this.signatureOf(loc.classID);
      const m = (await this.methodsOf(loc.classID)).find((x) => x.methodID === loc.methodID);
      const line = await this.lineAt(loc);
      const file = await this.sourceOf(loc.classID, sig);
      const handle = this.handle({ kind: 'frame', thread, depth, location: loc });
      out.push({ handle, name: `${simpleName(sig)}.${m ? m.name : '?'}`, className: typeName(sig), file, line });
    }
    return out;
  }

  async lineAt(loc) {
    const lt = await this.lineTableOf(loc.classID, loc.methodID);
    if (!lt || !lt.lines.length) return 0;
    const at = indexOf(loc.index);
    let best = null;
    for (const e of lt.lines) if (e.index <= at && (!best || e.index >= best.index)) best = e;
    return best ? best.line : lt.lines[0].line;
  }

  /** 類別 → 原始碼檔（在原始碼資料夾中依 package 路徑找） */
  async sourceOf(typeID, sig) {
    if (this.cache.src.has(typeID)) return this.cache.src.get(typeID);
    let file = null;
    const name = await this.vm.sourceFile(typeID).catch(() => null);
    if (name) {
      const pkg = typeName(sig).split('.').slice(0, -1);
      for (const root of this.roots) {
        const f = path.join(root, ...pkg, name);
        if (fs.existsSync(f)) { file = f; break; }
      }
    }
    this.cache.src.set(typeID, file);
    return file;
  }

  /* ───────────── 變數 ───────────── */

  handle(obj) { const h = this.nextHandle++; this.handles.set(h, obj); return h; }

  /** 框架的 frameID 在執行緒恢復（包括呼叫方法）後就失效，每次重新取得 */
  async frameID(f) {
    const [fr] = await this.vm.frames(f.thread, f.depth, 1);
    return fr.frameID;
  }

  /** 展開一個 handle：框架 → this 與區域變數；物件 → 欄位；陣列 → 元素；集合 → 元素 */
  async variables(h) {
    this.ensureStopped();
    const obj = this.handles.get(Number(h));
    if (!obj) throw new Error('變數已失效，請重新整理');
    if (obj.kind === 'frame') return this.frameVariables(obj);
    if (obj.kind === 'array') return this.arrayChildren(obj.id, obj.from || 0);
    if (obj.kind === 'collection') return this.collectionChildren(obj);
    if (obj.kind === 'entry') return [await this.format('key', obj.key), await this.format('value', obj.value)];
    if (obj.kind === 'statics') return this.fieldChildren(null, obj.typeID, true);
    return this.objectChildren(obj.id, obj.typeID);
  }

  async frameVariables(f) {
    const vm = this.vm;
    const frameID = await this.frameID(f);
    const out = [];
    const self = await vm.thisObject(f.thread, frameID).catch(() => null);
    if (self && !isNull(self.value)) out.push(await this.format('this', self));
    const loc = f.location;
    let table = this.cache.vars.get(`${loc.classID}:${loc.methodID}`);
    if (table === undefined) {
      table = await vm.variableTable(loc.classID, loc.methodID).catch(() => null);
      this.cache.vars.set(`${loc.classID}:${loc.methodID}`, table);
    }
    if (!table) {
      out.push({ name: '（沒有區域變數資訊）', type: '', value: '以 javac -g 編譯才看得到區域變數', handle: 0 });
    } else {
      const at = indexOf(loc.index);
      const visible = table.vars.filter((v) => v.codeIndex <= at && at < v.codeIndex + BigInt(v.length) && v.name !== 'this');
      // 同名變數（不同區塊）只留範圍最內層的
      const byName = new Map();
      for (const v of visible) { const o = byName.get(v.name); if (!o || v.codeIndex > o.codeIndex) byName.set(v.name, v); }
      const vars = [...byName.values()].sort((a, b) => a.slot - b.slot);
      if (vars.length) {
        const values = await vm.frameValues(f.thread, frameID, vars.map((v) => ({ slot: v.slot, tag: v.signature.charCodeAt(0) })));
        for (let i = 0; i < vars.length; i++) out.push(await this.format(vars[i].name, values[i], vars[i].signature));
      }
    }
    // 靜態欄位
    const sig = await this.signatureOf(loc.classID);
    const statics = (await this.fieldsOf(loc.classID)).filter((x) => x.modBits & 0x0008);
    if (statics.length) out.push({ name: '靜態欄位', type: simpleName(sig), value: `${statics.length} 個`, handle: this.handle({ kind: 'statics', typeID: loc.classID }) });
    return out;
  }

  async fieldsOf(typeID) {
    if (!this.cache.fields.has(typeID)) this.cache.fields.set(typeID, await this.vm.fields(typeID).catch(() => []));
    return this.cache.fields.get(typeID);
  }

  async superOf(typeID) {
    if (!this.cache.supers.has(typeID)) this.cache.supers.set(typeID, await this.vm.superclass(typeID).catch(() => null));
    return this.cache.supers.get(typeID);
  }

  /** 類別（含父類別）是否實作某個介面或繼承某個類別 */
  async isA(typeID, sig) {
    const key = `${typeID}|${sig}`;
    if (this.cache.isa.has(key)) return this.cache.isa.get(key);
    let found = false;
    const seen = new Set();
    const walk = async (t) => {
      if (!t || seen.has(t) || found) return;
      seen.add(t);
      if ((await this.signatureOf(t)) === sig) { found = true; return; }
      if (!this.cache.ifaces.has(t)) this.cache.ifaces.set(t, await this.vm.interfaces(t).catch(() => []));
      for (const i of this.cache.ifaces.get(t)) await walk(i);
      await walk(await this.superOf(t));
    };
    await walk(typeID);
    this.cache.isa.set(key, found);
    return found;
  }

  async findMethod(typeID, name, sig) {
    for (let t = typeID; t; t = await this.superOf(t)) {
      const m = (await this.methodsOf(t)).find((x) => x.name === name && x.signature === sig && !(x.modBits & 0x0400));
      if (m) return { typeID: t, methodID: m.methodID };
    }
    return null;
  }

  /** 呼叫物件的無參數方法（只用在 JDK 的集合類別，避免執行使用者程式的副作用） */
  async invoke(objID, typeID, name, sig) {
    if (!this.stoppedThread) throw new Error('沒有暫停中的執行緒');
    const m = await this.findMethod(typeID, name, sig);
    if (!m) throw new Error(`找不到方法 ${name}`);
    const r = await this.vm.invoke(objID, this.stoppedThread, m.typeID, m.methodID, []);
    if (!isNull(r.exception.value)) throw new Error(`${name}() 丟出例外`);
    return r.value;
  }

  async collectionKind(typeID, sig) {
    if (!/^Ljava\/util\//.test(sig)) return null;
    if (await this.isA(typeID, 'Ljava/util/Map;')) return 'map';
    if (await this.isA(typeID, 'Ljava/util/Collection;')) return 'collection';
    return null;
  }

  /** 值 → 顯示用的一列：{ name, type, value, handle }（handle 為 0 表示不能展開） */
  async format(name, v, declaredSig) {
    const vm = this.vm;
    switch (v.tag) {
      case TAG.BOOLEAN: case TAG.BYTE: case TAG.SHORT: case TAG.INT: case TAG.FLOAT: case TAG.DOUBLE:
        return { name, type: typeName(String.fromCharCode(v.tag)), value: String(v.value), handle: 0 };
      case TAG.LONG: return { name, type: 'long', value: `${v.value}`, handle: 0 };
      case TAG.CHAR: return { name, type: 'char', value: `'${v.value}'`, handle: 0 };
      case TAG.VOID: return { name, type: 'void', value: '', handle: 0 };
      default: break;
    }
    if (isNull(v.value)) return { name, type: declaredSig ? simpleName(declaredSig) : '', value: 'null', handle: 0 };
    if (v.tag === TAG.STRING) {
      const s = await vm.stringValue(v.value).catch(() => '?');
      return { name, type: 'String', value: quote(s), handle: 0, copy: s };
    }
    const { typeID } = await vm.objectType(v.value);
    const sig = await this.signatureOf(typeID);
    const idText = `@${parseInt(v.value.slice(-6), 16).toString(16)}`;
    if (v.tag === TAG.ARRAY) {
      const len = await vm.arrayLength(v.value);
      return { name, type: typeName(sig), value: `${typeName(sig).replace(/\[\]$/, `[${len}]`)} ${idText}`, handle: len ? this.handle({ kind: 'array', id: v.value, len }) : 0 };
    }
    if (BOXED.has(sig)) {
      const f = (await this.fieldsOf(typeID)).find((x) => x.name === 'value');
      if (f) {
        const [inner] = await vm.objectValues(v.value, [f.fieldID]);
        const r = await this.format(name, inner);
        return { ...r, type: simpleName(sig) };
      }
    }
    let value = `${simpleName(sig)} ${idText}`;
    let h = this.handle({ kind: 'object', id: v.value, typeID });
    if (v.tag === TAG.THREAD) value = `Thread "${await vm.threadName(v.value).catch(() => '?')}"`;
    const kind = await this.collectionKind(typeID, sig).catch(() => null);
    if (kind) {
      try {
        const size = await this.invoke(v.value, typeID, 'size', '()I');
        value = `${simpleName(sig)} size = ${size.value}`;
        h = this.handle({ kind: 'collection', id: v.value, typeID, map: kind === 'map', size: size.value });
      } catch { /* 暫停時不能呼叫方法（例如以「暫停」停下來）：改顯示欄位 */ }
    } else if (await this.isA(typeID, 'Ljava/lang/Enum;').catch(() => false)) {
      const f = (await this.fieldsOf(await this.superOf(typeID) || typeID)).find((x) => x.name === 'name')
        || (await this.allFields(typeID)).find((x) => x.name === 'name');
      if (f) {
        const [n] = await vm.objectValues(v.value, [f.fieldID]).catch(() => [null]);
        if (n && !isNull(n.value)) value = `${simpleName(sig)}.${await vm.stringValue(n.value)}`;
      }
    }
    return { name, type: simpleName(sig), value, handle: h };
  }

  /** 類別與所有父類別的欄位（父類別在前） */
  async allFields(typeID) {
    const chain = [];
    for (let t = typeID; t; t = await this.superOf(t)) chain.unshift(t);
    const out = [];
    for (const t of chain) out.push(...(await this.fieldsOf(t)));
    return out;
  }

  async objectChildren(objID, typeID) {
    const fields = (await this.allFields(typeID)).filter((f) => !(f.modBits & 0x0008));
    if (!fields.length) return [];
    const values = await this.vm.objectValues(objID, fields.map((f) => f.fieldID));
    const out = [];
    for (let i = 0; i < fields.length && i < MAX_CHILDREN; i++) out.push(await this.format(fields[i].name, values[i], fields[i].signature));
    return out;
  }

  async fieldChildren(objID, typeID, statics) {
    const fields = (await this.fieldsOf(typeID)).filter((f) => !!(f.modBits & 0x0008) === statics);
    if (!fields.length) return [];
    const values = await this.vm.staticValues(typeID, fields.map((f) => f.fieldID));
    const out = [];
    for (let i = 0; i < fields.length && i < MAX_CHILDREN; i++) out.push(await this.format(fields[i].name, values[i], fields[i].signature));
    return out;
  }

  async arrayChildren(arrID, from = 0) {
    const len = await this.vm.arrayLength(arrID);
    const n = Math.min(MAX_CHILDREN, len - from);
    const values = n > 0 ? await this.vm.arrayValues(arrID, from, n) : [];
    const out = [];
    for (let i = 0; i < values.length; i++) out.push(await this.format(`[${from + i}]`, values[i]));
    if (from + n < len) out.push({ name: '…', type: '', value: `還有 ${len - from - n} 個`, handle: this.handle({ kind: 'array', id: arrID, from: from + n }) });
    return out;
  }

  /** 集合以 toArray() 取得元素；Map 以 entrySet().toArray() 取得 key／value */
  async collectionChildren(c) {
    const vm = this.vm;
    let target = c.id;
    let targetType = c.typeID;
    if (c.map) {
      const es = await this.invoke(c.id, c.typeID, 'entrySet', '()Ljava/util/Set;');
      target = es.value;
      targetType = (await vm.objectType(target)).typeID;
    }
    const arr = await this.invoke(target, targetType, 'toArray', '()[Ljava/lang/Object;');
    const len = await vm.arrayLength(arr.value);
    const n = Math.min(MAX_CHILDREN, len);
    const values = n ? await vm.arrayValues(arr.value, 0, n) : [];
    const out = [];
    for (let i = 0; i < values.length; i++) {
      if (!c.map) { out.push(await this.format(`[${i}]`, values[i])); continue; }
      const e = values[i];
      const et = (await vm.objectType(e.value)).typeID;
      const k = await this.invoke(e.value, et, 'getKey', '()Ljava/lang/Object;');
      const v = await this.invoke(e.value, et, 'getValue', '()Ljava/lang/Object;');
      const kf = await this.format('key', k);
      const vf = await this.format('value', v);
      out.push({ name: kf.value, type: vf.type, value: vf.value, handle: this.handle({ kind: 'entry', key: k, value: v }) });
    }
    if (len > n) out.push({ name: '…', type: '', value: `還有 ${len - n} 個`, handle: 0 });
    return out;
  }
}

module.exports = { Debugger, classNameOf, typeName, simpleName };
