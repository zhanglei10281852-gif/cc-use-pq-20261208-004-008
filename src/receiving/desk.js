import { enumerate, id, int, object } from '../checks.js';
import { routeRow, routeSpec } from '../yard/manifest.js';

function pendingLine(db, row, now) {
  const last = db.get('SELECT revision,state,at FROM assessments WHERE trip=? ORDER BY revision DESC LIMIT 1', row.id);
  const pages = db.get('SELECT count(*) AS count, max(received_at) AS most_recent FROM pages WHERE trip=?', row.id);
  const attached = db.get('SELECT tag,logger,boot,received_at,attached_at FROM trips WHERE id=?', row.id);
  let nextAction = row.state === 'onboard' ? 'scan-at-stop' : 'driver-return';
  if (row.state === 'held') {
    nextAction = pages.most_recent !== null && pages.most_recent > last.at ? 'review-new-evidence'
      : last.state === 'excursion' ? 'confirm-disposition' : 'request-records';
  }
  return {
    trip: row.id,
    tag: attached.tag,
    store: row.store,
    state: row.state,
    lot: row.lot,
    nextAction,
    logger: { serial: attached.logger, boot: attached.boot, pages: pages.count, lastPageAt: pages.most_recent },
    assessment: last ? { revision: last.revision, state: last.state, at: last.at } : null,
    ageMs: Math.max(0, now - (attached.received_at ?? attached.attached_at))
  };
}

export function desk(db, input, config, now) {
  object(input, ['route'], ['store', 'after', 'limit']);
  const route = routeRow(db, input.route);
  const spec = routeSpec(route);
  const after = input.after === undefined ? '' : id(input.after, 'after');
  const limit = int(input.limit ?? 20, 'limit', 1, 100);
  const store = input.store === undefined ? null : enumerate(input.store, spec.stops, 'store');
  const rows = db.all("SELECT id,state,store,lot FROM trips WHERE route=? AND id>? "
    + "AND state IN ('onboard','held','returning') AND (? IS NULL OR store=?) ORDER BY id LIMIT ?",
    route.id, after, store, store, limit + 1);
  const page = rows.slice(0, limit);
  return {
    route: route.id,
    state: route.state,
    stop: spec.stops[route.stop] ?? null,
    items: page.map((row) => pendingLine(db, row, now)),
    next: rows.length > limit ? page.at(-1).id : null
  };
}

