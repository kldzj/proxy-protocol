import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import tls from 'node:tls';
import { attach, inspectState } from '../src/attach';
import { proxyHeader } from '../src/socket';
import { v1 } from './encode';
import { bounded, close, collectWarnings, drops, errors, HOST, LISTED, listen, parseResponse, readAll, socketPath, until, V1_HEADER, VISITOR, watchUncaught } from './helpers';
import { CERT, connectPath, EMPTY, GET, HAS_TLS_SOCKET, KEY, KINDS, parsed, sawVisitor, secureExchange, serveTls, settled, WHERE } from './tls-helpers';

// Runs alone in its process, since it changes TLSSocket for the whole process.
// Before 26.14 Node keeps a TLSSocket's raw socket under an internal name. This gives it the documented one, as a
// backport of tlsSocket.socket would.
if (!HAS_TLS_SOCKET) {
  Object.defineProperty(tls.TLSSocket.prototype, 'socket', {
    configurable: true,
    get(this: { _parent?: unknown }) {
      return this._parent;
    },
  });
}

const where = process.platform === 'win32' ? 'a Windows named pipe' : 'a Unix socket';

test(`with tlsSocket.socket on any Node.js version, TLS sockets on ${where} get the header, and nothing warns`, async (t) => {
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
            assert.deepEqual(answer, { remoteAddress: VISITOR.address, remotePort: VISITOR.port });
            sawVisitor(s, i * WHERE[kind].length, VISITOR, parsed(V1_HEADER), `on ${where}`);
          }
          const socket = await connectPath(s.path!);
          socket.write(Buffer.concat([V1_HEADER, GET]));
          await until(() => s.clientErrors.length === 1);
          socket.destroy();
          assert.equal(s.clientErrors[0]!.code, 'ERR_SSL_HTTP_REQUEST');
          assert.equal(s.clientErrors[0]!.remoteAddress, VISITOR.address);
          await settled(s);
          assert.deepEqual(inspectState(s.server), { pending: 0, links: 0 });
        } finally {
          await s.close();
        }
      });
    }
    // emitWarning delivers on the next tick
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(warnings.list, []);
    assert.deepEqual(uncaught.list, []);
  } finally {
    uncaught.stop();
    warnings.stop();
  }
});

// STARTTLS, or a TLS server without the library in front of an attached one.
test('a TLS socket other code makes over a socket an attached server read is that connection to an attached server it reaches', async () => {
  const uncaught = watchUncaught();
  const inside = v1({ family: 'TCP4', source: '6.6.6.6', destination: '198.51.100.9', sourcePort: 6666, destinationPort: 443 });
  try {
    for (const middle of ['a TLS server without the library', 'a TLSSocket the app makes']) {
      for (const strict of [true, false]) {
        const inner = http.createServer((req, res) => res.end(JSON.stringify({ remoteAddress: req.socket.remoteAddress, source: proxyHeader(req.socket)?.source })));
        attach(inner, { from: LISTED, strict });
        const innerErrors = errors(inner);
        const innerDrops = drops(inner);
        const unattached = tls.createServer({ key: KEY, cert: CERT }, (secure) => inner.emit('connection', secure));
        const outer = attach(
          net.createServer((raw) => {
            if (middle === 'a TLS server without the library') return void unattached.emit('connection', raw);
            const secure = new tls.TLSSocket(raw, { isServer: true, key: KEY, cert: CERT });
            secure.on('error', () => {});
            secure.once('secure', () => inner.emit('connection', secure));
          }),
          { from: LISTED },
        );
        const port = await listen(outer);
        try {
          for (const [what, sent, status] of [['a request', EMPTY, 200], ['a second header and a request', inside, 400]] as const) {
            const name = `${middle}, strict ${strict}, ${what}`;
            const client = net.connect(port, HOST);
            await once(client, 'connect');
            client.write(V1_HEADER);
            const secure = tls.connect({ socket: client, servername: 'localhost', ca: CERT });
            secure.on('error', () => {});
            try {
              await bounded(once(secure, 'secureConnect'), 5_000, `${name} handshake`);
              // GET requests Connection: close. Let the server answer before starting TLS shutdown on the client.
              secure.write(Buffer.concat([sent, GET]));
              const response = parseResponse(await bounded(readAll(secure), 5_000, `${name} response`));
              assert.equal(response.status, status, name);
              if (status === 200) assert.deepEqual(response.body, { remoteAddress: VISITOR.address, source: VISITOR }, name);
              assert.deepEqual(innerErrors, [], name);
              assert.deepEqual(innerDrops, [], name);
              assert.deepEqual(inspectState(inner), { pending: 0, links: 0 }, name);
            } finally {
              secure.destroy();
            }
          }
        } finally {
          await close(outer);
          unattached.close();
          await close(inner);
        }
      }
    }
    assert.deepEqual(uncaught.list, []);
  } finally {
    uncaught.stop();
  }
});

