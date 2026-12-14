import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { Duplex, duplexPair, PassThrough } from 'node:stream';
import { test } from 'node:test';
import { attach, inspectState } from '../src/attach';
import { bounded, close, collectWarnings, connectionCount, LISTED, listen, send, until, watchUncaught } from './helpers';
import {
  HAS_TLS_SOCKET,
  HEADERS,
  KINDS,
  parsed,
  sawVisitor,
  secureExchange,
  serveTls,
  WHERE,
  warnedOnceBeforeTlsSocket,
} from './tls-helpers';

// The tests run in order: none before the last may warn, so the last sees the process's only warning.

const addresses = (remotePort: number) => ({ remoteAddress: '10.9.9.9', remotePort, localAddress: '10.9.9.8', localPort: 443 });

for (const kind of KINDS) {
  test(`an attached net server that hands each socket to an attached ${kind} server: the ${kind} app sees the visitor`, async () => {
    const inner = await serveTls(kind, { from: LISTED });
    // a protocol multiplexer: one port, routed after the header is read
    const outer = attach(
      net.createServer((socket) => inner.server.emit('connection', socket)),
      { from: LISTED },
    );
    const port = await listen(outer);
    const warnings = collectWarnings();
    try {
      for (const { name, header, visitor } of HEADERS) {
        const from = inner.seen.length;
        const client = await send(port, []);
        const answer = await bounded(secureExchange(inner, client.socket, header), 10_000, `the ${kind} exchange`);
        client.socket.destroy();
        assert.deepEqual(answer, { remoteAddress: visitor.address, remotePort: visitor.port }, name);
        sawVisitor(inner, from, visitor, parsed(header), name);
      }
      await until(async () => (await connectionCount(outer)) === 0);
      assert.deepEqual(inspectState(inner.server), { pending: 0, links: 0 });
      assert.deepEqual(inspectState(outer), { pending: 0, links: 0 });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(warnings.list, []);
    } finally {
      warnings.stop();
      await close(outer);
      await inner.close();
    }
  });

  test(`an attached net server that hands sockets to an attached ${kind} server only after they closed: no warning, and nothing stays linked`, async () => {
    const inner = await serveTls(kind, { from: LISTED });
    const arrived: net.Socket[] = [];
    const handedOn: { destroyed: boolean; localAddress: string | undefined }[] = [];
    // a multiplexer whose client hung up while it awaited something before handing on
    const outer = attach(
      net.createServer((socket) => {
        arrived.push(socket);
        socket.on('error', () => {});
        socket.once('close', () => {
          handedOn.push({ destroyed: socket.destroyed, localAddress: socket.localAddress });
          inner.server.emit('connection', socket);
        });
      }),
      { from: LISTED },
    );
    const port = await listen(outer);
    const warnings = collectWarnings();
    const uncaught = watchUncaught();
    try {
      for (const { header } of HEADERS) {
        for (const end of ['fin', 'rst'] as const) {
          const client = await send(port, [header]);
          await until(() => arrived.length === inner.handed.length + 1);
          if (end === 'fin') client.socket.end();
          else client.socket.resetAndDestroy();
          await bounded(client.closed, 5_000, `the client to close after ${end}`);
          await until(() => inner.handed.length === arrived.length);
        }
      }
      // the case under test: a closed socket no longer reports its local address
      assert.deepEqual(handedOn, arrived.map(() => ({ destroyed: true, localAddress: undefined })));
      assert.deepEqual(inspectState(inner.server), { pending: 0, links: 0 });
      assert.deepEqual(inspectState(outer), { pending: 0, links: 0 });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(warnings.list, []);
      assert.deepEqual(uncaught.list, []);
    } finally {
      uncaught.stop();
      warnings.stop();
      await close(outer);
      await inner.close();
    }
  });
}

