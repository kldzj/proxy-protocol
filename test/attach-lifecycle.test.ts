import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Duplex, duplexPair } from 'node:stream';
import { test } from 'node:test';
import tls from 'node:tls';
import { attach, inspectState, type ProxyProtocolDropReason } from '../src/attach';
import type { ProtocolErrorCode } from '../src/errors';
import type { Options } from '../src/options';
import { v2 } from './encode';
import {
  appView,
  bounded,
  close,
  connectionCount,
  delay,
  drops,
  errors,
  HOST,
  type Kind,
  LISTED,
  listen,
  parseResponse,
  REQUEST_BODY,
  request,
  runNode,
  send,
  type Served,
  serve,
  serverRead,
  serverSide,
  sha,
  socketPath,
  turns,
  UNLISTED,
  until,
  V1_HEADER,
  V2_HEADER,
  VISITOR,
  VISITOR6,
} from './helpers';
import { CERT, HAS_TLS_SOCKET, KEY } from './tls-helpers';

const KINDS: Kind[] = ['net', 'http'];
const SERVERS: Record<string, () => net.Server> = {
  net: () => net.createServer(),
  http: () => http.createServer(),
  https: () => https.createServer({ key: KEY, cert: CERT }),
  tls: () => tls.createServer({ key: KEY, cert: CERT }),
  h2c: () => http2.createServer() as unknown as net.Server,
  h2: () => http2.createSecureServer({ key: KEY, cert: CERT }),
};
const PAYLOAD = Buffer.from('payload after the header', 'latin1');
const MID_HEADER = V2_HEADER.subarray(0, 20);

function closeServer(server: net.Server): Promise<number> {
  const start = performance.now();
  return new Promise((resolve) => server.close(() => resolve(performance.now() - start)));
}

// helpers.ts tracks only TCP clients
const pathClients = new Set<net.Socket>();

/** Connects to a Unix socket or named pipe and sends `data`, then ends if asked. */
async function sendTo(path: string, data: Buffer, end = false): Promise<{ socket: net.Socket; received(): Buffer; closed: Promise<void> }> {
  const socket = net.connect(path);
  pathClients.add(socket);
  socket.once('close', () => pathClients.delete(socket));
  socket.on('error', () => {});
  const chunks: Buffer[] = [];
  socket.on('data', (d: Buffer) => chunks.push(d));
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  await once(socket, 'connect');
  if (data.length > 0) socket.write(data);
  if (end) socket.end();
  return { socket, received: () => Buffer.concat(chunks), closed };
}

/** Destroys every connection to a Unix socket or named pipe server, both sides, closes it and removes the socket file. */
async function closePath(server: net.Server, path: string, app: ReturnType<typeof appView>): Promise<void> {
  for (const socket of pathClients) socket.destroy();
  for (const { socket } of app.connections) socket.destroy();
  await bounded(closeServer(server), 5_000, 'the server to close');
  if (process.platform !== 'win32') rmSync(path, { force: true });
}

// close() runs until the server's 'close', which waits for the drops it made, and so for their listeners.
test("a connection a 'proxyProtocolDrop' listener passes in as close() runs is dropped as 'server-closed' before the server's 'close'", async () => {
  const makers: Record<string, () => net.Server> = {
    net: () => net.createServer(),
    http: () => http.createServer(),
    tls: () => tls.createServer({ key: KEY, cert: CERT }),
    https: () => https.createServer({ key: KEY, cert: CERT }),
    h2: () => http2.createSecureServer({ key: KEY, cert: CERT }),
  };
  const stream = () => Object.assign(new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() }), { remoteAddress: '192.0.2.1', remotePort: 40001 });
  for (const [kind, make] of Object.entries(makers)) {
    const server = attach(make(), { from: 'anywhere', headerTimeout: 60_000 });
    await listen(server);
    const log: string[] = [];
    server.on('connection', () => log.push('handed on'));
    server.on('proxyProtocolDrop', (reason: string) => log.push(`drop ${reason}`));
    server.on('close', () => log.push("the server's 'close'"));
    const held = stream();
    const late = stream();
    server.emit('connection', held);
    server.on('proxyProtocolDrop', (_reason: string, socket: Duplex) => {
      if (socket !== held) return;
      server.emit('connection', late);
      late.push(V1_HEADER);
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.deepEqual(log, ['drop server-closed', 'drop server-closed', "the server's 'close'"], kind);
    assert.equal(late.destroyed, true, kind);
    assert.deepEqual(inspectState(server), { pending: 0, links: 0 }, kind);
    // listening again, it reads connections as before
    await listen(server);
    const again = stream();
    server.emit('connection', again);
    again.push(V1_HEADER);
    await turns();
    assert.deepEqual(log.slice(3), ['handed on'], kind);
    again.destroy();
    held.destroy();
    await close(server);
  }
});

// http2's close() returns undefined on some Node.js versions. A call a stream's hook makes while close() lets it go runs
// only after that close(), so its result isn't known yet, and it returns the server on every kind.
test("close() and closeAllConnections() return what they return without the library on every kind of server, also when a drop listener calls close() while another close() runs; close() a stream's hook calls returns the server, even where close() returns undefined", async () => {
  type Closable = net.Server & { closeAllConnections?: () => unknown };
  for (const [kind, make] of Object.entries(SERVERS)) {
    const plain = make() as Closable;
    await listen(plain);
    const plainAll = plain.closeAllConnections?.();
    const plainClose = plain.close();

    const server = attach(make(), { from: 'anywhere', headerTimeout: 60_000 }) as Closable;
    await listen(server);
    assert.equal(server.closeAllConnections?.(), plainAll, kind);
    const inHook: unknown[] = [];
    // a stream's hook runs as close() lets the stream go, while that close() still runs
    const hooked = new Duplex({
      read() {},
      write: (_chunk, _encoding, callback) => callback(),
      destroy(error, callback) {
        inHook.push(server.close());
        if (server.closeAllConnections) inHook.push(server.closeAllConnections());
        callback(error);
      },
    });
    const held = Object.assign(new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() }), { remoteAddress: '192.0.2.1', remotePort: 40001 });
    server.emit('connection', Object.assign(hooked, { remoteAddress: '192.0.2.2', remotePort: 40002 }));
    server.emit('connection', held);
    const inDrop: unknown[] = [];
    server.on('proxyProtocolDrop', () => inDrop.push(server.close()));
    const closed = once(server, 'close');
    assert.equal(server.close(), plainClose === plain ? server : plainClose, kind);
    // the one exception: the server, whatever close() returns without the library
    assert.deepEqual(inHook, server.closeAllConnections ? [server, plainAll] : [server], kind);
    await closed;
    assert.equal(inDrop.length, 2, kind);
    for (const returned of inDrop) assert.equal(returned, plainClose === plain ? server : plainClose, kind);
  }
});

