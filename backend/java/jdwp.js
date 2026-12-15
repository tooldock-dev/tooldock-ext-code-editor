'use strict';
/**
 * JDWP（Java Debug Wire Protocol）客戶端：只用 Node 的 net，不依賴外部套件。
 * JDK 1.4 起協定沒有不相容的變更，JDK 8 與 21 都可以用。
 *
 * 封包：length(4) id(4) flags(1)，指令封包接 commandSet(1) command(1)，回覆封包接 errorCode(2)。
 * ID（物件、類別、方法、欄位、框架）的長度由 VirtualMachine.IDSizes 決定，這裡一律以十六進位字串表示。
 */
const net = require('net');
const { EventEmitter } = require('events');

const HANDSHAKE = 'JDWP-Handshake';

const TAG = {
  ARRAY: 91, BYTE: 66, CHAR: 67, OBJECT: 76, FLOAT: 70, DOUBLE: 68, INT: 73, LONG: 74, SHORT: 83, VOID: 86, BOOLEAN: 90,
  STRING: 115, THREAD: 116, THREAD_GROUP: 103, CLASS_LOADER: 108, CLASS_OBJECT: 99,
};
const OBJECT_TAGS = new Set([TAG.ARRAY, TAG.OBJECT, TAG.STRING, TAG.THREAD, TAG.THREAD_GROUP, TAG.CLASS_LOADER, TAG.CLASS_OBJECT]);

const EVENT = { SINGLE_STEP: 1, BREAKPOINT: 2, EXCEPTION: 4, THREAD_START: 6, THREAD_DEATH: 7, CLASS_PREPARE: 8, CLASS_UNLOAD: 9, VM_START: 90, VM_DEATH: 99 };
const SUSPEND = { NONE: 0, EVENT_THREAD: 1, ALL: 2 };
const STEP = { INTO: 0, OVER: 1, OUT: 2, LINE: 1 };

const ERRORS = {
  10: '執行緒不正確', 13: '框架不正確', 20: '物件已被回收', 21: '類別不正確', 23: '方法不正確', 25: '欄位不正確',
  35: '找不到該位置', 100: '沒有偵錯資訊', 101: '沒有偵錯資訊（請以 -g 編譯）', 112: 'VM 已結束', 113: '物件類型不符',
  502: 'VM 不在暫停中', 503: '目前不能呼叫方法', 506: 'VM 不在暫停中', 507: '執行緒不在暫停中',
};

class JdwpError extends Error {
  constructor(code, what) {
    super(`${what}：${ERRORS[code] || `JDWP 錯誤 ${code}`}`);
    this.code = code;
  }
}

/* ───────────── 讀寫 ───────────── */

class Writer {
  constructor(sizes) { this.sizes = sizes; this.parts = []; }
  u8(v) { const b = Buffer.alloc(1); b.writeUInt8(v & 0xff); this.parts.push(b); return this; }
  bool(v) { return this.u8(v ? 1 : 0); }
  i32(v) { const b = Buffer.alloc(4); b.writeInt32BE(v | 0); this.parts.push(b); return this; }
  i64(v) { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); this.parts.push(b); return this; }
  str(s) { const b = Buffer.from(String(s), 'utf8'); this.i32(b.length); this.parts.push(b); return this; }
  id(hex, kind = 'objectID') {
    const n = this.sizes[kind];
    this.parts.push(Buffer.from(String(hex || '').padStart(n * 2, '0').slice(-n * 2), 'hex'));
    return this;
  }
  obj(h) { return this.id(h, 'objectID'); }
  ref(h) { return this.id(h, 'referenceTypeID'); }
  method(h) { return this.id(h, 'methodID'); }
  field(h) { return this.id(h, 'fieldID'); }
  frame(h) { return this.id(h, 'frameID'); }
  location(l) { return this.u8(l.typeTag).ref(l.classID).method(l.methodID).raw(Buffer.from(l.index, 'hex')); }
  raw(b) { this.parts.push(b); return this; }
  value(v) {
    this.u8(v.tag);
    switch (v.tag) {
      case TAG.BOOLEAN: return this.bool(v.value);
      case TAG.BYTE: return this.u8(v.value);
      case TAG.CHAR: case TAG.SHORT: { const b = Buffer.alloc(2); b.writeUInt16BE(v.tag === TAG.CHAR ? String(v.value).charCodeAt(0) : v.value & 0xffff); this.parts.push(b); return this; }
      case TAG.INT: return this.i32(v.value);
      case TAG.LONG: return this.i64(v.value);
      case TAG.FLOAT: { const b = Buffer.alloc(4); b.writeFloatBE(v.value); this.parts.push(b); return this; }
      case TAG.DOUBLE: { const b = Buffer.alloc(8); b.writeDoubleBE(v.value); this.parts.push(b); return this; }
      case TAG.VOID: return this;
      default: return this.obj(v.value);
    }
  }
  buffer() { return Buffer.concat(this.parts); }
}

