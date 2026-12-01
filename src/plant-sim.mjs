// 合成设备仿真 + 回环 TCP 设备网关，用于本地设备联调。
//
// PlantSim 实现与 fixtures 同一套语义：
// - 逆变器收到 target 后，有效定值沿 slope（每单位可证下降量）走向目标，
//   每拍发出 kind='slope' 的斜率回读，到达时发出 kind='limit-active'；
// - 电池 B 在 t=7 因温度发出 rejected（注销 t=5 的 4kW 许可），之后实际可接纳=guaranteed；
// - 站表 feed 每拍汇总 = ΣPV - load - B充电，输出功率点读数（value 为数值时按 [v,v] 处理）。
// 所有通信走 127.0.0.1 TCP + NDJSON 信封，和 fixtures/wire.json 同一协议。

import { createServer } from 'node:net';
import { once } from 'node:events';
import { NdjsonParser, encodeEnvelope } from './protocol.mjs';

const round2 = (x) => Math.round(x * 100) / 100;

/** 确定性伪随机（LCG），让演示可复现。 */
function lcg(seed = 20261202) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

export class PlantSim {
  /**
   * @param {object} site 同 planner 站点结构 + 可选 loadProfile(t)
   * @param {object} opts { startAt=5, dt=0.25 }
   */
  constructor(site, { startAt = 5, dt = 0.25 } = {}) {
    this.site = site;
    this.t = startAt;
    this.dt = dt;
    this.rand = lcg();
    this.listeners = [];
    this.events = []; // 本仿真产生的全部 record（不含控制器发令）
    this.inverters = (site.inverters ?? []).map((i) => ({
      id: i.id,
      available: [...i.available],
      slope: i.slope,
      limit: i.baselineLimit ?? i.available[1],
      ramp: null, // { from, target, slope, issuedAt, arrival }
    }));
    this.battery = {
      id: site.storage?.id ?? 'B',
      nominalAccepted: site.storage?.accepted ?? [0, 0],
      guaranteed: site.storage?.guaranteed ?? 0,
      permission: null, // 当前 accepted 许可
      receivable: site.storage?.guaranteed ?? 0, // 下一窗实际可接量
      rejectedAt: null,
    };
    this.feedReadings = [];
    this._fired = { accepted: false, rejected: false };
  }

  onEvent(fn) {
    this.listeners.push(fn);
  }

  emit(record) {
    this.events.push(record);
    for (const fn of this.listeners) fn(record);
  }

  envelope(record) {
    return { channel: 'events', session: record.device, record };
  }

  /** 控制器下行控制：处理 target 发令（只启动爬坡，不直接改定值）。 */
  handleCommand(record) {
    if (record.kind !== 'target') return;
    const inv = this.inverters.find((i) => i.id === record.device);
    if (!inv) return;
    const target = Number(record.value);
    const from = inv.limit;
    const direction = target < from ? 'down' : target > from ? 'up' : 'hold';
    inv.ramp = {
      from,
      target,
      slope: inv.slope,
      issuedAt: record.at ?? this.t,
      arrival: (record.at ?? this.t) + Math.abs(from - target) / inv.slope,
      direction,
    };
    // 发令本身不产生 limit-active；斜率回读在 step 中产生。
  }

  /** 确定性的可用出力曲线（落在 records.reference 的区间附近）。 */
  capability(inv, t) {
    const [lo, hi] = inv.available;
    const mid = (lo + hi) / 2;
    // 午间高位平台 + 轻微云遮波动；不同机用不同相位。
    const phase = inv.id.charCodeAt(0) % 7;
    const wave = 0.35 * Math.sin((t - 6) * 1.1 + phase);
    const noon = t >= 6.5 && t <= 9.5 ? 0.5 : 0;
    return Math.min(hi, Math.max(lo, mid + wave + noon));
  }

  loadAt(t) {
    if (typeof this.site.loadProfile === 'function') return this.site.loadProfile(t);
    const [lo, hi] = this.site.load ?? [2, 4];
    // 脚本化的“负载自然下降”：t∈[7,8] 跌到下界附近，与限发同现。
    if (t >= 7 && t <= 8) return round2(lo + 0.25 * (t - 7) + 0.1 * this.rand());
    const mid = (lo + hi) / 2;
    return round2(Math.min(hi, Math.max(lo, mid + 0.6 * Math.sin(t * 1.3) + 0.1 * this.rand())));
  }

