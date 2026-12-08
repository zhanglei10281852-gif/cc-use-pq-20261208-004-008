import { array, canonical, hash, id, int, object, progress, reject, requireRow, unique } from '../checks.js';
import { decodePage, MAX_PAGE } from '../telemetry/page.js';
import { tripRow } from '../yard/manifest.js';
import { qualify } from './qualification.js';
import { receiptInfo } from './handover.js';

const PAGE_LIMIT = 256;

function pageForVerification(db, trip, sequence) {
  const row = requireRow(db.get('SELECT raw,hash,received_at FROM pages WHERE trip=? AND sequence=?',
    trip, sequence), 'page');
  const buffer = Buffer.from(row.raw);
  if (hash(buffer) !== row.hash) {
    reject('archive-integrity', 'cannot export a page with a bad digest', 500);
  }
  return { sequence, fingerprint: row.hash, receivedAt: row.received_at, bytes: buffer.toString('base64') };
}

export function exportHandover(db, query) {
  object(query, ['receipt', 'trip']);
  const receipt = receiptInfo(db, { receipt: query.receipt });
  const trip = tripRow(db, query.trip);
  const line = requireRow(receipt.items.find((entry) => entry.trip === trip.id), 'receipt-line');
  const row = requireRow(db.get('SELECT evidence,at FROM assessments WHERE trip=? AND revision=?',
    trip.id, line.revision), 'assessment');
  const assessment = { ...JSON.parse(row.evidence), issuedAt: row.at };
  const pages = assessment.pages.map(({ sequence }) => pageForVerification(db, trip.id, sequence));
  const payload = {
    version: 1,
    logger: { serial: trip.logger, boot: trip.boot, attachedAt: trip.attached_at },
    receipt,
    line: trip.id,
    assessment,
    pages
  };
  const bundle = { payload, sha256: hash(canonical(payload)) };
  verifyHandover(bundle);
  return bundle;
}

function checkPage(entry, logger, issuedAt) {
  object(entry, ['sequence', 'fingerprint', 'receivedAt', 'bytes']);
  int(entry.sequence, 'sequence', 0, 0xffff);
  int(entry.receivedAt, 'arrival time', 0, issuedAt);
  if (typeof entry.bytes !== 'string' || entry.bytes.length > 4 * Math.ceil(MAX_PAGE / 3)) {
    reject('proof-page', 'page encoding is invalid');
  }
  const bytes = Buffer.from(entry.bytes, 'base64');
  progress(bytes.toString('base64') === entry.bytes && hash(bytes) === entry.fingerprint, 'page fingerprint differs');
  const decoded = decodePage(bytes);
  progress(decoded.logger === logger.serial && decoded.boot === logger.boot
    && decoded.sequence === entry.sequence, 'page belongs to another logger or sequence');
  return decoded;
}

function proofReadings(pages, logger, at, pointers, from, to) {
  const rows = new Map();
  unique(pages.map(({ sequence }) => sequence), 'proof page');
  for (const entry of pages) {
    const decoded = checkPage(entry, logger, at);
    for (const { tick, temperature, flag } of decoded.readings) {
      const saved = rows.get(tick);
      progress(!saved || (saved.temperature === temperature && saved.flag === flag),
        'different measurements share one tick');
      if (!saved || pointers.get(tick) === entry.sequence) {
        rows.set(tick, { sequence: entry.sequence, sampledAt: logger.attachedAt + tick, temperature, flag });
      }
    }
  }
  const ordered = [...rows.values()].sort((a, b) => a.sampledAt - b.sampledAt);
  const head = ordered.findLast((row) => row.sampledAt <= from);
  const inside = ordered.filter((row) => row.sampledAt > from && row.sampledAt < to);
  return head ? [head, ...inside] : inside;
}

export function verifyHandover(bundle) {
  object(bundle, ['payload', 'sha256']);
  progress(hash(canonical(bundle.payload)) === bundle.sha256, 'bundle digest differs');
  const data = object(bundle.payload, ['version', 'logger', 'receipt', 'line', 'assessment', 'pages']);
  progress(data.version === 1, 'unsupported proof version');
  const { logger, receipt, assessment } = data;
  object(logger, ['serial', 'boot', 'attachedAt']);
  int(logger.serial, 'logger serial', 1, 0xffffffff);
  int(logger.boot, 'boot', 1, 0xffff);
  int(logger.attachedAt, 'attachment time');
  const { digest: receiptDigest, ...body } = receipt;
  progress(hash(canonical(body)) === receiptDigest, 'handover receipt digest differs');
  const line = requireRow(array(receipt.items, 'receipt lines', 256).find((entry) => entry.trip === id(data.line)), 'receipt-line');
  const { digest: assessmentDigest, issuedAt, ...evidence } = assessment;
  progress(hash(canonical(evidence)) === assessmentDigest && assessmentDigest === line.digest
    && line.trip === assessment.trip && line.qualification === assessment.state, 'assessment does not match receipt');
  int(issuedAt, 'evidence date', 0, receipt.recordedAt);
  int(assessment.from, 'start time', logger.attachedAt, assessment.to);
  int(assessment.to, 'end time', assessment.from, receipt.arrivedAt);
  const pages = array(data.pages, 'pages', PAGE_LIMIT, 0);
  const bySequence = new Map(pages.map((entry) => [entry.sequence, entry.fingerprint]));
  for (const { sequence, hash: fingerprint } of array(assessment.pages, 'active pages', PAGE_LIMIT, 0)) {
    progress(bySequence.get(sequence) === fingerprint, 'assessment refers to a different page digest');
  }
  progress(pages.length === assessment.pages.length, 'extra page does not belong to this proof');
  const readingPointers = new Map(assessment.readings.map(({ tick, sequence }) => [tick, sequence]));
  const readings = proofReadings(pages, logger, issuedAt, readingPointers, assessment.from, assessment.to);
  const selected = assessment.readings.map(({ tick, sequence }) => {
    return requireRow(readings.find((row) => row.sampledAt === logger.attachedAt + tick && row.sequence === sequence), 'proof-reading');
  });
  const replay = qualify(selected, assessment.from, assessment.to, assessment.product);
  for (const name of ['from', 'to', 'state', 'coveredMs', 'outsideMs', 'lower', 'upper', 'gaps', 'excursions']) {
    progress(canonical(replay[name]) === canonical(evidence[name]), 'recomputed assessment differs: ' + name);
  }
  return { receipt: receipt.receipt, trip: line.trip, state: line.state, qualification: replay.state, sha256: bundle.sha256 };
}

