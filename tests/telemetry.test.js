import assert from 'node:assert/strict';
import test from 'node:test';
import { crc16, decodePage, encodePage } from '../src/telemetry/page.js';
import { qualify } from '../src/receiving/qualification.js';
import { bytes, rig, route, START, tote } from './fixture.js';

test('record logger bytes preserve signed temperatures and unsigned identities', () => {
  assert.equal(crc16(Buffer.from('123456789')), 0x29b1);
  const input = {
    logger: 0xffffffff,
    boot: 0xfffe,
    sequence: 0xfffd,
    readings: [
      { tick: 0, temperature: -2300, flag: 0 },
      { tick: 1870, temperature: 2301, flag: 2 },
      { tick: 172800000, temperature: 8000, flag: 3 }
    ]
  };
  const raw = encodePage(input);
  assert.equal(raw.length, 37);
  assert.equal(raw.subarray(0, 4).toString('hex'), '44430100');
  assert.equal(raw.readUInt32LE(4), 0xffffffff);
  assert.deepEqual(decodePage(raw), input);
});

test('page header count and flags remain constrained with a valid checksum', () => {
  const original = bytes(8, 0, [[2000, 150], [5000, 180]]);
  function change(edit, repair = true) {
    const copy = Buffer.from(original);
    edit(copy);
    if (repair) {
      copy.writeUInt16LE(crc16(copy.subarray(0, -2)), copy.length - 2);
    }
    return copy;
  }
  assert.throws(() => decodePage(change((data) => { data[2] = 2; })), { code: 'page-header' });
  assert.throws(() => decodePage(change((data) => { data[13] = 1; })), { code: 'page-header' });
  assert.throws(() => decodePage(change((data) => { data[12] = 1; })), { code: 'page-length' });
  assert.throws(() => decodePage(change((data) => { data[20] = 4; })), { code: 'input' });
  assert.throws(() => decodePage(change((data) => data.writeUInt32LE(2000, 21))), { code: 'page-order' });
  assert.throws(() => decodePage(change((data) => { data[18] ^= 1; }, false)), { code: 'page-crc' });
  assert.throws(() => decodePage(original.subarray(0, -1)), { code: 'page-length' });
});

test('out-of-order pages, retry, and tick overlap preserve stable raw and ledger identity', (t) => {
  const site = rig(t);
  site.perform('create-route', route());
  site.perform('attach', tote('a', 8));
  site.clock(9000);
  const first = site.page(8, 2, [[2000, 150], [5000, 180]]);
  assert.equal(first.result.added, 2);
  assert.deepEqual(site.inspect('pages', { trip: 'a' }).missing, [{ from: 0, to: 1 }]);
  site.restart();
  site.clock(10000);
  const replay = site.page(8, 2, [[2000, 150], [5000, 180]]);
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.result, first.result);
  assert.throws(() => site.page(8, 2, [[2000, 151]]), { code: 'state' });
  assert.throws(() => site.page(8, 1, [[1000, 200], [5000, 181]]), { code: 'reading-conflict' });
  assert.throws(() => site.inspect('page', { trip: 'a', sequence: 1 }), { code: 'missing-page' });
  const overlap = site.page(8, 1, [[1000, 200], [5000, 180]]);
  assert.equal(overlap.result.repeated, 1);
  assert.equal(overlap.result.added, 1);
  const archived = site.inspect('page', { trip: 'a', sequence: 2 });
  assert.equal(archived.bytes, bytes(8, 2, [[2000, 150], [5000, 180]]).toString('base64'));
  assert.equal(archived.receipt.at, START + 9000);
});

test('future samples require a new call and the precise boot binding', (t) => {
  const site = rig(t);
  site.perform('create-route', route());
  site.perform('attach', tote('a', 8));
  assert.throws(() => site.page(9, 0, [[0, 200]]), { code: 'missing-logger-binding' });
  assert.throws(() => site.page(8, 0, [[0, 200]], 2), { code: 'missing-logger-binding' });
  assert.throws(() => site.page(8, 0, [[1001, 200]]), { code: 'future-reading' });
  assert.equal(site.inspect('pages', { trip: 'a' }).highestReceived, null);
  site.clock(1);
  const accepted = site.page(8, 0, [[1001, 200]]);
  assert.equal(accepted.result.added, 1);
  assert.equal(accepted.result.afterHandover, false);
});

test('qualification bounds exposure exactly and reports environmental flags separately', () => {
  const rule = { min: 100, max: 700, gap: 20, excursion: 5 };
  const samples = [
    { sampledAt: 2, temperature: 50, sequence: 3, flag: 0 },
    { sampledAt: 10, temperature: 100, sequence: 4, flag: 0 },
    { sampledAt: 40, temperature: 800, sequence: 6, flag: 0 },
    { sampledAt: 47, temperature: 550, sequence: 6, flag: 2 },
    { sampledAt: 55, temperature: 700, sequence: 8, flag: 0 }
  ];
  const evaluated = qualify(samples, 5, 60, rule);
  assert.equal(evaluated.state, 'excursion');
  assert.equal(evaluated.coveredMs, 37);
  assert.equal(evaluated.outsideMs, 12);
  assert.equal(evaluated.lower, 50);
  assert.equal(evaluated.upper, 800);
  assert.deepEqual(evaluated.gaps, [{ from: 30, to: 40, reason: 'stale' }, { from: 47, to: 55, reason: 'logger-flag' }]);
  assert.deepEqual(evaluated.excursions, [{ from: 5, to: 10, reason: 'cold' }, { from: 40, to: 47, reason: 'warm' }]);
  assert.deepEqual(evaluated.pages, [3, 4, 6, 8]);
  assert.equal(qualify(samples.slice(0, 2), 5, 30, rule).state, 'qualified');
  assert.equal(qualify(samples, 60, 80, rule).gaps[0].reason, 'stale');
  assert.deepEqual(qualify([], 4, 8, rule).gaps, [{ from: 4, to: 8, reason: 'unrecorded' }]);
});

test('exact-end samples cannot alter outcomes and zero-duration requires hold', () => {
  const rule = { min: 0, max: 500, gap: 60, excursion: 0 };
  const samples = [
    { sampledAt: 4, temperature: 400, sequence: 1, flag: 0 },
    { sampledAt: 54, temperature: 900, sequence: 2, flag: 0 }
  ];
  assert.equal(qualify(samples, 4, 54, rule).state, 'qualified');
  assert.equal(qualify(samples, 4, 55, rule).state, 'excursion');
  assert.equal(qualify(samples, 4, 4, rule).state, 'incomplete');
});

test('page inventory keyset paging exposes only predecessor gaps up to the observed point', (t) => {
  const site = rig(t);
  site.perform('create-route', route());
  site.perform('attach', tote('a', 8));
  site.clock(10000);
  site.page(8, 5, [[5000, 201]]);
  site.page(8, 2, [[3000, 202]]);
  const first = site.inspect('pages', { trip: 'a', limit: 1 });
  assert.deepEqual(first.missing, [{ from: 0, to: 1 }]);
  assert.equal(first.next, 2);
  assert.equal(first.highestReceived, 5);
  const last = site.inspect('pages', { trip: 'a', limit: 1, after: first.next });
  assert.deepEqual(last.missing, [{ from: 3, to: 4 }]);
  assert.equal(last.items[0].sequence, 5);
  assert.equal(last.next, null);
});

