import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { Duplex, duplexPair, PassThrough } from 'node:stream';
import { test } from 'node:test';
import { types } from 'node:util';
import { attach, states } from '../src/attach';
import { proxyHeader } from '../src/socket';
import { v2 } from './encode';
import {
  close,
  connectionCount,
  delay,
  HOST,
  LISTED,
  listen,
  UNLISTED,
  parseResponse,
  request,
  runNode,
  send,
  type Served,
  serve,
  serverRead,
  serverSide,
  sha,
  turns,
  until,
  V1_HEADER,
  V2_HEADER,
  VISITOR,
  watchUncaught,
  whenBufferedWithEnd,
} from './helpers';

const PAYLOAD = Buffer.from('payload after the header', 'latin1');

test('attach returns the server and puts a non-enumerable emit on the instance', async () => {
  const server = net.createServer();
  assert.equal(attach(server, { from: LISTED }), server);
  const descriptor = Object.getOwnPropertyDescriptor(server, 'emit');
  assert.equal(typeof descriptor?.value, 'function');
  assert.equal(descriptor?.enumerable, false);
  assert.ok(!Object.keys(server).includes('emit'));
});

test('attaching to a net or an http server loads no built-in module of the other kinds', async () => {
  for (const kind of ['net', 'http']) {
    const result = await runNode(`
      const server = require('node:${kind}').createServer();
      const before = new Set(process.moduleLoadList);
      require('@kldzj/proxy-protocol').attach(server, { from: '127.0.0.1' });
      const loaded = process.moduleLoadList.filter((m) => !before.has(m) && /^NativeModule (http|https|http2|tls)$/.test(m));
      console.log(loaded.join(', '));
    `);
    assert.equal(result.stderr, '', kind);
    assert.equal(result.stdout.trim(), '', kind);
  }
});

test('attach refuses a module, naming proxy() with the module', () => {
  for (const module of [http, { ...http }]) {
    assert.throws(() => attach(module as never, { from: LISTED }), (e: Error) => e instanceof TypeError && e.message.includes('proxy(http, '));
  }
  assert.throws(() => attach(net as never, { from: LISTED }), (e: Error) => e instanceof TypeError && e.message.includes('proxy(net, '));
});

test('attach refuses what is not a server', () => {
  for (const value of [undefined, null, {}, 'server', new http.Agent()]) {
    assert.throws(() => attach(value as never, { from: LISTED }), (e: Error) => e instanceof TypeError && /^attach\(server, options\)/.test(e.message));
  }
});

test('attach refuses a server it is already attached to, and bad options, leaving the server as it was', () => {
  const server = net.createServer();
  assert.throws(() => attach(server, {} as never), (e: Error) => e instanceof TypeError && e.message.startsWith('attach(server, options) needs '));
  assert.equal(Object.hasOwn(server, 'emit'), false);
  attach(server, { from: LISTED });
  const emit = server.emit;
  assert.throws(
    () => attach(server, { from: LISTED }),
    (e: Error) => e instanceof TypeError && e.message === 'attach(server, options) was already called for this server, call it once per server',
  );
  assert.equal(server.emit, emit);
});

test('other events reach the original emit with their arguments and return value', () => {
  const server = net.createServer();
  attach(server, { from: LISTED });
  const got: unknown[] = [];
  server.on('custom', (...args: unknown[]) => got.push(args));
  assert.equal(server.emit('custom', 1, 'two'), true);
  assert.equal(server.emit('nobody listens'), false);
  assert.deepEqual(got, [[1, 'two']]);
});

test("a delayed 'connection' keeps the socket and any extra arguments, including an explicit undefined", async () => {
  const server = attach(net.createServer(), { from: 'anywhere' });
  const received: unknown[][] = [];
  server.on('connection', (...args: unknown[]) => received.push(args));
  const extra = {};
  try {
    for (const tail of [[], [undefined], [extra, undefined, 42]]) {
      const stream = new PassThrough();
      assert.equal(server.emit('connection', stream, ...tail), true);
      stream.write(V1_HEADER);
      await until(() => received.length > 0);
      const args = received.shift()!;
      assert.equal(args.length, 1 + tail.length);
      assert.equal(args[0], stream);
      for (const [i, value] of tail.entries()) assert.equal(args[i + 1], value);
      stream.destroy();
    }
  } finally {
    server.close();
  }
});

test('a prototype emit patched after attach still runs, for connections too', async () => {
  class Server extends net.Server {}
  const server = new Server();
  attach(server, { from: LISTED });
  const events: string[] = [];
  Server.prototype.emit = function (this: net.Server, event: string | symbol, ...args: unknown[]) {
    events.push(String(event));
    return Reflect.apply(net.Server.prototype.emit, this, [event, ...args]);
  };
  const seen: (string | undefined)[] = [];
  server.on('connection', (socket: net.Socket) => {
    seen.push(socket.remoteAddress);
    socket.destroy();
  });
  const port = await listen(server);
  try {
    await send(port, [V1_HEADER]);
    await until(() => seen.length === 1);
    assert.deepEqual(seen, [VISITOR.address]);
    assert.ok(events.includes('listening'));
    assert.ok(events.includes('connection'));
  } finally {
    await close(server);
  }
});

test('an emit put on the instance before attach is the one called', async () => {
  const server = net.createServer();
  const events: string[] = [];
  const inner = server.emit;
  server.emit = function (this: net.Server, event: string | symbol, ...args: unknown[]) {
    events.push(String(event));
    return Reflect.apply(inner, this, [event, ...args]);
  };
  attach(server, { from: LISTED });
  const seen: (string | undefined)[] = [];
  server.on('connection', (socket: net.Socket) => {
    seen.push(socket.remoteAddress);
    socket.destroy();
  });
  const port = await listen(server);
  try {
    await send(port, [V1_HEADER]);
    await until(() => seen.length === 1);
    assert.deepEqual(seen, [VISITOR.address]);
    assert.deepEqual(events.filter((e) => e === 'connection'), ['connection']);
  } finally {
    await close(server);
  }
});

test("pause() right after on('data') holds until resume()", async () => {
  let held: net.Socket | undefined;
  const got: Buffer[] = [];
  const server = net.createServer((socket) => {
    socket.on('data', (d: Buffer) => got.push(d));
    socket.pause();
    held = socket;
  });
  attach(server, { from: LISTED });
  const port = await listen(server);
  try {
    const client = await send(port, [Buffer.concat([V1_HEADER, PAYLOAD])]);
    await until(() => held !== undefined);
    client.socket.write('more');
    // the absence of 'data' can only be shown by waiting
    await delay(100);
    assert.deepEqual(got, []);
    held!.resume();
    await until(() => Buffer.concat(got).length === PAYLOAD.length + 4);
    assert.deepEqual(Buffer.concat(got), Buffer.concat([PAYLOAD, Buffer.from('more')]));
  } finally {
    await close(server);
  }
});

// A multiplexer may pause a socket before it passes it on, and the server's app adds its 'data' listener later.
// A stream with a 'readable' listener doesn't flow either, until a tick after the listener's removal, when Node lets it.
test('a socket paused before it is passed on stays paused for a later data listener until resume(), as without the library', async () => {
  const ways = {
    paused: (socket: net.Socket) => socket.pause(),
    'paused, then read with a readable listener removed in the same tick': (socket: net.Socket) => {
      socket.pause();
      const peek = () => {};
      socket.on('readable', peek);
      socket.removeListener('readable', peek);
    },
  };
  for (const [how, pass] of Object.entries(ways)) {
    const seen: Record<string, unknown[]> = {};
    for (const attached of [false, true]) {
      const log: unknown[] = [];
      seen[String(attached)] = log;
      const target = net.createServer();
      if (attached) attach(target, { from: LISTED });
      let raw: net.Socket | undefined;
      let ready = false;
      const front = net.createServer((socket) => {
        raw = socket;
        pass(socket);
        target.emit('connection', socket);
      });
      target.on('connection', (socket: net.Socket) => {
        setImmediate(() => {
          socket.on('data', (d: Buffer) => log.push(d.toString('latin1')));
          ready = true;
        });
      });
      const port = await listen(front);
      try {
        const sent = Buffer.concat([attached ? V1_HEADER : Buffer.alloc(0), PAYLOAD]);
        await send(port, [sent]);
        await until(() => ready && raw!.bytesRead >= sent.length);
        await turns();
        log.push([raw!.readableFlowing, raw!.isPaused(), raw!.readableLength]);
        raw!.resume();
        await until(() => log.length === 2);
      } finally {
        await close(front);
        target.close();
      }
    }
    if (how === 'paused') assert.deepEqual(seen.false, [[false, true, PAYLOAD.length], PAYLOAD.toString('latin1')]);
    else assert.deepEqual(seen.false, [PAYLOAD.toString('latin1'), [true, false, 0]]);
    assert.deepEqual(seen.true, seen.false, how);
  }
});

