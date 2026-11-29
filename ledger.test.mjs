// 账本规则：三种门信号不能互替、两门不能同时开、两闸室共享主馆余量、
// 旧周期晚到的信号只记在原周期。测试用合成资料，不依赖清单保护的 fixtures。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLedger, LedgerConflict } from './ledger.mjs';

const base = (overrides = {}) => ({
  hall: { removal: 12, trainingReserve: 5 },
  vestibules: {
    A: { capacity: 5, replacement: 2 },
    B: { capacity: 3, replacement: 2 },
  },
  groups: [
    { id: 'G1', size: 4, wait: 5, maySplit: false },
    { id: 'G2', size: 3, wait: 8, maySplit: true },
  ],
  loads: [],
  events: [],
  ...overrides,
});

const event = (record) => ({ channel: 'events', session: record.device, record });

test('从 fixtures 读取的两间闸室独立但共享主馆余量', async () => {
  const records = JSON.parse(await readFile(new URL('./fixtures/records.json', import.meta.url), 'utf8'));
  const ledger = createLedger(records);
  const status = ledger.status();
  assert.equal(status.vestibules.length, 2);
  // 训练面预留先扣掉：12 - 5 = 7。A 的负荷被本周期置换减到 3–6，B 为 1–3。
  assert.equal(status.budget.available, 7);
  assert.deepEqual(status.budget.used, [3, 9]);
  // 最坏情况已无余量，只有乐观上界还有 4。
  assert.equal(status.budget.remaining, 0);
  assert.equal(status.budget.remainingHigh, 4);
  assert.ok(status.budget.used[1] > status.budget.remaining);
});

test('A 的旧周期置换晚到，不改写 A 当前周期的门态与置换', async () => {
  const ledger = createLedger(base());
  ledger.ingest(event({ device: 'A', cycle: 4, kind: 'enter', group: 'G1', at: 1 }));
  ledger.ingest(event({ device: 'A', cycle: 4, kind: 'door-close', door: 'outer', at: 3 }));
  ledger.ingest(event({ device: 'A', cycle: 3, kind: 'flush', at: 3, observedAt: 0, reduction: [5, 5] }));
  const view = ledger.vestibuleView('A');
  assert.equal(view.activeCycle, '4');
  assert.equal(view.replacementComplete, false);
  assert.equal(view.flushedAt, null);
  assert.deepEqual(ledger.status().lateSignals.map(signal => signal.cycle), ['3']);

  ledger.ingest(event({ device: 'A', cycle: 4, kind: 'flush', at: 4, reduction: [3, 4] }));
  const after = ledger.vestibuleView('A');
  assert.equal(after.replacementComplete, true);
  assert.equal(after.flushedAt, 4);
});

test('开过、关严、置换完毕是三种信号，不能互相替代', () => {
  const ledger = createLedger(base());
  // 只收到“进入”：外门开过，但没有关门信号。
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'enter', group: 'G1', at: 1 }));
  let view = ledger.vestibuleView('A');
  assert.equal(view.doors.outer.opened, true);
  assert.equal(view.doors.outer.open, false);
  assert.equal(view.doors.outer.unconfirmed, true);
  assert.equal(view.doors.bothClosed, false);
  assert.deepEqual(view.mayOpen, []);

  // 补到关门，门关严了，但没有置换，内门仍不能开。
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'door-close', door: 'outer', at: 2 }));
  view = ledger.vestibuleView('A');
  assert.equal(view.doors.bothClosed, true);
  assert.equal(view.replacementComplete, false);
  assert.deepEqual(view.mayOpen, ['outer']);
  assert.ok(view.blockedDoors.includes('inner'));

  // 置换之后两扇门都具备开启条件。
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'flush', at: 3, reduction: [0, 1] }));
  view = ledger.vestibuleView('A');
  assert.equal(view.replacementComplete, true);
  assert.deepEqual(view.mayOpen.sort(), ['inner', 'outer']);
});

