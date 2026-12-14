import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, rmSync } from 'node:fs';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { join } from 'node:path';
import { Duplex, duplexPair } from 'node:stream';
import tls from 'node:tls';
import { attach, inspectState } from '../src/attach';
import type { ProxyHeader } from '../src/header';
import type { Options } from '../src/options';
import { decide } from '../src/parse';
import { proxyHeader } from '../src/socket';
import { v1, v2 } from './encode';
import {
  bounded,
  close,
  connectionCount,
  HOST,
  listen,
  parseResponse,
  prefixed,
  readAll,
  send,
  serverRead,
  serverSide,
  until,
  V1_HEADER,
  V2_HEADER,
  VISITOR,
  VISITOR6,
} from './helpers';

export type TlsKind = 'tls' | 'https' | 'h2';
export const KINDS: TlsKind[] = ['tls', 'https', 'h2'];

// compiled tests run from build/test
const FIXTURES = join(__dirname, '..', '..', 'test', 'fixtures');
export const KEY = readFileSync(join(FIXTURES, 'key.pem'));
export const CERT = readFileSync(join(FIXTURES, 'cert.pem'));

/** Whether this Node.js has tlsSocket.socket (documented from 26.14), which links a TLSSocket to its raw socket even after a hang-up. */
export const HAS_TLS_SOCKET = ((): boolean => {
  const [raw, other] = duplexPair();
  const probe = new tls.TLSSocket(raw, { isServer: true });
  const has = (probe as { socket?: unknown }).socket === raw;
  probe.destroy();
  other.destroy();
  return has;
})();

export const EMPTY = Buffer.alloc(0);
export const GET = Buffer.from('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n', 'latin1');
export const PIPE_WARNING = 'KLDZJ_PROXY_PROTOCOL_TLS_PIPE';

export const HEADERS = [
  { name: 'v1', header: V1_HEADER, visitor: VISITOR },
  { name: 'v2', header: V2_HEADER, visitor: VISITOR6 },
];

/** Where each kind's app looks at the socket. */
export const WHERE: Record<TlsKind, string[]> = {
  tls: ['secureConnection'],
  https: ['req.socket'],
  h2: ['req.socket', 'stream.session.socket'],
};

export interface Seen {
  where: string;
  remoteAddress: string | undefined;
  remotePort: number | undefined;
  clientAddress: string | undefined;
  clientPort: number | undefined;
  proxyAddress: string | undefined;
  proxyPort: number | undefined;
  header: ProxyHeader | undefined;
  /** Raw sockets still linked when the app looked. */
  links: number;
}

/** What 1.x put on the socket, and 2.0 still does. */
interface OneXNames {
  clientAddress?: string;
  clientPort?: number;
  proxyAddress?: string;
  proxyPort?: number;
}

export interface ClientErrorRecord {
  code: string | undefined;
  remoteAddress: string | undefined;
  remotePort: number | undefined;
  header: ProxyHeader | undefined;
}

export interface TlsServed {
  kind: TlsKind;
  server: tls.Server;
  port: number;
  path: string | undefined;
  /** What the app saw of each socket it got. */
  seen: Seen[];
  /** Raw sockets that reached the server's 'connection' listeners. */
  handed: net.Socket[];
  rawClosed: Promise<void>[];
  clientErrors: ClientErrorRecord[];
  close(): Promise<void>;
}

export interface Answer {
  remoteAddress?: string;
  remotePort?: number;
}

export function parsed(bytes: Buffer): ProxyHeader {
  const decision = decide(bytes);
  assert.equal(decision.kind, 'header');
  return (decision as { header: ProxyHeader }).header;
}

