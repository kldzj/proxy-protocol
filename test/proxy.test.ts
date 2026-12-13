import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { test } from 'node:test';
import tls from 'node:tls';
import { attach, inspectState } from '../src/attach';
import { proxy } from '../src/proxy';
import { proxyHeader } from '../src/socket';
import { CERT, KEY } from './tls-helpers';
import { close, LISTED, listen, runNode, send, serverRead, until, V1_HEADER, VISITOR } from './helpers';

const options = { from: LISTED };
const attached = (server: net.Server): boolean => inspectState(server) !== undefined;

test('proxy(http).createServer reads the header', async () => {
  const seen: { address?: string; header: boolean }[] = [];
  const server = proxy(http, options).createServer((req, res) => {
    seen.push({ address: req.socket.remoteAddress, header: proxyHeader(req.socket) !== undefined });
    res.end('ok');
  });
  const port = await listen(server);
  try {
    const client = await send(port, [V1_HEADER, 'GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'], { waitForServerRead: false });
    await client.closed;
    assert.deepEqual(seen, [{ address: VISITOR.address, header: true }]);
  } finally {
    await close(server, port);
  }
});

test('proxy(net).createServer passes its arguments on and attaches', async () => {
  const server = proxy(net, options).createServer({ allowHalfOpen: true }, () => {});
  assert.ok(attached(server));
  assert.equal(server.listenerCount('connection'), 1);
});

test('proxy wraps https, tls and http2, each creator', () => {
  const secure = { key: KEY, cert: CERT };
  const servers: net.Server[] = [
    proxy(https, options).createServer(secure),
    proxy(tls, options).createServer(secure),
    proxy(http2, options).createServer(),
    proxy(http2, options).createSecureServer(secure),
  ];
  for (const server of servers) assert.ok(attached(server), server.constructor.name);
  assert.ok(servers[1] instanceof tls.Server);
});

test('servers from one wrapped module keep their own state', async () => {
  const wrapped = proxy(net, options);
  const a = wrapped.createServer();
  const b = wrapped.createServer();
  const open: net.Socket[] = [];
  b.on('connection', (socket) => open.push(socket));
  await listen(a);
  const portB = await listen(b);
  try {
    const client = await send(portB, [V1_HEADER, 'x']);
    await serverRead(client.socket, V1_HEADER.length + 1);
    await new Promise<void>((resolve) => a.close(() => resolve()));
    assert.equal(client.socket.destroyed, false);
    assert.equal(open[0]?.destroyed, false);
    await until(() => open[0]?.remoteAddress === VISITOR.address);
  } finally {
    await close(b, portB);
  }
});

test('the wrapper is a copy, and other properties stay', () => {
  const wrapped = proxy(http, options);
  assert.notEqual(wrapped, http);
  assert.equal(wrapped.STATUS_CODES, http.STATUS_CODES);
  assert.equal(typeof http.createServer, 'function');
  assert.notEqual(wrapped.createServer, http.createServer);
  assert.notEqual(proxy(http, options).createServer(), proxy(http, options).createServer());
});

test("the copy has the module's properties as they are, getters included, without running them", () => {
  for (const module of [http, https, http2, net, tls] as Record<string, unknown>[]) {
    const wrapped = proxy(module, options);
    const own = Object.getOwnPropertyDescriptors(module);
    const copied = Object.getOwnPropertyDescriptors(wrapped);
    for (const name of ['createServer', 'createSecureServer']) {
      if (own[name] === undefined) continue;
      assert.equal(copied[name]!.enumerable, own[name]!.enumerable, name);
      delete own[name];
      delete copied[name];
    }
    assert.deepEqual(copied, own);
  }
});

// http's lazy getters load undici, which puts a symbol on the global scope.
test('proxy(http) works in a global scope that takes no new properties', async () => {
  const result = await runNode(`
    Object.preventExtensions(globalThis);
    const http = require('node:http');
    const { proxy } = require('@kldzj/proxy-protocol');
    const wrapped = proxy(http, { from: 'anywhere' });
    const server = wrapped.createServer();
    console.log(JSON.stringify([typeof wrapped.createServer, server instanceof http.Server, Object.isExtensible(globalThis)]));
  `);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), ['function', true, false]);
});

