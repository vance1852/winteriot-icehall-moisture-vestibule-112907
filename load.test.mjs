import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addInterval,
  subtractInterval,
  sumIntervals,
  toInterval,
  toNonNegativeInterval,
} from './interval.mjs';
import {
  extraOpeningLoad,
  openingLoadInterval,
  reestimateLoad,
} from './load.mjs';

test('区间加减保留不确定范围并截到零', () => {
  assert.deepEqual(addInterval([1, 2], [3, 4]), [4, 6]);
  assert.deepEqual(sumIntervals([[1, 2], [3, 5]]), [4, 7]);
  // 最坏情况用左下界减右上界，零以下不再出现负数。
  assert.deepEqual(subtractInterval([6, 9], [3, 4]), [2, 6]);
  assert.deepEqual(subtractInterval([1, 2], [5, 5]), [0, 0]);
});

test('非法区间和顺序颠倒的区间被处理', () => {
  assert.deepEqual(toInterval([5, 2]), [2, 5]);
  assert.deepEqual(toNonNegativeInterval([-3, 4]), [0, 4]);
  assert.throws(() => toInterval([1]), /区间/);
  assert.throws(() => toInterval([1, 'x']), /有限数字/);
});

test('开口时长与湿度给出一段负荷范围，容差为零时收成单点', () => {
  const [low, high] = openingLoadInterval({ minutes: 10, humidity: 80 });
  assert.ok(low > 0 && low < high);
  const fixed = openingLoadInterval({ minutes: 10, humidity: 80, tolerance: 0 });
  assert.equal(fixed[0], fixed[1]);
  assert.ok(Math.abs(fixed[0] - 10 * 80 * 0.05) < 1e-9);
  // 湿度越高、开口越久，负荷越大。
  assert.ok(openingLoadInterval({ minutes: 20, humidity: 80 })[1] > high);
  assert.ok(openingLoadInterval({ minutes: 10, humidity: 90 })[0] > low);
});

test('开口参数不合法时显式报错', () => {
  assert.throws(() => openingLoadInterval({ minutes: -1, humidity: 50 }), /时长/);
  assert.throws(() => openingLoadInterval({ minutes: 1, humidity: -2 }), /湿度/);
  assert.throws(() => openingLoadInterval({ minutes: 1, humidity: 2, rate: 0 }), /折算率/);
  assert.throws(() => openingLoadInterval({ minutes: 1, humidity: 2, tolerance: 1 }), /容差/);
});

test('实际关门晚于计划时只补多出来的那段开口', () => {
  assert.deepEqual(extraOpeningLoad({ plannedMinutes: 10, actualMinutes: 6, humidity: 50 }), [0, 0]);
  const extra = extraOpeningLoad({ plannedMinutes: 10, actualMinutes: 15, humidity: 50 });
  assert.deepEqual(extra, openingLoadInterval({ minutes: 5, humidity: 50 }));
});

test('室外湿度变化后按比例重估已有范围', () => {
  assert.deepEqual(reestimateLoad({ previousLoad: [2, 4], previousHumidity: 50, nextHumidity: 100 }), [4, 8]);
  assert.deepEqual(reestimateLoad({ previousLoad: [2, 4], previousHumidity: 50, nextHumidity: 25 }), [1, 2]);
  assert.throws(() => reestimateLoad({ previousLoad: [2, 4], previousHumidity: 0, nextHumidity: 50 }), /原室外湿度/);
});
