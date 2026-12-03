// 测量拓扑与证据链。
// 规则：参考段切换后重新取证；稳态间隔两端都须报告 steady 且不超过 maxTrustedGap；
// 跨设备时标按校时偏移保守展开；巡检测量须独立，转发件不算第二份支持。

import { expandTick, intersect, overlaps, unionOf } from './clock.mjs';
import { toPa } from './units.mjs';

function segmentFor(segments, probe, tick) {
  return segments.find((segment) => segment.probe === probe &&
    tick >= segment.ticks[0] && tick < segment.ticks[1]) ?? null;
}

function gapConfig(sampling, probe) {
  return sampling.find((row) => row.probe === probe)?.maxTrustedGap ?? null;
}

// 主探头稳态证据链：同一参考段内、相邻稳态采样间隔可信时连成一条链。
export function buildProbeChains(snapshot) {
  const { segments, readings, sampling, clock } = snapshot;
  const chains = [];

  const byProbe = new Map();
  for (const reading of readings) {
    if (!byProbe.has(reading.probe)) byProbe.set(reading.probe, []);
    byProbe.get(reading.probe).push(reading);
  }

  for (const [probe, rows] of byProbe) {
    const sorted = [...rows].sort((a, b) => a.tick - b.tick);
    let current = null;
    const maxGap = gapConfig(sampling, probe);

    const close = () => {
      if (current && current.samples.length >= 1) chains.push(finalize(current, clock));
      current = null;
    };

    for (const reading of sorted) {
      const segment = segmentFor(segments, probe, reading.tick);
      const steady = reading.steady === true; // 缺失按未知，不能入稳态链
      if (!segment || !steady || maxGap === null) {
        close();
        continue;
      }
      const valuePa = toPa(reading.value, reading.unit);
      const sample = {
        tick: reading.tick,
        valuePa,
        time: expandTick(clock, probe, reading.tick),
        segmentId: segment.id,
      };
      if (sample.time === null) { // 探头尚无校时，不能形成跨设备证据
        close();
        continue;
      }
      if (!current || current.segmentId !== segment.id) {
        close();
        current = {
          key: `${probe}:${segment.id}`,
          probe,
          segmentId: segment.id,
          plus: segment.plus,
          minus: segment.minus,
          source: 'probe',
          independent: true,
          samples: [sample],
        };
        continue;
      }
      const previous = current.samples.at(-1);
      const gap = reading.tick - previous.tick; // 同设备本地时标差值，恒定偏移不影响
      if (gap > maxGap) {
        close();
        current = {
          key: `${probe}:${segment.id}`,
          probe,
          segmentId: segment.id,
          plus: segment.plus,
          minus: segment.minus,
          source: 'probe',
          independent: true,
          samples: [sample],
        };
      } else {
        current.samples.push(sample);
      }
    }
    close();
  }
  return chains;
}

function finalize(chain, clock) {
  const first = chain.samples[0].time;
  const last = chain.samples.at(-1).time;
  const offset = clock.find((row) => row.device === chain.probe)?.offset ?? [0, 0];
  // 保守覆盖：本地稳态区间 [t_first, t_last] 在公共时标上的最坏展开
  const coverage = { lo: first.lo, hi: last.hi };
  return {
    ...chain,
    clockOffset: offset,
    coverage,
    minValuePa: Math.min(...chain.samples.map((sample) => sample.valuePa)),
    maxValuePa: Math.max(...chain.samples.map((sample) => sample.valuePa)),
    sampleTimes: chain.samples.map((sample) => sample.time),
  };
}

// 巡检测量：转发件归并到来源探头，不构成独立支持。
export function buildSurveys(snapshot) {
  const { surveyWire, benchChecks } = snapshot;
  const observations = surveyWire.map((row) => {
    const source = row.fromProbe ?? row.probe;
    const time = { lo: row.tick, hi: row.tick }; // 便携仪无独立偏移配置时按公共时标
    const value = { lo: row.readingPa - row.errorPa, hi: row.readingPa + row.errorPa };
    const excludedBy = benchChecks.find((check) =>
      check.probe === source &&
      row.tick >= check.interval[0] && row.tick <= check.interval[1] &&
      check.knownPort !== check.reportedPort &&
      (row.minus === check.reportedPort || row.plus === check.reportedPort)) ?? null;
    return {
      id: row.id,
      probe: row.probe,
      source,
      forward: Boolean(row.fromProbe),
      plus: row.plus,
      minus: row.minus,
      tick: row.tick,
      time,
      valueRange: value,
      readingPa: row.readingPa,
      errorPa: row.errorPa,
      excluded: Boolean(excludedBy),
      excludedBy: excludedBy?.id ?? null,
    };
  });

  // 同一来源在同一路线同一时刻的多件（含转发）只算一份观察
  const merged = new Map();
  for (const observation of observations) {
    const key = `${observation.source}|${observation.plus}-${observation.minus}|${observation.tick}`;
    if (!merged.has(key)) merged.set(key, observation);
  }
  return [...merged.values()];
}

