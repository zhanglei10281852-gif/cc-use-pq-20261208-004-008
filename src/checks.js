import { createHash } from 'node:crypto';

export class DockError extends Error {
  constructor(code, message, status = 422) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function reject(code, message, status) {
  throw new DockError(code, message, status);
}

export function object(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    reject('input', 'expected an object');
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      reject('input', 'missing field: ' + key);
    }
  }
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) {
      reject('input', 'unknown field: ' + key);
    }
  }
  return value;
}

export function id(value, label = 'id') {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/.test(value)) {
    reject('input', 'invalid ' + label);
  }
  return value;
}

export function int(value, label, min = 0, max = 9007199000000000) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    reject('input', 'invalid ' + label);
  }
  return value;
}

export function enumerate(value, choices, label) {
  if (!choices.includes(value)) {
    reject('input', 'invalid ' + label);
  }
  return value;
}

export function array(input, label, maximum, minimum = 1) {
  if (!Array.isArray(input) || input.length > maximum || input.length < minimum) {
    reject('input', 'invalid ' + label);
  }
  return input;
}

export function unique(input, label) {
  if (new Set(input).size !== input.length) {
    reject('input', 'duplicate ' + label);
  }
  return input;
}

export function canonical(value) {
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  if (typeof value === 'object' && value !== null) {
    return '{' + Object.keys(value).sort().map(
      (key) => JSON.stringify(key) + ':' + canonical(value[key])
    ).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function hash(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function decodeJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    reject('json', 'expected valid JSON', 400);
  }
}

export function requireRow(row, kind) {
  if (!row) {
    reject('missing-' + kind, kind + ' not found', 404);
  }
  return row;
}

export function progress(condition, detail) {
  if (!condition) {
    reject('state', detail, 409);
  }
}

