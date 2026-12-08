import { array, canonical, enumerate, id, int, object, progress, reject, requireRow, unique } from '../checks.js';

export function configure(db, input, now) {
  object(input, ['depot', 'stores', 'products', 'clockLead']);
  const stores = unique(array(input.stores, 'stores', 48).map((value) => id(value, 'store')), 'store');
  const products = array(input.products, 'products', 24).map((item) => {
    object(item, ['id', 'zone', 'min', 'max', 'gap', 'excursion']);
    const min = int(item.min, 'minimum temperature', -5000, 6000);
    const max = int(item.max, 'maximum temperature', min + 1, 6000);
    return {
      id: id(item.id, 'product'),
      zone: id(item.zone, 'zone'),
      min,
      max,
      gap: int(item.gap, 'sample gap', 1000, 3600000),
      excursion: int(item.excursion, 'excursion time', 0, 21600000)
    };
  });
  unique(products.map((product) => product.id), 'product');
  const spec = {
    depot: id(input.depot, 'depot'),
    stores,
    products,
    clockLead: int(input.clockLead, 'clock tolerance', 0, 60000)
  };
  if (stores.includes(spec.depot)) {
    reject('input', 'depot cannot be a receiving store');
  }
  const previous = db.get('SELECT spec FROM deployments WHERE id=1');
  if (previous) {
    progress(previous.spec === canonical(spec), 'deployment is already configured');
    return { created: false, spec };
  }
  db.run('INSERT INTO deployments VALUES (1,?)', canonical(spec));
  db.record(now, 'configured', null, null, { depot: spec.depot });
  return { created: true, spec };
}

export function settings(db) {
  const row = db.get('SELECT spec FROM deployments WHERE id=1');
  if (!row) {
    reject('unconfigured', 'configure the depot before operating', 409);
  }
  return JSON.parse(row.spec);
}

export function routeRow(db, route) {
  return requireRow(db.get('SELECT * FROM routes WHERE id=?', id(route, 'route')), 'route');
}

export function tripRow(db, trip) {
  return requireRow(db.get('SELECT * FROM trips WHERE id=?', id(trip, 'trip')), 'trip');
}

export function routeSpec(route) {
  return JSON.parse(route.spec);
}

export function productFor(config, value) {
  return requireRow(config.products.find((p) => p.id === id(value, 'product')), 'product');
}

function compartmentFor(compartment, zones) {
  object(compartment, ['id', 'zone', 'grams', 'slots']);
  return {
    id: id(compartment.id, 'compartment'),
    zone: enumerate(compartment.zone, zones, 'compartment zone'),
    grams: int(compartment.grams, 'compartment grams', 100, 5000000),
    slots: int(compartment.slots, 'compartment slots', 1, 256)
  };
}

export function createRoute(db, input, now, config) {
  object(input, ['route', 'vehicle', 'stops', 'compartments']);
  const route = id(input.route, 'route');
  const vehicle = id(input.vehicle, 'vehicle');
  const stops = unique(array(input.stops, 'stops', 32).map(
    (store) => enumerate(store, config.stores, 'stop')
  ), 'stop');
  const zones = config.products.map((product) => product.zone);
  const compartments = array(input.compartments, 'compartments', 16).map((item) => compartmentFor(item, zones));
  unique(compartments.map((item) => item.id), 'compartment');
  const spec = { vehicle, stops, compartments };
  progress(!db.get('SELECT 1 FROM routes WHERE id=?', route), 'route id already exists');
  const active = db.all("SELECT spec FROM routes WHERE state <> 'closed'");
  progress(!active.some(({ spec: saved }) => JSON.parse(saved).vehicle === vehicle), 'vehicle has an active route');
  db.run("INSERT INTO routes(id,spec,state,at) VALUES (?,?,'loading',?)", route, canonical(spec), now);
  db.record(now, 'route-created', route, null, spec);
  return { route, ...spec, state: 'loading' };
}

export function attach(db, input, now, config) {
  object(input, ['route', 'trip', 'tag', 'logger', 'boot', 'store', 'product', 'lot', 'grams', 'slots']);
  const route = routeRow(db, input.route);
  progress(route.state === 'loading', 'labels can only be attached before route departure');
  const spec = routeSpec(route);
  const product = productFor(config, input.product);
  const trip = id(input.trip, 'trip');
  const tag = id(input.tag, 'tag');
  const logger = int(input.logger, 'logger serial', 1, 0xffffffff);
  const boot = int(input.boot, 'logger boot', 1, 0xffff);
  const store = enumerate(input.store, spec.stops, 'destination');
  const lot = id(input.lot, 'lot');
  const weight = int(input.grams, 'load grams', 100, 5000000);
  const space = int(input.slots, 'tote slots', 1, 256);
  progress(spec.compartments.some((c) => c.zone === product.zone && c.grams >= weight && c.slots >= space),
    'no compatible compartment can carry this tote');
  progress(!db.get('SELECT 1 FROM trips WHERE id=?', trip), 'trip id already exists');
  progress(!db.get('SELECT 1 FROM trips WHERE tag=? AND done_at IS NULL', tag), 'tag has an active trip');
  progress(!db.get('SELECT 1 FROM trips WHERE logger=? AND done_at IS NULL', logger), 'logger has an active trip');
  progress(!db.get('SELECT 1 FROM trips WHERE logger=? AND boot=?', logger, boot), 'logger boot is already bound');
  db.run("INSERT INTO trips(id,route,tag,logger,boot,attached_at,store,lot,product,weight,space,state) VALUES (?,?,?,?,?,?,?,?,?,?,?,'staged')",
    trip, route.id, tag, logger, boot, now, store, lot, product.id, weight, space);
  db.record(now, 'logger-attached', route.id, trip, { tag, logger, boot, store, lot });
  return { trip, tag, logger, boot, attachedAt: now, state: 'staged' };
}

export function unusedVehicleSpace(db, route, compartment) {
  const load = db.get(
    "SELECT coalesce(sum(weight),0) AS grams, coalesce(sum(space),0) AS slots"
    + " FROM trips WHERE route=? AND compartment=? AND state IN ('loaded','onboard','returning')",
    route, compartment.id
  );
  return { grams: compartment.grams - load.grams, slots: compartment.slots - load.slots };
}

