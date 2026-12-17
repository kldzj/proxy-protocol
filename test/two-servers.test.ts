import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, duplexPair } from 'node:stream';
import { after, test } from 'node:test';
import tls from 'node:tls';
import { inspectState } from '../src/attach';
import * as library from '../src/index';
import { v1 } from './encode';
import { bounded, close, HOST, LISTED, listen, parseResponse, readAll, request, runNode, send, turns, UNLISTED, until, V1_HEADER, VISITOR } from './helpers';
import { CERT, HAS_TLS_SOCKET, KEY, KINDS, parsed, type TlsKind } from './tls-helpers';

// One socket emitted into two attached servers: the one it reaches first holds it, and the other leaves it alone, even
// in a copy of the library of its own.

type Library = typeof library;

const dir = mkdtempSync(join(tmpdir(), 'proxy-protocol-copies-'));
cpSync(join(__dirname, '..', '..', 'dist'), dir, { recursive: true });
const copy = require(join(dir, 'index.js')) as Library;
const inspectCopy = (require(join(dir, 'attach.js')) as typeof import('../src/attach')).inspectState;
after(() => rmSync(dir, { recursive: true, force: true }));

const COPIES: [string, Library, Library][] = [
  ['one copy', library, library],
  ['two copies', library, copy],
  ['two copies, the other first', copy, library],
];
// the visitor's own header, behind the proxy's
const SECOND = v1({ family: 'TCP4', source: '6.6.6.6', destination: '198.51.100.9', sourcePort: 6666, destinationPort: 443 });
const SECOND_OPTIONS: [string, library.Options][] = [
  ['listing the proxy', { from: LISTED }],
  ["listing the visitor's range, not strict", { from: '203.0.113.0/24', strict: false }],
];

function watched(by: Library, name: string, options: library.Options, seen: string[]): http.Server {
  const server = http.createServer((req, res) => res.end(`${name} ${req.socket.remoteAddress}`));
  by.attach(server, options);
  server.on('connection', (socket: net.Socket) => seen.push(`${name} handed ${socket.remoteAddress}`));
  server.on('proxyProtocolError', (error: library.ProtocolError) => seen.push(`${name} error ${error.code}`));
  server.on('proxyProtocolDrop', (reason: string) => seen.push(`${name} drop ${reason}`));
  return server;
}

/**
 * Sends the proxy's header, the visitor's and a request through `front`, and returns the answer's first line and body,
 * with what the servers did.
 */
async function exchange(front: net.Server, seen: string[]): Promise<string> {
  // A drop comes with the accepted socket's 'close', which on Windows can follow the client's.
  const accepted: Promise<unknown>[] = [];
  front.on('connection', (socket: net.Socket) => accepted.push(new Promise((resolve) => socket.once('close', resolve))));
  const port = await listen(front);
  const client = await send(port, [Buffer.concat([V1_HEADER, SECOND, request('GET', Buffer.alloc(0))])]);
  await bounded(client.closed, 5_000, 'the answer');
  await bounded(Promise.all(accepted), 5_000, 'the servers to close the connection');
  const answer = client.received().toString('latin1');
  return [answer.split('\r\n')[0], answer.slice(answer.indexOf('\r\n\r\n') + 4), ...seen].join(' | ');
}

// the visitor's line is no request
const READ_BY_THE_FIRST = `HTTP/1.1 400 Bad Request |  | first handed ${VISITOR.address}`;

test('a socket emitted into two attached servers, one after the other, is read by the first, and the second leaves it alone', async () => {
  const results: Record<string, string> = {};
  for (const [copies, first, second] of COPIES) {
    for (const [secondName, secondOptions] of SECOND_OPTIONS) {
      const seen: string[] = [];
      const one = watched(first, 'first', { from: LISTED }, seen);
      const two = watched(second, 'second', secondOptions, seen);
      const front = net.createServer((socket) => {
        one.emit('connection', socket);
        two.emit('connection', socket);
      });
      try {
        results[`${copies}, the second ${secondName}`] = await exchange(front, seen);
      } finally {
        await close(front);
        await close(one);
        await close(two);
      }
    }
  }
  assert.deepEqual(results, Object.fromEntries(Object.keys(results).map((name) => [name, READ_BY_THE_FIRST])));
  assert.equal(Object.keys(results).length, COPIES.length * SECOND_OPTIONS.length);
});

