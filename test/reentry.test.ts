import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { join } from 'node:path';
import { once } from 'node:events';
import { Duplex } from 'node:stream';
import { type TestContext, test } from 'node:test';
import tls from 'node:tls';
import { attach, inspectState } from '../src/attach';
import { proxyHeader } from '../src/socket';
import { bounded, close, HOST, listen, request, runNode, send, turns, until, V1_HEADER, VISITOR, watchUncaught } from './helpers';
import { CERT, KEY, KINDS, serveTls } from './tls-helpers';

// An app's stream runs its own code inside the library: in its 'newListener' and 'removeListener' hooks, which fire on
// each listener the library adds or removes, and in its destroy and write callbacks.

test('a stream whose write fails while the library removes its listeners gets one outcome, and nothing goes uncaught', async () => {
  const result = await runNode(`
    const http = require('node:http');
    const { Duplex } = require('node:stream');
    const { attach } = require('@kldzj/proxy-protocol');
    const seen = [];
    process.on('uncaughtException', (e) => seen.push('uncaught ' + e.message));
    const server = attach(http.createServer(), { from: 'anywhere' });
    server.prependListener('connection', (s) => seen.push(s.name + ' handed on'));
    server.on('clientError', (e, s) => seen.push(s.name + ' clientError'));
    server.on('proxyProtocolError', (e, s) => seen.push(s.name + ' error ' + e.code));
    server.on('proxyProtocolDrop', (reason, s) => seen.push(s.name + ' drop ' + reason));
    for (const [name, sent] of [['header', 'PROXY TCP4 192.0.2.1 198.51.100.1 1111 2222\\r\\n'], ['garbage', 'PROXY nonsense\\r\\n']]) {
      let complete;
      const stream = new Duplex({ autoDestroy: false, read() {}, write: (chunk, encoding, callback) => (complete = callback) });
      stream.name = name;
      stream.write('x');
      // the write fails as the library removes its 'close' listener
      stream.on('removeListener', (event) => {
        if (event !== 'close' || complete === undefined) return;
        const callback = complete;
        complete = undefined;
        callback(new Error('write failed'));
      });
      server.emit('connection', stream);
      stream.push(sent);
    }
    const turns = (n, then) => (n === 0 ? then() : setImmediate(() => turns(n - 1, then)));
    turns(5, () => console.log(JSON.stringify(seen.sort())));
  `);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), ['garbage error malformed', 'header drop reset']);
});

test('a stream destroyed by its hook as the library hands it on is dropped, never handed on', async (t) => {
  const make = {
    net: () => net.createServer(),
    http: () => http.createServer(),
    tls: () => tls.createServer({ key: KEY, cert: CERT }),
  };
  for (const [kind, create] of Object.entries(make)) {
    for (const event of ['close', 'error']) {
      await t.test(`${kind}, as its '${event}' listener goes`, async () => {
        const server = attach(create(), { from: 'anywhere' });
        const seen: string[] = [];
        server.prependListener('connection', () => seen.push('handed on'));
        server.on('clientError', () => seen.push('clientError'));
        server.on('proxyProtocolDrop', (reason: string) => seen.push(`drop ${reason}`));
        const stream = new Duplex({ read() {} });
        // only the hand-on removes these
        stream.on('removeListener', (name: string | symbol) => {
          if (name === event) stream.destroy(new Error('aborted'));
        });
        server.emit('connection', stream);
        stream.push(V1_HEADER);
        await until(() => seen.length > 0);
        await turns();
        assert.deepEqual(seen, ['drop reset']);
        assert.deepEqual(stream.eventNames(), ['removeListener']);
        assert.deepEqual(inspectState(server), { pending: 0, links: 0 });
        server.close();
      });
    }
  }
});

test('a throwing setup hook ends the hold before the deadline, even when readable registration was deferred', async () => {
  const result = await runNode(`
    const net = require('node:net');
    const { Duplex } = require('node:stream');
    const { attach } = require('@kldzj/proxy-protocol');
    const server = attach(net.createServer(), { from: 'anywhere', strict: false, headerTimeout: 10 });
    const seen = [];
    process.on('uncaughtException', (e) => seen.push('uncaught ' + e.message));
    server.on('connection', (s) => seen.push('handed on ' + s.name));
    server.on('proxyProtocolError', (e, s) => seen.push([s.name, e.code, s.destroyed].join(' ')));
    server.on('proxyProtocolDrop', (reason, s) => seen.push('drop ' + s.name));
    for (const name of ['error', 'close', 'end', 'readable', 'deferred']) {
      const s = new Duplex({ read() {} });
      s.name = name;
      if (name === 'deferred') s.pause();
      let thrown = false;
      s.on('newListener', (event) => {
        if (thrown || event !== (name === 'deferred' ? 'readable' : name)) return;
        thrown = true;
        throw new Error(name);
      });
      try { server.emit('connection', s); } catch (e) { seen.push('threw ' + e.message); }
    }
    setTimeout(() => { server.close(); console.log(JSON.stringify(seen.sort())); }, 50);
  `);
  assert.equal(result.stderr, '');
  const events = ['error', 'close', 'end', 'readable'];
  assert.deepEqual(JSON.parse(result.stdout), [
    ...events.map((event) => `threw ${event}`), 'uncaught deferred',
    ...[...events, 'deferred'].map((event) => `${event} unsupported true`),
  ].sort());
});