// A front server may count bytes with 'data' listeners of its own before it passes the socket on. They hear what comes
// off the wire, the header included, once and in order, as they would without the library. The library reads the header
// in pieces, as it never reads past its end.
test("'data' and 'pause' listeners on a socket passed on hear the bytes off the wire, header included, paused or not", async () => {
  for (const how of ['flowing', 'paused']) {
    const seen: Record<string, { front: Buffer[]; app: Buffer[]; pauses: number; connection: number[] }> = {};
    for (const attached of [false, true]) {
      const log = { front: [] as Buffer[], app: [] as Buffer[], pauses: 0, connection: [] as number[] };
      seen[String(attached)] = log;
      const target = net.createServer((socket) => {
        log.connection.push(socket.listenerCount('data'));
        socket.on('data', (d: Buffer) => log.app.push(d));
      });
      if (attached) attach(target, { from: LISTED });
      let raw: net.Socket | undefined;
      const front = net.createServer((socket) => {
        raw = socket;
        if (how === 'paused') socket.pause();
        socket.on('pause', () => log.pauses++);
        socket.on('data', (d: Buffer) => log.front.push(d));
        target.emit('connection', socket);
      });
      const port = await listen(front);
      // the header is on the wire either way
      const sent = Buffer.concat([V1_HEADER, PAYLOAD]);
      try {
        await send(port, [sent]);
        await until(() => raw !== undefined && raw.bytesRead >= sent.length);
        await turns();
        if (how === 'paused') raw!.resume();
        await until(() => Buffer.concat(log.front).length >= sent.length && log.app.length > 0);
        await turns();
      } finally {
        await close(front);
        target.close();
      }
    }
    const plain = seen.false!;
    const lib = seen.true!;
    assert.deepEqual(Buffer.concat(plain.front), Buffer.concat([V1_HEADER, PAYLOAD]), how);
    assert.deepEqual(Buffer.concat(lib.front), Buffer.concat(plain.front), how);
    assert.deepEqual(Buffer.concat(plain.app), Buffer.concat([V1_HEADER, PAYLOAD]), how);
    assert.deepEqual(Buffer.concat(lib.app), PAYLOAD, how);
    assert.equal(lib.pauses, plain.pauses, how);
    assert.deepEqual(lib.connection, [1], how);
  }
});

test('AsyncLocalStorage context entered around listen() reaches the connection, error and drop listeners', async () => {
  const als = new AsyncLocalStorage<string>();
  const seen: (string | undefined)[] = [];
  const server = net.createServer((socket) => {
    seen.push(als.getStore());
    socket.destroy();
  });
  server.on('proxyProtocolError', () => seen.push(`error ${als.getStore()}`));
  server.on('proxyProtocolDrop', () => seen.push(`drop ${als.getStore()}`));
  attach(server, { from: LISTED });
  const port = await als.run('listen', () => listen(server));
  try {
    await send(port, [Buffer.concat([V1_HEADER, PAYLOAD])]);
    await until(() => seen.length === 1);
    await send(port, ['PROXY GARBAGE\r\n']);
    await until(() => seen.length === 2);
    await send(port, [], { end: true });
    await until(() => seen.length === 3);
    assert.deepEqual(seen, ['listen', 'error listen', 'drop listen']);
  } finally {
    await close(server);
  }
});

// Like an error listener's, a drop listener's throw is the process's uncaught exception; the library itself prints
// nothing for either event.
test('a throwing drop listener throws as an error listener does, and without listeners nothing is printed', async () => {
  const result = await runNode(`
    const net = require('node:net');
    const { attach } = require('@kldzj/proxy-protocol');
    const seen = [];
    process.on('uncaughtException', (e) => seen.push('uncaught: ' + e.message));
    process.on('warning', (w) => seen.push('warning: ' + w.message));
    const sent = (port, bytes) => new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => (bytes ? socket.end(bytes) : socket.end()));
      socket.on('error', () => {});
      socket.on('close', () => setImmediate(() => setImmediate(resolve)));
    });
    (async () => {
      for (const throwing of [false, true]) {
        const server = attach(net.createServer(), { from: '127.0.0.1' });
        if (throwing) {
          server.on('proxyProtocolError', () => { throw new Error('from the error listener'); });
          server.on('proxyProtocolDrop', () => { throw new Error('from the drop listener'); });
        }
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        await sent(server.address().port, 'PROXY GARBAGE\\r\\n');
        await sent(server.address().port);
        await new Promise((resolve) => server.close(resolve));
        seen.push(throwing ? 'with throwing listeners' : 'without listeners');
      }
      console.log(JSON.stringify(seen));
    })();
  `);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), ['without listeners', 'uncaught: from the error listener', 'uncaught: from the drop listener', 'with throwing listeners']);
});

for (const kind of ['net', 'http'] as const) {
  test(`${kind}: a header followed by FIN reaches the app with the visitor's address, then 'end'`, async () => {
    const s = await serve(kind, { from: LISTED });
    try {
      const client = await send(s.port, [V1_HEADER], { end: true });
      await until(() => s.app.connections[0]?.ended === true);
      assert.equal(s.app.connections[0]!.remoteAddress, VISITOR.address);
      await client.closed;
      await s.settled();
      assert.deepEqual(s.errors, []);
    } finally {
      await s.close();
    }
  });
}

test("a v1 line with addresses of both families sets each as sent, remoteFamily follows the visitor's, and only listed peers are read", async () => {
  const lines = {
    'TCP6, IPv4 destination': 'PROXY TCP6 fd6e:7a5c:1b2d:40::100 10.231.40.22 51082 8019\r\n',
    'TCP6, IPv4 source': 'PROXY TCP6 10.231.40.22 fd6e:7a5c:1b2d:40::100 8019 51082\r\n',
    'TCP4, IPv6 destination': 'PROXY TCP4 10.231.40.100 fd6e:7a5c:1b2d:40::22 48626 8024\r\n',
    'TCP4, IPv6 source': 'PROXY TCP4 fd6e:7a5c:1b2d:40::22 10.231.40.100 8024 48626\r\n',
  };
  const s = await serve('net', { from: LISTED });
  const unlisted = await serve('net', { from: UNLISTED });
  try {
    const seen: Record<string, unknown> = {};
    for (const [name, line] of Object.entries(lines)) {
      const at = s.app.connections.length;
      const client = await send(s.port, [line, PAYLOAD]);
      await until(() => s.app.connections.length === at + 1);
      const { remoteAddress, remotePort, remoteFamily, clientAddress, header, socket } = s.app.connections[at]!;
      seen[name] = { remoteAddress, remotePort, remoteFamily, clientAddress, proxyAddress: (socket as unknown as { proxyAddress?: string }).proxyAddress, family: header?.family };
      client.socket.destroy();
      await send(unlisted.port, [line]);
    }
    assert.deepEqual(seen, {
      'TCP6, IPv4 destination': { remoteAddress: 'fd6e:7a5c:1b2d:40::100', remotePort: 51082, remoteFamily: 'IPv6', clientAddress: 'fd6e:7a5c:1b2d:40::100', proxyAddress: '10.231.40.22', family: 'ipv6' },
      'TCP6, IPv4 source': { remoteAddress: '10.231.40.22', remotePort: 8019, remoteFamily: 'IPv4', clientAddress: '10.231.40.22', proxyAddress: 'fd6e:7a5c:1b2d:40::100', family: 'ipv6' },
      'TCP4, IPv6 destination': { remoteAddress: '10.231.40.100', remotePort: 48626, remoteFamily: 'IPv4', clientAddress: '10.231.40.100', proxyAddress: 'fd6e:7a5c:1b2d:40::22', family: 'ipv4' },
      'TCP4, IPv6 source': { remoteAddress: 'fd6e:7a5c:1b2d:40::22', remotePort: 8024, remoteFamily: 'IPv6', clientAddress: 'fd6e:7a5c:1b2d:40::22', proxyAddress: '10.231.40.100', family: 'ipv4' },
    });
    await until(() => unlisted.errors.length === 4);
    assert.deepEqual(unlisted.errors.map((e) => [e.error.code, e.remoteAddress]), Array(4).fill(['untrusted', LISTED]));
    assert.deepEqual(unlisted.app.connections, []);
    assert.deepEqual(s.errors, []);
  } finally {
    await s.close();
    await unlisted.close();
  }
});

