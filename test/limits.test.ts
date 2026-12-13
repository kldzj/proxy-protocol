import assert from 'node:assert/strict';
import { type ChildProcess, fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { duplexPair, type Readable } from 'node:stream';
import { test } from 'node:test';
import v8 from 'node:v8';
import vm from 'node:vm';
import { attach } from '../src/attach';
import type { ProxyHeader } from '../src/header';
import { decide, TLV_MAX, V2_MAX } from '../src/parse';
import { ssl, v2 } from './encode';
import { bounded, close, connectionCount, errors, type Kind, LISTED, listen, parseResponse, send, serverSide, until, V1_HEADER, VISITOR } from './helpers';

const MB = 2 ** 20;
const KINDS: Kind[] = ['net', 'http'];
const GET = Buffer.from('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n', 'latin1');

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;

/** Heap and buffer bytes still in use after a full collection. */
function live(): { heap: number; buffers: number } {
  gc();
  // the second collection finishes freeing the buffers the first found dead
  gc();
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return { heap: heapUsed, buffers: arrayBuffers };
}

/**
 * Memory use from a baseline taken now. `held()` returns the growth in bytes that a full collection leaves. `stop()`
 * returns the sum of every rise in buffer memory between samples, which is at most the bytes allocated for buffers.
 */
function memoryUse(): { held(): number; stop(): number } {
  const base = live();
  let last = base.buffers;
  let rises = 0;
  const sample = () => {
    const buffers = process.memoryUsage().arrayBuffers;
    rises += Math.max(0, buffers - last);
    last = buffers;
  };
  const timer = setInterval(sample, 5);
  // a test that fails before stop() must not keep the process alive
  timer.unref();
  return {
    held() {
      const now = live();
      return now.heap + now.buffers - base.heap - base.buffers;
    },
    stop() {
      clearInterval(timer);
      sample();
      return rises;
    },
  };
}

/** Peak RSS growth in MB over a baseline taken now, after a full collection. */
function rssGrowth(): { stop(): number } {
  gc();
  const base = process.memoryUsage.rss();
  let peak = base;
  const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage.rss())), 5);
  // a test that fails before stop() must not keep the process alive
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
      return (Math.max(peak, process.memoryUsage.rss()) - base) / MB;
    },
  };
}

/** A valid v2 header of exactly `size` bytes. */
function header(size: number): Buffer {
  const tlv = { type: 0xe0, value: Buffer.alloc(size - 16 - 12 - 3, 0x2a) };
  return v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', source: VISITOR.address, destination: '198.51.100.9', sourcePort: VISITOR.port, destinationPort: 443, tlvs: [tlv] });
}

/** Writes `chunk` until `total` bytes are written or the socket closes, waiting for 'drain' as a client should. */
async function pump(socket: net.Socket, chunk: Buffer, total: number): Promise<number> {
  let written = 0;
  while (written < total && !socket.destroyed) {
    written += chunk.length;
    if (!socket.write(chunk)) {
      await new Promise<void>((resolve) => {
        const done = () => {
          socket.off('drain', done);
          socket.off('close', done);
          resolve();
        };
        socket.on('drain', done);
        socket.on('close', done);
      });
    }
  }
  return written;
}

/** The SHA-256 of `chunk` repeated to `total` bytes. */
function repeatedSha(chunk: Buffer, total: number): string {
  const hash = createHash('sha256');
  for (let n = 0; n < total; n += chunk.length) hash.update(chunk);
  return hash.digest('hex');
}

