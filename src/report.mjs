// 控制台报告格式化（中文值班视图）。结构化结果始终可 JSON 序列化，
// 本模块只负责把区间、证据链和追溯信息打印成可读文本。

import { fmtBand } from './interval.mjs';

const line = (s = '') => s;

export function formatReconcile(r) {
  const out = [];
  out.push('════════════════════════════════════════════════════════');
  out.push(' 馈线窗口电量对账与归因（合成场景）');
  out.push('════════════════════════════════════════════════════════');
  out.push(`分析片 span=${JSON.stringify(r.meta.span)}  时长=${r.meta.duration}  截至 t=${r.meta.asOf}（${r.meta.timeUnit}）`);
  out.push('');
  out.push('【站端总表 · 合量证据】');
  out.push(`  馈线功率区间 ${fmtBand(r.meter.powerBand)} kW；电量 ${fmtBand(r.meter.energyBand)} kWh`);
  out.push(`  约定上限 feedMax=${r.feedAgreement.feedMax}；是否跨上限：${r.meter.crossesCap ? '是' : '否'}，越限功率包络 ${fmtBand(r.meter.excessPowerBand)} kW，越限电量 ${fmtBand(r.meter.excessEnergyBand)} kWh`);
  out.push(`  说明：${r.meter.note}`);
  out.push('');
  const e = r.modelEnvelope.guaranteedBattery;
  out.push('【保守外送包络】');
  out.push('  前瞻口径（电池仅计已证保证接纳，规划用）：');
  for (const s of e.samples) {
    out.push(`    t=${s.at}: PV上界 ${s.pvHi} kW → 最大外送 ${s.exportHi} kW`);
  }
  out.push(`    峰值 ${e.peakExportHi} kW @t=${e.peakAt}，对 cap=${r.modelEnvelope.cap} 余量 ${r.modelEnvelope.guaranteedPeakMarginVsCap} kW`);
  const st = r.modelEnvelope.noBatteryStress;
  out.push('  事故压力口径（电池零吸收，对应拒收后片内无吸收）：');
  for (const s of st.samples) {
    out.push(`    t=${s.at}: PV上界 ${s.pvHi} kW → 最大外送 ${s.exportHi} kW`);
  }
  out.push(`    峰值 ${st.peakExportHi} kW @t=${st.peakAt}，对 cap 余量 ${r.modelEnvelope.incidentPeakMarginVsCap} kW；与站表上界校准：${r.modelEnvelope.calibratedToMeterHigh ? `一致（复现 ${r.meter.powerBand[1]} kW）` : '不一致'}（${r.modelEnvelope.calibrationBasis}）`);
  out.push('');
  out.push('【逐逆变器】');
  for (const d of r.devices) {
    const tr = d.traceAtAsOf;
    out.push(`  ◆ ${d.device}（已证区间 ${fmtBand(d.available)}，斜率 ${d.slope}）证据等级=${d.grade}`);
    out.push(`    最新发令 target=${tr.latestCommand ? tr.latestCommand.value + ' @' + tr.latestCommand.at : '无'}；最新生效回读 limit-active=${tr.latestActive ? tr.latestActive.value + ' @' + tr.latestActive.at : '无'}`);
    if (tr.activeLeg) {
      out.push(`    爬坡腿：${fmtLeg(tr.activeLeg)}`);
    }
    out.push(`    片内实际电量 ${fmtBand(d.actualEnergyBand)} kWh（${d.actualBasis}）`);
    out.push(`    反事实未受限电量 ${fmtBand(d.counterfactualEnergyBand)} kWh（来源 ${d.counterfactual.source}，irradianceFit=${d.counterfactual.irradianceFit}）`);
    out.push(`    总缺口带 ${fmtBand(d.lossBand)} kWh；计划预计弃光 ${fmtBand(d.expectedLossBand)} kWh；已证调节丢失 ${fmtBand(d.evidencedRegulationLoss)} kWh`);
    if (d.unknownReasons.length) out.push(`    不可归因原因：${d.unknownReasons.join('；')}`);
  }
  out.push('');
  const bal = r.energyBalance;
  out.push('【能量平衡核对】 ' + bal.identity);
  out.push(`  反事实 PV 电量 ${fmtBand(bal.counterfactualPvEnergy)} | 设备证据实际 PV ${fmtBand(bal.actualPvEnergy)}`);
  out.push(`  上网 ${fmtBand(bal.feedEnergy)} | 负载 ${fmtBand(bal.loadEnergy)} | 电池片内吸收 ${fmtBand(bal.batteryEnergyInSpan)}（${bal.batteryBasis}）`);
  out.push(`  表侧推算 PV=${fmtBand(bal.meterImpliedPvEnergy)}，与设备 PV 交集 ${bal.balanceOverlap ? fmtBand(bal.balanceOverlap) : '无交集'}（一致=${bal.consistent}）`);
  out.push('');
  out.push('【三类电量分开】');
  const a = r.accounting;
  out.push(`  ① 预计弃光（计划口径）：${fmtBand(a.expectedCurtailment.energyBand)} kWh`);
  for (const it of a.expectedCurtailment.items) out.push(`      - ${it.device}: ${fmtBand(it.energyBand)} kWh`);
  out.push(`  ② 确有证据为调节丢失：${fmtBand(a.evidencedRegulationLoss.energyBand)} kWh`);
  for (const it of a.evidencedRegulationLoss.items) {
    out.push(`      - ${it.device}: ${fmtBand(it.energyBand)} kWh（证据链：${it.evidence.join('；')}）`);
  }
  out.push(`  ③ 未知 / 不可归因：${fmtBand(a.unknown.energyBand)} kWh`);
  for (const it of a.unknown.deviceItems) {
    out.push(`      - ${it.device}: ${fmtBand(it.energyBand)} kWh；${it.reasons.join('；')}`);
  }
  for (const c of a.unknown.confounders) {
    out.push(`      · 混杂因素 ${c.key}：${c.description}${c.energyBand ? `；电量带 ${fmtBand(c.energyBand)} kWh` : ''}`);
  }
  out.push('');
  out.push('【追溯结论】');
  for (const c of r.conclusions) out.push('  • ' + c);
  out.push('');
  return out.join('\n');
}