// Without the library the app gets a connection that ends at once, and sees it end.
test('a socket handed over with its header and FIN already read reaches the app, which sees it end', async () => {
  const s = await serve('net', { from: LISTED });
  const outer = net.createServer((socket) => whenBufferedWithEnd(socket, V1_HEADER.length, (held) => s.server.emit('connection', held)));
  const port = await listen(outer);
  try {
    const client = await send(port, [V1_HEADER], { end: true });
    await client.closed;
    await until(() => s.app.connections[0]?.ended === true);
    assert.equal(s.app.connections.length, 1);
    assert.equal(s.app.connections[0]!.remoteAddress, VISITOR.address);
    assert.deepEqual(s.app.connections[0]!.data, Buffer.alloc(0));
    assert.deepEqual(s.errors, []);
    assert.deepEqual(s.drops, []);
  } finally {
    await close(outer);
    await s.close();
  }
});

/**
 * A server in front of `target` that peeks inside its own 'readable' listener and passes each socket on with
 * emit('connection') in that same tick, as a protocol multiplexer does. It waits until the first `length` bytes are
 * buffered and, with `end`, the end as well, so they all change hands unread.
 */
function sameTickMultiplexer(target: net.Server, length: number, end: boolean, handed: net.Socket[]): net.Server {
  return net.createServer((socket) => {
    socket.on('readable', function peek() {
      // a sized read returns less than asked only once the end is in, and a 'readable' with nothing to read is the end
      const bytes: Buffer | null = socket.read(end ? length + 1 : length);
      if (bytes === null && length > 0) return;
      socket.removeListener('readable', peek);
      if (bytes !== null) socket.unshift(bytes);
      handed.push(socket);
      target.emit('connection', socket);
    });
  });
}

// What each gets is what the table in the README gives for its bytes, except that a socket whose end alone was in is
// dropped with strict off too: the peek's read fires its 'end' while the library holds it, so the app could never see it.
const SAME_TICK = [
  { sends: 'a header, data and the end', bytes: Buffer.concat([V1_HEADER, PAYLOAD]), end: true, gets: 'handed on' },
  { sends: 'only the end', bytes: Buffer.alloc(0), end: true, gets: 'dropped' },
  { sends: 'part of a header and the end', bytes: V1_HEADER.subarray(0, 20), end: true, gets: 'malformed' },
  { sends: 'a header and data, still open', bytes: Buffer.concat([V1_HEADER, PAYLOAD]), end: false, gets: 'handed on' },
] as const;

for (const strict of [true, false]) {
  test(`strict ${strict}: a socket passed on in the same tick as another listener peeked at it is judged on its buffered bytes and end at once`, async (t) => {
    for (const { sends, bytes, end, gets } of SAME_TICK) {
      await t.test(sends, async () => {
        const s = await serve('net', { from: LISTED, strict });
        const handed: net.Socket[] = [];
        const outer = sameTickMultiplexer(s.server, bytes.length, end, handed);
        const port = await listen(outer);
        try {
          await send(port, bytes.length > 0 ? [bytes] : [], { end });
          await until(() => handed.length === 1);
          const [socket] = handed;
          // well within the default headerTimeout of 10 s
          const soon = 2_000;
          if (gets === 'handed on') {
            await until(() => s.app.connections[0]?.data.length === PAYLOAD.length && s.app.connections[0].ended === end, soon);
            const [view] = s.app.connections;
            assert.equal(view!.remoteAddress, VISITOR.address);
            assert.equal(view!.remotePort, VISITOR.port);
            assert.deepEqual(view!.data, PAYLOAD);
            assert.deepEqual(s.errors, []);
            assert.deepEqual(s.drops, []);
          } else if (gets === 'malformed') {
            await until(() => s.errors.length === 1, soon);
            assert.equal(s.errors[0]!.error.code, 'malformed');
            assert.equal(s.app.connections.length, 0);
            assert.deepEqual(s.drops, []);
          } else {
            await until(() => socket!.destroyed && s.drops.length > 0, soon);
            await new Promise((resolve) => setImmediate(resolve));
            assert.deepEqual(s.errors, []);
            assert.equal(s.app.connections.length, 0);
            assert.deepEqual(s.drops.map((d) => d.reason), ['closed']);
          }
        } finally {
          await close(outer);
          await s.close();
        }
      });
    }
  });
}

test('the deadline runs from arrival: a header trickled past it is closed, a connection handed on before it stays open', async () => {
  const s = await serve('net', { from: LISTED, headerTimeout: 1_000 });
  try {
    const trickled = await send(s.port, [V1_HEADER.subarray(0, 1)]);
    const open = await send(s.port, [Buffer.concat([V1_HEADER, PAYLOAD])]);
    // one byte every 40 ms for about 1.8 s, never completing the header: an idle timer would never fire
    const rest = V1_HEADER.subarray(1, V1_HEADER.length - 2);
    let sent = 1;
    for (const byte of rest) {
      if (trickled.socket.destroyed) break;
      trickled.socket.write(Buffer.from([byte]));
      sent++;
      await delay(40);
    }
    await trickled.closed;
    const elapsed = performance.now() - trickled.connectedAt;
    assert.ok(elapsed >= 900 && elapsed <= 2_500, `closed after ${Math.round(elapsed)} ms`);
    assert.ok(sent <= rest.length, 'closed while the header was still arriving');
    assert.equal(s.errors.length, 1);
    assert.equal(s.errors[0]!.error.code, 'timeout');
    // well past the deadline, the connection handed on is still open and unreported
    await delay(400);
    assert.equal(open.socket.destroyed, false);
    assert.equal(s.app.connections.length, 1);
    assert.equal(s.app.connections[0]!.socket.destroyed, false);
    assert.equal(s.errors.length, 1);
  } finally {
    await s.close();
  }
});

test('a headerTimeout longer than a timer can hold waits instead of firing at once', async () => {
  const warnings: string[] = [];
  const onWarning = (w: Error) => warnings.push(w.name);
  process.on('warning', onWarning);
  const s = await serve('net', { from: LISTED, headerTimeout: 2 ** 32 });
  try {
    const client = await send(s.port, []);
    await delay(100);
    assert.equal(client.socket.destroyed, false);
    assert.deepEqual(s.errors, []);
    assert.deepEqual(warnings, []);
  } finally {
    process.off('warning', onWarning);
    await s.close();
  }
});

test('a headerTimeout longer than a timer can hold acts as the longest one, and its error names that wait', async () => {
  const real = globalThis.setTimeout;
  const [client, inner] = duplexPair();
  let s: Served | undefined;
  try {
    s = await serve('net', { from: 'anywhere', headerTimeout: Number.MAX_SAFE_INTEGER });
    const delays: number[] = [];
    // the deadline fires at once, as if its whole delay had passed
    globalThis.setTimeout = ((callback: () => void, ms: number) => {
      delays.push(ms);
      return real(callback, 0);
    }) as typeof setTimeout;
    s.server.emit('connection', inner);
    globalThis.setTimeout = real;
    const { errors } = s;
    await until(() => errors.length === 1);
    assert.deepEqual(delays, [2 ** 31 - 1]);
    assert.equal(errors[0]!.error.code, 'timeout');
    assert.match(errors[0]!.error.message, /within headerTimeout \(2147483647 ms\)/);
  } finally {
    globalThis.setTimeout = real;
    client.destroy();
    await s?.close();
  }
});

test("a held socket destroyed by someone else is dropped as 'destroyed' once, even when its deadline fires before its close", async () => {
  for (const from of [LISTED, UNLISTED]) {
    const s = await serve('net', { from, headerTimeout: 300 });
    try {
      const client = await send(s.port, []);
      await until(() => serverSide(client.socket) !== undefined);
      const raw = serverSide(client.socket)!;
      setTimeout(() => raw.destroy(), 1);
      // Block the loop past the deadline: both timers are then due in one timers phase, the destroy first, and the
      // deadline runs before Node emits 'close'.
      const blockedUntil = performance.now() + 400;
      while (performance.now() < blockedUntil);
      await client.closed;
      await s.settled();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(s.errors.map((e) => e.error.code), [], from);
      assert.equal(s.app.connections.length, 0, from);
      assert.deepEqual(s.drops.map((d) => d.reason), ['destroyed'], from);
    } finally {
      await s.close();
    }
  }
});

