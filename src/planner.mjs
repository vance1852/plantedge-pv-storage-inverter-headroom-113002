// 下一日多站点 / 多容量安排的馈线窗口规划。
//
// 判据与对账引擎一致，且只使用“可兑现”的证据：
// - 逆变器已证出力区间 available=[lo,hi]；
// - 发令时的当前生效定值 baselineLimit（来自 limit-active / 轨迹接续；缺省取 available 上界并标注假设）；
// - 保证斜率 slope：提前 lead 个时间单位发令，目标值最多能保证下降 slope*lead；
// - 电池只计 storage.guaranteed 的已证接纳；被拒收注销的旧 accepted 许可不得进入约束；
// - 负载取区间下界做最保守外送（负载自然下降是越限风险方向）。
//
// 优化目标：在满足 cap - safetyMargin 的前提下，让各机定值尽量高（= 尽量少弃光），
// 所需削减量按 allocation 规则分配；规划分配是“控制选择”，不是总表归因。

import { add, sub, scale, point, asInterval, nonNegative, minEnvelope, fmtBand } from './interval.mjs';
import { limitAt } from './ramp.mjs';

const round3 = (x) => Math.round(x * 1000) / 1000;

/**
 * 规划单个站点的一个馈线窗口。
 * site: { id, name?, feederId?, load:[lo,hi], storage:{accepted?, guaranteed},
 *         inverters:[{id, available:[lo,hi], slope, baselineLimit?}] }
 * win:  { id, cap, issueAt?, start, end?, safetyMargin?, allocation? }
 *   issueAt 发令时刻（缺省=start）；start 约定窗口开始（定值须在此前走完斜率）；end 用于电量核算（缺省 start+1）。
 * policy: { safetyMargin=0, allocation='fastest-first'|'capacity-first', useGuaranteedBattery=true }
 *   fastest-first  : 保证斜率大的机先承担削减（削减在 lead 内最可兑现，默认）；
 *   capacity-first : 已证上界大的机先承担削减（按容量安排）。
 *   两种策略都逐机吃到其保证爬坡可兑现的削减上限，剩余需求再交给下一台。
 */
