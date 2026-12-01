#!/usr/bin/env node
// 本地设备联调演示入口：node src/link-demo.mjs [--fast] [--json]
// 阶段 A 回放 fixtures/wire.json 两条 TCP 分片流并对账；
// 阶段 B 启动回环合成设备网关，控制器闭环完成 t=8 保守切换并验证回读。

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCommissioning } from './commissioning.mjs';
import { formatReconcile, formatPlan, formatLiveResult } from './report.mjs';
import { planNextDay } from './planner.mjs';
import { REPO_ROOT } from './protocol.mjs';

export async function runDemo({ fast = false, json = false } = {}) {
  const result = await runCommissioning({
    live: { speedMs: fast ? 0 : 12 },
  });
  const planDoc = JSON.parse(await readFile(join(REPO_ROOT, 'fixtures', 'next-day-plan.json'), 'utf8'));
  const plan = planNextDay(planDoc);

  if (json) {
    const payload = {
      replay: {
        parity: result.replay.parity,
        tcpParity: result.replay.tcpParity,
        report: result.replay.report,
      },
      live: {
        lines: result.live.lines,
        decision: result.live.decision,
        verification: result.live.verification,
      },
      plan,
    };
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    return payload;
  }

  const out = [];
  out.push('########## 阶段 A：合成资料回环通信与对账 ##########');
  out.push(...result.replay.lines);
  out.push('');
  out.push(formatReconcile(result.replay.report));
  out.push(formatLiveResult(result.live));
  out.push(formatPlan(plan));
  const text = out.join('\n');
  process.stdout.write(text + '\n');
  return { result, plan, text };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const fast = args.includes('--fast');
  const json = args.includes('--json');
  runDemo({ fast, json }).catch((err) => {
    console.error('联调演示失败：', err);
    process.exitCode = 1;
  });
}
