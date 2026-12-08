import { array, id, object, progress, unique } from '../checks.js';
import { productFor, routeRow, routeSpec, tripRow, unusedVehicleSpace } from './manifest.js';

function eligibility(spec, config, record, remaining) {
  const product = productFor(config, record.product);
  const index = spec.stops.indexOf(record.store);
  return spec.compartments.map((compartment) => {
    const cargo = remaining.get(compartment.id);
    if (compartment.zone !== product.zone) {
      return { compartment: compartment.id, reason: 'zone' };
    }
    if (cargo.grams < record.weight || cargo.slots < record.space) {
      return { compartment: compartment.id, reason: 'capacity' };
    }
    if (cargo.lastStop !== null && index > cargo.lastStop) {
      return { compartment: compartment.id, reason: 'unload-order' };
    }
    return {
      compartment: compartment.id,
      remaining: { grams: cargo.grams - record.weight, slots: cargo.slots - record.space },
      lastStop: index
    };
  });
}

export function placementPreview(db, input, config) {
  object(input, ['route', 'trips'], ['placed']);
  const route = routeRow(db, input.route);
  progress(route.state === 'loading', 'loading preview requires a vehicle in the yard');
  const spec = routeSpec(route);
  const trips = unique(array(input.trips, 'trips', 100).map((trip) => id(trip, 'trip')), 'trip');
  const proposal = input.placed === undefined ? [] : array(input.placed, 'proposed scans', 100);
  const selected = new Set();
  const remaining = new Map(spec.compartments.map((compartment) => {
    const last = db.get("SELECT store FROM trips WHERE route=? AND compartment=? AND state='loaded' ORDER BY load_order DESC LIMIT 1",
      route.id, compartment.id);
    const capacity = unusedVehicleSpace(db, route.id, compartment);
    return [compartment.id, { ...capacity, lastStop: last ? spec.stops.indexOf(last.store) : null }];
  }));
  function candidate(tripId) {
    const trip = tripRow(db, tripId);
    progress(trip.route === route.id && trip.state === 'staged', 'preview only accepts staged totes on this route');
    return trip;
  }
  const assignments = [];
  for (const step of proposal) {
    object(step, ['trip', 'compartment']);
    const trip = candidate(step.trip);
    const compartment = id(step.compartment, 'compartment');
    progress(!selected.has(trip.id), 'a tote appears twice in the proposal');
    const entry = eligibility(spec, config, trip, remaining).find((item) => item.compartment === compartment);
    if (!entry || entry.reason) {
      return { route: route.id, feasible: false, failedAt: assignments.length, trip: trip.id,
        reason: entry?.reason ?? 'unknown-compartment', assignments };
    }
    selected.add(trip.id);
    remaining.set(compartment, { ...entry.remaining, lastStop: entry.lastStop });
    assignments.push({ trip: trip.id, compartment, remaining: entry.remaining });
  }
  const available = trips.map((key) => {
    const trip = candidate(key);
    if (selected.has(key)) {
      return { trip: key, alreadyPlaced: true, options: [] };
    }
    return { trip: key, alreadyPlaced: false, options: eligibility(spec, config, trip, remaining) };
  });
  return { route: route.id, feasible: true, assignments, available };
}

