import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { test } from 'node:test';
import { attach, type ProxyProtocolDropReason } from '../src/attach';
import { ProtocolError } from '../src/errors';
import { v2 } from './encode';
import {
  type Client,
  HOST,
  type Kind,
  LISTED,
  listen,
  parseResponse,
  REQUEST_BODY,
  request,
  send,
  type Served,
  serve,
  serverRead,
  serverSide,
  sha,
  UNLISTED,
  until,
  V1_HEADER,
  V2_HEADER,
  VISITOR,
  close,
  collectWarnings,
  connectionCount,
  delay,
  watchUncaught,
} from './helpers';
import { PIPE_WARNING, serveTls } from './tls-helpers';

const KINDS: Kind[] = ['net', 'http'];
const PAYLOAD = Buffer.from('payload \x00\xff\r\n after the header', 'latin1');
const GET = Buffer.from('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n', 'latin1');

function badCrc(): Buffer {
  const header = v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', source: VISITOR.address, destination: '198.51.100.9', sourcePort: VISITOR.port, destinationPort: 443, crc: true });
  header[16]! ^= 1;
  return header;
}

/** Waits for the connection to be closed with exactly one error, and checks what every error must carry. */
async function rejected(s: Served, client: Client, code: string): Promise<ProtocolError> {
  await client.closed;
  await until(() => s.errors.length > 0);
  await s.settled();
  assert.equal(s.errors.length, 1);
  const [{ error, destroyed, remoteAddress }] = s.errors as [(typeof s.errors)[0]];
  assert.ok(error instanceof ProtocolError);
  assert.equal(error.code, code);
  assert.equal(destroyed, true, 'the socket is destroyed before the error is emitted');
  assert.equal(remoteAddress, HOST, "the error's socket still shows the peer");
  assert.equal(s.app.connections.length, 0, 'the app never sees the connection');
  assert.deepEqual(s.drops, [], 'a rejected connection is not also dropped');
  return error;
}

/** Waits until the server has no connections, then checks that the connection was dropped for `reason` alone. */
async function dropped(s: Served, client: Client, reason: ProxyProtocolDropReason): Promise<void> {
  await client.closed;
  await s.settled();
  await until(() => s.drops.length > 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(s.errors, []);
  assert.equal(s.app.connections.length, 0);
  assert.deepEqual(
    s.drops.map(({ reason, destroyed, remoteAddress }) => ({ reason, destroyed, remoteAddress })),
    [{ reason, destroyed: true, remoteAddress: HOST }],
  );
}

// HAProxy 3.4's TCP health checks with send-proxy, send-proxy-v2, and send-proxy-v2 with proxy-v2-options (CRC32C and an
// empty SSL TLV), captured by scripts/verify-proxies.sh. Each sends its header and resets the connection at once.
const HAPROXY_CHECKS = [
  Buffer.from('PROXY TCP4 10.231.40.21 10.231.40.10 44926 7001\r\n', 'latin1'),
  Buffer.from('0d0a0d0a000d0a515549540a20000000', 'hex'),
  Buffer.from('0d0a0d0a000d0a515549540a2000000f030004889da1df2000050000000000', 'hex'),
];

const RESET_AFTER_SENDING = `
const net = require('node:net');
const [port, hex] = process.argv.slice(1);
const socket = net.connect(Number(port), '127.0.0.1', () => {
  socket.write(Buffer.from(hex, 'hex'), () => setTimeout(() => socket.resetAndDestroy(), 50));
});
socket.on('close', () => process.exit(0));
`;

/**
 * Sends `bytes` from a child process that resets the connection while this process is blocked, so the server accepts a
 * connection that is already gone. Linux hands it over without its peer's address. Returns false where the system
 * dropped it before accept() or kept the address, which leaves nothing to test.
 */
async function resetBeforeAccept(s: { server: net.Server; port: number }, bytes: Buffer): Promise<boolean> {
  // what the server accepted, seen before the library's emit runs
  const accepted: { remoteAddress: string | undefined; localAddress: string | undefined }[] = [];
  const emit = s.server.emit;
  s.server.emit = function (this: net.Server, event: string | symbol, ...args: unknown[]) {
    const socket = args[0] as net.Socket;
    if (event === 'connection') accepted.push({ remoteAddress: socket.remoteAddress, localAddress: socket.localAddress });
    return Reflect.apply(emit, this, [event, ...args]);
  };
  try {
    const child = spawnSync(process.execPath, ['-e', RESET_AFTER_SENDING, String(s.port), bytes.toString('hex')], { timeout: 10_000 });
    assert.equal(child.status, 0, child.stderr.toString());
    if (process.platform === 'linux') {
      await until(() => accepted.length === 1);
      assert.equal(accepted[0]!.remoteAddress, undefined);
      assert.notEqual(accepted[0]!.localAddress, undefined);
      return true;
    }
    await delay(200);
    return accepted.length === 1 && accepted[0]!.remoteAddress === undefined && accepted[0]!.localAddress !== undefined;
  } finally {
    s.server.emit = emit;
  }
}

const NOT_GONE = 'this system does not hand over a connection reset before accept() without its address';

// The TLS sockets over these have no address either, like those of a server on a pipe, which the library warns about.
test("https, from: 'anywhere': HAProxy's TCP checks reset before they are accepted raise no warning about pipes", async (t) => {
  const warnings = collectWarnings();
  const s = await serveTls('https', { from: 'anywhere' });
  try {
    for (const check of HAPROXY_CHECKS) if (!(await resetBeforeAccept(s, check))) return t.skip(NOT_GONE);
    await until(async () => s.handed.length === HAPROXY_CHECKS.length && (await connectionCount(s.server)) === 0);
    // emitWarning delivers on the next tick
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      warnings.list.filter((warning) => warning.code === PIPE_WARNING),
      [],
    );
  } finally {
    warnings.stop();
    await s.close();
  }
});

