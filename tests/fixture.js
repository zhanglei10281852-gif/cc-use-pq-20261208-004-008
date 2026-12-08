import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ColdDock } from '../src/station/dock.js';
import { encodePage } from '../src/telemetry/page.js';

export const START = 1800000000000;

export function settings() {
  return JSON.parse(readFileSync(new URL('../fixtures/depot.json', import.meta.url), 'utf8'));
}

export function rig(t) {
  const folder = mkdtempSync(join(tmpdir(), 'cold-dock-test-'));
  const path = join(folder, 'dock.sqlite');
  let instant = START;
  let station = new ColdDock(path, () => instant);
  let key = 0;
  const deployment = settings();
  station.configure(deployment);
  t.after(() => {
    station.close();
    rmSync(folder, { force: true, recursive: true });
  });
  return {
    path,
    deployment,
    time: () => instant,
    clock(offset) {
      instant = START + offset;
    },
    get dock() {
      return station;
    },
    restart() {
      station.close();
      station = new ColdDock(path, () => instant);
    },
    perform(action, input, operation = 'op-' + (++key)) {
      return station.apply(action, { operation, input });
    },
    inspect(query, input) {
      return station.query(query, input);
    },
    page(logger, sequence, values, boot = 1) {
      return station.page(bytes(logger, sequence, values, boot));
    }
  };
}

export function bytes(logger, sequence, values, boot = 1) {
  return encodePage({
    logger, boot, sequence,
    readings: values.map(([tick, temperature, flag = 0]) => ({ tick, temperature, flag }))
  });
}

export function route(id = 'morning', vehicle = 'van-4') {
  return {
    route: id, vehicle,
    stops: ['east-shop', 'west-shop'],
    compartments: [
      { id: 'cold', zone: 'chilled', grams: 18000, slots: 5 },
      { id: 'ice', zone: 'frozen', grams: 10000, slots: 4 },
      { id: 'fresh', zone: 'mild', grams: 18000, slots: 6 }
    ]
  };
}

export function tote(trip, logger, options = {}) {
  return {
    route: 'morning', trip, tag: 'tag-' + trip, logger, boot: 1,
    store: 'east-shop', product: 'leaf', lot: 'farm-17', grams: 4000, slots: 1,
    ...options
  };
}

export function scan(trip, compartment = 'cold') {
  return { trip, tag: 'tag-' + trip, compartment };
}

export function reachEast(site, trips) {
  site.perform('create-route', route());
  for (const item of trips) {
    site.perform('attach', item);
  }
  site.clock(10000);
  for (const item of trips) {
    site.perform('load', scan(item.trip, item.product === 'frozen' ? 'ice' : 'cold'));
  }
  site.perform('depart', { route: 'morning', vehicle: 'van-4' });
  site.clock(160000);
  site.perform('arrive', { route: 'morning', stop: 'east-shop' });
}

export function receipt(tags, id = 'rx-a') {
  return { receipt: id, route: 'morning', store: 'east-shop', staff: 'clerk-7', tags };
}