test('options are checked once, when proxy is called', () => {
  assert.throws(() => proxy(http, {} as never), (error: Error) => error instanceof TypeError && error.message.startsWith('proxy(module, options) needs ') && error.message.includes('from'));
  const message = (call: () => unknown): string => {
    try {
      call();
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('did not throw');
  };
  const bad = { from: 'nope' };
  assert.equal(message(() => proxy(http, bad)).replace(/^proxy\(module, /, 'attach(server, '), message(() => attach(http.createServer(), bad)));
});

test('options changed after proxy was called do not reach later servers', () => {
  const mutable = { from: [LISTED] as string[] };
  const wrapped = proxy(net, mutable);
  mutable.from.push('not an address');
  assert.doesNotThrow(() => wrapped.createServer());
});

test('proxy refuses a server and says to use attach', () => {
  assert.throws(
    () => proxy(http.createServer() as never, options),
    (error: Error) => error instanceof TypeError && error.message.includes('attach('),
  );
});

test('proxy refuses an object with no createServer or createSecureServer', () => {
  assert.throws(() => proxy({}, options), { name: 'TypeError', message: /createServer/ });
  assert.throws(() => proxy(null as never, options), TypeError);
  assert.throws(() => proxy(42 as never, options), TypeError);
});

const fromProxy = (pattern: RegExp) => (error: Error) =>
  error instanceof TypeError && error.message.startsWith('proxy(module, options) ') && !error.message.includes('attach(') && pattern.test(error.message);

test('proxy refuses a server created with pauseOnConnect, naming proxy and createServer', () => {
  assert.throws(() => proxy(net, options).createServer({ pauseOnConnect: true }), fromProxy(/first bytes.*Call createServer\(\) without pauseOnConnect/));
  assert.throws(() => proxy(tls, options).createServer({ pauseOnConnect: true }), fromProxy(/Call createServer\(\) without pauseOnConnect/));
});

test('proxy refuses a server that is already attached, as when a module is wrapped twice or a creator returns one server twice', () => {
  const twice = /createServer\(\) that a proxy\(\) copy already attached, return a new server from each call and wrap the module once$/;
  assert.throws(() => proxy(proxy(net, options), options).createServer(), fromProxy(twice));
  let cached: net.Server | undefined;
  const copy = proxy({ createServer: () => (cached ??= net.createServer()) }, options);
  copy.createServer();
  assert.throws(() => copy.createServer(), fromProxy(twice));
  const server = attach(http.createServer(), options);
  assert.throws(
    () => proxy({ createSecureServer: () => server }, options).createSecureServer(),
    fromProxy(/createSecureServer\(\) that is already attached, attach the server or wrap its module, not both$/),
  );
});

test('attach refuses a server a proxy() copy created, naming the copy rather than an earlier attach call', () => {
  const secure = { key: KEY, cert: CERT };
  const created: [string, net.Server][] = [
    ['createServer', proxy(net, options).createServer()],
    ['createSecureServer', proxy(http2, options).createSecureServer(secure)],
  ];
  for (const [creator, server] of created) {
    assert.throws(
      () => attach(server, options),
      (e: Error) =>
        e instanceof TypeError &&
        e.message === `attach(server, options) got a server that a proxy() copy's ${creator}() already attached, leave out this attach() call`,
    );
  }
});

test('proxy refuses a creator that returns no server, naming the creator', () => {
  assert.throws(() => proxy({ createServer: () => ({}) as net.Server }, options).createServer(), fromProxy(/createServer\(\) to return a net, tls, http, https or http2 server, got a plain object$/));
  assert.throws(() => proxy({ createSecureServer: () => http as never }, options).createSecureServer(), fromProxy(/createSecureServer\(\) to return .* server, got /));
});

test('a module with only createSecureServer is wrapped', () => {
  const secure = { createSecureServer: (): net.Server => net.createServer() };
  const wrapped = proxy(secure, options);
  assert.ok(attached(wrapped.createSecureServer()));
});

// A getter could answer one way for the check and another for the copy, or hand the copy a creator that isn't wrapped.
test('the copy reads each creator once, and keeps what it read as a property of its own', () => {
  const reads = { createServer: 0, createSecureServer: 0 };
  const module = {
    get createServer() {
      return ++reads.createServer === 1 ? undefined : () => net.createServer();
    },
    get createSecureServer() {
      return ++reads.createSecureServer === 1 ? (): net.Server => net.createServer() : undefined;
    },
  };
  const wrapped = proxy(module, options) as { createServer?: () => net.Server; createSecureServer?: () => net.Server };
  assert.deepEqual(reads, { createServer: 1, createSecureServer: 1 });
  for (const name of ['createServer', 'createSecureServer'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(wrapped, name)!;
    assert.ok('value' in descriptor, name);
    assert.equal(descriptor.enumerable, true, name);
  }
  assert.equal(wrapped.createServer, undefined);
  assert.ok(attached(wrapped.createSecureServer!()));
  assert.deepEqual(reads, { createServer: 1, createSecureServer: 1 });
});

test('the creator runs with the module as this', () => {
  let seen: unknown;
  const module = {
    createServer(this: unknown): net.Server {
      seen = this;
      return net.createServer();
    },
  };
  const wrapped = proxy(module, options);
  wrapped.createServer.call({ other: true });
  assert.equal(seen, module);
});

test('createServer(options) with no listener gives an attached server that takes a request listener later', async () => {
  const server = proxy(http, options).createServer({ keepAlive: false });
  assert.ok(attached(server));
  let address: string | undefined;
  server.on('request', (req, res) => {
    address = req.socket.remoteAddress;
    res.end('ok');
  });
  const port = await listen(server);
  try {
    const client = await send(port, [V1_HEADER, 'GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'], { waitForServerRead: false });
    await client.closed;
    assert.equal(address, VISITOR.address);
  } finally {
    await close(server, port);
  }
});