test('a handed-in socket that has lost its local address, as when getsockname fails on a reset socket: no warning, and nothing is linked', async () => {
  const inner = await serveTls('https', { from: LISTED });
  const linksAfter: number[] = [];
  const reported: unknown[] = [];
  const outer = attach(
    net.createServer((socket) => {
      socket.on('error', () => {});
      // The handle's getsockname fails, and Node reads it again rather than from its cache.
      const handle = (socket as unknown as { _handle: { getsockname(out: object): number } })._handle;
      handle.getsockname = () => -9;
      delete (socket as unknown as { _sockname?: object })._sockname;
      reported.push(socket.localAddress);
      inner.server.emit('connection', socket);
      linksAfter.push(inspectState(inner.server)?.links ?? -1);
      socket.destroy();
    }),
    { from: LISTED },
  );
  const port = await listen(outer);
  const warnings = collectWarnings();
  try {
    for (const { header } of HEADERS) {
      const client = await send(port, [header]);
      await bounded(client.closed, 5_000, 'the front server to close the connection');
    }
    assert.deepEqual(reported, HEADERS.map(() => undefined));
    assert.deepEqual(linksAfter, HEADERS.map(() => 0));
    assert.equal(inner.handed.length, HEADERS.length);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(warnings.list, []);
  } finally {
    warnings.stop();
    await close(outer);
    await inner.close();
  }
});

test('a socket handed on after it closed that still reports its local address: nothing is linked, since its close has passed', async () => {
  const inner = await serveTls('https', { from: LISTED });
  const linksAfter: number[] = [];
  const outer = attach(
    net.createServer((socket) => {
      const { localAddress, localPort } = socket;
      socket.on('error', () => {});
      socket.once('close', () => {
        Object.defineProperty(socket, 'localAddress', { get: () => localAddress, configurable: true });
        Object.defineProperty(socket, 'localPort', { get: () => localPort, configurable: true });
        inner.server.emit('connection', socket);
        linksAfter.push(inspectState(inner.server)?.links ?? -1);
      });
      socket.end();
    }),
    { from: LISTED },
  );
  const port = await listen(outer);
  const warnings = collectWarnings();
  try {
    for (const [i, { header }] of HEADERS.entries()) {
      const client = await send(port, [header]);
      await bounded(client.closed, 5_000, 'the front server to close the connection');
      await until(() => linksAfter.length === i + 1);
    }
    assert.deepEqual(linksAfter, HEADERS.map(() => 0));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(warnings.list, []);
  } finally {
    warnings.stop();
    await close(outer);
    await inner.close();
  }
});

test("streams that never emit 'close', destroyed before their handshake, are let go and warn of nothing", async (t) => {
  const warnings = collectWarnings();
  const uncaught = watchUncaught();
  try {
    for (const kind of KINDS) {
      await t.test(kind, async () => {
        const s = await serveTls(kind, { from: 'anywhere' });
        try {
          for (const own of [{}, addresses(40001)]) {
            const stream = Object.assign(new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, callback) => callback() }), own);
            s.server.emit('connection', stream);
            stream.push(HEADERS[0]!.header);
            await until(() => s.handed.includes(stream as unknown as net.Socket));
            stream.destroy();
          }
          // another stream with a header, which comes and goes as usual
          const [client, server] = duplexPair();
          Object.assign(server, addresses(40002));
          s.server.emit('connection', server);
          client.write(HEADERS[0]!.header);
          await until(() => s.handed.includes(server as unknown as net.Socket));
          const closed = once(server, 'close');
          client.destroy();
          server.destroy();
          await closed;
          await new Promise((resolve) => setImmediate(resolve));
          assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
        } finally {
          await s.close();
        }
      });
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(warnings.list, []);
    assert.deepEqual(uncaught.list, []);
  } finally {
    uncaught.stop();
    warnings.stop();
  }
});

