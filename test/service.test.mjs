import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/lib/app.mjs';

const peerPath = fileURLToPath(new URL('../tools/fixture-peer.mjs', import.meta.url));
const dataPath = fileURLToPath(new URL('../inputs.json', import.meta.url));
const input = JSON.parse(await readFile(dataPath, 'utf8'));

async function startService() {
  const app = createApp({ layout: input.layout });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (path, body) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const get = async (path) => {
    const response = await fetch(base + path);
    return { status: response.status, body: await response.json() };
  };
  return {
    base, call, get,
    stop: () => new Promise((resolve, reject) =>
      app.server.close((error) => error ? reject(error) : resolve())),
  };
}

async function startFixture() {
  const child = spawn(process.execPath, [peerPath, dataPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  const stdout = createInterface({ input: child.stdout });
  const first = JSON.parse((await once(stdout, 'line'))[0]);
  return {
    port: first.port,
    stop: async () => {
      child.kill();
      await once(child, 'exit');
    },
  };
}

test('未开班拒绝接入；开班后 HTTP 来件驱动复核与放行', async (t) => {
  const service = await startService();
  t.after(service.stop);

  const before = await service.call('/ingest', { stream: 'readings', record: input.readings[0] });
  assert.equal(before.status, 409);
  assert.equal(before.body.code, 'shift-closed');

  const opened = await service.call('/shift/open', { operator: 'duty-zhang', at: 90 });
  assert.equal(opened.status, 200);
  assert.ok(opened.body.ingestStreams.includes('readings'));

  // 逐条来件，模拟不同设备按各自时序送达
  for (const stream of ['clock', 'segments', 'sampling', 'readings', 'movements',
    'revisions', 'surveyWire', 'benchChecks', 'palletWire', 'permitRequests']) {
    for (const record of input[stream] ?? []) {
      const result = await service.call('/ingest', { stream, record });
      assert.equal(result.status, 202);
    }
  }

  const state = await service.get('/state');
  const b32 = state.body.batches.find((item) => item.batch === 'B32');
  const b31 = state.body.batches.find((item) => item.batch === 'B31');
  assert.equal(b32.decision, 'releasable');
  assert.equal(b31.decision, 'waiting');

  const review32 = await service.call('/reviews', { permitId: 'p32' });
  assert.equal(review32.body.outcome, 'approved');
  const review31 = await service.call('/reviews', { permitId: 'p31' });
  assert.equal(review31.body.outcome, 'waiting');
  assert.equal(review31.body.detail.waitFor, 'probe');

  // 未达放行条件的批次不能签发凭据
  const blocked = await service.call('/credentials/issue',
    { id: 'C-B31', scope: 'batch', ref: 'B31', at: 150 });
  assert.equal(blocked.status, 409);

  // 合格批次签发凭据，下游可复核固化依据
  const issued = await service.call('/credentials/issue',
    { id: 'C-B32', scope: 'batch', ref: 'B32', permitId: 'p32', at: 151 });
  assert.equal(issued.status, 201);
  const detail = await service.get('/credentials/C-B32');
  assert.ok(detail.body.credential.basisSnapshot.batchEvaluation);
  assert.equal(detail.body.credential.state, 'issued');
});

test('通过 TCP 分别接入设备替身：分页拉取、重连续读与命令收讫', async (t) => {
  const fixture = await startFixture();
  t.after(fixture.stop);
  const service = await startService();
  t.after(service.stop);
  await service.call('/shift/open', { at: 0 });

  const connect = await service.call('/peers/connect',
    { name: 'probe-peer', port: fixture.port });
  assert.equal(connect.status, 200);

  // 分页拉取 readings，每页 3 条
  const first = await service.call('/peers/drain',
    { name: 'probe-peer', stream: 'readings', limit: 3, offset: 0 });
  assert.equal(first.body.drained, 3);
  // 从偏移继续（重连续读，偏移只是传输位置）
  const rest = await service.call('/peers/drain',
    { name: 'probe-peer', stream: 'readings', limit: 100, offset: 3 });
  assert.equal(rest.body.drained, input.readings.length - 3);

  // 未知设备拒绝
  const unknown = await service.call('/peers/drain', { name: 'nope', stream: 'readings' });
  assert.equal(unknown.status, 404);

  // 命令只拿到 transport-ack，提示业务结果以现场来件为准
  const command = await service.call('/peers/command',
    { name: 'probe-peer', id: 'cmd-1', data: { kind: 'sample' } });
  assert.equal(command.status, 200);
  assert.equal(command.body.transportAck.kind, 'transport-ack');
  assert.match(command.body.note, /字节/);
});

test('多设备分别接入：探头、门禁、终端指向不同替身进程', async (t) => {
  const fixtures = [];
  for (const name of ['probe', 'door', 'terminal']) {
    const fixture = await startFixture();
    fixtures.push(fixture);
    t.after(fixture.stop);
  }
  const service = await startService();
  t.after(service.stop);
  await service.call('/shift/open', { at: 0 });

  const names = ['probe-peer', 'door-peer', 'terminal-peer'];
  for (let i = 0; i < names.length; i += 1) {
    const result = await service.call('/peers/connect', { name: names[i], port: fixtures[i].port });
    assert.equal(result.status, 200);
  }
  const state = await service.get('/state');
  assert.deepEqual(state.body.shift.peers.sort(), names.sort());

  await service.call('/peers/drain', { name: 'probe-peer', stream: 'readings', all: true });
  await service.call('/peers/drain', { name: 'door-peer', stream: 'movements', all: true });
  await service.call('/peers/drain', { name: 'terminal-peer', stream: 'palletWire', all: true });
  const after = await service.get('/state');
  assert.equal(after.body.batches.length, 2);
  assert.equal(after.body.pallets.length, 2);
});

test('凭据影响传播、确认与合批隔离的完整办理链路', async (t) => {
  const service = await startService();
  t.after(service.stop);
  await service.call('/shift/open', { at: 0 });
  const cleanMovements = [
    { id: 'm1', batch: 'B31', room: 'mix', kind: 'in', tick: 115 },
    { id: 'm2', batch: 'B31', room: 'mix', kind: 'out', tick: 128 },
    ...input.movements.filter((movement) => movement.batch === 'B32'),
  ];
  for (const stream of ['clock', 'segments', 'sampling', 'readings', 'surveyWire',
    'benchChecks', 'palletWire', 'permitRequests']) {
    for (const record of input[stream] ?? []) {
      await service.call('/ingest', { stream, record });
    }
  }
  for (const record of cleanMovements) {
    await service.call('/ingest', { stream: 'movements', record });
  }

  // pa 已封存且路线有证，先转；pb 未封存隔离；合批依据保留
  const handoff = await service.call('/handoffs', { receipt: 'receive-3' });
  assert.deepEqual(handoff.body.transferNow, ['pa']);
  assert.deepEqual(handoff.body.isolate, ['pb']);
  assert.deepEqual(handoff.body.basis.pallets, ['pa', 'pb']);

  const issued = await service.call('/credentials/issue',
    { id: 'C-pa', scope: 'pallet', ref: 'pa', at: 152 });
  assert.equal(issued.status, 201);

  // 补交门禁修订，影响扩大到 pa 的封存前区间
  await service.call('/ingest', { stream: 'revisions', record: { id: 'm1a', replaces: 'm1', tick: 104 } });
  const impacted = await service.get('/credentials/C-pa');
  assert.equal(impacted.body.credential.state, 'affected');

  // 影响未消除不能确认
  const refused = await service.call('/credentials/C-pa/confirm', { at: 165 });
  assert.equal(refused.status, 409);

  // 补交探头证据补齐缺口，并提交与减法路线一致的参考修正使交叉冲突解除
  await service.call('/ingest', { stream: 'segments',
    record: { probe: 'p5', id: 'd', plus: 'mix', minus: 'buffer', ticks: [100, 114] } });
  await service.call('/ingest', { stream: 'sampling', record: { probe: 'p5', maxTrustedGap: 10 } });
  await service.call('/ingest', { stream: 'clock', record: { device: 'p5', offset: [-1, 1] } });
  for (const tick of [101, 104, 107, 112]) {
    await service.call('/ingest', { stream: 'readings',
      record: { probe: 'p5', tick, value: 10, unit: 'Pa', steady: true } });
  }
  // 修正后的 p1:a 参考读数（新版本保留历史）：17 - 7 = 10，与 p5 一致
  for (const tick of [100, 109]) {
    await service.call('/ingest', { stream: 'readings',
      record: { probe: 'p1', tick, value: 0.017, unit: 'kPa', steady: true } });
  }
  const confirmed = await service.call('/credentials/C-pa/confirm', { at: 172 });
  assert.equal(confirmed.body.credential.state, 'confirmed');

  // 对已发生的 pa 接收追认，pb 不能混入
  const outOfScope = await service.call('/credentials/C-pa/ratify',
    { at: 175, pallets: ['pb'] });
  assert.equal(outOfScope.status, 409);
  const ratified = await service.call('/credentials/C-pa/ratify',
    { at: 176, pallets: ['pa'], note: '封签 v-1 核对一致' });
  assert.equal(ratified.body.credential.state, 'ratified');
});
