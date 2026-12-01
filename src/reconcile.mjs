// 台账核对与电量归因。
//
// 核心纪律（来自任务约定）：
// 1. 站端总表（feed power）只约束合量，不能把波动归给某组板，也不能证明某台逆变器的限额已执行。
// 2. target 是发令，limit-active / slope 回读才是生效证据；证据等级分开。
// 3. 降出力与负载自然下降同现时，三类量必须分开：
//    - expectedCurtailment        计划口径的“预计弃光”（发令+斜率+已证区间推算）；
//    - evidencedRegulationLoss    有生效回读与反事实区间支撑的“调节丢失电量”；
//    - unknown                    无法归因的残差（未确认设备、总表不可分配、负载/电池不确定性）。
// 区间一律闭合，结果给包络 [lo, hi]，不伪造点值。

import {
  add,
  sub,
  scale,
  iv,
  point,
  asInterval,
  nonNegative,
  minEnvelope,
  energy,
  overlapDuration,
  spanDuration,
  fmtBand,
} from './interval.mjs';
import { traceInverter, traceBattery, limitAt, limitBandOver } from './ramp.mjs';
import { buildContext } from './ledger.mjs';

/** 事件功率区间在分析片内的电量包络（功率带 × 重叠时长）。 */
export function eventEnergyBand(ev, window) {
  const power = asInterval(ev.value);
  const span = ev.span ?? [ev.at, ev.at];
  const d = overlapDuration(span, window);
  return { band: scale(power, d), duration: d, powerBand: power };
}

/** 默认事故片：取站表 power 事件的 span（合成数据中为 [7,8]）。 */
export function defaultIncidentSpan(ctx) {
  const feedEv = ctx.feed.power[0];
  return feedEv ? [...feedEv.span] : [0, 1];
}

/** 收集轨迹折线拐点（用于在片内求保守峰值）。 */
function sampleTimes(ctx, span) {
  const times = new Set([span[0], span[1]]);
  for (const inv of Object.values(ctx.inverters)) {
    for (const leg of inv.legs) {
      for (const t of [leg.issuedAt, leg.arrival, leg.confirmAt].filter((x) => x != null)) {
        if (t >= span[0] && t <= span[1]) times.add(t);
      }
    }
  }
  return [...times].sort((a, b) => a - b);
}

/**
 * 时刻 t 的馈线出力保守包络。
 * batteryMode:
 *   'guaranteed' 只计 storage.guaranteed 的已证接纳（规划/合规口径）；
 *   'zero'       完全不计电池吸收（最保守压力口径）；
 *   'grant'      计当时最新 accepted 许可值（发令时的计划口径，可能随后被拒收）；
 *   number       直接指定吸收功率下限。
 * 返回各设备贡献与 exportHi（最大可能外送功率）。
 */
export function exportAt(ctx, t, { batteryMode = 'guaranteed' } = {}) {
  const contributions = [];
  let pvHi = 0;
  let pvLo = 0;
  for (const inv of Object.values(ctx.inverters)) {
    const tr = traceInverter(inv, t);
    const L = tr.currentLimitAt;
    const band = minEnvelope(inv.available, point(L));
    pvLo += band[0];
    pvHi += band[1];
    contributions.push({
      device: inv.id,
      effectiveLimit: L,
      available: inv.available,
      pvBand: band,
      status: tr.status,
    });
  }
  const loadLo = ctx.loadBand[0];
  const loadHi = ctx.loadBand[1];

  let battAbsorbMin; // 保守地取“确定会吸收”的下限
  let battAbsorbMax;
  const b = traceBattery(ctx.battery, t);
  if (batteryMode === 'guaranteed') {
    battAbsorbMin = ctx.battery.guaranteed;
    battAbsorbMax = ctx.battery.guaranteed;
  } else if (batteryMode === 'zero') {
    battAbsorbMin = 0;
    battAbsorbMax = 0;
  } else if (batteryMode === 'grant') {
    const g = b.latestGrant ? b.latestGrant.value : 0;
    battAbsorbMin = 0; // 许可不是兑现
    battAbsorbMax = g;
  } else if (typeof batteryMode === 'number') {
    battAbsorbMin = batteryMode;
    battAbsorbMax = batteryMode;
  } else {
    throw new Error('未知 batteryMode: ' + batteryMode);
  }

  // 外送 = PV - 厂用负载 - 电池充电。最大外送对应：PV 上界、负载下界、电池吸收下界。
  const exportHi = pvHi - loadLo - battAbsorbMin;
  const exportLo = pvLo - loadHi - battAbsorbMax;
  return {
    at: t,
    pvBand: [pvLo, pvHi],
    loadBand: ctx.loadBand,
    batteryAbsorb: [battAbsorbMin, battAbsorbMax],
    exportBand: [exportLo, exportHi],
    exportHi,
    exportLo,
    contributions,
  };
}