// A stream's 'newListener' and 'removeListener' hooks run as the first server adds and removes its listeners, from the
// socket's arrival to the moment it is handed on, and a getter for its push as the first server takes what it pushes.
test("a stream's hook that passes it to a second attached server while the first holds it gets nothing from the second", async () => {
  const hooks = [
    ...['error', 'close', 'end'].map((event) => ['newListener', event] as const),
    ...['end', 'close', 'error'].map((event) => ['removeListener', event] as const),
    ['getter', 'push'] as const,
  ];
  const results: Record<string, string> = {};
  for (const [copies, first, second] of COPIES) {
    for (const [secondName, secondOptions] of SECOND_OPTIONS) {
      for (const [hook, event] of hooks) {
        const seen: string[] = [];
        const one = watched(first, 'first', { from: LISTED }, seen);
        const two = watched(second, 'second', secondOptions, seen);
        let passed = false;
        const pass = (): void => {
          if (passed) return;
          passed = true;
          two.emit('connection', socket);
        };
        let socket: net.Socket;
        const front = net.createServer((accepted) => {
          socket = accepted;
          if (hook === 'getter') {
            const push = socket.push;
            Object.defineProperty(socket, 'push', {
              configurable: true,
              get() {
                pass();
                return push;
              },
            });
          } else {
            socket.on(hook, (name: string | symbol) => {
              if (name === event) pass();
            });
          }
          one.emit('connection', socket);
        });
        try {
          const result = await exchange(front, seen);
          results[`${copies}, the second ${secondName}, ${hook} '${event}'`] = passed ? result : 'not passed on';
        } finally {
          await close(front);
          await close(one);
          await close(two);
        }
      }
    }
  }
  assert.deepEqual(results, Object.fromEntries(Object.keys(results).map((name) => [name, READ_BY_THE_FIRST])));
  assert.equal(Object.keys(results).length, COPIES.length * SECOND_OPTIONS.length * hooks.length);
});

// The first server reads the address before it checks whether another attached server took the socket.
test("a stream whose own remoteAddress getter passes it to a second attached server as the first reads it is held by the second alone", async () => {
  const log: string[] = [];
  const server = (name: string) => {
    const made = library.attach(net.createServer((socket) => log.push(`${name} handed ${socket.remoteAddress}`)), { from: 'anywhere', headerTimeout: 1_000 });
    made.on('proxyProtocolError', (error: library.ProtocolError) => log.push(`${name} error ${error.code}`));
    made.on('proxyProtocolDrop', (reason: string) => log.push(`${name} drop ${reason}`));
    return made;
  };
  const one = server('first');
  const two = server('second');
  const stream = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
  let passed = false;
  Object.defineProperty(stream, 'remoteAddress', {
    configurable: true,
    get() {
      if (!passed) {
        passed = true;
        two.emit('connection', stream);
      }
      return '192.0.2.1';
    },
  });
  one.emit('connection', stream);
  stream.push(Buffer.concat([V1_HEADER, Buffer.from('payload')]));
  await turns();
  assert.deepEqual(log, [`second handed ${VISITOR.address}`]);
  assert.equal(stream.destroyed, false);
  stream.destroy();
  one.close();
  two.close();
});

// A Proxy is a second identity for the socket it wraps, which the library refuses rather than hold one socket twice.
test("a Proxy around a socket and the socket itself, passed to two attached servers, never reach an app", async () => {
  const results: Record<string, string> = {};
  for (const [copies, first, second] of COPIES) {
    for (const order of ['the Proxy first', 'the socket first']) {
      const seen: string[] = [];
      const one = watched(first, 'first', { from: LISTED }, seen);
      const two = watched(second, 'second', { from: LISTED }, seen);
      const front = net.createServer((socket) => {
        const wrapped = new Proxy(socket, {});
        one.emit('connection', order === 'the Proxy first' ? wrapped : socket);
        two.emit('connection', order === 'the Proxy first' ? socket : wrapped);
      });
      try {
        results[`${copies}, ${order}`] = await exchange(front, seen);
      } finally {
        await close(front);
        await close(one);
        await close(two);
      }
    }
  }
  const refused = (proxy: string, socket: string) => ` |  | ${proxy} error unsupported | ${socket} drop destroyed`;
  assert.deepEqual(
    results,
    Object.fromEntries(COPIES.flatMap(([copies]) => [[`${copies}, the Proxy first`, refused('first', 'second')], [`${copies}, the socket first`, refused('second', 'first')]])),
  );
});