/** A tls, https or h2 server whose app answers with the address it saw, attached unless `options` is null. */
export async function serveTls(
  kind: TlsKind,
  options: Options | null,
  { host = HOST, path, secure = {} }: { host?: string; path?: string; secure?: tls.TlsOptions } = {},
): Promise<TlsServed> {
  const seen: Seen[] = [];
  const handed: net.Socket[] = [];
  const rawClosed: Promise<void>[] = [];
  const clientErrors: ClientErrorRecord[] = [];
  const config = { key: KEY, cert: CERT, ...secure };
  const answer = (socket: net.Socket) => JSON.stringify({ remoteAddress: socket.remoteAddress, remotePort: socket.remotePort });
  let server: tls.Server;
  const look = (where: string, socket: net.Socket) => {
    const { remoteAddress, remotePort, clientAddress, clientPort, proxyAddress, proxyPort } = socket as net.Socket & OneXNames;
    seen.push({ where, remoteAddress, remotePort, clientAddress, clientPort, proxyAddress, proxyPort, header: proxyHeader(socket), links: inspectState(server)?.links ?? 0 });
  };
  if (kind === 'tls') {
    server = tls.createServer(config, (socket) => {
      look('secureConnection', socket);
      socket.on('error', () => {});
      socket.end(answer(socket));
    });
  } else if (kind === 'https') {
    server = https.createServer(config, (req, res) => {
      look('req.socket', req.socket);
      res.end(answer(req.socket));
    });
  } else {
    server = http2.createSecureServer(config, (req, res) => {
      look('req.socket', req.socket);
      look('stream.session.socket', req.stream.session!.socket);
      res.end(answer(req.socket));
    });
  }
  server.on('connection', (socket: net.Socket) => {
    handed.push(socket);
    rawClosed.push(new Promise((resolve) => socket.once('close', () => resolve())));
  });
  server.on('tlsClientError', (error: NodeJS.ErrnoException, socket: tls.TLSSocket) => {
    clientErrors.push({ code: error.code, remoteAddress: socket.remoteAddress, remotePort: socket.remotePort, header: proxyHeader(socket) });
    // https and http2 destroy it themselves; a tls server leaves that to the app
    socket.destroy();
  });
  if (options !== null) attach(server, options);
  let port = 0;
  if (path === undefined) {
    port = await listen(server, host);
  } else {
    server.listen(path);
    await once(server, 'listening');
  }
  return {
    kind,
    server,
    port,
    path,
    seen,
    handed,
    rawClosed,
    clientErrors,
    close: async () => {
      for (const socket of pathClients) socket.destroy();
      for (const socket of handed) socket.destroy();
      await bounded(close(server, port), 5_000, `the ${kind} server to close`);
      if (path !== undefined && process.platform !== 'win32') rmSync(path, { force: true });
    },
  };
}

// helpers.ts tracks only TCP clients
const pathClients = new Set<net.Socket>();

export async function connectPath(path: string): Promise<net.Socket> {
  const socket = net.connect(path);
  pathClients.add(socket);
  socket.once('close', () => pathClients.delete(socket));
  socket.on('error', () => {});
  await once(socket, 'connect');
  return socket;
}

/** A TLS exchange over `socket` for the server's kind, with `prefix` sent in front of its first flight. */
export async function secureExchange(s: TlsServed, socket: Duplex, prefix: Buffer = EMPTY): Promise<Answer> {
  const stream = prefix.length > 0 ? prefixed(socket, prefix) : socket;
  const options: tls.ConnectionOptions = { socket: stream, servername: 'localhost', ca: CERT };
  if (s.kind === 'h2') {
    const session = http2.connect(`https://localhost:${s.port || 443}`, { createConnection: () => tls.connect({ ...options, ALPNProtocols: ['h2'] }) });
    session.on('error', () => {});
    try {
      const request = session.request({ ':path': '/' });
      request.end();
      return JSON.parse((await readAll(request)).toString()) as Answer;
    } finally {
      session.destroy();
    }
  }
  const secure = tls.connect(options);
  if (s.kind === 'https') secure.write(GET);
  const received = await readAll(secure);
  if (s.kind === 'tls') return JSON.parse(received.toString()) as Answer;
  const response = parseResponse(received);
  assert.equal(response.status, 200);
  return response.body as Answer;
}