export function planSiteWindow(site, win, policy = {}) {
  const margin = win.safetyMargin ?? policy.safetyMargin ?? 0;
  const allocation = win.allocation ?? policy.allocation ?? 'proportional';
  const useBattery = policy.useGuaranteedBattery !== false && win.useGuaranteedBattery !== false;

  const cap = win.cap;
  const issueAt = num(win.issueAt ?? win.at ?? win.start, 'issueAt');
  const start = num(win.start ?? win.by ?? win.deadline ?? issueAt, 'start');
  const end = num(win.end ?? win.finish ?? start + 1, 'end');
  const lead = Math.max(0, start - issueAt);
  const windowDuration = Math.max(0.0001, end - start);

  const loadBand = asInterval(site.load ?? [0, 0]);
  const battAssured = useBattery ? Number(site.storage?.guaranteed ?? 0) : 0;

  const invs = (site.inverters ?? []).map((i) => {
    const available = asInterval(i.available);
    const slope = Number(i.slope);
    if (!(slope > 0)) throw new Error(`逆变器 ${i.id} 的 slope 必须为正数`);
    const baseline = i.baselineLimit != null ? Number(i.baselineLimit) : available[1];
    return { id: i.id, available, slope, baseline };
  });

  // 允许的窗口内 PV 上界合计（最保守口径）：PVhi - loadLo - batt <= cap - margin。
  const allowedPvHi = cap - margin + loadBand[0] + battAssured;

  // 每台机在“不新降”时的当前贡献上界，以及在 lead 内靠保证斜率能压到的最低起点贡献。
  const rows = invs.map((i) => {
    const c0 = Math.min(i.available[1], i.baseline);
    const trajectoryFloor = i.baseline - i.slope * lead; // 到 start 时刻沿保证轨迹到达的定值
    const lowestLimit = Math.max(0, trajectoryFloor);
    const gMin = Math.min(i.available[1], lowestLimit); // 即便 target=0，start 时刻可能的最高 PV 贡献
    const maxCut = Math.max(0, c0 - gMin);
    return { ...i, c0, trajectoryFloor, lowestLimit, gMin, maxCut, cut: 0, target: c0, commandNeeded: false };
  });

  const currentPvHi = rows.reduce((a, r) => a + r.c0, 0);
  const requiredCut = Math.max(0, round3(currentPvHi - allowedPvHi));

  // 分配削减量（三种容量安排策略，均受各机保证爬坡可兑现上限约束）。
  const cuts = allocation === 'proportional'
    ? allocateProportional(rows, requiredCut)
    : allocatePriority(rows, requiredCut, allocationOrder(rows, allocation));
  for (const r of rows) {
    const cut = round3(cuts[r.id] ?? 0);
    if (cut > 1e-9) {
      r.cut = cut;
      r.target = round3(r.c0 - r.cut);
      r.commandNeeded = r.target < r.baseline - 1e-9;
    }
  }
  const allocated = rows.reduce((a, r) => a + r.cut, 0);
  const rampShortfall = requiredCut - allocated > 1e-6 ? round3(requiredCut - allocated) : 0;

  const allocations = rows.filter((r) => r.cut > 1e-9).map((r) => ({ device: r.id, cut: r.cut }));
  const achievablePvHi = rows.reduce((a, r) => a + Math.min(r.available[1], r.target), 0);
  const peakExportHi = round3(achievablePvHi - loadBand[0] - battAssured);
  const headroomKw = round3(cap - peakExportHi);

  // 若即使把所有机压到斜率下限仍不够，给出需要的提前发令量（线性搜索）。
  let suggestedLead = null;
  if (rampShortfall > 0) {
    suggestedLead = findLeadForCut(rows, allowedPvHi, allocation);
  }

  // 发令腿与片内在途包络（[issueAt, start] 爬坡段 + 窗口段）。
  const commands = rows.map((r) => {
    const arrival = r.commandNeeded
      ? round3(issueAt + (r.baseline - r.target) / r.slope)
      : issueAt; // 无新降令时视为维持当前定值
    const leg = {
      device: r.id,
      issuedAt: issueAt,
      target: r.target,
      from: r.baseline,
      slope: r.slope,
      direction: r.target < r.baseline - 1e-9 ? 'down' : 'hold',
      arrival,
    };
    // 沿轨迹在关键时点的最高定值，用于在途风险说明。
    const atStartLimit = round3(limitAt(leg, start));
    return {
      device: r.id,
      target: r.target,
      baselineLimit: r.baseline,
      slope: r.slope,
      issueAt,
      arrivalAt: arrival,
      rampCompletesByStart: arrival <= start + 1e-9,
      limitAtWindowStart: atStartLimit,
      commandNeeded: r.commandNeeded,
      allocationCutKw: r.cut,
      evidenceBasis: r.baseline === r.available[1] && r.baselineLimit == null
        ? 'baseline 缺省取已证区间上界（计划假设）'
        : 'baseline 取当前生效定值（回读/轨迹接续）',
    };
  });

  // 窗口内预计弃光（计划口径：已证区间对比计划定值，窗口时长）。
  let expectedCurtailPower = [0, 0];
  const curtailItems = rows.map((r) => {
    const plannedPv = minEnvelope(r.available, point(r.target));
    const lossPower = nonNegative(sub(r.available, plannedPv));
    expectedCurtailPower = add(expectedCurtailPower, lossPower);
    return { device: r.id, powerBand: lossPower, energyBand: scale(lossPower, windowDuration) };
  });
  const expectedCurtailmentEnergy = scale(expectedCurtailPower, windowDuration);

  // 计划外送电量包络（窗口内、定值已稳定）。
  const plannedPvBand = rows.reduce(
    (acc, r) => add(acc, minEnvelope(r.available, point(r.target))),
    point(0),
  );
  const exportPowerBand = sub(sub(plannedPvBand, loadBand), point(battAssured));
  const exportEnergyBand = scale(exportPowerBand, windowDuration);

  const verdict = rampShortfall > 0
    ? 'infeasible-ramp'
    : headroomKw < margin - 1e-9
      ? 'below-margin'
      : margin > 0 ? 'feasible-with-margin' : 'feasible';

  return {
    siteId: site.id,
    siteName: site.name ?? site.id,
    feederId: site.feederId ?? site.id,
    window: { id: win.id ?? null, cap, issueAt, start, end, duration: windowDuration, safetyMargin: margin, allocation },
    verdict,
    constraints: {
      loadBand,
      batteryAssured: battAssured,
      batteryBasis: useBattery ? `仅计 storage.guaranteed=${battAssured}（拒收注销的旧许可不计）` : '未计电池',
      allowedPvHi: round3(allowedPvHi),
      currentPvHi: round3(currentPvHi),
      requiredCut: round3(requiredCut),
      rampShortfall,
      suggestedLead,
    },
    commands,
    allocation: allocations,
    result: {
      plannedPvPowerBand: plannedPvBand.map(round3),
      peakExportHi,
      headroomKw, // 馈线在保守口径下还可承诺的余量（kW）
      exportPowerBand: exportPowerBand.map(round3),
      exportEnergyBand: exportEnergyBand.map(round3),
      expectedCurtailmentPowerBand: expectedCurtailPower.map(round3),
      expectedCurtailmentEnergyBand: expectedCurtailmentEnergy.map(round3),
      curtailItems,
    },
    traceability: {
      devicesStillOnOriginalSlope: commands
        .filter((c) => c.commandNeeded && !c.rampCompletesByStart)
        .map((c) => c.device),
      commandEffectiveness: commands.map((c) => ({
        device: c.device,
        command: c.commandNeeded ? `target=${c.target} @${c.issueAt}` : '维持现有定值（无需新令）',
        plannedArrival: c.arrivalAt,
        byWindowStart: c.rampCompletesByStart ? '保证斜率可兑现' : '窗口开始时仍在爬坡（在途调节保留）',
      })),
    },
    notes: buildPlanNotes({ verdict, rampShortfall, suggestedLead, margin, headroomKw, useBattery, allocations }),
  };
}

