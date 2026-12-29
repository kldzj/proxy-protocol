import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, test } from 'node:test';
import type { ProxyHeader } from '../src/header';
import { parse, type ParseResult } from '../src/parse-entry';
import { proxyHeader } from '../src/socket';
import { CORPUS, VALID } from './corpus';
import { bounded, bytewise, close, LISTED, listen, readAll, request, send, type Served, serve, until, V1_HEADER, V2_HEADER, whenBufferedWithEnd } from './helpers';
import { read, readmeBlocks } from './readme-blocks';
import { readHeader } from './readme-loop';

interface Outcome {
  app: { header: ProxyHeader | undefined; proxyHeader: ProxyHeader | undefined; data: Buffer }[];
  errors: string[];
  drops: string[];
}

/** What attach() did with a connection that sent `flight` and ended. */
async function attached(s: Served, flight: Buffer): Promise<Outcome> {
  const seen = { app: s.app.connections.length, errors: s.errors.length, drops: s.drops.length };
  const client = await send(s.port, [flight], { end: true });
  await client.closed;
  await s.settled();
  await until(() => s.app.connections[seen.app]?.ended === true || s.errors.length > seen.errors || s.drops.length > seen.drops);
  return {
    app: s.app.connections.slice(seen.app).map((view) => ({ header: view.header, proxyHeader: proxyHeader(view.socket), data: view.data })),
    errors: s.errors.slice(seen.errors).map(({ error }) => error.code),
    drops: s.drops.slice(seen.drops).map(({ reason }) => reason),
  };
}

/** What attach() does, by parse()'s answer for `bytes`, with `bytes` and then `after`. */
function expected(name: string, result: ParseResult, bytes: Buffer, after: Buffer): Outcome {
  switch (result.kind) {
    case 'header':
      return { app: [{ header: result.header, proxyHeader: result.header, data: Buffer.concat([bytes.subarray(result.length), after]) }], errors: [], drops: [] };
    case 'broken':
      return { app: [], errors: [result.code], drops: [] };
    case 'none':
      return { app: [], errors: ['missing'], drops: [] };
    case 'more':
      return assert.fail(`${name}: parse() asks for more`);
  }
}

const outcome = (result: ParseResult) => (result.kind === 'broken' ? result.code : result.kind);

test('parse() agrees with attach() on every input in the corpus', async () => {
  assert.deepEqual(new Set(CORPUS.map(({ bytes }) => outcome(parse(bytes)))), new Set(['header', 'malformed', 'checksum', 'none']), 'the outcomes the corpus spans');
  const s = await serve('net', { from: LISTED });
  try {
    for (const { name, bytes } of CORPUS) {
      const after = request();
      assert.deepEqual(await attached(s, Buffer.concat([bytes, after])), expected(name, parse(bytes), bytes, after), name);
    }
  } finally {
    await s.close();
  }
});

const IPV6_WITH_TLVS = VALID.find((bytes) => {
  const result = parse(bytes);
  return result.kind === 'header' && result.header.family === 'ipv6' && result.header.tlvs.length > 0;
})!;

const HEADERS_TO_CUT: [string, Buffer][] = [
  ['V1_HEADER', V1_HEADER],
  ['V2_HEADER', V2_HEADER],
  ['the IPv6 header with TLVs from VALID', IPV6_WITH_TLVS],
];

test('a header cut off where parse() asks for more is malformed when the connection ends there', async () => {
  const s = await serve('net', { from: LISTED });
  try {
    for (const [name, header] of HEADERS_TO_CUT) {
      for (const at of [1, header.length >> 1, header.length - 1]) {
        const label = `${name}, cut after ${at} bytes`;
        const bytes = header.subarray(0, at);
        assert.equal(parse(bytes).kind, 'more', label);
        assert.deepEqual(await attached(s, bytes), { app: [], errors: ['malformed'], drops: [] }, label);
      }
    }
  } finally {
    await s.close();
  }
});

type Listeners = Map<string | symbol, unknown[]>;

const listeners = (socket: net.Socket): Listeners => new Map(socket.eventNames().map((event) => [event, socket.rawListeners(event)]));

interface Reading {
  result: ParseResult;
  /** The socket's listeners before readHeader and once it settled. */
  before: Listeners;
  after: Listeners;
  socket: net.Socket;
}

/** A net server without the library, which reads each connection with readHeader once `ready` for it resolves. */
async function readerServer() {
  const server = net.createServer();
  const readings: Promise<Reading>[] = [];
  const reader = {
    port: 0,
    ready: (_socket: net.Socket): Promise<void> | void => {},
    /** Sends `chunks` and the end on a new connection, and returns how readHeader read it. */
    async read(chunks: Buffer[], label: string): Promise<Reading> {
      const n = readings.length;
      await send(reader.port, chunks, { end: true });
      await until(() => readings.length > n);
      return bounded(readings[n]!, 5_000, `readHeader, ${label}`);
    },
    close: () => close(server, reader.port),
  };
  server.on('connection', (socket: net.Socket) => {
    socket.on('error', () => {});
    const ready = reader.ready(socket);
    const reading = (async () => {
      await ready;
      const before = listeners(socket);
      const result = await readHeader(socket);
      return { result, before, after: listeners(socket), socket };
    })();
    // read() awaits it, maybe after it rejects
    reading.catch(() => {});
    readings.push(reading);
  });
  reader.port = await listen(server);
  return reader;
}