/** Connects, sends `before` as separate reads, then runs the TLS exchange with `prefix` in front of its first flight. */
export async function exchange(s: TlsServed, before: Buffer[], prefix: Buffer = EMPTY, host = HOST): Promise<Answer> {
  const client = await send(s.port, before, { host });
  try {
    const total = before.reduce((n, chunk) => n + chunk.length, 0);
    if (total > 0) await serverRead(client.socket, total);
    return await bounded(secureExchange(s, client.socket, prefix), 10_000, `the ${s.kind} exchange`);
  } finally {
    client.socket.destroy();
  }
}

/** Checks what the app saw since `from`: the visitor and the header on every socket it looks at, with nothing left linked. */
export function sawVisitor(s: TlsServed, from: number, visitor: { address: string; port: number }, header: ProxyHeader, what: string): void {
  const views = s.seen.slice(from);
  assert.deepEqual(views.map((view) => view.where), WHERE[s.kind], what);
  const destination = header.destination as { address: string; port: number };
  for (const view of views) {
    const where = `${what}, ${view.where}`;
    assert.deepEqual(
      [view.remoteAddress, view.remotePort, view.clientAddress, view.clientPort, view.proxyAddress, view.proxyPort],
      [visitor.address, visitor.port, visitor.address, visitor.port, destination.address, destination.port],
      where,
    );
    assert.deepEqual(view.header, header, where);
    assert.equal(view.links, 0, `${where}: the link is used up`);
  }
}

export async function settled(s: TlsServed): Promise<void> {
  await until(async () => (await connectionCount(s.server)) === 0);
  // Node can decrement the count before the raw socket emits 'close', which releases its handshake link.
  await bounded(Promise.all(s.rawClosed), 5_000, 'the raw sockets to close');
}

let hello: Promise<Buffer> | undefined;

/** A real TLS 1.3 ClientHello, as a client sends it in its first flight. */
export function clientHello(): Promise<Buffer> {
  hello ??= (async () => {
    let first: Buffer | undefined;
    const capture = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        first ??= Buffer.from(chunk);
        callback();
      },
    });
    const secure = tls.connect({ socket: capture, servername: 'localhost' });
    secure.on('error', () => {});
    await until(() => first !== undefined);
    secure.destroy();
    return first!;
  })();
  return hello;
}

/** Waits until the library has handed the connection's raw socket on. */
export async function handedOn(client: net.Socket): Promise<void> {
  // the header is applied in the same tick that schedules the handoff for the next one
  await until(() => {
    const raw = serverSide(client);
    return raw !== undefined && proxyHeader(raw) !== undefined;
  });
  await new Promise((resolve) => setImmediate(resolve));
}

export type Failure = 'http' | 'unsupported' | 'timeout' | `${'fin' | 'rst'}-${'before' | 'during' | 'after'}`;

/** The code of the 'tlsClientError' each failure gives. */
export const CODES: Record<Failure, string> = {
  http: 'ERR_SSL_HTTP_REQUEST',
  unsupported: 'ERR_SSL_UNSUPPORTED_PROTOCOL',
  timeout: 'ERR_TLS_HANDSHAKE_TIMEOUT',
  'fin-before': 'ECONNRESET',
  'fin-during': 'ECONNRESET',
  'fin-after': 'ECONNRESET',
  'rst-before': 'ECONNRESET',
  'rst-during': 'ECONNRESET',
  'rst-after': 'ECONNRESET',
};

export const OPENSSL: { how: Failure; code: string; name: string }[] = [
  { how: 'http', code: 'ERR_SSL_HTTP_REQUEST', name: 'a plain HTTP request' },
  { how: 'unsupported', code: 'ERR_SSL_UNSUPPORTED_PROTOCOL', name: 'a client that only speaks TLS 1.2' },
  { how: 'timeout', code: 'ERR_TLS_HANDSHAKE_TIMEOUT', name: 'a handshake that times out' },
];