class Reader {
  constructor(buf, sizes) { this.b = buf; this.o = 0; this.sizes = sizes; }
  u8() { return this.b.readUInt8(this.o++); }
  bool() { return this.u8() !== 0; }
  i32() { const v = this.b.readInt32BE(this.o); this.o += 4; return v; }
  i64() { const v = this.b.readBigInt64BE(this.o); this.o += 8; return v; }
  str() { const n = this.i32(); const s = this.b.toString('utf8', this.o, this.o + n); this.o += n; return s; }
  id(kind = 'objectID') { const n = this.sizes[kind]; const s = this.b.toString('hex', this.o, this.o + n); this.o += n; return s; }
  obj() { return this.id('objectID'); }
  ref() { return this.id('referenceTypeID'); }
  method() { return this.id('methodID'); }
  field() { return this.id('fieldID'); }
  frame() { return this.id('frameID'); }
  location() {
    const typeTag = this.u8();
    const classID = this.ref();
    const methodID = this.method();
    const index = this.b.toString('hex', this.o, this.o + 8);
    this.o += 8;
    return { typeTag, classID, methodID, index };
  }
  /** tag 已知時的值（陣列的原始型別區段） */
  untagged(tag) {
    switch (tag) {
      case TAG.BOOLEAN: return { tag, value: this.bool() };
      case TAG.BYTE: return { tag, value: this.b.readInt8(this.o++) };
      case TAG.CHAR: { const v = this.b.readUInt16BE(this.o); this.o += 2; return { tag, value: String.fromCharCode(v) }; }
      case TAG.SHORT: { const v = this.b.readInt16BE(this.o); this.o += 2; return { tag, value: v }; }
      case TAG.INT: return { tag, value: this.i32() };
      case TAG.LONG: return { tag, value: this.i64() };
      case TAG.FLOAT: { const v = this.b.readFloatBE(this.o); this.o += 4; return { tag, value: v }; }
      case TAG.DOUBLE: { const v = this.b.readDoubleBE(this.o); this.o += 8; return { tag, value: v }; }
      case TAG.VOID: return { tag, value: null };
      default: return { tag, value: this.obj() };
    }
  }
  value() { return this.untagged(this.u8()); }
  tagged() { const tag = this.u8(); return { tag, value: this.obj() }; }
}

/** 位置索引（8 bytes 十六進位）與數字互轉 */
const indexOf = (hex) => BigInt(`0x${hex}`);
const indexHex = (n) => BigInt(n).toString(16).padStart(16, '0');
const isNull = (hex) => /^0*$/.test(hex);

/* ───────────── 連線 ───────────── */

class Jdwp extends EventEmitter {
  constructor(socket) {
    super();
    this.sock = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.sizes = { fieldID: 8, methodID: 8, objectID: 8, referenceTypeID: 8, frameID: 8 };
    this.closed = false;
    socket.setNoDelay(true);
    socket.on('data', (d) => this.onData(d));
    socket.on('close', () => this.onClose());
    socket.on('error', (e) => this.emit('error', e));
  }