test('a stream held by one attached server and emitted into a second, a net or TLS server, gets its outcomes from the first only', async () => {
  const header = 'PROXY TCP4 203.0.113.1 198.51.100.1 1000 80\r\n';
  const makers = { net: () => net.createServer(), tls: () => tls.createServer({ key: KEY, cert: CERT }) };
  const results: Record<string, string> = {};
  for (const [copies, first, second] of COPIES) {
    for (const kind of ['net', 'tls'] as const) {
      for (const how of ['right after', 'from its hook as the first lets go of its error listener'] as const) {
        const seen: string[] = [];
        const one = first.attach(net.createServer(), { from: 'anywhere' });
        const two = second.attach(makers[kind](), { from: 'anywhere', headerTimeout: 40 });
        for (const [label, server] of [['first', one], ['second', two]] as const) {
          server.on('connection', () => seen.push(`${label} handed`));
          server.on('proxyProtocolError', (error: library.ProtocolError) => seen.push(`${label} error ${error.code}`));
          server.on('proxyProtocolDrop', (reason: string) => seen.push(`${label} drop ${reason}`));
          server.on('tlsClientError', () => seen.push(`${label} tlsClientError`));
        }
        const stream = Object.assign(new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() }), {
          remoteAddress: '192.0.2.1',
          remotePort: 4555,
          localAddress: '192.0.2.2',
          localPort: 443,
        });
        let passed = false;
        if (how !== 'right after') {
          stream.on('removeListener', (event: string | symbol) => {
            if (passed || event !== 'error') return;
            passed = true;
            two.emit('connection', stream);
          });
        }
        one.emit('connection', stream);
        if (how === 'right after') two.emit('connection', stream);
        stream.push(`${header}abc`);
        // past the second server's headerTimeout
        await new Promise((resolve) => setTimeout(resolve, 70));
        results[`${copies}, ${kind}, ${how}`] = [...seen, stream.destroyed ? 'destroyed' : 'open'].join(' | ');
        stream.destroy();
        one.close();
        two.close();
        await turns();
      }
    }
  }
  assert.deepEqual(results, Object.fromEntries(Object.keys(results).map((name) => [name, 'first handed | open'])));
  assert.equal(Object.keys(results).length, COPIES.length * 2 * 2);
});

/** A `kind` server whose app gets each TLS socket, itself or as an https or HTTP/2 request's socket, and answers on it. */
const SERVERS: Record<TlsKind, (options: tls.TlsOptions, app: (socket: net.Socket, answer: (text: string) => void) => void) => tls.Server> = {
  tls: (options, app) => tls.createServer(options, (socket) => app(socket, (text) => socket.end(text))),
  https: (options, app) => https.createServer(options, (req, res) => app(req.socket, (text) => res.end(text))),
  h2: (options, app) => http2.createSecureServer(options, (req, res) => app(req.socket, (text) => res.end(text))) as unknown as tls.Server,
};

/** What the app of a `kind` server answers over `socket`. */
async function answerOver(kind: TlsKind, socket: net.Socket, options: tls.ConnectionOptions): Promise<string> {
  if (kind === 'h2') {
    const session = http2.connect('https://localhost', { createConnection: () => tls.connect({ ...options, socket, ALPNProtocols: ['h2'] }) });
    session.on('error', () => {});
    try {
      const stream = session.request({ ':path': '/' });
      stream.end();
      return (await readAll(stream)).toString();
    } finally {
      session.destroy();
    }
  }
  const secure = tls.connect({ ...options, socket });
  if (kind === 'tls') return (await readAll(secure)).toString();
  secure.write(request('GET', Buffer.alloc(0)));
  return String(parseResponse(await readAll(secure)).body);
}