for (const kind of KINDS) {
  test(`${kind}: close() destroys held sockets at once and drops them as 'server-closed'`, async () => {
    const listed = await serve(kind, { from: LISTED, headerTimeout: 2_000 });
    const unlisted = await serve(kind, { from: UNLISTED, headerTimeout: 2_000 });
    try {
      const midHeader = await send(listed.port, [MID_HEADER]);
      const waiting = await send(unlisted.port, []);
      await serverRead(midHeader.socket, MID_HEADER.length);
      await until(() => inspectState(listed.server)?.pending === 1 && inspectState(unlisted.server)?.pending === 1);
      for (const s of [listed, unlisted]) {
        const ms = await bounded(closeServer(s.server), 15_000, 'close()');
        // without the library's help, close() would wait for the headerTimeout
        assert.ok(ms < 1_000, `close() took ${Math.round(ms)} ms`);
      }
      await bounded(Promise.all([midHeader.closed, waiting.closed]), 5_000, 'the held connections to close');
      // past the deadline, so a report it might still make would have come
      await delay(midHeader.connectedAt + 2_150 - performance.now());
      assert.deepEqual(listed.errors, []);
      assert.deepEqual(unlisted.errors, []);
      for (const s of [listed, unlisted]) assert.deepEqual(s.drops.map(({ reason, destroyed }) => ({ reason, destroyed })), [{ reason: 'server-closed', destroyed: true }]);
      assert.equal(listed.app.connections.length + unlisted.app.connections.length, 0);
      assert.deepEqual(inspectState(listed.server), { pending: 0, links: 0 });
      assert.deepEqual(inspectState(unlisted.server), { pending: 0, links: 0 });
    } finally {
      await listed.close();
      await unlisted.close();
    }
  });

  test(`${kind}: close() drops every held socket before its callback and the server's 'close', each for what ended it`, async () => {
    const s = await serve(kind, { from: LISTED });
    try {
      const midHeader = await send(s.port, [MID_HEADER]);
      const waiting = await send(s.port, []);
      const destroyed = await send(s.port, []);
      await serverRead(midHeader.socket, MID_HEADER.length);
      await until(() => inspectState(s.server)?.pending === 3);
      const order: string[] = [];
      s.server.on('close', () => order.push(`'close' after ${s.drops.length} drops`));
      serverSide(destroyed.socket)!.destroy();
      await bounded(
        new Promise<void>((resolve) =>
          s.server.close(() => {
            order.push(`callback after ${s.drops.length} drops`);
            resolve();
          }),
        ),
        5_000,
        'close()',
      );
      assert.deepEqual(order, ["'close' after 3 drops", 'callback after 3 drops']);
      assert.deepEqual(
        s.drops.map((d) => [d.reason, d.socket.remotePort]),
        [
          ['server-closed', midHeader.socket.localPort],
          ['server-closed', waiting.socket.localPort],
          ['destroyed', destroyed.socket.localPort],
        ],
      );
      await bounded(Promise.all([midHeader.closed, waiting.closed, destroyed.closed]), 5_000, 'the held connections to close');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(s.drops.length, 3);
    } finally {
      await s.close();
    }
  });

}

test("Symbol.asyncDispose lets held sockets go at once on every kind of server, and resolves once the server has closed, as without the library", async () => {
  for (const [kind, make] of Object.entries(SERVERS)) {
    const server = attach(make(), { from: LISTED });
    const dropped = drops(server);
    const failed = errors(server);
    const port = await listen(server);
    const client = net.connect(port, HOST);
    client.on('error', () => {});
    await once(client, 'connect');
    client.write(MID_HEADER);
    await until(() => inspectState(server)?.pending === 1);
    let closed = false;
    server.once('close', () => (closed = true));
    const start = performance.now();
    const disposed = server[Symbol.asyncDispose]();
    assert.ok(disposed instanceof Promise, kind);
    assert.equal(await bounded(disposed, 5_000, `${kind} to dispose`), undefined, kind);
    // well before the 10-second headerTimeout
    assert.ok(performance.now() - start < 1_000, `${kind}: disposing took ${Math.round(performance.now() - start)} ms`);
    assert.equal(closed, true, kind);
    assert.deepEqual(failed, [], kind);
    assert.deepEqual(dropped.map((d) => d.reason), ['server-closed'], kind);
    client.destroy();
  }
});

test("Symbol.asyncDispose called by a stream's hook as close() lets the stream go settles as it does right after close() without the library", async () => {
  const settled = (promise: Promise<unknown>) =>
    promise.then(
      (value) => `resolved ${String(value)}`,
      (error: NodeJS.ErrnoException) => `rejected ${error.code}`,
    );
  for (const [kind, make] of Object.entries(SERVERS)) {
    const plain = make();
    await listen(plain);
    plain.close();
    const expected = await settled(plain[Symbol.asyncDispose]());

    const server = attach(make(), { from: 'anywhere', headerTimeout: 60_000 });
    await listen(server);
    let inHook: Promise<unknown> | undefined;
    const hooked = new Duplex({
      read() {},
      write: (_chunk, _encoding, callback) => callback(),
      destroy(error, callback) {
        inHook = server[Symbol.asyncDispose]();
        callback(error);
      },
    });
    server.emit('connection', Object.assign(hooked, { remoteAddress: '192.0.2.2', remotePort: 40002 }));
    server.close();
    assert.ok(inHook instanceof Promise, kind);
    assert.equal(await bounded(settled(inHook), 5_000, `${kind}'s dispose`), expected, kind);
  }
});

test('a Symbol.asyncDispose already on the instance is the one called, once held sockets are let go', async () => {
  const server = net.createServer();
  const calls: number[] = [];
  Object.defineProperty(server, Symbol.asyncDispose, {
    value: async function (this: net.Server) {
      calls.push(inspectState(this)?.pending ?? -1);
      await promisify(this.close).call(this);
      return 'own';
    },
    configurable: true,
    writable: true,
  });
  attach(server, { from: LISTED });
  const dropped = drops(server);
  const port = await listen(server);
  const client = net.connect(port, HOST);
  client.on('error', () => {});
  await once(client, 'connect');
  client.write(MID_HEADER);
  await until(() => inspectState(server)?.pending === 1);
  assert.equal(await bounded(server[Symbol.asyncDispose]() as Promise<unknown>, 5_000, 'the server to dispose'), 'own');
  assert.deepEqual(calls, [0]);
  assert.deepEqual(dropped.map((d) => d.reason), ['server-closed']);
  client.destroy();
});

test("a held stream that never emits 'close' is let go at once by close(), and dropped before its callback", async () => {
  const s = await serve('net', { from: 'anywhere' });
  try {
    const stream = new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, callback) => callback() });
    s.server.emit('connection', stream);
    stream.push(MID_HEADER);
    assert.equal(inspectState(s.server)?.pending, 1);
    const atCallback = new Promise<string[]>((resolve) => s.server.close(() => resolve(s.drops.map((d) => d.reason))));
    assert.equal(stream.destroyed, true);
    assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
    assert.deepEqual(await bounded(atCallback, 1_000, "close()'s callback"), ['server-closed']);
  } finally {
    await s.close();
  }
});

