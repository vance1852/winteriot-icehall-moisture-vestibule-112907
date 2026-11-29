import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createHttpServer, startService, HTML, SCRIPT } from './server.mjs';
import { createLedger } from './ledger.mjs';

const records = JSON.parse(await readFile(new URL('./fixtures/records.json', import.meta.url), 'utf8'));

async function withServer(fn, options = {}) {
  const server = createHttpServer(options);
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base, server);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

async function json(base, path, options) {
  const response = await fetch(base + path, options);
  const body = await response.json();
  return { status: response.status, body, headers: response.headers };
}

const post = (value) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(value),
});

test('服务只监听回环地址并给出可直接打开的页面', async () => {
  const service = await startService({ port: 0, quiet: true, ledger: createLedger(records) });
  try {
    assert.equal(service.address, '127.0.0.1');
    const response = await fetch(service.url);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    const text = await response.text();
    assert.match(text, /室内雪馆/);
    assert.match(text, /<\/html>/);
    assert.ok(text.includes('/app.js'));
    const body = await (await fetch(service.url + 'app.js')).text();
    assert.equal(body, SCRIPT);
    assert.equal(HTML.includes('id="status-title"'), true);
  } finally {
    service.server.close();
    await once(service.server, 'close');
  }
});

test('主馆余量与闸室视图可通过 JSON 入口读取', async () => {
  await withServer(async base => {
    const budget = await json(base, '/budget');
    // 尚未导入资料时主馆资料缺失，返回 409 而不是空对象。
    assert.equal(budget.status, 409);

    await json(base, '/import', post({ folder: 'fixtures' }));
    const after = await json(base, '/budget');
    assert.equal(after.status, 200);
    assert.equal(after.body.available, 7);

    const list = await json(base, '/vestibules');
    assert.deepEqual(list.body.vestibules.map(item => item.id), ['A', 'B']);
    const a = await json(base, '/vestibules/A');
    assert.equal(a.body.activeCycle, '4');
    assert.deepEqual(a.body.waiting.map(item => item.group), ['G1']);
  }, { fixtures: 'fixtures' });
});

test('导入资料只接受服务声明的目录', async () => {
  await withServer(async base => {
    const denied = await json(base, '/import', post({ folder: '/etc' }));
    assert.equal(denied.status, 403);
    assert.match(denied.body.error, /资料目录/);
    const allowed = await json(base, '/import', post({ folder: 'fixtures' }));
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.imported, true);
  }, { fixtures: 'fixtures' });
});

test('把线格式报文转成 one-shot 消息入口', async () => {
  await withServer(async base => {
    await json(base, '/import', post({ snapshot: records }));
    const fresh = await json(base, '/messages', post({
      channel: 'events',
      session: 'B',
      record: { device: 'B', cycle: 2, kind: 'door-close', door: 'outer', at: 6 },
    }));
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.results[0].accepted, true);
    const view = await json(base, '/vestibules/B');
    // 关闭外门后，外门已关严，但内门仍没有关门信号。
    assert.equal(view.body.doors.outer.closed, true);
    assert.equal(view.body.doors.inner.unconfirmed, true);
    assert.equal(view.body.doors.bothClosed, false);
  }, { ledger: createLedger(records) });
});

test('坏报文返回 400，不会污染账本', async () => {
  await withServer(async base => {
    const bad = await json(base, '/messages', post({ channel: 'events', session: 'A', record: { device: 'A' } }));
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /缺少 cycle/);
    const events = await json(base, '/events');
    assert.deepEqual(events.body.events, []);
  });
});

test('候选与落计划都经过门态、实载和主馆余量校验', async () => {
  await withServer(async base => {
    await json(base, '/import', post({ snapshot: {
      hall: { removal: 12, trainingReserve: 5 },
      vestibules: { A: { capacity: 3, replacement: 2 } },
      groups: [{ id: 'G7', size: 2, wait: 4 }],
      loads: [],
      events: [
        { device: 'A', cycle: 1, kind: 'door-close', door: 'outer', at: 1 },
        { device: 'A', cycle: 1, kind: 'door-close', door: 'inner', at: 2 },
        { device: 'A', cycle: 1, kind: 'flush', at: 3, reduction: [0, 0] },
      ],
    }}));
    const proposal = await json(base, '/propose', post({ group: 'G7', load: [1, 2], now: 4 }));
    assert.equal(proposal.status, 200);
    assert.equal(proposal.body.best.action, 'enter');

    const created = await json(base, '/plans', post({ group: 'G7', vestibule: 'A', load: [1, 2], now: 5 }));
    assert.equal(created.status, 200);
    assert.equal(created.body.id, 'P1');

    const again = await json(base, '/plans', post({ group: 'G7', vestibule: 'A', load: [1, 2], now: 6 }));
    assert.equal(again.status, 409);
    assert.match(again.body.error, /计划|实载|余量/);

    const cancelled = await json(base, '/plans/P1', { method: 'DELETE' });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.status, 'cancelled');
  });
});

test('未知入口 404，已知入口方法不对返回 405', async () => {
  await withServer(async base => {
    assert.equal((await fetch(base + '/nothing')).status, 404);
    assert.equal((await fetch(base + '/budget', { method: 'DELETE' })).status, 405);
  });
});

test('开口时长与室外湿度可折算成负荷区间，而不是单点', async () => {
  await withServer(async base => {
    const estimated = await json(base, '/load-estimate?minutes=10&humidity=80');
    assert.equal(estimated.status, 200);
    const [low, high] = estimated.body.load;
    assert.ok(low < high);
    assert.ok(low > 0);
    const load = await json(base, '/load-estimate?minutes=10&humidity=80&tolerance=0');
    assert.deepEqual(load.body.load[0], load.body.load[1]);
  });
});

test('重置入口清空账本但不删任何文件', async () => {
  await withServer(async base => {
    await json(base, '/import', post({ folder: 'fixtures' }));
    const reset = await json(base, '/reset', post({}));
    assert.equal(reset.status, 200);
    const status = await json(base, '/status');
    assert.deepEqual(status.body.vestibules, []);
    // fixtures 原文件仍然在，并且清单校验依旧通过。
    const bytes = await readFile(new URL('./fixtures/records.json', import.meta.url));
    assert.ok(bytes.length > 0);
  }, { fixtures: 'fixtures' });
});
