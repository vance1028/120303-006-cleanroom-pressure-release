import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store, STREAMS } from '../src/lib/store.mjs';
import { QualityEngine } from '../src/lib/engine.mjs';

const layout = {
  points: ['prep', 'mix', 'buffer', 'hall'],
  rules: [
    { plus: 'mix', minus: 'buffer', minPa: 8 },
    { plus: 'buffer', minus: 'hall', minPa: 5 },
  ],
};
const clock = [
  { device: 'p1', offset: [0, 0] },
  { device: 'p2', offset: [0, 0] },
  { device: 'door', offset: [0, 0] },
];
const sampling = [
  { probe: 'p1', maxTrustedGap: 10 },
  { probe: 'p2', maxTrustedGap: 10 },
];

function engineFor({ segments, readings, movements }) {
  const store = new Store(layout);
  for (const record of clock) store.ingest('clock', record);
  for (const record of sampling) store.ingest('sampling', record);
  for (const record of segments) store.ingest('segments', record);
  for (const record of readings) store.ingest('readings', record);
  for (const record of movements ?? []) store.ingest('movements', record);
  return new QualityEngine(store);
}

test('加法派生链：mix-hall 与 hall-buffer 两段正向链可派生 mix-buffer 证明', () => {
  const engine = engineFor({
    segments: [
      { probe: 'p1', id: 'a', plus: 'mix', minus: 'hall', ticks: [0, 200] },
      { probe: 'p2', id: 'd', plus: 'hall', minus: 'buffer', ticks: [0, 200] },
    ],
    readings: [
      { probe: 'p1', tick: 95, value: 14, unit: 'Pa', steady: true },
      { probe: 'p1', tick: 105, value: 14, unit: 'Pa', steady: true },
      // hall 相对 buffer 为 -6Pa（即 buffer-hall=6），则 mix-hall + hall-buffer = 14-6 = 8
      { probe: 'p2', tick: 95, value: -6, unit: 'Pa', steady: true },
      { probe: 'p2', tick: 105, value: -6, unit: 'Pa', steady: true },
    ],
    movements: [
      { id: 'm1', batch: 'B1', room: 'mix', kind: 'in', tick: 98 },
      { id: 'm2', batch: 'B1', room: 'mix', kind: 'out', tick: 104 },
    ],
  });
  const state = engine.compute();
  const route = state.topology.routes.find((r) => r.plus === 'mix' && r.minus === 'buffer');
  assert.equal(route.direct.length, 0);
  assert.equal(route.derived.length, 1);
  // 14 + (-6) = 8，恰好达到下限，派生保守下界
  assert.equal(route.derived[0].minValuePa, 8);
  const batch = state.batches.batches.find((item) => item.batch === 'B1');
  assert.equal(batch.decision, 'releasable');
});

test('减法交叉检查只用于发现冲突，不产生证明：无共同窗口时不凭空判冲突', () => {
  // 直达链覆盖 [100,100]，减法路线的两个部件在另一时段，时间窗不相交 => 无冲突也无派生证明
  const engine = engineFor({
    segments: [
      { probe: 'p1', id: 'b', plus: 'mix', minus: 'buffer', ticks: [0, 200] },
      { probe: 'p3', id: 'a', plus: 'mix', minus: 'hall', ticks: [200, 400] },
      { probe: 'p2', id: 'c', plus: 'buffer', minus: 'hall', ticks: [0, 400] },
    ],
    readings: [
      { probe: 'p1', tick: 100, value: 9, unit: 'Pa', steady: true },
      { probe: 'p3', tick: 300, value: 20, unit: 'Pa', steady: true },
      { probe: 'p2', tick: 100, value: 6, unit: 'Pa', steady: true },
      { probe: 'p2', tick: 300, value: 6, unit: 'Pa', steady: true },
    ],
  });
  const state = engine.compute();
  const conflicts = state.topology.conflicts.filter(
    (conflict) => conflict.plus === 'mix' && conflict.minus === 'buffer');
  assert.equal(conflicts.length, 0);
  const route = state.topology.routes.find((r) => r.plus === 'mix' && r.minus === 'buffer');
  // 减法路线因时间窗不相交不能形成派生证明
  assert.equal(route.derived.length, 0);
});

test('独立探头的减法路线与直达链冲突时，暴露窗判 waiting-probe', () => {
  const store = new Store(layout);
  for (const record of [
    ...clock,
    { device: 'p3', offset: [0, 0] },
  ]) store.ingest('clock', record);
  for (const record of [
    ...sampling,
    { probe: 'p3', maxTrustedGap: 10 },
  ]) store.ingest('sampling', record);
  for (const record of [
    { probe: 'p1', id: 'b', plus: 'mix', minus: 'buffer', ticks: [0, 400] },
    { probe: 'p3', id: 'a', plus: 'mix', minus: 'hall', ticks: [0, 400] },
    { probe: 'p2', id: 'c', plus: 'buffer', minus: 'hall', ticks: [0, 400] },
  ]) store.ingest('segments', record);
  for (const record of [
    { probe: 'p1', tick: 95, value: 9, unit: 'Pa', steady: true },
    { probe: 'p1', tick: 105, value: 9, unit: 'Pa', steady: true },
    { probe: 'p3', tick: 95, value: 20, unit: 'Pa', steady: true },
    { probe: 'p3', tick: 105, value: 20, unit: 'Pa', steady: true },
    { probe: 'p2', tick: 95, value: 6, unit: 'Pa', steady: true },
    { probe: 'p2', tick: 105, value: 6, unit: 'Pa', steady: true },
  ]) store.ingest('readings', record);
  for (const record of [
    { id: 'm1', batch: 'B1', room: 'mix', kind: 'in', tick: 98 },
    { id: 'm2', batch: 'B1', room: 'mix', kind: 'out', tick: 103 },
  ]) store.ingest('movements', record);

  const state = new QualityEngine(store).compute();
  const conflicts = state.topology.conflicts.filter(
    (conflict) => conflict.plus === 'mix' && conflict.minus === 'buffer');
  assert.equal(conflicts.length, 1);
  const batch = state.batches.batches.find((item) => item.batch === 'B1');
  assert.equal(batch.decision, 'waiting');
  assert.equal(batch.waitFor, 'probe');
});