function num(v, name) {
  const x = Number(v);
  if (!Number.isFinite(x)) throw new Error(`窗口缺少数值字段 ${name}: ${v}`);
  return x;
}

function allocationOrder(rows, allocation) {
  const arr = [...rows];
  if (allocation === 'capacity-first') {
    return arr.sort((a, b) => b.available[1] - a.available[1] || b.slope - a.slope);
  }
  // fastest-first（默认优先级策略）：保证斜率大的机先承担削减，确保在 lead 内可兑现。
  return arr.sort((a, b) => b.slope - a.slope || b.available[1] - a.available[1]);
}

/** 优先级贪心：按顺序把每台机吃到其保证爬坡上限。返回 { deviceId: cut }。 */
function allocatePriority(rows, need, order) {
  const cuts = {};
  let remaining = need;
  for (const r of order) {
    if (remaining <= 1e-9) break;
    const cut = Math.min(remaining, r.maxCut);
    cuts[r.id] = round3(cut);
    remaining = round3(remaining - cut);
  }
  return cuts;
}

/**
 * 按当前容量贡献 c0 比例分摊削减（“容量安排”）；
 * 某台受斜率/提前量限制吃不到份额时，其超额需求在其余机之间按比例再分配（水位填充）。
 */
function allocateProportional(rows, need) {
  const cuts = Object.fromEntries(rows.map((r) => [r.id, 0]));
  let remaining = need;
  const active = new Set(rows.filter((r) => r.maxCut > 1e-9).map((r) => r.id));
  const byId = new Map(rows.map((r) => [r.id, r]));
  let guard = 0;
  while (remaining > 1e-6 && active.size > 0 && guard++ < 64) {
    const weightSum = [...active].reduce((a, id) => a + byId.get(id).c0, 0);
    if (weightSum <= 0) {
      // 容量权重全为 0 时退化为按 maxCut 均分尝试。
      for (const id of [...active]) {
        const r = byId.get(id);
        const take = Math.min(remaining / active.size, r.maxCut - cuts[id]);
        cuts[id] = round3(cuts[id] + take);
        remaining = round3(remaining - take);
        if (cuts[id] >= r.maxCut - 1e-9) active.delete(id);
      }
      continue;
    }
    let clamped = false;
    for (const id of [...active]) {
      const r = byId.get(id);
      const desired = remaining * (r.c0 / weightSum);
      const room = r.maxCut - cuts[id];
      if (desired > room + 1e-9) {
        cuts[id] = r.maxCut;
        remaining = round3(remaining - room);
        active.delete(id);
        clamped = true;
      }
    }
    if (!clamped) {
      for (const id of active) {
        const r = byId.get(id);
        cuts[id] = round3(cuts[id] + remaining * (r.c0 / weightSum));
      }
      remaining = 0;
    }
  }
  return cuts;
}

function allocateCuts(rows, need, allocation) {
  return allocation === 'proportional'
    ? allocateProportional(rows, need)
    : allocatePriority(rows, need, allocationOrder(rows, allocation));
}

