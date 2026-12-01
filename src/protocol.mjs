// 交换协议：TCP 字节流 = UTF-8 的换行分隔 JSON（NDJSON）。
// 信封结构：{ channel, session, record }。
// 分片边界没有消息含义——一条消息可能跨多个 chunk，一个 chunk 也可能含多条消息。
// 本模块只负责字节/文本 -> 信封对象；设备语义在 ledger / ramp / reconcile 中处理。

import { connect as netConnect, createServer } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const WIRE_FIXTURE = join(REPO_ROOT, 'fixtures', 'wire.json');

/**
 * 增量 NDJSON 解析器。
 * const p = new NdjsonParser();
 * p.on('envelope', e => ...) 或 for (const e of p.push(chunk)) ...
 * push 返回本次完整解析出的信封数组；残片留在内部等待下一次 push。
 */
export class NdjsonParser {
  constructor() {
    this._tail = '';
  }

  push(chunk) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    this._tail += text;
    const out = [];
    let nl;
    // 兼容 \r\n 与孤立 \r；按 \n 切分后去掉行尾 \r。
    while ((nl = this._tail.indexOf('\n')) !== -1) {
      let line = this._tail.slice(0, nl);
      this._tail = this._tail.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      line = line.trim();
      if (line.length === 0) continue;
      out.push(JSON.parse(line));
    }
    return out;
  }

  /** 流结束时调用：若最后一行没有换行符，也尝试解析。 */
  end() {
    const line = this._tail.trim();
    this._tail = '';
    return line ? [JSON.parse(line)] : [];
  }
}

/** 把十六进制分片数组拼接并解析为信封数组（用于 fixtures/wire.json 离线读取）。 */
export function decodeHexSession(chunks) {
  const bytes = Buffer.concat(chunks.map((hex) => Buffer.from(hex, 'hex')));
  const parser = new NdjsonParser();
  return [...parser.push(bytes), ...parser.end()];
}

/** 读取 fixtures/wire.json：两次 TCP 连接各自的分片流 -> 信封。 */
export async function loadWireSessions(wirePath = WIRE_FIXTURE) {
  const doc = JSON.parse(await readFile(wirePath, 'utf8'));
  if (!Array.isArray(doc)) throw new Error('wire.json 应为会话数组');
  const sessions = doc.map((chunks) => decodeHexSession(chunks));
  const records = sessions.flat().map((env) => env.record);
  return { sessions, envelopes: sessions.flat(), records, raw: doc };
}

/** 序列化一个信封为一行 NDJSON 字节。 */
export function encodeEnvelope(envelope) {
  return Buffer.from(JSON.stringify(envelope) + '\n', 'utf8');
}

export function sendEnvelope(socket, envelope) {
  socket.write(encodeEnvelope(envelope));
}

/** 从 socket 异步迭代解析出的信封（自动处理跨包残片）。 */
export async function* readEnvelopes(socket) {
  const parser = new NdjsonParser();
  for await (const chunk of socket) {
    yield* parser.push(chunk);
  }
  yield* parser.end();
}

/**
 * 启动一个回环回放服务器：每接受一条连接，按连接顺序重放一个 wire 会话的原始十六进制字节。
 * 与 wire.test.mjs 的裸字节中继一致，但封装为可复用入口。
 */
export async function startFixtureReplay(wirePath = WIRE_FIXTURE) {
  const { raw } = await loadWireSessions(wirePath);
  let index = 0;
  const server = createServer((socket) => {
    const chunks = raw[index++];
    if (!chunks) {
      socket.end();
      return;
    }
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const port = server.address().port;
  return {
    server,
    port,
    sessionCount: raw.length,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** 连接回环端口并返回 { socket, envelopes }，envelopes 是异步可迭代对象。 */
export function connectEnvelopes({ host = '127.0.0.1', port }) {
  const socket = netConnect({ host, port });
  return { socket, envelopes: readEnvelopes(socket), ready: once(socket, 'connect') };
}

/** 简单延时（联调节拍用）。 */
export const delay = (ms) => new Promise((r) => setTimeout(r, ms));
