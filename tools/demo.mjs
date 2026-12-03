// 端到端联调演示：启动本机 HTTP 服务与多个 TCP 设备替身，走完整业务流程。
// 用法：node tools/demo.mjs
// 流程：开班 → 分别接入探头/门禁/终端 → 复核（等待/放行）→ 凭据 → 补交证据扩大影响
//       → 暂停转交 → 补证 → 确认/重签 → 分托盘隔离与追认。

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/lib/app.mjs';
import { readFile } from 'node:fs/promises';

const here = new URL('.', import.meta.url);
const dataPath = fileURLToPath(new URL('../inputs.json', here));
const peerPath = fileURLToPath(new URL('./fixture-peer.mjs', here));
const input = JSON.parse(await readFile(dataPath, 'utf8'));

const log = (title, body) => {
  console.log(`\n=== ${title} ===`);
  if (body !== undefined) console.log(JSON.stringify(body, null, 1));
};

async function startFixture(label) {
  const child = spawn(process.execPath, [peerPath, dataPath],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  const stdout = createInterface({ input: child.stdout });
  const first = JSON.parse((await once(stdout, 'line'))[0]);
  console.log(`设备替身 ${label} 已监听 127.0.0.1:${first.port}`);
  return { port: first.port, child };
}

async function main() {
  const fixtures = {
    probe: await startFixture('探头'),
    door: await startFixture('门禁'),
    terminal: await startFixture('批次终端'),
  };

  const app = createApp({ layout: input.layout });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (path, body) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return response.json();
  };
  const get = async (path) => (await fetch(base + path)).json();

  // 1. 值班员开班
  log('值班员开班', await call('/shift/open', { operator: 'duty-li', at: 90 }));

  // 2. 分别接驳三个设备进程（不同终端、不同端口）
  for (const [name, peer] of Object.entries(fixtures)) {
    await call('/peers/connect', { name: `${name}-peer`, port: peer.port });
  }
  // 探头流、门禁流、终端流分别拉取
  for (const [name, stream] of [
    ['probe-peer', 'readings'], ['probe-peer', 'segments'], ['probe-peer', 'clock'],
    ['probe-peer', 'sampling'], ['probe-peer', 'surveyWire'], ['probe-peer', 'benchChecks'],
    ['door-peer', 'movements'], ['door-peer', 'revisions'],
    ['terminal-peer', 'palletWire'], ['terminal-peer', 'permitRequests'],
  ]) {
    await call('/peers/drain', { name, stream, all: true });
  }
  const state = await get('/state');
  log('接入后的判定', {
    doorSynced: state.doorSynced,
    稳态证据链: state.topology.chains.map((chain) => ({
      链: chain.key, 路线: `${chain.plus}-${chain.minus}`,
      公共时标覆盖: chain.coverage, 最低值Pa: chain.minValuePa, 样本数: chain.samples,
    })),
    被人工校验排除的观察: state.topology.excludedSurveys,
    批次: state.batches.map((batch) => ({
      批次: batch.batch, 结论: batch.decision, 等待: batch.waitFor,
    })),
  });

  // 3. 质量员复核两个批次
  log('复核 B32（独立区间，可放行）', await call('/reviews', { permitId: 'p32' }));
  log('复核 B31（参考切换缺口，等待探头证据）', await call('/reviews', { permitId: 'p31' }));

  // 4. 合格批次签发凭据（下游可调 GET /credentials/C-B32 复核固化依据）
  const credential = await call('/credentials/issue',
    { id: 'C-B32', scope: 'batch', ref: 'B32', permitId: 'p32', at: 151 });
  log('签发 B32 放行凭据（依据已固化）', {
    id: credential.credential.id,
    state: credential.credential.state,
    currentImpact: credential.credential.currentImpact,
  });

  // 5. 分托盘：先转封存且有证的托盘
  log('合批接收 receive-3 的分托盘办理', await call('/handoffs', { receipt: 'receive-3' }));

  // 6. 构造全程有证的 B31 后签发托盘凭据，再演示补交证据扩大影响。
  // 现场重新核对门禁：以新修订把进入边界更正回 115（原 m1a 修订与原 movement 均留痕）。
  for (const record of [
    { id: 'm1', batch: 'B31', room: 'mix', kind: 'in', tick: 115 },
    { id: 'm2', batch: 'B31', room: 'mix', kind: 'out', tick: 128 },
  ]) {
    await call('/ingest', { stream: 'movements', record });
  }
  await call('/ingest', { stream: 'revisions',
    record: { id: 'm1b', replaces: 'm1', tick: 115 } });
  const paIssue = await call('/credentials/issue',
    { id: 'C-pa', scope: 'pallet', ref: 'pa', at: 152 });
  log('托盘 pa 凭据签发', paIssue.credential?.state ?? paIssue);

  // 巡检补交：新的门禁边界修订把进入时刻前移到参考切换缺口内（影响扩大）
  await call('/ingest', { stream: 'revisions',
    record: { id: 'm1c', replaces: 'm1', tick: 104 } });
  log('巡检补交门禁边界修订后，凭据影响状态',
    (await get('/credentials/C-pa')).credential.currentImpact);

  // 7. 影响未消除时确认被拒
  log('影响未消除，确认被拒', await call('/credentials/C-pa/confirm', { at: 165 }));

  // 8. 补交新探头证据补齐缺口，并提交便携仪校验后的参考修正使两路交叉一致
  await call('/ingest', { stream: 'segments',
    record: { probe: 'p5', id: 'd', plus: 'mix', minus: 'buffer', ticks: [100, 114] } });
  await call('/ingest', { stream: 'sampling', record: { probe: 'p5', maxTrustedGap: 10 } });
  await call('/ingest', { stream: 'clock', record: { device: 'p5', offset: [-1, 1] } });
  for (const tick of [101, 104, 107, 112]) {
    await call('/ingest', { stream: 'readings',
      record: { probe: 'p5', tick, value: 10, unit: 'Pa', steady: true } });
  }
  // 修正后的 p1:a 参考读数（新版本保留历史）：17 - 7 = 10，与 p5 一致，冲突解除
  for (const tick of [100, 109]) {
    await call('/ingest', { stream: 'readings',
      record: { probe: 'p1', tick, value: 0.017, unit: 'kPa', steady: true } });
  }
  const confirmResult = await call('/credentials/C-pa/confirm', { at: 172 });
  log('补证后质量员确认 pa 凭据有效', confirmResult.credential?.state ?? confirmResult);

  // 8b. 参考修正涉及共享参考点，B32 凭据被精确标记为待复核（影响已消除但不自动恢复）。
  // 质量员看到原凭据与当前影响状态后，单独确认其继续有效。
  const b32Before = (await get('/credentials/C-B32')).credential;
  log('共享参考修正后 B32 凭据的当前影响（独立区间，待人工确认）', {
    state: b32Before.state,
    currentImpact: b32Before.currentImpact,
  });
  const b32Confirm = await call('/credentials/C-B32/confirm', { at: 173 });
  log('质量员确认 B32 凭据继续有效', b32Confirm.credential?.state ?? b32Confirm);

  // 9. 对已发生接收追认
  const ratifyResult = await call('/credentials/C-pa/ratify',
    { at: 176, pallets: ['pa'], note: '封签 v-1 核对一致，重新测量合格' });
  log('核对封签后追认 pa 的已发生接收', ratifyResult.credential?.state ?? ratifyResult);

  // 10. 凭据全量视图：原凭据、影响历史与当前状态
  log('全部凭据与状态', (await get('/credentials')).credentials.map((item) => ({
    id: item.id, state: item.state, supersedes: item.supersedes,
    supersededBy: item.supersededBy, 历史: item.history.map((event) => event.action),
  })));

  for (const peer of Object.values(fixtures)) {
    peer.child.kill();
    await once(peer.child, 'exit').catch(() => {});
  }
  await new Promise((resolve) => app.server.close(resolve));
  console.log('\n演示结束。');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