test("a throwing 'data' listener stops the read without handing on a partial stream at the deadline", async () => {
  for (const buffered of [true, false]) {
    const server = attach(net.createServer(), { from: 'anywhere', strict: false, headerTimeout: 10 });
    const stream = new Duplex({ read() {} });
    const failure = new Error('observing a read');
    const seen: string[] = [];
    server.on('connection', () => seen.push('handed on'));
    server.on('proxyProtocolError', (error: { code: string; received: Buffer }) => seen.push(`${error.code} ${error.received.toString()}`));
    server.on('proxyProtocolDrop', (reason: string) => seen.push(reason));
    stream.pause();
    let reads = 0;
    stream.on('data', () => {
      if (++reads === 2) throw failure;
    });
    try {
      if (!buffered) server.emit('connection', stream);
      // The second read consumes bytes before it throws. No further read should run the listener again.
      stream.push(buffered ? 'PR' : V1_HEADER);
      assert.throws(() => buffered ? server.emit('connection', stream) : stream.emit('readable'), (error) => error === failure);
      assert.deepEqual(inspectState(server), { pending: 0, links: 0 });
      assert.ok(stream.destroyed);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.deepEqual(seen, ['unsupported P']);
      assert.equal(reads, 2);
      assert.deepEqual(stream.eventNames(), ['data']);
    } finally {
      stream.destroy();
      server.close();
    }
  }
});

test("a stream that throws again during cleanup keeps its first error and none of the library's listeners", async () => {
  for (const setup of [true, false]) {
    const server = attach(net.createServer(), { from: 'anywhere' });
    const stream = new Duplex({ read() {} });
    const seen = outcomes(server);
    const first = new Error('first');
    let attempts = 0;
    stream.on('newListener', (event) => {
      if (setup && event === 'error') throw ++attempts === 1 ? first : new Error('guard');
    });
    stream.on('removeListener', (event) => {
      if (event === 'readable') throw new Error('cleanup');
    });
    try {
      if (!setup) {
        stream.pause();
        stream.on('data', () => { throw first; });
        server.emit('connection', stream);
        stream.push(V1_HEADER);
      }
      assert.throws(() => setup ? server.emit('connection', stream) : stream.emit('readable'), (error) => error === first);
      await turns();
      assert.ok(stream.destroyed);
      assert.deepEqual(seen, ['error unsupported']);
      assert.deepEqual(inspectState(server), { pending: 0, links: 0 });
      assert.deepEqual(stream.eventNames().sort(), setup ? ['newListener', 'removeListener'] : ['data', 'newListener', 'removeListener']);
    } finally {
      stream.destroy();
      server.close();
    }
  }
});

test('a throwing hook as a TLS server adds its link listener leaves no pending socket or link', async () => {
  for (const forwarded of [false, true]) {
    const server = attach(tls.createServer(), { from: 'anywhere' });
    const reader = attach(net.createServer(), { from: 'anywhere' });
    const stream = new Duplex({ read() {} });
    const failure = new Error('adding the link listener');
    const seen = outcomes(server);
    const addresses: (string | undefined)[] = [];
    server.on('proxyProtocolError', (_error, socket: net.Socket) => addresses.push(socket.remoteAddress));
    try {
      stream.push(V1_HEADER);
      if (forwarded) reader.emit('connection', stream);
      let closes = 0;
      stream.on('newListener', (event) => {
        // A forwarded stream has no hold listener. The error guard may throw again during cleanup.
        if (event === 'close' && ++closes === (forwarded ? 1 : 2)) throw failure;
        if (forwarded && event === 'error') throw new Error('adding the guard');
      });
      assert.throws(() => server.emit('connection', stream), (error) => error === failure);
      await turns();
      assert.deepEqual(inspectState(server), { pending: 0, links: 0 });
      assert.ok(stream.destroyed);
      assert.deepEqual(seen, ['error unsupported']);
      assert.deepEqual(addresses, [forwarded ? VISITOR.address : undefined]);
      assert.deepEqual(stream.eventNames(), ['newListener']);
    } finally {
      stream.destroy();
      reader.close();
      server.close();
    }
  }
});