const within = (ms: number, low: number, high: number, what: string) =>
  assert.ok(ms >= low && ms <= high, `${what} after ${Math.round(ms)} ms, expected ${low} to ${high} ms`);

for (const kind of KINDS) {
  for (const strict of [true, false]) {
    const label = `${kind}, strict ${strict ? 'on' : 'off'}`;

    test(`${label}: a listed peer's valid header sets the visitor's address and the app gets exactly the bytes after it`, async () => {
      const s = await serve(kind, { from: LISTED, strict });
      try {
        if (kind === 'net') {
          await send(s.port, [Buffer.concat([V1_HEADER, PAYLOAD])], { end: true });
          await until(() => s.app.connections[0]?.ended === true);
          const [view] = s.app.connections;
          assert.equal(view!.remoteAddress, VISITOR.address);
          assert.equal(view!.remotePort, VISITOR.port);
          assert.equal(view!.remoteFamily, 'IPv4');
          assert.equal(view!.clientAddress, VISITOR.address);
          assert.equal(view!.header?.version, 1);
          assert.deepEqual(view!.data, PAYLOAD);
        } else {
          const client = await send(s.port, [Buffer.concat([V1_HEADER, request()])]);
          await client.closed;
          const response = parseResponse(client.received());
          assert.equal(response.status, 200);
          assert.equal(response.body.remoteAddress, VISITOR.address);
          assert.equal(response.body.sha, sha(REQUEST_BODY));
          assert.equal(s.app.requests[0]?.remoteAddress, VISITOR.address);
          assert.equal(s.app.requests[0]?.remotePort, VISITOR.port);
        }
        assert.deepEqual(s.errors, []);
      } finally {
        await s.close();
      }
    });

    test(`${label}: a listed peer's broken header is closed as malformed, a bad CRC as checksum`, async () => {
      for (const [bytes, code] of [
        [Buffer.from('PROXY TCP4 203.0.113.7\r\n', 'latin1'), 'malformed'],
        [v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', rawByte13: 0x31 }), 'malformed'],
        [badCrc(), 'checksum'],
      ] as const) {
        const s = await serve(kind, { from: LISTED, strict });
        try {
          const client = await send(s.port, [Buffer.concat([bytes, kind === 'net' ? PAYLOAD : request()])]);
          const error = await rejected(s, client, code);
          assert.deepEqual(error.received.subarray(0, bytes.length), bytes);
        } finally {
          await s.close();
        }
      }
    });

    test(`${label}: a listed peer's v1 line with a tab after PROXY is closed as malformed, whole or split after any byte of PROXY`, async () => {
      const line = 'PROXY\tTCP4 203.0.113.7 198.51.100.9 51234 443\r\n';
      for (const chunks of [[line], ['PRO', line.slice(3)], ['PROXY', line.slice(5)]]) {
        const s = await serve(kind, { from: LISTED, strict });
        try {
          const client = await send(s.port, [...chunks.slice(0, -1), Buffer.concat([Buffer.from(chunks.at(-1)!, 'latin1'), kind === 'net' ? PAYLOAD : request()])]);
          const error = await rejected(s, client, 'malformed');
          assert.deepEqual(error.received.subarray(0, 6), Buffer.from('PROXY\t', 'latin1'), JSON.stringify(chunks));
        } finally {
          await s.close();
        }
      }
    });

    test(`${label}: a listed peer that sends a request without a header is ${strict ? 'closed as missing' : 'answered as a direct connection'}`, async () => {
      const s = await serve(kind, { from: LISTED, strict });
      try {
        const bytes = kind === 'net' ? GET : request();
        const client = await send(s.port, [bytes], { end: kind === 'net' });
        if (strict) {
          const error = await rejected(s, client, 'missing');
          assert.deepEqual(error.received, bytes);
          return;
        }
        if (kind === 'net') {
          await until(() => s.app.connections[0]?.ended === true);
          assert.deepEqual(s.app.connections[0]!.data, bytes);
          assert.equal(s.app.connections[0]!.remoteAddress, HOST);
          assert.equal(s.app.connections[0]!.header, undefined);
        } else {
          await client.closed;
          const response = parseResponse(client.received());
          assert.equal(response.status, 200);
          assert.equal(response.body.remoteAddress, HOST);
          assert.equal(response.body.sha, sha(REQUEST_BODY));
        }
        assert.deepEqual(s.errors, []);
      } finally {
        await s.close();
      }
    });

    test(`${label}: a silent listed peer is ${strict ? 'closed as timeout' : 'handed on'} after headerTimeout`, async () => {
      const s = await serve(kind, { from: LISTED, strict, headerTimeout: 300 });
      // a protocol where the server speaks first
      if (kind === 'net') s.server.on('connection', (socket: net.Socket) => socket.write('220 hello\r\n'));
      try {
        const client = await send(s.port, []);
        if (strict) {
          await rejected(s, client, 'timeout');
          within(performance.now() - client.connectedAt, 200, 1500, 'closed');
          return;
        }
        await until(() => s.app.connections.length === 1);
        within(s.app.connections[0]!.at - client.connectedAt, 200, 1500, 'handed on');
        assert.equal(s.app.connections[0]!.remoteAddress, HOST);
        if (kind === 'net') {
          await until(() => client.received().length > 0);
          within(performance.now() - client.connectedAt, 200, 1500, 'greeting received');
          assert.equal(client.received().toString(), '220 hello\r\n');
        } else {
          client.socket.write(request());
          await client.closed;
          const response = parseResponse(client.received());
          assert.equal(response.status, 200);
          assert.equal(response.body.remoteAddress, HOST);
        }
        assert.deepEqual(s.errors, []);
      } finally {
        await s.close();
      }
    });

    // These bytes must be read before the deadline, so it leaves them time.
    test(`${label}: a listed peer that sends half a header and goes silent is closed as timeout`, async () => {
      for (const half of [V1_HEADER.subarray(0, 20), V2_HEADER.subarray(0, 20)]) {
        const s = await serve(kind, { from: LISTED, strict, headerTimeout: 1_000 });
        try {
          const client = await send(s.port, [half]);
          const error = await rejected(s, client, 'timeout');
          within(performance.now() - client.connectedAt, 900, 2_500, 'closed');
          assert.deepEqual(error.received, half);
        } finally {
          await s.close();
        }
      }
    });

    test(`${label}: a listed peer that sends only the start of a signature and goes silent is ${strict ? 'closed as timeout' : 'handed on with those bytes'}`, async () => {
      // bytes count as a header once they match a whole signature, as for a connection that ends early
      const s = await serve(kind, { from: LISTED, strict, headerTimeout: 1_000 });
      try {
        const client = await send(s.port, ['PRO']);
        if (strict) {
          const error = await rejected(s, client, 'timeout');
          assert.deepEqual(error.received, Buffer.from('PRO'));
          return;
        }
        await until(() => s.app.connections.length === 1);
        within(s.app.connections[0]!.at - client.connectedAt, 900, 2_500, 'handed on');
        assert.equal(s.app.connections[0]!.remoteAddress, HOST);
        if (kind === 'net') {
          client.socket.end('XY');
          await until(() => s.app.connections[0]!.ended);
          assert.deepEqual(s.app.connections[0]!.data, Buffer.from('PROXY'));
        } else {
          client.socket.write('PFIND /echo HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          await client.closed;
          const response = parseResponse(client.received());
          assert.equal(response.status, 200);
          assert.equal(response.body.method, 'PROPFIND');
        }
        assert.deepEqual(s.errors, []);
      } finally {
        await s.close();
      }
    });

    test(`${label}: a listed peer that connects and closes ${strict ? "is dropped as 'closed' and never reaches the app" : 'reaches the app, which sees it end'}`, async () => {
      const s = await serve(kind, { from: LISTED, strict });
      try {
        const client = await send(s.port, [], { end: true });
        if (strict) return await dropped(s, client, 'closed');
        await until(() => s.app.connections[0]?.ended === true);
        assert.equal(s.app.connections[0]!.remoteAddress, HOST);
        await s.settled();
        assert.deepEqual(s.errors, []);
      } finally {
        await s.close();
      }
    });

    test(`${label}: a client reset while its header is half sent is dropped as 'reset', and nothing more comes once headerTimeout has passed`, async () => {
      const s = await serve(kind, { from: LISTED, strict, headerTimeout: 300 });
      try {
        const client = await send(s.port, [V2_HEADER.subarray(0, 20)]);
        await serverRead(client.socket, 20);
        client.socket.resetAndDestroy();
        await dropped(s, client, 'reset');
        // the deadline ends with the connection, so nothing is reported after it either
        await delay(client.connectedAt + 450 - performance.now());
        assert.deepEqual(s.errors, []);
        assert.equal(s.drops.length, 1);
      } finally {
        await s.close();
      }
    });

    test(`${label}: an error's message leaves out the peer's bytes, received has them`, async () => {
      const s = await serve(kind, { from: LISTED, strict });
      try {
        const client = await send(s.port, ['PROXY GARBAGE\r\n']);
        const error = await rejected(s, client, 'malformed');
        assert.ok(!error.message.includes('GARBAGE'), error.message);
        assert.match(error.received.toString('latin1'), /GARBAGE/);
      } finally {
        await s.close();
      }
    });
  }

  test(`${kind}, strict on: an unlisted peer's first byte closes it as untrusted`, async () => {
    for (const first of [Buffer.from('x'), Buffer.concat([V1_HEADER, PAYLOAD])]) {
      const s = await serve(kind, { from: UNLISTED });
      try {
        const client = await send(s.port, [first]);
        const error = await rejected(s, client, 'untrusted');
        assert.equal(error.received[0], first[0]);
        assert.deepEqual(error.received, first.subarray(0, error.received.length));
      } finally {
        await s.close();
      }
    }
  });

  test(`${kind}, strict on: a silent unlisted peer is closed as untrusted at headerTimeout`, async () => {
    const s = await serve(kind, { from: UNLISTED, headerTimeout: 300 });
    try {
      const client = await send(s.port, []);
      const error = await rejected(s, client, 'untrusted');
      within(performance.now() - client.connectedAt, 200, 1500, 'closed');
      assert.equal(error.received.length, 0);
    } finally {
      await s.close();
    }
  });

  test(`${kind}, strict on: an unlisted peer that connects and closes is dropped as 'closed' and never reaches the app`, async () => {
    const s = await serve(kind, { from: UNLISTED });
    try {
      await dropped(s, await send(s.port, [], { end: true }), 'closed');
    } finally {
      await s.close();
    }
  });

  // HAProxy's TCP health checks end this way: the peer's address is gone, so from can't match it.
  test(`${kind}, strict on: a peer from the list that sends a header and resets before it is accepted is dropped as 'reset' and never reaches the app`, async (t) => {
    for (const check of HAPROXY_CHECKS) {
      const s = await serve(kind, { from: LISTED });
      try {
        if (!(await resetBeforeAccept(s, check))) return t.skip(NOT_GONE);
        await s.settled();
        await until(() => s.drops.length > 0);
        await delay(50);
        assert.deepEqual(s.errors.map((e) => e.error.code), []);
        assert.equal(s.app.connections.length, 0);
        assert.deepEqual(
          s.drops.map(({ reason, destroyed, remoteAddress }) => ({ reason, destroyed, remoteAddress })),
          [{ reason: 'reset', destroyed: true, remoteAddress: undefined }],
        );
      } finally {
        await s.close();
      }
    }
  });

  test(`${kind}, strict off: a peer from the list that resets before it is accepted has no address to match, and the app gets its bytes untouched`, async (t) => {
    const s = await serve(kind, { from: LISTED, strict: false });
    try {
      const sent = Buffer.concat([V1_HEADER, kind === 'net' ? PAYLOAD : GET]);
      if (!(await resetBeforeAccept(s, sent))) return t.skip(NOT_GONE);
      await s.settled();
      assert.equal(s.app.connections.length, 1);
      const [view] = s.app.connections;
      assert.equal(view!.header, undefined);
      assert.equal(view!.remoteAddress, undefined);
      // http answers the PROXY line as a malformed request
      if (kind === 'net') assert.deepEqual(view!.data, sent);
      else assert.equal(s.app.requests.length, 0);
      assert.deepEqual(s.errors, []);
    } finally {
      await s.close();
    }
  });

  for (const strict of [true, false]) {
    test(`${kind}, from: 'anywhere', strict ${strict ? 'on' : 'off'}: a peer that sends a header and data and resets before it is accepted reaches the app with the header applied, then ends as without the library`, async (t) => {
      const data = kind === 'net' ? PAYLOAD : GET;
      // the same data and reset on a server without the library
      const plain = await serve(kind, null);
      try {
        if (!(await resetBeforeAccept(plain, data))) return t.skip(NOT_GONE);
        await plain.settled();
      } finally {
        await plain.close();
      }
      const s = await serve(kind, { from: 'anywhere', strict });
      try {
        if (!(await resetBeforeAccept(s, Buffer.concat([V1_HEADER, data])))) return t.skip(NOT_GONE);
        await s.settled();
        assert.equal(s.app.connections.length, 1);
        const [view] = s.app.connections;
        assert.equal(view!.header?.version, 1);
        assert.equal(view!.remoteAddress, VISITOR.address);
        assert.equal(view!.remotePort, VISITOR.port);
        if (kind === 'net') {
          const [without] = plain.app.connections;
          assert.deepEqual(without!.data, PAYLOAD);
          assert.deepEqual(view!.data, PAYLOAD);
          // some Node.js versions report this reset as ECONNRESET, others end the socket without an error
          assert.deepEqual(view!.errors, without!.errors);
          assert.equal(view!.ended, without!.ended);
        } else {
          assert.deepEqual(
            s.app.requests.map((r) => r.method),
            plain.app.requests.map((r) => r.method),
          );
          assert.equal(s.app.requests.length, 1);
          assert.equal(s.app.requests[0]!.remoteAddress, VISITOR.address);
        }
        assert.deepEqual(s.errors, []);
      } finally {
        await s.close();
      }
    });
  }

  test(`${kind}, strict off: an unlisted peer's PROXY header reaches the app as data and changes no address`, async () => {
    const s = await serve(kind, { from: UNLISTED, strict: false });
    try {
      if (kind === 'net') {
        await send(s.port, [Buffer.concat([V1_HEADER, PAYLOAD])], { end: true });
        await until(() => s.app.connections[0]?.ended === true);
        assert.deepEqual(s.app.connections[0]!.data, Buffer.concat([V1_HEADER, PAYLOAD]));
      } else {
        const client = await send(s.port, [Buffer.concat([V1_HEADER, request()])]);
        await client.closed;
        // http's parser sees the header as a broken request
        assert.equal(parseResponse(client.received()).status, 400);
        assert.equal(s.app.requests.length, 0);
      }
      assert.equal(s.app.connections[0]!.remoteAddress, HOST);
      assert.equal(s.app.connections[0]!.header, undefined);
      assert.deepEqual(s.errors, []);
    } finally {
      await s.close();
    }
  });

  test(`${kind}, strict off: an unlisted peer is handed on at once, so a greeting goes out without waiting`, async () => {
    const s = await serve(kind, { from: UNLISTED, strict: false, headerTimeout: 5_000 });
    if (kind === 'net') s.server.on('connection', (socket: net.Socket) => socket.write('220 hello\r\n'));
    try {
      const client = await send(s.port, []);
      await until(() => s.app.connections.length === 1);
      // Well under headerTimeout shows nothing waited for it. The server can accept before the client sees 'connect',
      // so only the upper bound counts.
      within(s.app.connections[0]!.at - client.connectedAt, -Infinity, 1_000, 'handed on');
      if (kind === 'net') {
        await until(() => client.received().length > 0);
        within(performance.now() - client.connectedAt, -Infinity, 1_000, 'greeting received');
      }
      assert.equal(s.app.connections[0]!.remoteAddress, HOST);
    } finally {
      await s.close();
    }
  });

  test(`${kind}: without a 'proxyProtocolError' listener nothing throws and no 'error' reaches the socket`, async () => {
    const uncaught = watchUncaught();
    const servers = [
      { server: kind === 'net' ? net.createServer() : http.createServer(), from: LISTED },
      { server: kind === 'net' ? net.createServer() : http.createServer(), from: UNLISTED },
    ];
    try {
      for (const { server, from } of servers) {
        attach(server, { from, headerTimeout: 300 });
        const port = await listen(server);
        const flights: Buffer[][] = from === UNLISTED ? [[Buffer.from('x')], []] : [[Buffer.from('PROXY GARBAGE\r\n')], [badCrc()], [GET], [], [V1_HEADER.subarray(0, 10)]];
        for (const flight of flights) {
          const client = await send(port, []);
          await until(() => serverSide(client.socket) !== undefined);
          const raw = serverSide(client.socket)!;
          const emitted: string[] = [];
          const emit = raw.emit;
          raw.emit = function (this: net.Socket, event: string | symbol, ...args: unknown[]) {
            if (event === 'error') emitted.push(String(args[0]));
            return Reflect.apply(emit, this, [event, ...args]);
          };
          for (const chunk of flight) client.socket.write(chunk);
          await client.closed;
          await until(async () => (await connectionCount(server)) === 0);
          assert.deepEqual(emitted, []);
        }
      }
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(uncaught.list, []);
    } finally {
      uncaught.stop();
      for (const { server } of servers) if (server.listening) await close(server);
    }
  });
}
