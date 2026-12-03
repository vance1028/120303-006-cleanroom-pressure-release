import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { packets, send } from '../tools/device-feed.mjs';

const file = new URL('../inputs.json', import.meta.url);
const input = JSON.parse(await readFile(file, 'utf8'));

const stream = "readings";

test('现场来件包含用于联调的字段关系', () => {
  assert.ok(input.segments.some(a => input.segments.some(b => a.probe === b.probe && a.minus !== b.minus)));
  assert.equal(new Set(input.readings.map(row => row.unit)).size, 2);
  assert.ok(input.revisions.every(row => input.movements.some(move => move.id === row.replaces && move.tick !== row.tick)));
  assert.ok(input.clock.some(row => row.offset[0] < 0 && row.offset[1] > 0));
  assert.ok(input.readings.some(row => row.probe === 'p1' && row.tick < 112 && row.unit === 'kPa'));
  assert.ok(input.readings.filter(row => row.probe === 'p1' && row.tick > 112 && row.steady).length >= 3);
  assert.ok(input.surveyWire.some(row=>row.fromProbe && input.surveyWire.some(probe=>probe.probe===row.fromProbe)));
  assert.ok(input.palletWire.find(row=>row.kind==='handoff').pallets.every(id=>input.palletWire.some(row=>row.pallet===id)));
  assert.ok(input.benchChecks.some(row=>row.knownPort!==row.reportedPort));
});

test('消息保持资料顺序并原样送达本机接收端', async t => {
  const received = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(204).end();
  });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await send(file, stream, 'http://127.0.0.1:' + server.address().port + '/packets');
  assert.deepEqual(received, input[stream].map(record => ({ stream, record })));
});

test('未公布的数据流会给出错误', async () => {
  await assert.rejects(packets(file, 'toString'), /对象数组/);
});
