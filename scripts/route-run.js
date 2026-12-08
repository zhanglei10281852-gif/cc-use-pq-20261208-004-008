import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ColdDock } from '../src/station/dock.js';
import { listener } from '../src/station/http.js';
import { encodePage } from '../src/telemetry/page.js';
import { verifyHandover } from '../src/receiving/portable.js';

const directory = mkdtempSync(join(tmpdir(), 'county-dock-'));
const path = join(directory, 'station.sqlite');
const start = 1800000000000;
let now = start;
let dock;
let server;
let base;
let operation = 0;

async function open() {
  dock = new ColdDock(path, () => now);
  server = listener(dock);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port + '/v1/';
}

async function close() {
  if (server?.listening) {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
  dock?.close();
  dock = null;
}

async function request(path, payload, expected = 200) {
  const raw = Buffer.isBuffer(payload);
  const options = payload === undefined ? {} : {
    method: 'POST',
    headers: { 'content-type': raw ? 'application/octet-stream' : 'application/json' },
    body: raw ? payload : JSON.stringify(payload)
  };
  const response = await fetch(base + path, options);
  const answer = await response.json();
  assert.equal(response.status, expected, JSON.stringify(answer));
  return answer;
}

const operationCall = (name, input, key = 'demo-' + (++operation), code = 201) =>
  request('operation/' + name, { operation: key, input }, code);

function data(logger, sequence, ticks) {
  return encodePage({ logger, sequence, boot: 1, readings: ticks.map((tick) => ({ tick, temperature: 460, flag: 0 })) });
}

try {
  await open();
  dock.configure(JSON.parse(readFileSync(new URL('../fixtures/depot.json', import.meta.url), 'utf8')));
  await operationCall('create-route', {
    route: 'market', vehicle: 'van-7', stops: ['east-shop', 'west-shop'],
    compartments: [{ id: 'chill', zone: 'chilled', grams: 18000, slots: 4 }]
  });
  for (const logger of [81, 82]) {
    await operationCall('attach', {
      route: 'market', trip: 'trip-' + logger, logger, boot: 1, tag: 'tote-' + logger,
      lot: 'greens', product: 'leaf', store: 'east-shop', grams: 3000, slots: 1
    });
  }
  now += 10000;
  const scans = [81, 82].map((logger) => ({
    action: 'load', operation: 'load-' + logger,
    input: { trip: 'trip-' + logger, tag: 'tote-' + logger, compartment: 'chill' }
  }));
  await operationCall('scanner-batch', { scanner: 'warehouse', batch: 0, scans });
  await operationCall('depart', { route: 'market', vehicle: 'van-7' });
  now = start + 160000;
  await operationCall('arrive', { route: 'market', stop: 'east-shop' });
  await request('page', data(81, 0, [10000, 60000, 110000]), 201);
  await request('page', data(82, 2, [110000]), 201);
  const scan = { receipt: 'east-day', route: 'market', store: 'east-shop', staff: 'desk-a', tags: ['tote-81', 'tote-82'] };
  const receipt = (await operationCall('handover', scan, 'scan-east')).result;
  assert.deepEqual(receipt.items.map(({ state }) => state), ['accepted', 'held']);
  const proofUrl = 'query/proof?receipt=east-day&trip=trip-82';
  const oldProof = await request(proofUrl);
  assert.equal(verifyHandover(oldProof).qualification, 'incomplete');
  await close();
  await open();
  now = start + 170000;
  await request('page', data(82, 0, [10000, 60000]), 201);
  const action = { trip: 'trip-82', store: 'east-shop', tag: 'tote-82', staff: 'desk-a', action: 'review' };
  const approved = await operationCall('decide-hold', action);
  assert.equal(approved.result.state, 'accepted');
  assert.equal(approved.result.revision, 2);
  assert.equal((await operationCall('handover', scan, 'scan-east', 200)).result.digest, receipt.digest);
  assert.deepEqual(await request(proofUrl), oldProof);
  const stock = await request('query/lot-custody?lot=greens');
  assert.equal(stock.locations[0].totes, 2);
  const leave = await operationCall('leave', { route: 'market', stop: 'east-shop' });
  assert.equal(leave.result.state, 'moving');
  console.log(JSON.stringify({ receipt: receipt.receipt, original: 'held', afterReview: approved.result.state,
    assessedVersions: approved.result.revision, portableProof: oldProof.sha256, arrivedTotes: stock.locations[0].totes }));
} finally {
  await close();
  rmSync(directory, { recursive: true, force: true });
}