test('两扇门不能同时开：一扇未关严时又开另一扇会记为互锁冲突', () => {
  const ledger = createLedger(base());
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'door-open', door: 'outer', at: 1 }));
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'door-open', door: 'inner', at: 2 }));
  const view = ledger.vestibuleView('A');
  assert.equal(view.doors.interlockViolation, true);
  assert.deepEqual(view.doors.openDoors, ['outer', 'inner']);
  assert.deepEqual(view.mayOpen, []);
  assert.ok(view.warnings.some(warning => warning.type === 'interlock'));

  // 各自关门后冲突解除，但记录仍然存在过。
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'door-close', door: 'outer', at: 3 }));
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'door-close', door: 'inner', at: 4 }));
  const closed = ledger.vestibuleView('A');
  assert.equal(closed.doors.interlockViolation, false);
  assert.equal(closed.doors.bothClosed, true);
});

test('手动开另一扇门而没有补到关门信号时，两个可开位置都清空', () => {
  const ledger = createLedger(base());
  ledger.ingest(event({ device: 'A', cycle: 7, kind: 'door-close', door: 'outer', at: 1 }));
  ledger.ingest(event({ device: 'A', cycle: 7, kind: 'flush', at: 2, reduction: [0, 0] }));
  assert.deepEqual(ledger.vestibuleView('A').mayOpen.sort(), ['inner', 'outer']);
  // 操作员手动开了内门，但没有关门信号。
  ledger.ingest(event({ device: 'A', cycle: 7, kind: 'door-open', door: 'inner', at: 3 }));
  const view = ledger.vestibuleView('A');
  assert.equal(view.doors.inner.open, true);
  assert.deepEqual(view.mayOpen, []);
});

test('按实际开门周期辨认已过门组和仍在闸室的人', () => {
  const ledger = createLedger(base({
    groups: [
      { id: 'G1', size: 4, wait: 5 },
      { id: 'G2', size: 3, wait: 8, maySplit: true },
      { id: 'G3', size: 2, wait: 4 },
    ],
  }));
  ledger.ingest(event({ device: 'A', cycle: 5, kind: 'enter', group: 'G1', at: 1 }));
  ledger.ingest(event({ device: 'A', cycle: 5, kind: 'enter', group: 'G2', at: 2 }));
  ledger.ingest(event({ device: 'A', cycle: 5, kind: 'inner-pass', group: 'G2', at: 4, observedCount: [3, 3] }));
  ledger.ingest(event({ device: 'A', cycle: 5, kind: 'door-close', door: 'outer', at: 5 }));
  ledger.ingest(event({ device: 'A', cycle: 5, kind: 'door-close', door: 'inner', at: 6 }));
  ledger.ingest(event({ device: 'A', cycle: 4, kind: 'inner-pass', group: 'G3', at: 9, observedCount: [2, 2] }));

  const view = ledger.vestibuleView('A');
  assert.deepEqual(view.waiting.map(item => item.group), ['G1']);
  assert.deepEqual(view.waiting[0].waiting, [4, 4]);
  // G3 只在旧周期出现过，不算当前周期的过门组。
  assert.equal(view.activeCycle, '5');
  assert.deepEqual(view.waitingCount, [4, 4]);
});

test('部分过门按实载范围记，余量用下界扣除', () => {
  const ledger = createLedger(base());
  ledger.ingest(event({ device: 'A', cycle: 2, kind: 'enter', group: 'G2', at: 1 }));
  ledger.ingest(event({ device: 'A', cycle: 2, kind: 'inner-pass', group: 'G2', at: 2, observedCount: [1, 2] }));
  const view = ledger.vestibuleView('A');
  assert.deepEqual(view.waiting[0].observedCount, [1, 2]);
  assert.deepEqual(view.waiting[0].waiting, [1, 2]);
  assert.equal(view.free, 5 - 2);
});