for (const read of [true, false]) {
  test(`a previous socket's throwing cleanup hook leaves the next ${read ? 'forwarded' : 'new'} TLS connection intact`, () => {
    const server = attach(tls.createServer(), { from: 'anywhere' });
    const reader = attach(net.createServer(), { from: 'anywhere' });
    const make = () => new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, done) => done() });
    const earlier = make();
    const raw = make();
    const failure = new Error('removing an earlier listener');
    try {
      earlier.push(V1_HEADER);
      server.emit('connection', earlier);
      earlier.destroy();
      earlier.on('removeListener', (event) => {
        if (event === 'close') throw failure;
      });
      const seen = outcomes(server);
      raw.push(V1_HEADER);
      if (read) reader.emit('connection', raw);
      assert.throws(() => server.emit('connection', raw), (error) => error === failure);
      assert.ok(!raw.destroyed);
      assert.deepEqual(seen, ['handed on']);
      assert.ok(proxyHeader(raw));
      assert.deepEqual(inspectState(server), { pending: 0, links: 1 });
    } finally {
      raw.destroy();
      earlier.destroy();
      reader.close();
      server.close();
    }
    assert.deepEqual(inspectState(server), { pending: 0, links: 0 });
  });
}

for (const parent of [true, false]) {
  test(`a previous socket's throwing cleanup hook leaves the current TLS handoff intact ${parent ? 'with' : 'without'} a parent`, () => {
    const server = attach(tls.createServer(), { from: 'anywhere' });
    const reader = attach(net.createServer(), { from: 'anywhere' });
    const earlier = new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, done) => done() });
    const raw = new Duplex({ read() {} });
    const secure = Object.assign(new net.Socket(), { encrypted: true }, parent ? { socket: raw } : {});
    const failure = new Error('removing an earlier listener');
    const seen: unknown[] = [];
    try {
      earlier.push(V1_HEADER);
      server.emit('connection', earlier);
      earlier.destroy();
      earlier.on('removeListener', (event) => {
        if (event === 'close') throw failure;
      });
      raw.push(V1_HEADER);
      reader.emit('connection', raw);
      server.on('secureConnection', (socket) => seen.push(proxyHeader(socket)));
      assert.throws(() => server.emit('secureConnection', secure), (error) => error === failure);
      assert.deepEqual(seen, [parent ? proxyHeader(raw) : undefined]);
      assert.deepEqual(inspectState(server), { pending: 0, links: 0 });
    } finally {
      secure.destroy();
      raw.destroy();
      earlier.destroy();
      reader.close();
      server.close();
    }
  });
}

for (const kind of KINDS) {
  test(`${kind}: a stream whose hook closes the server while the library links it to its TLSSocket keeps no listener or link`, async () => {
    const s = await serveTls(kind, { from: 'anywhere' });
    const reasons: string[] = [];
    s.server.on('proxyProtocolDrop', (reason: string) => reasons.push(reason));
    try {
      // the second 'close' listener is the link's
      const stream = new Duplex({ emitClose: false, read() {} });
      let closes = 0;
      const hook = (event: string | symbol): void => {
        if (event === 'close' && ++closes === 2) s.server.close();
      };
      stream.on('newListener', hook);
      s.server.emit('connection', stream);
      stream.push(V1_HEADER);
      await until(() => reasons.length > 0);
      await turns();
      assert.deepEqual(reasons, ['server-closed']);
      assert.deepEqual(stream.eventNames(), ['newListener']);
      assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
    } finally {
      await s.close();
    }
  });

  test(`${kind}: a connection dropped while the library sweeps out an earlier one is not linked, and gets no header`, async () => {
    const s = await serveTls(kind, { from: 'anywhere' });
    const reasons: string[] = [];
    s.server.on('proxyProtocolDrop', (reason: string) => reasons.push(reason));
    try {
      // handed on, then destroyed without a 'close', so its link stays until a sweep
      const earlier = new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, callback) => callback() });
      s.server.emit('connection', earlier);
      earlier.push(V1_HEADER);
      await until(() => s.handed.includes(earlier as unknown as net.Socket));
      earlier.destroy();
      earlier.on('removeListener', (event: string | symbol) => {
        if (event === 'close') s.server.close();
      });
      const next = new Duplex({ read() {} });
      s.server.emit('connection', next);
      next.push(V1_HEADER);
      await until(() => reasons.length > 0);
      await turns();
      assert.deepEqual(reasons, ['server-closed']);
      assert.equal(proxyHeader(next), undefined);
      assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
    } finally {
      await s.close();
    }
  });
}

