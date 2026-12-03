// 设备接入 TCP 网关：以本机回环连接现场替身，按偏移分页 poll（可重连续读），
// 命令走 op=command，transport-ack 仅表示终端收到字节，业务结果以来件为准。
// 探头、门禁、批次终端可分别配置不同地址接入。

import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

export class PeerClient {
  #host;
  #port;
  #name;

  constructor(name, { host = '127.0.0.1', port }) {
    this.#name = name;
    this.#host = host;
    this.#port = port;
  }

  get name() {
    return this.#name;
  }

  get address() {
    return { host: this.#host, port: this.#port };
  }

  #request(payload) {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host: this.#host, port: this.#port });
      const lines = createInterface({ input: socket, crlfDelay: Infinity });
      const timer = setTimeout(() => {
        socket.destroy(new Error('设备响应超时'));
      }, 5000);
      const frames = [];
      lines.on('line', (line) => {
        let frame;
        try {
          frame = JSON.parse(line);
        } catch (error) {
          reject(error);
          socket.destroy();
        }
        if (frame?.error) {
          clearTimeout(timer);
          reject(new Error(`设备返回错误：${frame.error}`));
          socket.destroy();
          return;
        }
        frames.push(frame);
        if (frame.kind === 'end' || frame.kind === 'transport-ack') {
          clearTimeout(timer);
          resolve(frames);
          socket.destroy();
        }
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      socket.write(JSON.stringify(payload) + '\n');
    });
  }

  // 读取一页：返回 { frames, records, next, complete }
  async poll(stream, offset, limit = 100) {
    const frames = await this.#request({ op: 'poll', stream, offset, limit });
    const end = frames.find((frame) => frame.kind === 'end');
    const records = frames
      .filter((frame) => frame.kind === 'input')
      .map((frame) => ({ offset: frame.offset, record: frame.record }));
    return { records, next: end?.next ?? offset, complete: end?.complete ?? false, frames };
  }

  // 拉取一页来件并交给 ingest，返回下一页偏移；重复偏移读取得到相同记录（幂等入库）。
  // 持续接入由调用方按 next 循环调用，断连后可从上次偏移重连续读。
  async drain(stream, ingest, { limit = 100, fromOffset = 0, onProgress } = {}) {
    const page = await this.poll(stream, fromOffset, limit);
    for (const item of page.records) {
      ingest(stream, item.record, { source: this.#name, transport: 'tcp', offset: item.offset });
    }
    onProgress?.({ stream, offset: fromOffset, fetched: page.records.length });
    return {
      records: page.records.map((item) => item.record),
      next: page.next,
      complete: page.complete,
    };
  }

  // 连续拉取直到 complete（批量接入用）
  async drainAll(stream, ingest, options = {}) {
    let offset = options.fromOffset ?? 0;
    const taken = [];
    for (;;) {
      const page = await this.drain(stream, ingest, { ...options, fromOffset: offset });
      taken.push(...page.records);
      offset = page.next;
      if (page.complete || !page.records.length) break;
    }
    return taken;
  }

  async command(id, data) {
    const frames = await this.#request({ op: 'command', id, data });
    const ack = frames.find((frame) => frame.kind === 'transport-ack');
    if (!ack || ack.id !== id) throw new Error('未收到匹配的 transport-ack');
    return ack;
  }
}