function fmtLeg(leg) {
  return `from=${leg.from} → target=${leg.target}（${leg.direction}），issued@${leg.issuedAt}，保证到达@${leg.arrival}，` +
    (leg.confirmed ? `已由 limit-active @${leg.confirmAt} 确认` : '尚无到达生效回读') + `；起点依据：${leg.fromBasis}`;
}

export function formatPlan(plan) {
  const out = [];
  out.push('════════════════════════════════════════════════════════');
  out.push(` 下一日馈线窗口安排（date=${plan.date ?? '未指定'}，站点 ${plan.siteCount} / 窗口 ${plan.windowCount}，可满足 ${plan.feasibleCount}）`);
  out.push('════════════════════════════════════════════════════════');
  out.push(` 策略：${JSON.stringify(plan.policy)}`);
  out.push(` 全天预计弃光合计（区间包络）：${fmtBand(plan.totalExpectedCurtailmentEnergy)} kWh`);
  out.push('');
  for (const s of plan.sites) {
    out.push(`■ 站点 ${s.siteId} ${s.siteName}（馈线 ${s.feederId}）`);
    for (const w of s.windows) {
      out.push(`  ─ 窗口 ${w.window.id}：cap=${w.window.cap}，发令@${w.window.issueAt}，约定窗 [${w.window.start}, ${w.window.end}]（提前量 ${w.window.start - w.window.issueAt}），判定=${w.verdict}`);
      out.push(`    约束：允许 PV 上界 ${w.constraints.allowedPvHi} = cap ${w.window.cap} − 裕度 ${w.window.safetyMargin} + 负载下界 ${w.constraints.loadBand[0]} + 已证电池 ${w.constraints.batteryAssured}`);
      if (w.constraints.rampShortfall > 0) {
        out.push(`    ⚠ 爬坡缺口 ${w.constraints.rampShortfall} kW；建议提前发令量 ${w.constraints.suggestedLead} 个时隙`);
      }
      for (const c of w.commands) {
        out.push(`    指令 ${c.device}: target=${c.target}（当前 ${c.baselineLimit}，斜率 ${c.slope}）@${c.issueAt}，预计到达@${c.arrivalAt}，窗口开始前兑现=${c.rampCompletesByStart ? '是' : '否（在途）'}${c.allocationCutKw ? `，分担削减 ${c.allocationCutKw}` : ''}`);
      }
      const r = w.result;
      out.push(`    结果：计划 PV 功率带 ${fmtBand(r.plannedPvPowerBand)} kW；保守峰值外送 ${r.peakExportHi} kW；馈线还可承诺余量 ${r.headroomKw} kW`);
      out.push(`          预计弃光 ${fmtBand(r.expectedCurtailmentEnergyBand)} kWh；计划外送电量带 ${fmtBand(r.exportEnergyBand)} kWh`);
      for (const n of w.notes) out.push(`    备注：${n}`);
    }
    out.push('');
  }
  out.push('【按馈线聚合的可承诺余量】');
  for (const f of plan.feeders) {
    for (const w of f.windows) {
      out.push(`  ${f.feederId} ← ${w.siteId}/${w.windowId} cap=${w.cap} 峰值外送=${w.peakExportHi} 还可承诺=${w.headroomKw} kW 判定=${w.verdict}`);
    }
  }
  out.push('');
  return out.join('\n');
}