test("a held stream that fails without destroying itself is dropped as 'reset' at once, and destroyed", async (t) => {
  const failing = () => new Duplex({ autoDestroy: false, read() {}, write: (_chunk, _encoding, callback) => callback(new Error('write failed')) });
  const outcomesOf = (server: net.Server) => {
    const list: string[] = [];
    server.on('connection', () => list.push('handed on'));
    server.on('proxyProtocolError', (error: { code: string }) => list.push(`error ${error.code}`));
    server.on('proxyProtocolDrop', (reason: string) => list.push(`drop ${reason}`));
    return list;
  };
  // long before the deadline, which would drop it as 'reset' too
  const headerTimeout = 60_000;
  for (const strict of [true, false]) {
    await t.test(`while it waits for its header, strict: ${strict}`, async () => {
      const server = attach(net.createServer(), { from: 'anywhere', strict, headerTimeout });
      const outcomes = outcomesOf(server);
      const stream = failing();
      server.emit('connection', stream);
      stream.write('x');
      await turns();
      assert.deepEqual(outcomes, ['drop reset']);
      assert.equal(stream.destroyed, true);
      assert.equal(states.get(server)!.pending.size, 0);
    });
  }
  await t.test('as the library hands it on', async () => {
    const server = attach(net.createServer(), { from: 'anywhere', headerTimeout });
    const outcomes = outcomesOf(server);
    const stream = failing();
    server.emit('connection', stream);
    // as the library takes its listeners off, after the header is decided
    stream.on('removeListener', (event: string | symbol) => {
      if (event === 'close') stream.emit('error', new Error('failed'));
    });
    stream.push(V1_HEADER);
    await turns();
    assert.deepEqual(outcomes, ['drop reset']);
    assert.equal(stream.destroyed, true);
    assert.equal(states.get(server)!.pending.size, 0);
  });
});

test('a socket emitted again while held, or after its outcome, gets no second outcome', async () => {
  const s = await serve('net', { from: 'anywhere' });
  const pairs = [duplexPair(), duplexPair(), duplexPair()];
  try {
    const [[, held], [rejecting, rejected], [, gone]] = pairs;
    s.server.emit('connection', held);
    held.destroy();
    s.server.emit('connection', held);

    s.server.emit('connection', rejected);
    rejecting.write('PROXY GARBAGE\r\n');
    await until(() => s.errors.length === 1);
    s.server.emit('connection', rejected);

    gone.destroy();
    s.server.emit('connection', gone);
    await until(() => s.drops.length === 2);
    s.server.emit('connection', gone);

    await turns();
    assert.deepEqual(s.errors.map((e) => [e.error.code, e.socket === rejected]), [['malformed', true]]);
    assert.deepEqual(s.drops.map((d) => [d.reason, d.socket === held || d.socket === gone]), [
      ['destroyed', true],
      ['destroyed', true],
    ]);
    assert.notEqual(s.drops[0]!.socket, s.drops[1]!.socket);
    assert.equal(s.app.connections.length, 0);
    assert.equal(states.get(s.server)!.pending.size, 0);
  } finally {
    for (const pair of pairs) for (const side of pair) side.destroy();
    await s.close();
  }
});

test("once a socket has closed, none of the library's listeners are left on it, whatever its outcome", async () => {
  const tally = (socket: Duplex) => Object.fromEntries(socket.eventNames().map((name) => [String(name), socket.listenerCount(name)]));
  const outcomes: { name: string; socket: Duplex }[] = [];
  const watch = (server: net.Server) => {
    server.on('proxyProtocolError', (error: { code: string }, socket: net.Socket) => outcomes.push({ name: `error ${error.code}`, socket }));
    server.on('proxyProtocolDrop', (reason: string, socket: net.Socket) => outcomes.push({ name: `drop ${reason}`, socket }));
  };
  // Node's own listeners, on a socket that a server without the library destroys at once
  let plainSocket: net.Socket | undefined;
  const plain = net.createServer((socket) => {
    plainSocket = socket;
    socket.destroy();
  });
  const server = net.createServer((socket) => {
    outcomes.push({ name: 'handed on', socket });
    socket.destroy();
  });
  const closing = net.createServer();
  for (const s of [server, closing]) {
    attach(s, { from: LISTED, headerTimeout: 5_000 });
    watch(s);
  }
  const ports = { plain: await listen(plain), server: await listen(server), closing: await listen(closing) };
  try {
    await (await send(ports.plain, [], { end: true })).closed;
    await until(() => plainSocket?.closed === true);
    await send(ports.server, [Buffer.concat([V1_HEADER, PAYLOAD])]);
    await until(() => outcomes.length === 1);
    await send(ports.server, ['PROXY GARBAGE\r\n']);
    await until(() => outcomes.length === 2);
    await send(ports.server, [], { end: true });
    await until(() => outcomes.length === 3);
    const reset = await send(ports.server, [V2_HEADER.subarray(0, 20)]);
    await serverRead(reset.socket, 20);
    reset.socket.resetAndDestroy();
    await until(() => outcomes.length === 4);
    await send(ports.closing, [V2_HEADER.subarray(0, 20)]);
    await until(() => states.get(closing)!.pending.size === 1);
    closing.close();
    await until(() => outcomes.length === 5);
    const [[, failed], [, destroyed]] = [duplexPair(), duplexPair()];
    failed.destroy(new Error('failed before it was passed on'));
    server.emit('connection', failed);
    await until(() => outcomes.length === 6);
    server.emit('connection', destroyed);
    destroyed.destroy();
    await until(() => outcomes.length === 7);
    await until(async () => (await connectionCount(server)) === 0 && (await connectionCount(closing)) === 0);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(
      outcomes.map(({ name }) => name),
      ['handed on', 'error malformed', 'drop closed', 'drop reset', 'drop server-closed', 'drop reset', 'drop destroyed'],
    );
    const node = tally(plainSocket!);
    for (const { name, socket } of outcomes) {
      assert.equal(socket.closed, true, name);
      assert.deepEqual(tally(socket), socket instanceof net.Socket ? node : {}, name);
    }
  } finally {
    await close(plain);
    await close(server);
  }
});

test('a stream that ends right after its header reaches the app, which sees it end, as one with data after the header does', async () => {
  const s = await serve('net', { from: 'anywhere' });
  try {
    const ended = new PassThrough();
    ended.end(V1_HEADER);
    s.server.emit('connection', ended);
    await until(() => s.app.connections[0]?.ended === true);
    assert.deepEqual(s.app.connections[0]!.data, Buffer.alloc(0));

    const withData = new PassThrough();
    withData.end(Buffer.concat([V1_HEADER, PAYLOAD]));
    s.server.emit('connection', withData);
    await until(() => s.app.connections[1]?.ended === true);
    assert.deepEqual(s.app.connections[1]!.data, PAYLOAD);
    assert.deepEqual(s.drops, []);
    assert.deepEqual(s.errors, []);
  } finally {
    await s.close();
  }
});

// Its 'error' comes on a later tick, when nothing of the app's could take it.
test("a stream destroyed with an error and then emitted as 'connection' is dropped as 'reset', with no uncaught exception", async () => {
  const result = await runNode(`
    const http = require('node:http');
    const net = require('node:net');
    const { duplexPair } = require('node:stream');
    const { attach } = require('@kldzj/proxy-protocol');
    const seen = [];
    for (const server of [net.createServer(), http.createServer()]) {
      attach(server, { from: 'anywhere' });
      server.on('proxyProtocolDrop', (reason) => seen.push(reason));
      const [, inner] = duplexPair();
      inner.destroy(new Error('failed before it was passed on'));
      server.emit('connection', inner);
    }
    const turns = (n, then) => (n === 0 ? then() : setImmediate(() => turns(n - 1, then)));
    turns(5, () => console.log(JSON.stringify(seen)));
  `);
  assert.equal(result.stderr, '');
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), ['reset', 'reset']);
});

