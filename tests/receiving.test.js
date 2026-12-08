import assert from 'node:assert/strict';
import test from 'node:test';
import { canonical, hash } from '../src/checks.js';
import { verifyHandover } from '../src/receiving/portable.js';
import { receipt, reachEast, rig, route, scan, START, tote } from './fixture.js';

const valid = [[10000, 450], [60000, 500], [110000, 550]];

test('cold records and real scan determine accepted vs held; late evidence keeps the first receipt', (t) => {
  const site = rig(t);
  reachEast(site, [tote('covered', 11), tote('late', 12)]);
  site.page(11, 0, valid);
  site.page(12, 2, [[110000, 550]]);
  const original = site.perform('handover', receipt(['tag-covered', 'tag-late']), 'hand-off');
  assert.deepEqual(original.result.items.map(({ state, qualification }) => [state, qualification]), [
    ['accepted', 'qualified'], ['held', 'incomplete']
  ]);
  assert.equal(site.inspect('route', { route: 'morning' }).counts.held, 1);
  assert.equal(site.inspect('route', { route: 'morning' }).compartments[0].available.slots, 5);
  assert.equal(site.inspect('desk', { route: 'morning' }).items[0].nextAction, 'request-records');
  const originalProof = site.inspect('proof', { receipt: 'rx-a', trip: 'late' });
  assert.equal(verifyHandover(originalProof).state, 'held');
  site.restart();
  site.clock(170000);
  site.page(12, 0, [[10000, 450], [60000, 500]]);
  assert.equal(site.inspect('desk', { route: 'morning' }).items[0].nextAction, 'review-new-evidence');
  assert.deepEqual(site.perform('handover', receipt(['tag-covered', 'tag-late']), 'hand-off'),
    { duplicate: true, result: original.result });
  const review = site.perform('decide-hold', {
    trip: 'late', tag: 'tag-late', store: 'east-shop', staff: 'inspector', action: 'review'
  });
  assert.equal(review.result.state, 'accepted');
  assert.equal(review.result.revision, 2);
  assert.equal(site.inspect('desk', { route: 'morning' }).items.length, 0);
  const assessment = site.inspect('assessment', { trip: 'late', limit: 1 });
  assert.equal(assessment.current.state, 'qualified');
  assert.equal(assessment.items[0].evidence.state, 'incomplete');
  assert.equal(assessment.next, 1);
  assert.equal(site.inspect('assessment', { trip: 'late', after: 1 }).items[0].evidence.to, START + 160000);
  assert.deepEqual(site.inspect('receipt', { receipt: 'rx-a' }), original.result);
  assert.deepEqual(site.inspect('proof', { receipt: 'rx-a', trip: 'late' }), originalProof);
});

test('a handover including a tag for another stop fails as one physical transaction', (t) => {
  const site = rig(t);
  reachEast(site, [tote('west', 23, { store: 'west-shop' }), tote('east', 21)]);
  site.page(21, 0, valid);
  assert.throws(() => site.perform('handover', receipt(['tag-east', 'tag-west']), 'handover'), /not onboard for this store/);
  assert.equal(site.inspect('trip', { trip: 'east' }).state, 'onboard');
  assert.equal(site.inspect('assessment', { trip: 'east' }).items.length, 0);
  assert.throws(() => site.inspect('receipt', { receipt: 'rx-a' }), { code: 'missing-receipt' });
  const accepted = site.perform('handover', receipt(['tag-east']), 'handover');
  assert.equal(accepted.result.items[0].state, 'accepted');
  assert.equal(site.inspect('trip', { trip: 'west' }).state, 'onboard');
  assert.throws(() => site.perform('handover', receipt(['tag-east']), 'different-retry'), /receipt id already/);
});

