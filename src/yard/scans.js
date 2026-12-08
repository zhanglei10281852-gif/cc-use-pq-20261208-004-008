import { id, int, object, progress, reject } from '../checks.js';
import { productFor, routeRow, routeSpec, tripRow, unusedVehicleSpace } from './manifest.js';

function sameTag(trip, raw) {
  progress(trip.tag === id(raw, 'tag'), 'physical tag does not match this trip');
}

function compatibleStops(db, route, compartment, spec, trip, action) {
  const loads = db.all("SELECT id, store FROM trips WHERE route=? AND compartment=? AND state='loaded' ORDER BY load_order",
    route.id, compartment);
  const next = spec.stops.indexOf(trip.store);
  if (!loads.length) {
    return;
  }
  const last = loads.at(-1);
  if (action === 'load') {
    progress(next <= spec.stops.indexOf(last.store), 'load later stops first in this compartment');
  } else {
    progress(last.id === trip.id, 'unload the most recently scanned tote in this compartment first');
  }
}

export function load(db, input, now, config) {
  object(input, ['trip', 'tag', 'compartment']);
  const trip = tripRow(db, input.trip);
  sameTag(trip, input.tag);
  const route = routeRow(db, trip.route);
  progress(route.state === 'loading' && trip.state === 'staged', 'tote is not available to load');
  const spec = routeSpec(route);
  const compartment = spec.compartments.find((entry) => entry.id === id(input.compartment, 'compartment'));
  if (!compartment || productFor(config, trip.product).zone !== compartment.zone) {
    reject('wrong-zone', 'compartment is not compatible with product');
  }
  const open = unusedVehicleSpace(db, route.id, compartment);
  progress(open.grams >= trip.weight && open.slots >= trip.space, 'compartment has insufficient space or weight capacity');
  compatibleStops(db, route, compartment.id, spec, trip, 'load');
  db.run("UPDATE trips SET compartment=?,loaded_at=?,load_order=(SELECT coalesce(max(number),0)+1 FROM journal),state='loaded' WHERE id=?", compartment.id, now, trip.id);
  db.record(now, 'loaded', route.id, trip.id, { tag: trip.tag, compartment: compartment.id });
  return {
    trip: trip.id,
    state: 'loaded',
    remaining: { grams: open.grams - trip.weight, slots: open.slots - trip.space }
  };
}

export function unload(db, input, now) {
  object(input, ['trip', 'tag']);
  const trip = tripRow(db, input.trip);
  sameTag(trip, input.tag);
  const route = routeRow(db, trip.route);
  progress(route.state === 'loading' && trip.state === 'loaded', 'tote cannot be unloaded in current state');
  compatibleStops(db, route, trip.compartment, routeSpec(route), trip, 'unload');
  db.run("UPDATE trips SET compartment=NULL,loaded_at=NULL,load_order=NULL,state='staged' WHERE id=?", trip.id);
  db.record(now, 'unloaded', route.id, trip.id, { tag: trip.tag, compartment: trip.compartment });
  return { trip: trip.id, state: 'staged' };
}

export function release(db, input, now) {
  object(input, ['trip', 'tag', 'reason']);
  const trip = tripRow(db, input.trip);
  sameTag(trip, input.tag);
  const reason = id(input.reason, 'reason');
  progress(trip.state === 'staged', 'only a staged tote can be removed from a route');
  db.run("UPDATE trips SET done_at=?,state='removed' WHERE id=?", now, trip.id);
  db.record(now, 'removed', trip.route, trip.id, { tag: trip.tag, reason });
  return { trip: trip.id, state: 'removed' };
}

export function depart(db, input, now) {
  object(input, ['route', 'vehicle']);
  const route = routeRow(db, input.route);
  const spec = routeSpec(route);
  progress(route.state === 'loading', 'departure is only allowed once');
  progress(spec.vehicle === id(input.vehicle, 'vehicle'), 'incorrect vehicle');
  const rows = db.all('SELECT id,state,loaded_at FROM trips WHERE route=? AND done_at IS NULL', route.id);
  progress(rows.length && rows.every((trip) => trip.state === 'loaded' && trip.loaded_at <= now),
    'resolve all staged totes and scan loading before departure');
  db.run("UPDATE trips SET state='onboard' WHERE route=? AND state='loaded'", route.id);
  db.run("UPDATE routes SET state='moving',at=? WHERE id=?", now, route.id);
  db.record(now, 'departed', route.id, null, { vehicle: spec.vehicle, trips: rows.map((trip) => trip.id) });
  return { route: route.id, state: 'moving', count: rows.length };
}

export function arrive(db, input, now) {
  object(input, ['route', 'stop']);
  const route = routeRow(db, input.route);
  const stop = id(input.stop, 'stop');
  const spec = routeSpec(route);
  progress(route.state === 'moving' && route.at <= now, 'vehicle is not moving towards its next stop');
  const index = route.stop + 1;
  progress(spec.stops[index] === stop, 'scan the next scheduled stop');
  db.run("UPDATE routes SET state='at-stop',stop=?,at=? WHERE id=?", index, now, route.id);
  db.record(now, 'arrived', route.id, null, { stop, index });
  return { route: route.id, stop, index, state: 'at-stop' };
}

export function leave(db, input, now) {
  object(input, ['route', 'stop']);
  const route = routeRow(db, input.route);
  const stop = id(input.stop, 'stop');
  const config = routeSpec(route);
  progress(route.state === 'at-stop' && route.at <= now && config.stops[route.stop] === stop,
    'vehicle is not at the stated stop');
  const remainder = db.get("SELECT count(*) AS n FROM trips WHERE route=? AND store=? AND state='onboard'", route.id, stop);
  progress(!remainder.n, 'this stop still has totes waiting for a decision');
  const next = route.stop + 1 < config.stops.length ? 'moving' : 'returning';
  db.run('UPDATE routes SET state=?,at=? WHERE id=?', next, now, route.id);
  db.record(now, 'left-stop', route.id, null, { stop, state: next });
  return { route: route.id, stop, state: next };
}

export function closeRoute(db, input, now, config) {
  object(input, ['route', 'depot', 'tags']);
  const route = routeRow(db, input.route);
  progress(route.state === 'returning' && route.at <= now, 'finish all stops before depot check-in');
  progress(config.depot === id(input.depot, 'depot'), 'incorrect return depot');
  const expected = db.all("SELECT id,tag FROM trips WHERE route=? AND state='returning' ORDER BY tag", route.id);
  const submitted = Array.isArray(input.tags) ? input.tags.map((tag) => id(tag, 'tag')).sort() : [];
  progress(Array.isArray(input.tags) && submitted.length === expected.length
    && expected.every((entry, i) => entry.tag === submitted[i]), 'return requires exactly the totes still with the driver');
  for (const { id: trip, tag } of expected) {
    db.run("UPDATE trips SET state='returned',done_at=? WHERE id=?", now, trip);
    db.record(now, 'return-confirmed', route.id, trip, { tag });
  }
  db.run("UPDATE routes SET state='closed',closed_at=?,at=? WHERE id=?", now, now, route.id);
  db.record(now, 'route-closed', route.id, null, { returned: submitted });
  return { route: route.id, state: 'closed', returned: submitted };
}

