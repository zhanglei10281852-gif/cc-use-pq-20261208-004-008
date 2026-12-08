import { id, int, object, progress } from '../checks.js';
import { routeRow, routeSpec } from './manifest.js';

function custody(trip, route) {
  if (['accepted', 'held'].includes(trip.state)) {
    return { at: trip.store, party: 'store' };
  }
  if (['onboard', 'returning', 'loaded'].includes(trip.state)) {
    return { at: route.vehicle, party: 'driver', compartment: trip.compartment };
  }
  return { at: route.depot, party: 'depot' };
}

function location(db, trip, depot) {
  const route = routeSpec(routeRow(db, trip.route));
  return custody(trip, { ...route, depot });
}

function visit(db, trip, config) {
  return {
    trip: trip.id,
    route: trip.route,
    tag: trip.tag,
    logger: trip.logger,
    boot: trip.boot,
    lot: trip.lot,
    store: trip.store,
    state: trip.state,
    custody: location(db, trip, config.depot),
    attachedAt: trip.attached_at,
    active: trip.done_at === null
  };
}

export function toteHistory(db, input, config) {
  object(input, [], ['tag', 'logger', 'after', 'limit']);
  const tagLookup = input.tag !== undefined;
  progress(tagLookup !== (input.logger !== undefined), 'choose a physical tag or a logger serial');
  const selector = tagLookup ? id(input.tag, 'tag') : int(input.logger, 'logger', 1, 0xffffffff);
  const after = int(input.after ?? 0, 'after trip ordinal');
  const limit = int(input.limit ?? 20, 'limit', 1, 100);
  const match = tagLookup ? 'tag' : 'logger';
  const rows = db.all('SELECT rowid AS ordinal,* FROM trips WHERE ' + match + '=? AND rowid>? ORDER BY rowid LIMIT ?',
    selector, after, limit + 1);
  const page = rows.slice(0, limit);
  const active = db.get('SELECT id FROM trips WHERE ' + match + '=? AND done_at IS NULL', selector);
  return {
    [match]: selector, activeTrip: active?.id ?? null,
    items: page.map((trip) => ({ ...visit(db, trip, config), ordinal: trip.ordinal })),
    next: rows.length > limit ? page.at(-1).ordinal : null
  };
}

export function lotCustody(db, input, config) {
  object(input, ['lot']);
  const lot = id(input.lot, 'lot');
  const routes = new Map();
  const items = db.all('SELECT route, store, compartment, state, count(*) AS count, sum(weight) AS grams'
    + ' FROM trips WHERE lot=? GROUP BY route,store,compartment,state ORDER BY route, store, compartment, state', lot);
  const locations = new Map();
  for (const item of items) {
    if (!routes.has(item.route)) {
      routes.set(item.route, { ...routeSpec(routeRow(db, item.route)), depot: config.depot });
    }
    const selected = custody(item, routes.get(item.route));
    const key = [selected.party, selected.at, item.state].join('/');
    const total = locations.get(key) ?? {
      at: selected.at, party: selected.party, state: item.state, totes: 0, grams: 0
    };
    total.grams += item.grams;
    total.totes += item.count;
    locations.set(key, total);
  }
  return { lot, locations: [...locations.values()] };
}

