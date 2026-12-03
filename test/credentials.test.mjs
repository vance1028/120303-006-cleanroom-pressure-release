import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { Store, STREAMS } from '../src/lib/store.mjs';
import { QualityEngine } from '../src/lib/engine.mjs';

const file = new URL('../inputs.json', import.meta.url);
const input = JSON.parse(await readFile(file, 'utf8'));

function buildEngine(overrides = {}) {
  const data = structuredClone(input);
  Object.assign(data, overrides);
  const store = new Store(data.layout);
  for (const stream of STREAMS) {
    for (const record of data[stream] ?? []) store.ingest(stream, record);
  }
  return new QualityEngine(store);
}

// 全程有证的基线：B31 的进出都落在 p1:b 稳态覆盖内
const cleanOverrides = {
  movements: [
    { id: 'm1', batch: 'B31', room: 'mix', kind: 'in', tick: 115 },
    { id: 'm2', batch: 'B31', room: 'mix', kind: 'out', tick: 128 },
  ],
  revisions: [],
};

test('已发凭据可复核签发时固化的环境与暴露关系', () => {
  const engine = buildEngine(cleanOverrides);
  engine.refresh(150);
  const credential = engine.registry.issue({
    id: 'C-1', scope: 'batch', batch: 'B31', permitId: 'p31',
    basis: engine.basisFor('batch', 'B31'), issuedAt: 150,
  });
  assert.equal(credential.state, 'issued');
  assert.ok(credential.basisSnapshot.batchEvaluation);
  assert.deepEqual(
    credential.basisSnapshot.chains.map((chain) => chain.key).sort(),
    ['p1:a', 'p1:b', 'p2:c']);
});

test('补交证据扩大影响后凭据转为 affected 并暂停转交；另一批次不受牵连', () => {
  const engine = buildEngine(cleanOverrides);
  engine.refresh(150);
  engine.registry.issue({
    id: 'C-31', scope: 'batch', batch: 'B31',
    basis: engine.basisFor('batch', 'B31'), issuedAt: 150,
  });
  engine.registry.issue({
    id: 'C-32', scope: 'batch', batch: 'B32',
    basis: engine.basisFor('batch', 'B32'), issuedAt: 151,
  });

  // 补交：门禁修订把 B31 进入边界前移到参考切换缺口内（tick 104）
  engine.store.ingest('revisions', { id: 'm1a', replaces: 'm1', tick: 104 });
  engine.refresh(160);

  const c31 = engine.registry.get('C-31');
  const c32 = engine.registry.get('C-32');
  assert.equal(c31.state, 'affected');
  assert.equal(c31.impacts.at(-1).state, 'affected');
  assert.equal(c32.state, 'issued'); // 独立区间不受影响
  assert.equal(c32.impacts.at(-1).state, 'clear');
});

test('影响消除后不自动恢复，质量员确认有效；确认前阻止 confirm', () => {
  const engine = buildEngine(cleanOverrides);
  engine.refresh(150);
  engine.registry.issue({
    id: 'C-31', scope: 'batch', batch: 'B31',
    basis: engine.basisFor('batch', 'B31'), issuedAt: 150,
  });
  engine.store.ingest('revisions', { id: 'm1a', replaces: 'm1', tick: 104 });
  engine.refresh(160);
  assert.equal(engine.registry.get('C-31').state, 'affected');

  // 影响仍在时 confirm 被拒绝
  assert.throws(() => engine.registry.confirm('C-31', 165), /影响尚未消除/);

  // 补交覆盖缺口的新探头证据：新探头 p5 直接测 mix-buffer，覆盖整个切换缺口，读数 10Pa。
  // 巡检同时提交便携仪校验结论：p1 的 hall 参考接口在该时段接错，修正后的参考读数
  // 使减法路线 (mix-hall) - (buffer-hall) = 17 - 7 = 10 与 p5 一致，交叉冲突解除。
  engine.store.ingest('segments',
    { probe: 'p5', id: 'd', plus: 'mix', minus: 'buffer', ticks: [100, 114] });
  engine.store.ingest('sampling', { probe: 'p5', maxTrustedGap: 10 });
  engine.store.ingest('clock', { device: 'p5', offset: [-1, 1] });
  for (const tick of [101, 104, 107, 112]) {
    engine.store.ingest('readings',
      { probe: 'p5', tick, value: 10, unit: 'Pa', steady: true });
  }
  // 修正后的 p1:a 参考读数（同身份新版本，旧值保留历史）：17 - 7 = 10，与 p5 一致
  for (const tick of [100, 109]) {
    engine.store.ingest('readings',
      { probe: 'p1', tick, value: 0.017, unit: 'kPa', steady: true });
  }
  engine.refresh(170);
  // 状态不自动恢复
  assert.equal(engine.registry.get('C-31').state, 'affected');
  assert.equal(engine.registry.get('C-31').impacts.at(-1).state, 'clear');

  const confirmed = engine.registry.confirm('C-31', 172);
  assert.equal(confirmed.state, 'confirmed');
  assert.ok(confirmed.history.some((event) => event.action === 'impact-detected'));
  assert.ok(confirmed.history.some((event) => event.action === 'confirmed'));
});

