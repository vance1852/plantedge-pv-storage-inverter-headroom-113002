import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readInput } from '../input.mjs';
import { REPO_ROOT } from './protocol.mjs';
import { buildContext, verifyWireParity, snapshot } from './ledger.mjs';
import { reconcileContext } from './reconcile.mjs';
import { traceInverter, buildInverterState } from './ramp.mjs';

const FIX = join(REPO_ROOT, 'fixtures');

async function loadCtx() {
  const { records } = await readInput(FIX);
  return { records, ctx: buildContext(records) };
}

test('wire.json 两条分片流还原后与 records.events 逐记录同源', async () => {
  const { records } = await readInput(FIX);
  const parity = await verifyWireParity(records);
  assert.equal(parity.ok, true);
  assert.equal(parity.sessions, 2);
  assert.equal(parity.envelopeCount, 8);
  assert.deepEqual(parity.wireRecords, records.events);
});

test('I1：target→斜率轨迹→limit-active 证据链闭合，反推起点 9', async () => {
  const { ctx } = await loadCtx();
  const i1 = ctx.inverters.I1;
  assert.equal(i1.legs.length, 1);
  const leg = i1.legs[0];
  assert.equal(leg.from, 9); // 5 + slope2*(7-5)
  assert.equal(leg.fromBasis.includes('反推'), true);
  assert.equal(leg.arrival, 7);
  assert.equal(leg.confirmed, true);
  assert.equal(leg.confirmAt, 7);

  const at6 = traceInverter(i1, 6);
  assert.equal(at6.status, 'ramping');
  assert.equal(at6.currentLimitAt, 7); // 9 - 2*1
  assert.equal(at6.stillOnOriginalSlope, true);

  const at7 = traceInverter(i1, 7);
  assert.equal(at7.status, 'confirmed');
  assert.equal(at7.currentLimitAt, 5);
  assert.equal(at7.stillOnOriginalSlope, false);
});

test('I2：只有 target 无 limit-active，按可证斜率判定在途且不可声称已执行', async () => {
  const { ctx } = await loadCtx();
  const i2 = ctx.inverters.I2;
  assert.equal(i2.active.length, 0);
  const leg = i2.legs[0];
  assert.equal(leg.from, 7); // 取已证区间上界的保守假设
  assert.equal(leg.arrival, 8);
  assert.equal(leg.confirmed, false);

  const mid = traceInverter(i2, 7.5);
  assert.equal(mid.status, 'ramping');
  assert.equal(mid.currentLimitAt, 4.5); // 7 - 1*2.5
  assert.equal(mid.stillOnOriginalSlope, true);

  const after = traceInverter(i2, 9);
  assert.equal(after.status, 'arrived-unconfirmed');
  assert.equal(after.currentLimitAt, 4);
});

test('电池：旧许可 4 被同值拒收注销，下一窗只认保证接纳 1', async () => {
  const { ctx } = await loadCtx();
  const snap = snapshot(ctx, 9);
  assert.equal(snap.battery.latestGrant.value, 4);
  assert.equal(snap.battery.latestRejection.value, 4);
  assert.equal(snap.battery.grantRevoked, true);
  assert.deepEqual(snap.battery.provenNextReceivable, [1, 1]);
  assert.deepEqual(snap.battery.absorbedReadings[0].value, [1, 1]);
});

test('对账：站表跨上限，压力包络复现表计上界 8', async () => {
  const { ctx } = await loadCtx();
  const r = reconcileContext(ctx, { span: [7, 8], asOf: 9 });

  assert.deepEqual(r.meter.powerBand, [6, 8]);
  assert.equal(r.meter.crossesCap, true);
  assert.deepEqual(r.meter.excessPowerBand, [0, 1]);

  assert.equal(r.modelEnvelope.noBatteryStress.peakExportHi, 8);
  assert.equal(r.modelEnvelope.noBatteryStress.peakAt, 7);
  assert.equal(r.modelEnvelope.calibratedToMeterHigh, true);
  // 前瞻口径只计保证接纳 1：峰值恰好 7 = cap，零裕度。
  assert.equal(r.modelEnvelope.guaranteedBattery.peakExportHi, 7);
  assert.equal(r.modelEnvelope.guaranteedPeakMarginVsCap, 0);

  assert.deepEqual(r.trace.rampingWithinSpan, ['I2']);
});

