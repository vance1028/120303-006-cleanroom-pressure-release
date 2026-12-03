// 校时模型：每个设备的本地 tick 相对公共时标存在偏移区间 [lo, hi]。
// 同一设备内的时间差不受恒定偏移影响；跨设备比较必须保守展开不确定范围。

export function hasSync(clockRows, device) {
  return clockRows.some((row) => row.device === device &&
    Array.isArray(row.offset) && row.offset.length === 2);
}

// 本地采样时刻 -> 公共时标上的不确定区间
export function expandTick(clockRows, device, tick) {
  const row = clockRows.find((item) => item.device === device);
  if (!row) return null; // 尚无独立网关校时，不能与其它设备时标比较
  const [lo, hi] = row.offset;
  return { lo: tick + lo, hi: tick + hi };
}

// 两个公共不确定区间是否有交叠
export function overlaps(a, b) {
  return a.lo <= b.hi && b.lo <= a.hi;
}

export function intersect(a, b) {
  const lo = Math.max(a.lo, b.lo);
  const hi = Math.min(a.hi, b.hi);
  return lo <= hi ? { lo, hi } : null;
}

export function unionOf(intervals) {
  if (!intervals.length) return null;
  return {
    lo: Math.min(...intervals.map((item) => item.lo)),
    hi: Math.max(...intervals.map((item) => item.hi)),
  };
}