test('质量员可重新签发凭据，新凭据指向原凭据且原凭据留痕', () => {
  const engine = buildEngine(cleanOverrides);
  engine.refresh(150);
  engine.registry.issue({
    id: 'C-31', scope: 'batch', batch: 'B31',
    basis: engine.basisFor('batch', 'B31'), issuedAt: 150,
  });
  engine.store.ingest('revisions', { id: 'm1a', replaces: 'm1', tick: 104 });
  engine.refresh(160);
  assert.equal(engine.registry.get('C-31').state, 'affected');

  const fresh = engine.registry.reissue({
    newId: 'C-31-v2', oldId: 'C-31',
    basis: engine.basisFor('batch', 'B31'), atTick: 180,
  });
  assert.equal(fresh.supersedes, 'C-31');
  assert.equal(engine.registry.get('C-31').state, 'reissued');
  assert.equal(engine.registry.get('C-31').supersededBy, 'C-31-v2');
  // 原凭据仍可查到签发依据与影响历史
  assert.ok(engine.registry.get('C-31').basisSnapshot);
});

test('合批接收后只隔离受影响托盘，并可分别办理追认', () => {
  const engine = buildEngine(cleanOverrides);
  engine.refresh(150);
  // pa 已封存且有证，先签发托盘凭据
  const paCred = engine.registry.issue({
    id: 'C-pa', scope: 'pallet', batch: 'B31', pallets: ['pa'],
    basis: engine.basisFor('pallet', 'pa'), issuedAt: 152,
  });
  assert.equal(paCred.state, 'issued');

  // 后续证据表明 pa 的封存前区间受到影响
  engine.store.ingest('revisions', { id: 'm1a', replaces: 'm1', tick: 104 });
  engine.refresh(160);
  const affected = engine.registry.get('C-pa');
  assert.equal(affected.state, 'affected');
  assert.deepEqual(
    affected.impacts.at(-1).pallets.find((item) => item.pallet === 'pa').state,
    'affected');

  // 追认只能针对凭据范围内的托盘，越界被拒绝
  assert.throws(
    () => engine.registry.ratify('C-pa', 165, { pallets: ['pb'] }),
    /不在凭据范围内/);

  // 现场重新测量核对封签后，对已发生的 pa 接收追认
  const ratified = engine.registry.ratify('C-pa', 168, {
    pallets: ['pa'], note: '封签 v-1 核对一致，重新测量合格',
  });
  assert.equal(ratified.state, 'ratified');
  assert.deepEqual(ratified.ratifiedPallets, ['pa']);
});

test('复核申请在等待场景给出明确等待对象，合格批次才放行', () => {
  const engine = buildEngine();
  const p32 = engine.review('p32');
  assert.equal(p32.outcome, 'approved');
  const p31 = engine.review('p31');
  assert.equal(p31.outcome, 'waiting');
  assert.equal(p31.detail.waitFor, 'probe');
  // 同一申请的复核（recheck）走相同业务流程
  const recheck = engine.review('p31-r');
  assert.equal(recheck.outcome, 'waiting');
  assert.equal(recheck.kind, 'recheck');
});