/** 对时间片求外送峰值包络与峰值时刻（拐点采样，轨迹分段线性，峰值必在拐点/端点）。 */
export function windowExportAnalysis(ctx, span, opts = {}) {
  const times = sampleTimes(ctx, span);
  const samples = times.map((t) => exportAt(ctx, t, opts));
  let peak = samples[0];
  for (const s of samples) if (s.exportHi > peak.exportHi) peak = s;
  const lo = Math.min(...samples.map((s) => s.exportLo));
  const hi = Math.max(...samples.map((s) => s.exportHi));
  return {
    span: [...span],
    samples: samples.map((s) => ({ at: s.at, exportHi: round(s.exportHi), exportLo: round(s.exportLo), pvHi: round(s.pvBand[1]) })),
    peakExportHi: round(peak.exportHi),
    peakAt: peak.at,
    envelopePowerBand: [round(lo), round(hi)],
  };
}

function round(x) {
  return Math.round(x * 1000) / 1000;
}

/** 设备在分析片内的“实际出力电量带”与证据等级。 */
function deviceActualEnergy(ctx, inv, span, duration) {
  const measured = inv.power
    .map((ev) => eventEnergyBand(ev, span))
    .filter((x) => x.duration > 0);
  if (measured.length > 0) {
    // 同一设备可能有多段读数；电量分段相加，功率带按各自重叠时长折算。
    const band = measured.reduce((acc, x) => add(acc, x.band), point(0));
    const fullCoverage = inv.power.some((ev) => {
      const s = ev.span ?? [ev.at, ev.at];
      return s[0] <= span[0] && s[1] >= span[1];
    });
    return { band, basis: fullCoverage ? '设备 power 回读（区间实测）' : '部分 power 回读 + 片内折算', grade: 'measured' };
  }
  // 无实测功率：用已解析爬坡轨迹 × 已证出力区间做保守包络。
  const capRange = inv.legs.length ? limitBandOver(inv.legs.at(-1), span[0], span[1]) : point(inv.latestActive?.value ?? inv.available[1]);
  const powerBand = minEnvelope(inv.available, capRange);
  const leg = inv.legs.at(-1);
  const hasConfirm = inv.active.some((a) => a.at <= span[1]) || (leg?.confirmed && leg.confirmAt <= span[1]);
  return {
    band: scale(powerBand, duration),
    basis: hasConfirm ? 'limit-active 生效定值 + 已证出力区间' : '发令斜率轨迹 + 已证出力区间（无生效回读）',
    grade: hasConfirm ? 'limit-confirmed' : 'ramp-model',
    powerBand,
    capRange,
  };
}

/** 反事实未受限出力电量带：优先 reference.unrestricted（带 irradianceFit 标记），否则 available。 */
function counterfactualEnergy(inv, span, duration) {
  const ref = inv.refs?.find((r) => {
    const s = r.span;
    return overlapDuration(s, span) > 0;
  });
  if (ref) {
    return { band: scale(asInterval(ref.unrestricted), duration), powerBand: asInterval(ref.unrestricted), source: 'reference.unrestricted', irradianceFit: ref.irradianceFit !== false };
  }
  return { band: scale(inv.available, duration), powerBand: [...inv.available], source: 'sources.available', irradianceFit: null };
}