test('close() lets every held connection go and closes the server even when a stream hook throws, then throws its error', async () => {
  const server = attach(net.createServer(), { from: 'anywhere' });
  const reasons: string[] = [];
  server.on('proxyProtocolDrop', (reason: string) => reasons.push(reason));
  const streams = [0, 1].map(() => new Duplex({ read() {} }));
  for (const stream of streams) server.emit('connection', stream);
  let thrown = false;
  streams[0]!.on('removeListener', () => {
    if (thrown) return;
    thrown = true;
    throw new Error('hook failed');
  });
  const closed = new Promise<void>((resolve) => server.once('close', () => resolve()));
  assert.throws(() => server.close(), { message: 'hook failed' });
  await bounded(closed, 2_000, "the server's 'close'");
  assert.deepEqual(reasons, ['server-closed', 'server-closed']);
  assert.ok(streams.every((stream) => stream.destroyed));
  assert.deepEqual(inspectState(server), { pending: 0, links: 0 });
});

const SERVERS = {
  net: () => net.createServer(),
  http: () => http.createServer(),
  tls: () => tls.createServer({ key: KEY, cert: CERT }),
  https: () => https.createServer({ key: KEY, cert: CERT }),
  h2: () => http2.createSecureServer({ key: KEY, cert: CERT }),
};

/** Records the outcome of each connection the server gets. */
function outcomes(server: net.Server): string[] {
  const seen: string[] = [];
  server.prependListener('connection', () => seen.push('handed on'));
  server.on('proxyProtocolError', (error: { code: string }) => seen.push(`error ${error.code}`));
  server.on('proxyProtocolDrop', (reason: string) => seen.push(`drop ${reason}`));
  server.on('tlsClientError', () => {});
  return seen;
}

test("two hooks, one destroying the stream with an error as its 'close' listener goes and one emitting an 'error' as the next 'error' listener comes, leave one drop and nothing uncaught", async () => {
  const uncaught = watchUncaught();
  try {
    for (const [kind, create] of Object.entries(SERVERS)) {
      const server = attach(create(), { from: 'anywhere' });
      const seen = outcomes(server);
      const stream = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
      let adds = 0;
      stream.on('removeListener', (event: string | symbol) => {
        if (event === 'close' && !stream.destroyed) stream.destroy(new Error('aborted'));
      });
      stream.on('newListener', (event: string | symbol) => {
        if (event === 'error' && ++adds === 2) stream.emit('error', new Error('emitted by a hook'));
      });
      server.emit('connection', stream);
      stream.push(V1_HEADER);
      await turns(5);
      assert.deepEqual(seen, ['drop reset'], kind);
      assert.deepEqual(uncaught.list, [], kind);
      assert.ok(stream.destroyed, kind);
      assert.deepEqual(stream.eventNames(), ['removeListener', 'newListener'], kind);
      assert.deepEqual(inspectState(server), { pending: 0, links: 0 }, kind);
      server.close();
    }
  } finally {
    uncaught.stop();
  }
});

const FIXTURES = join(__dirname, '..', '..', 'test', 'fixtures');

// Address properties on a stream passed in by the app.
const ADDRESSED = { remoteAddress: '192.0.2.1', remotePort: 4555, localAddress: '192.0.2.2', localPort: 443 };

test("a stream whose _destroy fails, at once or later, after its hook closes the server or destroys it as the library hands it on, has its error heard", async () => {
  const uncaught = watchUncaught();
  try {
    for (const [kind, create] of Object.entries(SERVERS)) {
      const actions = ['close', 'destroy', ...(kind === 'http' || kind === 'https' ? ['closeAllConnections'] : [])];
      for (const failing of ['later', 'at once']) {
        for (const action of actions) {
          const server = attach(create(), { from: 'anywhere' });
          const seen = outcomes(server);
          const stream = Object.assign(
            new Duplex({
              read() {},
              write: (_chunk, _encoding, callback) => callback(),
              destroy: (_error, callback) => (failing === 'later' ? setImmediate(callback, new Error('destroy failed')) : callback(new Error('destroy failed'))),
            }),
            ADDRESSED,
          );
          let once = true;
          // only the hand-on removes the library's 'error' listener while the stream is open
          stream.on('removeListener', (event: string | symbol) => {
            if (event !== 'error' || !once) return;
            once = false;
            if (action === 'destroy') stream.destroy();
            else (server as unknown as Record<string, () => void>)[action]!();
          });
          server.emit('connection', stream);
          stream.push(V1_HEADER);
          await turns(8);
          const what = `${kind}, _destroy fails ${failing}, ${action}`;
          // a _destroy that fails at once leaves the stream failed by the time the library looks
          const reason = action !== 'destroy' ? 'server-closed' : failing === 'later' ? 'destroyed' : 'reset';
          assert.deepEqual(seen, [`drop ${reason}`], what);
          assert.deepEqual(uncaught.list, [], what);
          assert.ok(stream.destroyed, what);
          assert.deepEqual(inspectState(server), { pending: 0, links: 0 }, what);
          server.close();
        }
      }
    }
  } finally {
    uncaught.stop();
  }
});