test("a stream whose destroy fails after it is passed on is dropped once, and a closed one is left without the library's listeners", async () => {
  const result = await runNode(`
    const http = require('node:http');
    const { Duplex, duplexPair } = require('node:stream');
    const { attach } = require('@kldzj/proxy-protocol');
    const seen = [];
    process.on('uncaughtException', (e) => seen.push('uncaught: ' + e.message));
    const server = attach(http.createServer(), { from: 'anywhere' });
    server.on('proxyProtocolDrop', (reason) => seen.push(reason));
    const failing = new Duplex({ read() {}, destroy: (error, callback) => setImmediate(() => callback(new Error('failed on the way out'))) });
    failing.destroy();
    server.emit('connection', failing);
    // its 'error' and 'close' emitted before it is passed on
    const [, closed] = duplexPair();
    closed.once('error', () => {});
    closed.destroy(new Error('failed before it was passed on'));
    const turns = (n, then) => (n === 0 ? then() : setImmediate(() => turns(n - 1, then)));
    setImmediate(() => {
      server.emit('connection', closed);
      turns(5, () => console.log(JSON.stringify({ seen, left: closed.eventNames() })));
    });
  `);
  assert.equal(result.stderr, '');
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), { seen: ['destroyed', 'reset'], left: [] });
});

// Inside a destroy() callback the stream is closed, and its 'error' is emitted once the callback returns.
test("a stream passed on, or whose server closes, from inside its destroy() callback keeps its queued 'error' from going uncaught", async () => {
  const result = await runNode(`
    const http = require('node:http');
    const { Duplex } = require('node:stream');
    const { attach } = require('@kldzj/proxy-protocol');
    const seen = [];
    process.on('uncaughtException', (e) => seen.push('uncaught: ' + e.message));
    const server = attach(http.createServer(), { from: 'anywhere' });
    server.on('proxyProtocolDrop', (reason, socket) => seen.push(socket.name + ': ' + reason));
    const early = new Duplex({ read() {} });
    early.name = 'passed on';
    early.destroy(new Error('early'), () => server.emit('connection', early));
    const held = new Duplex({ read() {} });
    held.name = 'held';
    server.emit('connection', held);
    held.destroy(new Error('held'), () => server.close());
    const turns = (n, then) => (n === 0 ? then() : setImmediate(() => turns(n - 1, then)));
    turns(5, () => console.log(JSON.stringify({ seen, left: [early.eventNames(), held.eventNames()] })));
  `);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { seen: ['passed on: reset', 'held: reset'], left: [[], []] });
});

// The library reads the header through the stream and never past its end, and a read raises a mark of 0 to 1.
test('a server created with a highWaterMark of 0 or 1 reads headers, with a mark of 1 afterwards', async () => {
  for (const highWaterMark of [0, 1]) {
    const server = net.createServer({ highWaterMark });
    const seen: { remoteAddress?: string; data: Buffer; ended: boolean; mark: number }[] = [];
    server.on('connection', (socket: net.Socket) => {
      const record = { remoteAddress: socket.remoteAddress, data: Buffer.alloc(0), ended: false, mark: socket.readableHighWaterMark };
      seen.push(record);
      socket.on('data', (d: Buffer) => (record.data = Buffer.concat([record.data, d])));
      socket.on('end', () => (record.ended = true));
    });
    const errs: string[] = [];
    server.on('proxyProtocolError', (e: { code: string }) => errs.push(e.code));
    attach(server, { from: LISTED, headerTimeout: 2_000 });
    const port = await listen(server);
    try {
      const flight = Buffer.concat([V1_HEADER, PAYLOAD]);
      for (const chunks of [[flight], [flight.subarray(0, V1_HEADER.length), flight.subarray(V1_HEADER.length)], [flight.subarray(0, 5), flight.subarray(5)]]) {
        const n = seen.length;
        await send(port, chunks, { end: true });
        await until(() => seen[n]?.ended === true || errs.length > 0);
        assert.deepEqual(errs, [], `highWaterMark ${highWaterMark}`);
        assert.equal(seen[n]!.remoteAddress, VISITOR.address);
        assert.deepEqual(seen[n]!.data, PAYLOAD);
        assert.equal(seen[n]!.mark, 1);
      }
    } finally {
      await close(server);
    }
  }
});

// The library reads no more than the mark at once, as a larger read would raise it.
test('a stream with any highWaterMark below the header and its header, payload and end already buffered is handed on whole, with its mark as it was or 1 for 0', async () => {
  for (const highWaterMark of [0, 1, 2, 3, 15, 16, V1_HEADER.length - 1]) {
    const s = await serve('net', { from: 'anywhere' });
    try {
      const inner = new Duplex({ readableHighWaterMark: highWaterMark, read() {}, write: (_c, _e, done) => done() });
      inner.push(Buffer.concat([V1_HEADER, PAYLOAD]));
      inner.push(null);
      s.server.emit('connection', inner);
      await until(() => s.app.connections[0]?.ended === true);
      const [seen] = s.app.connections;
      assert.equal(seen!.remoteAddress, VISITOR.address);
      assert.deepEqual(seen!.data, PAYLOAD);
      assert.equal(inner.readableHighWaterMark, Math.max(highWaterMark, 1), `mark ${highWaterMark}`);
      assert.deepEqual([s.errors, s.drops], [[], []]);
    } finally {
      await s.close();
    }
  }
});

// A stream that decodes would give http's parser text, which aborts Node.js. The server here stops before its parser, so
// a stream that got through fails the test instead.
test('a stream that starts to decode before it is handed on is closed as unsupported, however it would reach the app', async (t) => {
  const SAID = Buffer.from('GET / HTTP/1.1\r\n');
  const decodeAt = (stream: Duplex, hook: 'newListener' | 'removeListener', event: string): void => {
    const run = (name: string | symbol): void => {
      if (name !== event) return;
      stream.removeListener(hook, run);
      stream.setEncoding('utf8');
    };
    stream.on(hook, run);
  };
  const cases: Record<string, { strict: boolean; socket?: boolean; run(stream: Duplex, emit: () => void): Promise<void> | void }> = {
    'its header already in, as the library listens': {
      strict: true,
      run: (stream, emit) => {
        stream.push(Buffer.concat([V1_HEADER, SAID]));
        decodeAt(stream, 'newListener', 'error');
        emit();
      },
    },
    'its header already in, as the library lets go of it': {
      strict: true,
      run: (stream, emit) => {
        stream.push(Buffer.concat([V1_HEADER, SAID]));
        decodeAt(stream, 'removeListener', 'error');
        emit();
      },
    },
    'its header to come, once it is passed on': {
      strict: true,
      run: (stream, emit) => {
        emit();
        stream.setEncoding('utf8');
        stream.push(Buffer.concat([V1_HEADER, SAID]));
      },
    },
    'its header to come, as the library lets go of it': {
      strict: true,
      run: (stream, emit) => {
        decodeAt(stream, 'removeListener', 'end');
        emit();
        stream.push(Buffer.concat([V1_HEADER, SAID]));
      },
    },
    "a socket with a wrapper on removeListener and no 'removeListener' listeners": {
      strict: true,
      socket: true,
      run: (stream, emit) => {
        const remove = stream.removeListener;
        stream.removeListener = function (event, listener) {
          const result = remove.call(this, event, listener);
          if (event === 'end') this.setEncoding('utf8');
          return result;
        };
        emit();
        stream.push(Buffer.concat([V1_HEADER, SAID]));
      },
    },
    'no header, at the deadline, without strict': {
      strict: false,
      run: async (stream, emit) => {
        emit();
        stream.push(Buffer.from('P'));
        await turns();
        stream.setEncoding('utf8');
      },
    },
    'no header, as the first bytes come, without strict': {
      strict: false,
      run: (stream, emit) => {
        emit();
        stream.setEncoding('utf8');
        stream.push(SAID);
      },
    },
  };
  for (const [name, { strict, socket, run }] of Object.entries(cases)) {
    await t.test(name, async () => {
      const server = http.createServer();
      const reached: string[] = [];
      const emit = server.emit;
      server.emit = function (this: http.Server, event: string | symbol, ...args: unknown[]): boolean {
        if (event !== 'connection') return Reflect.apply(emit, this, [event, ...args]);
        const socket = args[0] as Duplex;
        reached.push(`encoding ${socket.readableEncoding}`);
        socket.destroy();
        return true;
      } as http.Server['emit'];
      attach(server, { from: 'anywhere', strict, headerTimeout: 50 });
      const outcomes: string[] = [];
      server.on('proxyProtocolError', (error: { code: string }) => outcomes.push(`error ${error.code}`));
      server.on('proxyProtocolDrop', (reason: string) => outcomes.push(`drop ${reason}`));
      const stream = socket ? new net.Socket() : new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
      await run(stream, () => server.emit('connection', stream));
      await until(() => outcomes.length > 0 || reached.length > 0);
      await turns();
      assert.deepEqual([outcomes, reached], [['error unsupported'], []]);
      assert.equal(stream.destroyed, true);
      assert.equal(states.get(server)!.pending.size, 0);
      server.close();
    });
  }
});

