// 闭合区间运算。所有功率/电量区间均为闭区间 [lo, hi]，lo <= hi。
// 区间运算采用保守包络：对区间内任意取值都成立的上下界。

export function iv(lo, hi) {
  const a = Number(lo);
  const b = Number(hi);
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    throw new TypeError(`区间端点必须是有限数值: ${String(lo)} .. ${String(hi)}`);
  }
  return a <= b ? [a, b] : [b, a];
}

export const point = (x) => [x, x];

export function isInterval(v) {
  return Array.isArray(v) && v.length === 2 && Number.isFinite(v[0]) && Number.isFinite(v[1]);
}

export function asInterval(v) {
  if (isInterval(v)) return iv(v[0], v[1]);
  if (typeof v === 'number' && Number.isFinite(v)) return point(v);
  throw new TypeError('不是功率/电量区间: ' + JSON.stringify(v));
}

export const lo = (i) => i[0];
export const hi = (i) => i[1];
export const width = (i) => i[1] - i[0];
export const mid = (i) => (i[0] + i[1]) / 2;

/** 区间加法：[a,b] + [c,d] = [a+c, b+d] */
export function add(a, b) {
  return [a[0] + b[0], a[1] + b[1]];
}

/** 区间减法：[a,b] - [c,d] = [a-d, b-c]（不做物理截断） */
export function sub(a, b) {
  return [a[0] - b[1], a[1] - b[0]];
}

/** 数乘（时长、系数），k >= 0 */
export function scale(i, k) {
  if (k < 0) throw new RangeError('区间数乘系数不能为负');
  return [i[0] * k, i[1] * k];
}

/** 两个区间的交集；不相交返回 null */
export function intersect(a, b) {
  const l = Math.max(a[0], b[0]);
  const h = Math.min(a[1], b[1]);
  return l <= h ? [l, h] : null;
}

export function contains(i, x) {
  return i[0] <= x && x <= i[1];
}

export function overlaps(a, b) {
  return a[0] <= b[1] && b[0] <= a[1];
}

/** 截断到非负物理量 */
export function nonNegative(i) {
  return [Math.max(0, i[0]), Math.max(0, i[1])];
}

/** 用上下限截断区间（例如功率不能超过额定） */
export function clampTo(i, bound) {
  return [Math.min(Math.max(i[0], bound[0]), bound[1]), Math.min(Math.max(i[1], bound[0]), bound[1])];
}

/** 区间的 max/min 包络（用于多个候选轨迹） */
export function union(...xs) {
  return [Math.min(...xs.map((i) => i[0])), Math.max(...xs.map((i) => i[1]))];
}

/**
 * min(a, c) 在 a∈A、c∈C 上的取值包络。
 * 物理含义：可用出力区间 A 与硬定值/爬坡上限 C 同时作用时，
 * 实际出力 = min(可用, 限值) 的保守包络。
 */
export function minEnvelope(a, c) {
  return [Math.min(a[0], c[0]), Math.min(a[1], c[1])];
}

export function maxEnvelope(a, c) {
  return [Math.max(a[0], c[0]), Math.max(a[1], c[1])];
}

/** 区间长度（时间跨度），span=[start,end] */
export function spanDuration(span) {
  return span[1] - span[0];
}

/** 把功率区间按持续时长换算为电量区间 */
export function energy(powerBand, duration) {
  return scale(asInterval(powerBand), duration);
}

/** 区间与时间片 [a,b] 的重叠时长；不重叠为 0 */
export function overlapDuration(span, window) {
  const d = Math.min(span[1], window[1]) - Math.max(span[0], window[0]);
  return Math.max(0, d);
}

/** 数值是否在闭区间内（带浮点容差） */
export function closeTo(x, y, eps = 1e-9) {
  return Math.abs(x - y) <= eps;
}

export function round3(x) {
  return Math.round(x * 1000) / 1000;
}

export function fmtBand(i, digits = 2) {
  const f = (x) => {
    const r = Math.round(x * 10 ** digits) / 10 ** digits;
    return Number.isInteger(r) ? String(r) : r.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '');
  };
  return `[${f(i[0])}, ${f(i[1])}]`;
}
