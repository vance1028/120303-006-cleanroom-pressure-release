// 放行凭据全生命周期：
// 签发时固化当时采用的环境与暴露关系（下游可复核）；
// 巡检/门禁补交后重算影响，受影响凭据转为 affected 并暂停需追加核查的转交；
// 证明充分后质量员可重新签发（reissued）或确认有效（confirmed）；
// 已发生的合批接收可在隔离问题托盘后追认（ratified）。

export class CredentialRegistry {
  #credentials = new Map(); // id -> credential
  #order = [];

  list() {
    return this.#order.map((id) => this.#credentials.get(id));
  }

  get(id) {
    return this.#credentials.get(id) ?? null;
  }

  issue({ id, scope, batch, pallets, permitId, basis, issuedAt }) {
    if (this.#credentials.has(id)) {
      const error = new Error(`凭据编号已存在：${id}`);
      error.code = 'duplicate-credential';
      throw error;
    }
    const credential = {
      id,
      scope, // 'batch' | 'pallet' | 'room-temp'
      batch,
      pallets: pallets ?? [],
      permitId: permitId ?? null,
      issuedAt,
      state: 'issued', // issued | affected | confirmed | reissued | ratified | withdrawn
      basisSnapshot: basis, // 签发当时完整判定依据（快照）
      impacts: [],
      history: [{ at: issuedAt, action: 'issued', note: '凭据签发，依据已固化' }],
      supersededBy: null,
      supersedes: null,
    };
    this.#credentials.set(id, credential);
    this.#order.push(id);
    return credential;
  }

  // 依据最新证据重算全部在途凭据；终态凭据保留历史判定。
  recompute(engine, atTick) {
    for (const credential of this.list()) {
      if (['reissued', 'ratified', 'withdrawn'].includes(credential.state)) continue;

      const impact = this.#assess(credential, engine);
      const previous = credential.impacts.at(-1)?.state ?? 'clear';
      credential.impacts.push({ at: atTick, ...impact });

      if (impact.state === 'affected' && credential.state !== 'affected') {
        credential.state = 'affected';
        credential.history.push({
          at: atTick,
          action: 'impact-detected',
          note: impact.summary,
          affectedPallets: impact.pallets.filter((p) => p.state === 'affected').map((p) => p.pallet),
        });
      } else if (impact.state === 'clear' && credential.state === 'affected') {
        // 不自动恢复：须质量员显式确认或重新签发，避免下游静默放行
        credential.history.push({ at: atTick, action: 'impact-cleared-pending-review',
          note: '补交证据已覆盖原缺口，等待质量员确认' });
      }
    }
  }

  #assess(credential, engine) {
    const segments = [];
    const pallets = [];

    const batch = engine.batches.find((item) => item.batch === credential.batch);
    if (batch) {
      for (const room of batch.rooms) {
        if (room.status === 'proved') continue;
        segments.push({
          room: room.room,
          status: room.status,
          waitFor: room.waitFor,
          reason: room.reason ?? null,
          unproved: room.rules?.flatMap((rule) =>
            rule.unproved.map((section) => ({
              rule: `${rule.rule.plus}-${rule.rule.minus}`,
              ...section,
            }))) ?? [],
        });
      }
    }

    for (const palletId of credential.pallets) {
      const pallet = engine.pallets.find((item) => item.pallet === palletId);
      if (!pallet) {
        pallets.push({ pallet: palletId, state: 'affected', reason: '托盘资料缺失' });
      } else if (pallet.decision === 'transferable') {
        pallets.push({ pallet: palletId, state: 'clear', reason: pallet.proof.reason });
      } else {
        pallets.push({
          pallet: palletId,
          state: 'affected',
          reason: pallet.proof.reason,
          decision: pallet.decision,
        });
      }
    }

    const affected = segments.length > 0 ||
      pallets.some((item) => item.state === 'affected');
    return {
      state: affected ? 'affected' : 'clear',
      summary: affected
        ? '新证据表明该凭据覆盖范围存在未证明/冲突/不合格区间，相关转交暂停'
        : '现有证据仍覆盖凭据签发时的全部环境与暴露关系',
      segments,
      pallets,
    };
  }

  confirm(id, atTick, note = '质量员复核确认凭据继续有效') {
    const credential = this.#require(id);
    if (credential.state !== 'affected') {
      const error = new Error(`凭据 ${id} 当前状态 ${credential.state} 不允许确认`);
      error.code = 'invalid-transition';
      throw error;
    }
    const latest = credential.impacts.at(-1);
    if (!latest || latest.state !== 'clear') {
      const error = new Error('影响尚未消除，不能确认有效；请先补齐证据或重新签发');
      error.code = 'impact-active';
      throw error;
    }
    credential.state = 'confirmed';
    credential.history.push({ at: atTick, action: 'confirmed', note });
    return credential;
  }

  reissue({ newId, oldId, basis, atTick, note }) {
    const old = this.#require(oldId);
    const fresh = this.issue({
      id: newId,
      scope: old.scope,
      batch: old.batch,
      pallets: old.pallets,
      permitId: old.permitId,
      basis,
      issuedAt: atTick,
    });
    fresh.supersedes = oldId;
    fresh.history.push({ at: atTick, action: 'reissued', note: note ?? '依据补充证据重新签发' });
    old.state = 'reissued';
    old.supersededBy = newId;
    old.history.push({ at: atTick, action: 'superseded', note: `由凭据 ${newId} 替代` });
    return fresh;
  }

  // 对已发生的下游接收追认：只追认范围明确、封签核对一致的托盘。
  ratify(id, atTick, { pallets, note }) {
    const credential = this.#require(id);
    const allowed = new Set(credential.pallets);
    const unknown = pallets.filter((pallet) => !allowed.has(pallet));
    if (unknown.length) {
      const error = new Error(`追认托盘不在凭据范围内：${unknown.join(', ')}`);
      error.code = 'out-of-scope';
      throw error;
    }
    credential.state = 'ratified';
    credential.ratifiedPallets = [...new Set([...(credential.ratifiedPallets ?? []), ...pallets])];
    credential.history.push({ at: atTick, action: 'ratified', pallets: [...pallets], note });
    return credential;
  }

  withdraw(id, atTick, note) {
    const credential = this.#require(id);
    credential.state = 'withdrawn';
    credential.history.push({ at: atTick, action: 'withdrawn', note });
    return credential;
  }

  #require(id) {
    const credential = this.#credentials.get(id);
    if (!credential) {
      const error = new Error(`凭据不存在：${id}`);
      error.code = 'unknown-credential';
      throw error;
    }
    return credential;
  }
}
