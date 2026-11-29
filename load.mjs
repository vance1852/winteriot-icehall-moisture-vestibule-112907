// 外门开口带来的湿负荷。规程只给出“开口时长 × 室外湿度”决定一段可用
// 范围，折算还受实际关门与置换条件影响，因此这里返回的是区间而非点值。
//
// 约定：负荷单位与 fixtures 一致，是无单位量；开口时长用分钟。默认
// 折算率把“每分钟、每单位相对湿度”的进入量折成一个负荷单位。

const DEFAULT_RATE = 0.05;
const DEFAULT_TOLERANCE = 0.2;

export function openingLoadInterval({ minutes, humidity, rate = DEFAULT_RATE, tolerance = DEFAULT_TOLERANCE } = {}) {
  const duration = Number(minutes);
  const relative = Number(humidity);
  if (!Number.isFinite(duration) || duration < 0) {
    throw new TypeError('外门开口时长必须是非负数字');
  }
  if (!Number.isFinite(relative) || relative < 0) {
    throw new TypeError('室外湿度必须是非负数字');
  }
  const rateValue = Number(rate);
  const toleranceValue = Number(tolerance);
  if (!Number.isFinite(rateValue) || rateValue <= 0) {
    throw new TypeError('折算率必须是正数');
  }
  if (!Number.isFinite(toleranceValue) || toleranceValue < 0 || toleranceValue >= 1) {
    throw new TypeError('折算容差必须在 [0, 1) 内');
  }
  const center = duration * relative * rateValue;
  return [center * (1 - toleranceValue), center * (1 + toleranceValue)];
}

// 实际关门时刻晚于计划开口时，多出来的那段开口按同一折算率补算；
// 置换能抵掉的部分由调用方用 reduction 再减，不在这里假定置换量。
export function extraOpeningLoad({ plannedMinutes, actualMinutes, humidity, rate, tolerance } = {}) {
  const planned = Number(plannedMinutes);
  const actual = Number(actualMinutes);
  if (!Number.isFinite(planned) || planned < 0) throw new TypeError('计划开口时长必须是非负数字');
  if (!Number.isFinite(actual) || actual < 0) throw new TypeError('实际开口时长必须是非负数字');
  if (actual <= planned) return [0, 0];
  return openingLoadInterval({ minutes: actual - planned, humidity, rate, tolerance });
}

// 室外湿度变化后，同样开口时长对应的负荷范围。用于现场湿源改变时重估。
export function reestimateLoad({ minutes, previousHumidity, nextHumidity, previousLoad, rate, tolerance } = {}) {
  if (previousLoad !== undefined) {
    const [low, high] = previousLoad;
    const previous = Number(previousHumidity);
    const next = Number(nextHumidity);
    if (!Number.isFinite(previous) || previous <= 0) throw new TypeError('原室外湿度必须是正数');
    if (!Number.isFinite(next) || next < 0) throw new TypeError('新室外湿度必须是非负数字');
    const factor = next / previous;
    return [low * factor, high * factor];
  }
  return openingLoadInterval({ minutes, humidity: nextHumidity, rate, tolerance });
}