  /** 推进一个拍。 */
  step() {
    const t = round2(this.t + this.dt);
    this.t = t;

    // 脚本化设备侧事件。
    if (!this._fired.accepted && t >= 5) {
      this._fired.accepted = true;
      const grant = this.battery.nominalAccepted[1];
      this.battery.permission = grant;
      this.emit({ device: this.battery.id, kind: 'accepted', at: 5, value: grant });
    }
    if (!this._fired.rejected && t >= 7) {
      this._fired.rejected = true;
      this.battery.rejectedAt = 7;
      this.battery.permission = null;
      // 温度突降后，[7,8] 片内实际不接收（与 records 中 absorbed 仅覆盖 [8,9]=[1,1] 对齐）；
      // 到 t>=8 BMS 仅恢复保证接纳 guaranteed=1，旧许可 4 不再恢复。
      this.battery.receivable = 0;
      this.emit({ device: this.battery.id, kind: 'rejected', at: 7, value: this.battery.nominalAccepted[1] });
    }
    if (this.battery.rejectedAt != null && t >= 8) {
      this.battery.receivable = this.battery.guaranteed;
    }

    // 逆变器爬坡 + 斜率回读 + 到达确认。
    for (const inv of this.inverters) {
      if (inv.ramp) {
        const r = inv.ramp;
        const moved = r.slope * this.dt;
        if (r.direction === 'down') inv.limit = Math.max(r.target, inv.limit - moved);
        else if (r.direction === 'up') inv.limit = Math.min(r.target, inv.limit + moved);
        const atArrival =
          (r.direction === 'down' && inv.limit <= r.target + 1e-9) ||
          (r.direction === 'up' && inv.limit >= r.target - 1e-9) ||
          r.direction === 'hold';
        this.emit({
          device: inv.id,
          kind: 'slope',
          at: t,
          value: round2(inv.limit),
          target: r.target,
          rate: r.slope,
          phase: 'ramp',
        });
        if (atArrival) {
          inv.limit = r.target;
          this.emit({ device: inv.id, kind: 'limit-active', at: round2(r.arrival), value: r.target });
          inv.ramp = null;
        }
      }
    }

    // 功率与站表汇总（瞬时点读数；合成传感器带小噪声）。
    let pv = 0;
    const perDevice = {};
    for (const inv of this.inverters) {
      const cap = this.capability(inv, t);
      const out = Math.min(inv.limit, cap) * (0.98 + 0.04 * this.rand());
      perDevice[inv.id] = round2(out);
      pv += out;
      this.emit({ device: inv.id, kind: 'power', at: t, value: perDevice[inv.id] });
    }
    const load = this.loadAt(t);
    const surplus = Math.max(0, pv - load);
    const battCharge = Math.min(this.battery.receivable, surplus);
    if (battCharge > 0.05) {
      this.emit({ device: this.battery.id, kind: 'absorbed', at: t, value: round2(battCharge) });
    }
    const feed = round2(pv - load - battCharge);
    this.feedReadings.push({ at: t, value: feed });
    this.emit({ device: 'feed', kind: 'power', at: t, value: feed });
  }

  /** 推进到目标时刻（逐拍）。 */
  advanceTo(targetT, { onTick } = {}) {
    let guard = 0;
    while (this.t < targetT - 1e-9 && guard++ < 10000) {
      this.step();
      onTick?.(this.t);
    }
  }

  /** 统计某时段站表读数极值。 */
  feedStats(from, to) {
    const xs = this.feedReadings.filter((r) => r.at >= from - 1e-9 && r.at <= to + 1e-9).map((r) => r.value);
    return { count: xs.length, min: xs.length ? Math.min(...xs) : null, max: xs.length ? Math.max(...xs) : null };
  }

  inverterLimit(id) {
    return this.inverters.find((i) => i.id === id)?.limit ?? null;
  }
}

/**
 * 启动 TCP 设备网关：所有连接共享同一个 PlantSim；
 * 设备事件广播给所有控制器连接，控制信封回送 sim。
 */
export async function createDeviceHub(sim, { host = '127.0.0.1', port = 0 } = {}) {
  const sockets = new Set();
  sim.onEvent((record) => {
    const env = sim.envelope(record);
    const bytes = encodeEnvelope(env);
    for (const s of sockets) {
      if (!s.destroyed) s.write(bytes);
    }
  });

  const server = createServer((socket) => {
    sockets.add(socket);
    const parser = new NdjsonParser();
    socket.on('data', (chunk) => {
      let envs;
      try {
        envs = parser.push(chunk);
      } catch (err) {
        socket.write(encodeEnvelope({ channel: 'error', record: { message: String(err.message) } }));
        return;
      }
      for (const env of envs) {
        if (env.channel === 'control' && env.record) sim.handleCommand(env.record);
      }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', resolve);
    server.listen({ host, port });
  });
  return {
    server,
    port: server.address().port,
    sim,
    sockets,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

/** 控制器侧的简单信封队列。 */
export class EnvelopeQueue {
  constructor(socket) {
    this.queue = [];
    this.waiters = [];
    this.parser = new NdjsonParser();
    this.socket = socket;
    socket.on('data', (chunk) => {
      for (const env of this.parser.push(chunk)) this._push(env);
    });
    socket.on('close', () => {
      for (const w of this.waiters) w(null);
      this.waiters = [];
    });
  }

  _push(env) {
    const w = this.waiters.shift();
    if (w) w(env);
    else this.queue.push(env);
  }

  async next() {
    if (this.queue.length) return this.queue.shift();
    return await new Promise((resolve) => this.waiters.push(resolve));
  }

  drainSync() {
    return this.queue.splice(0);
  }

  /** 收集所有已到达信封（非阻塞）。 */
  collected() {
    return this.queue.splice(0);
  }
}