  /** 連到 VM（VM 以 server=y 等待時）。 */
  static connect(host, port, { timeout = 10000 } = {}) {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host, port });
      const t = setTimeout(() => { s.destroy(); reject(new Error(`連不上 ${host}:${port}`)); }, timeout);
      s.once('error', (e) => { clearTimeout(t); reject(e); });
      s.once('connect', () => {
        clearTimeout(t);
        Jdwp.handshake(s).then(resolve, reject);
      });
    });
  }

  /** 在本機開一個埠等 VM 連進來（以 server=n 啟動 VM）。回傳 { port, accept: Promise<Jdwp>, close } */
  static listen({ timeout = 60000 } = {}) {
    return new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        let timer;
        const accept = new Promise((ok, fail) => {
          timer = setTimeout(() => { server.close(); fail(new Error('等不到 Java 程序連線偵錯器')); }, timeout);
          server.once('connection', (s) => {
            clearTimeout(timer);
            server.close();
            Jdwp.handshake(s).then(ok, fail);
          });
        });
        accept.catch(() => {});
        resolve({ port, accept, close: () => { clearTimeout(timer); server.close(); } });
      });
    });
  }

  static handshake(sock) {
    return new Promise((resolve, reject) => {
      let got = Buffer.alloc(0);
      const onData = (d) => {
        got = Buffer.concat([got, d]);
        if (got.length < HANDSHAKE.length) return;
        sock.removeListener('data', onData);
        if (got.toString('latin1', 0, HANDSHAKE.length) !== HANDSHAKE) { sock.destroy(); reject(new Error('JDWP 握手失敗')); return; }
        const j = new Jdwp(sock);
        if (got.length > HANDSHAKE.length) j.onData(got.subarray(HANDSHAKE.length));
        j.init().then(() => resolve(j), reject);
      };
      sock.on('data', onData);
      sock.write(HANDSHAKE, 'latin1');
    });
  }

  async init() {
    const r = await this.cmd(1, 7, null, 'IDSizes');
    this.sizes = { fieldID: r.i32(), methodID: r.i32(), objectID: r.i32(), referenceTypeID: r.i32(), frameID: r.i32() };
    const v = await this.cmd(1, 1, null, 'Version');
    this.version = { description: v.str(), major: v.i32(), minor: v.i32(), vmVersion: v.str(), vmName: v.str() };
  }

  w() { return new Writer(this.sizes); }

  onData(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (this.buf.length >= 11) {
      const len = this.buf.readUInt32BE(0);
      if (this.buf.length < len) break;
      const pkt = this.buf.subarray(0, len);
      this.buf = this.buf.subarray(len);
      const id = pkt.readUInt32BE(4);
      const flags = pkt.readUInt8(8);
      if (flags & 0x80) {
        const p = this.pending.get(id);
        if (!p) continue;
        this.pending.delete(id);
        const err = pkt.readUInt16BE(9);
        if (err) p.reject(new JdwpError(err, p.what));
        else p.resolve(new Reader(pkt.subarray(11), this.sizes));
      } else if (pkt.readUInt8(9) === 64 && pkt.readUInt8(10) === 100) {
        try { this.emit('events', this.parseEvents(new Reader(pkt.subarray(11), this.sizes))); } catch (e) { this.emit('error', e); }
      }
    }
  }

  onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error('偵錯連線已中斷'));
    this.pending.clear();
    this.emit('close');
  }

  /** 送出指令，回傳回覆的 Reader */
  cmd(set, command, writer, what = `${set}/${command}`) {
    if (this.closed) return Promise.reject(new Error('偵錯連線已中斷'));
    const data = writer ? writer.buffer() : Buffer.alloc(0);
    const id = this.nextId++;
    const head = Buffer.alloc(11);
    head.writeUInt32BE(11 + data.length, 0);
    head.writeUInt32BE(id, 4);
    head.writeUInt8(0, 8);
    head.writeUInt8(set, 9);
    head.writeUInt8(command, 10);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, what });
      this.sock.write(Buffer.concat([head, data]));
    });
  }

  close() {
    this.closed = true;
    this.sock.destroy();
  }

  parseEvents(r) {
    const suspendPolicy = r.u8();
    const n = r.i32();
    const events = [];
    for (let i = 0; i < n; i++) {
      const kind = r.u8();
      const requestID = r.i32();
      const e = { kind, requestID, suspendPolicy };
      switch (kind) {
        case EVENT.VM_START: case EVENT.THREAD_START: case EVENT.THREAD_DEATH: e.thread = r.obj(); break;
        case EVENT.SINGLE_STEP: case EVENT.BREAKPOINT: case 40: case 41: e.thread = r.obj(); e.location = r.location(); break;
        case EVENT.EXCEPTION:
          e.thread = r.obj(); e.location = r.location(); e.exception = r.tagged(); e.catchLocation = r.location(); break;
        case EVENT.CLASS_PREPARE:
          e.thread = r.obj(); e.refTypeTag = r.u8(); e.typeID = r.ref(); e.signature = r.str(); e.status = r.i32(); break;
        case EVENT.CLASS_UNLOAD: e.signature = r.str(); break;
        case EVENT.VM_DEATH: break;
        default: throw new Error(`不支援的 JDWP 事件 ${kind}`);
      }
      events.push(e);
    }
    return events;
  }

  /* ── VirtualMachine (1) ── */
  async classesBySignature(sig) {
    const r = await this.cmd(1, 2, this.w().str(sig), 'ClassesBySignature');
    const n = r.i32();
    const out = [];
    for (let i = 0; i < n; i++) out.push({ refTypeTag: r.u8(), typeID: r.ref(), status: r.i32() });
    return out;
  }
  async allClasses() {
    const r = await this.cmd(1, 3, null, 'AllClasses');
    const n = r.i32();
    const out = [];
    for (let i = 0; i < n; i++) out.push({ refTypeTag: r.u8(), typeID: r.ref(), signature: r.str(), status: r.i32() });
    return out;
  }
  async allThreads() {
    const r = await this.cmd(1, 4, null, 'AllThreads');
    const n = r.i32();
    const out = [];
    for (let i = 0; i < n; i++) out.push(r.obj());
    return out;
  }
  dispose() { return this.cmd(1, 6, null, 'Dispose'); }
  suspend() { return this.cmd(1, 8, null, 'Suspend'); }
  resume() { return this.cmd(1, 9, null, 'Resume'); }
  exit(code = 0) { return this.cmd(1, 10, this.w().i32(code), 'Exit'); }

  /* ── ReferenceType (2) ── */
  async signature(ref) { return (await this.cmd(2, 1, this.w().ref(ref), 'Signature')).str(); }
  async fields(ref) {
    const r = await this.cmd(2, 4, this.w().ref(ref), 'Fields');
    const n = r.i32();
    const out = [];
    for (let i = 0; i < n; i++) out.push({ fieldID: r.field(), name: r.str(), signature: r.str(), modBits: r.i32() });
    return out;
  }
  async methods(ref) {
    const r = await this.cmd(2, 5, this.w().ref(ref), 'Methods');
    const n = r.i32();
    const out = [];
    for (let i = 0; i < n; i++) out.push({ methodID: r.method(), name: r.str(), signature: r.str(), modBits: r.i32() });
    return out;
  }
  async staticValues(ref, fieldIDs) {
    const w = this.w().ref(ref).i32(fieldIDs.length);
    for (const f of fieldIDs) w.field(f);
    const r = await this.cmd(2, 6, w, 'ReferenceType.GetValues');
    const n = r.i32();
    const out = [];
    for (let i = 0; i < n; i++) out.push(r.value());
    return out;
  }
  async sourceFile(ref) { return (await this.cmd(2, 7, this.w().ref(ref), 'SourceFile')).str(); }
  async interfaces(ref) {
    const r = await this.cmd(2, 10, this.w().ref(ref), 'Interfaces');
    const n = r.i32();
    const out = [];
    for (let i = 0; i < n; i++) out.push(r.ref());
    return out;
  }

  /* ── ClassType (3) ── */
  async superclass(ref) { const id = (await this.cmd(3, 1, this.w().ref(ref), 'Superclass')).ref(); return isNull(id) ? null : id; }

  /* ── Method (6) ── */
  async lineTable(ref, method) {
    const r = await this.cmd(6, 1, this.w().ref(ref).method(method), 'LineTable');
    const start = r.i64();
    const end = r.i64();
    const n = r.i32();
    const lines = [];
    for (let i = 0; i < n; i++) lines.push({ index: r.i64(), line: r.i32() });
    return { start, end, lines };
  }
  async variableTable(ref, method) {
    const r = await this.cmd(6, 2, this.w().ref(ref).method(method), 'VariableTable');
    const argCnt = r.i32();
    const n = r.i32();
    const vars = [];
    for (let i = 0; i < n; i++) vars.push({ codeIndex: r.i64(), name: r.str(), signature: r.str(), length: r.i32(), slot: r.i32() });
    return { argCnt, vars };
  }

  /* ── ObjectReference (9) ── */
  async objectType(obj) { const r = await this.cmd(9, 1, this.w().obj(obj), 'ObjectReference.ReferenceType'); return { refTypeTag: r.u8(), typeID: r.ref() }; }
  async objectValues(obj, fieldIDs) {
    const w = this.w().obj(obj).i32(fieldIDs.length);
    for (const f of fieldIDs) w.field(f);
    const r = await this.cmd(9, 2, w, 'ObjectReference.GetValues');
    const n = r.i32();
    const out = [];
    for (let i = 0; i < n; i++) out.push(r.value());
    return out;
  }
  /** 呼叫物件的方法（只讓這條執行緒執行，其他執行緒維持暫停） */
  async invoke(obj, thread, clazz, method, args = []) {
    const w = this.w().obj(obj).obj(thread).ref(clazz).method(method).i32(args.length);
    for (const a of args) w.value(a);
    w.i32(1); // INVOKE_SINGLE_THREADED
    const r = await this.cmd(9, 6, w, 'InvokeMethod');
    return { value: r.value(), exception: r.tagged() };
  }

  /* ── StringReference (10) ── */
  async stringValue(obj) { return (await this.cmd(10, 1, this.w().obj(obj), 'StringReference.Value')).str(); }

  /* ── ThreadReference (11) ── */
  async threadName(t) { return (await this.cmd(11, 1, this.w().obj(t), 'ThreadReference.Name')).str(); }
  async threadStatus(t) { const r = await this.cmd(11, 4, this.w().obj(t), 'ThreadReference.Status'); return { status: r.i32(), suspend: r.i32() }; }
  async frames(t, start = 0, length = -1) {
    const r = await this.cmd(11, 6, this.w().obj(t).i32(start).i32(length), 'Frames');
    const n = r.i32();
    const out = [];
    for (let i = 0; i < n; i++) out.push({ frameID: r.frame(), location: r.location() });
    return out;
  }

  /* ── ArrayReference (13) ── */
  async arrayLength(a) { return (await this.cmd(13, 1, this.w().obj(a), 'ArrayReference.Length')).i32(); }
  async arrayValues(a, first, length) {
    const r = await this.cmd(13, 2, this.w().obj(a).i32(first).i32(length), 'ArrayReference.GetValues');
    const tag = r.u8();
    const n = r.i32();
    const out = [];
    const prim = !OBJECT_TAGS.has(tag);
    for (let i = 0; i < n; i++) out.push(prim ? r.untagged(tag) : r.value());
    return out;
  }

  /* ── EventRequest (15) ── */
  /**
   * 建立事件要求。modifiers：
   *   { count }、{ thread }、{ classOnly }、{ classMatch }、{ classExclude }、{ location }、
   *   { exception: { refType|null, caught, uncaught } }、{ step: { thread, size, depth } }
   */
  async request(kind, suspendPolicy, modifiers = []) {
    const w = this.w().u8(kind).u8(suspendPolicy).i32(modifiers.length);
    for (const m of modifiers) {
      if (m.count !== undefined) w.u8(1).i32(m.count);
      else if (m.thread !== undefined) w.u8(3).obj(m.thread);
      else if (m.classOnly !== undefined) w.u8(4).ref(m.classOnly);
      else if (m.classMatch !== undefined) w.u8(5).str(m.classMatch);
      else if (m.classExclude !== undefined) w.u8(6).str(m.classExclude);
      else if (m.location !== undefined) w.u8(7).location(m.location);
      else if (m.exception !== undefined) w.u8(8).ref(m.exception.refType || '').bool(m.exception.caught).bool(m.exception.uncaught);
      else if (m.step !== undefined) w.u8(10).obj(m.step.thread).i32(m.step.size).i32(m.step.depth);
    }
    return (await this.cmd(15, 1, w, 'EventRequest.Set')).i32();
  }
  clearRequest(kind, id) { return this.cmd(15, 2, this.w().u8(kind).i32(id), 'EventRequest.Clear').catch(() => {}); }

  /* ── StackFrame (16) ── */
  async frameValues(thread, frame, slots) {
    const w = this.w().obj(thread).frame(frame).i32(slots.length);
    for (const s of slots) w.i32(s.slot).u8(s.tag);
    const r = await this.cmd(16, 1, w, 'StackFrame.GetValues');
    const n = r.i32();
    const out = [];
    for (let i = 0; i < n; i++) out.push(r.value());
    return out;
  }
  async thisObject(thread, frame) { return (await this.cmd(16, 3, this.w().obj(thread).frame(frame), 'ThisObject')).tagged(); }
}

module.exports = { Jdwp, JdwpError, TAG, EVENT, SUSPEND, STEP, OBJECT_TAGS, indexOf, indexHex, isNull };