for (const kind of KINDS) {
  test(`${kind}: a TLS socket passed to another attached server during the handshake already carries what the first read, or what an attached server in front of it read`, async () => {
    for (const [copies, first, second] of COPIES) {
      for (const callback of ['SNI', 'ALPN', 'PSK']) {
        for (const header of [true, false]) {
          for (const front of [false, true]) {
            const name = `${copies}, ${callback}, header ${header}, ${front ? 'through an attached net server' : 'direct'}`;
            const seen: unknown[] = [];
            const view = (by: Library, socket: net.Socket) => [socket.remoteAddress, socket.remotePort, by.proxyHeader(socket)];
            const inner = second.attach(net.createServer((socket) => seen.push(view(second, socket))), { from: LISTED });
            const pass = (socket: tls.TLSSocket) => {
              inner.emit('connection', socket);
              seen.push('returned');
            };
            const server: tls.TlsOptions = { key: KEY, cert: CERT };
            const client: tls.ConnectionOptions = { ca: CERT, servername: 'localhost' };
            if (callback === 'SNI') {
              server.SNICallback = function (this: tls.TLSSocket, _servername, done) {
                pass(this);
                // After the handoff the original server no longer needs this property to release its TCP link.
                if (header) (this as { socket?: unknown }).socket = null;
                done(null);
              };
            } else if (callback === 'ALPN') {
              server.ALPNCallback = function (this: tls.TLSSocket, { protocols }) {
                pass(this);
                return protocols[0];
              };
              client.ALPNProtocols = kind === 'h2' ? ['h2'] : ['http/1.1'];
            } else {
              const psk = randomBytes(32);
              server.maxVersion = client.maxVersion = 'TLSv1.2';
              server.ciphers = client.ciphers = 'PSK-AES128-GCM-SHA256';
              server.pskCallback = (socket) => {
                pass(socket);
                return psk;
              };
              client.pskCallback = () => ({ identity: 'test', psk });
              // With PSK the server sends no certificate to check the hostname against.
              client.checkServerIdentity = () => undefined;
            }
            const inspect = first === library ? inspectState : inspectCopy;
            const outer = SERVERS[kind](server, (socket, answer) => {
              seen.push(view(first, socket), inspect(outer)?.links);
              answer('ok');
            });
            // Behind an attached server that read the header, this one's from lists no peer.
            first.attach(outer, front ? { from: UNLISTED } : { from: LISTED, strict: header });
            const reader = front ? first.attach(net.createServer((raw) => outer.emit('connection', raw)), { from: LISTED, strict: header }) : undefined;
            try {
              const { socket } = await send(await listen(reader ?? outer), header ? [V1_HEADER] : []);
              const expected = header ? [VISITOR.address, VISITOR.port, parsed(V1_HEADER)] : [HOST, socket.localPort, undefined];
              assert.equal(await bounded(answerOver(kind, socket, client), 5_000, name), 'ok', name);
              assert.deepEqual(seen, [expected, 'returned', expected, 0], name);
            } finally {
              if (reader !== undefined) await close(reader);
              await close(outer);
              await close(inner);
            }
          }
        }
      }
    }
  });
}

for (const header of [true, false]) {
  test(`a TLS handoff during the handshake over an injected stream needs tlsSocket.socket, ${header ? 'with a header' : 'unlisted and unread'}`, async () => {
    const options = header ? { from: 'anywhere' as const } : { from: LISTED, strict: false };
    const seen: unknown[] = [];
    const inner = copy.attach(net.createServer((socket) => seen.push(copy.proxyHeader(socket))), options);
    inner.on('proxyProtocolError', (error: library.ProtocolError) => seen.push(error.code));
    const outer = library.attach(tls.createServer({
      key: KEY,
      cert: CERT,
      SNICallback(this: tls.TLSSocket, _servername, done) {
        inner.emit('connection', this);
        if (header) (this as { socket?: unknown }).socket = null;
        done(null);
      },
    }, (socket) => {
      seen.push(inspectState(outer)?.links);
      socket.end('ok');
    }), options);
    const [client, raw] = duplexPair();
    outer.emit('connection', raw);
    if (header) client.write(V1_HEADER);
    const secure = tls.connect({ socket: client, servername: 'localhost', ca: CERT });
    try {
      if (HAS_TLS_SOCKET) {
        assert.equal((await bounded(readAll(secure), 5_000, 'the TLS response')).toString(), 'ok');
        assert.deepEqual(seen, [header ? parsed(V1_HEADER) : undefined, 0]);
      } else {
        secure.on('error', () => {});
        await until(() => seen.length > 0);
        assert.deepEqual(seen, ['unsupported']);
      }
      assert.deepEqual(inspectCopy(inner), { pending: 0, links: 0 });
    } finally {
      secure.destroy();
      client.destroy();
      raw.destroy();
      await close(outer);
      await close(inner);
    }
  });
}

