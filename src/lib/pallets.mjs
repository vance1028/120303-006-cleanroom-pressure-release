// 分托盘流转与下游接收。
// 未封存托盘经过的区间需要环境证明；封存后按实际封签确认去向。
// 合批接收的凭据在后续只影响一只托盘时，须能隔离该托盘并保留当时合批依据。

import { expandTick, hasSync } from './clock.mjs';

function eventsByPallet(snapshot) {
  const map = new Map();
  for (const event of snapshot.palletWire) {
    if (!event.pallet) continue;
    if (!map.has(event.pallet)) map.set(event.pallet, []);
    map.get(event.pallet).push(event);
  }
  return map;
}

// 判断某托盘在封存前的暴露是否完全有证：沿用所属批次的房间判定，封存时刻截断。
function proofBeforeSeal(pallet, seal, batchEvaluation, snapshot) {
  if (!batchEvaluation) {
    return { status: 'waiting-dwell', waitFor: 'dwell', reason: '缺少所属批次的门禁流转记录' };
  }
  if (batchEvaluation.decision === 'held-noncompliant') {
    return { status: 'noncompliant', waitFor: null,
      reason: '所属批次存在不合格压差区间，托盘不能放行' };
  }
  if (batchEvaluation.decision === 'waiting') {
    return {
      status: 'waiting',
      waitFor: batchEvaluation.waitFor,
      reason: `所属批次尚缺${batchEvaluation.waitFor === 'door' ? '门禁校时'
        : batchEvaluation.waitFor === 'dwell' ? '停留（门禁进出）' : '探头'}证据`,
    };
  }
  if (!seal) {
    return {
      status: 'waiting-seal',
      waitFor: 'dwell',
      reason: '托盘尚未封存，不能作为已封存托盘转交；在途区间仍需持续环境证明',
    };
  }
  const offset = snapshot.clock.find((row) => row.device === 'door')?.offset ?? [0, 0];
  const sealWindow = { lo: seal.tick + offset[0], hi: seal.tick + offset[1] };
  // 封存时刻之前的每个房间暴露段都必须有证明
  for (const room of batchEvaluation.rooms) {
    if (!room.exposure) continue;
    if (room.exposure.enter.lo > sealWindow.hi) continue; // 封存后才进入，与封存前无关
    if (room.status !== 'proved') {
      return { status: 'waiting', waitFor: room.waitFor ?? 'probe',
        reason: `房间 ${room.room} 的封存前区间未获证明` };
    }
  }
  return { status: 'proved', waitFor: null, reason: '封存前路线完全有证' };
}

export function evaluatePallets(snapshot, batchEngine, credentials = []) {
  const doorSynced = hasSync(snapshot.clock, 'door');
  const batchByBatch = new Map(batchEngine.batches.map((item) => [item.batch, item]));
  const grouped = eventsByPallet(snapshot);
  const handoffs = snapshot.palletWire.filter((event) => event.kind === 'handoff');

  const pallets = [];
  for (const [palletId, events] of grouped) {
    const enters = events.filter((event) => event.kind === 'palletEnter')
      .sort((a, b) => a.tick - b.tick);
    const seals = events.filter((event) => event.kind === 'seal')
      .sort((a, b) => a.tick - b.tick);
    const seal = seals.at(-1) ?? null;
    const firstEnter = enters[0] ?? null;
    const batch = firstEnter?.batch ?? null;
    const batchEvaluation = batch ? batchByBatch.get(batch) ?? null : null;

    const entryTime = firstEnter && doorSynced
      ? expandTick(snapshot.clock, 'door', firstEnter.tick)
      : null;

    const proof = !doorSynced
      ? { status: 'waiting-door', waitFor: 'door',
          reason: '门禁尚未独立校时，托盘测量时标不能与探头时标比较' }
      : !firstEnter
        ? { status: 'waiting-dwell', waitFor: 'dwell', reason: '缺少托盘进入记录' }
        : proofBeforeSeal(palletId, seal, batchEvaluation, snapshot);

    // 托盘关联到的放行凭据及其当前影响状态
    const linked = credentials.filter((credential) =>
      credential.pallets?.includes(palletId) || credential.batch === batch)
      .map((credential) => ({
        credentialId: credential.id,
        state: credential.state,
        impact: credential.impacts?.find((item) => item.pallet === palletId)?.state ?? null,
      }));

    let decision;
    if (proof.status === 'proved' && seal) decision = 'transferable';
    else if (proof.status === 'noncompliant') decision = 'blocked-noncompliant';
    else decision = 'waiting';

    pallets.push({
      pallet: palletId,
      batch,
      entry: firstEnter ? {
        eventId: firstEnter.id,
        tick: firstEnter.tick,
        time: entryTime,
        clockComparable: doorSynced,
      } : null,
      seal: seal ? { eventId: seal.id, seal: seal.seal, tick: seal.tick, time: entryTime &&
        expandTick(snapshot.clock, 'door', seal.tick) } : null,
      proof,
      decision,
      credentials: linked,
    });
  }

  const receipts = handoffs.map((handoff) => {
    const members = handoff.pallets.map((palletId) => {
      const pallet = pallets.find((item) => item.pallet === palletId);
      return {
        pallet: palletId,
        decision: pallet?.decision ?? 'unknown',
        seal: pallet?.seal?.seal ?? null,
        impact: pallet?.credentials.find((item) =>
          item.credentialId && item.impact && item.impact !== 'clear')?.impact ?? null,
      };
    });
    const blocked = members.filter((member) => member.decision !== 'transferable');
    return {
      receipt: handoff.receipt,
      eventId: handoff.id,
      tick: handoff.tick,
      pallets: members,
      // 合批依据：即使部分托盘后来被隔离，当时的共同接收记录完整保留
      basis: {
        eventId: handoff.id,
        pallets: [...handoff.pallets],
        atTick: handoff.tick,
      },
      isolatable: blocked.map((member) => member.pallet),
      fullyTransferable: blocked.length === 0,
    };
  });

  return {
    doorSynced,
    pallets: pallets.sort((a, b) => a.pallet.localeCompare(b.pallet)),
    receipts,
  };
}
