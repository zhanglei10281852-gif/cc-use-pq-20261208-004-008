import { DockDb } from '../store/dock-db.js';
import { id, int, object, reject } from '../checks.js';
import { configure, settings, createRoute, attach } from '../yard/manifest.js';
import { arrive, closeRoute, depart, leave, load, release, unload } from '../yard/scans.js';
import { lotCustody, toteHistory } from '../yard/trace.js';
import { lots, routeInfo, tripInfo } from '../yard/inventory.js';
import { archivePage, pageBytes, pagesForTrip } from '../telemetry/archive.js';
import { assessmentHistory } from '../receiving/qualification.js';
import { decideHold, handover, journal, receiptInfo, refuseAtStop } from '../receiving/handover.js';
import { desk } from '../receiving/desk.js';
import { exportHandover } from '../receiving/portable.js';
import { placementPreview } from '../yard/planning.js';
import { applyBatch, scannerBatch, scannerProgress } from './scanner.js';

const MUTATIONS = new Map(Object.entries({
  'create-route': createRoute, attach, load, unload, release, depart, arrive, leave,
  'close-route': closeRoute, handover, 'decide-hold': decideHold, refuse: refuseAtStop
}));

const QUERIES = new Map(Object.entries({
  trip: tripInfo, route: routeInfo, lot: lots, 'lot-custody': lotCustody, 'equipment-history': toteHistory, pages: pagesForTrip, page: pageBytes,
  assessment: assessmentHistory, receipt: receiptInfo, journal, proof: exportHandover,
  desk, placement: placementPreview, 'scanner-batch': scannerBatch, scanner: scannerProgress
}));

export class ColdDock {
  constructor(path, clock = Date.now) {
    this.db = new DockDb(path);
    this.clock = clock;
  }

  now() {
    return int(this.clock(), 'clock');
  }

  configure(data) {
    return this.db.write(() => configure(this.db, data, this.now()));
  }

  apply(action, request) {
    return this.db.write(() => {
      const config = settings(this.db);
      const now = this.now();
      if (action === 'scanner-batch') {
        object(request, ['operation', 'input']);
        const key = id(request.operation, 'operation id');
        const batch = this.db.once(action, key, request.input,
          () => applyBatch(this.db, request.input, now, (name, scan) => this.runCommand(name, {
            operation: scan.operation, input: scan.input
          }, config, now)));
        return { duplicate: batch.duplicate || batch.result.duplicate, result: batch.result.result };
      }
      return this.runCommand(action, request, config, now);
    });
  }

  runCommand(action, request, config, now) {
    const operation = MUTATIONS.get(action);
    if (!operation) {
      reject('command', 'unknown operation', 404);
    }
    object(request, ['operation', 'input']);
    const operationId = id(request.operation, 'operation id');
    return this.db.once(action, operationId, request.input, () => operation(this.db, request.input, now, config));
  }

  page(bytes) {
    return this.db.write(() => archivePage(this.db, bytes, this.now(), settings(this.db)));
  }

  query(kind, input) {
    const handler = QUERIES.get(kind);
    if (!handler) {
      reject('query', 'unknown data query', 404);
    }
    return this.db.read(() => handler(this.db, input, settings(this.db), this.now()));
  }

  close() {
    this.db.close();
  }
}