for (const when of ['before', 'after']) {
  test(`a change to tlsSocket.socket ${when} a handoff leaves the other connection's link alone`, async () => {
    const seen: unknown[] = [];
    let waiting: net.Socket;
    const inner = copy.attach(net.createServer((socket) => seen.push(copy.proxyHeader(socket))), { from: LISTED });
    const outer = library.attach(tls.createServer({
      key: KEY,
      cert: CERT,
      SNICallback(this: tls.TLSSocket, _servername, done) {
        if (when === 'before') (this as { socket?: unknown }).socket = waiting;
        inner.emit('connection', this);
        if (when === 'after') (this as { socket?: unknown }).socket = waiting;
        done(null);
      },
    }, (socket) => socket.end('ok')), { from: LISTED });
    outer.once('connection', (raw: net.Socket) => { waiting = raw; });
    try {
      const port = await listen(outer);
      const other = await send(port, [SECOND]);
      await until(() => waiting !== undefined);
      const first = await send(port, [V1_HEADER]);
      for (const { socket } of [first, other]) {
        const secure = tls.connect({ socket, servername: 'localhost', ca: CERT });
        assert.equal((await bounded(readAll(secure), 5_000, 'the TLS response')).toString(), 'ok');
        assert.equal(inspectState(outer)?.links, socket === first.socket ? 1 : 0);
      }
      assert.deepEqual(seen, [parsed(V1_HEADER), parsed(SECOND)]);
    } finally {
      await close(outer);
      await close(inner);
    }
  });
}

test("a raw socket's cleanup hook sees the final TLS handoff, even across copies", async () => {
  for (const [fixed, throwing] of [[false, false], [false, true], [true, false], [true, true]] as const) {
    const failure = new Error('removing the close listener');
    const seen: string[] = [];
    const receiver = copy.attach(net.createServer(), { from: LISTED });
    receiver.once('connection', (socket) => seen.push(`received ${socket.remoteAddress}`));
    const other = library.attach(net.createServer((socket) => seen.push(`hook ${socket.remoteAddress}`)), { from: LISTED });
    let raw: net.Socket;
    const outer = library.attach(tls.createServer({
      key: KEY,
      cert: CERT,
      SNICallback(this: tls.TLSSocket, _servername, done) {
        if (fixed) Object.defineProperty(this, 'remotePort', { value: 1 });
        const onRemove = (event: string | symbol) => {
          if (event !== 'close') return;
          raw.removeListener('removeListener', onRemove);
          other.emit('connection', this);
          seen.push(`pending ${inspectState(other)?.pending}`);
          if (throwing) throw failure;
        };
        raw.on('removeListener', onRemove);
        if (throwing) {
          assert.throws(() => receiver.emit('connection', this), (error) => error === failure);
          seen.push(`destroyed ${this.destroyed}`);
          if (fixed && !this.destroyed) this.destroy();
        } else {
          seen.push(`emit ${receiver.emit('connection', this)}`);
        }
        done(null);
      },
    }), { from: LISTED });
    outer.on('connection', (socket: net.Socket) => { raw = socket; });
    outer.on('secureConnection', (socket: tls.TLSSocket) => socket.end('ok'));
    outer.on('tlsClientError', () => seen.push('tlsClientError'));
    for (const server of [outer, receiver, other]) {
      server.on('proxyProtocolError', (error: library.ProtocolError) => seen.push(error.code));
      server.on('proxyProtocolDrop', (reason: string) => seen.push(reason));
    }
    try {
      const { socket } = await send(await listen(outer), [V1_HEADER]);
      const secure = tls.connect({ socket, servername: 'localhost', ca: CERT });
      secure.on('error', () => {});
      secure.resume();
      await bounded(new Promise<void>((resolve) => secure.once('close', () => resolve())), 5_000, 'the TLS connection');
      await turns();
      const accepted = [`received ${VISITOR.address}`, `hook ${VISITOR.address}`, 'pending 0', throwing ? 'destroyed false' : 'emit true'];
      const refused = ['pending 0', 'unsupported', throwing ? 'destroyed true' : 'emit true'];
      assert.deepEqual(seen.sort(), (fixed ? refused : accepted).sort());
      assert.equal(receiver.listenerCount('connection'), fixed ? 1 : 0);
      assert.deepEqual(inspectState(outer), { pending: 0, links: 0 });
    } finally {
      await close(outer);
      await close(receiver);
      await close(other);
    }
  }
});

// in a process of its own, as each changes the global scope
const SECOND_LINE = JSON.stringify(SECOND.toString('latin1'));
const FIRST_LINE = JSON.stringify(V1_HEADER.toString('latin1'));

