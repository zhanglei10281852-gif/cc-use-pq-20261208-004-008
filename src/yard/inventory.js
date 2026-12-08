import { enumerate, id, int, object } from '../checks.js';
import { routeRow, routeSpec, tripRow, unusedVehicleSpace } from './manifest.js';

export const STATES = ['staged', 'loaded', 'removed', 'onboard', 'held', 'accepted', 'returning', 'returned'];

function project(trip) {
  return {
    trip: trip.id,
    route: trip.route,
    tag: trip.tag,
    logger: trip.logger,
    boot: trip.boot,
    product: trip.product,
    lot: trip.lot,
    store: trip.store,
    grams: trip.weight,
    slots: trip.space,
    state: trip.state,
    compartment: trip.compartment,
    attachedAt: trip.attached_at,
    loadedAt: trip.loaded_at,
    receivedAt: trip.received_at,
    doneAt: trip.done_at
  };
}

export function tripInfo(db, input) {
  object(input, ['trip']);
  return project(tripRow(db, input.trip));
}

export function routeInfo(db, input) {
  object(input, ['route']);
  const route = routeRow(db, input.route);
  const spec = routeSpec(route);
  const counts = Object.fromEntries(STATES.map((state) => [state, 0]));
  for (const { state, total } of db.all('SELECT state,count(*) AS total FROM trips WHERE route=? GROUP BY state', route.id)) {
    counts[state] = total;
  }
  const compartments = spec.compartments.map((item) => ({
    ...item,
    available: unusedVehicleSpace(db, route.id, item)
  }));
  return {
    route: route.id,
    at: route.at,
    state: route.state,
    stoppedAt: spec.stops[route.stop] ?? null,
    waitingFor: route.state === 'moving' ? spec.stops[route.stop + 1] ?? null : null,
    vehicle: spec.vehicle,
    stops: spec.stops,
    compartments,
    counts
  };
}

export function lots(db, input) {
  object(input, ['lot'], ['state', 'after', 'limit']);
  const lot = id(input.lot, 'lot');
  const after = input.after === undefined ? '' : id(input.after, 'after');
  const limit = int(input.limit ?? 40, 'limit', 1, 100);
  const args = [lot, after];
  let filter = '';
  if (input.state !== undefined) {
    args.push(enumerate(input.state, STATES, 'state'));
    filter = ' AND state=?';
  }
  const rows = db.all('SELECT * FROM trips WHERE lot=? AND id>?' + filter + ' ORDER BY id LIMIT ?', ...args, limit + 1);
  const page = rows.slice(0, limit);
  return { lot, items: page.map(project), next: rows.length > limit ? page.at(-1).id : null };
}

