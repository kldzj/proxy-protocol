import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import tls from 'node:tls';
import { attach, inspectState } from '../src/attach';
import type { Options } from '../src/options';
import { proxyHeader } from '../src/socket';
import { v1, v2 } from './encode';
import {
  bounded,
  bytewise,
  close,
  collectWarnings,
  connectionCount,
  HOST,
  LISTED,
  listen,
  parseResponse,
  readAll,
  runNode,
  send,
  socketPath,
  UNLISTED,
  until,
  V1_HEADER,
  V2_HEADER,
  VISITOR,
  VISITOR6,
  watchUncaught,
  whenBufferedWithEnd,
} from './helpers';
import {
  CERT,
  type ClientErrorRecord,
  CODES,
  EMPTY,
  connectPath,
  exchange,
  type Failure,
  fail,
  GET,
  HANG_UPS,
  HAS_TLS_SOCKET,
  HEADERS,
  KEY,
  KINDS,
  OPENSSL,
  type TlsKind,
  parsed,
  sawVisitor,
  secureExchange,
  serveTls,
  settled,
  visitorAt,
  WHERE,
  warnedOnceBeforeTlsSocket,
} from './tls-helpers';

for (const kind of KINDS) {
  for (const { name, header, visitor } of HEADERS) {
    const expected = parsed(header);

    test(`${kind}: a ${name} header and the ClientHello in one chunk`, async () => {
      const s = await serveTls(kind, { from: LISTED });
      try {
        assert.deepEqual(await exchange(s, [], header), { remoteAddress: visitor.address, remotePort: visitor.port });
        sawVisitor(s, 0, visitor, expected, 'one chunk');
      } finally {
        await s.close();
      }
    });

    test(`${kind}: a ${name} header split at every byte boundary, then the ClientHello`, async () => {
      const s = await serveTls(kind, { from: LISTED });
      try {
        for (let i = 1; i <= header.length; i++) {
          const from = s.seen.length;
          const answer = await exchange(s, [header.subarray(0, i)], header.subarray(i));
          assert.deepEqual(answer, { remoteAddress: visitor.address, remotePort: visitor.port }, `split at ${i}`);
          sawVisitor(s, from, visitor, expected, `split at ${i}`);
        }
      } finally {
        await s.close();
      }
    });

    test(`${kind}: a ${name} header one byte at a time, then the ClientHello`, async () => {
      const s = await serveTls(kind, { from: LISTED });
      try {
        assert.deepEqual(await exchange(s, bytewise(header)), { remoteAddress: visitor.address, remotePort: visitor.port });
        sawVisitor(s, 0, visitor, expected, 'one byte at a time');
      } finally {
        await s.close();
      }
    });
  }

  test(`${kind}: listeners on 127.0.0.1, ::1 and dual-stack :: link each TLS socket to its header`, async (t) => {
    const LISTENERS = [
      { listen: '127.0.0.1', connect: '127.0.0.1' },
      { listen: '::1', connect: '::1' },
      { listen: '::', connect: '127.0.0.1' },
    ];
    for (const { listen: host, connect } of LISTENERS) {
      await t.test(`listening on ${host}, a client on ${connect}`, async () => {
        const s = await serveTls(kind, { from: [LISTED, '::1'] }, { host });
        try {
          for (const { header, visitor } of HEADERS) {
            const from = s.seen.length;
            assert.deepEqual(await exchange(s, [], header, connect), { remoteAddress: visitor.address, remotePort: visitor.port });
            sawVisitor(s, from, visitor, parsed(header), `${host}, ${connect}`);
          }
          await settled(s);
          assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
        } finally {
          await s.close();
        }
      });
    }
  });

  test(`${kind}: with overrideRemote off, the TLS socket keeps the proxy's address and gets the visitor's as clientAddress`, async () => {
    const s = await serveTls(kind, { from: LISTED, overrideRemote: false });
    try {
      const answer = await exchange(s, [], V1_HEADER);
      assert.equal(answer.remoteAddress, HOST);
      assert.equal(s.seen.length, WHERE[kind].length);
      for (const view of s.seen) {
        assert.deepEqual([view.remoteAddress, view.remotePort], [HOST, answer.remotePort], view.where);
        assert.deepEqual([view.clientAddress, view.clientPort, view.proxyAddress, view.proxyPort], [VISITOR.address, VISITOR.port, '198.51.100.9', 443], view.where);
        assert.deepEqual(view.header, parsed(V1_HEADER), view.where);
        assert.equal(view.links, 0, view.where);
      }
    } finally {
      await s.close();
    }
  });

  test(`${kind}: strict off without a header, and an unlisted peer, keep the real address with nothing linked`, async (t) => {
    const CASES: { name: string; options: Options }[] = [
      { name: 'strict off, no header', options: { from: LISTED, strict: false } },
      { name: 'an unlisted peer', options: { from: UNLISTED, strict: false } },
    ];
    for (const { name, options } of CASES) {
      await t.test(name, async () => {
        const s = await serveTls(kind, options);
        // keylog runs the hook several times per handshake
        const keylogs: { remoteAddress: string | undefined; header: unknown }[] = [];
        s.server.on('keylog', (_line: Buffer, socket: tls.TLSSocket) => keylogs.push({ remoteAddress: socket.remoteAddress, header: proxyHeader(socket) }));
        try {
          for (let i = 0; i < 2; i++) {
            const client = await send(s.port, []);
            const answer = await bounded(secureExchange(s, client.socket), 10_000, `the ${kind} exchange`);
            assert.deepEqual(answer, { remoteAddress: HOST, remotePort: client.socket.localPort });
            client.socket.destroy();
          }
          assert.equal(s.seen.length, 2 * WHERE[kind].length);
          for (const view of s.seen) {
            assert.deepEqual([view.remoteAddress, view.clientAddress, view.proxyAddress, view.header, view.links], [HOST, undefined, undefined, undefined, 0], view.where);
          }
          assert.ok(keylogs.length > 0);
          assert.ok(keylogs.every((keylog) => keylog.remoteAddress === HOST && keylog.header === undefined));
          await settled(s);
          assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
        } finally {
          await s.close();
        }
      });
    }
  });

  test(`${kind}: with a 'keylog' listener, the keylog's socket and the app's show the visitor`, async () => {
    const s = await serveTls(kind, { from: LISTED });
    const keylogs: (string | undefined)[] = [];
    s.server.on('keylog', (_line: Buffer, socket: tls.TLSSocket) => keylogs.push(socket.remoteAddress));
    try {
      assert.deepEqual(await exchange(s, [], V1_HEADER), { remoteAddress: VISITOR.address, remotePort: VISITOR.port });
      sawVisitor(s, 0, VISITOR, parsed(V1_HEADER), 'with keylog');
      assert.ok(keylogs.length > 0);
      assert.deepEqual(new Set(keylogs), new Set([VISITOR.address]));
    } finally {
      await s.close();
    }
  });

  // An SNICallback runs before the TLS socket gets the visitor's address, and may fix one of its properties.
  test(`${kind}: a TLS socket that can't take the visitor's address is closed as unsupported with the peer's address, and the app never sees it`, async () => {
    const uncaught = watchUncaught();
    try {
      for (const keylog of [false, true]) {
        const s = await serveTls(kind, { from: LISTED }, {
          secure: {
            SNICallback(this: unknown, _servername: string, done: (error: Error | null) => void) {
              Object.defineProperty(this, 'clientPort', { value: 7, configurable: false });
              done(null);
            },
          },
        });
        const errors: string[] = [];
        s.server.on('proxyProtocolError', (error: { code: string }, socket: net.Socket) =>
          errors.push(`${error.code} ${socket instanceof tls.TLSSocket ? 'TLS socket' : 'other'} at ${socket.remoteAddress}, ${socket.clientAddress}`),
        );
        const keylogs: unknown[] = [];
        if (keylog) s.server.on('keylog', (_line: Buffer, socket: tls.TLSSocket) => keylogs.push(socket.remoteAddress));
        try {
          const outcome = await exchange(s, [], V1_HEADER).then(
            () => 'served',
            () => 'failed',
          );
          await until(() => errors.length > 0);
          assert.deepEqual([outcome, errors, s.seen, keylogs, s.clientErrors], ['failed', [`unsupported TLS socket at ${HOST}, undefined`], [], [], []], `keylog ${keylog}`);
        } finally {
          await s.close();
        }
        assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 }, `keylog ${keylog}`);
      }
      assert.deepEqual(uncaught.list, []);
    } finally {
      uncaught.stop();
    }
  });

  // Node's address getters cache what they read on the socket, and throw on one sealed before then.
  test(`${kind}: a TLS socket an SNICallback sealed or made non-extensible is closed as unsupported, saying the handshake did it, and nothing throws`, async () => {
    const uncaught = watchUncaught();
    try {
      // Even if there are no visitor addresses to copy, Node's own getters must still work.
      for (const [how, header, early] of [
        ['seal', V1_HEADER, false],
        ['preventExtensions', V1_HEADER, false],
        ['seal', v1('UNKNOWN'), false],
        ['seal', v1('UNKNOWN'), true],
        ['preventExtensions', v2({ command: 'local' }), false],
        ['seal', EMPTY, false],
        ['preventExtensions', EMPTY, true],
      ] as const) {
        const errors: string[] = [];
        const receiver = attach(net.createServer(() => errors.push('handed on')), { from: LISTED });
        const s = await serveTls(kind, { from: LISTED, strict: header.length > 0 }, {
          secure: {
            SNICallback(this: object, _servername: string, done: (error: Error | null) => void) {
              Object[how](this);
              if (early) receiver.emit('connection', this);
              done(null);
            },
          },
        });
        const messages: string[] = [];
        for (const server of [s.server, receiver]) {
          server.on('proxyProtocolError', (error: { code: string; message: string }, socket: net.Socket) => {
            errors.push(`${server === receiver ? 'receiver' : 'server'} ${error.code} ${socket instanceof tls.TLSSocket ? 'TLS socket' : 'other'}`);
            messages.push(error.message);
          });
        }
        try {
          const outcome = await exchange(s, [], header).then(
            () => 'served',
            () => 'failed',
          );
          await until(() => errors.length > 0);
          await settled(s);
          const expected = `${early ? 'receiver' : 'server'} unsupported TLS socket`;
          assert.deepEqual([outcome, errors, s.seen, s.clientErrors], ['failed', [expected], [], []], how);
          // The callback sealed the TLS socket, so the message names the handshake.
          assert.match(messages[0]!, /during its handshake/, how);
          assert.doesNotMatch(messages[0]!, /Pass the socket in/, how);
          // Check before closing either server, as shutdown would sweep any abandoned link.
          assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 }, how);
          assert.deepEqual(inspectState(receiver), { pending: 0, links: 0 }, how);
        } finally {
          await s.close();
          receiver.close();
        }
      }
      assert.deepEqual(uncaught.list, []);
    } finally {
      uncaught.stop();
    }
  });

  test(`${kind}: the library's 'close' listener on the TCP socket goes once the server emits the TLS socket over it, code passes that TLS socket on during the handshake, or the TCP socket closes`, async () => {
    // Found by its function's name, so Node's own 'close' listeners don't count.
    const ours = (raw: net.Socket) => raw.listeners('close').filter((listener) => listener.name === 'unlink').length;
    const expected = {
      secureConnection: ['connection 1', 'secureConnection 0', 'close 0'],
      keylog: ['connection 1', 'keylog 0', 'close 0'],
      SNICallback: ['connection 1', 'before 1', 'after 0', 'close 0'],
      close: ['connection 1', 'close 0'],
    };
    for (const when of Object.keys(expected) as (keyof typeof expected)[]) {
      const counts: string[] = [];
      let raw: net.Socket | undefined;
      const receiver = attach(net.createServer(), { from: LISTED });
      const secure =
        when === 'SNICallback'
          ? {
              SNICallback(this: object, _servername: string, done: (error: Error | null) => void) {
                counts.push(`before ${ours(raw!)}`);
                receiver.emit('connection', this);
                counts.push(`after ${ours(raw!)}`);
                done(null);
              },
            }
          : {};
      const s = await serveTls(kind, { from: LISTED }, { secure });
      s.server.on('connection', (socket: net.Socket) => {
        raw = socket;
        counts.push(`connection ${ours(socket)}`);
        socket.once('close', () => counts.push(`close ${ours(socket)}`));
      });
      if (when === 'secureConnection') s.server.on('secureConnection', () => counts.push(`secureConnection ${ours(raw!)}`));
      if (when === 'keylog') s.server.once('keylog', () => counts.push(`keylog ${ours(raw!)}`));
      try {
        if (when === 'close') {
          const client = await send(s.port, [V1_HEADER]);
          await until(() => raw !== undefined);
          client.socket.destroy();
        } else {
          await exchange(s, [], V1_HEADER).catch(() => undefined);
        }
        await until(() => counts.some((count) => count.startsWith('close')));
        assert.deepEqual(counts, expected[when], when);
      } finally {
        await s.close();
        receiver.close();
      }
    }
  });

  // Before Node.js 26.14 a TLS socket is linked by its 4-tuple, which an SNICallback may give properties of its own.
  test(
    `${kind}: a TLS socket whose remoteAddress or remotePort an SNICallback fixed is still linked and closed as unsupported, and one left alone or with a property that can be redefined gets the visitor's address`,
    { skip: HAS_TLS_SOCKET ? 'tlsSocket.socket links it from Node.js 26.14' : false },
    async () => {
      const served = `served ${VISITOR.address}:${VISITOR.port}, no errors`;
      const rows: [string, PropertyDescriptor & { name?: string }, string][] = [
        ['left alone', {}, served],
        ['remoteAddress fixed', { name: 'remoteAddress', value: '192.0.2.99', configurable: false }, 'failed, unsupported TLS socket at 192.0.2.99'],
        ['remotePort fixed', { name: 'remotePort', value: 7, configurable: false }, `failed, unsupported TLS socket at ${HOST}`],
        ['remoteAddress that can be redefined', { name: 'remoteAddress', value: '192.0.2.99', configurable: true }, served],
        ['remotePort that can be redefined', { name: 'remotePort', value: 7, configurable: true }, served],
      ];
      const results: Record<string, string> = {};
      for (const [row, { name, ...descriptor }] of rows) {
        const s = await serveTls(kind, { from: LISTED }, {
          secure: {
            SNICallback(this: object, _servername: string, done: (error: Error | null) => void) {
              if (name !== undefined) Object.defineProperty(this, name, descriptor);
              done(null);
            },
          },
        });
        const errors: string[] = [];
        s.server.on('proxyProtocolError', (error: { code: string }, socket: net.Socket) => errors.push(`${error.code} ${socket instanceof tls.TLSSocket ? 'TLS socket' : 'other'} at ${socket.remoteAddress}`));
        try {
          const outcome = await exchange(s, [], V1_HEADER).then(
            (answer) => `served ${answer.remoteAddress}:${answer.remotePort}`,
            () => 'failed',
          );
          if (outcome === 'failed') await until(() => errors.length > 0);
          results[row] = [outcome, ...(errors.length > 0 ? errors : ['no errors'])].join(', ');
          if (outcome === 'failed') assert.deepEqual(s.seen, [], row);
        } finally {
          await s.close();
        }
        assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 }, row);
      }
      assert.deepEqual(results, Object.fromEntries(rows.map(([row, , expected]) => [row, expected])));
    },
  );

  test(`${kind}: 200 concurrent connections with different headers each see their own, with 60 failing handshakes among them, and nothing stays linked`, async (t) => {
    const GOOD = 200;
    const FAILING = 60;
    const FAILURES: Failure[] = ['http', 'unsupported', 'fin-before', 'fin-during', 'rst-during', 'rst-after'];
    const s = await serveTls(kind, { from: LISTED }, { secure: { minVersion: 'TLSv1.3' } });
    // Set after attach, so it runs before the library's hook and reads what Node reports before anything is copied.
    const real = new Map<tls.TLSSocket, { port: number | undefined; parent: unknown }>();
    const hooked = s.server.emit;
    s.server.emit = function (this: tls.Server, event: string | symbol, ...args: unknown[]): boolean {
      if (event === 'tlsClientError') {
        const tlsSocket = args[1] as tls.TLSSocket;
        real.set(tlsSocket, { port: tlsSocket.remotePort, parent: (tlsSocket as { socket?: unknown }).socket });
      }
      return Reflect.apply(hooked, this, [event, ...args]);
    } as typeof s.server.emit;
    const errors: (ClientErrorRecord & { real: { port: number | undefined; parent: unknown } | undefined })[] = [];
    s.server.prependListener('tlsClientError', (error: NodeJS.ErrnoException, tlsSocket: tls.TLSSocket) => {
      const { remoteAddress, remotePort } = tlsSocket;
      errors.push({ code: error.code, remoteAddress, remotePort, header: proxyHeader(tlsSocket), real: real.get(tlsSocket) });
    });
    const uncaught = watchUncaught();
    try {
      const good = Array.from({ length: GOOD }, (_, i) => visitorAt(i + 1));
      const failing = Array.from({ length: FAILING }, (_, i) => ({ how: FAILURES[i % FAILURES.length]!, ...visitorAt(1_001 + i) }));
      const clients = await Promise.all(good.map(({ header }) => send(s.port, [header])));
      // every raw socket is handed on and linked before the first handshake starts
      await until(() => inspectState(s.server)?.links === GOOD && inspectState(s.server)?.pending === 0, 15_000);
      const start = performance.now();
      const [answers, failed] = await bounded(
        Promise.all([
          Promise.all(clients.map((client) => secureExchange(s, client.socket))),
          Promise.all(failing.map(({ how, header }) => fail(s, how, header))),
        ]),
        25_000,
        'the concurrent exchanges',
      );
      for (const client of clients) client.socket.destroy();
      assert.deepEqual(answers, good.map(({ address, port }) => ({ remoteAddress: address, remotePort: port })));
      assert.equal(s.seen.length, GOOD * WHERE[kind].length);

      await until(() => s.clientErrors.length === FAILING);
      assert.equal(errors.length, FAILING);
      const count = (codes: string[]) => codes.reduce((m, code) => m.set(code, (m.get(code) ?? 0) + 1), new Map<string, number>());
      assert.deepEqual(count(errors.map((e) => e.code ?? '')), count(failing.map(({ how }) => CODES[how])));
      // Each error is pinned to the client it came from by the real port and tlsSocket.socket, never by what it shows.
      const byPort = new Map(failed.map(({ port }, i) => [port, failing[i]!]));
      const byRaw = new Map<unknown, (typeof failing)[number]>(failed.map(({ raw }, i) => [raw, failing[i]!]));
      const owners = new Set<(typeof failing)[number]>();
      const pinnedBy = { port: 0, socket: 0 };
      for (const { real: before, ...record } of errors) {
        assert.ok(before, `the ${record.code} error went through server.emit`);
        const byOwnPort = before.port === undefined ? undefined : byPort.get(before.port);
        const byParent = byRaw.get(before.parent);
        if (HAS_TLS_SOCKET) assert.ok(byParent, `the tlsSocket.socket of a ${record.code} error is a failing client's server-side socket`);
        if (byOwnPort !== undefined && byParent !== undefined) assert.equal(byOwnPort, byParent, 'the real port and tlsSocket.socket name one client');
        const own = byOwnPort ?? byParent;
        if (byOwnPort !== undefined) pinnedBy.port++;
        if (byParent !== undefined) pinnedBy.socket++;
        if (own === undefined) {
          // Node dropped the addresses before the error, so nothing can be linked: the 22 and 24 gap
          assert.equal(before.port, undefined, `a ${record.code} error's socket has port ${before.port}, which is no failing client's`);
          assert.deepEqual([record.remoteAddress, record.remotePort, record.header], [undefined, undefined, undefined], record.code);
          continue;
        }
        assert.ok(!owners.has(own), `two errors came from the client of ${own.address}`);
        owners.add(own);
        assert.deepEqual(
          [record.code, record.remoteAddress, record.remotePort, record.header?.source],
          [CODES[own.how], own.address, own.port, { address: own.address, port: own.port }],
          `the ${own.how} error from ${own.address}`,
        );
      }
      const mustShow = failing.filter(({ how }) => HAS_TLS_SOCKET || how === 'http' || how === 'unsupported');
      for (const client of mustShow) assert.ok(owners.has(client), `the ${client.how} error from ${client.address} was pinned and shows its visitor`);

      await settled(s);
      assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
      assert.deepEqual(uncaught.list, []);
      t.diagnostic(`${GOOD} handshakes and ${FAILING} failures in ${Math.round(performance.now() - start)} ms; ${owners.size} of the failures were pinned to their own client (${pinnedBy.port} by the real port, ${pinnedBy.socket} by tlsSocket.socket) and showed its visitor`);
    } finally {
      uncaught.stop();
      await s.close();
    }
  });

  test(`${kind}: OpenSSL errors and handshake timeouts reach 'tlsClientError' with the visitor's address`, async (t) => {
    for (const { how, code, name } of OPENSSL) {
      await t.test(name, async () => {
        const secure: tls.TlsOptions = { minVersion: 'TLSv1.3', ...(how === 'timeout' ? { handshakeTimeout: 300 } : {}) };
        const s = await serveTls(kind, { from: LISTED }, { secure });
        const uncaught = watchUncaught();
        try {
          await fail(s, how, V1_HEADER);
          await until(() => s.clientErrors.length > 0);
          await settled(s);
          assert.deepEqual(s.clientErrors, [{ code, remoteAddress: VISITOR.address, remotePort: VISITOR.port, header: parsed(V1_HEADER) }]);
          assert.equal(s.seen.length, 0);
          assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
          assert.deepEqual(uncaught.list, []);
        } finally {
          uncaught.stop();
          await s.close();
        }
      });
    }
  });

  const gap = HAS_TLS_SOCKET ? "the visitor's address" : 'no address on Node before 26.14';
  test(`${kind}: a hang-up or reset before, during or after the ClientHello reaches 'tlsClientError' with ${gap}`, async (t) => {
    for (const { how, name } of HANG_UPS) {
      await t.test(name, async () => {
        const s = await serveTls(kind, { from: LISTED });
        const uncaught = watchUncaught();
        const warnings = collectWarnings();
        try {
          await fail(s, how, V2_HEADER);
          await until(() => s.clientErrors.length > 0);
          await settled(s);
          assert.equal(s.clientErrors.length, 1);
          const [error] = s.clientErrors as [ClientErrorRecord];
          assert.equal(error.code, 'ECONNRESET');
          if (HAS_TLS_SOCKET) {
            assert.deepEqual(error, { code: 'ECONNRESET', remoteAddress: VISITOR6.address, remotePort: VISITOR6.port, header: parsed(V2_HEADER) });
          } else {
            // Node has dropped the TLSSocket's addresses by then, so there is nothing to link it by
            assert.equal(error.remoteAddress, undefined);
          }
          assert.equal(s.seen.length, 0);
          assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
          assert.deepEqual(uncaught.list, []);
          await new Promise((resolve) => setImmediate(resolve));
          assert.deepEqual(warnings.list, [], 'a hang-up is no reason to warn');
        } finally {
          warnings.stop();
          uncaught.stop();
          await s.close();
        }
      });
    }
  });

  test(`${kind}: a header and FIN reach the server as an empty connection that ends does without the library, and nothing leaks or holds close()`, async (t) => {
    // what the server makes of each, plain and attached, once the connection to it closed
    const run = async (attached: boolean, passed: boolean): Promise<{ handed: number; clientErrors: (string | undefined)[] }> => {
      const s = await serveTls(kind, attached ? { from: LISTED } : null);
      const header = attached ? V1_HEADER : EMPTY;
      const handOver = (held: net.Socket) => s.server.emit('connection', held);
      const outer = net.createServer((socket) => {
        if (header.length > 0) return whenBufferedWithEnd(socket, header.length, handOver);
        // a 'readable' with nothing to read is the end
        socket.on('readable', function wait() {
          if (socket.readableLength > 0) return;
          socket.removeListener('readable', wait);
          process.nextTick(handOver, socket);
        });
      });
      const port = passed ? await listen(outer) : s.port;
      try {
        const client = await send(port, [header], { end: true });
        await bounded(client.closed, 5_000, 'the connection to close');
        await until(async () => (await connectionCount(passed ? outer : s.server)) === 0);
        await settled(s);
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(inspectState(s.server) ?? { pending: 0, links: 0 }, { pending: 0, links: 0 });
        assert.equal(s.seen.length, 0);
        await bounded(new Promise<void>((resolve) => s.server.close(() => resolve())), 2_000, `the ${kind} server's close()`);
        return { handed: s.handed.length, clientErrors: s.clientErrors.map((e) => e.code) };
      } finally {
        await close(outer);
        await s.close();
      }
    };
    await t.test('handed over with both already read', async () => {
      const plain = await run(false, true);
      assert.equal(plain.handed, 1);
      assert.deepEqual(await run(true, true), plain);
    });
    await t.test('over TCP, a FIN right after the header reaches the server as a hang-up', async () => {
      const plain = await run(false, false);
      assert.deepEqual(plain, { handed: 1, clientErrors: ['ECONNRESET'] });
      assert.deepEqual(await run(true, false), plain);
    });
  });
}