function routesOf(rule) {
  return { plus: rule.plus, minus: rule.minus };
}

// 直达链与加法派生链。派生沿中间点 z：(plus-z) + (z-minus) = plus-minus，
// 两段都必须是正向实测链（共同参考下的加法）。反向链相减属减法路线，只能用于
// 交叉检查（见 buildConflicts），不能用来填补证明缺口。
export function buildRoutes(snapshot, chains) {
  const rooms = snapshot.layout.points;
  return snapshot.layout.rules.map((rule) => {
    const { plus, minus } = routesOf(rule);
    const direct = chains.filter((chain) => chain.plus === plus && chain.minus === minus);
    const derived = [];
    for (const middle of rooms) {
      if (middle === plus || middle === minus) continue;
      const partA = chains.filter((chain) => chain.plus === plus && chain.minus === middle);
      const partB = chains.filter((chain) => chain.plus === middle && chain.minus === minus);
      for (const a of partA) {
        for (const b of partB) {
          const coverage = intersect(a.coverage, b.coverage);
          if (!coverage || coverage.lo === coverage.hi) continue;
          derived.push({
            key: `${a.key}+${b.key}`,
            source: 'derived',
            via: middle,
            parts: [a.key, b.key],
            independent: true,
            plus,
            minus,
            coverage,
            minValuePa: a.minValuePa + b.minValuePa,
            maxValuePa: a.maxValuePa + b.maxValuePa,
          });
        }
      }
    }
    return { rule, plus, minus, direct, derived };
  });
}

// 交叉检查：不同独立路线在共同时间窗内的值域不相交即冲突；被人工校验排除的观察不参与。
// 冲突窗口内任一路线都不得选择性采用。
export function buildConflicts(routes, surveys, chains, rooms = []) {
  const conflicts = [];

  // 有向取值：优先正向链；仅有反向链时取负并交换上下界。
  const directed = (plus, minus) => [
    ...chains.filter((chain) => chain.plus === plus && chain.minus === minus)
      .map((chain) => ({ chain, low: chain.minValuePa, high: chain.maxValuePa })),
    ...chains.filter((chain) => chain.plus === minus && chain.minus === plus)
      .map((chain) => ({ chain, low: -chain.maxValuePa, high: -chain.minValuePa })),
  ];

  const pushConflict = (item) => {
    if (!conflicts.some((conflict) =>
      conflict.plus === item.plus && conflict.minus === item.minus &&
      conflict.window.lo === item.window.lo && conflict.window.hi === item.window.hi &&
      conflict.sources.join('|') === item.sources.join('|'))) {
      conflicts.push(item);
    }
  };

  for (const route of routes) {
    const onRoute = surveys.filter((item) =>
      item.plus === route.plus && item.minus === route.minus && !item.excluded);
    const independentSources = new Map();
    for (const item of onRoute) {
      if (!independentSources.has(item.source)) independentSources.set(item.source, []);
      independentSources.get(item.source).push(item);
    }

    const compare = (a, b, sourceA, sourceB) => {
      const window = intersect(a.time, b.time);
      if (!window) return;
      const rangeA = a.valueRange;
      const rangeB = b.valueRange;
      if (rangeA.hi < rangeB.lo || rangeB.hi < rangeA.lo) {
        pushConflict({
          plus: route.plus,
          minus: route.minus,
          window,
          sources: [sourceA, sourceB],
          observationIds: [a.id, b.id],
        });
      }
    };

    // 巡检路线之间互相交叉检查（误差带不相交即超出资料给出的误差范围）
    const sources = [...independentSources.keys()];
    for (let i = 0; i < sources.length; i += 1) {
      for (let j = i + 1; j < sources.length; j += 1) {
        for (const a of independentSources.get(sources[i])) {
          for (const b of independentSources.get(sources[j])) {
            compare(a, b, sources[i], sources[j]);
          }
        }
      }
    }

    // 主探头链与巡检测量交叉检查（链值视为设备读数，巡检带误差区间）
    for (const chain of [...route.direct, ...route.derived]) {
      for (const item of onRoute) {
        const window = intersect(chain.coverage, item.time);
        if (!window) continue;
        if (chain.minValuePa < item.valueRange.lo || chain.minValuePa > item.valueRange.hi) {
          pushConflict({
            plus: route.plus,
            minus: route.minus,
            window,
            sources: [chain.key, item.source],
            observationIds: [item.id],
            chainKey: chain.key,
          });
        }
      }
    }

    // 参考路线减法交叉检查：直达链 (plus-minus) 与 (plus-z) - (minus-z) 同窗比较。
    // (plus-z) - (minus-z) = plus-minus；minus-z 段允许取反向链。
    // 两路线在共同窗口的值域不相交即判冲突；减法路线仅用于交叉检查，不替代直达证明。
    for (const direct of route.direct) {
      for (const middle of rooms) {
        if (middle === route.plus || middle === route.minus) continue;
        const aParts = directed(route.plus, middle);
        const bParts = directed(route.minus, middle); // minus-z，反向即 z-minus
        for (const a of aParts) {
          for (const b of bParts) {
            const common = intersect(a.chain.coverage, b.chain.coverage);
            const window = common ? intersect(direct.coverage, common) : null;
            if (!window || window.lo === window.hi) continue;
            const derivedRange = { lo: a.low - b.high, hi: a.high - b.low };
            const directRange = { lo: direct.minValuePa, hi: direct.maxValuePa };
            if (derivedRange.hi < directRange.lo || directRange.hi < derivedRange.lo) {
              pushConflict({
                plus: route.plus,
                minus: route.minus,
                window,
                sources: [direct.key, `${a.chain.key}-${b.chain.key}`],
                observationIds: [],
                chainKey: direct.key,
                derivedRange,
                directRange,
              });
            }
          }
        }
      }
    }
  }
  return conflicts;
}