test('候场超过原等待窗口时提示重新安排', () => {
  const ledger = createLedger(base());
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'enter', group: 'G1', at: 10 }));
  const view = ledger.vestibuleView('A', { now: 20 });
  assert.equal(view.waiting[0].elapsed, 10);
  assert.equal(view.waiting[0].remainingWait, 0);
  assert.equal(view.waiting[0].overtime, true);
  assert.ok(view.warnings.some(warning => warning.type === 'overtime'));
});

test('计划需要门关严、闸室空、实载够且主馆余量够', () => {
  const ledger = createLedger(base());
  assert.throws(
    () => ledger.createPlan({ group: 'G1', vestibule: 'A', load: [1, 2] }),
    error => error instanceof LedgerConflict && /置换/.test(error.message) || /门/.test(error.message),
  );

  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'door-close', door: 'outer', at: 1 }));
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'door-close', door: 'inner', at: 2 }));
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'flush', at: 3, reduction: [0, 0] }));
  const plan = ledger.createPlan({ group: 'G1', vestibule: 'A', load: [1, 2] }, { now: 4 });
  assert.equal(plan.id, 'P1');
  assert.equal(plan.cycle, '2');
  assert.equal(plan.status, 'planned');
  // 计划占用的负荷计入已用，后续计划会看到更小的余量。
  assert.deepEqual(ledger.hallBudget().reserved, [1, 2]);
  assert.equal(ledger.hallBudget().remaining, 5);

  ledger.cancelPlan('P1');
  assert.equal(ledger.hallBudget().remaining, 7);
});

test('主馆余量不够时拒绝落计划，并给出乐观上界供班组判断', () => {
  const ledger = createLedger(base({
    vestibules: { A: { capacity: 8, replacement: 1 } },
    groups: [{ id: 'G9', size: 6, wait: 5 }],
    loads: [{ zone: 'A', cycle: 3, load: [6, 9] }],
  }));
  ledger.ingest(event({ device: 'A', cycle: 3, kind: 'door-close', door: 'outer', at: 1 }));
  ledger.ingest(event({ device: 'A', cycle: 3, kind: 'door-close', door: 'inner', at: 2 }));
  // 只有 0–1 的置换量，最坏情况仍占 5–9，可用 7 已经没有余量。
  ledger.ingest(event({ device: 'A', cycle: 3, kind: 'flush', at: 3, reduction: [0, 1] }));
  const budget = ledger.hallBudget();
  assert.equal(budget.remaining, 0);
  assert.equal(budget.remainingHigh, 2);
  assert.throws(
    () => ledger.createPlan({ group: 'G9', vestibule: 'A', load: [3, 4] }, { now: 4 }),
    error => error instanceof LedgerConflict && /可接湿负荷/.test(error.message),
  );
});

test('等待中的队伍优先按“先放行再安排”给出候选', () => {
  const ledger = createLedger(base());
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'enter', group: 'G1', at: 1 }));
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'door-close', door: 'outer', at: 2 }));
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'flush', at: 3, reduction: [0, 0] }));
  const proposal = ledger.propose({ group: 'G2', load: [1, 1] }, { now: 4 });
  const optionA = proposal.options.find(option => option.vestibule === 'A');
  assert.equal(optionA.action, 'pass-waiting');
  assert.ok(optionA.reasons.some(reason => /过内门/.test(reason)));
  // 内门从未被使用过，外门已关严、置换已完成，因此可以开内门放行。
  assert.equal(optionA.doors.innerCanOpen, true);
});

test('可拆批时只按现在就能进的独立闸室分配', () => {
  const ledger = createLedger(base({
    vestibules: { A: { capacity: 2, replacement: 2 }, B: { capacity: 3, replacement: 2 } },
    groups: [
      { id: 'G1', size: 3, wait: 5 },
      { id: 'G2', size: 4, wait: 8, maySplit: true },
    ],
  }));
  // A 干净且空，当前可进 2 人。B 里 G1 已全部过内门但没补关门信号，当前不可用。
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'door-close', door: 'outer', at: 1 }));
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'door-close', door: 'inner', at: 2 }));
  ledger.ingest(event({ device: 'A', cycle: 1, kind: 'flush', at: 3, reduction: [0, 0] }));
  ledger.ingest(event({ device: 'B', cycle: 1, kind: 'enter', group: 'G1', at: 1 }));
  ledger.ingest(event({ device: 'B', cycle: 1, kind: 'inner-pass', group: 'G1', at: 2, observedCount: [3, 3] }));
  const proposal = ledger.propose({ group: 'G2', load: [1, 2] }, { now: 4 });
  assert.equal(proposal.split.possible, false);
  assert.deepEqual(proposal.split.allocations.map(item => item.vestibule), ['A']);
  // 剩下 2 人没有现在可用的位置，不能把 B 的未来容量算进来。
  assert.match(proposal.split.reason, /仍差 2 人/);
});