test("a closed TLS server keeps no link to a stream it handed on that was destroyed without a 'close'", async (t) => {
  const warnings = collectWarnings();
  try {
    for (const kind of KINDS) {
      for (const [name, own] of Object.entries({ 'without addresses': {}, 'with addresses': addresses(40001) })) {
        await t.test(`${kind}, ${name}`, async () => {
          const s = await serveTls(kind, { from: 'anywhere' });
          try {
            const stream = Object.assign(new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, callback) => callback() }), own);
            s.server.emit('connection', stream);
            stream.push(HEADERS[0]!.header);
            await until(() => s.handed.includes(stream as unknown as net.Socket));
            stream.destroy();
            assert.equal(inspectState(s.server)?.links, 1);
            // with no connection after it to sweep it out
            s.server.close();
            assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
          } finally {
            await s.close();
          }
        });
      }
    }
  } finally {
    warnings.stop();
  }
});

test("a TLS server closed while it links a stream lets go of the link once that stream, destroyed without a 'close', fails its handshake", async (t) => {
  const warnings = collectWarnings();
  try {
    for (const kind of KINDS) {
      for (const [name, own] of Object.entries({ 'without addresses': {}, 'with addresses': addresses(40001) })) {
        await t.test(`${kind}, ${name}`, async () => {
          const s = await serveTls(kind, { from: 'anywhere' }, { secure: { handshakeTimeout: 25 } });
          try {
            const stream = Object.assign(new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, callback) => callback() }), own);
            s.server.emit('connection', stream);
            stream.push(HEADERS[0]!.header);
            await until(() => s.handed.includes(stream as unknown as net.Socket));
            // Node's TLS server has one of its own
            const closeListeners = stream.listenerCount('close');
            // its handshake still needs the link
            s.server.close();
            assert.equal(inspectState(s.server)?.links, 1);
            stream.destroy();
            await until(() => s.clientErrors.length > 0);
            assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
            assert.equal(stream.listenerCount('close'), closeListeners - 1);
          } finally {
            await s.close();
          }
        });
      }
    }
  } finally {
    warnings.stop();
  }
});

// Without the library the server gets such a stream and destroys it. With no 'close' to say it is gone, its link waits
// for the next sweep, which the next stream's link runs.
test("a stream that never emits 'close' and is passed on having ended with exactly its header reaches the server, and its link goes at the next sweep", async (t) => {
  for (const kind of KINDS) {
    await t.test(kind, async () => {
      const s = await serveTls(kind, { from: 'anywhere' });
      const reasons: string[] = [];
      s.server.on('proxyProtocolDrop', (reason: string) => reasons.push(reason));
      try {
        const streams: PassThrough[] = [];
        for (const own of [{}, addresses(40001), addresses(40002)]) {
          const stream = Object.assign(new PassThrough({ emitClose: false }), own);
          streams.push(stream);
          stream.end(HEADERS[0]!.header);
          s.server.emit('connection', stream);
          await until(() => stream.destroyed);
          assert.deepEqual(inspectState(s.server), { pending: 0, links: 1 });
        }
        assert.deepEqual(s.handed, streams);
        assert.deepEqual(reasons, []);
      } finally {
        await s.close();
      }
    });
  }
});

test('a TLS connection with neither a header nor addresses warns of nothing when every stream with a header before it is gone', async () => {
  const warnings = collectWarnings();
  const s = await serveTls('tls', { from: 'anywhere', strict: false });
  // never emits 'close', so only its destroy says it is gone
  const gone = new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, callback) => callback() });
  const [client, server] = duplexPair();
  try {
    s.server.emit('connection', gone);
    gone.push(HEADERS[0]!.header);
    await until(() => s.handed.includes(gone as unknown as net.Socket));
    gone.destroy();
    s.server.emit('connection', server);
    await bounded(secureExchange(s, client), 10_000, 'the tls exchange');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(warnings.list, []);
  } finally {
    warnings.stop();
    client.destroy();
    server.destroy();
    await s.close();
  }
});

