// 斜率过程与设备状态重建。
//
// 语义（见 README / fixtures/program.txt）：
// - target 只是发令，不代表定值已生效；limit-active 才是实际生效设定。
// - slope 是“每单位可证下降量”：保证能兑现的降出力速率（kW/时间单位）。
// - 命令到达后，实际定值沿斜率轨迹从旧定值走向新目标；
//   对合规判断取“保证的最慢下降”包络：在 Δt 内最多下降 slope*Δt，
//   因此轨迹 L(t)=max(target, from - slope*(t-issuedAt)) 是当时可能的最高定值，
//   也就是馈线越限风险的保守上界。

import { iv } from './interval.mjs';

/** 以保证斜率走完 from -> target 所需时间（同方向；数据中只有下调）。 */
export function rampDuration({ from, target, slope }) {
  if (!(slope > 0)) throw new Error('slope 必须为正数');
  return Math.abs(from - target) / slope;
}

export function rampArrivalTime(leg) {
  return leg.issuedAt + rampDuration(leg);
}

/**
 * 某时刻的保守（最高）有效定值轨迹。
 * leg: { issuedAt, target, from, slope, direction }
 */
export function limitAt(leg, t) {
  if (t <= leg.issuedAt) return leg.from;
  const moved = leg.slope * (t - leg.issuedAt);
  if (leg.direction === 'down') return Math.max(leg.target, leg.from - moved);
  if (leg.direction === 'up') return Math.min(leg.target, leg.from + moved);
  return leg.target;
}

/** 轨迹在时间片 [a,b] 内经过的定值包络（含折线拐点）。 */
export function limitBandOver(leg, a, b) {
  const cuts = [a, b, leg.issuedAt, rampArrivalTime(leg)].filter((t) => t >= a && t <= b);
  const vals = cuts.map((t) => limitAt(leg, t));
  return iv(Math.min(...vals), Math.max(...vals));
}

/**
 * 为一条 target 命令解析爬坡腿。
 * priorSetting: 发令前最后已知生效定值（limit-active 回读），没有则 null。
 * previousLeg: 同一设备上一条爬坡腿（用于接续未回读的轨迹）。
 */
export function resolveLeg(inv, command, { priorSetting = null, previousLeg = null } = {}) {
  const t0 = command.at;
  const target = command.value;
  const slope = inv.slope;

  // 找到与目标值一致、且不早于发令时刻的 limit-active 回读（执行证据）。
  const confirm = (inv.active || [])
    .filter((a) => a.at >= t0 && a.value === target)
    .sort((x, y) => x.at - y.at)[0] ?? null;

  let from;
  let fromBasis;
  if (priorSetting != null) {
    from = priorSetting;
    fromBasis = 'limit-active 回读的发令前定值';
  } else if (previousLeg) {
    from = limitAt(previousLeg, t0);
    fromBasis = '上一条爬坡轨迹在发令时刻的定值（模型接续）';
  } else if (confirm) {
    // 有到达回读且斜率可证：反推起点，I1 场景 5 + 2*(7-5)=9 与 available 上界一致。
    from = target + slope * (confirm.at - t0);
    fromBasis = '由到达回读与可证斜率反推起点';
  } else {
    from = inv.available[1];
    fromBasis = '无回读，暂取已证出力区间上界作为发令前定值（保守假设）';
  }

  const direction = target < from ? 'down' : target > from ? 'up' : 'hold';
  const leg = {
    device: inv.id,
    issuedAt: t0,
    target,
    from,
    slope,
    direction,
    arrival: t0 + rampDuration({ from, target, slope }),
    confirmAt: confirm ? confirm.at : null,
    confirmed: Boolean(confirm),
    fromBasis,
    command,
  };
  return leg;
}

/** 构建一台逆变器的完整状态（命令腿按时间接续）。 */
export function buildInverterState(inv) {
  const commands = [...(inv.commands || [])].sort((a, b) => a.at - b.at);
  const legs = [];
  for (const cmd of commands) {
    const priorReadback = [...(inv.active || [])]
      .filter((a) => a.at < cmd.at)
      .sort((x, y) => y.at - x.at)[0] ?? null;
    const leg = resolveLeg(inv, cmd, {
      priorSetting: priorReadback ? priorReadback.value : null,
      previousLeg: legs[legs.length - 1] ?? null,
    });
    legs.push(leg);
  }
  return {
    ...inv,
    commands,
    legs,
    latestCommand: commands[commands.length - 1] ?? null,
    latestActive: [...(inv.active || [])].sort((a, b) => b.at - a.at)[0] ?? null,
    slopeReadbacks: [...(inv.slopeReadbacks || [])].sort((a, b) => a.at - b.at),
  };
}

