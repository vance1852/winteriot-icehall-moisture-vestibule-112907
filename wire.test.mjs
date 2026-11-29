// 气闸只走回环地址：把预置的两段分片原样重发，客户端应按行重组。
// 测试故意把一个 JSON 对象切在两个分片里，确认分片边界没有消息含义。

import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { MessageDecoder, collectMessages, decodeStream, encodeMessage } from './wire.mjs';
import { createLedger } from './ledger.mjs';

const sessions = JSON.parse(await readFile(new URL('./fixtures/wire.json', import.meta.url), 'utf8'));

async function withRelay(fn) {
  let index = 0;
  const relay = createServer(socket => {
    const chunks = sessions[index++];
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  relay.listen({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  try {
    return await fn(relay.address().port);
  } finally {
    relay.close();
    await once(relay, 'close');
  }
}

test('重连时能够原样取得两个合成报文流', async () => {
  await withRelay(async port => {
    const observed = [];
    for (const chunks of sessions) {
      const messages = await collectMessages(port);
      observed.push(messages);
      assert.equal(messages.length, 3);
    }
    assert.equal(observed.length, sessions.length);
    const flat = observed.flat();
    assert.deepEqual(flat.map(message => message.channel), ['events', 'events', 'events', 'events', 'events', 'events']);
    assert.deepEqual(flat.map(message => message.session), ['A', 'A', 'A', 'B', 'A', 'B']);
  });
});

test('分片边界落在 JSON 对象中间也不影响重组', () => {
  const chunkA = Buffer.from('{"channel":"events","session":"A","record":{"device":"A",', 'utf8');
  const chunkB = Buffer.from('"cycle":4,"kind":"enter","group":"G1","at":1}}\n', 'utf8');
  const decoder = new MessageDecoder();
  assert.deepEqual(decoder.push(chunkA), []);
  const messages = decoder.push(chunkB);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].record, { device: 'A', cycle: 4, kind: 'enter', group: 'G1', at: 1 });
  assert.deepEqual(decoder.end(), []);
});

test('UTF-8 多字节字符跨分片时不会损坏', () => {
  const bytes = Buffer.from('{"channel":"events","session":"甲","record":{"device":"甲","cycle":1,"kind":"door-close","door":"outer","at":2}}\n', 'utf8');
  const cut = bytes.indexOf(Buffer.from('甲', 'utf8')) + 1;
  const decoder = new MessageDecoder();
  const first = decoder.push(bytes.subarray(0, cut));
  const second = decoder.push(bytes.subarray(cut));
  const messages = [...first, ...second];
  assert.equal(messages.length, 1);
  assert.equal(messages[0].session, '甲');
});

test('一行里出现多个报文和空行都能处理', () => {
  const decoder = new MessageDecoder();
  const line = JSON.stringify({ channel: 'events', session: 'A', record: { device: 'A', cycle: 1, kind: 'door-close', door: 'outer', at: 1 } });
  const messages = decoder.push(Buffer.from(`${line}\n\n${line}\n`));
  assert.equal(messages.length, 2);
});

test('不合规报文显式报错而不是被跳过', () => {
  const decoder = new MessageDecoder();
  assert.throws(() => decoder.push(Buffer.from('不是 JSON\n')), /合法 JSON/);
  assert.throws(() => decoder.push(Buffer.from('{"session":"A","record":{}}\n')), /channel/);
  assert.throws(() => decoder.push(Buffer.from('{"channel":"events","session":"A"}\n')), /record/);
  assert.throws(() => encodeMessage({ channel: 'events' }), /channel 和 record/);
});

test('异步流与编码函数可以互相往返', async () => {
  const payload = [
    { channel: 'events', session: 'A', record: { device: 'A', cycle: 1, kind: 'flush', at: 2, reduction: [1, 2] } },
    { channel: 'hall', session: 'A', record: { removal: 9, trainingReserve: 1 } },
  ];
  const bytes = Buffer.concat(payload.map(encodeMessage));
  const received = [];
  for await (const message of decodeStream([bytes.subarray(0, 7), bytes.subarray(7)])) {
    received.push(message);
  }
  assert.deepEqual(received, payload);
});

test('线上报文按 channel 进入账本并保留来源 session', async () => {
  await withRelay(async port => {
    const ledger = createLedger({
      hall: { removal: 12, trainingReserve: 5 },
      vestibules: { A: { capacity: 5 }, B: { capacity: 3 } },
      groups: [
        { id: 'G1', size: 4, wait: 5 },
        { id: 'G2', size: 3, wait: 8, maySplit: true },
      ],
    });
    for (const message of await collectMessages(port)) ledger.ingest(message);
    const view = ledger.vestibuleView('A');
    assert.equal(view.activeCycle, '4');
    assert.equal(view.doors.bothClosed, true);
    // 本周期第 4 周期没有置换；第 3 周期的置换晚到，不能替他置换。
    assert.equal(view.replacementComplete, false);
    assert.deepEqual(view.waiting.map(item => item.group), ['G1']);
    const late = ledger.listEvents().filter(event => event.late);
    assert.deepEqual(late.map(event => event.cycle), ['3']);
  });
});

test('未知 channel 在账本入口被拒绝', () => {
  const ledger = createLedger({ hall: { removal: 12, trainingReserve: 5 } });
  assert.throws(
    () => ledger.ingest({ channel: 'telemetry', session: 'A', record: {} }),
    /未知 channel/,
  );
  assert.equal(ledger.listEvents().length, 0);
});
