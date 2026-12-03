// 领域引擎门面：从只追加存储重算全部判定。任何迟到/补交数据到达后重新求值，
// 历史结论保留在凭据的固化快照中，当前结论用于新的办理与影响评估。

import { topologyBundle } from './topology.mjs';
import { evaluateBatches } from './movements.mjs';
import { evaluatePallets } from './pallets.mjs';
import { CredentialRegistry } from './credentials.mjs';

export class QualityEngine {
  #store;
  #registry;
  #reviews = new Map(); // permitId -> review record

  constructor(store, registry = new CredentialRegistry()) {
    this.#store = store;
    this.#registry = registry;
  }

  static fromConfig(layout) {
    const store = new Store(layout);
    return new QualityEngine(store);
  }

  get store() {
    return this.#store;
  }

  get registry() {
    return this.#registry;
  }

  compute() {
    const snapshot = this.#store.snapshot();
    const topology = topologyBundle(snapshot);
    const batchEngine = evaluateBatches(snapshot, topology);
    const palletEngine = evaluatePallets(snapshot, batchEngine, this.#registry.list());
    return { snapshot, topology, batches: batchEngine, pallets: palletEngine };
  }

  // 重算并把影响传播到已发凭据（由接入层在数据到达后调用）
  refresh(atTick) {
    const state = this.compute();
    this.#registry.recompute({
      batches: state.batches.batches,
      pallets: state.pallets.pallets,
    }, atTick);
    return state;
  }

  // 质量员办理复核/放行申请
  review(permitId, decisionBy) {
    const permit = this.#store.rows('permitRequests').find((row) => row.id === permitId);
    if (!permit) {
      const error = new Error(`放行申请不存在：${permitId}`);
      error.code = 'unknown-permit';
      throw error;
    }
    const state = this.refresh(permit.requestedAt);
    const batch = state.batches.batches.find((item) => item.batch === permit.batch);
    if (!batch) {
      return this.#recordReview(permit, 'waiting', {
        waitFor: 'dwell',
        reason: '尚无该批次的门禁流转记录',
      }, decisionBy);
    }

    if (batch.decision === 'releasable') {
      return this.#recordReview(permit, 'approved', {
        batch: batch.batch,
        decision: batch.decision,
        rooms: batch.rooms.map((room) => ({ room: room.room, status: room.status })),
      }, decisionBy);
    }
    if (batch.decision === 'held-noncompliant') {
      return this.#recordReview(permit, 'rejected-noncompliant', {
        waitFor: null,
        reason: '存在压差低于规则下限的区间，补交数据不能改变实测不合格事实',
        detail: batch.rooms,
      }, decisionBy);
    }
    return this.#recordReview(permit, 'waiting', {
      waitFor: batch.waitFor,
      reason: batch.waitFor === 'door' ? '等待门禁资料（独立校时）'
        : batch.waitFor === 'dwell' ? '等待停留证据（门禁进出闭合）'
        : '等待探头证据（参考切换/缺口/交叉冲突未排除）',
      detail: batch.rooms,
    }, decisionBy);
  }

  #recordReview(permit, outcome, detail, decisionBy) {
    const record = {
      permitId: permit.id,
      batch: permit.batch,
      kind: permit.kind,
      outcome, // approved | waiting | rejected-noncompliant
      detail,
      decidedBy: decisionBy ?? 'quality-officer',
      decidedAt: permit.requestedAt,
    };
    this.#reviews.set(permit.id, record);
    return record;
  }

  reviews() {
    return [...this.#reviews.values()];
  }

  reviewOf(permitId) {
    return this.#reviews.get(permitId) ?? null;
  }

  // 签发凭据时固化依据
  basisFor(scope, ref) {
    const state = this.compute();
    if (scope === 'batch') {
      const batch = state.batches.batches.find((item) => item.batch === ref);
      return {
        scope,
        batch: ref,
        batchEvaluation: batch,
        chains: state.topology.chains.map((chain) => ({
          key: chain.key, plus: chain.plus, minus: chain.minus,
          coverage: chain.coverage, minValuePa: chain.minValuePa,
        })),
        conflicts: state.topology.conflicts,
      };
    }
    const pallet = state.pallets.pallets.find((item) => item.pallet === ref);
    return {
      scope,
      pallet: ref,
      palletEvaluation: pallet,
      batchEvaluation: state.batches.batches.find((item) => item.batch === pallet?.batch) ?? null,
      conflicts: state.topology.conflicts,
    };
  }
}
