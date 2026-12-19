'use strict';
/**
 * LSP JSON-RPC 2.0 連線（Content-Length 分框）。
 * 嚴格以 Buffer 位元組計算長度，避免中文／多位元組字元導致分框錯位。
 */
const { EventEmitter } = require('events');

const HEADER_SEP = Buffer.from('\r\n\r\n');

class LspConnection extends EventEmitter {
  constructor(readable, writable) {
    super();
    this.readable = readable;
    this.writable = writable;
    this.buf = Buffer.alloc(0);
    this.seq = 0;
    this.pending = new Map();
    this.requestHandlers = new Map();
    this.closed = false;

    this._onData = (chunk) => this._feed(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    this._onError = (err) => this.emit('error', err);
    this._onClose = () => this.dispose(new Error('LSP 連線已關閉'));

    readable.on('data', this._onData);
    readable.on('error', this._onError);
    readable.on('end', this._onClose);
    if (writable && typeof writable.on === 'function') {
      writable.on('error', (err) => {
        if (!this.closed) this.emit('error', err);
      });
    }
  }

  /** 註冊伺服器主動發過來的請求處理器（例如 workspace/configuration） */
  onRequest(method, handler) {
    this.requestHandlers.set(method, handler);
    return this;
  }

  _feed(chunk) {
    if (this.closed || !chunk || !chunk.length) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const headerEnd = this.buf.indexOf(HEADER_SEP);
      if (headerEnd < 0) return;
      const header = this.buf.subarray(0, headerEnd).toString('ascii');
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        // 格式不正確，跳過這個 header 避免卡死
        this.buf = this.buf.subarray(headerEnd + HEADER_SEP.length);
        continue;
      }
      const length = Number(m[1]);
      const bodyStart = headerEnd + HEADER_SEP.length;
      if (this.buf.length < bodyStart + length) return;
      const body = this.buf.subarray(bodyStart, bodyStart + length).toString('utf8');
      this.buf = this.buf.subarray(bodyStart + length);
      let msg;
      try {
        msg = JSON.parse(body);
      } catch (err) {
        this.emit('parseError', err, body);
        continue;
      }
      this._handleMessage(msg);
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    // 伺服器 → 用戶端請求
    if (msg.id !== undefined && msg.id !== null && typeof msg.method === 'string') {
      const handler = this.requestHandlers.get(msg.method);
      if (!handler) {
        this._send({ jsonrpc: '2.0', id: msg.id, result: null });
        return;
      }
      Promise.resolve()
        .then(() => handler(msg.params))
        .then(
          (result) => {
            if (!this.closed) this._send({ jsonrpc: '2.0', id: msg.id, result: result === undefined ? null : result });
          },
          (err) => {
            if (!this.closed) {
              this._send({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: err && typeof err.code === 'number' ? err.code : -32603,
                  message: err && err.message ? String(err.message) : String(err),
                },
              });
            }
          },
        );
      return;
    }

    // 回應先前發出的請求
    if (msg.id !== undefined && msg.id !== null) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || 'LSP 錯誤');
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 伺服器通知
    if (typeof msg.method === 'string') {
      this.emit('notification', msg.method, msg.params);
    }
  }

  _send(obj) {
    if (this.closed || !this.writable || this.writable.destroyed) return false;
    const json = JSON.stringify(obj);
    const len = Buffer.byteLength(json, 'utf8');
    try {
      this.writable.write(`Content-Length: ${len}\r\n\r\n${json}`, 'utf8');
      return true;
    } catch (err) {
      this.emit('error', err);
      return false;
    }
  }

  request(method, params, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new Error(`LSP 連線已關閉：${method}`));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          const err = new Error(`LSP 請求逾時（${timeoutMs} ms）：${method}`);
          err.code = -32001;
          reject(err);
        }, timeoutMs)
        : null;
      this.pending.set(id, { resolve, reject, timer });
      if (!this._send({ jsonrpc: '2.0', id, method, params })) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(new Error(`無法送出 LSP 請求：${method}`));
      }
    });
  }

  notify(method, params) {
    if (this.closed) return false;
    return this._send({ jsonrpc: '2.0', method, params });
  }

  dispose(reason = new Error('LSP 連線已關閉')) {
    if (this.closed) return;
    this.closed = true;
    this.readable.off('data', this._onData);
    this.readable.off('error', this._onError);
    this.readable.off('end', this._onClose);
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(reason);
    }
    this.pending.clear();
    this.buf = Buffer.alloc(0);
    this.emit('close', reason);
  }
}

module.exports = { LspConnection };
