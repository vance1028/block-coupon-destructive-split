// 现场设备客户端：按 docs/terminals.md 的三种传输格式连接本机合成台架。
// - line：UTF-8 JSON + '\n'
// - binary：两字节大端长度 + UTF-8 JSON
// - udp：每个数据报一条 JSON（先 listen 登记地址）
// 观测为 {device,at,boot,seq,kind,body}；请求响应带 id/type。
// 重新启动后 boot 变化、seq 归零，read 会返回 gap。

import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { encode, decoder } from '../../tools/device.mjs';

const HOST = '127.0.0.1';
const REQUEST_TIMEOUT_MS = 4000;

let clientSeq = 0;
export function clientId(prefix = 'cli') {
  clientSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${clientSeq}`;
}

export function waitUntil(predicate, { timeout = 4000, interval = 10, label = 'condition' } = {}) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      let value;
      try { value = await predicate(); } catch (err) { reject(err); return; }
      if (value) resolve(value);
      else if (Date.now() - started > timeout) reject(new Error(`等待超时：${label}`));
      else setTimeout(tick, interval);
    };
    tick();
  });
}

export class DeviceLink {
  /**
   * @param {object} opts
   * @param {string} opts.id 设备 id（与夹具一致）
   * @param {'line'|'binary'|'udp'} opts.mode
   * @param {number} opts.port
   * @param {(obs:object)=>void} [opts.onObservation]
   * @param {(info:object)=>void} [opts.onGap]
   * @param {(err:Error, obs?:object)=>void} [opts.onError]
   * @param {(state:string)=>void} [opts.onStatus]
   */
  constructor({ id, mode, port, host = HOST, onObservation, onGap, onError, onStatus }) {
    this.id = id;
    this.mode = mode;
    this.port = port;
    this.host = host;
    this.onObservation = onObservation ?? (() => {});
    this.onGap = onGap ?? (() => {});
    this.onError = onError ?? (() => {});
    this.onStatus = onStatus ?? (() => {});
    this.socket = null;
    this.boot = null;
    this.history = null;
    this.lastSeq = 0;
    this.seen = new Set();
    this.pending = new Map();
    this.connected = false;
    this.closed = false;
    this.queue = Promise.resolve();
  }

  async connect() {
    if (this.mode === 'udp') await this.#connectUdp();
    else await this.#connectTcp();
    await this.#hello();
    await this.syncRead();
    this.onStatus('connected');
    return this;
  }

  async #connectTcp() {
    const socket = createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    socket.on('error', () => { /* 由请求超时/close 路径处理 */ });
    socket.on('close', () => {
      this.connected = false;
      this.onStatus('closed');
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new LinkError('ACK_LOST', `设备 ${this.id} 连接关闭，请求 ${id} 未获确认`));
      }
      this.pending.clear();
    });
    const decode = decoder(this.mode, (message) => this.#handleMessage(message));
    socket.on('data', (bytes) => {
      try { decode(bytes); } catch (err) {
        this.onStatus(`decode-error:${err.message}`);
      }
    });
    await once(socket, 'connect');
    this.connected = true;
  }

  async #connectUdp() {
    const socket = createSocket('udp4');
    this.socket = socket;
    socket.on('error', () => {});
    const decode = decoder('udp', (message) => this.#handleMessage(message));
    socket.on('message', (bytes) => {
      try { decode(bytes); } catch { /* 忽略坏数据报 */ }
    });
    socket.bind(0, this.host);
    await once(socket, 'listening');
    this.connected = true;
  }

  #sendRaw(message) {
    const payload = encode(this.mode, message);
    if (this.mode === 'udp') {
      this.socket.send(payload, this.port, this.host);
    } else {
      this.socket.write(payload);
    }
  }

  #hello() {
    // UDP 必须发 listen 登记对端端口，台架才会向其广播观测；两种 op 都回 hello。
    const op = this.mode === 'udp' ? 'listen' : 'hello';
    const id = clientId('hello');
    return this.#request({ id, op }, { expectType: 'hello', timeout: 3000 }).then((res) => {
      this.boot = res.boot;
      this.history = res.history;
      return res;
    });
  }

  /** 用 read 代次回读，补齐短缓存/断线期间的观测并识别 gap。 */
  async syncRead() {
    if (this.boot == null) return null;
    const id = clientId('read');
    const res = await this.#request({ id, op: 'read', boot: this.boot, after: this.lastSeq }, { timeout: 3000 });
    if (res.gap) {
      this.onGap({ device: this.id, boot: this.boot, after: this.lastSeq });
    }
    for (const obs of res.observations ?? []) this.#ingestObservation(obs);
    return res;
  }

  /** 发送带 id 的业务请求并等待 received（台架对重复 id 重放回执）。 */
  request(payload, { timeout = REQUEST_TIMEOUT_MS, retries = 1 } = {}) {
    const id = payload.id ?? clientId('req');
    const message = { id, ...payload };
    const attempt = async (remaining) => {
      try {
        return await this.#request(message, { timeout });
      } catch (err) {
        if (remaining > 0 && (err.code === 'ACK_LOST' || err.code === 'TIMEOUT' || err.code === 'SOCKET_CLOSED')) {
          await this.#reconnect();
          return attempt(remaining - 1);
        }
        throw err;
      }
    };
    return attempt(retries);
  }

  async #reconnect() {
    try { this.socket?.destroy?.(); } catch { /* noop */ }
    if (this.mode === 'udp') await this.#connectUdp();
    else await this.#connectTcp();
    await this.#hello();
    await this.syncRead();
  }

  #request(message, { timeout, expectType } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(message.id);
        reject(new LinkError('TIMEOUT', `设备 ${this.id} 请求 ${message.id} 超时`));
      }, timeout);
      this.pending.set(message.id, {
        resolve: (msg) => { clearTimeout(timer); this.pending.delete(message.id); resolve(msg); },
        reject: (err) => { clearTimeout(timer); this.pending.delete(message.id); reject(err); },
        timer,
        expectType,
      });
      try {
        this.#sendRaw(message);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(message.id);
        reject(new LinkError('SEND_FAILED', err.message));
      }
    });
  }

  #handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.kind && message.seq != null) {
      this.#ingestObservation(message);
      return;
    }
    const pending = message.id != null ? this.pending.get(message.id) : null;
    if (pending) {
      if (pending.expectType && message.type && message.type !== pending.expectType) {
        // hello/read 等响应类型不符时仍交给等待者判断。
      }
      pending.resolve(message);
    }
  }

  #ingestObservation(obs) {
    const key = `${obs.boot}:${obs.seq}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (obs.boot === this.boot && obs.seq > this.lastSeq) this.lastSeq = obs.seq;
    try {
      this.onObservation(obs);
    } catch (err) {
      this.onError(err, obs);
    }
  }

  async close() {
    this.closed = true;
    for (const [, p] of this.pending) clearTimeout(p.timer);
    this.pending.clear();
    try {
      if (this.mode === 'udp') await new Promise((resolve) => this.socket?.close?.(resolve));
      else this.socket?.destroy();
    } catch { /* noop */ }
    this.connected = false;
  }
}