/** Runs test/trickle-peer.ts to the end of its writes; `onQuarter` runs as it passes each quarter. */
function trickle(port: number, count: number, size: number, step: number, onQuarter: () => void = () => {}): { peer: ChildProcess; done: Promise<{ ms: number; writes: number }> } {
  const peer = fork(join(__dirname, 'trickle-peer.js'), [port, count, size, step].map(String), { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  peer.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
  const done = new Promise<{ ms: number; writes: number }>((resolve, reject) => {
    peer.on('message', (message: { quarter?: number; done?: number; writes?: number }) => {
      if (message.quarter !== undefined) onQuarter();
      if (message.done !== undefined) resolve({ ms: message.done, writes: message.writes! });
    });
    peer.on('exit', (code) => reject(new Error(`the trickling peer exited early with code ${code}: ${stderr}`)));
  });
  return { peer, done };
}

/** Milliseconds a fresh request with a header takes to be answered and closed. */
async function probe(port: number): Promise<number> {
  const start = performance.now();
  const client = await send(port, [Buffer.concat([V1_HEADER, GET])]);
  await bounded(client.closed, 5_000, 'the answer to a fresh request');
  assert.equal(parseResponse(client.received()).status, 200);
  return performance.now() - start;
}

test('200 connections trickling 16,000-byte headers keep memory bounded, and the server answers meanwhile', async (t) => {
  const COUNT = 200;
  const SIZE = 16_000;
  // 4-byte writes keep the peer's 800,000 writes within seconds; most still arrive as separate reads
  const STEP = 4;
  const server = http.createServer((req, res) => res.end('ok'));
  const trickled = new Set<number>();
  server.on('connection', (socket: net.Socket) => {
    const port = socket.remotePort ?? 0;
    if (socket.remoteAddress === VISITOR.address && port >= 10_000 && port < 10_000 + COUNT) trickled.add(port);
  });
  const errs = errors(server);
  attach(server, { from: LISTED, headerTimeout: 120_000 });
  const port = await listen(server);
  const peers: ChildProcess[] = [];
  try {
    // the same load at a tenth of the size, so code compiled and state set up on first use are in the baseline
    const warm = trickle(port, COUNT, SIZE / 10, STEP);
    peers.push(warm.peer);
    await bounded(warm.done, 15_000, 'the warm-up trickle');
    await until(() => trickled.size === COUNT, 10_000);
    warm.peer.disconnect();
    await until(async () => (await connectionCount(server)) === 0, 10_000);
    trickled.clear();

    const memory = memoryUse();
    const held: number[] = [];
    const probes: Promise<number>[] = [];
    const run = trickle(port, COUNT, SIZE, STEP, () => {
      held.push(memory.held());
      const answered = probe(port);
      // handled here so a failed probe surfaces through Promise.all below, not as an unhandled rejection
      answered.catch(() => {});
      probes.push(answered);
    });
    peers.push(run.peer);
    const { ms, writes } = await bounded(run.done, 25_000, 'the trickle');
    await until(() => trickled.size === COUNT, 10_000);
    const rises = memory.stop();
    const answered = await Promise.all(probes);

    const inMB = (bytes: number) => (bytes / MB).toFixed(1);
    t.diagnostic(
      `${COUNT} connections, ${writes} writes of ${STEP} bytes in ${Math.round(ms)} ms; ${held.map(inMB).join(', ')} MB held at each quarter, buffers rose by ${inMB(rises)} MB in all; fresh requests answered in ${answered.map(Math.round).join(', ')} ms`,
    );
    // Per connection, the library keeps at most V2_MAX bytes and Node a few KiB, hence 2 * V2_MAX held. The reads, the
    // copies Node makes of them and the stores the library outgrows allocate a few times V2_MAX, hence 16 * V2_MAX.
    assert.equal(held.length, 3);
    for (const bytes of held) assert.ok(bytes < COUNT * 2 * V2_MAX, `${inMB(bytes)} MB held`);
    assert.ok(rises < COUNT * 16 * V2_MAX, `buffers rose by ${inMB(rises)} MB`);
    assert.equal(answered.length, 3);
    // Each takes a few milliseconds; per-byte work that grew with the header would hold up the event loop for seconds.
    for (const probeMs of answered) assert.ok(probeMs < 1_000, `a fresh request took ${Math.round(probeMs)} ms`);
    assert.deepEqual(errs, []);
  } finally {
    for (const peer of peers) if (peer.connected) peer.disconnect();
    await close(server, port);
  }
});

const DECODED = ['alpn', 'authority', 'uniqueId', 'netns', 'tls', 'aws', 'azure', 'gcp'] as const;
const TLS_FIELDS = ['version', 'commonName', 'cipher', 'signatureAlgorithm', 'keyAlgorithm', 'group', 'signatureScheme', 'certificate'] as const;

/** Runs test/held-peer.ts until its `count` connections have each sent `header` and a request and been answered. */
async function heldPeer(port: number, count: number, header: Buffer): Promise<ChildProcess> {
  const peer = fork(join(__dirname, 'held-peer.js'), [port, count].map(String), { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  peer.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
  const ready = new Promise<void>((resolve, reject) => {
    peer.on('message', (message: { ready?: number }) => {
      if (message.ready === count) resolve();
    });
    peer.on('exit', (code) => reject(new Error(`the peer exited early with code ${code}: ${stderr}`)));
  });
  peer.send(header.toString('hex'));
  await bounded(ready, 15_000, `${count} answered requests`);
  return peer;
}

test('connections with the costliest header allowed, 16,384 bytes in as many TLVs as are allowed, each keep less than 4.9 times that size', async (t) => {
  const COUNT = 100;
  // As many TLVs as are allowed, one of each kind the library decodes, and the rest of the bytes as text with one
  // character past U+00FF, which makes the decoded string two bytes per character. Text that has to be ASCII decodes to
  // one byte per character whatever it holds.
  const wide = Buffer.from('\u0100');
  const ascii = Buffer.from('x');
  const tlvs: { type: number; value: Uint8Array }[] = [
    { type: 0x02, value: wide },
    { type: 0x05, value: Buffer.from([1]) },
    { type: 0x30, value: Buffer.from('n') },
    { type: 0x20, value: ssl({ flags: 0x07, verify: 0, sub: [...[0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27].map((type) => ({ type, value: type === 0x22 ? wide : ascii })), { type: 0x28, value: Buffer.from([1]) }] }) },
    { type: 0xea, value: Buffer.from([0x01, 0x76]) },
    { type: 0xee, value: Buffer.from([0x01, 0, 0, 0, 0]) },
    { type: 0xe0, value: Buffer.alloc(8, 1) },
  ];
  while (tlvs.length < TLV_MAX - 1) tlvs.push({ type: 0x04, value: Buffer.alloc(0) });
  const rest = V2_MAX - 16 - 12 - tlvs.reduce((sum, tlv) => sum + 3 + tlv.value.length, 0) - 3;
  tlvs.unshift({ type: 0x01, value: Buffer.concat([Buffer.alloc(rest - wide.length, 'h'), wide]) });
  const full = v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', source: VISITOR.address, destination: '198.51.100.9', sourcePort: VISITOR.port, destinationPort: 443, tlvs });
  assert.equal(full.length, V2_MAX);
  const { header } = decide(full) as { header: ProxyHeader };
  assert.equal(header.tlvs.length, TLV_MAX);
  assert.equal(header.alpn?.length, rest - 1);
  assert.deepEqual(DECODED.filter((field) => header[field] === undefined), []);
  assert.deepEqual(TLS_FIELDS.filter((field) => header.tls?.[field] === undefined), []);
  const server = http.createServer((req, res) => res.end('ok'));
  // longer than the test, so no connection is closed while it is measured
  server.keepAliveTimeout = 60_000;
  const errs = errors(server);
  attach(server, { from: LISTED });
  const port = await listen(server);
  const peers: ChildProcess[] = [];
  try {
    // the same load first, so code compiled and state set up on first use are in the baseline
    const warm = await heldPeer(port, COUNT, full);
    peers.push(warm);
    warm.disconnect();
    await until(async () => (await connectionCount(server)) === 0, 10_000);

    const memory = memoryUse();
    peers.push(await heldPeer(port, COUNT, full));
    const held = memory.held();
    memory.stop();
    t.diagnostic(`${COUNT} connections with ${TLV_MAX} TLVs each hold ${(held / MB).toFixed(2)} MB, ${Math.round(held / COUNT)} bytes each`);
    // a copy of the TLVs, their text at two bytes per byte, an object per TLV and Node's own few KiB per connection
    assert.ok(held < COUNT * 4.9 * V2_MAX, `${Math.round(held / COUNT)} bytes held per connection`);
    assert.deepEqual(errs, []);
  } finally {
    for (const peer of peers) if (peer.connected) peer.disconnect();
    await close(server, port);
  }
});

/** Milliseconds until `bytes`, written `step` at a time into a socket, reach the app, or a plain reader without the library. */
async function readTime(bytes: Buffer, step: number, withLibrary: boolean): Promise<number> {
  const [client, inner] = duplexPair();
  let done!: () => void;
  const finished = new Promise<void>((resolve) => (done = resolve));
  if (withLibrary) {
    const server = net.createServer();
    attach(server, { from: 'anywhere', headerTimeout: 60_000 });
    server.on('connection', () => done());
    server.emit('connection', inner);
  } else {
    let got = 0;
    inner.on('readable', () => {
      let chunk: Buffer | null;
      while ((chunk = inner.read()) !== null) got += chunk.length;
      if (got >= bytes.length) done();
    });
  }
  const start = performance.now();
  const delivered = (async () => {
    // the write callback runs once the reader has taken the bytes, so each write arrives on its own
    for (let at = 0; at < bytes.length; at += step) await new Promise((resolve) => client.write(bytes.subarray(at, at + step), resolve));
    await finished;
  })();
  await bounded(delivered, 10_000, `${bytes.length} bytes to reach the ${withLibrary ? 'app' : 'reader'}`);
  const ms = performance.now() - start;
  client.destroy();
  inner.destroy();
  return ms;
}

// One byte per write costs Node itself hundreds of times what a whole header does, so the yardsticks are a plain
// reader of the same bytes and a tenth of the bytes. Quadratic copying within the 16 KiB cap is too cheap to show
// here; the allocation limit of the trickle test above catches it.
test('a 16,000-byte header that arrives one byte at a time is read in linear time', async (t) => {
  const full = header(16_000);
  const tenth = header(1_600);
  await readTime(full, 1, true);
  await readTime(full, 1, false);
  const runs = { whole: [] as number[], library: [] as number[], plain: [] as number[], tenth: [] as number[] };
  // interleaved, so a slow moment on a busy machine affects every kind of run alike
  for (let i = 0; i < 5; i++) {
    runs.whole.push(await readTime(full, full.length, true));
    runs.library.push(await readTime(full, 1, true));
    // Node's own cost of delivering the same bytes one at a time
    runs.plain.push(await readTime(full, 1, false));
    runs.tenth.push(await readTime(tenth, 1, true));
  }
  const median = (list: number[]) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)]!;
  const [whole, library, plain, small] = [runs.whole, runs.library, runs.plain, runs.tenth].map(median) as [number, number, number, number];
  t.diagnostic(
    `16,000 bytes: ${whole.toFixed(2)} ms whole; one byte at a time ${library.toFixed(1)} ms with the library, ${plain.toFixed(1)} ms for a plain reader; 1,600 bytes one at a time ${small.toFixed(1)} ms`,
  );
  assert.ok(library < 20 * plain, `${library.toFixed(1)} ms is over 20 times the plain reader's ${plain.toFixed(1)} ms`);
  // ten times the bytes: about 10 times the time if linear, 100 if quadratic
  assert.ok(library < 30 * small, `ten times the bytes took ${(library / small).toFixed(1)} times as long`);
});

const FLOOD = 10 * MB;
const FLOOD_CHUNK = randomBytes(64 * 1024);

interface Flooded {
  bytesRead: number;
  growth: number;
  handedOn: boolean;
  closed: boolean;
  codes: string[];
  delivered?: { bytes: number; sha: string };
}

/** A peer sends `first`, then floods; the app reads nothing until reading has stopped, then everything. */
async function floodDuringHeader(withLibrary: boolean, first: Buffer): Promise<Flooded> {
  let app: net.Socket | undefined;
  const server = net.createServer((socket) => (app = socket));
  const errs = errors(server);
  if (withLibrary) attach(server, { from: LISTED });
  const port = await listen(server);
  try {
    const memory = rssGrowth();
    const client = await send(port, first.length > 0 ? [first] : []);
    let pumped = false;
    const sent = pump(client.socket, FLOOD_CHUNK, FLOOD).then((written) => {
      pumped = true;
      return written;
    });
    await until(() => serverSide(client.socket) !== undefined || client.socket.destroyed);
    const raw = serverSide(client.socket);
    // Until reading has stopped, or for 10 s if it never does. The peer is then blocked, closed, or done if its
    // system took the whole flood; a server that read without limit has the flood's size in bytesRead.
    const giveUp = performance.now() + 10_000;
    let last = -1;
    let since = performance.now();
    await until(() => {
      const read = raw?.bytesRead ?? 0;
      if (read !== last) [last, since] = [read, performance.now()];
      const stopped = performance.now() - since > 200 && (client.socket.destroyed || client.socket.writableNeedDrain || pumped);
      return stopped || performance.now() > giveUp;
    }, 15_000);
    const result: Flooded = { bytesRead: last, growth: memory.stop(), handedOn: app !== undefined, closed: client.socket.destroyed, codes: errs.map((e) => e.error.code) };
    if (app !== undefined) {
      const hash = createHash('sha256');
      let bytes = 0;
      app.on('data', (d: Buffer) => {
        hash.update(d);
        bytes += d.length;
      });
      await bounded(sent, 15_000, 'the flood to be written');
      client.socket.end();
      await bounded(once(app, 'end'), 15_000, "the app to read the flood's end");
      result.delivered = { bytes, sha: hash.digest('hex') };
    }
    return result;
  } finally {
    await close(server, port);
  }
}

test('a peer flooding during a 16,384-byte header stops being read once the header is decided', async (t) => {
  const valid = header(V2_MAX);
  // a checksum over all 16,384 bytes, then one bit of the padding flipped
  const broken = v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', source: VISITOR.address, destination: '198.51.100.9', sourcePort: VISITOR.port, destinationPort: 443, tlvs: [{ type: 0xe0, value: Buffer.alloc(V2_MAX - 16 - 12 - 3 - 7, 0x2a) }], crc: true });
  assert.equal(broken.length, V2_MAX);
  broken[40]! ^= 1;

  const control = await floodDuringHeader(false, Buffer.alloc(0));
  const handedOn = await floodDuringHeader(true, valid);
  const closed = await floodDuringHeader(true, broken);
  t.diagnostic(
    `server read ${control.bytesRead} bytes without the library, ${handedOn.bytesRead} with a valid header (${handedOn.bytesRead - valid.length} after it), ${closed.bytesRead} with a bad checksum; RSS grew ${handedOn.growth.toFixed(1)} MB and ${closed.growth.toFixed(1)} MB`,
  );

  const expected = { bytes: FLOOD, sha: repeatedSha(FLOOD_CHUNK, FLOOD) };
  assert.deepEqual(control.delivered, expected);
  // backpressure as without the library, give or take one read
  const allowed = control.bytesRead + 64 * 1024;
  assert.ok(handedOn.handedOn && !handedOn.closed);
  assert.deepEqual(handedOn.codes, []);
  assert.ok(handedOn.bytesRead - valid.length <= allowed, `read ${handedOn.bytesRead - valid.length} bytes after the header`);
  assert.deepEqual(handedOn.delivered, expected);
  assert.ok(handedOn.growth < 30, `RSS grew ${handedOn.growth.toFixed(1)} MB`);

  assert.ok(!closed.handedOn && closed.closed);
  assert.deepEqual(closed.codes, ['checksum']);
  assert.ok(closed.bytesRead - broken.length <= allowed, `read ${closed.bytesRead} bytes`);
  assert.ok(closed.growth < 30, `RSS grew ${closed.growth.toFixed(1)} MB`);
});

/** Reads `readable` at 10 MB/s; resolves with what arrived and the most it ever had buffered. */
function readSlowly(readable: Readable): Promise<{ bytes: number; sha: string; peak: number }> {
  const RATE = (10 * MB) / 1000;
  const start = performance.now();
  const hash = createHash('sha256');
  let bytes = 0;
  let peak = 0;
  readable.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    hash.update(chunk);
    peak = Math.max(peak, readable.readableLength);
    readable.pause();
    const wait = bytes / RATE - (performance.now() - start);
    if (wait >= 1) setTimeout(() => readable.resume(), wait);
    else setImmediate(() => readable.resume());
  });
  return new Promise((resolve) => readable.on('end', () => resolve({ bytes, sha: hash.digest('hex'), peak })));
}