test('a server closed while a connection is still open, then listening again, serves new connections, as without the library', async () => {
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.resume();
    socket.write(`hi ${socket.remoteAddress}\n`);
  });
  attach(server, { from: HOST });
  const outcomes: string[] = [];
  server.on('proxyProtocolDrop', (reason: string) => outcomes.push(`drop ${reason}`));
  server.on('proxyProtocolError', (e: { code: string }) => outcomes.push(`error ${e.code}`));
  const first = net.connect(await listen(server), HOST);
  first.on('error', () => {});
  first.write(V1_HEADER);
  first.setEncoding('latin1');
  const [greeting] = (await once(first, 'data')) as [string];
  assert.equal(greeting, `hi ${VISITOR.address}\n`);
  server.close();
  const second = net.connect(await listen(server), HOST);
  second.on('error', () => {});
  second.write(V1_HEADER);
  second.setEncoding('latin1');
  const answer = await bounded(Promise.race([once(second, 'data').then(([d]) => d as string), once(second, 'close').then(() => 'closed')]), 2_000, 'an answer');
  first.destroy();
  second.destroy();
  await close(server);
  assert.equal(answer, `hi ${VISITOR.address}\n`);
  assert.deepEqual(outcomes, []);
});

test("sockets handed on keep V8's fast properties, connection after connection, as without the library", async () => {
  const result = await runNode(`
    require('node:v8').setFlagsFromString('--allow-natives-syntax');
    const fast = new Function('s', 'return %HasFastProperties(s)');
    const net = require('node:net');
    const { attach } = require('@kldzj/proxy-protocol');
    const seen = [];
    const run = async (options) => {
      const server = net.createServer((s) => { seen.push((options ? 'attached' : 'plain') + ' ' + fast(s)); s.destroy(); });
      if (options) attach(server, options);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      for (let i = 0; i < 3; i++) {
        const c = net.connect(server.address().port, '127.0.0.1');
        c.on('error', () => {});
        if (options) c.write('PROXY TCP4 203.0.113.7 198.51.100.9 51234 443\\r\\n');
        await new Promise((resolve) => c.on('close', resolve));
      }
      server.close();
    };
    (async () => {
      await run(undefined);
      await run({ from: '127.0.0.1' });
      await run({ from: '127.0.0.1', overrideRemote: false });
      console.log(JSON.stringify(seen));
    })();
  `);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), [...Array(3).fill('plain true'), ...Array(6).fill('attached true')]);
});

test("a held socket's header deadline doesn't keep the process running", async () => {
  const result = await runNode(`
    const net = require('node:net');
    const { PassThrough } = require('node:stream');
    const { attach } = require('@kldzj/proxy-protocol');
    const server = attach(net.createServer(), { from: 'anywhere', headerTimeout: 10000 });
    const started = Date.now();
    process.on('exit', () => console.log(Date.now() - started));
    server.emit('connection', new PassThrough());
  `);
  assert.ok(Number(result.stdout) < 5_000, result.stdout + result.stderr);
});

test('a socket passed on with its header in reaches the app within the emit, so close() right after finds nothing to drop', async () => {
  const s = await serve('net', { from: 'anywhere' });
  const [client, inner] = duplexPair();
  try {
    client.write(Buffer.concat([V1_HEADER, PAYLOAD]));
    await new Promise((resolve) => setImmediate(resolve));
    s.server.emit('connection', inner);
    assert.equal(s.app.connections.length, 1, 'handed on within the emit');
    assert.equal(inspectState(s.server)?.pending, 0);
    const callback = new Promise<string[]>((resolve) => s.server.close(() => resolve(s.drops.map((d) => d.reason))));
    assert.deepEqual(await bounded(callback, 1_000, "close()'s callback"), []);
    await until(() => s.app.connections[0]!.data.length === PAYLOAD.length);
    assert.deepEqual(s.app.connections[0]!.data, PAYLOAD);
  } finally {
    client.destroy();
    await s.close();
  }
});

// A stream's own hooks run while the library adds and removes its listeners, and can close the server there.
test("a stream whose hooks close the server while the library settles it gets one outcome and keeps none of the library's listeners", async (t) => {
  const cases: { name: string; on: 'newListener' | 'removeListener'; event: string; stream?: object; options?: Partial<Options>; start(stream: Duplex, server: net.Server): void; outcome: string }[] = [
    { name: 'rejected as missing', on: 'removeListener', event: 'readable', start: (stream) => stream.push('GET / HTTP/1.1\r\n\r\n'), outcome: 'error missing' },
    { name: 'dropped as closed', on: 'removeListener', event: 'readable', start: (stream) => stream.push(null), outcome: 'drop closed' },
    { name: 'dropped by close()', on: 'removeListener', event: 'readable', start: (_stream, server) => server.close(), outcome: 'drop server-closed' },
    {
      name: 'dropped as destroyed at its deadline',
      on: 'removeListener',
      event: 'readable',
      stream: { emitClose: false },
      options: { headerTimeout: 50 },
      start: (stream) => stream.destroy(),
      outcome: 'drop destroyed',
    },
    { name: 'dropped by close() while its listeners are added', on: 'newListener', event: 'close', start: () => {}, outcome: 'drop server-closed' },
  ];
  for (const { name, on, event, stream: own, options, start, outcome } of cases) {
    await t.test(name, async () => {
      const server = attach(net.createServer(), { from: 'anywhere', ...options });
      const outcomes: string[] = [];
      server.on('connection', () => outcomes.push('handed on'));
      server.on('proxyProtocolError', (error: { code: string }) => outcomes.push(`error ${error.code}`));
      server.on('proxyProtocolDrop', (reason: string) => outcomes.push(`drop ${reason}`));
      const stream = new Duplex({ ...own, read() {}, write: (_chunk, _encoding, callback) => callback() });
      stream.on(on, (name: string) => {
        if (name === event) server.close();
      });
      server.emit('connection', stream);
      start(stream, server);
      await until(() => outcomes.length > 0);
      await turns();
      assert.deepEqual(outcomes, [outcome]);
      assert.equal(inspectState(server)?.pending, 0);
      assert.deepEqual(stream.eventNames().filter((name) => name !== on), []);
    });
  }
});

// A throw from a drop listener is the process's uncaught exception, as from any other drop.
test("a throwing drop listener doesn't throw out of close(), and the callback still runs", async () => {
  const result = await runNode(`
    const net = require('node:net');
    const { attach } = require('@kldzj/proxy-protocol');
    const seen = [];
    process.on('uncaughtException', (e) => seen.push('uncaught: ' + e.message));
    const server = attach(net.createServer(), { from: '127.0.0.1' });
    server.on('proxyProtocolDrop', (reason) => { throw new Error('from the drop listener, ' + reason); });
    server.listen(0, '127.0.0.1', () => {
      const socket = net.connect(server.address().port, '127.0.0.1');
      socket.on('error', () => {});
      server.on('connection', () => {});
      // net counts a socket as it emits it, and this one sends nothing, so once counted it is held
      const whenHeld = () => server.getConnections((error, count) => (count === 1 ? closeNow() : setImmediate(whenHeld)));
      whenHeld();
    });
    function closeNow() {
      try {
        server.close(() => {
          seen.push('callback');
          console.log(JSON.stringify(seen));
        });
        seen.push('close() returned');
      } catch (e) {
        seen.push('close() threw: ' + e.message);
      }
    }
  `);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['close() returned', 'uncaught: from the drop listener, server-closed', 'callback']);
});

