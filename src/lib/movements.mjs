// 门禁批次暴露与环境证明判定。
// 门禁控制器独立标记进入/离开；修订条目标注替代条目，原条目保留历史证据价值。
// 边界时刻在多个校时结果中时，证明区间须保守覆盖可能暴露。

import { hasSync, unionOf } from './clock.mjs';
import { evaluateRouteWindow } from './topology.mjs';

// 应用修订：revisions 以 replaces 指向原 movement，仅替代 tick，身份链完整保留。
// 同一原条目可被多次修订（只追加），以到达顺序中的最新修订为准，历史修订仍可追溯。
function effectiveMovements(snapshot) {
  const movements = snapshot.movements;
  const revisionById = new Map();
  for (const revision of snapshot.revisions) {
    const previous = revisionById.get(revision.replaces);
    revisionById.set(revision.replaces, previous
      ? { ...revision, supersedesRevision: previous.id }
      : revision);
  }
  return movements.map((movement) => {
    const revision = revisionById.get(movement.id);
    const supersession = revision
      ? { revisionId: revision.id, replacedTick: movement.tick, effectiveTick: revision.tick,
          supersedesRevision: revision.supersedesRevision ?? null }
      : null;
    return {
      ...movement,
      tick: revision ? revision.tick : movement.tick,
      originalTick: movement.tick,
      supersession,
      doorSynced: hasSync(snapshot.clock, 'door'),
    };
  });
}

// 同一批次同一房间的 in/out 按顺序配对，形成保守暴露窗。
function occupancyWindows(movements) {
  const windows = [];
  const open = new Map(); // key: batch|room -> in movement
  for (const movement of movements) {
    const key = `${movement.batch}|${movement.room}`;
    if (movement.kind === 'in') {
      if (open.has(key)) {
        const previous = open.get(key);
        windows.push({ batch: movement.batch, room: movement.room, enter: previous, exit: null,
          status: 'unpaired' });
      }
      open.set(key, movement);
    } else if (movement.kind === 'out') {
      const enter = open.get(key);
      if (!enter) {
        windows.push({ batch: movement.batch, room: movement.room, enter: null, exit: movement,
          status: 'unpaired' });
      } else {
        open.delete(key);
        windows.push({ batch: movement.batch, room: movement.room, enter, exit: movement,
          status: 'paired' });
      }
    }
  }
  for (const movement of open.values()) {
    windows.push({ batch: movement.batch, room: movement.room, enter: movement, exit: null,
      status: 'unpaired' });
  }
  return windows;
}

function exposureWindow(window, snapshot) {
  const offset = snapshot.clock.find((row) => row.device === 'door')?.offset ?? [0, 0];
  const enter = { lo: window.enter.tick + offset[0], hi: window.enter.tick + offset[1] };
  const exit = window.exit
    ? { lo: window.exit.tick + offset[0], hi: window.exit.tick + offset[1] }
    : null;
  return { enter, exit };
}

// 房间受哪些压差规则保护：房间作为受保护（plus）侧的规则。
function rulesForRoom(room, routes) {
  return routes.filter((route) => route.plus === room);
}

function summarizeRuleEvaluation(evaluation) {
  const counts = new Map();
  for (const section of evaluation.sections) {
    counts.set(section.status, (counts.get(section.status) ?? 0) + (section.hi - section.lo));
  }
  return {
    rule: evaluation.rule,
    conflictWindows: evaluation.conflictWindows,
    sections: evaluation.sections,
    unproved: evaluation.sections.filter((section) => section.status !== 'proved'),
    allProved: evaluation.sections.length > 0 &&
      evaluation.sections.every((section) => section.status === 'proved'),
  };
}

export function evaluateBatches(snapshot, topology) {
  const movements = effectiveMovements(snapshot);
  const windows = occupancyWindows(movements);
  const doorSynced = hasSync(snapshot.clock, 'door');

  const byBatch = new Map();
  for (const window of windows) {
    if (!byBatch.has(window.batch)) {
      byBatch.set(window.batch, { batch: window.batch, rooms: [], movementLinks: [] });
    }
    byBatch.get(window.batch).rooms.push(window);
  }

  const results = [];
  for (const [batchId, grouped] of byBatch) {
    const roomResults = [];
    const links = new Set();

    for (const window of grouped.rooms) {
      if (window.enter?.supersession) links.add(window.enter.supersession.revisionId);
      if (window.exit?.supersession) links.add(window.exit.supersession.revisionId);

      if (!doorSynced) {
        roomResults.push({
          room: window.room,
          status: 'waiting-door',
          waitFor: 'door',
          reason: '门禁设备尚无独立校时，边界时标不可与探头比较',
          window: null,
          rules: [],
        });
        continue;
      }
      if (window.status !== 'paired') {
        roomResults.push({
          room: window.room,
          status: 'waiting-dwell',
          waitFor: 'dwell',
          reason: window.enter
            ? '缺少离开记录，停留暴露窗未闭合'
            : '缺少进入记录，无法界定暴露起点',
          window: null,
          rules: [],
        });
        continue;
      }

      const exposure = exposureWindow(window, snapshot);
      const span = { lo: exposure.enter.lo, hi: (exposure.exit ?? exposure.enter).hi };
      const protecting = rulesForRoom(window.room, topology.routes);
      const ruleEvals = protecting.map((route) =>
        summarizeRuleEvaluation(evaluateRouteWindow(route, topology.conflicts, span)));

      const statuses = ruleEvals.flatMap((item) => item.unproved.map((s) => s.status));
      let status = 'proved';
      let waitFor = null;
      if (statuses.includes('conflict')) {
        status = 'waiting-probe';
        waitFor = 'probe';
      } else if (statuses.includes('noncompliant')) {
        status = 'noncompliant';
        waitFor = null;
      } else if (statuses.includes('gap')) {
        status = 'waiting-probe';
        waitFor = 'probe';
      } else if (!ruleEvals.length) {
        status = 'waiting-probe';
        waitFor = 'probe';
      }

      roomResults.push({
        room: window.room,
        status,
        waitFor,
        exposure,
        enterMovement: { id: window.enter.id, tick: window.enter.tick,
          originalTick: window.enter.originalTick, supersession: window.enter.supersession },
        exitMovement: { id: window.exit.id, tick: window.exit.tick,
          originalTick: window.exit.originalTick, supersession: window.exit.supersession },
        rules: ruleEvals,
      });
    }

    const statuses = roomResults.map((room) => room.status);
    let decision = 'releasable';
    let waitFor = null;
    if (statuses.includes('noncompliant')) {
      decision = 'held-noncompliant';
    } else if (statuses.includes('waiting-door')) {
      decision = 'waiting';
      waitFor = 'door';
    } else if (statuses.includes('waiting-dwell')) {
      decision = 'waiting';
      waitFor = 'dwell';
    } else if (statuses.includes('waiting-probe')) {
      decision = 'waiting';
      waitFor = 'probe';
    }

    results.push({
      batch: batchId,
      decision,
      waitFor,
      rooms: roomResults,
      evidenceLinks: [...links],
      exposureUnion: unionOf(roomResults.filter((room) => room.exposure)
        .map((room) => ({ lo: room.exposure.enter.lo, hi: room.exposure.exit.hi }))),
    });
  }

  return {
    doorSynced,
    movements: movements.map(({ originalTick, supersession, ...rest }) => ({
      ...rest, originalTick, supersession,
    })),
    batches: results.sort((a, b) => a.batch.localeCompare(b.batch)),
  };
}