test('an injected socket that decodes text or objects is closed as unsupported, and one that has ended or been destroyed is dropped', async (t) => {
  const uncaught = watchUncaught();
  try {
    await t.test('setEncoding() on a TCP socket', async () => {
      const inner = net.createServer();
      let connections = 0;
      inner.on('connection', () => connections++);
      const errs = errorsOf(inner);
      attach(inner, { from: LISTED });
      let raw: net.Socket | undefined;
      const outer = net.createServer((socket) => {
        raw = socket;
        socket.setEncoding('latin1');
        inner.emit('connection', socket);
      });
      const port = await listen(outer);
      try {
        await send(port, [Buffer.concat([V1_HEADER, PAYLOAD])]);
        await until(() => errs.length > 0);
        assert.deepEqual(errs, ['unsupported']);
        assert.equal(connections, 0);
        assert.equal(raw!.destroyed, true);
        assert.equal(states.get(inner)!.pending.size, 0);
      } finally {
        await close(outer);
      }
    });
    await t.test('an object-mode Duplex', async () => {
      const server = net.createServer();
      let connections = 0;
      server.on('connection', () => connections++);
      const errs = errorsOf(server);
      attach(server, { from: 'anywhere' });
      const [client, inner] = duplexPair({ objectMode: true });
      server.emit('connection', inner);
      assert.deepEqual(errs, [], 'reported after the emit returns');
      await until(() => errs.length > 0);
      assert.deepEqual(errs, ['unsupported']);
      assert.equal(connections, 0);
      assert.equal(inner.destroyed, true);
      assert.equal(states.get(server)!.pending.size, 0);
      client.destroy();
    });
    // Anything that sets an encoding while the header is read, such as a hook on the library's own listeners.
    for (const when of ['as the library listens', 'after the first bytes', 'before the end']) {
      for (const kind of ['net', 'http'] as const) {
        await t.test(`setEncoding() ${when}, on ${kind}`, async () => {
          // without strict, the bytes before the end are handed on
          const s = await serve(kind, { from: 'anywhere', headerTimeout: 2_000, strict: when !== 'before the end' });
          try {
            const [client, inner] = duplexPair();
            if (when === 'as the library listens') {
              inner.on('newListener', (event: string) => {
                if (event === 'end') inner.setEncoding('latin1');
              });
            }
            s.server.emit('connection', inner);
            if (when === 'as the library listens') client.write(V1_HEADER);
            if (when === 'after the first bytes') {
              client.write(V1_HEADER.subarray(0, 3));
              await turns();
              inner.setEncoding('utf8');
              client.write(V1_HEADER.subarray(3));
            }
            if (when === 'before the end') {
              inner.setEncoding('utf8');
              client.end('P');
            }
            await until(() => s.errors.length > 0);
            await turns();
            assert.deepEqual(s.errors.map((e) => e.error.code), ['unsupported']);
            assert.deepEqual(s.drops, []);
            assert.equal(s.app.connections.length, 0);
            assert.equal(inner.destroyed, true);
            assert.equal(states.get(s.server)!.pending.size, 0);
          } finally {
            await s.close();
          }
        });
      }
    }
    await t.test('a Duplex whose end was already emitted', async () => {
      const s = await serve('net', { from: 'anywhere', headerTimeout: 300 });
      try {
        const [client, inner] = duplexPair();
        client.end();
        inner.resume();
        await new Promise((resolve) => inner.once('end', resolve));
        s.server.emit('connection', inner);
        assert.equal(inner.destroyed, true);
        assert.equal(states.get(s.server)!.pending.size, 0);
        assert.equal(s.app.connections.length, 0);
        assert.deepEqual(s.errors, []);
        await until(() => s.drops.length > 0);
        assert.deepEqual(s.drops.map((d) => d.reason), ['closed']);
      } finally {
        await s.close();
      }
    });
    for (const [how, error, reason] of [
      ['destroyed', undefined, 'destroyed'],
      ['destroyed with an error', new Error('gone'), 'reset'],
    ] as const) {
      await t.test(`a Duplex already ${how}`, async () => {
        const s = await serve('net', { from: 'anywhere' });
        try {
          const [client, inner] = duplexPair();
          inner.destroy(error);
          s.server.emit('connection', inner);
          await until(() => s.drops.length > 0);
          await new Promise((resolve) => setImmediate(resolve));
          assert.equal(states.get(s.server)!.pending.size, 0);
          assert.equal(s.app.connections.length, 0);
          assert.deepEqual(s.errors, []);
          assert.deepEqual(s.drops.map((d) => d.reason), [reason]);
          client.destroy();
        } finally {
          await s.close();
        }
      });
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(uncaught.list, []);
  } finally {
    uncaught.stop();
  }
});

function errorsOf(server: net.Server): string[] {
  const list: string[] = [];
  server.on('proxyProtocolError', (e: { code: string }) => list.push(e.code));
  return list;
}

// A Proxy's traps would answer for the marks that tell attached servers, in every copy, that a socket is held or read.
test('a Proxy stream is closed as unsupported whenever the library would read it, and handed on untouched otherwise', async () => {
  for (const [from, strict, expected] of [
    ['192.0.2.1', true, 'error unsupported'],
    ['192.0.2.1', false, 'error unsupported'],
    ['198.51.100.0/24', true, 'error unsupported'],
    ['198.51.100.0/24', false, 'handed on'],
  ] as const) {
    const name = `from ${from}, strict ${strict}`;
    const server = attach(net.createServer(), { from, strict, headerTimeout: 60_000 });
    const outcomes: string[] = [];
    server.on('proxyProtocolError', (error: { code: string; message: string }) => outcomes.push(`error ${error.code}`));
    server.on('proxyProtocolDrop', (reason: string) => outcomes.push(`drop ${reason}`));
    server.on('connection', () => outcomes.push('handed on'));
    const target = Object.assign(new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() }), { remoteAddress: '192.0.2.1' });
    const stream = new Proxy(target, {});
    server.emit('connection', stream);
    stream.push(V1_HEADER);
    await turns();
    assert.deepEqual(outcomes, [expected], name);
    assert.equal(target.destroyed, expected !== 'handed on', name);
    assert.equal(proxyHeader(stream), undefined, name);
    assert.equal(Reflect.getOwnPropertyDescriptor(target, 'push'), undefined, name);
    target.destroy();
    server.close();
  }
});

// An app may seal the streams it passes in, or give them a remoteAddress of their own that can't be redefined. The
// library adds no properties to read the header, so only a header with an address to apply needs a stream that takes
// them. Freezing a stream breaks Node.js's own listeners, so it can't be passed in at all.
test("a stream that can't take the visitor's address is closed as unsupported, and one with nothing to apply is handed on", async () => {
  const LOCAL = v2({ command: 'local', family: 'unspec', transport: 'unspec' });
  const lock = {
    sealed: (stream: Duplex) => Object.seal(stream),
    'not extensible': (stream: Duplex) => Object.preventExtensions(stream),
    'with a fixed remoteAddress': (stream: Duplex) => Object.defineProperty(stream, 'remoteAddress', { value: HOST }),
  };
  for (const [how, apply] of Object.entries(lock)) {
    const fixed = how === 'with a fixed remoteAddress';
    for (const [sent, overrideRemote, expected] of [
      [V1_HEADER, true, 'error unsupported'],
      [V1_HEADER, false, fixed ? 'handed on' : 'error unsupported'],
      [LOCAL, true, 'handed on'],
      [PAYLOAD, true, 'handed on'],
    ] as const) {
      const name = `${how}, ${sent === V1_HEADER ? 'a v1 header' : sent === LOCAL ? 'a LOCAL header' : 'no header'}, overrideRemote ${overrideRemote}`;
      const server = attach(net.createServer(), { from: 'anywhere', strict: false, overrideRemote, headerTimeout: 60_000 });
      const outcomes: string[] = [];
      server.on('proxyProtocolError', (error: { code: string }) => outcomes.push(`error ${error.code}`));
      server.on('proxyProtocolDrop', (reason: string) => outcomes.push(`drop ${reason}`));
      let handed: net.Socket | undefined;
      server.on('connection', (socket: net.Socket) => {
        outcomes.push('handed on');
        handed = socket;
      });
      const stream = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
      // so that adding them later adds no own properties
      stream.on('error', () => {});
      stream.on('close', () => {});
      apply(stream);
      server.emit('connection', stream);
      stream.push(sent);
      await turns();
      assert.deepEqual(outcomes, [expected], name);
      assert.equal(stream.destroyed, expected !== 'handed on', name);
      if (handed !== undefined) {
        assert.equal(handed.remoteAddress, how === 'with a fixed remoteAddress' ? HOST : undefined, name);
        if (sent === V1_HEADER) assert.equal((handed as { clientAddress?: string }).clientAddress, VISITOR.address, name);
      }
      stream.destroy();
      server.close();
    }
  }
});

