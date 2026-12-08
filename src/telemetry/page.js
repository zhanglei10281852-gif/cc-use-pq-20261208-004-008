import { array, int, reject } from '../checks.js';

const HEADER = 14;
const ROW = 7;
const CHECK = 2;
const MARK = 0x4344;
const MAX_ROWS = 64;
export const MAX_TICK = 172800000;
export const MAX_PAGE = HEADER + ROW * MAX_ROWS + CHECK;

export function crc16(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let position = 0; position < 8; position += 1) {
      crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
    }
  }
  return crc;
}

function validPoints(points) {
  let previous = -1;
  for (const reading of points) {
    int(reading.tick, 'logger tick', 0, MAX_TICK);
    int(reading.temperature, 'temperature', -5000, 8000);
    int(reading.flag, 'reading flag', 0, 3);
    if (reading.tick <= previous) {
      reject('page-order', 'logger ticks must be strictly increasing', 400);
    }
    previous = reading.tick;
  }
  return points;
}

export function decodePage(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < HEADER + ROW + CHECK || bytes.length > MAX_PAGE) {
    reject('page-length', 'logger page size is invalid', 400);
  }
  if (bytes.readUInt16LE(0) !== MARK || bytes[2] !== 1 || bytes[3] || bytes[13]) {
    reject('page-header', 'unsupported logger page header', 400);
  }
  const count = bytes[12];
  const offset = bytes.length - CHECK;
  if (count < 1 || count > MAX_ROWS || HEADER + ROW * count !== offset) {
    reject('page-length', 'logger page count does not agree with its size', 400);
  }
  if (crc16(bytes.subarray(0, offset)) !== bytes.readUInt16LE(offset)) {
    reject('page-crc', 'logger page failed CRC', 400);
  }
  const readings = [];
  for (let position = HEADER; position < offset; position += ROW) {
    readings.push({
      tick: bytes.readUInt32LE(position),
      temperature: bytes.readInt16LE(position + 4),
      flag: bytes[position + 6]
    });
  }
  return {
    logger: int(bytes.readUInt32LE(4), 'logger serial', 1, 0xffffffff),
    boot: int(bytes.readUInt16LE(8), 'boot', 1, 0xffff),
    sequence: bytes.readUInt16LE(10),
    readings: validPoints(readings)
  };
}

export function encodePage(input) {
  const readings = validPoints(array(input.readings, 'readings', MAX_ROWS));
  const offset = HEADER + ROW * readings.length;
  const bytes = Buffer.alloc(offset + CHECK);
  bytes.writeUInt16LE(MARK, 0);
  bytes[2] = 1;
  bytes.writeUInt32LE(int(input.logger, 'logger serial', 1, 0xffffffff), 4);
  bytes.writeUInt16LE(int(input.boot, 'boot', 1, 0xffff), 8);
  bytes.writeUInt16LE(int(input.sequence, 'page sequence', 0, 0xffff), 10);
  bytes[12] = readings.length;
  for (const [index, reading] of readings.entries()) {
    const position = HEADER + index * ROW;
    bytes.writeUInt32LE(reading.tick, position);
    bytes.writeInt16LE(reading.temperature, position + 4);
    bytes[position + 6] = reading.flag;
  }
  bytes.writeUInt16LE(crc16(bytes.subarray(0, offset)), offset);
  return bytes;
}