test('close, closeAllConnections and Symbol.asyncDispose become non-enumerable instance wrappers, closeAllConnections only where the server has one', () => {
  const plain = attach(net.createServer(), { from: LISTED });
  const web = attach(http.createServer(), { from: LISTED });
  for (const [server, names] of [
    [plain, ['close', Symbol.asyncDispose]],
    [web, ['close', 'closeAllConnections', Symbol.asyncDispose]],
  ] as const) {
    for (const name of names) {
      const descriptor = Object.getOwnPropertyDescriptor(server, name);
      assert.equal(typeof descriptor?.value, 'function', String(name));
      assert.equal(descriptor?.enumerable, false, String(name));
    }
    assert.ok(!Object.keys(server).some((key) => ['emit', 'close', 'closeAllConnections'].includes(key)));
  }
  assert.equal(Object.hasOwn(plain, 'closeAllConnections'), false);
  assert.equal('closeAllConnections' in plain, false);
});

test('a close() put on the instance before attach is the one called, otherwise a prototype patched later runs', async () => {
  const calls: string[] = [];
  const own = net.createServer();
  const inner = own.close;
  own.close = function (this: net.Server, callback?: (error?: Error) => void) {
    calls.push('own');
    return Reflect.apply(inner, this, [callback]);
  };
  attach(own, { from: LISTED });

  class Server extends net.Server {}
  const patched = attach(new Server(), { from: LISTED });
  Server.prototype.close = function (this: net.Server, callback?: (error?: Error) => void) {
    calls.push('prototype');
    return Reflect.apply(net.Server.prototype.close, this, [callback]);
  };

  try {
    for (const server of [own, patched]) {
      const port = await listen(server);
      const midHeader = await send(port, [MID_HEADER]);
      await serverRead(midHeader.socket, MID_HEADER.length);
      assert.equal(inspectState(server)?.pending, 1);
      const ms = await bounded(closeServer(server), 15_000, 'close()');
      // well before the 10-second headerTimeout
      assert.ok(ms < 1_000, `close() took ${Math.round(ms)} ms`);
      await bounded(midHeader.closed, 5_000, 'the held connection to close');
    }
    assert.deepEqual(calls, ['own', 'prototype']);
  } finally {
    for (const server of [own, patched]) if (server.listening) await close(server);
  }
});

