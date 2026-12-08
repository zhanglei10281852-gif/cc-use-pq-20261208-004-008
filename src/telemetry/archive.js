import { hash, int, object, progress, reject, requireRow } from '../checks.js';
import { decodePage } from './page.js';
import { tripRow } from '../yard/manifest.js';

function alias(entry, origin) {
  return {
    tick: entry.tick,
    sampledAt: origin + entry.tick,
    sequence: entry.sequence,
    temperature: entry.temperature,
    flag: entry.flag
  };
}

export function archivePage(db, bytes, now, config) {
  const page = decodePage(bytes);
  const trip = requireRow(db.get('SELECT * FROM trips WHERE logger=? AND boot=?', page.logger, page.boot), 'logger-binding');
  const fingerprint = hash(bytes);
  const prior = db.get('SELECT hash,result FROM pages WHERE trip=? AND sequence=?', trip.id, page.sequence);
  if (prior) {
    progress(prior.hash === fingerprint, 'page sequence already identifies different bytes');
    return { duplicate: true, result: JSON.parse(prior.result) };
  }
  progress(!['removed', 'returned'].includes(trip.state), 'trip no longer accepts additional pages');
  const lastAt = trip.attached_at + page.readings.at(-1).tick;
  if (lastAt > now + config.clockLead) {
    reject('future-reading', 'sample is ahead of the receiving clock', 409);
  }
  const unique = [];
  for (const reading of page.readings) {
    const saved = db.get('SELECT temperature,flag FROM readings WHERE trip=? AND tick=?', trip.id, reading.tick);
    if (saved) {
      if (saved.temperature !== reading.temperature || saved.flag !== reading.flag) {
        reject('reading-conflict', 'same logger tick reports incompatible evidence', 409);
      }
    } else {
      unique.push(reading);
    }
  }
  const receipt = {
    trip: trip.id, logger: page.logger, boot: page.boot, sequence: page.sequence, fingerprint,
    at: now, added: unique.length, repeated: page.readings.length - unique.length,
    afterHandover: trip.done_at !== null
  };
  db.run('INSERT INTO pages(trip,sequence,hash,raw,received_at,result) VALUES (?,?,?,?,?,?)',
    trip.id, page.sequence, fingerprint, bytes, now, JSON.stringify(receipt));
  for (const { tick, temperature, flag } of unique) {
    db.run('INSERT INTO readings(trip,tick,sequence,temperature,flag) VALUES (?,?,?,?,?)',
      trip.id, tick, page.sequence, temperature, flag);
  }
  db.record(now, 'logger-page', trip.route, trip.id, receipt);
  return { duplicate: false, result: receipt };
}

export function relevantReadings(db, trip, from, to) {
  const a = from - trip.attached_at;
  const b = to - trip.attached_at;
  const head = db.get('SELECT * FROM readings WHERE trip=? AND tick<=? ORDER BY tick DESC LIMIT 1', trip.id, a);
  const inside = db.all('SELECT * FROM readings WHERE trip=? AND tick>? AND tick<=? ORDER BY tick',
    trip.id, a, b);
  return (head ? [head, ...inside] : inside).map((entry) => alias(entry, trip.attached_at));
}

export function pagesForTrip(db, input) {
  object(input, ['trip'], ['after', 'limit']);
  const trip = tripRow(db, input.trip);
  const after = int(input.after ?? -1, 'after', -1, 0xffff);
  const limit = int(input.limit ?? 30, 'page limit', 1, 100);
  const rows = db.all('SELECT sequence,result FROM pages WHERE trip=? AND sequence>? ORDER BY sequence LIMIT ?',
    trip.id, after, limit + 1);
  const selected = rows.slice(0, limit);
  const top = db.get('SELECT max(sequence) AS top FROM pages WHERE trip=?', trip.id).top;
  const missing = [];
  let cursor = after + 1;
  for (const { sequence } of selected) {
    if (sequence > cursor) {
      missing.push({ from: cursor, to: sequence - 1 });
    }
    cursor = sequence + 1;
  }
  const result = selected.map(({ result }) => JSON.parse(result));
  return { trip: trip.id, items: result, missing, highestReceived: top, next: rows.length > limit ? selected.at(-1).sequence : null };
}

export function pageBytes(db, input) {
  object(input, ['trip', 'sequence']);
  const trip = tripRow(db, input.trip);
  const sequence = int(input.sequence, 'sequence', 0, 0xffff);
  const page = requireRow(db.get('SELECT raw,hash,result FROM pages WHERE trip=? AND sequence=?', trip.id, sequence), 'page');
  const bytes = Buffer.from(page.raw);
  if (hash(bytes) !== page.hash) {
    reject('archive-integrity', 'stored page digest is invalid', 500);
  }
  return { receipt: JSON.parse(page.result), bytes: bytes.toString('base64') };
}

