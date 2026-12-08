import { array, canonical, hash, id, int, object, progress, reject, requireRow } from '../checks.js';

const ACTIONS = ['load', 'unload', 'release', 'arrive', 'leave', 'handover', 'refuse', 'decide-hold'];
const MAX_SCANS = 64;

function command(record) {
  object(record, ['action', 'operation', 'input']);
  if (!ACTIONS.includes(record.action)) {
    reject('scanner-action', 'the requested action is not available for a handheld batch');
  }
  id(record.operation, 'operation id');
  if (!record.input || typeof record.input !== 'object' || Array.isArray(record.input)) {
    reject('scanner-input', 'handheld action requires an input object');
  }
  return record;
}

function checkReplay(previous, fingerprint, scanner, batch) {
  progress(previous.fingerprint === fingerprint && previous.scanner === scanner && previous.number === batch,
    'handheld batch already identifies different scans');
  return { duplicate: true, result: JSON.parse(previous.result) };
}

export function applyBatch(db, input, now, execute) {
  object(input, ['scanner', 'batch', 'scans']);
  const scanner = id(input.scanner, 'scanner');
  const number = int(input.batch, 'batch sequence', 0, 0xffffffff);
  const scans = array(input.scans, 'scans', MAX_SCANS).map(command);
  const fingerprint = hash(canonical(scans));
  const previous = db.get('SELECT * FROM scanner_batches WHERE scanner=? AND number=?', scanner, number);
  if (previous) {
    return checkReplay(previous, fingerprint, scanner, number);
  }
  const last = db.get('SELECT max(number) AS number FROM scanner_batches WHERE scanner=?', scanner).number;
  if (number !== (last === null ? 0 : last + 1)) {
    reject('scanner-gap', 'submit the preceding handheld batch first', 409);
  }
  const items = [];
  for (const scan of scans) {
    try {
      items.push({ operation: scan.operation, ...execute(scan.action, scan) });
    } catch (error) {
      if (typeof error.code === 'string' && error.status >= 400 && error.status < 500) {
        reject('scanner-rejected', 'scan ' + (items.length + 1) + ' (' + scan.operation + '): ' + error.message, error.status);
      }
      throw error;
    }
  }
  const result = { scanner, number, at: now, fingerprint, items };
  db.run('INSERT INTO scanner_batches(scanner,number,fingerprint,at,result) VALUES (?,?,?,?,?)',
    scanner, number, fingerprint, now, canonical(result));
  db.record(now, 'scanner-batch', null, null, { scanner, number, operations: items.map((item) => item.operation) });
  return { duplicate: false, result };
}

export function scannerBatch(db, input) {
  object(input, ['scanner', 'batch']);
  const scanner = id(input.scanner, 'scanner');
  const number = int(input.batch, 'batch sequence', 0, 0xffffffff);
  const saved = requireRow(db.get('SELECT result FROM scanner_batches WHERE scanner=? AND number=?', scanner, number),
    'scanner-batch');
  return JSON.parse(saved.result);
}

export function scannerProgress(db, input) {
  object(input, ['scanner'], ['after', 'limit']);
  const scanner = id(input.scanner, 'scanner');
  const after = int(input.after ?? -1, 'after', -1, 0xffffffff);
  const limit = int(input.limit ?? 20, 'limit', 1, 100);
  const rows = db.all('SELECT number,at,fingerprint FROM scanner_batches WHERE scanner=? AND number>? ORDER BY number LIMIT ?',
    scanner, after, limit + 1);
  const highest = db.get('SELECT max(number) AS max FROM scanner_batches WHERE scanner=?', scanner).max;
  const items = rows.slice(0, limit);
  return {
    scanner, highest, expected: highest === null ? 0 : highest === 0xffffffff ? null : highest + 1,
    items, next: rows.length > limit ? items.at(-1).number : null
  };
}