test("a hook that emits an 'error' as the library's guard comes, with no 'error' listener there, throws it as without the library, and the stream's own error is still heard", async () => {
  const result = await runNode(`
    const { readFileSync } = require('node:fs');
    const { join } = require('node:path');
    const { Duplex } = require('node:stream');
    const { attach } = require('@kldzj/proxy-protocol');
    const tlsOptions = { key: readFileSync(join(${JSON.stringify(FIXTURES)}, 'key.pem')), cert: readFileSync(join(${JSON.stringify(FIXTURES)}, 'cert.pem')) };
    const make = {
      net: () => require('node:net').createServer(),
      http: () => require('node:http').createServer(),
      tls: () => require('node:tls').createServer(tlsOptions),
      https: () => require('node:https').createServer(tlsOptions),
      h2: () => require('node:http2').createSecureServer(tlsOptions),
    };
    const seen = {};
    let kind;
    process.on('uncaughtException', (e) => seen[kind].push('uncaught ' + e.message));
    const next = (kinds) => {
      if (kinds.length === 0) return console.log(JSON.stringify(seen));
      kind = kinds[0];
      seen[kind] = [];
      const server = attach(make[kind](), { from: 'anywhere' });
      server.on('proxyProtocolDrop', (reason) => seen[kind].push('drop ' + reason));
      server.on('tlsClientError', () => {});
      const stream = Object.assign(new Duplex({ read() {}, write: (c, e, callback) => callback() }), ${JSON.stringify(ADDRESSED)});
      let adds = 0;
      let once = true;
      stream.on('newListener', (event) => {
        if (event === 'error' && ++adds === 2) stream.emit('error', new Error('emitted by a hook'));
      });
      // only the hand-on removes the library's 'error' listener while the stream is open
      stream.on('removeListener', (event) => {
        if (event !== 'error' || !once) return;
        once = false;
        stream.destroy(new Error('its own'));
      });
      server.emit('connection', stream);
      // The library hands the stream on in the 'readable' event the push brings, where the hook's error is thrown,
      // uncaught, as one thrown in a listener of Node's own would be.
      stream.push(${JSON.stringify(V1_HEADER.toString('latin1'))});
      const turns = (n, then) => (n === 0 ? then() : setImmediate(() => turns(n - 1, then)));
      turns(8, () => {
        seen[kind].push(stream.destroyed ? 'destroyed' : 'open');
        server.close();
        next(kinds.slice(1));
      });
    };
    next(Object.keys(make));
  `);
  assert.equal(result.stderr, '');
  // the drop comes first, from a finally the thrown error passes through
  const each = ['drop reset', 'uncaught emitted by a hook', 'destroyed'];
  assert.deepEqual(JSON.parse(result.stdout), { net: each, http: each, tls: each, https: each, h2: each });
});

test("on a TLS server, an 'error' a hook emits as the library unlinks a stream it drops leaves the stream destroyed", async () => {
  const uncaught = watchUncaught();
  try {
    for (const kind of ['tls', 'https', 'h2'] as const) {
      const server = attach(SERVERS[kind](), { from: 'anywhere' });
      const seen = outcomes(server);
      const stream = Object.assign(new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() }), ADDRESSED);
      let armed = false;
      stream.on('removeListener', (event: string | symbol) => {
        if (event === 'error' && !armed) {
          armed = true;
          server.close();
        } else if (event === 'close' && armed) {
          armed = false;
          stream.emit('error', new Error('emitted by a hook'));
        }
      });
      server.emit('connection', stream);
      stream.push(V1_HEADER);
      await turns(8);
      assert.deepEqual(seen, ['drop server-closed'], kind);
      assert.ok(stream.destroyed, kind);
      assert.deepEqual(uncaught.list, [], kind);
      assert.deepEqual(inspectState(server), { pending: 0, links: 0 }, kind);
    }
  } finally {
    uncaught.stop();
  }
});

