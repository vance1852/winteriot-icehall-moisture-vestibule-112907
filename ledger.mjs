// 联调账本。它不替现场下结论，只按“实际开门周期”归类已经到达的信号，
// 并给出后续安排可以使用的余量。约束来自规程与资料：
//   1. 开过、当前关严、闸室空气置换完毕是三种不同的信号，不能互相替代；
//   2. 同一闸室的两扇门不能同时打开；
//   3. 两个闸室的湿量最终进入同一个主馆，除湿能力共享且训练面有预留；
//   4. 晚到的旧信号只记在它自己的周期上，不会改写当前周期的门态。

import {
  addInterval,
  subtractInterval,
  sumIntervals,
  toInterval,
  toNonNegativeInterval,
} from './interval.mjs';
import { openingLoadInterval } from './load.mjs';

const CHANNELS = new Set(['events', 'devices', 'hall', 'groups', 'plans']);

const EVENT_KINDS = new Set(['enter', 'door-open', 'door-close', 'flush', 'inner-pass']);

export class LedgerConflict extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'LedgerConflict';
    this.statusCode = 409;
    this.details = details;
  }
}

export class Ledger {
  #hall = null;
  #vestibules = new Map();
  #groups = new Map();
  #loads = new Map();
  #events = [];
  #plans = new Map();
  #nextPlan = 1;
  #received = 0;
  #maxCycle = new Map();

  constructor(snapshot) {
    if (snapshot !== undefined) this.seed(snapshot);
  }

  clear() {
    this.#hall = null;
    this.#vestibules.clear();
    this.#groups.clear();
    this.#loads.clear();
    this.#events = [];
    this.#plans.clear();
    this.#nextPlan = 1;
    this.#received = 0;
    this.#maxCycle = new Map();
  }

  get hall() {
    return this.#hall;
  }