test(
  'a TLS connection with neither a header nor addresses warns of nothing while another with a header is mid-handshake, where tlsSocket.socket links each',
  { skip: !HAS_TLS_SOCKET && 'before Node.js 26.14 nothing links such a connection, so it warns' },
  async () => {
    const warnings = collectWarnings();
    const s = await serveTls('tls', { from: 'anywhere', strict: false });
    const [waiting, waitingInner] = duplexPair();
    const [client, server] = duplexPair();
    try {
      s.server.emit('connection', waitingInner);
      waiting.write(HEADERS[0]!.header);
      await until(() => s.handed.includes(waitingInner as unknown as net.Socket));
      s.server.emit('connection', server);
      await bounded(secureExchange(s, client), 10_000, 'the tls exchange');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(inspectState(s.server)?.links, 1);
      assert.deepEqual(warnings.list, []);
    } finally {
      warnings.stop();
      for (const side of [waiting, waitingInner, client, server]) side.destroy();
      await s.close();
    }
  },
);

test('an injected stream with address properties and a TCP connection keep separate links', async () => {
  const s = await serveTls('tls', { from: 'anywhere' });
  const [client, stream] = duplexPair();
  try {
    const { header, visitor } = HEADERS[0]!;
    const tcp = await send(s.port, [header]);
    await until(() => inspectState(s.server)?.links === 1 && s.handed.length === 1);
    Object.assign(stream, {
      remoteAddress: tcp.socket.localAddress, remotePort: tcp.socket.localPort,
      localAddress: tcp.socket.remoteAddress, localPort: tcp.socket.remotePort,
    });
    s.server.emit('connection', stream);
    client.write(HEADERS[1]!.header);
    await until(() => s.handed.length === 2);
    assert.deepEqual(inspectState(s.server), { pending: 0, links: 2 });
    stream.destroy();
    await until(() => inspectState(s.server)?.links === 1);
    const answer = await bounded(secureExchange(s, tcp.socket), 5_000, 'the TCP exchange');
    assert.deepEqual(answer, { remoteAddress: visitor.address, remotePort: visitor.port });
    assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
  } finally {
    client.destroy();
    stream.destroy();
    await s.close();
  }
});

const injectedOutcome = HAS_TLS_SOCKET ? 'TLS sockets get the header' : 'one warning for the process says TLS sockets go without the header';

test(`streams injected with emit('connection') into tls, https and h2 servers: ${injectedOutcome}, and nothing throws`, async (t) => {
  const warnings = collectWarnings();
  const uncaught = watchUncaught();
  try {
    for (const kind of KINDS) {
      await t.test(kind, async () => {
        const s = await serveTls(kind, { from: 'anywhere' });
        try {
          // Start with an addressed stream so an unaddressed one can't mask a missing warning.
          const cases = HEADERS.flatMap((header) => [{ ...header, own: addresses(40001) }, { ...header, own: {} }]);
          for (const { name, header, visitor, own } of cases) {
            const from = s.seen.length;
            const [client, server] = duplexPair();
            Object.assign(server, own);
            s.server.emit('connection', server);
            const answer = await bounded(secureExchange(s, client, header), 10_000, `the ${kind} exchange`);
            // the library lets go of a stream it couldn't link at its 'close'
            const closed = once(server, 'close');
            client.destroy();
            server.destroy();
            await closed;
            if (from === 0) await warnedOnceBeforeTlsSocket(warnings.list);
            assert.equal(s.seen.length - from, WHERE[kind].length, name);
            if (HAS_TLS_SOCKET) {
              assert.deepEqual(answer, { remoteAddress: visitor.address, remotePort: visitor.port }, name);
              sawVisitor(s, from, visitor, parsed(header), name);
            } else {
              assert.deepEqual(answer, {}, name);
              for (const view of s.seen.slice(from)) {
                assert.deepEqual([view.remoteAddress, view.clientAddress, view.header], [undefined, undefined, undefined], `${name}, ${view.where}`);
              }
            }
          }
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