test("a linked TLS socket whose visitor has another connection's address and port doesn't take that connection's link", async () => {
  const s = await serveTls('tls', { from: LISTED });
  // keylog runs the hook several times per handshake
  s.server.on('keylog', () => {});
  try {
    const other = await send(s.port, [V2_HEADER]);
    await until(() => inspectState(s.server)?.links === 1 && inspectState(s.server)?.pending === 0);
    const port = other.socket.localPort!;
    const header = v1({ family: 'TCP4', source: HOST, destination: HOST, sourcePort: port, destinationPort: s.port });
    assert.deepEqual(await exchange(s, [], header), { remoteAddress: HOST, remotePort: port });
    assert.equal(inspectState(s.server)?.links, 1, "the other connection's link is still there");
    const answer = await bounded(secureExchange(s, other.socket), 10_000, "the other connection's exchange");
    assert.deepEqual(answer, { remoteAddress: VISITOR6.address, remotePort: VISITOR6.port });
  } finally {
    await s.close();
  }
});

const FIXTURES = join(__dirname, '..', '..', 'test', 'fixtures');

type PassedOn = { seen: { remoteAddress?: string; source?: unknown }[]; innerErrors: string[]; outerErrors: string[]; response?: ReturnType<typeof parseResponse> };

interface PassOnSetup {
  /** where the outer server listens, in place of a TCP port */
  path?: string;
  /** code without the library that gets each raw socket first, does this to it and passes it on */
  front?: (raw: net.Socket) => void;
  /** an attached net server between the front and the outer server, which reads the header and passes each socket on */
  between?: Options;
  /** what the app of the server between does to each socket, and what it passes on in its place */
  pass?: (raw: net.Socket) => net.Socket;
  /** the outer server's own TLS options */
  secure?: tls.TlsOptions;
}