test("a connection that arrives while close() runs is dropped as server-closed, before the 'close' event and every callback, nested calls included", async (t) => {
  for (const [kind, create] of Object.entries(SERVERS)) {
    for (const how of ["from the server's 'newListener' hook", "from a held stream's hook, after a nested close()", "from the server's 'newListener' hook, during a nested close()"]) {
      await t.test(`${kind}, ${how}`, async () => {
        const server = attach(create(), { from: 'anywhere' });
        const seen: string[] = [];
        const a = Object.assign(new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() }), ADDRESSED);
        const b = Object.assign(new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() }), ADDRESSED, { remotePort: 4556 });
        server.prependListener('connection', (socket: Duplex) => seen.push(`${socket === a ? 'A' : 'B'} handed on`));
        server.on('proxyProtocolDrop', (reason: string, socket: Duplex) => seen.push(`${socket === a ? 'A' : 'B'} drop ${reason}`));
        server.on('tlsClientError', () => {});
        server.on('close', () => seen.push('close'));
        server.listen(0, HOST);
        await once(server, 'listening');
        if (!how.includes('nested')) {
          server.on('newListener', (event: string | symbol) => {
            if (event === 'close') server.emit('connection', b);
          });
        } else {
          server.emit('connection', a);
          let once = true;
          a.on('removeListener', (event: string | symbol) => {
            if (event !== 'end' || !once) return;
            once = false;
            server.close((error?: NodeJS.ErrnoException) => seen.push(`nested callback ${error?.code}`));
            if (!how.endsWith('during a nested close()')) server.emit('connection', b);
          });
          // Node has queued its 'close' by the time the nested close() adds its callback
          let closeListeners = 0;
          if (how.endsWith('during a nested close()')) {
            server.on('newListener', (event: string | symbol) => {
              if (event === 'close' && ++closeListeners === 2) server.emit('connection', b);
            });
          }
        }
        server.close((error?: Error) => seen.push(`callback ${error}`));
        await turns();
        b.push(V1_HEADER);
        await turns();
        const nested = how.includes('nested');
        const drops = nested ? ['A drop server-closed', 'B drop server-closed'] : ['B drop server-closed'];
        const callbacks = nested ? ['callback undefined', 'nested callback ERR_SERVER_NOT_RUNNING'] : ['callback undefined'];
        // Node emits 'close' once for each close() call
        const closes = nested ? ['close'] : [];
        assert.deepEqual(seen, [...drops, 'close', ...callbacks, ...closes]);
        assert.ok(b.destroyed);
        assert.deepEqual(inspectState(server), { pending: 0, links: 0 });
      });
    }
  }
});

test('a connection that a stream hook brings in while close() or closeAllConnections() on http closes the connections is dropped as server-closed', async () => {
  for (const method of ['close', 'closeAllConnections'] as const) {
    const server = attach(http.createServer((_req, res) => res.end('ok')), { from: 'anywhere' });
    const seen = outcomes(server);
    server.on('close', () => seen.push('close'));
    server.listen(0, HOST);
    await once(server, 'listening');
    const b = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
    const a = new Duplex({
      read() {},
      write: (_chunk, _encoding, callback) => callback(),
      destroy: (error, callback) => {
        server.emit('connection', b);
        callback(error);
      },
    });
    server.emit('connection', a);
    a.push(Buffer.concat([V1_HEADER, Buffer.from('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n')]));
    await turns();
    if (method === 'close') server.close(() => seen.push('callback'));
    else server.closeAllConnections();
    await turns();
    b.push(V1_HEADER);
    await turns();
    const end = method === 'close' ? ['close', 'callback'] : [];
    assert.deepEqual(seen, ['handed on', 'drop server-closed', ...end], method);
    assert.ok(b.destroyed, method);
    assert.deepEqual(inspectState(server), { pending: 0, links: 0 }, method);
    server.close();
  }
});

test("a stream that fails before it is passed on, or closes while it is held, keeps the library's 'error' guard until its drop is out", async () => {
  for (const [kind, create] of Object.entries(SERVERS)) {
    for (const when of ['failed before', 'closed while held']) {
      const server = attach(create(), { from: 'anywhere' });
      const seen = outcomes(server);
      const stream = new Duplex({ read() {} });
      const watch = (): void => {
        stream.on('removeListener', (event: string | symbol) => {
          if (event === 'error') seen.push('error listener off');
        });
      };
      if (when === 'failed before') {
        stream.destroy(new Error('failed'));
        watch();
        server.emit('connection', stream);
      } else {
        server.emit('connection', stream);
        await turns(1);
        watch();
        stream.destroy();
      }
      await turns();
      const expected = when === 'failed before' ? ['drop reset'] : ['error listener off', 'drop destroyed'];
      assert.deepEqual(seen, [...expected, 'error listener off'], `${kind}, ${when}`);
      assert.deepEqual(inspectState(server), { pending: 0, links: 0 }, `${kind}, ${when}`);
      server.close();
    }
  }
});

test("a stream that ended before it is passed on, whose hook emits an 'error' as the library's guard comes, throws that error to the caller and is still dropped once", async () => {
  for (const [kind, create] of Object.entries(SERVERS)) {
    const server = attach(create(), { from: 'anywhere' });
    const seen = outcomes(server);
    const stream = new Duplex({ autoDestroy: false, read() {} });
    stream.push(null);
    stream.resume();
    await new Promise((resolve) => stream.once('end', resolve));
    stream.on('newListener', (event: string | symbol) => {
      if (event === 'error') stream.emit('error', new Error('emitted by a hook'));
    });
    assert.throws(() => server.emit('connection', stream), { message: 'emitted by a hook' }, kind);
    await turns();
    assert.deepEqual(seen, ['drop closed'], kind);
    assert.ok(stream.destroyed, kind);
    assert.deepEqual(inspectState(server), { pending: 0, links: 0 }, kind);
    server.close();
  }
});

