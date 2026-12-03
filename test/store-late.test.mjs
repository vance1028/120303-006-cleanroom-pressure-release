import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { Store, STREAMS } from '../src/lib/store.mjs';
import { QualityEngine } from '../src/lib/engine.mjs';

const file = new URL('../inputs.json', import.meta.url);
const input = JSON.parse(await readFile(file, 'utf8'));

function freshStore() {
  const store = new Store(input.layout);
  for (const stream of STREAMS) {
    for (const record of input[stream] ?? []) store.ingest(stream, record);
  }
  return store;
}

test('同一设备的迟到数据仍有证据价值：后到的稳态读数补齐链覆盖', () => {
  const store = freshStore();
  const engine = new QualityEngine(store);
  const before = engine.compute();
  const b32Before = before.batches.batches.find((item) => item.batch === 'B32');
  assert.equal(b32Before.decision, 'releasable');

  // 模拟一条更晚才送达的历史读数（tick 落在已处理区间内）
  store.ingest('readings', { probe: 'p2', tick: 106, value: 7, unit: 'Pa', steady: true });
  const after = new QualityEngine(store).compute();
  const p2 = after.topology.chains.find((chain) => chain.key === 'p2:c');
  assert.ok(p2.samples.some((sample) => sample.tick === 106));
  // 迟到件不破坏既有结论
  assert.equal(
    after.batches.batches.find((item) => item.batch === 'B32').decision,
    'releasable');
});

test('重复来件幂等，同一身份的新版本保留全部历史', () => {
  const store = freshStore();
  const before = store.envelopes('readings').length;
  store.ingest('readings', input.readings[0]); // 完全相同的来件
  assert.equal(store.envelopes('readings').length, before); // 无新增信封
  // 同身份新内容：保留两版，当前可见为最新
  store.ingest('readings', { ...input.readings[0], steady: false });
  const history = store.history('readings')
    .filter((item) => item.record.probe === input.readings[0].probe &&
      item.record.tick === input.readings[0].tick);
  assert.equal(history.length, 2);
  assert.equal(store.rows('readings').find((row) =>
    row.probe === input.readings[0].probe && row.tick === input.readings[0].tick).steady, false);
});

test('同一 movement 的多次修订以最新为准，且保留修订链', () => {
  const store = freshStore();
  const engine = new QualityEngine(store);
  // 初始 m1a 把 m1 改到 104
  let state = engine.compute();
  let enter = state.batches.batches
    .find((item) => item.batch === 'B31').rooms[0].enterMovement;
  assert.equal(enter.tick, 104);
  assert.equal(enter.supersession.revisionId, 'm1a');

  // 再次修订改到 106
  store.ingest('revisions', { id: 'm1z', replaces: 'm1', tick: 106 });
  state = new QualityEngine(store).compute();
  enter = state.batches.batches
    .find((item) => item.batch === 'B31').rooms[0].enterMovement;
  assert.equal(enter.tick, 106);
  assert.equal(enter.supersession.revisionId, 'm1z');
  assert.equal(enter.supersession.supersedesRevision, 'm1a');
  // 原 movement 与两次修订都仍在只追加历史中
  assert.ok(store.rows('movements').some((movement) => movement.id === 'm1'));
  assert.deepEqual(store.rows('revisions').map((revision) => revision.id).sort(),
    ['m1a', 'm1z']);
});

test('未知数据流与非对象来件被拒绝', () => {
  const store = new Store(input.layout);
  assert.throws(() => store.ingest('toString', {}), /未公布/);
  assert.throws(() => store.ingest('readings', null), /来件须为对象/);
  assert.throws(() => store.ingest('readings', [1, 2]), /来件须为对象/);
});

test('存储的接入顺序与到达序号可追溯', () => {
  const store = freshStore();
  const log = store.log;
  assert.ok(log.length > 0);
  assert.equal(new Set(log.map((entry) => entry.arrival)).size, log.length);
  assert.ok(log.every((entry, index) => index === 0 || entry.arrival > log[index - 1].arrival));
});
