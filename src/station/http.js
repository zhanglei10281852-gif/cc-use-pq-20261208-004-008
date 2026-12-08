import { createServer } from 'node:http';
import { decodeJson, DockError, reject } from '../checks.js';
import { MAX_PAGE } from '../telemetry/page.js';

const numeric = new Set(['sequence', 'limit', 'batch', 'logger']);
const utf8 = new TextDecoder('utf8', { fatal: true });

function localTarget(request) {
  if (!/^127\.0\.0\.1(?::\d{1,5})?$/.test(request.headers.host ?? '')
      || request.headers.origin !== undefined
      || request.headers['sec-fetch-site'] === 'cross-site') {
    reject('local-client', 'use a trusted client on the local station', 403);
  }
  if (!request.url?.startsWith('/') || request.url.startsWith('//') || request.url.includes('#')) {
    reject('path', 'invalid path', 400);
  }
  return new URL(request.url, 'http://127.0.0.1');
}

function parsedQuery(target, query) {
  const input = Object.create(null);
  for (const [key, value] of target.searchParams) {
    if (Object.hasOwn(input, key)) {
      reject('query', 'query field is repeated', 400);
    }
    if (numeric.has(key) || (key === 'after' && !['lot', 'desk'].includes(query))) {
      if (!/^-?\d+$/.test(value)) {
        reject('query', 'query expects an integer: ' + key, 400);
      }
      input[key] = Number(value);
    } else {
      input[key] = value;
    }
  }
  return input;
}

async function readBody(request, expected, limit) {
  const type = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (type !== expected || request.headers['content-encoding'] !== undefined) {
    reject('media', 'expected uncompressed ' + expected, 415);
  }
  if (Number(request.headers['content-length']) > limit) {
    reject('size', 'request body exceeds its limit', 413);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      reject('size', 'request body exceeds its limit', 413);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function jsonBody(request) {
  const body = await readBody(request, 'application/json', 32768);
  let source;
  try {
    source = utf8.decode(body);
  } catch {
    reject('json', 'request body must be UTF-8', 400);
  }
  return decodeJson(source);
}

function send(response, status, value, extra = {}) {
  const body = Buffer.from(JSON.stringify(value) + '\n');
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra
  });
  response.end(body);
}

async function handle(dock, request, response) {
  const target = localTarget(request);
  const [, version, group, name, extra] = target.pathname.split('/');
  if (version !== 'v1' || extra !== undefined) {
    reject('path', 'unknown path', 404);
  }
  if (group === 'query' && name && request.method === 'GET') {
    send(response, 200, dock.query(name, parsedQuery(target, name)));
    return;
  }
  if (request.method === 'POST' && (group === 'page' || (group === 'operation' && name))) {
    if (target.search || (group === 'page' && name !== undefined)) {
      reject('path', 'unexpected path or arguments', 400);
    }
    const result = group === 'page'
      ? dock.page(await readBody(request, 'application/octet-stream', MAX_PAGE))
      : dock.apply(name, await jsonBody(request));
    send(response, result.duplicate ? 200 : 201, result);
    return;
  }
  if (['page', 'query', 'operation'].includes(group)) {
    const expected = group === 'query' ? 'GET' : 'POST';
    send(response, 405, { code: 'method', message: 'use ' + expected }, { allow: expected });
    return;
  }
  reject('path', 'unknown path', 404);
}

export function listener(dock, log = console.error) {
  return createServer({ headersTimeout: 10000, requestTimeout: 15000, maxHeaderSize: 8192 },
    async (request, response) => {
      try {
        await handle(dock, request, response);
      } catch (error) {
        if (!response.writable || response.destroyed) {
          return;
        }
        const extra = request.readableEnded ? {} : { connection: 'close' };
        request.resume();
        if (error instanceof DockError) {
          send(response, error.status, { code: error.code, message: error.message }, extra);
        } else if ([5, 6].includes(error.errcode)) {
          send(response, 503, { code: 'busy', message: 'station is busy' }, extra);
        } else {
          log(error);
          send(response, 500, { code: 'internal', message: 'operation could not be completed' }, extra);
        }
      }
    });
}