/** A client's TLS connection to an attached `kind` server that passes its TLS sockets on to an attached http server, as ALPN or SNI routing does. */
async function passOn(kind: TlsKind, outerOptions: Options, innerOptions: Options, first: Buffer, sent: Buffer, { path, front, between, pass = (raw) => raw, secure }: PassOnSetup = {}): Promise<PassedOn> {
  const config = { key: KEY, cert: CERT, ...secure };
  const make: Record<TlsKind, () => tls.Server> = {
    tls: () => tls.createServer(config),
    https: () => https.createServer(config),
    h2: () => http2.createSecureServer(config) as unknown as tls.Server,
  };
  const seen: PassedOn['seen'] = [];
  const inner = http.createServer((req, res) => res.end(String(req.socket.remoteAddress)));
  const innerErrors: string[] = [];
  inner.on('proxyProtocolError', (error: { code: string }) => innerErrors.push(error.code));
  attach(inner, innerOptions);
  inner.on('connection', (socket: net.Socket) => seen.push({ remoteAddress: socket.remoteAddress, source: proxyHeader(socket)?.source }));
  const outer = attach(make[kind](), outerOptions);
  const outerErrors: string[] = [];
  outer.on('proxyProtocolError', (error: { code: string }) => outerErrors.push(error.code));
  outer.removeAllListeners('secureConnection');
  outer.on('secureConnection', (socket: tls.TLSSocket) => inner.emit('connection', socket));
  const port = path === undefined ? await listen(outer) : 0;
  if (path !== undefined) {
    outer.listen(path);
    await once(outer, 'listening');
  }
  const reader = between === undefined ? undefined : attach(net.createServer(), between);
  reader?.on('connection', (raw: net.Socket) => outer.emit('connection', pass(raw)));
  const passing =
    front === undefined
      ? undefined
      : net.createServer((raw) => {
          raw.on('error', () => {});
          front(raw);
          (reader ?? outer).emit('connection', raw);
        });
  const frontPort = passing === undefined ? undefined : await listen(passing);
  const readerPort = reader === undefined || passing !== undefined ? undefined : await listen(reader);
  try {
    const raw = path === undefined ? (await send(frontPort ?? readerPort ?? port, [])).socket : await connectPath(path);
    if (first.length > 0) raw.write(first);
    const secure = tls.connect({ socket: raw, servername: 'localhost', ca: CERT });
    secure.on('error', () => {});
    await bounded(once(secure, 'secureConnect'), 5_000, `the ${kind} handshake`);
    secure.write(Buffer.concat([sent, GET]));
    const data = await bounded(readAll(secure).catch(() => undefined), 5_000, 'the response');
    return { seen, innerErrors, outerErrors, response: data === undefined ? undefined : parseResponse(data) };
  } finally {
    if (passing !== undefined) await close(passing);
    if (reader !== undefined) await close(reader);
    await close(outer);
    await close(inner);
  }
}