/** 主对账：返回结构化报告（可直接 JSON 序列化）。 */
export function reconcileContext(ctx, opts = {}) {
  const span = opts.span ? [...opts.span] : defaultIncidentSpan(ctx);
  const asOf = opts.asOf ?? Math.max(
    ...ctx.records.events.flatMap((e) => (e.span ? e.span : [e.at])),
    ...ctx.orders.map((o) => o.by),
  );
  const duration = spanDuration(span);
  const cap = opts.cap ?? ctx.feedMax;

  // ---- 站表（合量）----
  const feedSegs = ctx.feed.power.map((ev) => ({ ev, ...eventEnergyBand(ev, span) })).filter((x) => x.duration > 0);
  const feedEnergy = feedSegs.length ? feedSegs.reduce((acc, x) => add(acc, x.band), point(0)) : null;
  const feedPowerBand = ctx.feed.power[0] ? asInterval(ctx.feed.power[0].value) : null;
  const excessPower = feedPowerBand ? nonNegative(sub(feedPowerBand, point(cap))) : null;

  // ---- 负载 ----
  const loadEnergy = scale(ctx.loadBand, duration);

  // ---- 电池片内吸收（只有 absorbed 读数是实际吸收）----
  const absorbedSegs = ctx.battery.absorbed.map((ev) => ({ ev, ...eventEnergyBand(ev, span) })).filter((x) => x.duration > 0);
  const batteryAbsorbedEnergy = absorbedSegs.length ? absorbedSegs.reduce((acc, x) => add(acc, x.band), point(0)) : null;
  const bTrace = traceBattery(ctx.battery, asOf);
  // 片内无吸收回读时，用拒收后已证降额接纳能力给出保守界 [0, derated]。
  const deratedCap = Math.max(ctx.battery.guaranteed, ...ctx.battery.absorbed.map((e) => asInterval(e.value)[1]));
  const batteryEnergyInSpan = batteryAbsorbedEnergy ?? scale([0, deratedCap], duration);
  const batteryBasis = batteryAbsorbedEnergy ? 'B absorbed 实际吸收回读' : `片内无 absorbed 回读；按拒收后已证接纳上界 ${deratedCap} 保守估界`;

  // ---- 逐逆变器 ----
  const devices = Object.values(ctx.inverters).map((inv) => {
    const actual = deviceActualEnergy(ctx, inv, span, duration);
    const cf = counterfactualEnergy(inv, span, duration);
    const lossBand = nonNegative(sub(cf.band, actual.band));
    const trStart = traceInverter(inv, span[0]);
    const trAsOf = traceInverter(inv, asOf);

    // 证据调节丢失：必须有生效回读（limit-active；斜率回读只作轨迹佐证），
    // 且反事实区间可信（irradianceFit !== false），且确认定值确实低于反事实下界。
    const hasActiveProof = inv.active.some((a) => a.at <= span[1] && a.value <= cf.powerBand[0] + 1e-9);
    const regulationProven = Boolean(hasActiveProof && cf.irradianceFit !== false);
    const evidencedLoss = regulationProven ? lossBand : point(0);

    // 计划口径预计弃光：按最新发令腿的斜率轨迹推算片内计划出力，对比同一反事实区间。
    const planLeg = inv.legs.filter((l) => l.issuedAt <= span[1]).at(-1) ?? null;
    let plannedEnergy = actual.band;
    let plannedPowerBand = null;
    if (planLeg) {
      const capRange = limitBandOver(planLeg, span[0], span[1]);
      plannedPowerBand = minEnvelope(cf.powerBand, capRange);
      plannedEnergy = scale(plannedPowerBand, duration);
    }
    const expectedLoss = nonNegative(sub(cf.band, plannedEnergy));

    const unknownReasons = [];
    if (!hasActiveProof) {
      unknownReasons.push('最新 target 无 limit-active 生效回读，不能声称该限额已执行');
    }
    if (cf.irradianceFit === false) {
      unknownReasons.push('reference.irradianceFit=false：未受限区间偏离已证辐照包络，下降可能来自自然辐照/遮挡');
    }
    if (actual.grade === 'measured' && overlapsBand(actual.powerBand ?? inv.power[0]?.value, cf.powerBand)) {
      unknownReasons.push('实测出力带与未受限带下沿重叠，调节与自然波动不可分离');
    }

    return {
      device: inv.id,
      traceAtSpanStart: trStart,
      traceAtAsOf: trAsOf,
      available: inv.available,
      slope: inv.slope,
      counterfactual: { powerBand: cf.powerBand, energyBand: cf.band, source: cf.source, irradianceFit: cf.irradianceFit },
      actual: { energyBand: actual.band, basis: actual.basis, grade: actual.grade },
      lossBand,
      expectedLossBand: expectedLoss,
      evidencedRegulationLoss: evidencedLoss,
      regulationProven,
      unknownReasons,
      plannedPowerBand,
    };
  });

  const actualPvEnergy = devices.reduce((acc, d) => add(acc, d.actual.energyBand), point(0));
  const cfPvEnergy = devices.reduce((acc, d) => add(acc, d.counterfactual.energyBand), point(0));
  const expectedTotal = devices.reduce((acc, d) => add(acc, d.expectedLossBand), point(0));
  const evidencedTotal = devices.reduce((acc, d) => add(acc, d.evidencedRegulationLoss), point(0));
  const unknownDeviceTotal = devices
    .filter((d) => !d.regulationProven)
    .reduce((acc, d) => add(acc, d.lossBand), point(0));

  // ---- 总表能量平衡：PV(表侧推算) = 上网 + 负载 + 电池充电 ----
  const meterImpliedPv = feedEnergy ? add(add(feedEnergy, loadEnergy), batteryEnergyInSpan) : null;
  const balanceOverlap = meterImpliedPv ? intersectBands(meterImpliedPv, actualPvEnergy) : null;

  // ---- 保守外送包络（校准：应复现站表上界 8）----
  const envelopeGuaranteed = windowExportAnalysis(ctx, span, { batteryMode: 'guaranteed' });
  const envelopeNoBattery = windowExportAnalysis(ctx, span, { batteryMode: 'zero' });

  const stillRampingInSpan = devices.filter((d) => d.traceAtSpanStart.status === 'ramping' ||
    (d.traceAtSpanStart.activeLeg && d.traceAtSpanStart.activeLeg.arrival > span[0] && d.traceAtSpanStart.activeLeg.arrival <= span[1])
  ).map((d) => d.device);

  const evidencedItems = devices.filter((d) => d.regulationProven).map((d) => ({
    device: d.device,
    energyBand: d.evidencedRegulationLoss,
    evidence: [
      `target 发令 @${d.traceAtAsOf.latestCommand?.at} 值 ${d.traceAtAsOf.latestCommand?.value}（仅发令）`,
      `limit-active 回读 @${d.traceAtAsOf.latestActive?.at} 值 ${d.traceAtAsOf.latestActive?.value}（实际定值）`,
      `斜率 ${d.slope}/单位 与到达时刻 ${d.traceAtAsOf.activeLeg?.arrival} 一致`,
      `未受限 reference ${fmtBand(d.counterfactual.powerBand)}（irradianceFit=${d.counterfactual.irradianceFit}）高于生效定值`,
    ],
  }));

  const unknownItems = devices.filter((d) => !d.regulationProven).map((d) => ({
    device: d.device,
    energyBand: d.lossBand,
    reasons: d.unknownReasons,
  }));

  const confounders = [
    {
      key: 'load-swing',
      description: '厂内负载在区间内波动，自然下降会把更多电量推向馈线，总表无法与限发动作分离',
      energyBand: scale([0, ctx.loadBand[1] - ctx.loadBand[0]], duration),
    },
    {
      key: 'battery-permission-gap',
      description: `电池旧许可 ${bTrace.latestGrant?.value ?? '—'} 于 @${bTrace.latestRejection?.at ?? '—'} 被拒收（记录值与许可值相同），下一窗已证可接仅 ${bTrace.provenNextReceivable[0]}`,
      energyBand: scale([0, Math.max(0, (bTrace.latestGrant?.value ?? 0) - bTrace.provenNextReceivable[0])], duration),
    },
    {
      key: 'aggregate-meter-only',
      description: '唯一站端总表只给出合量区间，不能把 [6,8] 的波动归给 I1/I2 任一组板，也不能证明 I2 的相同限额已执行',
      energyBand: null,
    },
  ];

  const incidentCalibrated = Boolean(feedPowerBand && Math.abs(envelopeNoBattery.peakExportHi - feedPowerBand[1]) < 1e-9);
  const conclusions = buildConclusions({
    span, cap, feedPowerBand, excessPower, envelopeGuaranteed, envelopeNoBattery,
    evidencedTotal, expectedTotal, unknownDeviceTotal, stillRampingInSpan, bTrace,
    calibrated: incidentCalibrated,
  });

  return {
    meta: {
      asOf,
      span,
      duration,
      timeUnit: '合成时隙；当时隙按小时解释时电量单位为 kWh',
      generatedBy: 'reconcileContext',
    },
    feedAgreement: { feedMax: ctx.feedMax, orders: ctx.orders },
    meter: {
      powerBand: feedPowerBand,
      energyBand: feedEnergy,
      crossesCap: Boolean(feedPowerBand && feedPowerBand[1] > cap),
      excessPowerBand: excessPower,
      excessEnergyBand: excessPower ? scale(excessPower, duration) : null,
      note: '站端总表为合量证据，仅约束馈线总出力',
    },
    modelEnvelope: {
      guaranteedBattery: envelopeGuaranteed,
      noBatteryStress: envelopeNoBattery,
      cap,
      guaranteedPeakMarginVsCap: round(envelopeGuaranteed.peakExportHi - cap),
      incidentPeakMarginVsCap: round(envelopeNoBattery.peakExportHi - cap),
      calibratedToMeterHigh: incidentCalibrated,
      calibrationBasis: '拒收后事故片内无吸收证据，零电池吸收压力包络峰值复现站表上界',
    },
    devices: devices.map((d) => ({
      device: d.device,
      available: d.available,
      slope: d.slope,
      grade: d.actual.grade,
      actualEnergyBand: d.actual.energyBand,
      actualBasis: d.actual.basis,
      counterfactual: d.counterfactual,
      counterfactualEnergyBand: d.counterfactual.energyBand,
      lossBand: d.lossBand,
      expectedLossBand: d.expectedLossBand,
      evidencedRegulationLoss: d.evidencedRegulationLoss,
      regulationProven: d.regulationProven,
      unknownReasons: d.unknownReasons,
      traceAtSpanStart: d.traceAtSpanStart,
      traceAtAsOf: d.traceAtAsOf,
    })),
    energyBalance: {
      counterfactualPvEnergy: cfPvEnergy,
      actualPvEnergy: actualPvEnergy,
      feedEnergy,
      loadEnergy,
      batteryEnergyInSpan,
      batteryBasis,
      meterImpliedPvEnergy: meterImpliedPv,
      balanceOverlap,
      consistent: Boolean(balanceOverlap),
      identity: 'E_pv ≈ E_feed + E_load + E_battery（区间包络下核对）',
    },
    accounting: {
      expectedCurtailment: {
        energyBand: expectedTotal,
        basis: '按 t=5 发令目标、各机可证斜率轨迹与 reference 未受限区间推算的计划弃光包络',
        items: devices.map((d) => ({ device: d.device, energyBand: d.expectedLossBand })),
      },
      evidencedRegulationLoss: {
        energyBand: evidencedTotal,
        items: evidencedItems,
        basis: '同时具备 target 发令、limit-active 生效回读、可信反事实区间三条证据链',
      },
      unknown: {
        energyBand: unknownDeviceTotal,
        deviceItems: unknownItems,
        confounders,
        basis: '无生效回读/反事实不可信/总表不可分配造成的残差，不得记为已证调节丢失',
      },
    },
    trace: { asOf, rampingWithinSpan: stillRampingInSpan, battery: bTrace },
    conclusions,
  };
}