test('两个闸室都空且已置换时可以拆批，并把负荷按人数分摊', () => {
  const ledger = createLedger(base({
    vestibules: { A: { capacity: 2, replacement: 2 }, B: { capacity: 3, replacement: 2 } },
    groups: [{ id: 'G2', size: 4, wait: 8, maySplit: true }],
  }));
  for (const device of ['A', 'B']) {
    ledger.ingest(event({ device, cycle: 1, kind: 'door-close', door: 'outer', at: 1 }));
    ledger.ingest(event({ device, cycle: 1, kind: 'door-close', door: 'inner', at: 2 }));
    ledger.ingest(event({ device, cycle: 1, kind: 'flush', at: 3, reduction: [0, 0] }));
  }
  const proposal = ledger.propose({ group: 'G2', load: [3, 7] }, { now: 4 });
  assert.equal(proposal.split.possible, true);
  assert.deepEqual(proposal.split.allocations.map(item => item.vestibule), ['B', 'A']);
  assert.deepEqual(proposal.split.allocations.map(item => item.size), [3, 1]);
  assert.deepEqual(proposal.split.load, [3, 7]);
  assert.equal(proposal.split.ready.length, 2);
});

test('导入下一馆的资料会替换上一馆的账本', () => {
  const ledger = createLedger(base());
  ledger.ingest(event({ device: 'A', cycle: 9, kind: 'door-close', door: 'outer', at: 1 }));
  ledger.seed({
    hall: { removal: 20, trainingReserve: 2 },
    vestibules: { C: { capacity: 6 } },
    groups: [{ id: 'H1', size: 2, wait: 3 }],
    loads: [],
    events: [],
  });
  const status = ledger.status();
  assert.deepEqual(status.vestibules.map(item => item.id), ['C']);
  assert.equal(status.hall.removal, 20);
  assert.equal(status.budget.available, 18);
  assert.deepEqual(status.groups.map(group => group.id), ['H1']);
});

test('导入资料先校验再替换，坏资料不会清空现有账本', () => {
  const ledger = createLedger(base());
  assert.throws(() => ledger.seed({ vestibules: { A: { capacity: -1 } } }), /容量/);
  assert.deepEqual(ledger.listVestibules().map(item => item.id), ['A', 'B']);
});

test('计划可以数组或对象形式导入，非法的计划人数会被拒绝', () => {
  const list = createLedger(base({
    plans: [{ id: 'P7', group: 'G1', vestibule: 'A', size: 1, load: [1, 2] }],
  }));
  assert.deepEqual(list.listPlans().map(plan => plan.id), ['P7']);
  // 新计划编号从导入的计划之后继续。
  list.ingest(event({ device: 'A', cycle: 1, kind: 'door-close', door: 'outer', at: 1 }));
  list.ingest(event({ device: 'A', cycle: 1, kind: 'door-close', door: 'inner', at: 2 }));
  list.ingest(event({ device: 'A', cycle: 1, kind: 'flush', at: 3, reduction: [0, 0] }));
  const created = list.createPlan({ group: 'G2', vestibule: 'A', load: [0, 1] }, { now: 4 });
  assert.equal(created.id, 'P8');

  assert.throws(
    () => createLedger(base({ plans: { X: { group: 'G1', vestibule: 'A', size: 0 } } })),
    /人数/,
  );
});
