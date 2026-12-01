import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REPO_ROOT } from './protocol.mjs';
import { planSiteWindow, planNextDay } from './planner.mjs';

const twinSite = {
  id: 'E1',
  load: [2, 4],
  storage: { accepted: [0, 4], guaranteed: 1 },
  inverters: [
    { id: 'I1', available: [7, 9], slope: 2, baselineLimit: 9 },
    { id: 'I2', available: [5, 7], slope: 1, baselineLimit: 7 },
  ],
};

test('容量比例安排在 cap6/提前3 时还原 I1=5、I2=4 的经典指令', () => {
  const w = planSiteWindow(
    twinSite,
    { id: 'tight', cap: 6, issueAt: 11, start: 14, end: 15, safetyMargin: 0 },
    { allocation: 'proportional' },
  );
  assert.equal(w.verdict, 'feasible');
  const byId = Object.fromEntries(w.commands.map((c) => [c.device, c]));
  assert.equal(byId.I1.target, 5);
  assert.equal(byId.I2.target, 4);
  assert.equal(byId.I1.arrivalAt, 13); // 11 + (9-5)/2
  assert.equal(byId.I2.arrivalAt, 14); // 11 + (7-4)/1
  assert.equal(byId.I1.rampCompletesByStart, true);
  assert.equal(byId.I2.rampCompletesByStart, true);
  assert.equal(w.result.peakExportHi, 6); // 5+4 - loadLo2 - batt1
  assert.equal(w.result.headroomKw, 0);
  // 预计弃光区间与对账口径一致：I1 [2,4] + I2 [1,3] = [3,7]
  assert.deepEqual(w.result.expectedCurtailmentEnergyBand, [3, 7]);
});

test('提前量不足时判定 infeasible-ramp 并给出建议提前量', () => {
  const w = planSiteWindow(
    twinSite,
    { id: 'short-lead', cap: 8, issueAt: 11, start: 12, end: 13, safetyMargin: 0 },
    { allocation: 'proportional' },
  );
  assert.equal(w.verdict, 'infeasible-ramp');
  assert.equal(w.constraints.rampShortfall, 2);
  assert.ok(w.constraints.suggestedLead >= 1.75 && w.constraints.suggestedLead <= 2);
  assert.equal(w.result.headroomKw, -2);
  assert.ok(w.notes.some((n) => n.includes('建议最早提前')));
});

test('fastest-first 保守切换：当前 I1=5/I2=4、cap6、裕度1 时只把 I1 压到 4', () => {
  const liveSite = {
    id: 'LIVE',
    load: [2, 4],
    storage: { guaranteed: 1 },
    inverters: [
      { id: 'I1', available: [7, 9], slope: 2, baselineLimit: 5 },
      { id: 'I2', available: [5, 7], slope: 1, baselineLimit: 4 },
    ],
  };
  const hold = planSiteWindow(
    liveSite,
    { id: 'hold', cap: 6, issueAt: 8, start: 10, end: 11, safetyMargin: 0 },
    { allocation: 'fastest-first' },
  );
  assert.equal(hold.verdict, 'feasible');
  assert.equal(hold.result.peakExportHi, 6);
  assert.equal(hold.commands.every((c) => !c.commandNeeded), true);

  const conservative = planSiteWindow(
    liveSite,
    { id: 'conservative', cap: 6, issueAt: 8, start: 10, end: 11, safetyMargin: 1 },
    { allocation: 'fastest-first' },
  );
  const needed = conservative.commands.filter((c) => c.commandNeeded);
  assert.equal(needed.length, 1);
  assert.equal(needed[0].device, 'I1');
  assert.equal(needed[0].target, 4);
  assert.equal(needed[0].arrivalAt, 8.5);
  assert.equal(conservative.result.peakExportHi, 5); // 4+4-2-1
  assert.equal(conservative.result.headroomKw, 1);
  assert.equal(conservative.verdict, 'feasible-with-margin');
});

test('电池只计 guaranteed：旧许可 4 不进入约束', () => {
  const noBatt = planSiteWindow(
    twinSite,
    { id: 'no-batt', cap: 7, issueAt: 8, start: 11, end: 12, safetyMargin: 0 },
    { useGuaranteedBattery: false, allocation: 'proportional' },
  );
  const withBatt = planSiteWindow(
    twinSite,
    { id: 'batt', cap: 7, issueAt: 8, start: 11, end: 12, safetyMargin: 0 },
    { useGuaranteedBattery: true, allocation: 'proportional' },
  );
  // 计 1kW 保证接纳后，允许的 PV 上界多 1，所需削减更少 → 峰值外送仍=cap，但指令定值整体更高。
  const pvNoBatt = noBatt.result.plannedPvPowerBand[1];
  const pvWithBatt = withBatt.result.plannedPvPowerBand[1];
  assert.equal(pvWithBatt - pvNoBatt, 1);
  assert.equal(withBatt.constraints.batteryAssured, 1);
});

test('fixtures/next-day-plan.json 多站点计划结构与关键安排', async () => {
  const doc = JSON.parse(await readFile(join(REPO_ROOT, 'fixtures', 'next-day-plan.json'), 'utf8'));
  const plan = planNextDay(doc);
  assert.equal(plan.siteCount, 2);
  assert.equal(plan.windowCount, 5);
  assert.equal(plan.feasibleCount, 4);
  assert.equal(plan.allFeasible, false); // 故意保留一个提前量不足的窗口

  const find = (siteId, windowId) =>
    plan.sites.find((s) => s.siteId === siteId).windows.find((w) => w.window.id === windowId);

  const tight = find('E1', 'W-E1-tight');
  assert.deepEqual(Object.fromEntries(tight.commands.map((c) => [c.device, c.target])), { I1: 5, I2: 4 });

  const west = find('W2', 'W-W2-after-tight');
  assert.deepEqual(Object.fromEntries(west.commands.map((c) => [c.device, c.target])), { J1: 9, J2: 8, J3: 6 });
  assert.equal(west.result.headroomKw, 0);

  const noon = find('W2', 'W-W2-noon-margin');
  assert.equal(noon.verdict, 'feasible-with-margin');
  assert.equal(noon.result.headroomKw, 0.5);

  const bad = find('E1', 'W-E1-early-tight-lead');
  assert.equal(bad.verdict, 'infeasible-ramp');
  assert.ok(bad.constraints.suggestedLead > 0);

  assert.equal(plan.feeders.length, 2);
  assert.doesNotThrow(() => JSON.stringify(plan));
});
