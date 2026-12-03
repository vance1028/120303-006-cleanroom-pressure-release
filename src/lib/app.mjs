// 设备接入与质量交接 HTTP 服务。
// 接入端接受设备替身的 {stream, record} 来件（与 device-feed send 协议一致）；
// 办理端面向值班员（班次、接驳设备、控制送达）与质量员（复核、放行、凭据、追认）。

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { STREAMS, Store } from './store.mjs';
import { QualityEngine } from './engine.mjs';
import { PeerClient } from './peer-client.mjs';

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        return resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        error.code = 'bad-json';
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

export function createApp({ layout = null, store = new Store(layout), engine } = {}) {
  const shift = { open: false, openedAt: null, openedBy: null, peers: new Map() };
  const qualityEngine = engine ?? new QualityEngine(store);
  const ensureOpen = () => {
    if (!shift.open) {
      const error = new Error('班次尚未办理开始，请由值班员先 POST /shift/open');
      error.code = 'shift-closed';
      throw error;
    }
  };

  async function handle(request, response) {
    const url = new URL(request.url, 'http://localhost');
    const route = `${request.method} ${url.pathname}`;

    try {
      if (route === 'GET /health') {
        return json(response, 200, { ok: true, shiftOpen: shift.open });
      }

      if (route === 'POST /shift/open') {
        const body = await readBody(request);
        if (shift.open) return json(response, 409, { error: 'shift-already-open', code: 'conflict' });
        shift.open = true;
        shift.openedAt = body.at ?? null;
        shift.openedBy = body.operator ?? 'duty-officer';
        return json(response, 200, {
          opened: true,
          openedAt: shift.openedAt,
          openedBy: shift.openedBy,
          ingestStreams: STREAMS,
        });
      }

      if (route === 'POST /shift/close') {
        if (!shift.open) return json(response, 409, { error: 'shift-closed', code: 'conflict' });
        const summary = {
          at: (await readBody(request)).at ?? null,
          ingested: store.log.length,
          credentials: qualityEngine.registry.list().map((credential) => ({
            id: credential.id, state: credential.state,
          })),
        };
        shift.open = false;
        return json(response, 200, { closed: true, ...summary });
      }

      if (route === 'POST /ingest') {
        ensureOpen();
        const body = await readBody(request);
        const { stream, record } = body;
        const envelope = store.ingest(stream, record, {
          transport: 'http',
          receivedAt: body.receivedAt ?? null,
        });
        qualityEngine.refresh(record.tick ?? envelope.arrival);
        return json(response, 202, { accepted: true, stream, id: envelope.id, arrival: envelope.arrival });
      }

      if (route === 'POST /ingest/file') {
        ensureOpen();
        const body = await readBody(request);
        const data = JSON.parse(await readFile(new URL(body.path, 'file:'), 'utf8'));
        if (!store.snapshot().layout) {
          return json(response, 409, {
            error: 'layout-not-configured',
            code: 'conflict',
            note: '物理关系须在启动时经 --layout/--config 注入，不能由设备来件混同',
          });
        }
        const accepted = [];
        for (const stream of body.streams ?? STREAMS) {
          if (!Array.isArray(data[stream])) continue;
          for (const record of data[stream]) {
            const envelope = store.ingest(stream, record, { transport: 'http-bulk', source: body.path });
            accepted.push({ stream, id: envelope.id });
          }
        }
        qualityEngine.refresh(body.at ?? 0);
        return json(response, 202, { accepted });
      }

      if (route === 'POST /peers/connect') {
        ensureOpen();
        const body = await readBody(request);
        if (!body.name || !body.port) {
          return json(response, 400, { error: '需要 name 与 port', code: 'bad-request' });
        }
        const client = new PeerClient(body.name, { host: body.host ?? '127.0.0.1', port: body.port });
        shift.peers.set(body.name, client);
        return json(response, 200, { connected: true, name: body.name, ...client.address });
      }

      if (route === 'POST /peers/drain') {
        ensureOpen();
        const body = await readBody(request);
        const client = shift.peers.get(body.name);
        if (!client) return json(response, 404, { error: 'unknown-peer', code: 'not-found' });
        const ingest = (stream, record, meta) => {
          const envelope = store.ingest(stream, record, meta);
          qualityEngine.refresh(record.tick ?? envelope.arrival);
        };
        if (body.all) {
          const taken = await client.drainAll(body.stream, ingest,
            { limit: body.limit ?? 100, fromOffset: body.offset ?? 0 });
          return json(response, 200, { drained: taken.length, stream: body.stream, complete: true });
        }
        const page = await client.drain(body.stream, ingest,
          { limit: body.limit ?? 100, fromOffset: body.offset ?? 0 });
        return json(response, 200, {
          drained: page.records.length, stream: body.stream,
          next: page.next, complete: page.complete,
        });
      }

      if (route === 'POST /peers/command') {
        ensureOpen();
        const body = await readBody(request);
        const client = shift.peers.get(body.name);
        if (!client) return json(response, 404, { error: 'unknown-peer', code: 'not-found' });
        if (!body.id || !('data' in body)) {
          return json(response, 400, { error: '需要 id 与 data', code: 'bad-request' });
        }
        const ack = await client.command(body.id, body.data);
        // 明确提示：transport-ack 只是字节收讫，业务结果仍以现场来件为准
        return json(response, 200, { transportAck: ack, note: '仅表示终端收到字节' });
      }

      if (route === 'GET /state') {
        const state = qualityEngine.compute();
        return json(response, 200, {
          shift: { open: shift.open, peers: [...shift.peers.keys()] },
          doorSynced: state.batches.doorSynced,
          topology: {
            chains: state.topology.chains.map((chain) => ({
              key: chain.key, probe: chain.probe, plus: chain.plus, minus: chain.minus,
              coverage: chain.coverage, minValuePa: chain.minValuePa,
              samples: chain.samples.length,
            })),
            conflicts: state.topology.conflicts,
            excludedSurveys: state.topology.excludedSurveys.map((item) => ({
              id: item.id, source: item.source, excludedBy: item.excludedBy,
            })),
          },
          batches: state.batches.batches,
          pallets: state.pallets.pallets,
          receipts: state.pallets.receipts,
        });
      }

      if (route === 'POST /reviews') {
        ensureOpen();
        const body = await readBody(request);
        if (!body.permitId) return json(response, 400, { error: '需要 permitId', code: 'bad-request' });
        const record = qualityEngine.review(body.permitId, body.decidedBy);
        return json(response, 200, record);
      }

      if (route === 'GET /reviews') {
        return json(response, 200, { reviews: qualityEngine.reviews() });
      }

      if (route === 'POST /credentials/issue') {
        ensureOpen();
        const body = await readBody(request);
        if (!body.id || !body.scope || !body.ref) {
          return json(response, 400, { error: '需要 id、scope、ref', code: 'bad-request' });
        }
        const state = qualityEngine.refresh(body.at ?? 0);
        const isPallet = body.scope === 'pallet';
        const target = isPallet
          ? state.pallets.pallets.find((item) => item.pallet === body.ref)
          : state.batches.batches.find((item) => item.batch === body.ref);
        if (!target) return json(response, 404, { error: 'ref-not-found', code: 'not-found' });
        const eligible = isPallet
          ? target.decision === 'transferable'
          : target.decision === 'releasable';
        if (!eligible) {
          return json(response, 409, {
            error: 'not-transferable',
            code: 'conflict',
            current: isPallet
              ? { decision: target.decision, proof: target.proof }
              : { decision: target.decision, waitFor: target.waitFor, rooms: target.rooms },
          });
        }
        const credential = qualityEngine.registry.issue({
          id: body.id,
          scope: body.scope,
          batch: isPallet ? target.batch : body.ref,
          pallets: isPallet ? [body.ref] : (body.pallets ?? []),
          permitId: body.permitId ?? null,
          basis: qualityEngine.basisFor(body.scope, body.ref),
          issuedAt: body.at ?? 0,
        });
        return json(response, 201, { credential: publicCredential(credential) });
      }

      if (route === 'GET /credentials') {
        return json(response, 200, {
          credentials: qualityEngine.registry.list().map(publicCredential),
        });
      }

      const credentialMatch = url.pathname.match(/^\/credentials\/([^/]+)$/);
      if (request.method === 'GET' && credentialMatch) {
        const credential = qualityEngine.registry.get(credentialMatch[1]);
        if (!credential) return json(response, 404, { error: 'unknown-credential', code: 'not-found' });
        // 复核当时采用的环境与暴露关系：固化依据 + 当前影响状态一并返回
        return json(response, 200, { credential: publicCredential(credential, true) });
      }

      if (route.startsWith('POST /credentials/') && url.pathname.endsWith('/confirm')) {
        const body = await readBody(request);
        const credential = qualityEngine.registry.confirm(
          url.pathname.split('/')[2], body.at ?? 0, body.note);
        return json(response, 200, { credential: publicCredential(credential) });
      }

      if (route.startsWith('POST /credentials/') && url.pathname.endsWith('/reissue')) {
        const body = await readBody(request);
        if (!body.newId) return json(response, 400, { error: '需要 newId', code: 'bad-request' });
        const oldId = url.pathname.split('/')[2];
        const old = qualityEngine.registry.get(oldId);
        if (!old) return json(response, 404, { error: 'unknown-credential', code: 'not-found' });
        const fresh = qualityEngine.registry.reissue({
          newId: body.newId,
          oldId,
          basis: qualityEngine.basisFor(
            old.scope, old.scope === 'pallet' ? old.pallets[0] : old.batch),
          atTick: body.at ?? 0,
          note: body.note,
        });
        return json(response, 201, { credential: publicCredential(fresh, true) });
      }

      if (route.startsWith('POST /credentials/') && url.pathname.endsWith('/ratify')) {
        const body = await readBody(request);
        if (!Array.isArray(body.pallets) || !body.pallets.length) {
          return json(response, 400, { error: '需要追认的 pallets 列表', code: 'bad-request' });
        }
        const credential = qualityEngine.registry.ratify(url.pathname.split('/')[2], body.at ?? 0, {
          pallets: body.pallets,
          note: body.note ?? '现场重新测量并核对封签后对已发生接收的追认',
        });
        return json(response, 200, { credential: publicCredential(credential) });
      }

      if (route.startsWith('POST /credentials/') && url.pathname.endsWith('/withdraw')) {
        const body = await readBody(request);
        const credential = qualityEngine.registry.withdraw(
          url.pathname.split('/')[2], body.at ?? 0, body.note ?? '质量员撤回');
        return json(response, 200, { credential: publicCredential(credential) });
      }

      if (route === 'POST /handoffs') {
        ensureOpen();
        const body = await readBody(request);
        const state = qualityEngine.refresh(body.at ?? 0);
        const receipt = state.pallets.receipts.find((item) => item.receipt === body.receipt);
        if (!receipt) return json(response, 404, { error: 'receipt-not-found', code: 'not-found' });
        // 可先转交封存且路线完全有证的托盘；其余隔离，保留合批依据
        return json(response, 200, {
          receipt: receipt.receipt,
          transferNow: receipt.pallets.filter((item) => item.decision === 'transferable')
            .map((item) => item.pallet),
          isolate: receipt.isolatable,
          basis: receipt.basis,
        });
      }

      return json(response, 404, { error: 'not-found', code: 'not-found' });
    } catch (error) {
      const status = {
        'unknown-stream': 400, 'bad-record': 400, 'bad-json': 400,
        'shift-closed': 409, 'duplicate-credential': 409, 'invalid-transition': 409,
        'impact-active': 409, 'out-of-scope': 409,
        'unknown-credential': 404, 'unknown-permit': 404,
      }[error.code] ?? 500;
      return json(response, status, { error: error.message, code: error.code ?? 'internal' });
    }
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => json(response, 500,
      { error: error.message, code: 'internal' }));
  });

  return { server, store, engine: qualityEngine, shift };
}

function publicCredential(credential, includeBasis = false) {
  const latest = credential.impacts.at(-1);
  return {
    id: credential.id,
    scope: credential.scope,
    batch: credential.batch,
    pallets: credential.pallets,
    permitId: credential.permitId,
    issuedAt: credential.issuedAt,
    state: credential.state,
    currentImpact: latest ? { state: latest.state, summary: latest.summary,
      affectedPallets: latest.pallets.filter((item) => item.state === 'affected')
        .map((item) => item.pallet) } : null,
    supersededBy: credential.supersededBy,
    supersedes: credential.supersedes,
    ratifiedPallets: credential.ratifiedPallets ?? null,
    history: credential.history,
    ...(includeBasis ? { basisSnapshot: credential.basisSnapshot, impacts: credential.impacts } : {}),
  };
}
