import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { Store, STREAMS } from '../src/lib/store.mjs';
import { QualityEngine } from '../src/lib/engine.mjs';
import { topologyBundle } from '../src/lib/topology.mjs';

const file = new URL('../inputs.json', import.meta.url);
const input = JSON.parse(await readFile(file, 'utf8'));

function buildEngine(overrides = {}, omitStreams = []) {
  const data = structuredClone(input);
  Object.assign(data, overrides);
  const store = new Store(data.layout);
  for (const stream of STREAMS) {
    if (omitStreams.includes(stream)) continue;
    for (const record of data[stream] ?? []) store.ingest(stream, record);
  }
  return new QualityEngine(store);
}

test('稳态链：kPa/Pa 归一、参考段切换重新取证、超可信间隔断链', () => {
  const engine = buildEngine();
  const { chains } = topologyBundle(engine.store.snapshot());
  const keys = chains.map((chain) => chain.key);
  assert.ok(keys.includes('p1:a'));
  assert.ok(keys.includes('p1:b'));
  const segA = chains.find((chain) => chain.key === 'p1:a');
  assert.equal(segA.plus, 'mix');
  assert.equal(segA.minus, 'hall');
  assert.equal(segA.minValuePa, 14); // 0.014 kPa
  const segB = chains.find((chain) => chain.key === 'p1:b');
  assert.equal(segB.minus, 'buffer');
  assert.equal(segB.minValuePa, 9);
  // p2 最后一个读数缺 steady，链只包含前 6 个稳态样本
  const p2 = chains.find((chain) => chain.key === 'p2:c');
  assert.equal(p2.samples.length, 6);
});

test('稳态未知（steady 缺失）不能入链；间隔超过 maxTrustedGap 断开', () => {
  const engine = buildEngine({
    readings: [
      { probe: 'p2', tick: 100, value: 7, unit: 'Pa', steady: true },
      { probe: 'p2', tick: 120, value: 7, unit: 'Pa', steady: true }, // 间隔 20 > 10
      { probe: 'p2', tick: 121, value: 7, unit: 'Pa' }, // steady 缺失
    ],
  });
  const { chains } = topologyBundle(engine.store.snapshot());
  const p2Chains = chains.filter((chain) => chain.probe === 'p2');
  assert.equal(p2Chains.length, 2); // 断成两条，每条一个样本
});

test('探头无独立校时时不形成可跨设备比较的证据链', () => {
  const engine = buildEngine({ clock: input.clock.filter((row) => row.device !== 'p1') });
  const { chains } = topologyBundle(engine.store.snapshot());
  assert.ok(!chains.some((chain) => chain.probe === 'p1'));
  assert.ok(chains.some((chain) => chain.probe === 'p2'));
});

test('基准场景：B32 独立可放行，B31 因参考切换缺口等待探头证据', () => {
  const state = buildEngine().compute();
  const b31 = state.batches.batches.find((item) => item.batch === 'B31');
  const b32 = state.batches.batches.find((item) => item.batch === 'B32');
  assert.equal(b32.decision, 'releasable');
  assert.equal(b31.decision, 'waiting');
  assert.equal(b31.waitFor, 'probe');
  const mix = b31.rooms.find((room) => room.room === 'mix');
  assert.ok(mix.rules[0].sections.some((section) => section.status === 'gap'));
  assert.ok(mix.rules[0].sections.some((section) => section.status === 'proved'));
});

test('门禁修订替代边界时刻，原条目作为历史依据保留，暴露窗保守展开', () => {
  const state = buildEngine().compute();
  // m1 被 m1a 替代：进入时刻 118 -> 104（offset ±1 => [103,105]）
  const enter = state.batches.batches
    .find((item) => item.batch === 'B31').rooms[0].enterMovement;
  assert.equal(enter.tick, 104);
  assert.equal(enter.originalTick, 118);
  assert.equal(enter.supersession.revisionId, 'm1a');
  // 历史仍可查到原 movement
  const history = state.snapshot.movements;
  assert.ok(history.some((movement) => movement.id === 'm1'));
});

test('门禁无独立校时时，托盘测量时标不可与探头比较，等待门禁资料', () => {
  const engine = buildEngine({ clock: input.clock.filter((row) => row.device !== 'door') });
  const state = engine.compute();
  assert.equal(state.batches.doorSynced, false);
  assert.ok(state.batches.batches.every((batch) => batch.decision === 'waiting'));
  const pallet = state.pallets.pallets[0];
  assert.equal(pallet.proof.status, 'waiting-door');
});

test('缺少离开记录时等待停留证据，且不影响同路另一批次的独立办理', () => {
  const engine = buildEngine({
    movements: input.movements.filter((movement) => movement.id !== 'm2'),
    revisions: [],
  });
  const state = engine.compute();
  const b31 = state.batches.batches.find((item) => item.batch === 'B31');
  const b32 = state.batches.batches.find((item) => item.batch === 'B32');
  assert.equal(b31.waitFor, 'dwell');
  assert.equal(b32.decision, 'releasable');
});

