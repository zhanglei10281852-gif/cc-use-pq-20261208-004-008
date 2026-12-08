import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { ColdDock } from '../src/station/dock.js';
import { listener } from '../src/station/http.js';
import { bytes, reachEast, receipt, rig, route, scan, START, tote } from './fixture.js';

function item(operation, action, input) {
  return { operation, action, input };
}

test('repeat and out-of-order scanner batches maintain physical order across a reboot', (t) => {
  const site = rig(t);
  site.perform('create-route', route());
  site.perform('attach', tote('a', 5, { store: 'west-shop' }));
  site.perform('attach', tote('b', 6));
  const input = {
    scanner: 'dock-2',
    batch: 0,
    scans: [item('scan-0', 'load', scan('a')), item('scan-1', 'load', scan('b'))]
  };
  assert.throws(() => site.perform('scanner-batch', { ...input, batch: 1 }), { code: 'scanner-gap' });
  const reply = site.perform('scanner-batch', input);
  assert.deepEqual(reply.result.items.map(({ operation, result }) => [operation, result.state]), [
    ['scan-0', 'loaded'], ['scan-1', 'loaded']
  ]);
  const progress = site.inspect('scanner', { scanner: 'dock-2' });
  assert.equal(progress.expected, 1);
  assert.equal(progress.items[0].fingerprint, reply.result.fingerprint);
  site.restart();
  assert.deepEqual(site.perform('scanner-batch', input), { duplicate: true, result: reply.result });
  assert.deepEqual(site.inspect('scanner-batch', { scanner: 'dock-2', batch: 0 }), reply.result);
  assert.throws(() => site.perform('scanner-batch', { ...input, scans: input.scans.toReversed() }), { code: 'state' });
  assert.equal(site.perform('load', scan('b'), 'scan-1').duplicate, true);
  assert.equal(site.inspect('route', { route: 'morning' }).counts.loaded, 2);
});

test('invalid tail scan rolls back prefix and idempotency receipts; fixed scanner retry can commit', (t) => {
  const site = rig(t);
  reachEast(site, [tote('a', 11), tote('b', 12)]);
  site.page(11, 0, [[10000, 500], [60000, 500], [110000, 500]]);
  let input = {
    scanner: 'store-handset',
    batch: 0,
    scans: [item('keep', 'handover', receipt(['tag-a'])), item('move', 'leave', { route: 'morning', stop: 'east-shop' })]
  };
  assert.throws(() => site.perform('scanner-batch', input), { code: 'scanner-rejected' });
  assert.throws(() => site.inspect('receipt', { receipt: 'rx-a' }), { code: 'missing-receipt' });
  assert.equal(site.inspect('trip', { trip: 'a' }).state, 'onboard');
  assert.equal(site.inspect('assessment', { trip: 'a' }).items.length, 0);
  assert.equal(site.inspect('scanner', { scanner: 'store-handset' }).expected, 0);
  input = {
    ...input,
    scans: [input.scans[0], item('hold', 'handover', receipt(['tag-b'], 'rx-b')), input.scans[1]]
  };
  const handled = site.perform('scanner-batch', input);
  assert.equal(handled.duplicate, false);
  assert.equal(handled.result.items[0].result.items[0].state, 'accepted');
  assert.equal(handled.result.items[1].result.items[0].state, 'held');
  assert.equal(site.inspect('route', { route: 'morning' }).waitingFor, 'west-shop');
});

test('simultaneous open handles cannot run the same physical action twice', (t) => {
  const site = rig(t);
  site.perform('create-route', route());
  site.perform('attach', tote('a', 5));
  const peer = new ColdDock(site.path, site.time);
  try {
    const request = { operation: 'saved', input: scan('a') };
    const first = peer.apply('load', request);
    assert.equal(first.duplicate, false);
    assert.deepEqual(site.dock.apply('load', request), { duplicate: true, result: first.result });
    assert.throws(() => site.perform('load', scan('a')), { code: 'state' });
    assert.equal(site.inspect('route', { route: 'morning' }).compartments[0].available.slots, 4);
  } finally {
    peer.close();
  }
});

test('SQLite rolls back physical state and receipts on interruption before commit', (t) => {
  const site = rig(t);
  site.perform('create-route', route());
  site.perform('attach', tote('a', 5));
  const source = new URL('../src/station/dock.js', import.meta.url).href;
  const script = [
    'import { ColdDock } from ' + JSON.stringify(source),
    'const dock = new ColdDock(process.argv[1])',
    'dock.db.write(() => {',
    "  dock.db.run(\"UPDATE trips SET state='accepted' WHERE id='a'\")",
    "  dock.db.record(" + START + ", 'premature', 'morning', 'a', {})",
    '  process.exit(13)',
    '})'
  ].join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, site.path], { encoding: 'utf8' });
  assert.equal(child.status, 13, child.stderr);
  site.restart();
  assert.equal(site.inspect('trip', { trip: 'a' }).state, 'staged');
  assert.equal(site.inspect('journal', { route: 'morning' }).items.some(({ kind }) => kind === 'premature'), false);
  assert.equal(site.perform('load', scan('a')).result.state, 'loaded');
});

test('localhost endpoint maps binary and JSON actions and rejects unwanted request shapes', async (t) => {
  const site = rig(t);
  const errors = [];
  const server = listener(site.dock, (error) => errors.push(error));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closing = once(server, 'close');
    server.close();
    await closing;
    assert.deepEqual(errors, []);
  });
  const address = 'http://127.0.0.1:' + server.address().port;
  const sendJson = (endpoint, payload) => fetch(address + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  const deployment = await sendJson('/v1/operation/create-route', { operation: 'route-op', input: route() });
  assert.equal(deployment.status, 201);
  const attached = await sendJson('/v1/operation/attach', { operation: 'attach-op', input: tote('a', 5) });
  assert.equal((await attached.json()).result.trip, 'a');
  site.clock(5000);
  const upload = () => fetch(address + '/v1/page', {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes(5, 2, [[4000, 500]])
  });
  assert.equal((await upload()).status, 201);
  assert.equal((await upload()).status, 200);
  const query = await fetch(address + '/v1/query/pages?trip=a&limit=1');
  assert.equal((await query.json()).highestReceived, 2);
  const cross = await fetch(address + '/v1/query/route?route=morning', { headers: { origin: 'https://invalid.example' } });
  assert.equal(cross.status, 403);
  const badMime = await sendJson('/v1/page', {});
  assert.equal(badMime.status, 415);
  const badBody = await fetch(address + '/v1/page', {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(1000)
  });
  assert.equal(badBody.status, 413);
  const duplicate = await fetch(address + '/v1/query/page?trip=a&sequence=1&sequence=2');
  assert.equal(duplicate.status, 400);
  const verbs = await fetch(address + '/v1/query/route', { method: 'PATCH' });
  assert.equal(verbs.status, 405);
  assert.equal(verbs.headers.get('allow'), 'GET');
});

