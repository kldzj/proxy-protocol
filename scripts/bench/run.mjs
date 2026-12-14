// Compare two built dist directories. See README.md in this directory.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { resolve } from 'node:path';
import tls from 'node:tls';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    protocol: { type: 'string', default: 'http' },
    version: { type: 'string', default: '2' },
    mapped: { type: 'boolean', default: false },
    split: { type: 'boolean', default: false },
    connections: { type: 'string', default: '1000' },
    concurrency: { type: 'string', default: '16' },
    warmup: { type: 'string', default: '1000' },
    rounds: { type: 'string', default: '8' },
    'server-cpu': { type: 'string' },
  },
});
if (positionals.length !== 2) throw new Error('Usage: node scripts/bench/run.mjs BASE_DIST CANDIDATE_DIST [options]');
function integer(name, min = 1) {
  const n = Number(values[name]);
  if (!Number.isSafeInteger(n) || n < min) throw new Error('--' + name + ' must be an integer >= ' + min);
  return n;
}
const { protocol, mapped, split } = values;
if (!['tcp', 'http', 'https'].includes(protocol)) throw new Error('--protocol must be tcp, http or https');
const version = integer('version');
if (![1, 2].includes(version)) throw new Error('--version must be 1 or 2');
const cpu = values['server-cpu'] === undefined ? undefined : integer('server-cpu', 0);
const connections = integer('connections');
const concurrency = integer('concurrency');
const warmup = integer('warmup');
const rounds = integer('rounds');
if (rounds % 2 !== 0) throw new Error('Use an even number of rounds for equal time in each position');

// Identical IPv4 endpoints and no TLVs in either version.
const header = version === 1
  ? Buffer.from('PROXY TCP4 203.0.113.7 198.51.100.1 12345 443\r\n')
  : Buffer.from('0d0a0d0a000d0a515549540a2111000ccb007107c6336401303901bb', 'hex');
const first = header.subarray(0, 1);
const rest = split ? header.subarray(1) : header;
const get = 'GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n';
const request = Buffer.concat([rest, Buffer.from(protocol === 'tcp' ? '!' : get)]);

// Only one server runs at a time, so the client port identifies each pending connection.
const waiting = new Map();
function sendPrefix(raw) {
  const port = raw.localPort;
  return new Promise((resolve, reject) => {
    const closed = () => done(new Error('Server closed before reading the prefix'));
    function done(error) {
      waiting.delete(port);
      raw.off('close', closed);
      raw.off('error', done);
      if (error) reject(error);
      else resolve();
    }
    waiting.set(port, done);
    raw.once('close', closed);
    raw.once('error', done);
    raw.write(first);
  });
}

async function exchange(port, secureContext) {
  const raw = net.connect(port, '127.0.0.1');
  let socket = raw;
  const timer = setTimeout(() => socket.destroy(new Error('Timed out waiting for the server')), 10000);
  try {
    await once(raw, 'connect');
    if (split) await sendPrefix(raw);
    if (secureContext) {
      raw.write(rest);
      socket = tls.connect({ socket: raw, servername: 'localhost', secureContext });
      socket.write(get);
    } else {
      socket.write(request);
    }
    let response = '';
    socket.setEncoding('latin1');
    socket.on('data', (text) => {
      if (response.length + text.length > 4096) socket.destroy(new Error('Oversized benchmark response'));
      else response += text;
    });
    await once(socket, 'close');
    if (protocol === 'tcp') assert.equal(response, 'ok');
    else {
      const end = response.indexOf('\r\n\r\n');
      assert.ok(end > 0);
      assert.equal(response.slice(end + 4), 'ok');
      const lines = response.slice(0, end).split('\r\n');
      assert.equal(lines[0], 'HTTP/1.1 200 OK');
      assert.deepEqual(lines.filter((line) => /^(content-length|transfer-encoding):/i.test(line)), ['Content-Length: 2']);
    }
  } finally {
    clearTimeout(timer);
    socket.destroy();
    raw.destroy();
  }
}

function launch(dist) {
  const config = { dist: resolve(dist), protocol, version, mapped, split, cpu };
  const child = fork(new URL('./server.mjs', import.meta.url), [JSON.stringify(config)]);
  child.on('message', ({ consumed }) => {
    // A close or timeout can settle the client before its acknowledgement arrives.
    if (consumed !== undefined) waiting.get(consumed)?.();
  });
  return { child, exited: once(child, 'exit') };
}

async function command(child, message) {
  const reply = once(child, 'message', { signal: AbortSignal.timeout(15000) });
  child.send(message);
  return (await reply)[0];
}

async function sample(build, n) {
  const { port, cert } = await command(build.child, 'start');
  if (cert) build.secureContext = tls.createSecureContext({ ca: cert });
  let remaining = n;
  async function client() {
    while (remaining-- > 0) await exchange(port, build.secureContext);
  }
  const start = performance.now();
  await Promise.all(Array.from({ length: Math.min(concurrency, n) }, client));
  const ms = performance.now() - start;
  const { count, user, system } = await command(build.child, 'stop');
  assert.equal(count, n);
  return { cpuUs: (user + system) / n, perSecond: n * 1000 / ms };
}

function median(numbers) {
  const a = numbers.toSorted((x, y) => x - y);
  const mid = a.length / 2;
  return (a[mid - 1] + a[mid]) / 2;
}

// A signal sent to just the runner must also stop a child that can't process an IPC disconnect.
const interrupted = new Promise((_, reject) => {
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => reject(new Error('Interrupted by ' + signal)));
});
const builds = positionals.map(launch);
const pairs = [];
async function compare() {
  for (const build of builds) await sample(build, warmup);
  for (let i = 0; i < rounds; i++) {
    const pair = [];
    for (const index of i % 2 ? [1, 0] : [0, 1]) pair[index] = await sample(builds[index], connections);
    pairs.push(pair);
  }
}

try {
  const unexpected = builds.map(async ({ exited }) => {
    const [code, signal] = await exited;
    throw new Error('Benchmark server exited unexpectedly: ' + (signal ?? code));
  });
  await Promise.race([compare(), interrupted, ...unexpected]);
} finally {
  for (const { child } of builds) if (child.connected) child.disconnect();
  // A build stuck in synchronous code can't process the disconnect, even after a timeout.
  const force = setTimeout(() => {
    for (const { child } of builds) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, 1000);
  await Promise.allSettled(builds.map(({ exited }) => exited));
  clearTimeout(force);
}

const saved = pairs.map(([a, b]) => a.cpuUs - b.cpuUs);
const medians = builds.map((_, i) => ({
  cpuUs: median(pairs.map((pair) => pair[i].cpuUs)),
  perSecond: median(pairs.map((pair) => pair[i].perSecond)),
}));
console.log(JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch, builds: positionals, options: values,
  medians, pairedSavingsUs: median(saved), wins: saved.filter((delta) => delta > 0).length, pairs,
}));