test('a stream hook that throws while the library lets go of the stream leaves the error or drop it was given', async () => {
  const result = await runNode(`
    const net = require('node:net');
    const { Duplex } = require('node:stream');
    const { attach } = require('@kldzj/proxy-protocol');
    const seen = [];
    process.on('uncaughtException', (e) => seen.push('uncaught ' + e.message));
    const server = attach(net.createServer(), { from: 'anywhere' });
    server.on('proxyProtocolError', (e, s) => seen.push(s.name + ' error ' + e.code));
    server.on('proxyProtocolDrop', (reason, s) => seen.push(s.name + ' drop ' + reason));
    const streams = ['garbage', 'destroyed'].map((name) => {
      const stream = new Duplex({ read() {} });
      stream.name = name;
      server.emit('connection', stream);
      let thrown = false;
      // only the library removes a 'close' listener
      stream.on('removeListener', (event) => {
        if (event !== 'close' || thrown) return;
        thrown = true;
        throw new Error('hook of ' + name);
      });
      return stream;
    });
    // The library decides in the 'readable' event the push brings, where the hook's error is thrown, uncaught.
    streams[0].push('PROXY nonsense\\r\\n');
    streams[1].destroy();
    const turns = (n, then) => (n === 0 ? then() : setImmediate(() => turns(n - 1, then)));
    turns(5, () => console.log(JSON.stringify({ seen: seen.sort(), destroyed: streams.map((s) => s.destroyed) })));
  `);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    seen: ['destroyed drop destroyed', 'garbage error malformed', 'uncaught hook of destroyed', 'uncaught hook of garbage'],
    destroyed: [true, true],
  });
});

test("a stream hook that throws as the library takes a listener off to hand the stream on throws after the hand-on, which still happens once, with none of the library's listeners left", async () => {
  const result = await runNode(`
    const net = require('node:net');
    const { Duplex } = require('node:stream');
    const { attach } = require('@kldzj/proxy-protocol');
    const seen = [];
    process.on('uncaughtException', (e) => seen.push('uncaught ' + e.message));
    const server = attach(net.createServer(), { from: 'anywhere' });
    server.on('connection', (s) => seen.push(s.name + ' handed on ' + s.read()));
    server.on('proxyProtocolError', (e, s) => seen.push(s.name + ' error ' + e.code));
    server.on('proxyProtocolDrop', (reason, s) => seen.push(s.name + ' drop ' + reason));
    const streams = [];
    for (const event of ['readable', 'end', 'close', 'error']) {
      for (const when of ['held', 'buffered']) {
        const stream = new Duplex({ read() {}, write: (c, e, done) => done() });
        stream.name = event + ' ' + when;
        let thrown = false;
        stream.on('removeListener', (removed) => {
          if (removed !== event || thrown) return;
          thrown = true;
          throw new Error('hook of ' + stream.name);
        });
        if (when === 'buffered') stream.push('PROXY UNKNOWN\\r\\nA');
        try {
          server.emit('connection', stream);
        } catch (e) {
          seen.push('threw ' + e.message);
        }
        if (when === 'held') stream.push('PROXY UNKNOWN\\r\\nA');
        streams.push(stream);
      }
    }
    const turns = (n, then) => (n === 0 ? then() : setImmediate(() => turns(n - 1, then)));
    turns(5, () => {
      const left = streams.filter((s) => ['readable', 'end', 'close', 'error'].some((e) => s.listeners(e).some((f) => /^on(Readable|End|Close|Error)$/.test(f.name))));
      console.log(JSON.stringify({ seen: seen.sort(), left: left.map((s) => s.name) }));
    });
  `);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    seen: [
      'close buffered handed on A',
      'close held handed on A',
      'end buffered handed on A',
      'end held handed on A',
      'error buffered handed on A',
      'error held handed on A',
      'readable buffered handed on A',
      'readable held handed on A',
      'threw hook of close buffered',
      'threw hook of end buffered',
      'threw hook of error buffered',
      'uncaught hook of close held',
      'uncaught hook of end held',
      'uncaught hook of error held',
      'uncaught hook of readable held',
    ],
    left: [],
  });
});

test('a server closed by a stream hook while the library hands the stream on drops it as server-closed, and its request is never served', async () => {
  for (const removed of ['end', 'close', 'error']) {
    for (const method of ['close', 'closeAllConnections'] as const) {
      const name = `${method}() as the '${removed}' listener goes`;
      const server = attach(
        http.createServer((_req, res) => res.end('ok')),
        { from: 'anywhere' },
      );
      const seen = outcomes(server);
      server.on('request', () => seen.push('request'));
      let called = false;
      server.prependListener('connection', () => {});
      const emit = server.emit;
      server.emit = function (this: http.Server, event: string | symbol, socket?: unknown) {
        if (event === 'connection') {
          (socket as net.Socket).on('removeListener', (gone: string | symbol) => {
            if (gone !== removed || called) return;
            called = true;
            server[method]();
          });
        }
        return Reflect.apply(emit, this, arguments) as boolean;
      } as typeof server.emit;
      const port = await listen(server);
      try {
        const client = await send(port, [Buffer.concat([V1_HEADER, request('GET', Buffer.alloc(0))])]);
        await bounded(client.closed, 5_000, name);
        await turns();
        assert.deepEqual(seen, ['drop server-closed'], name);
        assert.equal(client.received().length, 0, name);
        assert.deepEqual(inspectState(server), { pending: 0, links: 0 }, name);
      } finally {
        if (server.listening) await close(server);
      }
    }
  }
});

