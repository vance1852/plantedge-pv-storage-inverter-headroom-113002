// 本地设备联调编排：
// 阶段 A：经真实回环 TCP 重放 fixtures/wire.json 的两次分片流，还原信封，
//         与 records.json 事件核对，并运行三分类对账。
// 阶段 B：启动合成设备 TCP 网关，控制器接入后重演午间事件（t=5 发令、
//         t=7 电池拒收、斜率回读、站表越限），在 t=8 依据分析结果下发
//         更保守限制，验证 limit-active 回读与站表回落。

import { connect as netConnect } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { readInput } from '../input.mjs';
import {
  startFixtureReplay,
  sendEnvelope,
  delay,
  REPO_ROOT,
} from './protocol.mjs';
import { buildContext, snapshot, verifyWireParity } from './ledger.mjs';
import { reconcileContext } from './reconcile.mjs';
import { planSiteWindow } from './planner.mjs';
import { createDeviceHub, EnvelopeQueue, PlantSim } from './plant-sim.mjs';

export const DEFAULT_FIXTURES = join(REPO_ROOT, 'fixtures');

/** 阶段 A：回环重放两条 wire 会话并对账。 */
export async function runReplayAudit({ folder = DEFAULT_FIXTURES, span = [7, 8], asOf = 9 } = {}) {
  const { records } = await readInput(folder);
  const parity = await verifyWireParity(records);

  // 经 TCP 客户端再取一次信封（验证消费侧解析），与 parity 的离线解码互为交叉。
  const replay = await startFixtureReplay();
  const tcpEnvelopes = [];
  try {
    for (let i = 0; i < replay.sessionCount; i++) {
      const socket = netConnect({ host: '127.0.0.1', port: replay.port });
      await once(socket, 'connect');
      const q = new EnvelopeQueue(socket);
      // 服务器发完即 end；排空队列直到 socket 关闭。
      const collected = [];
      // EnvelopeQueue 在 close 时让 next() 返回 null。
      // 先等数据到达：用一个短轮询排空。
      await waitForDrain(q, 300);
      for (const env of q.collected()) collected.push(env);
      socket.destroy();
      tcpEnvelopes.push(...collected);
    }
  } finally {
    await replay.close();
  }

  const tcpRecords = tcpEnvelopes.map((e) => e.record);
  const tcpParity = JSON.stringify(tcpRecords) === JSON.stringify(records.events);

  const ctx = buildContext(records);
  const report = reconcileContext(ctx, { span, asOf });

  const lines = [];
  lines.push(`A1. 读取清单校验通过：program.txt / records.json 原始字节与 manifest 一致。`);
  lines.push(`A2. wire.json 两个 TCP 会话、${parity.envelopeCount} 个 NDJSON 信封离线还原；与 records.events 同源：${parity.ok ? '是' : '否'}。`);
  lines.push(`A3. 回环 TCP 实传后客户端解析 ${tcpEnvelopes.length} 个信封，逐记录一致：${tcpParity ? '是' : '否'}。`);
  lines.push(`A4. 事故压力包络峰值 ${report.modelEnvelope.noBatteryStress.peakExportHi} kW @t=${report.modelEnvelope.noBatteryStress.peakAt}（电池零吸收），站表上界 ${report.meter.powerBand[1]} kW，校准=${report.modelEnvelope.calibratedToMeterHigh}；前瞻保证口径峰值 ${report.modelEnvelope.guaranteedBattery.peakExportHi} kW。`);
  lines.push(`A5. 三分电量：预计弃光 ${JSON.stringify(report.accounting.expectedCurtailment.energyBand)} / 已证调节丢失 ${JSON.stringify(report.accounting.evidencedRegulationLoss.energyBand)} / 未知 ${JSON.stringify(report.accounting.unknown.energyBand)} kWh。`);

  return { parity, tcpParity, tcpEnvelopeCount: tcpEnvelopes.length, report, lines };
}

async function waitForDrain(q, maxMs) {
  const start = Date.now();
  let idle = 0;
  let last = q.queue.length;
  while (Date.now() - start < maxMs) {
    await delay(5);
    const n = q.queue.length;
    if (n === last) {
      idle += 5;
      if (idle >= 40) break; // 200ms 无新消息
    } else {
      idle = 0;
      last = n;
    }
  }
}