test('confirmed temperature excursion prevents release, physical refusal follows existing vehicle', (t) => {
  const site = rig(t);
  reachEast(site, [tote('f', 3, { product: 'frozen' })]);
  site.page(3, 0, [[10000, -1800], [60000, -1000], [110000, -1800]]);
  const record = site.perform('handover', receipt(['tag-f']));
  assert.equal(record.result.items[0].qualification, 'excursion');
  assert.equal(site.inspect('desk', { route: 'morning' }).items[0].nextAction, 'confirm-disposition');
  const base = { trip: 'f', tag: 'tag-f', store: 'east-shop', staff: 'inspector' };
  assert.throws(() => site.perform('decide-hold', { ...base, store: 'west-shop', action: 'review' }), { code: 'state' });
  assert.equal(site.perform('decide-hold', { ...base, action: 'review' }).result.state, 'held');
  const refused = site.perform('decide-hold', { ...base, action: 'return', reason: 'out-of-spec' });
  assert.equal(refused.result.state, 'returning');
  assert.equal(site.inspect('route', { route: 'morning' }).compartments[1].available.slots, 3);
  assert.equal(site.inspect('trip', { trip: 'f' }).doneAt, null);
  const proof = site.inspect('proof', { receipt: 'rx-a', trip: 'f' });
  assert.equal(verifyHandover(proof).qualification, 'excursion');
});

test('signed-off and held totes use physical rather than route custody; counter can page it', (t) => {
  const site = rig(t);
  reachEast(site, [tote('a', 27), tote('b', 28), tote('c', 29)]);
  site.page(27, 0, valid);
  site.perform('handover', receipt(['tag-a', 'tag-b']));
  const actual = site.inspect('lot-custody', { lot: 'farm-17' }).locations;
  assert.deepEqual(actual.map(({ at, state, totes }) => [at, state, totes]).sort(), [
    ['east-shop', 'accepted', 1], ['east-shop', 'held', 1], ['van-4', 'onboard', 1]
  ]);
  const lots = site.inspect('lot', { lot: 'farm-17', limit: 1 });
  assert.equal(lots.next, 'a');
  assert.equal(site.inspect('lot', { lot: 'farm-17', after: lots.next }).items[0].trip, 'b');
  const first = site.inspect('journal', { route: 'morning', limit: 2 });
  const second = site.inspect('journal', { route: 'morning', after: first.next, limit: 2 });
  assert.ok(second.items.every(({ number }) => number > first.next));
  assert.equal(site.inspect('desk', { route: 'morning', limit: 1 }).next, 'b');
});

test('portable proof retains flagged readings, fails tampering and excludes later arrivals', (t) => {
  const site = rig(t);
  reachEast(site, [tote('a', 31)]);
  site.page(31, 0, [[10000, 450], [60000, 500, 2]]);
  site.page(31, 1, [[110000, 450]]);
  site.perform('handover', receipt(['tag-a']));
  const pack = site.inspect('proof', { receipt: 'rx-a', trip: 'a' });
  assert.equal(pack.payload.assessment.gaps[0].reason, 'logger-flag');
  assert.equal(verifyHandover(pack).qualification, 'incomplete');
  const alter = structuredClone(pack);
  alter.payload.pages[0].bytes = 'AA==';
  assert.throws(() => verifyHandover(alter), /bundle digest/);
  alter.sha256 = hash(canonical(alter.payload));
  assert.throws(() => verifyHandover(alter), /page fingerprint/);
  site.clock(200000);
  site.page(31, 5, [[80000, 300]]);
  assert.deepEqual(site.inspect('proof', { receipt: 'rx-a', trip: 'a' }), pack);
});

test('a held tote can be reviewed at the original store after the driver departs', (t) => {
  const site = rig(t);
  site.perform('create-route', route());
  site.perform('attach', tote('a', 44));
  site.clock(10000);
  site.perform('load', scan('a'));
  site.perform('depart', { route: 'morning', vehicle: 'van-4' });
  site.clock(160000);
  site.perform('arrive', { route: 'morning', stop: 'east-shop' });
  site.perform('handover', receipt(['tag-a']));
  site.perform('leave', { route: 'morning', stop: 'east-shop' });
  const request = { trip: 'a', tag: 'tag-a', staff: 'tester', store: 'east-shop' };
  assert.throws(() => site.perform('decide-hold', { ...request, action: 'return', reason: 'unknown' }), /not at/);
  site.clock(190000);
  site.page(44, 0, valid);
  assert.equal(site.perform('decide-hold', { ...request, action: 'review' }).result.state, 'accepted');
  assert.equal(site.inspect('route', { route: 'morning' }).waitingFor, 'west-shop');
});

