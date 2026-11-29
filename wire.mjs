import { StringDecoder } from 'node:string_decoder';
import { connect } from 'node:net';
import { once } from 'node:events';

// 线格式：任意分片上的 UTF-8 换行分隔 JSON。分片边界本身没有消息含义，
// 一个 JSON 对象可能跨多个分片，一行也可能一次到达多帧。
export class MessageDecoder {
  #decoder = new StringDecoder('utf8');
  #buffer = '';
  #ended = false;

  push(chunk) {
    if (this.#ended) throw new Error('解码器已经结束');
    const text = this.#buffer + this.#decoder.write(chunk);
    const lines = text.split('\n');
    this.#buffer = lines.pop() ?? '';
    return lines.filter(line => line.trim() !== '').map(parseLine);
  }

  end(chunk) {
    if (this.#ended) return [];
    this.#ended = true;
    const text =
      this.#buffer +
      (chunk === undefined ? '' : this.#decoder.write(chunk)) +
      this.#decoder.end();
    this.#buffer = '';
    const lines = text.split('\n').filter(line => line.trim() !== '');
    return lines.map(parseLine);
  }
}

function parseLine(line) {
  let value;
  try {
    value = JSON.parse(line.replace(/\r$/, ''));
  } catch (error) {
    throw new Error(`报文不是合法 JSON：${error.message}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('报文必须是 JSON 对象');
  }
  if (typeof value.channel !== 'string' || value.channel === '') {
    throw new Error('报文缺少 channel');
  }
  if (value.session !== undefined && typeof value.session !== 'string') {
    throw new Error('报文 session 必须是字符串');
  }
  if (!value.record || typeof value.record !== 'object' || Array.isArray(value.record)) {
    throw new Error('报文缺少 record 对象');
  }
  return { channel: value.channel, session: value.session, record: value.record };
}

export function encodeMessage(message) {
  if (!message || typeof message !== 'object') throw new TypeError('报文必须是对象');
  if (typeof message.channel !== 'string' || !message.record) {
    throw new TypeError('报文需要 channel 和 record');
  }
  return Buffer.from(JSON.stringify(message) + '\n', 'utf8');
}

// source 是异步可迭代的字节块（net.Socket、Readable 或测试中的数组流）。
export async function* decodeStream(source) {
  const decoder = new MessageDecoder();
  for await (const chunk of source) {
    yield* decoder.push(Buffer.from(chunk));
  }
  yield* decoder.end();
}

export async function collectMessages(port, host = '127.0.0.1') {
  const socket = connect({ host, port });
  try {
    await once(socket, 'connect');
    const messages = [];
    for await (const message of decodeStream(socket)) messages.push(message);
    return messages;
  } finally {
    socket.destroy();
  }
}

// 把 TCP 连接上收到的所有字节转为报文。连接错误不会被静默吞掉。
export async function readConnection(socket) {
  const messages = [];
  for await (const message of decodeStream(socket)) messages.push(message);
  return messages;
}