/**
 * 阶段 B：实时闭环联调。
 * @param {object} opts { speedMs=10, verbose=false, runTo=11 }
 */
export async function runLiveCommissioning(opts = {}) {
  const speedMs = opts.speedMs ?? 10;
  const runTo = opts.runTo ?? 11;
  const { records } = await readInput(opts.folder ?? DEFAULT_FIXTURES);

  const site = {
    id: 'LIVE-PLANT',
    name: '联调合成工厂',
    load: records.load,
    storage: records.storage,
    inverters: Object.entries(records.sources).map(([id, cfg]) => ({
      id,
      available: cfg.available,
      slope: cfg.slope,
      baselineLimit: cfg.available[1],
    })),
  };

  const sim = new PlantSim(site, { startAt: 5, dt: 0.25 });
  const hub = await createDeviceHub(sim);

  const socket = netConnect({ host: '127.0.0.1', port: hub.port });
  await once(socket, 'connect');
  const q = new EnvelopeQueue(socket);

  const ledgerEvents = [];
  const lines = [];
  let stopped = false;
  const consumer = (async () => {
    while (!stopped) {
      const env = await q.next();
      if (!env) break;
      if (env.channel === 'events' && env.record) {
        ledgerEvents.push(env.record);
        lines.push(formatEventLine(env.record));
      }
    }
  })();

  const sleep = (ms) => delay(ms);
  const waitFor = async (pred, timeoutMs = 2000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (pred()) return true;
      await sleep(5);
    }
    return pred();
  };

  // t=5：调度台下发原始计划（I1=5、I2=4），与 records 中 target 事件一致。
  const initialCommands = [
    { device: 'I1', kind: 'target', at: 5, value: 5 },
    { device: 'I2', kind: 'target', at: 5, value: 4 },
  ];
  for (const rec of initialCommands) {
    sendEnvelope(socket, { channel: 'control', session: 'dispatch', record: rec });
    ledgerEvents.push(rec); // 发令记录入台账（target 仅发令）
    lines.push(`[调度发令 @t=${rec.at}] ${rec.device} target=${rec.value}（经 TCP control 通道）`);
    await sleep(speedMs);
  }

  let decision = null;
  const preSwitch = sim.feedStats(7, 8);

  // 逐拍推进到 runTo；t=8 做决策。
  while (sim.t < runTo - 1e-9) {
    sim.step();
    await sleep(speedMs);
    if (!decision && sim.t >= 8 - 1e-9) {
      // 等关键回读到齐：I1 到达确认 + B 拒收。
      await waitFor(
        () => ledgerEvents.some((e) => e.device === 'I1' && e.kind === 'limit-active') &&
          ledgerEvents.some((e) => e.device === 'B' && e.kind === 'rejected'),
        1500,
      );
      decision = await makeDecision({ records, ledgerEvents, at: 8, socket, lines });
    }
  }

  // 等待切换后的斜率回读与站表回落。
  await waitFor(
    () => ledgerEvents.some((e) => e.device === 'I1' && e.kind === 'limit-active' && e.at >= 8),
    2000,
  );
  await sleep(Math.max(60, speedMs * 6));

  const postSwitch = sim.feedStats(9, runTo);
  const preWindow = sim.feedStats(7, 8);

  // 收尾：停止消费、关连接与网关。
  stopped = true;
  socket.end();
  await Promise.race([consumer, delay(100)]);
  await hub.close();

  const ctx = buildContext({ ...records, events: ledgerEvents });
  const traces = Object.values(ctx.inverters).map((inv) => snapshot(ctx, runTo).inverters.find((t) => t.device === inv.id));
  const batteryTrace = snapshot(ctx, runTo).battery;
  const effectiveReadbacks = ledgerEvents
    .filter((e) => e.kind === 'limit-active' && e.at >= 8)
    .map((e) => ({ device: e.device, at: e.at, value: e.value }));

  const verification = {
    preSwitch: preWindow,
    postSwitch,
    effectiveReadbacks,
    traces,
    battery: batteryTrace,
    eventCount: ledgerEvents.length,
  };

  return { lines, decision, verification, ledgerEvents, sim };
}

