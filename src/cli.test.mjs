import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { REPO_ROOT } from './protocol.mjs';

const CLI = join(REPO_ROOT, 'src', 'cli.mjs');

function run(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 90_000,
  });
  assert.equal(r.status, 0, `命令失败: node src/cli.mjs ${args.join(' ')}\n${r.stderr}`);
  return r.stdout;
}

test('cli ledger：资料读取与 wire 核对摘要', () => {
  const out = run(['ledger']);
  assert.ok(out.includes('wire 核对：ok=true'));
  assert.ok(out.includes('I1'));
  assert.ok(out.includes('limit-active'));
});

test('cli reconcile：中文报告含三分电量与校准结论', () => {
  const out = run(['reconcile']);
  assert.ok(out.includes('【三类电量分开】'));
  assert.ok(out.includes('预计弃光（计划口径）：[2, 6] kWh'));
  assert.ok(out.includes('确有证据为调节丢失：[2, 3] kWh'));
  assert.ok(out.includes('未知 / 不可归因：[0, 3] kWh'));
  assert.ok(out.includes('与站表上界校准：一致（复现 8 kW）'));
  assert.ok(out.includes('仍在走原斜率的设备：I2'));
});

test('cli reconcile --json：输出可解析且关键字段正确', () => {
  const out = run(['reconcile', '--json']);
  const r = JSON.parse(out);
  assert.deepEqual(r.accounting.evidencedRegulationLoss.energyBand, [2, 3]);
  assert.equal(r.modelEnvelope.noBatteryStress.peakExportHi, 8);
});

test('cli plan：下一日多站点安排含经典指令与爬坡缺口提示', () => {
  const out = run(['plan']);
  assert.ok(out.includes('date=2026-12-03'));
  assert.ok(out.includes('W-E1-tight'));
  assert.ok(out.includes('I1: target=5'));
  assert.ok(out.includes('I2: target=4'));
  assert.ok(out.includes('W-W2-after-tight'));
  assert.ok(out.includes('J1: target=9'));
  assert.ok(out.includes('infeasible-ramp'));
  assert.ok(out.includes('建议最早提前'));
});

test('cli plan --json：计划结构完整', () => {
  const out = run(['plan', '--json']);
  const p = JSON.parse(out);
  assert.equal(p.windowCount, 5);
  assert.equal(p.feasibleCount, 4);
});

test('cli link --fast：端到端 TCP 联调演示成功并验证降功率有效', () => {
  const out = run(['link', '--fast']);
  assert.ok(out.includes('阶段 A：合成资料回环通信与对账'));
  assert.ok(out.includes('回环 TCP 实传后客户端解析 8 个信封，逐记录一致：是'));
  assert.ok(out.includes('【降功率有效性回读】'));
  assert.ok(out.includes('对新 cap6：有效，未越限'));
  assert.ok(out.includes('I1 limit-active @8.5=4'));
});

test('cli 无参数打印用法', () => {
  const r = spawnSync(process.execPath, [CLI], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes('ledger'));
  assert.ok(r.stdout.includes('reconcile'));
  assert.ok(r.stdout.includes('plan'));
  assert.ok(r.stdout.includes('link'));
});
