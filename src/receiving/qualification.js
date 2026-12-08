import { canonical, hash, int, object, progress, requireRow } from '../checks.js';
import { relevantReadings } from '../telemetry/archive.js';
import { productFor, tripRow } from '../yard/manifest.js';

function recordInterval(gaps, from, to, reason) {
  if (from >= to) {
    return;
  }
  const last = gaps.at(-1);
  if (last?.to === from && last.reason === reason) {
    last.to = to;
  } else {
    gaps.push({ from, to, reason });
  }
}

export function qualify(readings, from, to, rule) {
  const gaps = [];
  const excursions = [];
  const frames = new Set();
  let coveredMs = 0;
  let outsideMs = 0;
  let lowest = null;
  let highest = null;
  let cursor = from;
  for (const [index, reading] of readings.entries()) {
    const next = readings[index + 1]?.sampledAt ?? to;
    const start = Math.max(reading.sampledAt, from);
    const stop = Math.min(next, to);
    recordInterval(gaps, cursor, start, 'unrecorded');
    if (stop <= start) {
      cursor = Math.max(cursor, stop);
      continue;
    }
    const validUntil = Math.min(stop, reading.sampledAt + rule.gap);
    if (reading.flag) {
      recordInterval(gaps, start, stop, 'logger-flag');
    } else if (validUntil <= start) {
      recordInterval(gaps, start, stop, 'stale');
    } else {
      const duration = validUntil - start;
      frames.add(reading.sequence);
      coveredMs += duration;
      lowest = Math.min(lowest ?? Infinity, reading.temperature);
      highest = Math.max(highest ?? -Infinity, reading.temperature);
      if (reading.temperature < rule.min || reading.temperature > rule.max) {
        outsideMs += duration;
        recordInterval(excursions, start, validUntil, reading.temperature < rule.min ? 'cold' : 'warm');
      }
      recordInterval(gaps, validUntil, stop, 'stale');
    }
    cursor = Math.max(cursor, stop);
  }
  recordInterval(gaps, cursor, to, 'unrecorded');
  let state = 'qualified';
  if (gaps.length || from === to) {
    state = 'incomplete';
  }
  if (outsideMs > rule.excursion) {
    state = 'excursion';
  }
  return {
    from, to, state, coveredMs, outsideMs, lower: lowest, upper: highest, gaps, excursions,
    pages: [...frames].sort((a, b) => a - b)
  };
}

export function evaluateTrip(db, trip, end, config) {
  const from = trip.loaded_at;
  const rule = productFor(config, trip.product);
  progress(from !== null && end >= from, 'transport interval is not available');
  const readings = relevantReadings(db, trip, from, end).filter((entry) => entry.sampledAt < end);
  const summary = qualify(readings, from, end, rule);
  const sequences = [...new Set(readings.map(({ sequence }) => sequence))].sort((a, b) => a - b);
  const pointers = sequences.map((seq) => {
    const item = requireRow(db.get('SELECT hash FROM pages WHERE trip=? AND sequence=?', trip.id, seq), 'page');
    return { sequence: seq, hash: item.hash };
  });
  const evidence = {
    trip: trip.id, product: rule, ...summary, pages: pointers,
    readings: readings.map(({ tick, sequence }) => ({ tick, sequence }))
  };
  return { ...evidence, digest: hash(canonical(evidence)) };
}

export function remember(db, trip, end, now, config) {
  const evidence = evaluateTrip(db, trip, end, config);
  const last = db.get('SELECT revision,evidence FROM assessments WHERE trip=? ORDER BY revision DESC LIMIT 1', trip.id);
  if (last && JSON.parse(last.evidence).digest === evidence.digest) {
    return { revision: last.revision, evidence };
  }
  const revision = (last?.revision ?? 0) + 1;
  db.run('INSERT INTO assessments(trip,revision,at,state,evidence) VALUES (?,?,?,?,?)',
    trip.id, revision, now, evidence.state, canonical(evidence));
  return { revision, evidence };
}

export function assessmentHistory(db, input, config, now) {
  object(input, ['trip'], ['after', 'limit']);
  const trip = tripRow(db, input.trip);
  const after = int(input.after ?? 0, 'after');
  const limit = int(input.limit ?? 20, 'limit', 1, 80);
  const saved = db.all('SELECT revision,at,evidence FROM assessments WHERE trip=? AND revision>? ORDER BY revision LIMIT ?',
    trip.id, after, limit + 1);
  const page = saved.slice(0, limit);
  const end = trip.received_at ?? now;
  return {
    trip: trip.id,
    items: page.map(({ revision, at, evidence }) => ({ revision, at, evidence: JSON.parse(evidence) })),
    next: saved.length > limit ? page.at(-1).revision : null,
    current: trip.loaded_at === null || end < trip.loaded_at ? null : evaluateTrip(db, trip, end, config)
  };
}