// The stream's own remoteAddress getter runs after the check that each address property can be defined, as the library
// keeps the address it reported, and may fix one of them there.
test('a stream that fixes one of the address properties as the library reads its address is closed as unsupported, with the ones before it taken back', async () => {
  const names = ['clientAddress', 'clientPort', 'proxyAddress', 'proxyPort', 'remoteAddress', 'remotePort', 'remoteFamily'];
  const uncaught = watchUncaught();
  try {
    for (const refused of names) {
      const server = attach(net.createServer(), { from: 'anywhere' });
      const outcomes: string[] = [];
      server.on('proxyProtocolError', (error: { code: string }) => outcomes.push(`error ${error.code}`));
      server.on('proxyProtocolDrop', (reason: string) => outcomes.push(`drop ${reason}`));
      server.on('connection', () => outcomes.push('handed on'));
      const stream = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
      let armed = false;
      Object.defineProperty(stream, 'remoteAddress', {
        configurable: true,
        get() {
          if (armed) {
            armed = false;
            Object.defineProperty(stream, refused, { value: 'fixed', configurable: false });
          }
          return '192.0.2.1';
        },
      });
      const before = Object.fromEntries(names.map((key) => [key, Object.getOwnPropertyDescriptor(stream, key)]));
      server.emit('connection', stream);
      armed = true;
      stream.push(V1_HEADER);
      await turns();
      assert.deepEqual(outcomes, ['error unsupported'], refused);
      for (const key of names) if (key !== refused) assert.deepEqual(Object.getOwnPropertyDescriptor(stream, key), before[key], `${refused}: ${key}`);
      assert.equal(proxyHeader(stream), undefined, refused);
      assert.ok(stream.destroyed, refused);
      assert.equal(states.get(server)!.pending.size, 0, refused);
      server.close();
    }
    assert.deepEqual(uncaught.list, []);
  } finally {
    uncaught.stop();
  }
});

test("the library keeps what it learns about a socket outside it, in one registry that every copy in the process shares", async () => {
  const fixed = (descriptor: PropertyDescriptor | undefined) => [descriptor?.enumerable, descriptor?.writable, descriptor?.configurable];
  const key = Symbol.for('@kldzj/proxy-protocol');
  assert.deepEqual(fixed(Object.getOwnPropertyDescriptor(globalThis, key)), [false, false, false]);
  const registry = (globalThis as Record<symbol, object>)[key]!;
  // a later version may add members
  assert.equal(Object.isExtensible(registry), true);
  assert.deepEqual(Reflect.ownKeys(registry), ['read', 'headers', 'peers', 'servers', 'taken', 'warned', 'handshakes', 'bySocket', 'refused']);
  for (const name of Reflect.ownKeys(registry)) assert.deepEqual(fixed(Object.getOwnPropertyDescriptor(registry, name)), [false, false, false]);
  const { read, headers, peers, servers, taken, warned, handshakes, bySocket, refused } = registry as Record<string, unknown>;
  assert.ok(types.isMap(handshakes));
  assert.ok(types.isWeakMap(bySocket));
  assert.ok(types.isWeakSet(refused));
  assert.deepEqual([read, headers, peers, servers, taken, warned].map((member) => [types.isWeakSet(member), types.isWeakMap(member), types.isSet(member)]), [
    [true, false, false],
    [false, true, false],
    [false, true, false],
    [false, true, false],
    [true, false, false],
    [false, false, true],
  ]);
  const server = attach(net.createServer(), { from: 'anywhere' });
  const stream = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
  let handed: Duplex | undefined;
  server.on('connection', (socket: Duplex) => (handed = socket));
  server.emit('connection', stream);
  stream.push(V1_HEADER);
  await turns();
  assert.equal(handed, stream);
  assert.deepEqual(Object.getOwnPropertySymbols(stream).map(String).filter((key) => key.includes('proxy-protocol')), []);
  assert.deepEqual(Object.getOwnPropertySymbols(server).map(String).filter((key) => key.includes('proxy-protocol')), []);
  stream.destroy();
  server.close();
});

test("'connection' listeners added after attach, with on or prependListener, see the visitor's address", async () => {
  const server = net.createServer();
  attach(server, { from: LISTED });
  const seen: string[] = [];
  server.on('connection', (socket: net.Socket) => seen.push(`on ${socket.remoteAddress}`));
  server.prependListener('connection', (socket: net.Socket) => seen.push(`prepend ${socket.remoteAddress}`));
  server.on('connection', (socket: net.Socket) => socket.destroy());
  const port = await listen(server);
  try {
    await send(port, [V1_HEADER]);
    await until(() => seen.length === 2);
    assert.deepEqual(seen, [`prepend ${VISITOR.address}`, `on ${VISITOR.address}`]);
  } finally {
    await close(server);
  }
});

test("http keeps its fast path: a 1 MB body arrives intact and the library leaves no listener behind", async () => {
  const body = randomBytes(1 << 20);
  const EVENTS = ['data', 'readable', 'end', 'error', 'close'];
  const run = async (withLibrary: boolean) => {
    const seen: { counts?: Record<string, number>; sha?: string; remoteAddress?: string } = {};
    const server = http.createServer((req, res) => {
      seen.counts = Object.fromEntries(EVENTS.map((e) => [e, req.socket.listenerCount(e)]));
      seen.remoteAddress = req.socket.remoteAddress;
      const chunks: Buffer[] = [];
      req.on('data', (d: Buffer) => chunks.push(d));
      req.on('end', () => {
        seen.sha = sha(Buffer.concat(chunks));
        res.end('ok');
      });
    });
    if (withLibrary) attach(server, { from: LISTED });
    const port = await listen(server);
    try {
      const flight = Buffer.concat([withLibrary ? V1_HEADER : Buffer.alloc(0), request('POST', body)]);
      const client = await send(port, [flight]);
      await client.closed;
      assert.equal(parseResponse(client.received()).status, 200);
      return seen;
    } finally {
      await close(server);
    }
  };
  const control = await run(false);
  const lib = await run(true);
  assert.equal(lib.sha, sha(body));
  assert.equal(lib.remoteAddress, VISITOR.address);
  assert.deepEqual(lib.counts, control.counts);
});

test('a socket injected with emit(connection) takes the same path', async (t) => {
  await t.test('net, a header and data', async () => {
    const s = await serve('net', { from: 'anywhere' });
    try {
      const [client, inner] = duplexPair();
      s.server.emit('connection', inner);
      client.end(Buffer.concat([V1_HEADER, PAYLOAD]));
      client.resume();
      await until(() => s.app.connections[0]?.ended === true);
      assert.equal(s.app.connections[0]!.remoteAddress, VISITOR.address);
      assert.deepEqual(s.app.connections[0]!.data, PAYLOAD);
    } finally {
      await s.close();
    }
  });
  await t.test('http, a header and a request', async () => {
    const s = await serve('http', { from: 'anywhere' });
    try {
      const [client, inner] = duplexPair();
      s.server.emit('connection', inner);
      const chunks: Buffer[] = [];
      client.on('data', (d: Buffer) => chunks.push(d));
      client.write(Buffer.concat([V1_HEADER, request()]));
      await until(() => parseResponse(Buffer.concat(chunks)).body?.remoteAddress !== undefined);
      assert.equal(parseResponse(Buffer.concat(chunks)).body.remoteAddress, VISITOR.address);
      client.destroy();
    } finally {
      await s.close();
    }
  });
  await t.test('strict, no header', async () => {
    const s = await serve('net', { from: 'anywhere' });
    try {
      const [client, inner] = duplexPair();
      s.server.emit('connection', inner);
      client.write('GET / HTTP/1.1\r\n\r\n');
      await until(() => s.errors.length === 1);
      assert.equal(s.errors[0]!.error.code, 'missing');
      assert.equal(s.errors[0]!.socket, inner);
      assert.equal(inner.destroyed, true);
      assert.equal(s.app.connections.length, 0);
      client.destroy();
    } finally {
      await s.close();
    }
  });
  // The first byte decides, and the error shows what else is in.
  await t.test('strict, no header, with the request in as it is passed in', async () => {
    const s = await serve('net', { from: 'anywhere' });
    try {
      const request = Buffer.from('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n', 'latin1');
      const stream = new PassThrough();
      stream.write(request);
      s.server.emit('connection', stream);
      assert.equal(s.errors.length, 1);
      assert.equal(s.errors[0]!.error.code, 'missing');
      assert.deepEqual(s.errors[0]!.error.received, request);
      assert.equal(stream.destroyed, true);
    } finally {
      await s.close();
    }
  });
});

