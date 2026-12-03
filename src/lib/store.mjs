// 接入存储：只追加、不覆盖。资料字段中的身份作为消息身份（传输偏移不作身份）。
// 迟到数据仍可入库参与后续重新评估；修订条目不删除原条目，原条目保留历史证据价值。

export const STREAMS = [
  'segments', 'clock', 'readings', 'movements', 'revisions', 'sampling',
  'surveyWire', 'benchChecks', 'palletWire', 'permitRequests',
];

function identityOf(stream, record) {
  switch (stream) {
    case 'readings':
      return `${record.probe}@${record.tick}`;
    case 'movements':
    case 'revisions':
    case 'surveyWire':
    case 'benchChecks':
    case 'palletWire':
    case 'permitRequests':
      return record.id;
    case 'segments':
      return `${record.probe}:${record.id}`;
    case 'clock':
      return record.device;
    case 'sampling':
      return record.probe;
    default:
      return JSON.stringify(record);
  }
}

export class Store {
  #streams = new Map(STREAMS.map((name) => [name, { byId: new Map(), order: [] }]));
  #log = [];
  #seq = 0;
  #layout;

  // layout 是物理拓扑配置（测点、压差规则），不属于设备来件流，单独注入且不可被来件混同。
  constructor(layout = null) {
    this.#layout = layout;
    for (const name of STREAMS) this.#streams.get(name);
  }

  // 重复来件幂等；同一身份内容变化时保留全部版本，最新可见版本以到达顺序为准。
  ingest(stream, record, meta = {}) {
    if (!this.#streams.has(stream)) {
      const error = new Error(`未公布的数据流：${stream}`);
      error.code = 'unknown-stream';
      throw error;
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      const error = new Error('来件须为对象');
      error.code = 'bad-record';
      throw error;
    }
    const id = identityOf(stream, record);
    const bucket = this.#streams.get(stream);
    const arrival = this.#seq++;
    const existing = bucket.byId.get(id);
    if (existing) {
      // 完全相同的来件幂等忽略；内容不同才作为新版本追加，旧版本保留历史价值。
      if (JSON.stringify(existing.at(-1).record) === JSON.stringify(record)) {
        return existing.at(-1);
      }
    }
    const envelope = { id, arrival, stream, record, meta: { ...meta } };
    if (!bucket.byId.has(id)) bucket.order.push(id);
    bucket.byId.set(id, [...(bucket.byId.get(id) ?? []), envelope]);
    this.#log.push({ arrival, stream, id });
    return envelope;
  }

  // 某流的当前可见记录（每个身份取最新版本），保持首次到达顺序
  rows(stream) {
    const bucket = this.#streams.get(stream);
    if (!bucket) return [];
    return bucket.order.map((id) => bucket.byId.get(id).at(-1).record);
  }

  envelopes(stream) {
    const bucket = this.#streams.get(stream);
    if (!bucket) return [];
    return bucket.order.flatMap((id) => bucket.byId.get(id));
  }

  // 包含被替代条目的完整历史（供凭据复核当时依据）
  history(stream) {
    return this.envelopes(stream).map(({ record, meta, arrival }) => ({ record, meta, arrival }));
  }

  snapshot() {
    return { layout: this.#layout, ...Object.fromEntries(
      STREAMS.map((name) => [name, this.rows(name)])) };
  }

  get log() {
    return [...this.#log];
  }
}