/** 设备在时刻 t 的状态轨迹与判定。 */
export function traceInverter(state, t) {
  const leg = state.legs.filter((l) => l.issuedAt <= t).at(-1) ?? null;
  let status;
  let currentLimit;
  if (!leg) {
    status = 'no-command';
    currentLimit = state.latestActive?.value ?? state.available[1];
  } else {
    currentLimit = limitAt(leg, t);
    if (leg.confirmed && t >= leg.confirmAt) {
      status = 'confirmed'; // 目标定值已有 limit-active 证据
    } else if (t < leg.arrival) {
      status = 'ramping'; // 仍在沿该斜率下降
    } else if (t >= leg.arrival) {
      status = 'arrived-unconfirmed'; // 模型显示已到，但没有生效回读
    } else {
      status = 'commanded';
    }
  }
  // 斜率回读若与轨迹一致，可把 ramping 升级为 readback-corroborated（不改变保守轨迹）。
  const recentSlope = state.slopeReadbacks.filter((r) => r.at <= t).at(-1) ?? null;
  const slopeCorroborated =
    status === 'ramping' && recentSlope != null && Math.abs(recentSlope.value - currentLimit) < 1e-6;
  return {
    device: state.id,
    available: state.available,
    slope: state.slope,
    latestCommand: state.latestCommand ? { at: state.latestCommand.at, value: state.latestCommand.value } : null,
    latestActive: state.latestActive ? { at: state.latestActive.at, value: state.latestActive.value } : null,
    activeLeg: leg ? {
      issuedAt: leg.issuedAt,
      target: leg.target,
      from: leg.from,
      slope: leg.slope,
      arrival: round(leg.arrival),
      confirmAt: leg.confirmAt,
      confirmed: leg.confirmed,
      fromBasis: leg.fromBasis,
      direction: leg.direction,
    } : null,
    currentLimitAt: round(currentLimit),
    status,
    slopeCorroborated,
    latestSlopeReadback: recentSlope ? { at: recentSlope.at, value: recentSlope.value } : null,
    // “还在走原斜率”：发令后的爬坡腿尚未走完且无到达确认。
    stillOnOriginalSlope: status === 'ramping',
  };
}

function round(x) {
  return Math.round(x * 1000) / 1000;
}

/** 储能状态：旧许可、拒收、保证接纳与实际吸收分开。 */
export function traceBattery(battery, t) {
  const grants = [...(battery.grants || [])].sort((a, b) => a.at - b.at);
  const rejections = [...(battery.rejections || [])].sort((a, b) => a.at - b.at);
  const latestGrant = grants.filter((g) => g.at <= t).at(-1) ?? null;
  const latestRejection = rejections.filter((r) => r.at <= t).at(-1) ?? null;
  const revoked = Boolean(
    latestRejection &&
      latestGrant &&
      latestRejection.at >= latestGrant.at &&
      latestRejection.value === latestGrant.value,
  );
  const absorbed = [...(battery.absorbed || [])].sort((a, b) => (a.span?.[0] ?? a.at) - (b.span?.[0] ?? b.at));
  return {
    device: battery.id,
    nominalAcceptedBand: battery.acceptedBand,
    guaranteed: battery.guaranteed,
    latestGrant: latestGrant ? { at: latestGrant.at, value: latestGrant.value } : null,
    latestRejection: latestRejection ? { at: latestRejection.at, value: latestRejection.value } : null,
    grantRevoked: revoked,
    absorbedReadings: absorbed.map((a) => ({ span: a.span, value: a.value })),
    // 下一窗“已证可接量”：保证值 + 拒收后实际吸收回读相互印证；
    // 旧 accepted 许可（如 4）已被 rejected 注销，不得计入。
    provenNextReceivable: [battery.guaranteed, battery.guaranteed],
    provenBasis: revoked
      ? `拒收 @${latestRejection.at} 注销旧许可 ${latestRejection.value}；仅保证接纳 ${battery.guaranteed}` +
        (absorbed.length ? `；拒收后吸收回读 ${JSON.stringify(absorbed.at(-1).value)}` : '')
      : `保证接纳 ${battery.guaranteed}`,
  };
}