/**
 * 下一整日安排：doc = { date?, policy?, sites: [site, ...] }。
 * 每个 site 含 windows；输出逐窗口计划 + 按馈线聚合的可承诺余量。
 */
export function planNextDay(doc) {
  if (!doc || !Array.isArray(doc.sites)) throw new Error('计划文档需要 sites 数组');
  const policy = doc.policy ?? {};
  const siteResults = doc.sites.map((site) => ({
    siteId: site.id,
    siteName: site.name ?? site.id,
    feederId: site.feederId ?? site.id,
    windows: (site.windows ?? []).map((w) => planSiteWindow(site, w, policy)),
  }));

  const feederMap = new Map();
  for (const s of siteResults) {
    for (const w of s.windows) {
      const key = w.feederId;
      if (!feederMap.has(key)) feederMap.set(key, { feederId: key, windows: [] });
      feederMap.get(key).windows.push({
        siteId: s.siteId,
        siteName: s.siteName,
        windowId: w.window.id,
        cap: w.window.cap,
        start: w.window.start,
        end: w.window.end,
        verdict: w.verdict,
        peakExportHi: w.result.peakExportHi,
        headroomKw: w.result.headroomKw,
        expectedCurtailmentEnergyBand: w.result.expectedCurtailmentEnergyBand,
      });
    }
  }
  const feeders = [...feederMap.values()];

  const allWindows = siteResults.flatMap((s) => s.windows);
  const totalCurtail = allWindows.reduce((acc, w) => add(acc, w.result.expectedCurtailmentEnergyBand), point(0));
  const feasibleCount = allWindows.filter((w) => w.verdict !== 'infeasible-ramp').length;

  return {
    date: doc.date ?? null,
    policy,
    siteCount: siteResults.length,
    windowCount: allWindows.length,
    feasibleCount,
    allFeasible: feasibleCount === allWindows.length,
    totalExpectedCurtailmentEnergy: totalCurtail.map(round3),
    sites: siteResults,
    feeders,
    principle: '只按已证区间、实际生效设定与保证爬坡量判据；旧电池许可不计入下一窗接纳；总表只约束合量。',
  };
}

function findLeadForCut(rows, allowedPvHi, allocation) {
  // 搜索最小 lead，使按分配规则可达到允许 PV 上界。
  const currentSum = rows.reduce((a, r) => a + r.c0, 0);
  const need = Math.max(0, currentSum - allowedPvHi);
  for (let lead = 0; lead <= 48; lead += 0.25) {
    const trial = rows.map((r) => {
      const floor = Math.max(0, r.baseline - r.slope * lead);
      const gMin = Math.min(r.available[1], floor);
      return { ...r, gMin, maxCut: Math.max(0, r.c0 - gMin) };
    });
    const cuts = allocateCuts(trial, need, allocation);
    const allocated = trial.reduce((a, r) => a + (cuts[r.id] ?? 0), 0);
    if (need - allocated <= 1e-6) return round3(lead);
  }
  return null;
}

function buildPlanNotes({ verdict, rampShortfall, suggestedLead, margin, headroomKw, useBattery, allocations }) {
  const notes = [];
  if (verdict === 'infeasible-ramp') {
    notes.push(`按现有发令提前量，即使各机压到保证斜率下限仍差 ${fmtBand([rampShortfall, rampShortfall])} kW 的合量削减；` +
      (suggestedLead != null ? `建议最早提前 ${suggestedLead} 个时间单位发令，或改用更保守的窗口上限/增加已证储能接纳。` : '需放宽窗口上限或增加资源。'));
  } else if (verdict === 'below-margin') {
    notes.push(`满足 cap 但未达到 ${margin} kW 保守裕度（实际余量 ${headroomKw} kW）。`);
  } else if (margin > 0) {
    notes.push(`计划保留 ${margin} kW 裕度，保守口径下馈线仍可承诺 ${headroomKw} kW。`);
  } else {
    notes.push(`恰好满足 cap，余量 ${headroomKw} kW；若设备回读缺失或负载更低，建议切换更保守限制。`);
  }
  if (allocations.length) notes.push('削减分配（控制指令，非总表归因）：' + allocations.map((a) => `${a.device} -${round3(a.cut)}`).join('，'));
  if (useBattery) notes.push('已优先计入电池保证接纳；这是“先用已证充电接纳”，不依赖被拒收的旧许可。');
  return notes;
}