test('a v2 header longer than 16384 bytes is closed as malformed as soon as its first 16 bytes arrive', async () => {
  const s = await serve('net', { from: LISTED });
  try {
    const start = v2({ command: 'proxy', family: 'unspec', transport: 'unspec', lengthOverride: 16369 });
    assert.equal(start.length, 16);
    const client = await send(s.port, [start]);
    await until(() => s.errors.length === 1);
    assert.ok(performance.now() - client.connectedAt < 2_000);
    assert.equal(s.errors[0]!.error.code, 'malformed');
    assert.deepEqual(s.errors[0]!.error.received, start);
    assert.equal(s.app.connections.length, 0);
  } finally {
    await s.close();
  }
});

test('a v2 header of exactly 16384 bytes is read, and the bytes after it reach the app', async () => {
  const header = v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', source: VISITOR.address, destination: '198.51.100.9', sourcePort: VISITOR.port, destinationPort: 443, tlvs: [{ type: 0xe0, value: Buffer.alloc(16384 - 16 - 12 - 3, 1) }] });
  assert.equal(header.length, 16384);
  const after = randomBytes(100_000);
  const flight = Buffer.concat([header, after]);
  const s = await serve('net', { from: LISTED });
  try {
    for (const chunks of [[flight], [flight.subarray(0, 16383), flight.subarray(16383)], [flight.subarray(0, 16384), flight.subarray(16384)]]) {
      const n = s.app.connections.length;
      await send(s.port, chunks, { end: true });
      await until(() => s.app.connections[n]?.ended === true);
      assert.equal(s.app.connections[n]!.remoteAddress, VISITOR.address);
      assert.equal(sha(s.app.connections[n]!.data), sha(after));
    }
    assert.deepEqual(s.errors, []);
  } finally {
    await s.close();
  }
});

test("a second PROXY header after the first reaches the app as data, and the address is the first header's", async () => {
  const s = await serve('net', { from: LISTED });
  try {
    await send(s.port, [Buffer.concat([V1_HEADER, V2_HEADER, PAYLOAD])], { end: true });
    await until(() => s.app.connections[0]?.ended === true);
    assert.equal(s.app.connections[0]!.remoteAddress, VISITOR.address);
    assert.deepEqual(s.app.connections[0]!.data, Buffer.concat([V2_HEADER, PAYLOAD]));
  } finally {
    await s.close();
  }
});

test('a socket handed from one attached server to another is read once', async () => {
  const inner = await serve('http', { from: LISTED });
  const outer = net.createServer((socket) => inner.server.emit('connection', socket));
  attach(outer, { from: LISTED });
  const port = await listen(outer);
  try {
    const client = await send(port, [Buffer.concat([V1_HEADER, request()])]);
    await client.closed;
    const response = parseResponse(client.received());
    assert.equal(response.status, 200);
    assert.equal(response.body.remoteAddress, VISITOR.address);
    assert.deepEqual(inner.errors, []);
  } finally {
    await close(outer);
    await inner.close();
  }
});

test('every request on a keep-alive connection sees the visitor', async () => {
  const s = await serve('http', { from: LISTED });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  (agent as unknown as { createConnection: unknown }).createConnection = (options: net.NetConnectOpts) => {
    const socket = net.connect(options);
    socket.write(V1_HEADER);
    return socket;
  };
  try {
    const addresses: string[] = [];
    for (let i = 0; i < 3; i++) {
      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request({ host: HOST, port: s.port, method: 'POST', path: '/echo', agent }, (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (d: string) => (text += d));
          res.on('end', () => resolve(text));
        });
        req.on('error', reject);
        req.end(`request ${i}`);
      });
      addresses.push(JSON.parse(body).remoteAddress);
    }
    assert.deepEqual(addresses, [VISITOR.address, VISITOR.address, VISITOR.address]);
    assert.equal(s.app.requests.length, 3);
    assert.equal(new Set(s.app.requests.map((r) => r.socket)).size, 1, 'one connection');
  } finally {
    agent.destroy();
    await s.close();
  }
});

test("an http 'upgrade' sees the visitor and every byte sent after the request", async () => {
  const server = http.createServer();
  const seen: { reqAddress?: string; socketAddress?: string; data: Buffer; ended: boolean } = { data: Buffer.alloc(0), ended: false };
  server.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    seen.reqAddress = req.socket.remoteAddress;
    seen.socketAddress = socket.remoteAddress;
    seen.data = Buffer.from(head);
    socket.on('data', (d: Buffer) => (seen.data = Buffer.concat([seen.data, d])));
    socket.on('end', () => {
      seen.ended = true;
      socket.end();
    });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n');
  });
  attach(server, { from: LISTED });
  const port = await listen(server);
  try {
    const upgrade = Buffer.from('GET /chat HTTP/1.1\r\nHost: localhost\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n', 'latin1');
    const early = Buffer.from('early bytes, in the same packet as the request');
    const later = randomBytes(50_000);
    const client = await send(port, [Buffer.concat([V1_HEADER, upgrade, early])]);
    await until(() => client.received().toString('latin1').includes('\r\n\r\n'));
    assert.match(client.received().toString('latin1'), /^HTTP\/1\.1 101 /);
    client.socket.end(later);
    await until(() => seen.ended);
    assert.equal(seen.reqAddress, VISITOR.address);
    assert.equal(seen.socketAddress, VISITOR.address);
    assert.equal(sha(seen.data), sha(Buffer.concat([early, later])));
  } finally {
    await close(server);
  }
});

test('a reset after the handoff reaches net\'s socket error listener as without the library', async () => {
  const run = async (withLibrary: boolean) => {
    const seen: { libraryErrorListeners?: number; errors: string[] } = { errors: [] };
    const server = net.createServer((socket) => {
      seen.libraryErrorListeners = socket.listenerCount('error');
      socket.on('error', (e: NodeJS.ErrnoException) => seen.errors.push(e.code ?? e.message));
      socket.on('data', () => {});
    });
    if (withLibrary) attach(server, { from: LISTED });
    const port = await listen(server);
    try {
      const client = await send(port, [Buffer.concat([withLibrary ? V1_HEADER : Buffer.alloc(0), PAYLOAD])]);
      await until(() => seen.libraryErrorListeners !== undefined);
      await serverRead(client.socket, (withLibrary ? V1_HEADER.length : 0) + PAYLOAD.length);
      client.socket.resetAndDestroy();
      await until(() => seen.errors.length > 0);
      return seen;
    } finally {
      await close(server);
    }
  };
  const control = await run(false);
  const lib = await run(true);
  assert.equal(lib.libraryErrorListeners, 0);
  assert.deepEqual(lib, control);
  assert.deepEqual(lib.errors, ['ECONNRESET']);
});

test("a reset during an http request reaches 'clientError' as without the library", async () => {
  const run = async (withLibrary: boolean) => {
    const seen: { errorListeners?: number; clientErrors: string[] } = { clientErrors: [] };
    const server = http.createServer(() => assert.fail('no request should complete'));
    server.on('connection', (socket: net.Socket) => (seen.errorListeners = socket.listenerCount('error')));
    server.on('clientError', (e: NodeJS.ErrnoException, socket: net.Socket) => {
      seen.clientErrors.push(e.code ?? e.message);
      socket.destroy();
    });
    if (withLibrary) attach(server, { from: LISTED });
    const port = await listen(server);
    try {
      const partial = Buffer.from('POST /echo HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n', 'latin1');
      const client = await send(port, [Buffer.concat([withLibrary ? V1_HEADER : Buffer.alloc(0), partial])]);
      await until(() => seen.errorListeners !== undefined);
      await serverRead(client.socket, (withLibrary ? V1_HEADER.length : 0) + partial.length);
      client.socket.resetAndDestroy();
      await until(() => seen.clientErrors.length > 0);
      return seen;
    } finally {
      await close(server);
    }
  };
  const control = await run(false);
  const lib = await run(true);
  assert.deepEqual(lib, control);
  assert.deepEqual(lib.clientErrors, ['ECONNRESET']);
});
