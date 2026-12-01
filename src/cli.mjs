#!/usr/bin/env node
// 调度台命令行：
//   node src/cli.mjs ledger [--json]                 读取资料、核对 wire、打印设备台账与状态
//   node src/cli.mjs reconcile [--span 7,8] [--at 9] [--json]
//                                                    三类电量归因与馈线窗口判据
//   node src/cli.mjs plan [plan.json] [--json]      下一日多站点窗口安排（默认 fixtures/next-day-plan.json）
//   node src/cli.mjs link [--fast]                   本地 TCP 设备联调（等价 node src/link-demo.mjs）
//   node src/cli.mjs help

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readInput } from '../input.mjs';
import { buildContext, snapshot, verifyWireParity } from './ledger.mjs';
import { reconcileContext } from './reconcile.mjs';
import { planNextDay } from './planner.mjs';
import { formatReconcile, formatPlan } from './report.mjs';
import { REPO_ROOT } from './protocol.mjs';
import { runDemo } from './link-demo.mjs';

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = { _: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--json') opts.json = true;
    else if (a === '--fast') opts.fast = true;
    else if (a === '--span') opts.span = rest[++i].split(',').map(Number);
    else if (a === '--at') opts.at = Number(rest[++i]);
    else if (a.startsWith('--span=')) opts.span = a.slice(7).split(',').map(Number);
    else if (a.startsWith('--at=')) opts.at = Number(a.slice(5));
    else opts._.push(a);
  }
  return { cmd, opts };
}

function printLedger(ctx, parity, asOf = 9) {
  const lines = [];
  lines.push('合成资料台账（records.json events，wire 同源核对）');
  lines.push(`feedMax=${ctx.feedMax}  load=${JSON.stringify(ctx.loadBand)}  storage=${JSON.stringify(ctx.battery.acceptedBand)} guaranteed=${ctx.battery.guaranteed}`);
  lines.push(`wire 核对：ok=${parity.ok}，会话=${parity.sessions}，信封=${parity.envelopeCount}`);
  lines.push('');
  lines.push('  #  device  kind           at/span        value');
  ctx.records.events.forEach((e, i) => {
    const when = e.span ? `${e.at ?? ''} span${JSON.stringify(e.span)}` : `t=${e.at}`;
    lines.push(`  ${String(i + 1).padStart(2)}  ${e.device.padEnd(7)} ${e.kind.padEnd(14)} ${when.padEnd(16)} ${JSON.stringify(e.value)}`);
  });
  lines.push('');
  const snap = snapshot(ctx, asOf);
  lines.push(`状态快照 @t=${asOf}：`);
  for (const t of snap.inverters) {
    lines.push(`  ${t.device}: status=${t.status} 定值@t=${t.currentLimitAt} 最新target=${JSON.stringify(t.latestCommand)} 最新active=${JSON.stringify(t.latestActive)} 仍在走斜率=${t.stillOnOriginalSlope}`);
    if (t.activeLeg) lines.push(`       腿: ${t.activeLeg.from}→${t.activeLeg.target} @${t.activeLeg.issuedAt} 斜率${t.activeLeg.slope} 到达@${t.activeLeg.arrival} 确认=${t.activeLeg.confirmed}（${t.activeLeg.fromBasis}）`);
  }
  const b = snap.battery;
  lines.push(`  B: 许可=${JSON.stringify(b.latestGrant)} 拒收=${JSON.stringify(b.latestRejection)} 注销=${b.grantRevoked} 下一窗已证可接=${JSON.stringify(b.provenNextReceivable)}`);
  return lines.join('\n');
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    process.stdout.write([
      '用法: node src/cli.mjs <ledger|reconcile|plan|link> [选项]',
      '  ledger                      读取并核对合成资料，打印台账与设备状态',
      '  reconcile [--span 7,8] [--at 9] [--json]  三类电量归因与窗口判据',
      '  plan [计划文件] [--json]    下一日多站点窗口安排（默认 fixtures/next-day-plan.json）',
      '  link [--fast]               本地 TCP 设备联调演示（回放 + 实时闭环）',
    ].join('\n') + '\n');
    return;
  }

  if (cmd === 'ledger') {
    const { records } = await readInput(join(REPO_ROOT, 'fixtures'));
    const parity = await verifyWireParity(records);
    const ctx = buildContext(records);
    if (opts.json) process.stdout.write(JSON.stringify({ parity, snapshot: snapshot(ctx, opts.at ?? 9) }, null, 2) + '\n');
    else process.stdout.write(printLedger(ctx, parity, opts.at ?? 9) + '\n');
    return;
  }

  if (cmd === 'reconcile') {
    const { records } = await readInput(join(REPO_ROOT, 'fixtures'));
    const report = reconcileContext(buildContext(records), {
      span: opts.span ?? [7, 8],
      asOf: opts.at ?? 9,
    });
    if (opts.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    else process.stdout.write(formatReconcile(report) + '\n');
    return;
  }

  if (cmd === 'plan') {
    const file = opts._[0] ? resolve(opts._[0]) : join(REPO_ROOT, 'fixtures', 'next-day-plan.json');
    const doc = JSON.parse(await readFile(file, 'utf8'));
    const plan = planNextDay(doc);
    if (opts.json) process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
    else process.stdout.write(formatPlan(plan) + '\n');
    return;
  }

  if (cmd === 'link') {
    await runDemo({ fast: Boolean(opts.fast), json: Boolean(opts.json) });
    return;
  }

  throw new Error(`未知命令: ${cmd}（可用 ledger | reconcile | plan | link | help）`);
}

const invoked = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invoked) {
  main().catch((err) => {
    console.error(err?.stack || String(err));
    process.exitCode = 1;
  });
}