for (const kind of KINDS) {
  test(`${kind}: close() lets go of what a stream hook run during it holds or destroys, before its callback`, async () => {
    for (const addressed of [true, false]) {
      const name = addressed ? 'streams with addresses' : 'streams without addresses';
      const server = attach(SERVERS[kind](), { from: 'anywhere' });
      const seen = outcomes(server);
      server.on('close', () => seen.push('server closed'));
      // handed on and later destroyed without a 'close', so their links stay until a sweep
      const [a, b] = [0, 1].map((i) => {
        const stream = new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, callback) => callback() });
        if (addressed) Object.assign(stream, { remoteAddress: HOST, remotePort: 4343 + i, localAddress: HOST, localPort: 443 });
        server.emit('connection', stream);
        stream.push(V1_HEADER);
        return stream;
      }) as [Duplex, Duplex];
      await turns();
      b.destroy();
      const extra = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
      b.on('removeListener', (event: string | symbol) => {
        if (event !== 'close') return;
        a.destroy();
        server.emit('connection', extra);
      });
      await new Promise<void>((resolve) => server.close(() => resolve()));
      seen.push('callback');
      assert.deepEqual(seen, ['handed on', 'handed on', 'drop server-closed', 'server closed', 'callback'], name);
      assert.deepEqual(inspectState(server), { pending: 0, links: 0 }, name);
      assert.ok(extra.destroyed, name);
      extra.push(V1_HEADER);
      await turns();
      assert.equal(seen.length, 5, name);
    }
  });
}

// Every combination of a stream hook, an action in it and a driver, with the 'error' nothing listens for thrown. A case
// whose hook never runs its action, or whose driver never runs, shows less, so each part counts those that do and holds
// those counts. The hooks on the guard's removal run in a few cases more or fewer from run to run, as the guard goes on
// a later turn for a stream whose destroy fails later, so those counts are floors.

type Part = 'net' | 'tls' | 'tls-addressed' | 'pairs' | 'sweep';

interface Reach {
  total: number;
  hooked: number;
  driven: number;
  reached: number;
}

/** Runs one part of test/reentry-sweep.ts in its own process. */
function sweep(which: Part): Promise<Reach & { failures: string[] }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [join(__dirname, 'reentry-sweep.js'), which], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr}`));
      else resolve(JSON.parse(stdout) as Reach & { failures: string[] });
    });
  });
}

async function sweeps(t: TestContext, which: Part, expected: Reach): Promise<void> {
  const { failures, ...reach } = await sweep(which);
  t.diagnostic(`of ${reach.total} cases, ${reach.hooked} ran their hooks' actions, ${reach.driven} their driver, ${reach.reached} both`);
  assert.ok(failures.length === 0, `${failures.length} kinds of failure:\n${failures.join('\n')}`);
  assert.deepEqual({ total: reach.total, driven: reach.driven }, { total: expected.total, driven: expected.driven });
  assert.ok(reach.hooked >= expected.hooked && reach.reached >= expected.reached, `${JSON.stringify(reach)} reaches less than ${JSON.stringify(expected)}`);
}

test('streams whose hooks re-enter the library while a net server holds them get one outcome and keep none of its listeners', (t) =>
  sweeps(t, 'net', { total: 23_520, hooked: 20_050, driven: 23_055, reached: 19_580 }));

test('on a TLS server, streams with a header whose hooks re-enter the library leave no link behind', (t) =>
  sweeps(t, 'tls', { total: 11_424, hooked: 8_500, driven: 11_190, reached: 8_270 }));

test('on a TLS server, injected streams with address properties leave no link behind either', (t) =>
  sweeps(t, 'tls-addressed', { total: 11_424, hooked: 8_500, driven: 11_190, reached: 8_270 }));

test("a hook that breaks the stream as a listener goes, and another that emits an 'error' as the guard comes, leave one outcome", (t) =>
  sweeps(t, 'pairs', { total: 3_276, hooked: 2_290, driven: 3_101, reached: 2_150 }));

test('a handed-on stream whose hook re-enters the library when a TLS server sweeps it out leaves the next connection one outcome', (t) =>
  sweeps(t, 'sweep', { total: 588, hooked: 588, driven: 588, reached: 588 }));