test('a TLS socket passed on to another attached server is read there only if its raw socket was not, and keeps its header', async (t) => {
  const visitor = { address: '10.9.9.9', port: 1111 };
  const header = v1({ family: 'TCP4', source: visitor.address, destination: '198.51.100.9', sourcePort: visitor.port, destinationPort: 443 });
  const inside = v1({ family: 'TCP4', source: '6.6.6.6', destination: '198.51.100.9', sourcePort: 6666, destinationPort: 443 });
  const none = Buffer.alloc(0);
  const cases: { outer: Options; first: Buffer; inner: Options; sent: Buffer; expected: Omit<PassedOn, 'response' | 'outerErrors'> & { status?: number } }[] = [
    // the inner server lists the visitor's range but not the proxy, or only the proxy
    { outer: { from: LISTED }, first: header, inner: { from: '10.0.0.0/8', strict: false }, sent: inside, expected: { seen: [{ remoteAddress: visitor.address, source: visitor }], innerErrors: [], status: 400 } },
    { outer: { from: LISTED }, first: header, inner: { from: LISTED }, sent: none, expected: { seen: [{ remoteAddress: visitor.address, source: visitor }], innerErrors: [], status: 200 } },
    // a listed proxy that sent no header to a server with strict: false was read too
    { outer: { from: LISTED, strict: false }, first: none, inner: { from: LISTED }, sent: inside, expected: { seen: [{ remoteAddress: HOST, source: undefined }], innerErrors: [], status: 400 } },
    // an unlisted peer that a server with strict: false passed through unread meets the inner server's checks
    { outer: { from: UNLISTED, strict: false }, first: none, inner: { from: UNLISTED }, sent: none, expected: { seen: [], innerErrors: ['untrusted'] } },
  ];
  for (const kind of KINDS) {
    await t.test(kind, async () => {
      for (const { outer, first, inner, sent, expected } of cases) {
        const name = `${kind}, outer from ${String(outer.from)}, strict ${outer.strict !== false}, header ${first.length > 0}, inner from ${String(inner.from)}`;
        const { seen, innerErrors, response } = await passOn(kind, outer, inner, first, sent);
        assert.deepEqual({ seen, innerErrors }, { seen: expected.seen, innerErrors: expected.innerErrors }, name);
        assert.equal(response?.status, expected.status, name);
        if (expected.status === 200) assert.equal(response!.body, expected.seen[0]!.remoteAddress, name);
      }
    });
  }
});