export class LinkError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LinkError';
    this.code = code;
  }
}

/** 台架控制端（line）：advance / inject / offline / online / restart / commands。 */
export class ControllerLink {
  constructor({ port, host = HOST }) {
    this.port = port;
    this.host = host;
    this.socket = null;
    this.waiters = [];
    this.chain = Promise.resolve();
  }

  async connect() {
    const socket = createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    socket.on('error', () => {});
    const decode = decoder('line', (message) => {
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(message);
    });
    socket.on('data', (bytes) => { try { decode(bytes); } catch { socket.destroy(); } });
    await once(socket, 'connect');
    return this;
  }

  #call(message, match) {
    const run = this.chain.then(() => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new LinkError('TIMEOUT', `控制端 ${message.op} 超时`)), 5000);
      this.waiters.push({
        resolve: (msg) => { clearTimeout(timer); resolve(match ? match(msg) : msg); },
        reject,
      });
      this.socket.write(encode('line', message));
    }));
    // 保持链继续，不因单次失败断链。
    this.chain = run.catch(() => {});
    return run;
  }

  advance(to) {
    return this.#call({ op: 'advance', to }, (msg) => {
      if (msg.type !== 'advanced') throw new LinkError('BAD_CONTROL_REPLY', `advance 应答异常：${JSON.stringify(msg)}`);
      return msg;
    });
  }

  inject(device, kind, body) {
    return this.#call({ op: 'inject', device, kind, body }, (msg) => {
      if (msg.type !== 'controlled') throw new LinkError('BAD_CONTROL_REPLY', `inject 应答异常：${JSON.stringify(msg)}`);
      return msg;
    });
  }

  commands() {
    return this.#call({ op: 'commands' }, (msg) => {
      if (msg.type !== 'commands') throw new LinkError('BAD_CONTROL_REPLY', 'commands 应答异常');
      return msg.commands ?? [];
    });
  }

  control(device, op) {
    return this.#call({ op, device }, (msg) => {
      if (msg.type !== 'controlled') throw new LinkError('BAD_CONTROL_REPLY', `${op} 应答异常`);
      return msg;
    });
  }

  close() {
    try { this.socket?.destroy(); } catch { /* noop */ }
  }
}