async function floodAfterHeader(kind: Kind, withLibrary: boolean, total: number): Promise<{ bytes: number; sha: string; peak: number }> {
  let read: Promise<{ bytes: number; sha: string; peak: number }> | undefined;
  const server =
    kind === 'net'
      ? net.createServer((socket) => (read = readSlowly(socket)))
      : http.createServer((req, res) => {
          read = readSlowly(req);
          void read.then(() => res.end('ok'));
        });
  if (withLibrary) attach(server, { from: LISTED });
  const port = await listen(server);
  try {
    const head = kind === 'http' ? Buffer.from(`POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${total}\r\nConnection: close\r\n\r\n`, 'latin1') : Buffer.alloc(0);
    const client = await send(port, [Buffer.concat([withLibrary ? V1_HEADER : Buffer.alloc(0), head])]);
    await bounded(pump(client.socket, FLOOD_CHUNK, total), 20_000, 'the flood to be written');
    if (kind === 'net') client.socket.end();
    await bounded(client.closed, 10_000, 'the connection to close');
    assert.ok(read, 'the app never got the connection');
    return await bounded(read, 10_000, 'the app to read to the end');
  } finally {
    await close(server, port);
  }
}

test('a peer flooding after its header meets the same backpressure as without the library', async (t) => {
  const TOTAL = 10 * MB;
  const expected = repeatedSha(FLOOD_CHUNK, TOTAL);
  for (const kind of KINDS) {
    const control = await floodAfterHeader(kind, false, TOTAL);
    const library = await floodAfterHeader(kind, true, TOTAL);
    t.diagnostic(`${kind}: the app had at most ${control.peak} bytes buffered without the library and ${library.peak} with it`);
    for (const run of [control, library]) {
      assert.equal(run.bytes, TOTAL, kind);
      assert.equal(run.sha, expected, kind);
    }
    // the library may hand back up to its header cap with unshift()
    assert.ok(library.peak <= control.peak + V2_MAX, `${kind}: ${library.peak} bytes buffered, ${control.peak} without the library`);
  }
});