test('三分电量：预计弃光 [2,6]、已证调节丢失 [2,3] 仅 I1、未知 [0,3] 为 I2', async () => {
  const { ctx } = await loadCtx();
  const r = reconcileContext(ctx, { span: [7, 8], asOf: 9 });

  assert.deepEqual(r.accounting.expectedCurtailment.energyBand, [2, 6]);
  assert.deepEqual(r.accounting.evidencedRegulationLoss.energyBand, [2, 3]);
  assert.equal(r.accounting.evidencedRegulationLoss.items.length, 1);
  assert.equal(r.accounting.evidencedRegulationLoss.items[0].device, 'I1');
  assert.deepEqual(r.accounting.evidencedRegulationLoss.items[0].energyBand, [2, 3]);

  assert.deepEqual(r.accounting.unknown.energyBand, [0, 3]);
  assert.equal(r.accounting.unknown.deviceItems.length, 1);
  assert.equal(r.accounting.unknown.deviceItems[0].device, 'I2');
  // 总表不可分配是显式混杂因素，且不给假电量点值。
  const meterOnly = r.accounting.unknown.confounders.find((c) => c.key === 'aggregate-meter-only');
  assert.ok(meterOnly);
  assert.equal(meterOnly.energyBand, null);
});

test('能量平衡在区间包络内闭合：设备 PV 与表侧推算相交', async () => {
  const { ctx } = await loadCtx();
  const r = reconcileContext(ctx, { span: [7, 8], asOf: 9 });
  const b = r.energyBalance;
  assert.deepEqual(b.actualPvEnergy, [9, 10]);
  assert.deepEqual(b.meterImpliedPvEnergy, [8, 13]);
  assert.deepEqual(b.balanceOverlap, [9, 10]);
  assert.equal(b.consistent, true);
  // I1 实际出力被确认定值压成 5；I2 用实测 [4,5]。
  const i1 = r.devices.find((d) => d.device === 'I1');
  const i2 = r.devices.find((d) => d.device === 'I2');
  assert.deepEqual(i1.actualEnergyBand, [5, 5]);
  assert.equal(i1.regulationProven, true);
  assert.deepEqual(i2.actualEnergyBand, [4, 5]);
  assert.equal(i2.regulationProven, false);
});

test('CLI JSON 报告可序列化且包含三类量', async () => {
  const { records } = await readInput(FIX);
  const r = reconcileContext(buildContext(records), { span: [7, 8], asOf: 9 });
  const json = JSON.stringify(r);
  assert.ok(json.includes('evidencedRegulationLoss'));
  assert.ok(json.includes('expectedCurtailment'));
  assert.ok(json.includes('unknown'));
  assert.doesNotThrow(() => JSON.parse(json));
});

test('变更期间 slope 回读与保证轨迹一致时标记 slopeCorroborated', () => {
  // 合成一台无 limit-active、但有斜率回读的逆变器：10 → 6，slope=2，@5 发令。
  const inv = buildInverterState({
    id: 'X',
    available: [8, 10],
    slope: 2,
    commands: [{ device: 'X', kind: 'target', at: 5, value: 6 }],
    active: [],
    power: [],
    slopeReadbacks: [{ device: 'X', kind: 'slope', at: 6, value: 8, target: 6, rate: 2 }],
    refs: [],
  });
  const tr6 = traceInverter(inv, 6);
  assert.equal(tr6.status, 'ramping');
  assert.equal(tr6.currentLimitAt, 8); // 10 - 2*(6-5)
  assert.equal(tr6.slopeCorroborated, true);
  assert.deepEqual(tr6.latestSlopeReadback, { at: 6, value: 8 });

  // 回读值偏离轨迹时不冒充一致（仍按保守轨迹判定）。
  inv.slopeReadbacks.push({ device: 'X', kind: 'slope', at: 6, value: 9.5 });
  const trBad = traceInverter(inv, 6);
  assert.equal(trBad.slopeCorroborated, false);
  assert.equal(trBad.currentLimitAt, 8);
});
