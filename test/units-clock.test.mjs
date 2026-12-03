import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toPa } from '../src/lib/units.mjs';
import { expandTick, hasSync, intersect, overlaps } from '../src/lib/clock.mjs';

test('Pa 与 kPa 严格区分，按单位换算到统一证据量纲', () => {
  assert.equal(toPa(9, 'Pa'), 9);
  assert.equal(toPa(0.014, 'kPa'), 14);
  assert.throws(() => toPa(1, 'hPa'), /不支持/);
  assert.throws(() => toPa(NaN, 'Pa'), /有限数值/);
});

test('校时偏移把本地时刻展开为公共时标区间；未校时设备返回 null', () => {
  const clock = [{ device: 'p1', offset: [-1, 1] }];
  assert.deepEqual(expandTick(clock, 'p1', 100), { lo: 99, hi: 101 });
  assert.equal(expandTick(clock, 'door', 100), null);
  assert.equal(hasSync(clock, 'p1'), true);
  assert.equal(hasSync(clock, 'door'), false);
});

test('区间交叠与交集判定', () => {
  assert.equal(overlaps({ lo: 1, hi: 3 }, { lo: 3, hi: 5 }), true);
  assert.equal(overlaps({ lo: 1, hi: 2 }, { lo: 3, hi: 5 }), false);
  assert.deepEqual(intersect({ lo: 1, hi: 4 }, { lo: 3, hi: 5 }), { lo: 3, hi: 4 });
  assert.equal(intersect({ lo: 1, hi: 2 }, { lo: 3, hi: 5 }), null);
});