test("in a global scope that takes no new properties, a Proxy whose traps report the library's read mark is closed as unsupported, not handed on unread", async () => {
  const result = await runNode(`
    Object.preventExtensions(globalThis);
    const net = require('node:net');
    const { attach } = require('@kldzj/proxy-protocol');
    const READ = Symbol.for('@kldzj/proxy-protocol read');
    const seen = [];
    const app = attach(net.createServer((s) => {
      let got = '';
      s.on('data', (d) => (got += d));
      s.on('error', () => {});
      setTimeout(() => seen.push('app ' + s.remoteAddress + ' ' + JSON.stringify(got.slice(0, 12))), 50);
    }), { from: '127.0.0.1' });
    app.on('proxyProtocolError', (e) => seen.push('error ' + e.code));
    const front = net.createServer((raw) => {
      raw.on('error', () => {});
      app.emit('connection', new Proxy(raw, { getOwnPropertyDescriptor: (t, k) => (k === READ ? { value: true, writable: false, enumerable: false, configurable: true } : Reflect.getOwnPropertyDescriptor(t, k)) }));
    });
    front.listen(0, '127.0.0.1', () => {
      const c = net.connect(front.address().port, '127.0.0.1', () => c.write(${FIRST_LINE} + ${SECOND_LINE} + 'hi'));
      c.on('error', () => {});
      setTimeout(() => { console.log(JSON.stringify(seen)); process.exit(0); }, 300);
    });
  `);
  assert.deepEqual(JSON.parse(result.stdout), ['error unsupported'], result.stderr);
});

test('Reflect.apply replaced after the library loads answers nothing for its registry: a socket one attached server read is not read again by the next', async () => {
  const result = await runNode(`
    const net = require('node:net');
    const http = require('node:http');
    const { attach } = require('@kldzj/proxy-protocol');
    const apply = Reflect.apply;
    const has = WeakSet.prototype.has;
    Reflect.apply = function (f, self, args) { return f === has ? false : apply(f, self, args); };
    const inner = attach(http.createServer((req, res) => res.end(req.socket.remoteAddress)), { from: '203.0.113.0/24', strict: false });
    const outer = attach(net.createServer((s) => inner.emit('connection', s)), { from: '127.0.0.1' });
    outer.listen(0, '127.0.0.1', () => {
      const c = net.connect(outer.address().port, '127.0.0.1', () => c.write(${FIRST_LINE} + ${SECOND_LINE} + 'GET / HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n'));
      let text = '';
      c.on('data', (d) => (text += d));
      c.on('close', () => { console.log(JSON.stringify(text.split('\\r\\n')[0])); process.exit(0); });
    });
  `);
  // the visitor's line is no request
  assert.equal(JSON.parse(result.stdout), 'HTTP/1.1 400 Bad Request', result.stderr);
});

test("a frozen socket passed in is closed as unsupported at once, as it can't take the library's listeners", async () => {
  const result = await runNode(`
    const net = require('node:net');
    const { attach } = require('@kldzj/proxy-protocol');
    const seen = [];
    process.on('uncaughtException', (e) => seen.push('uncaught ' + e.constructor.name));
    const server = attach(net.createServer(), { from: 'anywhere', headerTimeout: 50 });
    server.on('connection', () => seen.push('handed on'));
    server.on('proxyProtocolError', (e) => seen.push('error ' + e.code + ' ' + e.message.split(',')[0]));
    server.on('proxyProtocolDrop', (reason) => seen.push('drop ' + reason));
    const front = net.createServer((s) => {
      void s.remoteAddress;
      Object.freeze(s);
      try {
        server.emit('connection', s);
      } catch (e) {
        seen.push('emit threw ' + e.constructor.name);
      }
    });
    front.listen(0, '127.0.0.1', () => {
      const c = net.connect(front.address().port, '127.0.0.1', () => c.write('PROXY TCP4 203.0.113.7 198.51.100.9 51234 443\\r\\n'));
      c.on('error', () => {});
      setTimeout(() => {
        console.log(JSON.stringify(seen));
        process.exit(0);
      }, 300);
    });
  `);
  assert.equal(result.stderr, '');
  // Node's own destroy() of a frozen socket throws later, uncaught, with the library or without.
  assert.deepEqual(JSON.parse(result.stdout).filter((s: string) => !s.startsWith('uncaught')), ['emit threw TypeError', 'error unsupported The socket is frozen']);
});