test('close() on http drops sockets still sending a header, closes idle ones and lets a request in flight finish', async () => {
  const seen: (string | undefined)[] = [];
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const server = http.createServer((req, res) => {
    seen.push(req.socket.remoteAddress);
    if (req.url !== '/slow') return res.end('fast');
    released.then(() => res.end('slow'));
  });
  const errs = errors(server);
  const dropped = drops(server);
  attach(server, { from: LISTED });
  const port = await listen(server);
  const get = (path: string, connection: string) => Buffer.concat([V1_HEADER, Buffer.from(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: ${connection}\r\n\r\n`, 'latin1')]);
  try {
    const idle = await send(port, [get('/fast', 'keep-alive')]);
    await until(() => idle.received().toString('latin1').endsWith('fast'));
    const inFlight = await send(port, [get('/slow', 'close')]);
    await until(() => seen.length === 2);
    const midHeader = await send(port, [MID_HEADER]);
    await serverRead(midHeader.socket, MID_HEADER.length);
    assert.equal(inspectState(server)?.pending, 1);
    const midHeaderPort = midHeader.socket.localPort;

    let closed = false;
    const closing = closeServer(server).then(() => (closed = true));
    await bounded(Promise.all([midHeader.closed, idle.closed]), 5_000, 'the idle connection and the one sending a header to close');
    await new Promise((resolve) => setImmediate(resolve));
    // the request in flight still holds close() open
    assert.equal(closed, false);
    assert.equal(inFlight.received().length, 0);

    const start = performance.now();
    release();
    await bounded(Promise.all([closing, inFlight.closed]), 5_000, 'the answer and close()');
    const ms = performance.now() - start;
    // and not at the keep-alive timeout or the headerTimeout
    assert.ok(ms < 1_000, `close() finished ${Math.round(ms)} ms after the answer was let go`);
    const response = parseResponse(inFlight.received());
    assert.equal(response.status, 200);
    assert.equal(response.body, 'slow');
    assert.deepEqual(seen, [VISITOR.address, VISITOR.address]);
    assert.deepEqual(errs, []);
    assert.deepEqual(
      dropped.map((d) => [d.reason, d.socket.remotePort]),
      [['server-closed', midHeaderPort]],
    );
  } finally {
    release();
    if (server.listening) await close(server, port);
  }
});

test("closeAllConnections() drops a held socket before the server's 'close' that destroying it brings on", async () => {
  const s = await serve('http', { from: LISTED });
  try {
    const midHeader = await send(s.port, [MID_HEADER]);
    await serverRead(midHeader.socket, MID_HEADER.length);
    const order: string[] = [];
    s.server.on('close', () => order.push(`'close' after ${s.drops.length} drops`));
    // net's own close(), which the library doesn't wrap, stops listening and leaves the held socket open
    net.Server.prototype.close.call(s.server);
    assert.equal(inspectState(s.server)?.pending, 1);
    (s.server as http.Server).closeAllConnections();
    await bounded(midHeader.closed, 5_000, 'the held connection to close');
    await until(() => order.length === 1);
    assert.deepEqual(order, ["'close' after 1 drops"]);
    assert.deepEqual(s.drops.map((d) => d.reason), ['server-closed']);
  } finally {
    await s.close();
  }
});

test("closeAllConnections() alone leaves the server listening, and the next connection's header is read", async () => {
  const s = await serve('http', { from: LISTED });
  try {
    const midHeader = await send(s.port, [MID_HEADER]);
    await serverRead(midHeader.socket, MID_HEADER.length);
    (s.server as http.Server).closeAllConnections();
    await bounded(midHeader.closed, 5_000, 'the held connection to close');
    const next = await send(s.port, [Buffer.concat([V1_HEADER, request()])]);
    await bounded(next.closed, 5_000, 'the next connection to close');
    assert.equal(parseResponse(next.received()).body?.remoteAddress, VISITOR.address);
    assert.deepEqual(s.drops.map((d) => d.reason), ['server-closed']);
  } finally {
    await s.close();
  }
});

test('closeAllConnections() on http also destroys sockets still sending a header', async () => {
  const s = await serve('http', { from: LISTED });
  try {
    const idle = await send(s.port, [Buffer.concat([V1_HEADER, request('POST', REQUEST_BODY, 'keep-alive')])]);
    await until(() => parseResponse(idle.received()).body?.remoteAddress !== undefined);
    const midHeader = await send(s.port, [MID_HEADER]);
    await serverRead(midHeader.socket, MID_HEADER.length);
    assert.equal(inspectState(s.server)?.pending, 1);

    const start = performance.now();
    (s.server as http.Server).closeAllConnections();
    await bounded(Promise.all([idle.closed, midHeader.closed]), 15_000, 'the connections to close');
    const ms = performance.now() - start;
    // well before the 10-second headerTimeout and the 5-second keep-alive timeout
    assert.ok(ms < 1_000, `the connections closed after ${Math.round(ms)} ms`);
    await s.settled();
    assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
    assert.deepEqual(s.errors, []);
    assert.deepEqual(s.drops.map((d) => d.reason), ['server-closed']);
  } finally {
    await s.close();
  }
});

for (const kind of KINDS) {
  test(`${kind}: attach works before listen(), right after it and after 'listening'`, async () => {
    for (const when of ['before listen()', 'right after listen()', "after 'listening'"] as const) {
      const server = kind === 'net' ? net.createServer() : http.createServer();
      const app = appView(server);
      const errs = errors(server);
      const options: Options = { from: LISTED };
      if (when === 'before listen()') attach(server, options);
      server.listen(0, HOST);
      if (when === 'right after listen()') attach(server, options);
      await once(server, 'listening');
      if (when === "after 'listening'") attach(server, options);
      const port = (server.address() as net.AddressInfo).port;
      try {
        if (kind === 'net') {
          await send(port, [Buffer.concat([V1_HEADER, PAYLOAD])], { end: true });
          await until(() => app.connections[0]?.ended === true);
          assert.equal(app.connections[0]!.remoteAddress, VISITOR.address, when);
          assert.deepEqual(app.connections[0]!.data, PAYLOAD, when);
        } else {
          const client = await send(port, [Buffer.concat([V1_HEADER, request()])]);
          await bounded(client.closed, 5_000, `the response (${when})`);
          const response = parseResponse(client.received());
          assert.equal(response.status, 200, when);
          assert.equal(response.body.remoteAddress, VISITOR.address, when);
        }
        assert.deepEqual(errs, [], when);
      } finally {
        await close(server, port);
      }
    }
  });
}

test('attach refuses a server it is already attached to, keeping the first wrappers', () => {
  const server = http.createServer();
  attach(server, { from: LISTED });
  const before = { emit: server.emit, close: server.close, closeAllConnections: server.closeAllConnections };
  assert.throws(() => attach(server, { from: 'anywhere' }), (e: Error) => e instanceof TypeError && /already/.test(e.message));
  assert.deepEqual({ emit: server.emit, close: server.close, closeAllConnections: server.closeAllConnections }, before);
});

test('attach refuses a server created with pauseOnConnect, saying why and what to do, and leaves it untouched', () => {
  for (const server of [net.createServer({ pauseOnConnect: true }), new tls.Server({ pauseOnConnect: true })]) {
    assert.throws(
      () => attach(server, { from: LISTED }),
      (e: Error) => e instanceof TypeError && /first bytes/.test(e.message) && /unread/.test(e.message) && /Create the server without pauseOnConnect/.test(e.message),
    );
    for (const name of ['emit', 'close', 'closeAllConnections', Symbol.asyncDispose]) assert.equal(Object.hasOwn(server, name), false, String(name));
    assert.equal(inspectState(server), undefined);
  }
});

test('a socket one attached server hands to another attached http server is parsed once', async () => {
  // An inner server that trusts nobody would close the socket if it read it again.
  for (const innerFrom of [LISTED, UNLISTED]) {
    const inner = await serve('http', { from: innerFrom });
    const handed: (string | undefined)[] = [];
    const outer = net.createServer((socket) => {
      handed.push(socket.remoteAddress);
      inner.server.emit('connection', socket);
    });
    const outerErrors = errors(outer);
    attach(outer, { from: LISTED });
    const port = await listen(outer);
    try {
      const client = await send(port, [Buffer.concat([V1_HEADER, request()])]);
      await bounded(client.closed, 5_000, 'the response');
      const response = parseResponse(client.received());
      assert.equal(response.status, 200, innerFrom);
      assert.equal(response.body.remoteAddress, VISITOR.address, innerFrom);
      assert.equal(response.body.sha, sha(REQUEST_BODY), innerFrom);
      assert.deepEqual(handed, [VISITOR.address], innerFrom);
      assert.equal(inner.app.requests[0]?.remoteAddress, VISITOR.address, innerFrom);
      assert.deepEqual(inner.errors, [], innerFrom);
      assert.deepEqual(outerErrors, [], innerFrom);
      assert.deepEqual(inspectState(inner.server), { pending: 0, links: 0 });
      assert.deepEqual(inspectState(outer), { pending: 0, links: 0 });
    } finally {
      await close(outer);
      await inner.close();
    }
  }
});

// Two versions of the library in node_modules are two copies of its code.
test('a socket one copy of the library read is not read again by another copy, which sees its header', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-protocol-copies-'));
  const [one, two] = ['one', 'two'].map((name) => {
    cpSync(join(__dirname, '..', '..', 'dist'), join(dir, name), { recursive: true });
    return require(join(dir, name, 'index.js')) as typeof import('../src/index');
  });
  const inside = v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', source: '6.6.6.6', destination: '198.51.100.9', sourcePort: 6666, destinationPort: 443 });
  try {
    // the inner server lists the visitor's range but not the proxy, or only the proxy
    for (const [options, sent, status] of [
      [{ from: '203.0.113.0/24', strict: false }, inside, 400],
      [{ from: LISTED }, Buffer.alloc(0), 200],
    ] as const) {
      const seen: { remoteAddress?: string; source?: unknown }[] = [];
      const inner = http.createServer((req, res) => res.end(JSON.stringify({ remoteAddress: req.socket.remoteAddress })));
      const innerErrors = errors(inner);
      two!.attach(inner, options);
      inner.on('connection', (socket: net.Socket) => seen.push({ remoteAddress: socket.remoteAddress, source: two!.proxyHeader(socket)?.source }));
      const outer = one!.attach(net.createServer((socket) => inner.emit('connection', socket)), { from: LISTED });
      const port = await listen(outer);
      try {
        const client = await send(port, [Buffer.concat([V1_HEADER, sent, request('GET', Buffer.alloc(0))])]);
        await bounded(client.closed, 5_000, 'the response');
        const response = parseResponse(client.received());
        const name = `inner from ${options.from}`;
        assert.deepEqual(seen, [{ remoteAddress: VISITOR.address, source: VISITOR }], name);
        assert.deepEqual(innerErrors, [], name);
        assert.equal(response.status, status, name);
        if (status === 200) assert.equal(response.body.remoteAddress, VISITOR.address, name);
      } finally {
        await close(outer);
        await close(inner);
      }
    }
    // a TLS server links its TLSSockets to what the other copy read, by tlsSocket.socket or by the real 4-tuple
    const seen: { remoteAddress?: string; source?: unknown }[] = [];
    const inner = two!.attach(tls.createServer({ key: KEY, cert: CERT }), { from: UNLISTED });
    inner.on('secureConnection', (socket: tls.TLSSocket) => {
      seen.push({ remoteAddress: socket.remoteAddress, source: two!.proxyHeader(socket)?.source });
      socket.end();
    });
    const outer = one!.attach(net.createServer((socket) => inner.emit('connection', socket)), { from: LISTED });
    const port = await listen(outer);
    try {
      const client = await send(port, [V1_HEADER]);
      const secure = tls.connect({ socket: client.socket, servername: 'localhost', ca: CERT });
      secure.on('error', () => {});
      secure.resume();
      await bounded(once(secure, 'close'), 5_000, 'the TLS connection');
      assert.deepEqual(seen, [{ remoteAddress: VISITOR.address, source: VISITOR }]);
      const { inspectState: inspect } = require(join(dir, 'two', 'attach.js')) as typeof import('../src/attach');
      assert.deepEqual(inspect(inner), { pending: 0, links: 0 });
    } finally {
      await close(outer);
      await close(inner);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a server one copy of the library attached is refused by another copy, as by the same one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-protocol-copies-'));
  const [one, two] = ['one', 'two'].map((name) => {
    cpSync(join(__dirname, '..', '..', 'dist'), join(dir, name), { recursive: true });
    return require(join(dir, name, 'index.js')) as typeof import('../src/index');
  });
  try {
    const server = one!.attach(net.createServer(), { from: LISTED });
    const emit = server.emit;
    const refused = (message: string) => (e: unknown) => e instanceof TypeError && e.message === message;
    assert.throws(() => two!.attach(server, { from: 'anywhere', strict: false }), refused('attach(server, options) was already called for this server, call it once per server'));
    assert.equal(server.emit, emit, 'the first copy keeps the server');
    const created = one!.proxy(net, { from: LISTED }).createServer();
    assert.throws(() => two!.attach(created, { from: LISTED }), refused("attach(server, options) got a server that a proxy() copy's createServer() already attached, leave out this attach() call"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('attach refuses a sealed, frozen or non-extensible server it would have to add its methods to, and leaves it as it was', () => {
  const message =
    'attach(server, options) got a server that is sealed, frozen or takes no new properties, and the library puts its own emit() and close() on the server and marks it as attached. Attach the server before you seal it';
  const locks: [string, (server: net.Server) => void][] = [
    ['sealed', (server) => Object.seal(server)],
    ['frozen', (server) => Object.freeze(server)],
    ['non-extensible', (server) => Object.preventExtensions(server)],
  ];
  for (const [name, lock] of locks) {
    for (const make of [() => net.createServer(), () => http.createServer()]) {
      const server = make();
      lock(server);
      const emit = server.emit;
      assert.throws(() => attach(server, { from: LISTED }), (e: unknown) => e instanceof TypeError && e.message === message, name);
      assert.equal(server.emit, emit, name);
      assert.equal(Object.hasOwn(server, 'emit'), false, name);
    }
  }
  // with methods of its own, which the library replaces, it still takes them
  const server = http.createServer();
  for (const name of ['emit', 'close', 'closeAllConnections', Symbol.asyncDispose] as const) Object.defineProperty(server, name, { value: server[name], writable: true, configurable: true });
  const emit = server.emit;
  Object.preventExtensions(server);
  attach(server, { from: LISTED });
  assert.notEqual(server.emit, emit);
  server.close();
});

// An option getter runs before the server is checked and marked, so one that attaches the server leaves it attached once.
test('an option getter that attaches the server again makes the outer call refuse it, and the server is attached once', async () => {
  const server = net.createServer();
  let inner: unknown = 'not run';
  let emit: unknown;
  const options = {
    get from() {
      try {
        attach(server, { from: 'anywhere' });
        inner = 'attached';
        emit = server.emit;
      } catch (error) {
        inner = error;
      }
      return LISTED;
    },
  };
  assert.throws(() => attach(server, options), { name: 'TypeError', message: 'attach(server, options) was already called for this server, call it once per server' });
  assert.equal(inner, 'attached');
  assert.equal(server.emit, emit);
  const app = appView(server);
  const [client, inside] = duplexPair();
  server.emit('connection', inside);
  client.write(V1_HEADER);
  await until(() => app.connections.length === 1);
  assert.equal(app.connections[0]!.remoteAddress, VISITOR.address);
  client.destroy();
  server.close();
});

/** Runs test/registry-copies.ts for `scenario` with `count` copies of dist, each in a directory of its own. */
async function copies(scenario: string, count: number): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-protocol-copies-'));
  try {
    const dirs = Array.from({ length: count }, (_, i) => {
      cpSync(join(__dirname, '..', '..', 'dist'), join(dir, String(i)), { recursive: true });
      return join(dir, String(i));
    });
    const { stdout } = await promisify(execFile)(process.execPath, [join(__dirname, 'registry-copies.js'), scenario, ...dirs], { timeout: 20_000 });
    return JSON.parse(stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Under SES lockdown or frozen intrinsics, no copy can put a registry on the global scope.
test('copies in a global scope that takes no new properties still read a socket once, leave alone one the other holds, refuse a server another attached, and close a sealed stream as unsupported', async () => {
  const rows = (name: string) => ({
    [`${name}: second header`]: 'HTTP/1.1 400 Bad Request',
    [`${name}: over TLS`]: `${VISITOR.address} ${VISITOR.address}`,
    [`${name}: second header over TLS`]: 'tlsClientError',
    [`${name}: during TLS`]: HAS_TLS_SOCKET ? `${VISITOR.address}, links 0` : 'unsupported',
    [`${name}: during TLS with a replaced parent`]: 'unsupported',
    [`${name}: during TLS with a sealed parent`]: HAS_TLS_SOCKET ? `${VISITOR.address}, links 0` : 'unsupported',
  });
  const sealed =
    'TypeError: attach(server, options) got a server that is sealed, frozen or takes no new properties, and the library puts its own emit() and close() on the server and marks it as attached. Attach the server before you seal it';
  assert.deepEqual(await copies('frozen', 2), {
    registry: 'false',
    ...rows('one, then two'),
    ...rows('two, then one'),
    'during TLS, same copy and unlisted': HAS_TLS_SOCKET ? 'unread, links 0' : 'unsupported',
    'attached by the other copy': 'TypeError: attach(server, options) was already called for this server, call it once per server',
    'held by the other copy': `A app ${VISITOR.address} "hello"`,
    'a sealed TLS wrapper with a read parent': 'one unsupported, destroyed',
    'a sealed stream with an address': 'error unsupported, destroyed',
    'a sealed stream with no header': 'error unsupported, destroyed',
    'a stream sealed as it is handed on, with an address': 'error unsupported, destroyed',
    'a stream sealed as it is handed on, with no header': 'error unsupported, destroyed',
    'a stream refusing its read mark, with an address': 'error unsupported, destroyed',
    'a stream refusing its read mark, with no header': 'error unsupported, destroyed',
    'a stream with its taken mark fixed, with an address': 'error unsupported, destroyed',
    'a stream with its taken mark fixed, with no header': 'error unsupported, destroyed',
    'a stream sealed while held, with an address': 'error In a global scope that takes no new properties',
    'a stream sealed while held, with no header': 'error In a global scope that takes no new properties',
    'a net server that takes no new properties': `${sealed} | ${sealed} | ${sealed}`,
    'a net server that takes no new properties, untouched': 'true',
    'a http server that takes no new properties': `${sealed} | ${sealed} | ${sealed}`,
    'a http server that takes no new properties, untouched': 'true',
    uncaught: '0',
  });
});

test('a registry a later version made, with a member this one has no use for, is shared all the same', async () => {
  assert.deepEqual(await copies('newer', 1), { handed: true, attached: 'attach', read: true, taken: true, header: VISITOR.address, same: true });
});

test('a registry an earlier version made gets the members added since, and is shared', async () => {
  assert.deepEqual(await copies('older', 1), {
    handed: true,
    attached: 'attach',
    read: true,
    taken: true,
    header: VISITOR.address,
    members: 'read,headers,peers,servers,taken,warned,handshakes,bySocket,refused',
    kept: true,
  });
});

test('copies of the library give a warning once between them', { skip: process.platform === 'win32' ? 'Unix sockets are a POSIX feature' : false }, async () => {
  const code = 'KLDZJ_PROXY_PROTOCOL_TLS_PIPE';
  assert.deepEqual(await copies('warned', 2), HAS_TLS_SOCKET ? { warnings: [], recorded: [] } : { warnings: [code], recorded: [code] });
});

// A member's methods are the ones its type had as the copy loaded, so nothing put on the member or its prototype answers.
test("registry members whose own methods or prototype lie are still read and written as what they are", async () => {
  for (const how of ['own methods', 'own methods planted after loading', 'a swapped prototype']) {
    assert.deepEqual(
      await copies(`lying:${how}`, 2),
      {
        'one, then two': 'HTTP/1.1 400 Bad Request',
        'two, then one': 'HTTP/1.1 400 Bad Request',
        'attached by the other copy': 'TypeError: attach(server, options) was already called for this server, call it once per server',
      },
      how,
    );
  }
});

test("something else under the registry's key makes attach and proxy refuse to run, while loading and proxyHeader still work", async () => {
  const refusal = (called: string) =>
    `TypeError: ${called} found something other than its registry at globalThis[Symbol.for('@kldzj/proxy-protocol')], so it can't tell which connections another copy of the library has read. Leave that key to the library`;
  const kinds = [
    'number',
    'null',
    'undefined',
    'an empty object',
    'a member of the wrong type',
    'a member that throws',
    'a member anyone can replace',
    'a member that can be redefined',
    'a Proxy member',
    'a Proxy',
    'an earlier registry that takes no new members',
    'a registry anyone can replace',
    'a getter',
  ];
  for (const kind of kinds) {
    assert.deepEqual(await copies(`foreign:${kind}`, 1), { attach: refusal('attach(server, options)'), proxy: refusal('proxy(module, options)'), header: 'undefined' }, kind);
  }
});

/** A net or http server on a Unix socket or named pipe reads headers with from: 'anywhere'. */
async function pathServerReadsHeaders(kind: Kind): Promise<void> {
  const path = socketPath();
  const server = kind === 'net' ? net.createServer() : http.createServer();
  const app = appView(server);
  const errs = errors(server);
  attach(server, { from: 'anywhere' });
  server.listen(path);
  await once(server, 'listening');
  try {
    if (kind === 'net') {
      await sendTo(path, Buffer.concat([V1_HEADER, PAYLOAD]), true);
      await until(() => app.connections[0]?.ended === true);
      assert.deepEqual(app.connections[0]!.data, PAYLOAD);
    } else {
      const client = await sendTo(path, Buffer.concat([V1_HEADER, request()]));
      await bounded(client.closed, 5_000, 'the response');
      const response = parseResponse(client.received());
      assert.equal(response.status, 200);
      assert.equal(response.body.remoteAddress, VISITOR.address);
    }
    assert.equal(app.connections[0]!.remoteAddress, VISITOR.address);
    assert.equal(app.connections[0]!.remotePort, VISITOR.port);
    assert.equal(app.connections[0]!.clientAddress, VISITOR.address);
    assert.equal(app.connections[0]!.header?.version, 1);
    assert.deepEqual(errs, []);
  } finally {
    await closePath(server, path, app);
  }
}

const notOnWindows = process.platform === 'win32' ? 'Unix sockets are a POSIX feature' : false;
const onlyOnWindows = process.platform === 'win32' ? false : 'named pipes are a Windows feature';

for (const kind of KINDS) {
  test(`${kind}: on a Unix socket, from: 'anywhere' reads headers`, { skip: notOnWindows }, () => pathServerReadsHeaders(kind));
  test(`${kind}: on a Windows named pipe, from: 'anywhere' reads headers`, { skip: onlyOnWindows }, () => pathServerReadsHeaders(kind));
}

test("on a Unix socket, a strict server with from: '127.0.0.1' closes every connection as untrusted", { skip: notOnWindows }, async () => {
  const path = socketPath();
  const server = net.createServer();
  const app = appView(server);
  const errs = errors(server);
  attach(server, { from: LISTED, headerTimeout: 300 });
  server.listen(path);
  await once(server, 'listening');
  try {
    const flights = [Buffer.concat([V1_HEADER, PAYLOAD]), Buffer.from('GET / HTTP/1.1\r\n\r\n', 'latin1'), Buffer.alloc(0)];
    for (const [i, flight] of flights.entries()) {
      const client = await sendTo(path, flight);
      await bounded(client.closed, 5_000, 'the server to close the connection');
      await until(() => errs.length === i + 1);
      assert.equal(errs[i]!.error.code, 'untrusted');
      assert.equal(errs[i]!.destroyed, true);
      assert.deepEqual(errs[i]!.error.received, flight.subarray(0, errs[i]!.error.received.length));
    }
    assert.equal(app.connections.length, 0);
  } finally {
    await closePath(server, path, app);
  }
});

test("on '::', an IPv4 client is matched by its IPv4 address, and a TCP4 header gives an IPv4 visitor", async () => {
  const server = net.createServer();
  const app = appView(server);
  const listenerSaw: (string | undefined)[] = [];
  server.on('connection', (socket: net.Socket) => listenerSaw.push(socket.localAddress));
  const errs = errors(server);
  attach(server, { from: LISTED });
  const port = await listen(server, '::');
  try {
    const flights = [
      V1_HEADER,
      v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', source: VISITOR.address, destination: '198.51.100.9', sourcePort: VISITOR.port, destinationPort: 443 }),
    ];
    for (const [i, header] of flights.entries()) {
      const client = await send(port, [Buffer.concat([header, PAYLOAD])], { host: HOST, end: true });
      await until(() => app.connections[i]?.ended === true);
      const view = app.connections[i]!;
      // remoteAddress is the visitor's by then; the server's own address shows the client came in over IPv4, mapped
      assert.equal(listenerSaw[i], `::ffff:${HOST}`);
      assert.equal(view.remoteAddress, VISITOR.address);
      assert.equal(view.remoteFamily, 'IPv4');
      assert.deepEqual(view.data, PAYLOAD);
      await bounded(client.closed, 5_000, 'the connection to close');
    }
    assert.deepEqual(errs, []);
  } finally {
    await close(server, port);
  }
});

test("on '::1', from: '::1' is trusted and from: '127.0.0.1' is not", async () => {
  for (const from of ['::1', LISTED]) {
    const server = net.createServer();
    const app = appView(server);
    const errs = errors(server);
    attach(server, { from });
    const port = await listen(server, '::1');
    try {
      const client = await send(port, [Buffer.concat([V2_HEADER, PAYLOAD])], { host: '::1', end: true });
      if (from === LISTED) {
        await bounded(client.closed, 5_000, 'the server to close the connection');
        await until(() => errs.length === 1);
        assert.equal(errs[0]!.error.code, 'untrusted');
        assert.equal(errs[0]!.remoteAddress, '::1');
        assert.equal(app.connections.length, 0);
        continue;
      }
      await until(() => app.connections[0]?.ended === true);
      assert.equal(app.connections[0]!.remoteAddress, VISITOR6.address);
      assert.equal(app.connections[0]!.remoteFamily, 'IPv6');
      assert.deepEqual(app.connections[0]!.data, PAYLOAD);
      assert.deepEqual(errs, []);
    } finally {
      await close(server, port);
    }
  }
});

type Outcome = 'app' | ProtocolErrorCode | `drop ${ProxyProtocolDropReason}`;
/** What the client does once its bytes are sent: end, reset, wait for the server to close, or end after a while. */
type Then = 'end' | 'reset' | 'wait' | 'linger';

interface Scenario {
  served: Served;
  name: string;
  chunks: Buffer[];
  then: Then;
  expect: Outcome;
}

function badCrc(): Buffer {
  const header = v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', source: VISITOR.address, destination: '198.51.100.9', sourcePort: VISITOR.port, destinationPort: 443, crc: true });
  header[16]! ^= 1;
  return header;
}

/** One connection per row of the README's table of what happens to a connection, and the edge cases around it, for one server kind. */
function rows(kind: Kind, servers: Record<'listedStrict' | 'listedLax' | 'unlistedStrict' | 'unlistedLax', Served>): Scenario[] {
  const body = kind === 'net' ? PAYLOAD : request();
  // net servers end when the client does; http answers and closes
  const delivered: Then = kind === 'net' ? 'end' : 'wait';
  const list: Scenario[] = [];
  for (const strict of [true, false]) {
    const served = strict ? servers.listedStrict : servers.listedLax;
    const add = (name: string, chunks: Buffer[], then: Then, expect: Outcome) => list.push({ served, name: `listed, strict ${strict}: ${name}`, chunks, then, expect });
    add('a valid header', [Buffer.concat([V1_HEADER, body])], delivered, 'app');
    add('a broken header', [Buffer.from('PROXY GARBAGE\r\n', 'latin1')], 'wait', 'malformed');
    add('a bad checksum', [badCrc()], 'wait', 'checksum');
    add('no header', [body], strict ? 'wait' : delivered, strict ? 'missing' : 'app');
    add('nothing', [], strict ? 'wait' : 'linger', strict ? 'timeout' : 'app');
    add('half a header', [MID_HEADER], 'wait', 'timeout');
    add('connect and close', [], 'end', strict ? 'drop closed' : 'app');
    add('a reset mid-header', [MID_HEADER], 'reset', 'drop reset');
    add('an end mid-header', [MID_HEADER], 'end', 'malformed');
    add('a header and FIN', [V1_HEADER], 'end', 'app');
  }
  for (const strict of [true, false]) {
    const served = strict ? servers.unlistedStrict : servers.unlistedLax;
    const add = (name: string, chunks: Buffer[], then: Then, expect: Outcome) => list.push({ served, name: `unlisted, strict ${strict}: ${name}`, chunks, then, expect });
    add('a first byte', [body], strict ? 'wait' : delivered, strict ? 'untrusted' : 'app');
    add('a header', [Buffer.concat([V1_HEADER, body])], strict || kind === 'http' ? 'wait' : 'end', strict ? 'untrusted' : 'app');
    add('nothing', [], strict ? 'wait' : 'linger', strict ? 'untrusted' : 'app');
    add('connect and close', [], 'end', strict ? 'drop closed' : 'app');
  }
  return list;
}

// As in the partial-header tests, allow a full second for the bytes to arrive. With 50 clients the reset rows
// also need the server to read the partial header and receive the reset before this same deadline.
const TABLE_TIMEOUT = 1_000;

/** Runs one scenario; returns false if the connection was still open after 5 s. */
async function play(scenario: Scenario): Promise<boolean> {
  const client = await send(scenario.served.port, scenario.chunks, { waitForServerRead: false });
  const closedWithin = (ms: number) => new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    client.closed.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  switch (scenario.then) {
    case 'end':
      client.socket.end();
      break;
    case 'reset': {
      await serverRead(client.socket, scenario.chunks[0]!.length);
      const accepted = serverSide(client.socket);
      assert.ok(accepted && !accepted.destroyed, `${scenario.name}: the server closed before the client could reset`);
      assert.equal(accepted.bytesRead, scenario.chunks[0]!.length, scenario.name);
      client.socket.resetAndDestroy();
      break;
    }
    case 'linger':
      // past the deadline, so the app has the connection by then
      if (!(await closedWithin(TABLE_TIMEOUT * 2))) client.socket.end();
      break;
    case 'wait':
      break;
  }
  if (await closedWithin(5_000)) return true;
  client.socket.destroy();
  return false;
}

test('after 1,000 connections through every row of the connection table, each ended in one way and nothing is held, linked or open', async (t) => {
  const TOTAL = 1_000;
  const CONCURRENCY = 50;
  const all: Served[] = [];
  const scenarios: Scenario[] = [];
  try {
    for (const kind of KINDS) {
      const options = (from: string, strict: boolean): Options => ({ from, strict, headerTimeout: TABLE_TIMEOUT });
      const servers = {
        listedStrict: await serve(kind, options(LISTED, true)),
        listedLax: await serve(kind, options(LISTED, false)),
        unlistedStrict: await serve(kind, options(UNLISTED, true)),
        unlistedLax: await serve(kind, options(UNLISTED, false)),
      };
      all.push(...Object.values(servers));
      scenarios.push(...rows(kind, servers));
    }

    const expected = new Map<Served, Map<Outcome, number>>(all.map((s) => [s, new Map()]));
    const hung: string[] = [];
    let next = 0;
    const start = performance.now();
    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        while (next < TOTAL) {
          const scenario = scenarios[next++ % scenarios.length]!;
          const tally = expected.get(scenario.served)!;
          tally.set(scenario.expect, (tally.get(scenario.expect) ?? 0) + 1);
          if (!(await play(scenario))) hung.push(scenario.name);
        }
      }),
    );
    const ms = performance.now() - start;
    assert.deepEqual(hung, []);

    for (const s of all) await s.settled();
    let reached = 0;
    let reported = 0;
    let dropped = 0;
    // every connection's socket, from whichever of the app, the errors and the drops got it
    const ended = new Set<net.Socket>();
    for (const s of all) {
      assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
      assert.equal(await connectionCount(s.server), 0);
      const seen = new Map<Outcome, number>();
      const tally = (outcome: Outcome) => seen.set(outcome, (seen.get(outcome) ?? 0) + 1);
      if (s.app.connections.length > 0) seen.set('app', s.app.connections.length);
      for (const { error } of s.errors) tally(error.code);
      for (const { reason } of s.drops) tally(`drop ${reason}`);
      assert.deepEqual(seen, expected.get(s));
      for (const { socket } of [...s.app.connections, ...s.errors, ...s.drops]) ended.add(socket);
      reached += s.app.connections.length;
      reported += s.errors.length;
      dropped += s.drops.length;
    }
    assert.equal(reached + reported + dropped, TOTAL);
    assert.equal(ended.size, TOTAL, 'a socket ended in more than one way');
    t.diagnostic(`${TOTAL} connections over ${scenarios.length} rows in ${Math.round(ms)} ms: ${reached} reached the app, ${reported} were reported, ${dropped} were dropped`);
  } finally {
    for (const s of all) await s.close();
  }
});
