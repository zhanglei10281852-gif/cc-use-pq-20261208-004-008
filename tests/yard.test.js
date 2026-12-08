import assert from 'node:assert/strict';
import test from 'node:test';
import { ColdDock } from '../src/station/dock.js';
import { rig, route, scan, START, tote } from './fixture.js';

test('deployment is atomic, bounded and immutable', (t) => {
  const station = new ColdDock(':memory:', () => START);
  t.after(() => station.close());
  const { deployment } = rig(t);
  assert.throws(() => station.query('lot', { lot: 'a' }), { code: 'unconfigured' });
  assert.throws(() => station.configure({ ...deployment, stores: ['east', 'east'] }), { code: 'input' });
  assert.throws(() => station.configure({ ...deployment, stores: [deployment.depot] }), { code: 'input' });
  assert.equal(station.configure(deployment).created, true);
  assert.equal(station.configure(structuredClone(deployment)).created, false);
  assert.throws(() => station.configure({ ...deployment, clockLead: 7 }), { code: 'state' });
});

test('route, tote, tag, and logger constraints maintain a specific physical binding', (t) => {
  const site = rig(t);
  assert.throws(() => site.perform('create-route', { ...route(), stops: ['no-store'] }), { code: 'input' });
  const created = site.perform('create-route', route()).result;
  assert.equal(created.state, 'loading');
  assert.throws(() => site.perform('create-route', route('other')), { code: 'state' });
  const loaded = tote('a', 14);
  assert.equal(site.perform('attach', loaded).result.attachedAt, START);
  assert.throws(() => site.perform('attach', tote('b', 18, { tag: loaded.tag })), { code: 'state' });
  assert.throws(() => site.perform('attach', tote('b', 14)), { code: 'state' });
  assert.throws(() => site.perform('attach', tote('b', 16, { grams: 22000 })), { code: 'state' });
  assert.equal(site.inspect('equipment-history', { logger: 14 }).activeTrip, 'a');
  site.perform('release', { trip: 'a', tag: 'tag-a', reason: 'crate-chipped' });
  assert.equal(site.inspect('equipment-history', { logger: 14 }).activeTrip, null);
  assert.throws(() => site.perform('attach', tote('b', 14)), { code: 'state' });
  site.perform('attach', tote('b', 14, { boot: 2, tag: loaded.tag }));
  const equipment = site.inspect('equipment-history', { tag: loaded.tag, limit: 1 });
  assert.equal(equipment.activeTrip, 'b');
  assert.equal(equipment.items[0].state, 'removed');
  const next = site.inspect('equipment-history', { tag: loaded.tag, after: equipment.next });
  assert.deepEqual(next.items.map(({ trip, boot }) => [trip, boot]), [['b', 2]]);
});

test('loading honors zone, ride capacity and scan sequence with reverse unloading', (t) => {
  const site = rig(t);
  site.perform('create-route', route());
  site.perform('attach', tote('first-attached', 31));
  site.perform('attach', tote('last-attached', 32, { store: 'west-shop' }));
  site.perform('attach', tote('heavy', 33, { grams: 14000 }));
  site.perform('attach', tote('ice', 34, { product: 'frozen' }));
  assert.throws(() => site.perform('load', scan('ice')), { code: 'wrong-zone' });
  assert.throws(() => site.perform('load', { ...scan('first-attached'), tag: 'tag-other' }), { code: 'state' });
  site.perform('load', scan('first-attached'));
  assert.throws(() => site.perform('load', scan('last-attached')), /later stops first/);
  site.perform('unload', { trip: 'first-attached', tag: 'tag-first-attached' });
  site.perform('load', scan('last-attached'));
  site.perform('load', scan('first-attached'));
  assert.throws(() => site.perform('unload', { trip: 'last-attached', tag: 'tag-last-attached' }), /most recently scanned/);
  assert.throws(() => site.perform('load', scan('heavy')), /insufficient/);
  const view = site.inspect('route', { route: 'morning' });
  assert.deepEqual(view.compartments[0].available, { grams: 10000, slots: 3 });
  assert.equal(view.counts.loaded, 2);
  site.perform('load', scan('ice', 'ice'));
  assert.deepEqual(site.inspect('trip', { trip: 'ice' }).compartment, 'ice');
  assert.throws(() => site.perform('depart', { route: 'morning', vehicle: 'van-4' }), /staged/);
  site.perform('release', { trip: 'heavy', tag: 'tag-heavy', reason: 'next-route' });
  assert.equal(site.perform('depart', { route: 'morning', vehicle: 'van-4' }).result.count, 3);
});