test("a TLS socket over a Proxy of a socket an attached server read is closed as unsupported, once, saying why, and its own bytes aren't read as a header", async () => {
  const inside = v1({ family: 'TCP4', source: '6.6.6.6', destination: '198.51.100.9', sourcePort: 6666, destinationPort: 443 });
  const outcomes: string[] = [];
  const inner = attach(net.createServer(), { from: 'anywhere', strict: false });
  inner.on('connection', (s: net.Socket) => outcomes.push(`handed on ${s.remoteAddress}`));
  inner.on('proxyProtocolError', (e: Error & { code: string }) => outcomes.push(`error ${e.code}: ${e.message.split(',')[0]}`));
  const outer = attach(
    net.createServer((raw) => {
      raw.on('error', () => {});
      // what a TLSSocket over the Proxy shows of it
      const secure = Object.assign(new PassThrough(), { encrypted: true, socket: new Proxy(raw, {}) });
      secure.on('error', () => {});
      inner.emit('connection', secure);
      secure.end(Buffer.concat([inside, GET]));
      // once refused, emitted again
      setImmediate(() => inner.emit('connection', secure));
    }),
    { from: LISTED },
  );
  const port = await listen(outer);
  try {
    const client = net.connect(port, HOST);
    client.on('error', () => {});
    await once(client, 'connect');
    client.write(V1_HEADER);
    await until(() => outcomes.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    client.destroy();
  } finally {
    await close(outer);
  }
  assert.deepEqual(outcomes, ['error unsupported: The TLS socket is over a Proxy']);
});

test("a TLS socket other code makes over a socket that an attached server still holds is closed as unsupported, saying why, and the visitor's bytes inside TLS aren't read as a header", async () => {
  const inside = v1({ family: 'TCP4', source: '6.6.6.6', destination: '198.51.100.9', sourcePort: 6666, destinationPort: 443 });
  for (const shape of ["in a 'readable' listener after the library's", "as the library takes its 'readable' listener off"]) {
    const outcomes: string[] = [];
    const inner = http.createServer((req, res) => res.end(String(req.socket.remoteAddress)));
    attach(inner, { from: 'anywhere', strict: false });
    inner.on('proxyProtocolError', (e: Error & { code: string }) => outcomes.push(`error ${e.code}: ${e.message}`));
    const wrap = (raw: net.Socket): void => {
      const secure = new tls.TLSSocket(raw, { isServer: true, key: KEY, cert: CERT });
      secure.on('error', () => {});
      inner.emit('connection', secure);
    };
    const outer = attach(net.createServer(), { from: LISTED });
    const front = net.createServer((raw) => {
      raw.on('error', () => {});
      let wrapped = false;
      if (shape.startsWith('as the library')) {
        raw.on('removeListener', (event: string) => {
          if (event !== 'readable' || wrapped) return;
          wrapped = true;
          wrap(raw);
        });
      }
      outer.emit('connection', raw);
      if (shape.startsWith('in a')) raw.once('readable', () => wrap(raw));
    });
    const port = await listen(front);
    const client = net.connect(port, HOST);
    client.on('error', () => {});
    await once(client, 'connect');
    client.write(V1_HEADER);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const secure = tls.connect({ socket: client, servername: 'localhost', ca: CERT });
    secure.on('error', () => {});
    let text = '';
    secure.on('data', (d: Buffer) => (text += d.toString('latin1')));
    secure.once('secureConnect', () => secure.write(Buffer.concat([inside, GET])));
    await Promise.race([once(secure, 'close'), new Promise((resolve) => setTimeout(resolve, 1_500))]);
    client.destroy();
    front.close();
    outer.close();
    inner.close();
    assert.equal(text.includes('6.6.6.6'), false, shape);
    assert.equal(outcomes.length, 1, shape);
    assert.match(outcomes[0]!, /^error unsupported: The TLS socket was made over a socket that an attached server still holds/, shape);
  }
});