  seed(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new TypeError('资料必须是对象');
    }
    // 先在一个新账本上完整构建，成功后才替换当前内容；坏资料不会清空现场。
    const next = new Ledger();
    if (snapshot.hall !== undefined) next.#hall = normalizeHall(snapshot.hall);
    for (const [id, value] of entries(snapshot.vestibules, 'vestibules')) {
      next.#vestibules.set(id, normalizeVestibule(id, value));
    }
    for (const group of arrayOf(snapshot.groups, 'groups')) {
      const normalized = normalizeGroup(group);
      next.#groups.set(normalized.id, normalized);
    }
    for (const load of arrayOf(snapshot.loads, 'loads')) {
      next.#recordLoad(normalizeLoad(load));
    }
    for (const event of arrayOf(snapshot.events, 'events')) {
      next.ingest({ channel: 'events', session: event?.device, record: event });
    }
    for (const plan of planEntries(snapshot.plans)) {
      const id = plan.id ? String(plan.id) : `P${next.#nextPlan++}`;
      next.#plans.set(id, normalizePlan(id, plan));
      next.#nextPlan = Math.max(next.#nextPlan, planNumber(id) + 1);
    }
    this.#hall = next.#hall;
    this.#vestibules = next.#vestibules;
    this.#groups = next.#groups;
    this.#loads = next.#loads;
    this.#events = next.#events;
    this.#plans = next.#plans;
    this.#nextPlan = next.#nextPlan;
    this.#received = next.#received;
    this.#maxCycle = next.#maxCycle;
    return this;
  }

  // 一条消息可能只补一部分事实：设备资料、队伍、主馆、计划或单个事件。
  // 返回 accepted 和识别出的附加信息；不合规的报文一律抛错，不静默丢弃。
  ingest(message, { source = 'local' } = {}) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new TypeError('报文必须是对象');
    }
    const { channel, record } = message;
    if (!CHANNELS.has(channel)) throw new TypeError(`未知 channel ${channel}`);
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new TypeError('record 必须是对象');
    }
    const session = message.session ?? source;
    switch (channel) {
      case 'hall':
        this.#hall = normalizeHall(record);
        return { accepted: true, channel, session };
      case 'devices':
        return this.#ingestVestibule(record, session);
      case 'groups':
        return this.#ingestGroup(record, session);
      case 'plans':
        return this.#ingestPlan(record, session);
      case 'events':
        return this.#ingestEvent(record, session);
      default:
        throw new TypeError(`未知 channel ${channel}`);
    }
  }

  ingestMany(messages, options) {
    return arrayOf(messages, 'messages').map(message => this.ingest(message, options));
  }

  #ingestVestibule(record, session) {
    const id = record.id ?? record.device ?? session;
    if (typeof id !== 'string' || id === '') throw new TypeError('设备记录缺少 id');
    const previous = this.#vestibules.get(id);
    const merged = normalizeVestibule(id, {
      ...previous,
      ...record,
      capacity: record.capacity ?? previous?.capacity,
    });
    this.#vestibules.set(id, merged);
    if (record.load !== undefined) {
      this.#recordLoad({ zone: id, ...normalizeLoad({ ...record, zone: id }) });
    }
    return { accepted: true, channel: 'devices', session, id };
  }

  #ingestGroup(record, session) {
    const group = normalizeGroup(record);
    const existing = this.#groups.get(group.id);
    this.#groups.set(group.id, { ...existing, ...group });
    return { accepted: true, channel: 'groups', session, id: group.id };
  }

  #ingestPlan(record, session) {
    const id = record.id ? String(record.id) : `P${this.#nextPlan++}`;
    if (this.#plans.has(id)) throw new LedgerConflict(`计划 ${id} 已存在`, { plan: id });
    const plan = normalizePlan(id, record);
    this.#plans.set(id, plan);
    return { accepted: true, channel: 'plans', session, id };
  }

  #ingestEvent(record, session) {
    const event = normalizeEvent(record);
    // 周期号按设备各自比较：B 的第 100 周期不会让 A 的第 4 周期变成旧信号。
    const cycleNumber = numericCycle(event.cycle);
    const seen = this.#maxCycle.get(event.device) ?? null;
    const late = seen !== null && cycleNumber !== null && cycleNumber < seen;
    if (cycleNumber !== null) {
      this.#maxCycle.set(event.device, seen === null ? cycleNumber : Math.max(seen, cycleNumber));
    }
    const stored = {
      ...event,
      session,
      receivedAt: this.#received++,
      late,
    };
    this.#events.push(stored);
    return {
      accepted: true,
      channel: 'events',
      session,
      event: summarizeEvent(stored),
      late,
    };
  }

  #recordLoad(normalized) {
    const key = `${normalized.zone}#${normalized.cycle}`;
    const existing = this.#loads.get(key);
    this.#loads.set(key, {
      zone: normalized.zone,
      cycle: normalized.cycle,
      load: normalized.load,
      // 同一周期可能先有估计、后有一次实测；保留历史而不是覆盖。
      history: [...(existing?.history ?? []), normalized.load],
    });
  }

  // 主馆能力留给训练面的部分先扣掉，剩下的才由两个闸室共享。
  // used 用负荷上界，remaining 也是最坏情况下的可收量。
  hallBudget({ extra = [] } = {}) {
    if (!this.#hall) throw new LedgerConflict('尚未导入主馆除湿资料');
    const available = Math.max(0, this.#hall.removal - this.#hall.trainingReserve);
    const outstanding = this.outstandingLoads();
    const reserved = [...this.#plans.values()]
      .filter(plan => plan.status === 'planned' && plan.load)
      .map(plan => plan.load);
    const used = sumIntervals([...outstanding, ...reserved, ...extra.map(item => toNonNegativeInterval(item, '额外负荷'))]);
    return {
      removal: this.#hall.removal,
      trainingReserve: this.#hall.trainingReserve,
      available,
      used,
      remaining: Math.max(0, available - used[1]),
      // 只有在所有读数都取下界时才乐观到这个数；判定仍以 remaining 为准。
      remainingHigh: Math.max(0, available - used[0]),
      reserved: sumIntervals(reserved),
    };
  }

  // 已进馆负荷只在本周期完成置换后扣减，而且置换必须晚于本周期最后一次进入。
  // 上一周期的置换晚到时属于上一周期，不会替当前周期腾出余量。
  outstandingLoads() {
    const result = [];
    for (const load of this.#loads.values()) {
      const events = this.#events.filter(event => event.device === load.zone && event.cycle === load.cycle);
      const lastEnter = latest(events.filter(event => event.kind === 'enter'));
      const reductions = events
        .filter(event => event.kind === 'flush')
        .filter(event => !lastEnter || compareChrono(event, lastEnter) >= 0)
        .map(event => event.reduction);
      result.push(subtractInterval(load.load, sumIntervals(reductions)));
    }
    return result;
  }

  listVestibules() {
    return [...this.#vestibules.values()].map(vestibule => ({ ...vestibule }));
  }

  listGroups() {
    return [...this.#groups.values()].map(group => ({ ...group }));
  }

  listLoads() {
    return [...this.#loads.values()].map(load => ({ ...load, history: [...load.history] }));
  }

  listEvents() {
    return this.#events.map(event => ({ ...event }));
  }

  listPlans() {
    return [...this.#plans.values()].map(plan => ({ ...plan }));
  }

  group(id) {
    const found = this.#groups.get(id);
    if (!found) throw new TypeError(`未知队伍 ${id}`);
    return found;
  }

  vestibule(id) {
    const found = this.#vestibules.get(id);
    if (!found) throw new TypeError(`未知闸室 ${id}`);
    return found;
  }

  activeCycle(device) {
    const events = this.#events.filter(event => event.device === device);
    const cycles = events
      .map(event => numericCycle(event.cycle))
      .filter(value => value !== null);
    if (cycles.length === 0) return null;
    return String(Math.max(...cycles));
  }

  nextCycle(device) {
    const active = this.activeCycle(device);
    return active === null ? '1' : String(Number(active) + 1);
  }

  // 单个周期内的事实：门态、进入/过门、置换和等待人数。
  cycleState(device, cycle) {
    const cycleKey = String(cycle);
    const events = this.#events
      .filter(event => event.device === device && event.cycle === cycleKey)
      .sort(compareChrono);
    const enters = events.filter(event => event.kind === 'enter');
    const passes = events.filter(event => event.kind === 'inner-pass');
    const flushes = events.filter(event => event.kind === 'flush');
    const doors = doorState(events);
    const lastEnter = latest(enters);

    const groupIds = [...new Set(enters.map(event => event.group))];
    const waiting = [];
    const passed = [];
    for (const id of groupIds) {
      const group = this.#groups.get(id);
      const groupPasses = passes.filter(event => event.group === id);
      const observed = groupPasses.length === 0
        ? [0, 0]
        : sumIntervals(groupPasses.map(event => event.observedCount ?? [1, 1]));
      const size = group?.size ?? null;
      const waitingRange = size === null
        ? null
        : [
            Math.max(0, size - observed[1]),
            Math.max(0, size - observed[0]),
          ];
      const item = {
        group: id,
        size,
        observedCount: observed,
        waiting: waitingRange,
        enteredAt: latest(enters.filter(event => event.group === id))?.at ?? null,
        passedAt: latest(groupPasses)?.at ?? null,
      };
      if (size !== null && observed[0] >= size) passed.push(item);
      else waiting.push(item);
    }

    return {
      device,
      cycle: cycleKey,
      events,
      doors,
      enters,
      passes,
      flush: doors.flush,
      replacementComplete: doors.replacementComplete,
      waiting,
      passed,
      waitingCount: sumIntervals(waiting.flatMap(item => (item.waiting ? [item.waiting] : []))),
      lastEnterAt: lastEnter?.at ?? null,
    };
  }

  vestibuleView(id, { now } = {}) {
    const vestibule = this.vestibule(id);
    const activeCycle = this.activeCycle(id);
    const state = activeCycle === null
      ? emptyCycleState(id)
      : this.cycleState(id, activeCycle);
    const doors = state.doors;
    const free = Math.max(0, vestibule.capacity - state.waitingCount[1]);
    const waiting = state.waiting.map(item => describeWait(item, this.#groups.get(item.group), now));
    const otherVestibules = this.listVestibules().filter(item => item.id !== id);

    return {
      id,
      label: vestibule.label,
      capacity: vestibule.capacity,
      wetRange: vestibule.wetRange,
      replacement: vestibule.replacement,
      activeCycle,
      nextCycle: this.nextCycle(id),
      doors,
      replacementComplete: state.replacementComplete,
      flushedAt: state.flush?.at ?? null,
      flushReduction: state.flush?.reduction ?? null,
      waiting,
      waitingCount: state.waitingCount,
      free,
      interlockViolation: doors.interlockViolation,
      canAdmit: doors.bothClosed && state.replacementComplete && state.waitingCount[1] === 0,
      canPass: state.waiting.length > 0 && doors.innerCanOpen,
      mayOpen: ['outer', 'inner'].filter(door => doors[`${door}CanOpen`]),
      blockedDoors: ['outer', 'inner'].filter(door => !doors[`${door}CanOpen`]),
      warnings: viewWarnings(id, state, waiting, otherVestibules),
    };
  }

  status({ now } = {}) {
    const budget = this.#hall ? this.hallBudget() : null;
    const vestibules = this.listVestibules().map(item => this.vestibuleView(item.id, { now }));
    const lateSignals = this.#events
      .filter(event => event.late)
      .map(event => ({
        device: event.device,
        cycle: event.cycle,
        kind: event.kind,
        at: event.at,
        receivedAt: event.receivedAt,
      }));
    return {
      hall: this.#hall,
      budget,
      vestibules,
      groups: this.listGroups(),
      loads: this.listLoads(),
      plans: this.listPlans(),
      waiting: vestibules.flatMap(item => item.waiting.map(wait => ({ vestibule: item.id, ...wait }))),
      warnings: [
        ...(this.#hall ? [] : [{
          type: 'missing-hall',
          message: '尚未导入主馆除湿资料，暂时无法核对后续批次能接多少湿负荷',
        }]),
        ...vestibules.flatMap(item => item.warnings),
        ...lateSignals.map(signal => ({
          type: 'late-signal',
          ...signal,
          message: `${signal.device} 收到第 ${signal.cycle} 周期的旧 ${signal.kind} 信号，未并入当前周期`,
        })),
      ],
      lateSignals,
      now: now ?? null,
    };
  }

  // 给出可比较的候选，而不是替操作员直接落计划。
  propose(request, { now } = {}) {
    if (!request || typeof request !== 'object') throw new TypeError('计划请求必须是对象');
    const group = this.group(String(request.groupId ?? request.group));
    const arrivedAt = request.arrivedAt ?? now ?? null;
    const elapsed = arrivedAt === null ? null : Math.max(0, (now ?? arrivedAt) - arrivedAt);
    const remainingWait = Math.max(0, group.wait - (elapsed ?? 0));
    const load = this.#candidateLoad(request);
    const budget = this.#hall ? this.hallBudget() : null;

    const options = this.listVestibules().map(vestibule =>
      this.#evaluate(group, vestibule, { load, budget, now, remainingWait, request }),
    );
    const ranked = [...options].sort((left, right) => left.rank - right.rank);
    const best = ranked[0] ?? null;
    const split = this.splitOption(group, options, { load, budget, requested: request });

    return {
      group: { id: group.id, size: group.size, wait: group.wait, maySplit: group.maySplit },
      load,
      budget,
      arrivedAt,
      elapsed,
      remainingWait,
      options,
      best,
      split,
      recommendation: describeRecommendation(best, split),
    };
  }

  // 落一份后续场次计划。计划会占用主馆余量，直到取消。
  createPlan(request, { now } = {}) {
    if (!request || typeof request !== 'object') throw new TypeError('计划请求必须是对象');
    const group = this.group(String(request.groupId ?? request.group));
    const vestibule = this.vestibule(String(request.vestibule ?? request.zone));
    const view = this.vestibuleView(vestibule.id, { now });
    const load = this.#candidateLoad(request);
    if (!load) throw new TypeError('计划需要预计湿负荷 load 或开口参数');

    if (!view.doors.bothClosed) {
      throw new LedgerConflict(`闸室 ${vestibule.id} 还有门未确认关严，不能安排下一批`, {
        vestibule: vestibule.id,
        doors: view.doors,
      });
    }
    if (!view.replacementComplete) {
      throw new LedgerConflict(`闸室 ${vestibule.id} 尚未完成一次完整置换`, {
        vestibule: vestibule.id,
      });
    }
    if (view.waitingCount[1] > 0) {
      throw new LedgerConflict(`闸室 ${vestibule.id} 内仍有等待的人`, {
        vestibule: vestibule.id,
        waiting: view.waiting,
      });
    }
    if (view.free < group.size) {
      throw new LedgerConflict(`闸室 ${vestibule.id} 实载不足`, {
        vestibule: vestibule.id,
        capacity: vestibule.capacity,
        free: view.free,
        size: group.size,
      });
    }
    // 已写下的计划同样占用实载，不能让两个计划把同一轮塞爆。
    const plannedSize = this.#plannedSize(vestibule.id);
    if (view.free - plannedSize < group.size) {
      throw new LedgerConflict(`闸室 ${vestibule.id} 剩余实载已被计划占用`, {
        vestibule: vestibule.id,
        free: view.free,
        planned: plannedSize,
        size: group.size,
      });
    }
    const budget = this.hallBudget();
    if (budget.remaining < load[1]) {
      throw new LedgerConflict('主馆剩余可接湿负荷不足', {
        load,
        remaining: budget.remaining,
        remainingHigh: budget.remainingHigh,
      });
    }

    const id = `P${this.#nextPlan++}`;
    const plan = {
      id,
      group: group.id,
      size: group.size,
      vestibule: vestibule.id,
      cycle: request.cycle === undefined ? view.nextCycle : String(request.cycle),
      load,
      status: 'planned',
      createdAt: now ?? null,
      note: request.note,
    };
    this.#plans.set(id, plan);
    return plan;
  }

  cancelPlan(id) {
    const plan = this.#plans.get(String(id));
    if (!plan) throw new TypeError(`未知计划 ${id}`);
    plan.status = 'cancelled';
    return { ...plan };
  }

  #candidateLoad(request) {
    if (request.load !== undefined) {
      return toNonNegativeInterval(request.load, '预计负荷');
    }
    const humidity = request.outdoorHumidity ?? this.#hall?.outdoorHumidity;
    if (request.openDuration !== undefined && humidity !== undefined) {
      // 只有开口时长和室外湿度齐全才折算；现场湿源改变后可按新湿度重估。
      return openingLoadInterval({
        minutes: request.openDuration,
        humidity,
        rate: request.rate,
        tolerance: request.tolerance,
      });
    }
    if (request.actualOpenDuration !== undefined && request.plannedOpenDuration !== undefined) {
      return openingLoadInterval({
        minutes: Math.max(0, request.actualOpenDuration - request.plannedOpenDuration),
        humidity: humidity ?? 0,
        rate: request.rate,
        tolerance: request.tolerance,
      });
    }
    return null;
  }

  // 依次核对：门态 → 闸室内等待的人 → 置换 → 实载 → 主馆余量。
  // 每项都记进 reasons，rank 表示离“现在就能进”还差多少，数字越小越接近。
  #evaluate(group, vestibule, { load, budget, now, remainingWait, request }) {
    const view = this.vestibuleView(vestibule.id, { now });
    const reasons = [];
    let rank = 0;

    // 已被计划占用的实载不算可再接。
    const planned = this.#plannedSize(vestibule.id);
    const openSeats = Math.max(0, view.free - planned);
    const capacityOk = openSeats >= group.size;
    const budgetOk = load && budget ? budget.remaining >= load[1] : null;
    const waitingInside = view.waitingCount[1] > 0;
    const doorBlockers = describeDoorBlocks(view.doors, vestibule.id);
    const doorOk = view.doors.bothClosed;
    const replacementOk = view.replacementComplete;
    const replacement = Number(vestibule.replacement);
    const replacementFits = !Number.isFinite(replacement) || replacement <= 0 ||
      remainingWait === null || remainingWait >= replacement;

    let action;
    if (!doorOk) {
      // 门没有确认关严时，先处理门；若内侧有人且内门可开，先放行他们。
      rank += view.doors.outer.unconfirmed || view.doors.inner.unconfirmed ? 2 : 3;
      if (waitingInside && view.canPass) {
        action = 'pass-waiting';
        reasons.push(`先让 ${vestibule.id} 内等待的人过内门`);
      } else {
        action = 'wait-door';
        reasons.push(...doorBlockers);
        if (waitingInside) {
          reasons.push(`${vestibule.id} 内还有 ${view.waitingCount[0]}–${view.waitingCount[1]} 人，内门当前不能开`);
        }
      }
    } else if (waitingInside) {
      rank += 2;
      if (view.canPass) {
        action = 'pass-waiting';
        reasons.push(`先让 ${vestibule.id} 内等待的人过内门，再安排本批`);
      } else {
        action = 'wait-door';
        reasons.push(
          `${vestibule.id} 内还有 ${view.waitingCount[0]}–${view.waitingCount[1]} 人，内门当前不能开`,
          ...doorBlockers,
        );
      }
    } else if (!replacementOk) {
      rank += 1;
      if (!replacementFits) {
        action = 'blocked';
        rank += 2;
        reasons.push(`完成 ${vestibule.id} 的置换约需 ${replacement}，超过剩余候场 ${remainingWait}`);
      } else {
        action = 'wait-replacement';
        reasons.push(
          Number.isFinite(replacement) && replacement > 0
            ? remainingWait === null
              ? `还需等待 ${vestibule.id} 完成一次完整置换（约 ${replacement}）；未给出到达时刻，无法核对候场窗口`
              : `还需等待 ${vestibule.id} 完成置换约 ${replacement}，仍在候场窗口 ${remainingWait} 内`
            : `还需等待 ${vestibule.id} 完成一次完整置换，置换时长未知`,
        );
      }
    } else if (!capacityOk) {
      rank += group.maySplit ? 2 : 4;
      action = group.maySplit ? 'split' : 'blocked';
      reasons.push(
        planned > 0
          ? `实载上限 ${vestibule.capacity}，扣除已排计划 ${planned} 后只剩 ${openSeats}，本批 ${group.size}`
          : `实载上限 ${vestibule.capacity}，当前可再接 ${view.free}，本批 ${group.size}`,
      );
    } else if (!load) {
      rank += 1;
      action = 'enter-unconfirmed';
      reasons.push(`门态和实载允许经 ${vestibule.id} 入场，但未提供湿负荷，无法核对主馆余量`);
    } else if (!budget) {
      rank += 1;
      action = 'enter-unconfirmed';
      reasons.push(`门态和实载允许经 ${vestibule.id} 入场，但尚未导入主馆除湿资料`);
    } else if (budgetOk === false) {
      rank += 3;
      action = 'blocked';
      reasons.push(
        budget.remainingHigh >= load[0]
          ? `主馆余量下界 ${budget.remaining}、乐观值 ${budget.remainingHigh}，可能接不下 ${load[0]}–${load[1]}`
          : `主馆剩余可接湿负荷不足：余量 ${budget.remaining}，本批 ${load[0]}–${load[1]}`,
      );
    } else {
      action = 'enter';
      reasons.push(`可经 ${vestibule.id} 外门入场`);
    }

    if (view.interlockViolation) {
      reasons.push(`${vestibule.id} 记录到一扇门尚未关严时另一扇已开，需核对门机信号`);
    }

    return {
      vestibule: vestibule.id,
      action,
      rank,
      entersNow: action === 'enter',
      load,
      budgetOk,
      capacity: {
        limit: vestibule.capacity,
        free: openSeats,
        planned,
        size: group.size,
        ok: capacityOk,
      },
      doors: view.doors,
      mayOpen: view.mayOpen,
      blockedDoors: view.blockedDoors,
      replacementComplete: view.replacementComplete,
      waitingInVestibule: view.waitingCount,
      reasons,
      request: request.note,
    };
  }

  // 已写入但未取消的计划占用的实载。
  #plannedSize(vestibuleId) {
    return [...this.#plans.values()]
      .filter(plan => plan.status === 'planned' && plan.vestibule === vestibuleId)
      .reduce((total, plan) => total + (Number.isFinite(plan.size) ? plan.size : 0), 0);
  }

  // 一个“空置且已置换”的闸室才是现在可接的；仍在等门或等置换的闸室
  // 只能作为等待候选，把可再接人数单列，但不把负荷提前算进现在可收。
  splitOption(group, options, { load, budget, requested } = {}) {
    if (!group.maySplit) {
      return { possible: false, reason: `${group.id} 不允许拆批`, allocations: [], pending: [] };
    }
    // 只有现在就能进的闸室可以承载拆分后的批次；单独装不下整批、
    // 但本身门态与置换都允许的闸室记作 split，正是拆批要用的位置。
    const usable = options
      .filter(option => (option.action === 'enter' || option.action === 'split') && option.capacity.free > 0)
      .sort((left, right) => right.capacity.free - left.capacity.free);
    const allocations = [];
    let left = group.size;
    for (const option of usable) {
      if (left === 0) break;
      const take = Math.min(left, option.capacity.free);
      if (take === 0) continue;
      allocations.push({
        vestibule: option.vestibule,
        size: take,
        ready: true,
        action: option.action,
        load: load ? scaleInterval(load, take / group.size) : null,
      });
      left -= take;
    }
    if (left > 0) {
      return { possible: false, reason: `各闸室现在可再接人数不足，仍差 ${left} 人`, allocations, pending: [] };
    }
    const sumLoad = allocations.reduce((total, item) => addInterval(total, item.load ?? [0, 0]), [0, 0]);
    const budgetOk = !load || !budget ? null : budget.remaining >= sumLoad[1];
    return {
      possible: budgetOk !== false,
      allocations,
      ready: allocations.map(item => item.vestibule),
      pending: [],
      load: sumLoad,
      budgetOk,
      reason: budgetOk === false
        ? '拆批后合计湿负荷仍超过主馆余量'
        : allocations.length > 1
          ? '可立即拆批经独立闸室入场'
          : `只有 ${allocations[0].vestibule} 现在可接 ${allocations[0].size} 人`,
      requested,
    };
  }
}

export function createLedger(snapshot) {
  return new Ledger(snapshot);
}

function emptyCycleState(device) {
  const doors = doorState([]);
  return {
    device,
    cycle: null,
    events: [],
    doors,
    enters: [],
    passes: [],
    flush: null,
    // 新导入的闸室没有置换记录，不能默认已经置换过。
    replacementComplete: doors.replacementComplete,
    waiting: [],
    passed: [],
    waitingCount: [0, 0],
    lastEnterAt: null,
  };
}

// 门态按实际信号判定，三种事实各不相同：
//   开过   = 本周期见过 door-open，或有人进入/过门；
//   当前开 = 有 door-open 且其后没有 door-close；只有明确的开门信号才算；
//   关严   = 最后一次关门晚于最后一次使用或开门，或这扇门本周期没被碰过。
// 进入和过门只能说明门被使用过，不能替 door-close 证明当前关严。
function doorState(events) {
  const openEvents = { outer: null, inner: null };
  const closeEvents = { outer: null, inner: null };
  for (const event of events) {
    if (event.kind === 'door-open') openEvents[event.door] = latestEvent(openEvents[event.door], event);
    else if (event.kind === 'door-close') closeEvents[event.door] = latestEvent(closeEvents[event.door], event);
  }
  const useEvents = {
    outer: latest(events.filter(event => event.kind === 'enter')),
    inner: latest(events.filter(event => event.kind === 'inner-pass')),
  };

  const fact = door => {
    const openedEvent = openEvents[door];
    const closedEvent = closeEvents[door];
    const usedEvent = useEvents[door];
    const opened = Boolean(openedEvent || usedEvent);
    const stillOpen = Boolean(openedEvent) &&
      (!closedEvent || compareChrono(closedEvent, openedEvent) < 0);
    // 关严 = 最后一次明显关门不早于最后一次开门，也不早于最后一次使用。
    const confirmed = !opened
      ? true
      : Boolean(closedEvent) &&
        (!usedEvent || compareChrono(closedEvent, usedEvent) >= 0) &&
        (!openedEvent || compareChrono(closedEvent, openedEvent) >= 0);
    return {
      opened,
      open: stillOpen,
      // 用过或开过，但之后没有足够晚的关门信号。
      unconfirmed: opened && !confirmed,
      closed: confirmed,
      lastAt: latestOf([closedEvent, openedEvent, usedEvent])?.at ?? null,
      usedAt: usedEvent?.at ?? null,
    };
  };

  const outer = fact('outer');
  const inner = fact('inner');

  // 互锁：按时间顺序回放，任何一扇门在被开时另一扇尚未确认关严都算历史冲突；
  // violation 只表示此刻两扇门都明确开着。
  const interlock = doorInterlock(events);
  const interlockViolation = interlock.current;

  const lastEnter = latest(events.filter(event => event.kind === 'enter'));
  const flush = latest(events.filter(event => event.kind === 'flush'));
  const replacementComplete = Boolean(flush) &&
    (!lastEnter || compareChrono(flush, lastEnter) >= 0);

  const bothClosed = outer.closed && inner.closed;
  return {
    outer,
    inner,
    bothClosed,
    // 下一扇门要开，另一扇必须已经关严；自己的门也不能处于开过未关严的状态。
    outerCanOpen: (outer.closed || !outer.opened) && inner.closed,
    innerCanOpen: (inner.closed || !inner.opened) && outer.closed && replacementComplete,
    interlockViolation,
    interlockBreach: interlock.breach,
    openDoors: ['outer', 'inner'].filter(door => fact(door).open),
    replacementComplete,
    flush,
  };
}

function latestEvent(current, candidate) {
  if (!current) return candidate;
  return compareChrono(candidate, current) > 0 ? candidate : current;
}

function latestOf(events) {
  const present = events.filter(Boolean);
  if (present.length === 0) return null;
  return present.reduce((best, item) => (compareChrono(item, best) > 0 ? item : best));
}

function doorInterlock(events) {
  // 互锁只看明确的门机信号：enter 和 inner-pass 只说明有人通过，
  // 不能证明门还开着。明确开过、未收到关门又开另一扇，才记为冲突。
  const markers = events
    .filter(event => event.kind === 'door-open' || event.kind === 'door-close')
    .sort(compareChrono);

  const state = { outer: 'closed', inner: 'closed' };
  let breach = false;
  for (const event of markers) {
    if (event.kind === 'door-close') {
      state[event.door] = 'closed';
      continue;
    }
    const other = event.door === 'outer' ? 'inner' : 'outer';
    if (state[other] === 'open') breach = true;
    state[event.door] = 'open';
  }
  // 当前冲突 = 两扇门此刻都明确开着。先前开过、后来补到关门的只记为历史冲突。
  const current = state.outer === 'open' && state.inner === 'open';
  return { current, breach: breach || current };
}

function describeDoorBlocks(doors, id) {
  const reasons = [];
  const describe = door => {
    const label = `${id} ${door === 'outer' ? '外门' : '内门'}`;
    if (doors[door].open) return `${label}仍开过且未关严`;
    if (doors[door].unconfirmed) return `${label}被使用过但没有随后的关门信号`;
    return null;
  };
  for (const door of ['outer', 'inner']) {
    const text = describe(door);
    if (text) reasons.push(text);
  }
  if (doors.outer.open && doors.inner.open) {
    reasons.push(`${id} 两门不能同时开，需先确认关门顺序`);
  }
  return reasons.length > 0 ? reasons : [`${id} 当前门态不允许再开下一扇`];
}

function describeWait(item, group, now) {
  const known = group ?? null;
  const elapsed = now !== undefined && item.enteredAt !== null ? Math.max(0, now - item.enteredAt) : null;
  const wait = known?.wait ?? null;
  const remainingWait = elapsed === null || wait === null ? null : Math.max(0, wait - elapsed);
  return {
    group: item.group,
    size: item.size,
    observedCount: item.observedCount,
    waiting: item.waiting,
    enteredAt: item.enteredAt,
    elapsed,
    wait,
    remainingWait,
    overtime: elapsed !== null && wait !== null && elapsed > wait,
  };
}

function viewWarnings(id, state, waiting, otherVestibules) {
  const warnings = [];
  if (state.doors.interlockViolation) {
    warnings.push({
      type: 'interlock',
      vestibule: id,
      message: `${id} 记录到两扇门同时处于打开状态，需核对实际开门顺序`,
    });
  }
  if (state.doors.outer.open) {
    warnings.push({ type: 'door-open', vestibule: id, door: 'outer', message: `${id} 外门开过且未确认关严` });
  }
  if (state.doors.inner.open) {
    warnings.push({ type: 'door-open', vestibule: id, door: 'inner', message: `${id} 内门开过且未确认关严` });
  }
  if (waiting.some(item => item.overtime)) {
    warnings.push({
      type: 'overtime',
      vestibule: id,
      message: `${id} 有候场人员已超过原等待窗口，需要重新安排`,
      groups: waiting.filter(item => item.overtime).map(item => item.group),
    });
  }
  if (state.waiting.length > 0 && !state.replacementComplete) {
    warnings.push({
      type: 'flush-missing',
      vestibule: id,
      message: `${id} 内仍有人等待，但本周期还没有完整置换记录`,
    });
  }
  if (otherVestibules.length === 0) {
    warnings.push({ type: 'no-vestibule', vestibule: id, message: '没有其他独立闸室可改道' });
  }
  return warnings;
}

function describeRecommendation(best, split) {
  if (best?.action === 'enter') return `可经 ${best.vestibule} 入场`;
  if (split?.possible && split.allocations.length > 1) {
    return `可拆批：${split.allocations.map(item => `${item.vestibule} ${item.size} 人`).join('，')}`;
  }
  if (best?.action === 'enter-unconfirmed') return `门态允许经 ${best.vestibule}，但需先补湿负荷余量`;
  if (best?.action === 'pass-waiting') return `先让 ${best.vestibule} 内等待的人过内门，再安排本批`;
  if (best?.action === 'wait-replacement') return `需等待 ${best.vestibule} 完成置换`;
  if (best?.action === 'wait-door') return `需等待 ${best.vestibule} 关门或先放行内侧等待人员`;
  if (best?.action === 'split') return `整批装不下，可按独立闸室拆批`;
  if (best?.action === 'blocked') return `当前不能安排：${best.reasons[0] ?? '条件不足'}`;
  return '当前没有可用闸室';
}

function normalizeHall(hall) {
  if (!hall || typeof hall !== 'object') throw new TypeError('主馆资料必须是对象');
  const removal = Number(hall.removal);
  const trainingReserve = hall.trainingReserve === undefined ? 0 : Number(hall.trainingReserve);
  if (!Number.isFinite(removal) || removal < 0) throw new TypeError('主馆除湿能力必须是非负数字');
  if (!Number.isFinite(trainingReserve) || trainingReserve < 0) throw new TypeError('训练面预留必须是非负数字');
  const outdoorHumidity = hall.outdoorHumidity === undefined ? undefined : Number(hall.outdoorHumidity);
  if (outdoorHumidity !== undefined && (!Number.isFinite(outdoorHumidity) || outdoorHumidity < 0)) {
    throw new TypeError('室外湿度必须是非负数字');
  }
  return { removal, trainingReserve, outdoorHumidity, note: hall.note };
}

function normalizeVestibule(id, value) {
  if (!value || typeof value !== 'object') throw new TypeError(`闸室 ${id} 资料必须是对象`);
  const capacity = Number(value.capacity);
  if (!Number.isInteger(capacity) || capacity < 0) throw new TypeError(`闸室 ${id} 容量必须是非负整数`);
  const wetRange = value.wetRange === undefined
    ? undefined
    : toNonNegativeInterval(value.wetRange, `闸室 ${id} 湿度范围`);
  return {
    id,
    label: value.label ?? id,
    capacity,
    wetRange,
    replacement: value.replacement,
    note: value.note,
  };
}

function normalizeGroup(group) {
  if (!group || typeof group !== 'object' || Array.isArray(group)) throw new TypeError('队伍必须是对象');
  if (typeof group.id !== 'string' || group.id === '') throw new TypeError('队伍缺少 id');
  const size = Number(group.size);
  if (!Number.isInteger(size) || size <= 0) throw new TypeError(`队伍 ${group.id} 人数必须是正整数`);
  const wait = group.wait === undefined ? 0 : Number(group.wait);
  if (!Number.isFinite(wait) || wait < 0) throw new TypeError(`队伍 ${group.id} 等待时长必须是非负数字`);
  return { id: group.id, size, wait, maySplit: Boolean(group.maySplit), note: group.note };
}

function normalizeLoad(load) {
  if (!load || typeof load !== 'object') throw new TypeError('负荷必须是对象');
  if (typeof load.zone !== 'string' || load.zone === '') throw new TypeError('负荷缺少 zone');
  if (load.cycle === undefined) throw new TypeError(`负荷 ${load.zone} 缺少 cycle`);
  const cycle = String(load.cycle);
  return {
    zone: load.zone,
    cycle,
    load: toNonNegativeInterval(load.load, `负荷 ${load.zone}#${cycle}`),
  };
}

function normalizePlan(id, plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new TypeError(`计划 ${id} 必须是对象`);
  const load = plan.load === undefined ? null : toNonNegativeInterval(plan.load, `计划 ${id} 负荷`);
  const size = plan.size === undefined ? null : Number(plan.size);
  if (size !== null && (!Number.isInteger(size) || size <= 0)) {
    throw new TypeError(`计划 ${id} 队伍人数必须是正整数`);
  }
  const steps = arrayOf(plan.steps, `计划 ${id} 的步骤`).map((step, index) => ({
    order: index,
    group: step.group,
    vestibule: step.vestibule ?? step.zone,
    cycle: step.cycle === undefined ? undefined : String(step.cycle),
    note: step.note,
  }));
  return {
    id,
    group: plan.group,
    size,
    vestibule: plan.vestibule ?? plan.zone,
    cycle: plan.cycle === undefined ? undefined : String(plan.cycle),
    load,
    status: plan.status ?? 'planned',
    createdAt: plan.createdAt,
    note: plan.note,
    steps,
  };
}

function normalizeEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new TypeError('事件必须是对象');
  if (typeof event.device !== 'string' || event.device === '') throw new TypeError('事件缺少 device');
  if (event.cycle === undefined) throw new TypeError(`事件 ${event.kind ?? ''} 缺少 cycle`);
  if (!EVENT_KINDS.has(event.kind)) throw new TypeError(`未知事件种类 ${event.kind}`);
  const at = event.at === undefined ? undefined : Number(event.at);
  if (at !== undefined && !Number.isFinite(at)) throw new TypeError('事件 at 必须是数字');
  const normalized = { ...event, cycle: String(event.cycle), at };
  if (event.kind === 'enter' || event.kind === 'inner-pass') {
    if (typeof event.group !== 'string' || event.group === '') {
      throw new TypeError(`${event.kind} 事件需要 group`);
    }
  }
  if (event.kind === 'door-open' || event.kind === 'door-close') {
    if (event.door !== 'outer' && event.door !== 'inner') {
      throw new TypeError('门信号需要 door=outer 或 inner');
    }
  }
  if (event.kind === 'flush') {
    if (event.reduction === undefined) throw new TypeError('置换事件需要 reduction');
    normalized.reduction = toNonNegativeInterval(event.reduction, '置换减少量');
    if (event.observedAt !== undefined) {
      normalized.observedAt = Number(event.observedAt);
      if (!Number.isFinite(normalized.observedAt)) throw new TypeError('observedAt 必须是数字');
    }
  }
  if (event.kind === 'inner-pass' && event.observedCount !== undefined) {
    normalized.observedCount = toInterval(event.observedCount, '过门人数');
  }
  return normalized;
}

function summarizeEvent(event) {
  return {
    device: event.device,
    cycle: event.cycle,
    kind: event.kind,
    at: event.at,
    group: event.group,
    door: event.door,
  };
}

function latest(items) {
  if (items.length === 0) return null;
  return [...items].sort(compareChrono).at(-1);
}

// 先按现场时刻，再按到达顺序。周期号只用于把补到的旧信号排除在门态之外，
// 不用于跨周期比较时刻——现场时刻才是同一周期内的先后依据。
function compareChrono(left, right) {
  const leftAt = left.at ?? Infinity;
  const rightAt = right.at ?? Infinity;
  if (leftAt !== rightAt) return leftAt - rightAt;
  return (left.receivedAt ?? 0) - (right.receivedAt ?? 0);
}

function numericCycle(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function scaleInterval(interval, factor) {
  return [interval[0] * factor, interval[1] * factor];
}

function arrayOf(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError(`${name} 必须是数组`);
  return value;
}

function entries(value, name) {
  if (value === undefined) return [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} 必须是对象`);
  }
  return Object.entries(value);
}

function planEntries(value) {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  if (typeof value !== 'object' || value === null) throw new TypeError('plans 必须是对象或数组');
  return Object.entries(value).map(([id, plan]) => ({ id, ...plan }));
}

function planNumber(id) {
  const match = /^P(\d+)$/.exec(id);
  return match ? Number(match[1]) : 0;
}