// 一条链/派生路线在规则下是否合格
function chainPasses(chain, rule) {
  return chain.minValuePa >= rule.minPa;
}

// 评估某规则路线对公共时标窗口 [lo, hi] 的证明情况，返回分段结论。
export function evaluateRouteWindow(route, conflicts, window) {
  const rule = route.rule;
  const activeConflicts = conflicts
    .filter((conflict) => conflict.plus === route.plus && conflict.minus === route.minus)
    .filter((conflict) => overlaps(conflict.window, window));

  const candidates = [...route.direct, ...route.derived].map((chain) => ({
    key: chain.key,
    source: chain.source,
    via: chain.via ?? null,
    coverage: chain.coverage,
    minValuePa: chain.minValuePa,
    compliant: chainPasses(chain, rule),
  }));

  // 切分点：窗口端点、各链覆盖端点、冲突窗口端点
  const cuts = new Set([window.lo, window.hi]);
  for (const chain of candidates) {
    if (overlaps(chain.coverage, window)) {
      cuts.add(Math.max(window.lo, chain.coverage.lo));
      cuts.add(Math.min(window.hi, chain.coverage.hi));
    }
  }
  for (const conflict of activeConflicts) {
    cuts.add(Math.max(window.lo, conflict.window.lo));
    cuts.add(Math.min(window.hi, conflict.window.hi));
  }
  const points = [...cuts].filter((value) => value >= window.lo && value <= window.hi)
    .sort((a, b) => a - b);

  const sections = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const section = { lo: points[i], hi: points[i + 1] };
    if (section.lo === section.hi) continue;
    const mid = (section.lo + section.hi) / 2;
    const disputed = activeConflicts.some((conflict) =>
      mid >= conflict.window.lo && mid <= conflict.window.hi);
    const covering = candidates.filter((chain) =>
      mid >= chain.coverage.lo && mid <= chain.coverage.hi);
    if (disputed) {
      sections.push({ ...section, status: 'conflict', chains: covering.map((c) => c.key) });
      continue;
    }
    if (!covering.length) {
      sections.push({ ...section, status: 'gap', chains: [] });
      continue;
    }
    const compliant = covering.filter((chain) => chain.compliant);
    sections.push(compliant.length
      ? {
          ...section,
          status: 'proved',
          chains: compliant.map((c) => c.key),
          minValuePa: Math.min(...compliant.map((c) => c.minValuePa)),
          minPa: rule.minPa,
        }
      : {
          ...section,
          status: 'noncompliant',
          chains: covering.map((c) => c.key),
          minValuePa: Math.min(...covering.map((c) => c.minValuePa)),
          minPa: rule.minPa,
        });
  }
  return {
    rule: { plus: rule.plus, minus: rule.minus, minPa: rule.minPa },
    candidates,
    conflictWindows: activeConflicts.map((conflict) => ({
      ...conflict.window,
      sources: conflict.sources,
      observationIds: conflict.observationIds,
    })),
    sections,
  };
}

export function topologyBundle(snapshot) {
  const chains = buildProbeChains(snapshot);
  const surveys = buildSurveys(snapshot);
  const routes = buildRoutes(snapshot, chains);
  const conflicts = buildConflicts(routes, surveys, chains, snapshot.layout.points);
  return {
    chains,
    surveys,
    routes,
    conflicts,
    excludedSurveys: surveys.filter((item) => item.excluded),
    coverageUnion: unionOf(chains.map((chain) => chain.coverage)),
  };
}
