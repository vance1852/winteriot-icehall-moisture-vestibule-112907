// 无单位区间的加减。负荷和置换量都按 [下界, 上界] 记录，避免把不确定的
// 仪表读数当成一个确定值。所有结果保持下界不大于上界且非负。

export function toInterval(value, name = '区间') {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new TypeError(`${name}必须是两个数字组成的区间`);
  }
  const low = Number(value[0]);
  const high = Number(value[1]);
  if (!Number.isFinite(low) || !Number.isFinite(high)) {
    throw new TypeError(`${name}的边界必须是有限数字`);
  }
  return low <= high ? [low, high] : [high, low];
}

export function toNonNegativeInterval(value, name = '负荷区间') {
  const [low, high] = toInterval(value, name);
  return [Math.max(0, low), Math.max(0, high)];
}

export function addInterval(left, right) {
  return [left[0] + right[0], left[1] + right[1]];
}

// left - right：最坏情况用 left 下界减 right 上界，最好情况用 left 上界减
// right 下界，再截到零。
export function subtractInterval(left, right) {
  return [Math.max(0, left[0] - right[1]), Math.max(0, left[1] - right[0])];
}

export function sumIntervals(intervals) {
  return intervals.reduce((total, item) => addInterval(total, item), [0, 0]);
}

export function containsInterval(outer, inner) {
  return outer[0] <= inner[0] && inner[1] <= outer[1];
}

export function roundInterval(value, digits = 3) {
  const factor = 10 ** digits;
  return value.map(bound => Math.round(bound * factor) / factor);
}
