import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { decodeJson, DockError, int, reject } from '../checks.js';
import { ColdDock } from './dock.js';
import { listener } from './http.js';
import { verifyHandover } from '../receiving/portable.js';

const examples = [
  'node src/station/cli.js configure STATE.sqlite CONFIG.json',
  'node src/station/cli.js serve STATE.sqlite [PORT]',
  'node src/station/cli.js apply STATE.sqlite ACTION REQUEST.json',
  'node src/station/cli.js page STATE.sqlite PAGE.bin',
  'node src/station/cli.js query STATE.sqlite KIND FILTER.json',
  'node src/station/cli.js verify PROOF.json'
];

const inputJson = async (file) => decodeJson(await readFile(file, 'utf8'));

async function serve(dock, port) {
  const server = listener(dock);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  process.stdout.write('http://127.0.0.1:' + server.address().port + '\n');
  const shutdown = () => server.close();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    await once(server, 'close');
  } finally {
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
  }
}

async function run(args) {
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(examples.join('\n') + '\n');
    return;
  }
  const [action, database, ...values] = args;
  if (action === 'verify' && database && !values.length) {
    process.stdout.write(JSON.stringify(verifyHandover(await inputJson(database)), null, 2) + '\n');
    return;
  }
  const required = new Map([['configure', 1], ['apply', 2], ['page', 1], ['query', 2]]);
  const lengthOk = action === 'serve' ? values.length <= 1 : values.length === required.get(action);
  if (!database || !lengthOk) {
    reject('usage', examples.join('\n'), 400);
  }
  const dock = new ColdDock(database);
  try {
    if (action === 'serve') {
      await serve(dock, int(values.length ? Number(values[0]) : 8181, 'port', 0, 65535));
      return;
    }
    const result = action === 'configure' ? dock.configure(await inputJson(values[0]))
      : action === 'page' ? dock.page(await readFile(values[0]))
      : action === 'apply' ? dock.apply(values[0], await inputJson(values[1]))
      : dock.query(values[0], await inputJson(values[1]));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } finally {
    dock.close();
  }
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  if (error instanceof DockError) {
    process.stderr.write(JSON.stringify({ code: error.code, message: error.message }) + '\n');
    process.exitCode = 2;
  } else {
    console.error(error);
    process.exitCode = 1;
  }
}