// A listed peer's raw socket is always read, so its TLS socket is taken as read where the link misses: before Node.js 26.14
// Node's cache on the TLS socket changes the 4-tuple it is linked by, and a front that read the proxy's header itself and
// relabelled the socket leaves the raw socket unread. Properties of the raw socket's own change neither 4-tuple.
test('a TLS socket from a listed peer is read again by no attached server it is passed on to, whatever code in front of it or in its handshake did to its addresses', async (t) => {
  const visitor = { address: '10.9.9.9', port: 1111 };
  const header = v1({ family: 'TCP4', source: visitor.address, destination: '198.51.100.9', sourcePort: visitor.port, destinationPort: 443 });
  const inside = v1({ family: 'TCP4', source: '6.6.6.6', destination: '198.51.100.9', sourcePort: 6666, destinationPort: 443 });
  const own = (raw: net.Socket, name: string, value: unknown): void => void Object.defineProperty(raw, name, { value, configurable: true });
  const linked: Omit<PassedOn, 'response' | 'outerErrors'> = { seen: [{ remoteAddress: visitor.address, source: visitor }], innerErrors: [] };
  const unlinked: Omit<PassedOn, 'response' | 'outerErrors'> = { seen: [{ remoteAddress: HOST, source: undefined }], innerErrors: [] };
  const missed = HAS_TLS_SOCKET ? linked : unlinked;
  const rows: { row: string; outer?: Options; first?: Buffer; setup: PassOnSetup; expected: Omit<PassedOn, 'response' | 'outerErrors'> }[] = [
    { row: 'raw socket left alone', setup: { front: () => {} }, expected: linked },
    {
      row: "raw socket with Node's own values as properties of its own",
      setup: { front: (raw) => ['remoteAddress', 'remotePort', 'localAddress', 'localPort'].forEach((name) => own(raw, name, raw[name as keyof net.Socket])) },
      expected: linked,
    },
    { row: "raw socket with a remoteAddress of its own in the '::ffff:' form", setup: { front: (raw) => own(raw, 'remoteAddress', `::ffff:${raw.remoteAddress}`) }, expected: linked },
    { row: 'raw socket with a localPort of its own', setup: { front: (raw) => own(raw, 'localPort', 443) }, expected: linked },
    {
      row: "TLS socket whose port in Node's cache an SNICallback changed",
      setup: {
        secure: {
          SNICallback(this: object, _servername: string, done: (error: Error | null) => void) {
            (this as { _peername?: unknown })._peername = { address: HOST, family: 'IPv4', port: 7 };
            done(null);
          },
        },
      },
      expected: missed,
    },
    {
      row: "raw socket a front relabelled with an unlisted visitor's address after reading the header, to a server with strict: false",
      outer: { from: LISTED, strict: false },
      first: Buffer.alloc(0),
      setup: { front: (raw) => Object.defineProperty(raw, 'remoteAddress', { get: () => '198.51.100.5', configurable: true }) },
      expected: unlinked,
    },
  ];
  for (const kind of KINDS) {
    await t.test(kind, async () => {
      const results: Record<string, unknown> = {};
      for (const { row, outer = { from: LISTED }, first = header, setup } of rows) {
        const { seen, innerErrors, response } = await passOn(kind, outer, { from: LISTED }, first, inside, setup);
        results[row] = { seen, innerErrors, status: response?.status };
      }
      assert.deepEqual(results, Object.fromEntries(rows.map(({ row, expected }) => [row, { ...expected, status: 400 }])), kind);
    });
  }
});

// Before Node.js 26.14 the raw socket and its TLS socket are linked by the 4-tuple Node reports for each. A TLS server
// whose from doesn't list the proxy relies on that link when another attached server read the header.
test("a TLS socket over a socket another attached server read is linked to it past the socket's own properties and its prototype's getters, so a server further on reads no header from inside TLS", async (t) => {
  const visitor = { address: '10.9.9.9', port: 1111 };
  const header = v1({ family: 'TCP4', source: visitor.address, destination: '198.51.100.9', sourcePort: visitor.port, destinationPort: 443 });
  const inside = v1({ family: 'TCP4', source: '6.6.6.6', destination: '198.51.100.9', sourcePort: 6666, destinationPort: 443 });
  const own = (raw: net.Socket, name: string, value: unknown): void => void Object.defineProperty(raw, name, { value, configurable: true });
  // Node's own getters can't be redefined, but a subclass's prototype may have getters of its own: this one gives an IPv4
  // peer's address in its IPv4-mapped form.
  const inherited = Object.getOwnPropertyDescriptor(net.Socket.prototype, 'remoteAddress')!;
  const subclass = Object.create(net.Socket.prototype, {
    remoteAddress: {
      get(this: net.Socket) {
        const address: unknown = inherited.get!.call(this);
        return typeof address === 'string' && net.isIPv4(address) ? `::ffff:${address}` : address;
      },
    },
  }) as object;
  const rows: { row: string; front: (raw: net.Socket) => void }[] = [
    { row: 'raw socket left alone', front: () => {} },
    { row: 'raw socket with a localPort of its own', front: (raw) => own(raw, 'localPort', 443) },
    { row: 'raw socket with a localAddress of its own', front: (raw) => own(raw, 'localAddress', '192.0.2.1') },
    { row: "raw socket with a remoteAddress of its own in the '::ffff:' form", front: (raw) => own(raw, 'remoteAddress', `::ffff:${raw.remoteAddress}`) },
    { row: 'raw socket whose prototype has a remoteAddress getter of its own', front: (raw) => Object.setPrototypeOf(raw, subclass) },
  ];
  for (const kind of KINDS) {
    await t.test(kind, async () => {
      const results: Record<string, unknown> = {};
      for (const { row, front } of rows) {
        const { seen, innerErrors, response } = await passOn(kind, { from: UNLISTED }, { from: LISTED }, header, inside, { front, between: { from: LISTED } });
        results[row] = { seen, innerErrors, status: response?.status };
      }
      const linked = { seen: [{ remoteAddress: visitor.address, source: visitor }], innerErrors: [], status: 400 };
      assert.deepEqual(results, Object.fromEntries(rows.map(({ row }) => [row, linked])), kind);
    });
  }
});

interface ChainRow {
  /** the load balancer's header: v1 with the visitor's addresses, v2 LOCAL or v1 UNKNOWN */
  first: 'v1' | 'local' | 'unknown';
  /** whether code in front gives each raw socket a remoteAddress of its own, so Node.js reads none of its addresses */
  own?: boolean;
  /** the unattached front passes the socket straight to the TLS server */
  direct?: boolean;
  /** what the app of the attached server between does to each raw socket as it passes it on */
  pass: 'proxy' | 'seal' | 'preventExtensions';
  /** whether the server between is an http server that passes on the sockets of CONNECT requests */
  connect?: boolean;
  /** the TLS server's strict, whose from doesn't list the load balancer */
  strict?: boolean;
}

