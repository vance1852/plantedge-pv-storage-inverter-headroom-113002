// 资料接入与台账归一：
// - input.mjs 的 readInput 负责 manifest 字节校验后给出 records.json 原文对象；
// - protocol.mjs 负责把 fixtures/wire.json 的两次分片 TCP 流还原为信封；
// - 这里把业务事件按设备/种类路由成可分析的上下文，并核对“线上流 == 业务记录”。

import { readInput } from '../input.mjs';
import { loadWireSessions } from './protocol.mjs';
import { buildInverterState, traceBattery, traceInverter } from './ramp.mjs';

/** 从 records.json 结构构建分析上下文（事件按 device/kind 路由）。 */
export function buildContext(records) {
  const buckets = {};
  for (const [id, cfg] of Object.entries(records.sources ?? {})) {
    buckets[id] = {
      id,
      available: [...cfg.available],
      slope: cfg.slope,
      commands: [],
      active: [],
      power: [],
      slopeReadbacks: [],
      refs: (records.reference ?? []).filter((r) => r.device === id),
    };
  }
  const batteryBucket = {
    id: 'B',
    acceptedBand: [...(records.storage?.accepted ?? [0, 0])],
    guaranteed: records.storage?.guaranteed ?? 0,
    grants: [],
    rejections: [],
    absorbed: [],
    slopeReadbacks: [],
  };
  const feed = { power: [] };
  const unknown = [];

  for (const ev of records.events ?? []) {
    const dev = ev.device;
    if (dev === 'feed') {
      if (ev.kind === 'power') feed.power.push(ev);
      else unknown.push(ev);
      continue;
    }
    if (dev === 'B' || dev === 'battery') {
      if (ev.kind === 'accepted') batteryBucket.grants.push(ev);
      else if (ev.kind === 'rejected') batteryBucket.rejections.push(ev);
      else if (ev.kind === 'absorbed') batteryBucket.absorbed.push(ev);
      else if (ev.kind === 'slope') batteryBucket.slopeReadbacks.push(ev);
      else unknown.push(ev);
      continue;
    }
    const bucket = buckets[dev];
    if (!bucket) {
      unknown.push(ev);
      continue;
    }
    if (ev.kind === 'target') bucket.commands.push(ev);
    else if (ev.kind === 'limit-active') bucket.active.push(ev);
    else if (ev.kind === 'power') bucket.power.push(ev);
    else if (ev.kind === 'slope') bucket.slopeReadbacks.push(ev);
    else unknown.push(ev);
  }

  const inverters = Object.fromEntries(Object.values(buckets).map((b) => [b.id, buildInverterState(b)]));
  const battery = batteryBucket; // traceBattery 直接读取 grants/rejections/absorbed

  return {
    records,
    feedMax: records.feedMax,
    loadBand: [...(records.load ?? [0, 0])],
    orders: (records.orders ?? []).map((o) => ({ ...o })),
    reference: records.reference ?? [],
    inverters,
    battery,
    feed,
    unknown,
  };
}

/** 读取并构建完整上下文（默认 fixtures 目录）。 */
export async function loadContext(folder = 'fixtures') {
  const { records } = await readInput(folder);
  return buildContext(records);
}

/**
 * 核对 wire.json 两条 TCP 分片流还原出的 record 序列，
 * 与 records.json 的 events 完全一致（分片边界无消息含义，但消息内容必须同源）。
 */
export async function verifyWireParity(records, wirePath) {
  const wire = await loadWireSessions(wirePath);
  const wireRecords = wire.records;
  const events = records.events ?? [];
  const sameLength = wireRecords.length === events.length;
  const mismatches = [];
  if (sameLength) {
    wireRecords.forEach((r, i) => {
      if (JSON.stringify(r) !== JSON.stringify(events[i])) {
        mismatches.push({ index: i, wire: r, record: events[i] });
      }
    });
  }
  return {
    ok: sameLength && mismatches.length === 0,
    sessions: wire.sessions.length,
    envelopeCount: wire.envelopes.length,
    wireRecords,
    mismatches,
  };
}

/** 把上下文在时刻 t 的设备轨迹汇总（供报告与 CLI）。 */
export function snapshot(ctx, t) {
  return {
    at: t,
    inverters: Object.values(ctx.inverters).map((inv) => traceInverter(inv, t)),
    battery: traceBattery(ctx.battery, t),
    feedReadings: ctx.feed.power.map((e) => ({ span: e.span, value: e.value })),
  };
}