export const HANG_UPS: { how: Failure; name: string }[] = [];
for (const end of ['fin', 'rst'] as const) {
  for (const when of ['before', 'during', 'after'] as const) {
    const what = { before: 'before the ClientHello', during: 'during the ClientHello', after: 'after the ClientHello' }[when];
    HANG_UPS.push({ how: `${end}-${when}`, name: `${end === 'fin' ? 'a FIN' : 'a reset'} ${what}` });
  }
}

/** Who a failing client is, by what the library copies nothing onto: its own port and the server's side of its connection. */
export interface FailedClient {
  port: number;
  raw: net.Socket;
}

/** Sends `header`, then fails the handshake the way `how` says, and waits for the connection to close. */
export async function fail(s: TlsServed, how: Failure, header: Buffer): Promise<FailedClient> {
  const ch = await clientHello();
  const client = await send(s.port, []);
  const { socket } = client;
  try {
    // both are gone once the connection closes
    await until(() => serverSide(socket) !== undefined);
    const failed: FailedClient = { port: socket.localPort!, raw: serverSide(socket)! };
    switch (how) {
      case 'http':
        socket.write(Buffer.concat([header, GET]));
        break;
      case 'unsupported': {
        socket.write(header);
        const secure = tls.connect({ socket, servername: 'localhost', ca: CERT, maxVersion: 'TLSv1.2' });
        secure.on('error', () => {});
        break;
      }
      case 'timeout':
        socket.write(Buffer.concat([header, ch.subarray(0, 40)]));
        break;
      default: {
        const [end, when] = how.split('-') as ['fin' | 'rst', 'before' | 'during' | 'after'];
        if (when === 'before') {
          socket.write(header);
          await handedOn(socket);
        } else if (when === 'during') {
          socket.write(Buffer.concat([header, ch.subarray(0, 40)]));
          await serverRead(socket, header.length + 40);
          await handedOn(socket);
        } else {
          socket.write(Buffer.concat([header, ch]));
          await until(() => client.received().length > 0);
        }
        if (end === 'fin') socket.end();
        else socket.resetAndDestroy();
      }
    }
    await bounded(client.closed, 5_000, `the server to close the connection after ${how}`);
    return failed;
  } finally {
    socket.destroy();
  }
}

/** A header for connection `i` with its own visitor: v1 IPv4 for odd `i`, v2 IPv6 for even. */
export function visitorAt(i: number): { header: Buffer; address: string; port: number } {
  if (i % 2 === 1) {
    const address = `10.${(i >> 8) & 255}.${i & 255}.9`;
    const port = 20_000 + i;
    return { header: v1({ family: 'TCP4', source: address, destination: '198.51.100.1', sourcePort: port, destinationPort: 443 }), address, port };
  }
  const address = `2001:db8::${i.toString(16)}`;
  const port = 30_000 + i;
  return { header: v2({ command: 'proxy', family: 'ipv6', transport: 'tcp', source: address, destination: '2001:db8::1', sourcePort: port, destinationPort: 443 }), address, port };
}

/**
 * Checks the warnings collected while TLS servers got raw sockets without a 4-tuple: before Node 26.14 exactly one
 * KLDZJ_PROXY_PROTOCOL_TLS_PIPE for the whole process, from 26.14 none, and no other warning either way.
 */
export async function warnedOnceBeforeTlsSocket(warnings: (Error & { code?: string })[]): Promise<void> {
  // emitWarning delivers on the next tick
  await new Promise((resolve) => setImmediate(resolve));
  const ours = warnings.filter((warning) => warning.code === PIPE_WARNING);
  assert.equal(ours.length, HAS_TLS_SOCKET ? 0 : 1);
  if (!HAS_TLS_SOCKET) {
    assert.equal(ours[0]!.name, 'Warning');
    assert.match(ours[0]!.message, /before 26\.14/);
    assert.match(ours[0]!.message, /Unix socket or named pipe/);
    assert.match(ours[0]!.message, /emit\('connection'\) that aren't network sockets/);
  }
  assert.deepEqual(warnings.filter((warning) => warning.code !== PIPE_WARNING), []);
}