/**
 * Code in front hands each raw socket to an attached server from the load balancer, whose app passes it on to an attached
 * TLS server that doesn't list the load balancer. That one passes its TLS sockets on to an attached http server from
 * the load balancer, and the client sends a header inside TLS. Runs in a process of its own, which no helper's channel
 * subscriber makes Node.js read the addresses in, and whose global scope may take no new properties. Gives, for each
 * kind and row, the errors and TLS sockets the servers saw, then the response's status or what became of the connection.
 */
async function chainInChild(kinds: readonly TlsKind[], rows: Record<string, ChainRow>, alone = false): Promise<unknown> {
  // outside the TLS server's from, which a Proxy would report
  const visitor = v1({ family: 'TCP4', source: '203.0.113.9', destination: '198.51.100.9', sourcePort: 1111, destinationPort: 443 });
  const inside = v1({ family: 'TCP4', source: '6.6.6.6', destination: '198.51.100.9', sourcePort: 6666, destinationPort: 443 });
  const first = { v1: visitor, local: v2({ command: 'local' }), unknown: v1('UNKNOWN') };
  const latin1 = (bytes: Buffer): string => JSON.stringify(bytes.toString('latin1'));
  const result = await runNode(`
    ${alone ? 'Object.preventExtensions(globalThis);' : ''}
    const fs = require('node:fs');
    const net = require('node:net');
    const tls = require('node:tls');
    const http = require('node:http');
    const https = require('node:https');
    const http2 = require('node:http2');
    const { attach, proxyHeader } = require('@kldzj/proxy-protocol');
    const key = fs.readFileSync(${JSON.stringify(join(FIXTURES, 'key.pem'))});
    const cert = fs.readFileSync(${JSON.stringify(join(FIXTURES, 'cert.pem'))});
    const FIRST = { v1: ${latin1(first.v1)}, local: ${latin1(first.local)}, unknown: ${latin1(first.unknown)} };
    const INSIDE = ${latin1(Buffer.concat([inside, GET]))};
    const CONNECT = 'CONNECT example.test:443 HTTP/1.1\\r\\nHost: example.test:443\\r\\n\\r\\n';
    const KINDS = { tls: (o) => tls.createServer(o), https: (o) => https.createServer(o), h2: (o) => http2.createSecureServer(o) };
    const PASS = { proxy: (s) => new Proxy(s, {}), seal: Object.seal, preventExtensions: Object.preventExtensions };
    function client(port, first, connect) {
      return new Promise((resolve) => {
        const c = net.connect(port, '127.0.0.1');
        c.on('error', () => {});
        const timer = setTimeout(() => resolve('still open'), 1500);
        const done = (outcome) => { clearTimeout(timer); c.destroy(); resolve(outcome); };
        const handshake = () => {
          const s = tls.connect({ socket: c, servername: 'localhost', ca: cert });
          s.on('error', () => {});
          s.once('secureConnect', () => s.write(INSIDE, 'latin1'));
          let text = '';
          s.on('data', (d) => (text += d));
          s.once('close', () => done(text === '' ? 'closed' : text.split(' ')[1]));
        };
        c.once('connect', () => {
          c.write(Buffer.from(first + (connect ? CONNECT : ''), 'latin1'));
          if (!connect) return handshake();
          let got = '';
          const answer = (d) => {
            got += d;
            if (!got.includes('\\r\\n\\r\\n')) return;
            c.removeListener('data', answer);
            handshake();
          };
          c.on('data', answer);
        });
      });
    }
    async function row(kind, { first, own, pass, connect, direct, strict = true }) {
      const seen = [];
      const inner = attach(http.createServer((req, res) => res.end()), { from: '127.0.0.1' });
      inner.on('proxyProtocolError', (e) => seen.push('inner ' + e.code));
      inner.on('connection', (s) => seen.push('inner got ' + s.remoteAddress + ' ' + proxyHeader(s)?.source?.address));
      const outer = attach(KINDS[kind]({ key, cert }), { from: direct ? '127.0.0.1' : '10.0.0.0/8', strict });
      outer.removeAllListeners('secureConnection');
      outer.on('secureConnection', (s) => inner.emit('connection', s));
      outer.on('proxyProtocolError', (e) => seen.push('outer ' + e.code));
      const reader = attach(connect ? http.createServer() : net.createServer((raw) => outer.emit('connection', PASS[pass](raw))), { from: '127.0.0.1' });
      reader.on('connect', (req, socket) => {
        socket.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');
        outer.emit('connection', PASS[pass](socket));
      });
      const front = net.createServer((raw) => {
        raw.on('error', () => {});
        if (own) Object.defineProperty(raw, 'remoteAddress', { value: '127.0.0.1', configurable: true });
        if (direct) outer.emit('connection', PASS[pass](raw));
        else reader.emit('connection', raw);
      });
      await new Promise((resolve) => front.listen(0, '127.0.0.1', resolve));
      const outcome = await client(front.address().port, FIRST[first], connect);
      for (const server of [front, reader, outer, inner]) server.close();
      return seen.concat(outcome).join(', ');
    }
    (async () => {
      const results = {};
      for (const kind of ${JSON.stringify(kinds)}) {
        for (const [name, setup] of Object.entries(${JSON.stringify(rows)})) results[kind + ', ' + name] = await row(kind, setup);
      }
      console.log(JSON.stringify(results));
      process.exit(0);
    })();
  `);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

/** What chainInChild gives each row whose outcome is `outcome`. */
function everyRow(kinds: readonly TlsKind[], rows: Record<string, ChainRow>, outcome: (row: string) => string): Record<string, string> {
  return Object.fromEntries(kinds.flatMap((kind) => Object.keys(rows).map((row) => [`${kind}, ${row}`, outcome(row)])));
}

// A TLS socket over a Proxy can't be linked to the socket it wraps, and reports the peer, which a server further on may
// list.
test('a Proxy around a socket another attached server read is closed as unsupported by a TLS server whatever its from and strict', async (t) => {
  const rows: Record<string, ChainRow> = {
    'strict: false': { first: 'v1', pass: 'proxy', strict: false },
    strict: { first: 'v1', pass: 'proxy' },
    "from an http server's CONNECT, strict: false": { first: 'v1', pass: 'proxy', connect: true, strict: false },
  };
  for (const alone of [false, true]) {
    await t.test(alone ? 'in a global scope that takes no new properties' : 'in a shared global scope', async () => {
      assert.deepEqual(await chainInChild(KINDS, rows, alone), everyRow(KINDS, rows, () => 'outer unsupported, closed'));
    });
  }
});

// A TLS server needs the addresses even on Node.js 26.14, as code in the handshake can replace tlsSocket.socket.
test('a socket sealed before Node.js read its addresses is closed as unsupported by a TLS server', async () => {
  const rows: Record<string, ChainRow> = {
    'direct, sealed': { first: 'unknown', pass: 'seal', direct: true },
    'direct with its own remoteAddress, sealed': { first: 'unknown', pass: 'seal', direct: true, own: true },
    'v2 LOCAL, sealed': { first: 'local', own: true, pass: 'seal' },
    'v1 UNKNOWN, sealed': { first: 'unknown', own: true, pass: 'seal' },
    'v1 UNKNOWN, made to take no new properties': { first: 'unknown', own: true, pass: 'preventExtensions' },
    // Node.js read the addresses as the header was applied, or as the server between looked up the peer.
    'v1 with addresses, sealed': { first: 'v1', own: true, pass: 'seal' },
    'v2 LOCAL, sealed, with no remoteAddress of its own': { first: 'local', pass: 'seal' },
  };
  const unlinked = 'outer unsupported, closed';
  const expected: Record<string, string> = {
    'direct, sealed': unlinked,
    'direct with its own remoteAddress, sealed': unlinked,
    'v2 LOCAL, sealed': unlinked,
    'v1 UNKNOWN, sealed': unlinked,
    'v1 UNKNOWN, made to take no new properties': unlinked,
    'v1 with addresses, sealed': 'inner got 203.0.113.9 203.0.113.9, 400',
    'v2 LOCAL, sealed, with no remoteAddress of its own': 'inner got 127.0.0.1 undefined, 400',
  };
  for (const alone of [false, true]) {
    assert.deepEqual(await chainInChild(KINDS, rows, alone), everyRow(KINDS, rows, (row) => expected[row]!));
  }
});

// The library checks the peer through the socket's own remoteAddress, which hides Node's getter, so Node.js has yet to
// read the peer's address when the socket is sealed. In a process of its own, where no helper's channel subscriber
// makes Node.js read it.
test('a socket sealed while a TLS server held it for its header is closed as unsupported, saying it was sealed then', async () => {
  const result = await runNode(`
    const fs = require('node:fs');
    const net = require('node:net');
    const tls = require('node:tls');
    const https = require('node:https');
    const http2 = require('node:http2');
    const { attach } = require('@kldzj/proxy-protocol');
    const key = fs.readFileSync(${JSON.stringify(join(FIXTURES, 'key.pem'))});
    const cert = fs.readFileSync(${JSON.stringify(join(FIXTURES, 'cert.pem'))});
    const KINDS = { tls: (o) => tls.createServer(o), https: (o) => https.createServer(o), h2: (o) => http2.createSecureServer(o) };
    async function row(kind) {
      const seen = [];
      const outer = attach(KINDS[kind]({ key, cert }), { from: '127.0.0.1' });
      outer.on('proxyProtocolError', (e) => seen.push(e.code + ': ' + e.message));
      outer.on('secureConnection', () => seen.push('handed on'));
      const front = net.createServer((raw) => {
        raw.on('error', () => {});
        Object.defineProperty(raw, 'remoteAddress', { value: '127.0.0.1', configurable: true });
        outer.emit('connection', raw);
        Object.seal(raw);
      });
      await new Promise((resolve) => front.listen(0, '127.0.0.1', resolve));
      const c = net.connect(front.address().port, '127.0.0.1', () => setTimeout(() => c.write('PROXY UNKNOWN\\r\\n'), 20));
      c.on('error', () => {});
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 500);
        c.once('close', () => { clearTimeout(timer); resolve(); });
      });
      c.destroy();
      front.close();
      outer.close();
      return seen;
    }
    (async () => {
      const results = {};
      for (const kind of Object.keys(KINDS)) results[kind] = await row(kind);
      console.log(JSON.stringify(results));
      process.exit(0);
    })();
  `);
  assert.equal(result.stderr, '');
  const results = JSON.parse(result.stdout) as Record<string, string[]>;
  assert.deepEqual(Object.keys(results), KINDS);
  for (const [kind, seen] of Object.entries(results)) {
    assert.equal(seen.length, 1, `${kind}: ${seen.join(' | ')}`);
    assert.match(seen[0]!, /^unsupported: .*while the library was reading/, kind);
    assert.doesNotMatch(seen[0]!, /Pass the socket in before sealing it/, kind);
  }
});

// After the handshake, code sealed the TLS socket before passing it in, and the message says so.
test('a TLS socket sealed after its handshake, before Node.js read its addresses, is closed as unsupported by an attached server it is passed to', async () => {
  const uncaught = watchUncaught();
  const seen: string[] = [];
  const receiver = attach(net.createServer(() => seen.push('handed on')), { from: LISTED });
  receiver.on('proxyProtocolError', (error: { code: string; message: string }, socket: net.Socket) =>
    seen.push(`${error.code} ${socket instanceof tls.TLSSocket ? 'TLS socket' : 'other'}: ${error.message}`),
  );
  const server = tls.createServer({ key: KEY, cert: CERT }, (socket) => {
    socket.on('error', () => {});
    Object.seal(socket);
    seen.push(`emit returned ${receiver.emit('connection', socket)}`);
  });
  try {
    const { socket } = await send(await listen(server), []);
    const secure = tls.connect({ socket, servername: 'localhost', ca: CERT });
    secure.on('error', () => {});
    await until(() => seen.length > 1);
    secure.destroy();
    assert.equal(seen[0], 'emit returned true');
    assert.match(seen[1]!, /^unsupported TLS socket: .*Pass the socket in before sealing it\.$/);
    assert.doesNotMatch(seen[1]!, /during its handshake/);
    assert.equal(seen.length, 2);
    assert.deepEqual(inspectState(receiver), { pending: 0, links: 0 });
    assert.deepEqual(uncaught.list, []);
  } finally {
    uncaught.stop();
    await close(server);
    receiver.close();
  }
});

// Node.js sets tlsSocket.socket from 26.14, and code in the handshake can set it on any version.
test('a TLS socket whose tlsSocket.socket code in its handshake set to anything but a socket that was read is linked by its 4-tuple to the one another attached server read', async (t) => {
  const visitor = { address: '10.9.9.9', port: 1111 };
  const header = v1({ family: 'TCP4', source: visitor.address, destination: '198.51.100.9', sourcePort: visitor.port, destinationPort: 443 });
  const inside = v1({ family: 'TCP4', source: '6.6.6.6', destination: '198.51.100.9', sourcePort: 6666, destinationPort: 443 });
  let raw: net.Socket | undefined;
  const set = (to: (self: object) => unknown): tls.TlsOptions => ({
    SNICallback(this: object, _servername: string, done: (error: Error | null) => void) {
      (this as { socket?: unknown }).socket = to(this);
      done(null);
    },
  });
  const rows: { row: string; secure: tls.TlsOptions }[] = [
    { row: 'the socket that was read', secure: set(() => raw) },
    { row: 'an empty object', secure: set(() => ({})) },
    { row: 'the TLS socket itself', secure: set((self) => self) },
    { row: 'null', secure: set(() => null) },
  ];
  for (const kind of KINDS) {
    await t.test(kind, async () => {
      const results: Record<string, unknown> = {};
      for (const { row, secure } of rows) {
        const pass = (socket: net.Socket): net.Socket => (raw = socket);
        const { seen, innerErrors, outerErrors, response } = await passOn(kind, { from: UNLISTED }, { from: LISTED }, header, inside, { between: { from: LISTED }, pass, secure });
        results[row] = { seen, innerErrors, outerErrors, status: response?.status };
      }
      const linked = { seen: [{ remoteAddress: visitor.address, source: visitor }], innerErrors: [], outerErrors: [], status: 400 };
      assert.deepEqual(results, Object.fromEntries(rows.map(({ row }) => [row, linked])), kind);
    });
  }
});

// Before Node.js 26.14, nothing links a TLS socket on a Unix socket to the stream under it.
test(
  'a TLS socket on a Unix socket passed on to another attached server gets no header read from inside TLS',
  { skip: process.platform === 'win32' ? 'Unix sockets are a POSIX feature' : false },
  async () => {
    const inside = v1({ family: 'TCP4', source: '6.6.6.6', destination: '198.51.100.9', sourcePort: 6666, destinationPort: 443 });
    const { seen, innerErrors, response } = await passOn('tls', { from: 'anywhere', strict: false }, { from: 'anywhere' }, Buffer.alloc(0), inside, { path: socketPath() });
    assert.deepEqual({ seen, innerErrors }, { seen: [{ remoteAddress: undefined, source: undefined }], innerErrors: [] });
    assert.equal(response?.status, 400);
  },
);

test(
  "a TLS socket over a stream without a header never takes another connection's link where Node.js has tlsSocket.socket",
  { skip: HAS_TLS_SOCKET ? false : 'tlsSocket.socket is new in Node.js 26.14' },
  async () => {
    const s = await serveTls('tls', { from: LISTED, strict: false });
    const own = Object.getOwnPropertyDescriptor(tls.TLSSocket.prototype, 'remotePort');
    const inherited = Object.getOwnPropertyDescriptor(net.Socket.prototype, 'remotePort')!;
    try {
      const other = await send(s.port, [V2_HEADER]);
      await until(() => inspectState(s.server)?.links === 1 && inspectState(s.server)?.pending === 0);
      const port = other.socket.localPort!;
      // The server's TLS sockets over a stream without a header report the waiting connection's port, as a stale entry
      // for a reused 4-tuple would match.
      Object.defineProperty(tls.TLSSocket.prototype, 'remotePort', {
        configurable: true,
        get(this: tls.TLSSocket) {
          const parent = (this as { socket?: net.Socket }).socket;
          return parent?.localPort === s.port && proxyHeader(parent) === undefined ? port : inherited.get!.call(this);
        },
      });
      assert.deepEqual(await exchange(s, []), { remoteAddress: HOST, remotePort: port });
      assert.equal(s.seen[0]!.header, undefined);
      assert.equal(inspectState(s.server)?.links, 1, "the other connection's link is still there");
      const answer = await bounded(secureExchange(s, other.socket), 10_000, "the other connection's exchange");
      assert.deepEqual(answer, { remoteAddress: VISITOR6.address, remotePort: VISITOR6.port });
    } finally {
      if (own) Object.defineProperty(tls.TLSSocket.prototype, 'remotePort', own);
      else delete (tls.TLSSocket.prototype as { remotePort?: number }).remotePort;
      await s.close();
    }
  },
);

const notOnWindows = process.platform === 'win32' ? 'Unix sockets are a POSIX feature' : false;
const onlyOnWindows = process.platform === 'win32' ? false : 'named pipes are a Windows feature';
const pipeOutcome = HAS_TLS_SOCKET ? 'TLS sockets get the header' : 'one warning for the process says TLS sockets go without the header';

// Each runs alone in its process, so the once-per-process warning is its own.
for (const { where, skip } of [
  { where: 'a Unix socket', skip: notOnWindows },
  { where: 'a Windows named pipe', skip: onlyOnWindows },
]) {
  test(`on ${where}, ${pipeOutcome}, and nothing throws`, { skip }, async (t) => {
    const warnings = collectWarnings();
    const uncaught = watchUncaught();
    try {
      for (const kind of KINDS) {
        await t.test(kind, async () => {
          const s = await serveTls(kind, { from: 'anywhere' }, { path: socketPath() });
          try {
            for (let i = 0; i < 2; i++) {
              const socket = await connectPath(s.path!);
              socket.write(V1_HEADER);
              const answer = await bounded(secureExchange(s, socket), 10_000, `the ${kind} exchange`);
              socket.destroy();
              if (HAS_TLS_SOCKET) {
                assert.deepEqual(answer, { remoteAddress: VISITOR.address, remotePort: VISITOR.port });
                sawVisitor(s, i * WHERE[kind].length, VISITOR, parsed(V1_HEADER), `on ${where}`);
              } else {
                assert.deepEqual(answer, {});
                assert.ok(s.seen.every((view) => view.header === undefined && view.remoteAddress === undefined && view.clientAddress === undefined));
              }
            }
            const socket = await connectPath(s.path!);
            socket.write(Buffer.concat([V1_HEADER, GET]));
            await until(() => s.clientErrors.length === 1);
            socket.destroy();
            assert.equal(s.clientErrors[0]!.code, 'ERR_SSL_HTTP_REQUEST');
            assert.equal(s.clientErrors[0]!.remoteAddress, HAS_TLS_SOCKET ? VISITOR.address : undefined);
            await settled(s);
            assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
          } finally {
            await s.close();
          }
        });
      }
      await warnedOnceBeforeTlsSocket(warnings.list);
      assert.deepEqual(uncaught.list, []);
    } finally {
      uncaught.stop();
      warnings.stop();
    }
  });
}

test('a TLS socket the app makes for STARTTLS carries nothing from the header, which stays on the socket under it', async () => {
  let seen: { remoteAddress: unknown[]; header: unknown[]; linked: boolean } | undefined;
  const server = net.createServer((plain) => {
    plain.once('data', () => {
      plain.write('220 go ahead\r\n', () => {
        const secure = new tls.TLSSocket(plain, { isServer: true, secureContext: tls.createSecureContext({ key: KEY, cert: CERT }) });
        secure.on('error', () => {});
        secure.once('secure', () => {
          seen = {
            remoteAddress: [plain.remoteAddress, secure.remoteAddress],
            header: [proxyHeader(plain), proxyHeader(secure)],
            linked: (secure as { socket?: unknown }).socket === plain,
          };
          secure.end();
        });
      });
    });
  });
  attach(server, { from: LISTED });
  const port = await listen(server);
  const client = net.connect(port, HOST);
  try {
    client.write(Buffer.concat([V1_HEADER, Buffer.from('STARTTLS\r\n')]));
    await once(client, 'data');
    const secure = tls.connect({ socket: client, rejectUnauthorized: false });
    secure.on('error', () => {});
    secure.resume();
    await until(() => seen !== undefined);
    assert.deepEqual(seen, { remoteAddress: [VISITOR.address, HOST], header: [parsed(V1_HEADER), undefined], linked: HAS_TLS_SOCKET });
  } finally {
    client.destroy();
    await close(server, port);
  }
});

// Before Node.js 26.14 a TLS socket is linked to its raw socket by both ends' addresses and ports. A load balancer may
// use one source address and port towards two local addresses of the server.
test(
  'two connections from one address and port to two local addresses of a TLS server each get their own header',
  {
    skip:
      process.platform === 'darwin'
        ? '127.0.0.2 needs an alias on macOS'
        : process.platform === 'win32'
          ? 'Windows binds one local address and port once'
          : HAS_TLS_SOCKET
            ? 'tlsSocket.socket links the two from Node.js 26.14'
            : false,
  },
  async () => {
    const server = tls.createServer({ key: KEY, cert: CERT }, (secure) => secure.end(String(secure.remoteAddress)));
    attach(server, { from: '127.0.0.0/8' });
    const failed: string[] = [];
    server.on('proxyProtocolError', (error: Error & { code: string }) => failed.push(error.code));
    let handed = 0;
    server.on('connection', () => handed++);
    server.listen(0, '0.0.0.0');
    await once(server, 'listening');
    const { port } = server.address() as net.AddressInfo;
    const raws: [net.Socket, string][] = [];
    let localPort: number | undefined;
    try {
      for (const [host, visitor] of [
        ['127.0.0.1', '203.0.113.1'],
        ['127.0.0.2', '203.0.113.2'],
      ] as const) {
        const raw = net.connect({ port, host, localAddress: '127.0.0.1', ...(localPort === undefined ? {} : { localPort }) });
        raw.on('error', () => {});
        await once(raw, 'connect');
        localPort ??= raw.localPort;
        raw.write(v1({ family: 'TCP4', source: visitor, destination: '198.51.100.9', sourcePort: 51234, destinationPort: 443 }));
        raws.push([raw, visitor]);
      }
      // both headers read before either handshake
      await until(() => handed === 2);
      const seen = await Promise.all(
        raws.map(([raw]) => {
          const secure = tls.connect({ socket: raw, servername: 'localhost', ca: CERT });
          secure.on('error', () => {});
          return bounded(readAll(secure), 5_000, 'the answer').then((answer) => answer.toString('latin1'));
        }),
      );
      assert.deepEqual(seen, raws.map(([, visitor]) => visitor));
      assert.deepEqual(failed, []);
    } finally {
      for (const [raw] of raws) raw.destroy();
      await close(server);
    }
  },
);