function overlapsBand(a, b) {
  if (!a || !b) return false;
  const x = asInterval(a);
  return x[0] <= b[1] && b[0] <= x[1];
}

function intersectBands(a, b) {
  const l = Math.max(a[0], b[0]);
  const h = Math.min(a[1], b[1]);
  return l <= h ? iv(l, h) : null;
}

function buildConclusions(r) {
  const out = [];
  if (r.feedPowerBand && r.feedPowerBand[1] > r.cap) {
    out.push(`站表在 ${fmtBand(r.span)} 内测到馈线出力 ${fmtBand(r.feedPowerBand)}，上界 ${r.feedPowerBand[1]} 超过约定上限 ${r.cap}，越限功率包络 ${fmtBand(r.excessPower)} kW。`);
  }
  if (r.calibrated) {
    out.push(`模型校准：拒收后事故片按“电池零吸收 + 各机保证斜率轨迹”重建的峰值外送为 ${r.envelopeNoBattery.peakExportHi} kW（@t=${r.envelopeNoBattery.peakAt}），与站表上界 ${r.feedPowerBand[1]} kW 完全一致，说明越限由 I2 在途爬坡、电池许可注销与负载低位共同造成。`);
  }
  out.push(`前瞻口径：下一窗只计电池已证接纳 ${r.bTrace.guaranteed} kW 时，保守峰值外送 ${r.envelopeGuaranteed.peakExportHi} kW（@t=${r.envelopeGuaranteed.peakAt}），对 cap=${r.cap} 余量 ${round(r.cap - r.envelopeGuaranteed.peakExportHi)} kW——恰好守限但无裕度，I2 又缺生效回读，宜切换更保守限制。`);
  if (r.stillRampingInSpan.length) {
    out.push(`事故片内仍在走原斜率的设备：${r.stillRampingInSpan.join('、')}；其发令尚未全部转化为生效定值，在途调节仍可能向馈线送电。`);
  }
  out.push(`电量三分：预计弃光 ${fmtBand(r.expectedTotal)} kWh；有证据的调节丢失 ${fmtBand(r.evidencedTotal)} kWh；不可归因未知 ${fmtBand(r.unknownDeviceTotal)} kWh（详见三项明细，三者口径不同不得相加）。`);
  if (r.bTrace.grantRevoked) {
    out.push(`电池旧许可 ${r.bTrace.latestGrant.value} 已被 @${r.bTrace.latestRejection.at} 的拒收记录注销（拒收值与许可值相同）；下一窗只能按已证接纳 ${r.bTrace.provenNextReceivable[0]} 安排，不能沿用旧许可。`);
  }
  return out;
}

/** 对 records 直接对账（内部构建上下文）。 */
export function reconcile(records, opts = {}) {
  return reconcileContext(buildContext(records), opts);
}