test('stops advance only with custody decisions and return requires all physical tags', (t) => {
  const site = rig(t);
  site.perform('create-route', route());
  site.perform('attach', tote('a', 31));
  site.perform('load', scan('a'));
  assert.throws(() => site.perform('depart', { route: 'morning', vehicle: 'wrong' }), { code: 'state' });
  site.perform('depart', { route: 'morning', vehicle: 'van-4' });
  assert.throws(() => site.perform('arrive', { route: 'morning', stop: 'west-shop' }), { code: 'state' });
  site.clock(10000);
  site.perform('arrive', { route: 'morning', stop: 'east-shop' });
  assert.throws(() => site.perform('leave', { route: 'morning', stop: 'east-shop' }), /waiting/);
  site.perform('refuse', { trip: 'a', tag: 'tag-a', store: 'east-shop', staff: 'clerk', reason: 'store-closed' });
  assert.equal(site.inspect('route', { route: 'morning' }).compartments[0].available.slots, 4);
  assert.equal(site.inspect('lot-custody', { lot: 'farm-17' }).locations[0].party, 'driver');
  site.perform('leave', { route: 'morning', stop: 'east-shop' });
  site.clock(20000);
  site.perform('arrive', { route: 'morning', stop: 'west-shop' });
  site.perform('leave', { route: 'morning', stop: 'west-shop' });
  const req = { route: 'morning', depot: 'county-depot' };
  assert.throws(() => site.perform('close-route', { ...req, tags: [] }), /exactly/);
  assert.throws(() => site.perform('close-route', { ...req, tags: ['tag-a', 'tag-a'] }), /exactly/);
  const closed = site.perform('close-route', { ...req, tags: ['tag-a'] });
  assert.deepEqual(closed.result.returned, ['tag-a']);
  assert.equal(site.inspect('equipment-history', { tag: 'tag-a' }).activeTrip, null);
  assert.equal(site.inspect('lot-custody', { lot: 'farm-17' }).locations[0].party, 'depot');
  assert.equal(site.perform('create-route', route('afternoon')).result.vehicle, 'van-4');
});

test('placement preview does not reserve space and checks ordered hypothetical scans', (t) => {
  const site = rig(t);
  site.perform('create-route', route());
  site.perform('attach', tote('first', 7));
  site.perform('attach', tote('second', 9, { store: 'west-shop' }));
  const request = { route: 'morning', trips: ['first', 'second'] };
  const view = site.inspect('placement', request);
  assert.equal(view.available[0].options.find(({ compartment }) => compartment === 'ice').reason, 'zone');
  assert.equal(view.available[0].options.find(({ compartment }) => compartment === 'cold').remaining.slots, 4);
  const order = [{ trip: 'first', compartment: 'cold' }, { trip: 'second', compartment: 'cold' }];
  const denied = site.inspect('placement', { ...request, placed: order });
  assert.equal(denied.feasible, false);
  assert.equal(denied.failedAt, 1);
  assert.equal(denied.reason, 'unload-order');
  const planned = site.inspect('placement', { ...request, placed: order.reverse() });
  assert.equal(planned.feasible, true);
  assert.deepEqual(planned.assignments.map(({ trip }) => trip), ['second', 'first']);
  assert.deepEqual(planned.available.map(({ alreadyPlaced }) => alreadyPlaced), [true, true]);
  assert.equal(site.inspect('route', { route: 'morning' }).counts.loaded, 0);
});

test('stable operation receipt can be retried but cannot act on another command', (t) => {
  const site = rig(t);
  const initial = site.perform('create-route', route(), 'client-a');
  site.restart();
  site.clock(5000);
  assert.deepEqual(site.perform('create-route', route(), 'client-a'), { duplicate: true, result: initial.result });
  assert.throws(() => site.perform('create-route', route('morning', 'new-van'), 'client-a'), { code: 'operation-conflict' });
  assert.throws(() => site.perform('attach', tote('a', 5), 'client-a'), { code: 'operation-conflict' });
  assert.equal(site.inspect('journal', { route: 'morning' }).items.length, 1);
});