export function formatLiveResult(live) {
  const out = [];
  out.push('────────────────────────────────────────────────────────');
  out.push(' 联调第二阶段：实时 TCP 闭环（合成设备网关）');
  out.push('────────────────────────────────────────────────────────');
  for (const l of live.lines) out.push(l);
  out.push('');
  const d = live.decision;
  if (d) {
    out.push('【t=8 调度决策】');
    out.push(`  维持现令方案：峰值外送 ${d.hold.result.peakExportHi} kW / cap 6，余量 ${d.hold.result.headroomKw}，判定 ${d.hold.verdict}`);
    out.push(`  保守切换方案（裕度 1）：` + d.conservative.commands.filter((c) => c.commandNeeded).map((c) => `${c.device} target ${c.baselineLimit}→${c.target}（到达@${c.arrivalAt}）`).join('；') + `；切换后峰值外送 ${d.conservative.result.peakExportHi} kW，余量 ${d.conservative.result.headroomKw}`);
    out.push(`  实际下发：${d.sent.map((c) => `${c.device} target=${c.value}@${c.at}`).join('，')}`);
  }
  const v = live.verification;
  if (v) {
    out.push('【降功率有效性回读】');
    out.push(`  切换前站表 [7,8] 极值：max=${v.preSwitch.max} kW（越 cap7：${v.preSwitch.max > 7 ? '是' : '否'}）`);
    out.push(`  切换后站表 [9,11] 极值：max=${v.postSwitch.max} kW（对新 cap6：${v.postSwitch.max <= 6 + 0.01 ? '有效，未越限' : '仍越限'}）`);
    for (const e of v.effectiveReadbacks) out.push(`  生效回读：${e.device} limit-active @${e.at}=${e.value}`);
    out.push(`  截至 t=11 设备轨迹：`);
    for (const tr of v.traces) out.push(`    ${tr.device}: status=${tr.status}，当前定值=${tr.currentLimitAt}，仍在走斜率=${tr.stillOnOriginalSlope}，最近斜率回读=${tr.latestSlopeReadback ? JSON.stringify(tr.latestSlopeReadback) : '无'}`);
    out.push(`    B: 旧许可${v.battery.latestGrant?.value}@${v.battery.latestGrant?.at} 被拒收=${v.battery.grantRevoked}，下一窗已证接纳=${v.battery.provenNextReceivable[0]}`);
  }
  out.push('');
  return out.join('\n');
}
