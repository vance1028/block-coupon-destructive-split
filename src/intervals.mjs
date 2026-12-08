// 位置区间工具：所有区间均为半开区间 [start, end)，物理长度 = end - start。
// 与 tools/device.mjs 中 cut 来件的约定一致（docs/terminals.md）。

export const lengthOf = (interval) => interval[1] - interval[0];

export const isValidInterval = (interval) =>
  Array.isArray(interval) &&
  Number.isFinite(interval[0]) &&
  Number.isFinite(interval[1]) &&
  interval[1] > interval[0];

export function intersects(a, b) {
  return Math.max(a[0], b[0]) < Math.min(a[1], b[1]);
}

export function intersection(a, b) {
  const start = Math.max(a[0], b[0]);
  const end = Math.min(a[1], b[1]);
  return end > start ? [start, end] : null;
}

export function containsInterval(outer, inner) {
  return outer[0] <= inner[0] && inner[1] <= outer[1];
}

export function containsPoint(interval, point) {
  return interval[0] <= point && point < interval[1];
}

export function clampInterval(interval, domain) {
  const start = Math.max(interval[0], domain[0]);
  const end = Math.min(interval[1], domain[1]);
  return end > start ? [start, end] : null;
}

/**
 * 从连续域 domain 中减去若干已切除区间，返回剩余的连续段（残件）。
 * 切除区间会先裁剪到域内、合并重叠，再按扫描线切分。
 */
export function subtractComponents(domain, removedIntervals) {
  const cuts = removedIntervals
    .map((iv) => clampInterval(iv, domain))
    .filter(Boolean)
    .sort((a, b) => a[0] - b[0]);

  const merged = [];
  for (const cut of cuts) {
    const last = merged[merged.length - 1];
    if (last && cut[0] <= last[1]) {
      last[1] = Math.max(last[1], cut[1]);
    } else {
      merged.push([...cut]);
    }
  }

  const components = [];
  let cursor = domain[0];
  for (const cut of merged) {
    if (cut[0] > cursor) components.push([cursor, cut[0]]);
    cursor = Math.max(cursor, cut[1]);
  }
  if (cursor < domain[1]) components.push([cursor, domain[1]]);
  return components;
}

/** 把一个区间按一组有序、互不重叠的分区边界切成若干子段。 */
export function splitAtBoundaries(interval, boundaries) {
  const points = [interval[0], ...boundaries.filter((b) => b > interval[0] && b < interval[1]), interval[1]];
  points.sort((a, b) => a - b);
  const segments = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    if (points[i + 1] > points[i]) segments.push([points[i], points[i + 1]]);
  }
  return segments;
}

/** 两个区间在边界两侧的位置关系：'left' | 'inside' | 'right' | 'overlap'。 */
export function relativePosition(sample, boundary) {
  if (sample[1] <= boundary[0]) return 'left';
  if (sample[0] >= boundary[1]) return 'right';
  return 'overlap';
}

export function formatInterval(iv) {
  return `[${iv[0]}, ${iv[1]})`;
}