/** t=8 决策：评估维持 vs 保守切换，下发 fastest-first 裕度方案。 */
async function makeDecision({ records, ledgerEvents, at, socket, lines }) {
  const ctx = buildContext({ ...records, events: ledgerEvents });
  const snap = snapshot(ctx, at);

  const site = {
    id: 'LIVE-PLANT',
    load: records.load,
    storage: records.storage,
    inverters: snap.inverters.map((tr) => ({
      id: tr.device,
      available: tr.available,
      slope: tr.slope,
      baselineLimit: tr.currentLimitAt,
    })),
  };

  const hold = planSiteWindow(
    site,
    { id: 'ORDER2-HOLD', cap: 6, issueAt: at, start: 10, end: 11, safetyMargin: 0 },
    { allocation: 'fastest-first' },
  );
  const conservative = planSiteWindow(
    site,
    { id: 'ORDER2-CONSERVATIVE', cap: 6, issueAt: at, start: 10, end: 11, safetyMargin: 1 },
    { allocation: 'fastest-first' },
  );

  lines.push(`[t=${at} 决策] 已证状态：` + snap.inverters.map((t) => `${t.device}=${t.currentLimitAt}(${t.status})`).join('，') +
    `；B 许可注销=${snap.battery.grantRevoked}，已证接纳=${snap.battery.provenNextReceivable[0]}`);
  lines.push(`[t=${at} 决策] 维持现令保守峰值外送 ${hold.result.peakExportHi}kW（cap6，余量 ${hold.result.headroomKw}），判定 ${hold.verdict}`);
  lines.push(`[t=${at} 决策] 保守方案峰值 ${conservative.result.peakExportHi}kW、余量 ${conservative.result.headroomKw}；` +
    conservative.commands.filter((c) => c.commandNeeded).map((c) => `${c.device}→target ${c.target}`).join('，'));

  // 选择保守切换（任务允许“切换到更保守的限制”），下发需要新令的指令。
  const sent = [];
  for (const c of conservative.commands.filter((x) => x.commandNeeded)) {
    const rec = { device: c.device, kind: 'target', at, value: c.target };
    sendEnvelope(socket, { channel: 'control', session: 'dispatch', record: rec });
    ledgerEvents.push(rec);
    sent.push(rec);
    lines.push(`[调度发令 @t=${at}] 保守切换 ${c.device} target=${c.target}（斜率 ${c.slope}，预计到达@${c.arrivalAt}）`);
  }
  if (sent.length === 0) {
    lines.push('[t=8 决策] 保守方案无需新令（现设定已满足裕度），维持在途调节并继续回读。');
  }
  return { hold, conservative, sent };
}

function formatEventLine(rec) {
  const t = rec.at ?? (rec.span ? `span${JSON.stringify(rec.span)}` : '?');
  switch (rec.kind) {
    case 'slope':
      return `[设备回读 t=${t}] ${rec.device} 斜率过程中定值=${rec.value}（目标 ${rec.target}，速率 ${rec.rate}）`;
    case 'limit-active':
      return `[生效回读 t=${t}] ${rec.device} limit-active=${rec.value}`;
    case 'accepted':
      return `[储能许可 t=${t}] B accepted=${rec.value}（仅批准充电）`;
    case 'rejected':
      return `[储能拒收 t=${t}] B rejected=${rec.value}（旧许可不可兑现）`;
    case 'absorbed':
      return rec.span
        ? `[储能吸收 ${JSON.stringify(rec.span)}] B absorbed=${JSON.stringify(rec.value)}`
        : `[储能吸收 t=${rec.at}] B absorbed=${JSON.stringify(rec.value)}`;
    case 'power':
      return `[站表/设备功率 t=${t}] ${rec.device} power=${JSON.stringify(rec.value)}`;
    default:
      return `[事件 t=${t}] ${rec.device} ${rec.kind}=${JSON.stringify(rec.value)}`;
  }
}

/** 一键联调：阶段 A + 阶段 B。 */
export async function runCommissioning(opts = {}) {
  const replay = await runReplayAudit(opts.replay ?? {});
  const live = await runLiveCommissioning(opts.live ?? {});
  return { replay, live };
}
