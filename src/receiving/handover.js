import { array, canonical, enumerate, hash, id, int, object, progress, requireRow, unique } from '../checks.js';
import { routeRow, routeSpec, tripRow } from '../yard/manifest.js';
import { remember } from './qualification.js';

function checkStop(route, store, now) {
  const spec = routeSpec(route);
  progress(route.state === 'at-stop' && spec.stops[route.stop] === store && route.at <= now,
    'vehicle is not at the receiving store');
}

function readTags(db, route, store, items) {
  const tags = unique(array(items, 'scanned tags', 256).map((tag) => id(tag, 'tag')), 'tag');
  return tags.map((tag) => {
    const trip = requireRow(db.get("SELECT * FROM trips WHERE tag=? AND done_at IS NULL", tag), 'active-tag');
    progress(trip.route === route && trip.store === store && trip.state === 'onboard',
      'scanned tote is not onboard for this store');
    return trip;
  });
}

function decision(db, trip, arrival, now, config) {
  const { revision, evidence } = remember(db, trip, arrival, now, config);
  const state = evidence.state === 'qualified' ? 'accepted' : 'held';
  db.run('UPDATE trips SET state=?,received_at=?,done_at=? WHERE id=?',
    state, arrival, state === 'accepted' ? now : null, trip.id);
  db.record(now, 'tote-' + state, trip.route, trip.id, {
    store: trip.store, tag: trip.tag, assessment: revision, outcome: evidence.state
  });
  return { trip: trip.id, tag: trip.tag, lot: trip.lot, state, qualification: evidence.state, revision, digest: evidence.digest };
}

export function handover(db, input, now, config) {
  object(input, ['receipt', 'route', 'store', 'staff', 'tags']);
  const route = routeRow(db, input.route);
  const store = id(input.store, 'store');
  const staff = id(input.staff, 'staff');
  const receipt = id(input.receipt, 'receipt');
  progress(!db.get('SELECT 1 FROM handovers WHERE id=?', receipt), 'receipt id already identifies another handover');
  checkStop(route, store, now);
  const arrivals = readTags(db, route.id, store, input.tags);
  const items = arrivals.map((trip) => decision(db, trip, route.at, now, config));
  const body = { receipt, route: route.id, store, staff, arrivedAt: route.at, recordedAt: now, items };
  const result = { ...body, digest: hash(canonical(body)) };
  db.run('INSERT INTO handovers(id,route,stop,at,receipt) VALUES (?,?,?,?,?)',
    receipt, route.id, route.stop, now, canonical(result));
  db.record(now, 'handover-recorded', route.id, null, { receipt, store, items });
  return result;
}

export function decideHold(db, input, now, config) {
  object(input, ['trip', 'store', 'tag', 'action', 'staff'], ['reason']);
  const trip = tripRow(db, input.trip);
  const store = id(input.store, 'store');
  const tag = id(input.tag, 'tag');
  const staff = id(input.staff, 'staff');
  const action = enumerate(input.action, ['review', 'return'], 'hold action');
  progress(trip.state === 'held' && trip.store === store && trip.tag === tag && trip.received_at <= now,
    'hold does not belong to this store and tote');
  const route = routeRow(db, trip.route);
  const assessment = remember(db, trip, trip.received_at, now, config);
  let state = 'held';
  if (action === 'return') {
    checkStop(route, store, now);
    id(input.reason, 'return reason');
    state = 'returning';
  } else {
    progress(input.reason === undefined, 'review does not use a return reason');
    if (assessment.evidence.state === 'qualified') {
      state = 'accepted';
    }
  }
  db.run('UPDATE trips SET state=?,done_at=? WHERE id=?', state, state === 'accepted' ? now : null, trip.id);
  const result = {
    trip: trip.id, tag, state, staff, store, at: now, qualification: assessment.evidence.state,
    revision: assessment.revision, digest: assessment.evidence.digest, reason: input.reason ?? null
  };
  db.record(now, 'hold-' + action, trip.route, trip.id, result);
  return result;
}

export function refuseAtStop(db, input, now) {
  object(input, ['trip', 'tag', 'store', 'staff', 'reason']);
  const trip = tripRow(db, input.trip);
  const store = id(input.store, 'store');
  const route = routeRow(db, trip.route);
  checkStop(route, store, now);
  progress(trip.state === 'onboard' && store === trip.store && id(input.tag, 'tag') === trip.tag,
    'cannot refuse a tote which is not due here');
  const result = {
    trip: trip.id, tag: trip.tag, state: 'returning', store,
    staff: id(input.staff, 'staff'), reason: id(input.reason, 'reason'), at: now
  };
  db.run("UPDATE trips SET state='returning' WHERE id=?", trip.id);
  db.record(now, 'delivery-refused', route.id, trip.id, result);
  return result;
}

export function receiptInfo(db, input) {
  object(input, ['receipt']);
  const receipt = id(input.receipt, 'receipt');
  const row = requireRow(db.get('SELECT receipt FROM handovers WHERE id=?', receipt), 'receipt');
  return JSON.parse(row.receipt);
}

export function journal(db, input) {
  object(input, ['route'], ['after', 'limit']);
  const route = routeRow(db, input.route);
  const after = int(input.after ?? 0, 'after');
  const limit = int(input.limit ?? 50, 'limit', 1, 100);
  const rows = db.all('SELECT * FROM journal WHERE route=? AND number>? ORDER BY number LIMIT ?', route.id, after, limit + 1);
  const page = rows.slice(0, limit);
  return {
    items: page.map((entry) => ({ ...entry, payload: JSON.parse(entry.payload) })),
    next: rows.length > limit ? page.at(-1).number : null
  };
}