test('巡检修验只排除其证明得了的区段：接错参考的 p3 观察被排除，转发件不算独立支持', () => {
  const state = buildEngine().compute();
  const excluded = state.topology.excludedSurveys;
  assert.ok(excluded.some((item) => item.id === 'b3'));
  assert.ok(excluded.some((item) => item.id === 'b4'));
  // p4 转发自 p3，归并后只有一个独立来源
  const surveys = state.topology.surveys;
  const at122 = surveys.filter((item) => item.tick === 122 || item.tick === 123);
  const sources = new Set(at122.map((item) => item.source));
  assert.ok(sources.has('p3'));
  assert.ok(!sources.has('p4'));
});

test('两路独立巡检超误差范围时产生冲突，窗口内不得挑选有利路线', () => {
  const engine = buildEngine({
    surveyWire: [
      { probe: 'p3', id: 's1', plus: 'mix', minus: 'buffer', tick: 120, readingPa: 9, errorPa: 0.3 },
      { probe: 'p5', id: 's2', plus: 'mix', minus: 'buffer', tick: 120, readingPa: 6, errorPa: 0.3 },
    ],
    benchChecks: [],
  });
  const state = engine.compute();
  // p3↔p5 巡检路线冲突，以及 p1 直达链与 p5 的冲突，窗口相同、来源互不相同
  const conflictWindows = new Set(state.topology.conflicts.map((c) => `${c.window.lo}-${c.window.hi}`));
  assert.equal(conflictWindows.size, 1);
  const pairs = state.topology.conflicts.map((c) => c.sources.join('|')).sort();
  assert.deepEqual(pairs, ['p1:b|p5', 'p3|p5']);
});

test('便携仪校验排除接错参考后冲突解除，且只影响该校验覆盖的区段', () => {
  const engine = buildEngine({
    surveyWire: [
      { probe: 'p3', id: 's1', plus: 'mix', minus: 'buffer', tick: 120, readingPa: 9, errorPa: 0.3 },
      { probe: 'p5', id: 's2', plus: 'mix', minus: 'buffer', tick: 120, readingPa: 6, errorPa: 0.3 },
      { probe: 'p3', id: 's3', plus: 'mix', minus: 'buffer', tick: 130, readingPa: 9, errorPa: 0.3 },
      { probe: 'p5', id: 's4', plus: 'mix', minus: 'buffer', tick: 130, readingPa: 6, errorPa: 0.3 },
    ],
    benchChecks: [
      { id: 'bench-x', probe: 'p5', interval: [119, 125], knownPort: 'hall', reportedPort: 'buffer' },
    ],
  });
  const state = engine.compute();
  // 120 的冲突随 p5 被排除而解除；130 不在校验时段，巡检与探头链冲突保留
  const remaining = state.topology.conflicts;
  assert.ok(remaining.length >= 1);
  assert.ok(remaining.every((conflict) => conflict.window.lo === 130));
});

test('分托盘得到不同办理结果：已封存且路线有证可先转，未封存等待', () => {
  // 构造全程有证的批次：进入/离开均落在 p1:b 覆盖内
  const engine = buildEngine({
    movements: [
      { id: 'm1', batch: 'B31', room: 'mix', kind: 'in', tick: 115 },
      { id: 'm2', batch: 'B31', room: 'mix', kind: 'out', tick: 128 },
    ],
    revisions: [],
  });
  const state = engine.compute();
  assert.equal(state.batches.batches[0].decision, 'releasable');
  const pa = state.pallets.pallets.find((item) => item.pallet === 'pa'); // 有封签 v-1
  const pb = state.pallets.pallets.find((item) => item.pallet === 'pb'); // 无封签
  assert.equal(pa.decision, 'transferable');
  assert.equal(pb.decision, 'waiting');
  assert.equal(pb.proof.status, 'waiting-seal');
  const receipt = state.pallets.receipts[0];
  assert.deepEqual(receipt.isolatable, ['pb']);
  assert.deepEqual(receipt.pallets.map((member) => [member.pallet, member.decision]),
    [['pa', 'transferable'], ['pb', 'waiting']]);
  assert.ok(receipt.basis.pallets.includes('pa') && receipt.basis.pallets.includes('pb'));
});

test('实测不合格区间不能被后续补交改变；复核给出 rejected-noncompliant', () => {
  // 把 mix-buffer 读数改成低于 8Pa
  const engine = buildEngine({
    readings: input.readings.map((reading) =>
      reading.probe === 'p1' && reading.tick >= 114
        ? { ...reading, value: 5, unit: 'Pa' }
        : reading),
  });
  const review = engine.review('p31');
  assert.equal(review.outcome, 'rejected-noncompliant');
  // 补交一条新读数不会推翻已发生的不合格事实
  engine.store.ingest('readings', { probe: 'p1', tick: 116, value: 12, unit: 'Pa', steady: true });
  const again = engine.review('p31-r');
  assert.equal(again.outcome, 'rejected-noncompliant');
});