const HEADERS: [string, Buffer][] = [['V1_HEADER', V1_HEADER], ['V2_HEADER', V2_HEADER], ...VALID.map((bytes, i): [string, Buffer] => [`VALID[${i}]`, bytes])];

const DELIVERIES: { how: string; chunks: (flight: Buffer) => Buffer[][]; ready?: (socket: net.Socket, flight: Buffer) => Promise<void> }[] = [
  { how: 'in one write', chunks: (flight) => [[flight]] },
  { how: 'split into two writes at every byte boundary', chunks: (flight) => Array.from({ length: flight.length - 1 }, (_, i) => [flight.subarray(0, i + 1), flight.subarray(i + 1)]) },
  { how: 'a byte at a time', chunks: (flight) => [bytewise(flight)] },
  { how: 'already buffered when it is called', chunks: (flight) => [[flight]], ready: (socket, flight) => until(() => socket.readableLength >= flight.length) },
];

// Each test waits on timers, which tick only every 16 ms on Windows. One after another they take 45 s there.
describe('readHeader leaves the data after the header unread', { concurrency: 8 }, () => {
  for (const { how, chunks, ready } of DELIVERIES) {
    for (const [name, header] of HEADERS) {
      test(`${how}: ${name}`, async () => {
        const reader = await readerServer();
        try {
          const after = request();
          const flight = Buffer.concat([header, after]);
          reader.ready = (socket) => ready?.(socket, flight);
          for (const sent of chunks(flight)) {
            const label = `${name}, ${sent.length > 2 ? `${sent.length} writes of a byte` : `${sent.map((chunk) => chunk.length).join(' + ')} bytes`}`;
            const { result, before, after: left, socket } = await reader.read(sent, label);
            assert.deepEqual(result, parse(header), label);
            assert.deepEqual(left, before, `${label}: the listeners readHeader added are gone`);
            assert.deepEqual(await bounded(readAll(socket), 5_000, `the rest, ${label}`), after, label);
          }
        } finally {
          await reader.close();
        }
      });
    }
  }
});

test('readHeader settles as parse() answers on every input in the corpus', async () => {
  const reader = await readerServer();
  try {
    for (const { name, bytes } of CORPUS) {
      const after = request();
      const expected = parse(bytes);
      const { result, before, after: left, socket } = await reader.read([Buffer.concat([bytes, after])], name);
      assert.deepEqual(result, expected, name);
      assert.deepEqual(left, before, `${name}: the listeners readHeader added are gone`);
      if (expected.kind === 'header') assert.deepEqual(await bounded(readAll(socket), 5_000, `the rest, ${name}`), Buffer.concat([bytes.subarray(expected.length), after]), name);
      else socket.destroy();
    }
  } finally {
    await reader.close();
  }
});

test('readHeader ends with more when the connection ends mid-header', async () => {
  const reader = await readerServer();
  try {
    for (const [name, header] of HEADERS_TO_CUT) {
      for (const at of [0, 1, header.length >> 1, header.length - 1]) {
        const bytes = header.subarray(0, at);
        const ways: [string, (socket: net.Socket) => Promise<void> | void][] = [['as it comes', () => {}]];
        // whenBufferedWithEnd needs a byte to read before the end
        if (at > 0) ways.push(['with the end buffered before it is called', (socket) => new Promise((resolve) => whenBufferedWithEnd(socket, at, () => resolve()))]);
        for (const [way, ready] of ways) {
          const label = `${name}, cut after ${at} bytes, ${way}`;
          reader.ready = ready;
          const { result, before, after, socket } = await reader.read(at > 0 ? [bytes] : [], label);
          assert.equal(result.kind, 'more', label);
          assert.deepEqual(result, parse(bytes), label);
          assert.deepEqual(after, before, `${label}: the listeners readHeader added are gone`);
          socket.destroy();
        }
      }
    }
  } finally {
    await reader.close();
  }
});

test('readHeader settles at once on a socket that has already closed', async () => {
  const reader = await readerServer();
  try {
    reader.ready = (socket) => new Promise((resolve) => socket.once('close', () => resolve()).resume());
    const { result, before, after } = await reader.read([], 'a closed socket');
    assert.deepEqual(result, { kind: 'more', needed: 1 });
    assert.deepEqual(after, before);
  } finally {
    await reader.close();
  }
});

/** `function readHeader` through its closing brace, without `export`, dedented by the indent of its first line. */
function readHeaderIn(source: string, where: string): string {
  const match = /^( *)(?:export )?(function readHeader\([\s\S]*?^\1\}$)/m.exec(source);
  assert.ok(match, `${where} has no function readHeader`);
  const [, indent, code] = match;
  // the match starts after the first line's indent
  return code!
    .split('\n')
    .map((line, i) => (i === 0 ? line : line.slice(indent!.length)))
    .join('\n');
}

test("the README's readHeader is the one these tests run", () => {
  const block = readmeBlocks().find(({ section }) => section === '`parse(bytes)`');
  assert.ok(block, 'the README has no TypeScript block under `parse(bytes)`');
  assert.equal(readHeaderIn(block.code, 'the first block under `parse(bytes)`'), readHeaderIn(read('test/readme-loop.ts'), 'test/readme-loop.ts'));
});
