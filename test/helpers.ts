import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, type Readable } from 'node:stream';
import { attach, type ProxyProtocolDropReason } from '../src/attach';
import type { ProtocolError } from '../src/errors';
import type { ProxyHeader } from '../src/header';
import type { Options } from '../src/options';
import { proxyHeader } from '../src/socket';
import { v1, v2 } from './encode';

export const HOST = '127.0.0.1';
export const LISTED = '127.0.0.1';
export const UNLISTED = '10.0.0.0/8';

export const VISITOR = { address: '203.0.113.7', port: 51234 };
export const VISITOR6 = { address: '2001:db8::7', port: 40000 };

export const V1_HEADER = v1({ family: 'TCP4', source: VISITOR.address, destination: '198.51.100.9', sourcePort: VISITOR.port, destinationPort: 443 });
export const V2_HEADER = v2({
  command: 'proxy',
  family: 'ipv6',
  transport: 'tcp',
  source: VISITOR6.address,
  destination: '2001:db8::9',
  sourcePort: VISITOR6.port,
  destinationPort: 443,
  tlvs: [
    { type: 0x01, value: Buffer.from('h2') },
    { type: 0x04, value: Buffer.alloc(5) },
  ],
  crc: true,
});

export const sha = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits `n` turns of the event loop, so that what was queued for them, ticks and immediates included, has run. */
export async function turns(n = 3): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Waits until `condition()` is true, checking every millisecond; throws after `timeout` ms. */
export async function until(condition: () => boolean | Promise<boolean>, timeout = 5_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`until(): still false after ${timeout} ms: ${condition.toString()}`);
    await delay(1);
  }
}

/** Waits for `promise`, but throws after `ms`, so a test that fails says what it was waiting for instead of hanging. */
export async function bounded<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still waiting for ${what} after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export const REQUEST_BODY = Buffer.from('hello body \xff'.repeat(3), 'latin1');

/** An HTTP/1.1 request with a body. */
export function request(method = 'POST', body: Buffer = REQUEST_BODY, connection = 'close'): Buffer {
  const head = `${method} /echo HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${body.length}\r\nConnection: ${connection}\r\n\r\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), body]);
}

// Server-side sockets as they arrive, keyed by `${serverPort}|${clientPort}`. Node publishes this channel right after
// emit('connection') returns, which for a socket the library holds is before it has read anything.
const arrivals = new Map<string, net.Socket>();
subscribe('net.server.socket', (message) => {
  const { socket } = message as { socket: net.Socket };
  const key = `${socket.localPort}|${socket.remotePort}`;
  arrivals.set(key, socket);
  socket.once('close', () => {
    if (arrivals.get(key) === socket) arrivals.delete(key);
  });
});

/** The server's side of a client connection, as accepted, before any header is applied. */
export function serverSide(client: net.Socket): net.Socket | undefined {
  return arrivals.get(`${client.remotePort}|${client.localPort}`);
}

/** Waits until the server has read `total` bytes of this connection (or closed it). */
export async function serverRead(client: net.Socket, total: number): Promise<void> {
  await until(() => {
    const server = serverSide(client);
    return client.destroyed || (server !== undefined && (server.destroyed || server.bytesRead >= total));
  });
  // whatever reading those bytes scheduled has run by the next turn of the loop
  await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Calls `then(socket)` once the socket's first `length` bytes and its end have arrived, with both still buffered and
 * 'end' not yet emitted. A sized read returns less than asked only once the stream has ended, and unshift() in the same
 * tick puts the bytes back before 'end' can fire.
 */
export function whenBufferedWithEnd(socket: net.Socket, length: number, then: (socket: net.Socket) => void): void {
  socket.on('readable', function wait() {
    const all: Buffer | null = socket.read(length + 1);
    if (all === null) return;
    socket.removeListener('readable', wait);
    socket.unshift(all);
    // Node notices the removed listener on the next tick, and until then a new one gets no event for buffered bytes
    process.nextTick(then, socket);
  });
}

export interface Client {
  socket: net.Socket;
  /** Everything the server sent so far. */
  received(): Buffer;
  /** Resolves when the connection has closed. */
  closed: Promise<void>;
  /** performance.now() when the connection was established. */
  connectedAt: number;
}

/** Each open client and the port it connects to, which `remotePort` doesn't give until it has connected. */
const clients = new Map<net.Socket, number>();

/**
 * Connects and sends each chunk in turn. With `waitForServerRead` (the default for more than one chunk), waits for the
 * server to read each chunk before sending the next, so the server sees every chunk as its own read.
 */
export async function send(
  port: number,
  chunks: (Buffer | string)[],
  { host = HOST, settleMs = 0, waitForServerRead = chunks.length > 1, end = false }: { host?: string; settleMs?: number; waitForServerRead?: boolean; end?: boolean } = {},
): Promise<Client> {
  const socket = net.connect({ port, host, noDelay: true });
  clients.set(socket, port);
  socket.on('error', () => {});
  const data: Buffer[] = [];
  socket.on('data', (d: Buffer) => data.push(d));
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  closed.then(() => clients.delete(socket));
  await once(socket, 'connect');
  const connectedAt = performance.now();
  let total = 0;
  for (const [i, chunk] of chunks.entries()) {
    if (socket.destroyed) break;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'latin1') : chunk;
    await new Promise<void>((resolve) => socket.write(bytes, () => resolve()));
    total += bytes.length;
    if (waitForServerRead && i < chunks.length - 1) await serverRead(socket, total);
    if (settleMs > 0) await delay(settleMs);
  }
  if (end && !socket.destroyed) socket.end();
  return { socket, received: () => Buffer.concat(data), closed, connectedAt };
}

/** Each byte as its own chunk. */
export const bytewise = (data: Buffer): Buffer[] => Array.from(data, (b) => Buffer.from([b]));

/** A stream over `socket` that sends `prefix` in the same write as the first chunk written to it. */
export function prefixed(socket: Duplex, prefix: Buffer): Duplex {
  let pending: Buffer | undefined = prefix;
  const stream = new Duplex({
    read() {
      socket.resume();
    },
    write(chunk: Buffer, _encoding, callback) {
      const bytes = pending === undefined ? chunk : Buffer.concat([pending, chunk]);
      pending = undefined;
      socket.write(bytes, callback);
    },
    final(callback) {
      socket.end();
      callback();
    },
    destroy(error, callback) {
      socket.destroy();
      callback(error);
    },
  });
  socket.on('data', (data: Buffer) => {
    if (!stream.push(data)) socket.pause();
  });
  socket.on('end', () => stream.push(null));
  socket.on('close', () => stream.destroy());
  return stream;
}

/** Everything `stream` delivers up to its end. Rejects if it errors or closes first. */
export function readAll(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (data: Buffer) => chunks.push(data));
    stream.once('end', () => resolve(Buffer.concat(chunks)));
    stream.once('error', reject);
    stream.once('close', () => reject(new Error('the stream closed before its end')));
  });
}

/** A socket path no other test or process uses. */
export function socketPath(): string {
  const name = `proxy-protocol-${process.pid}-${randomBytes(6).toString('hex')}`;
  return process.platform === 'win32' ? `\\\\?\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
}

export interface SocketView {
  remoteAddress: string | undefined;
  remotePort: number | undefined;
  remoteFamily: string | undefined;
  clientAddress: string | undefined;
  header: ProxyHeader | undefined;
  at: number;
  socket: net.Socket;
}

export interface ConnectionView extends SocketView {
  /** net: the bytes received; complete once `ended`. */
  data: Buffer;
  ended: boolean;
  errors: string[];
}

export interface RequestView extends SocketView {
  method: string | undefined;
  url: string | undefined;
  /** The request body. */
  data: Buffer;
}

function view(socket: net.Socket): SocketView {
  return {
    remoteAddress: socket.remoteAddress,
    remotePort: socket.remotePort,
    remoteFamily: socket.remoteFamily,
    clientAddress: (socket as unknown as { clientAddress?: string }).clientAddress,
    header: proxyHeader(socket),
    at: performance.now(),
    socket,
  };
}

/**
 * Records what the app sees. Every server records its 'connection's; a net server's view also collects the data until
 * 'end'. An http server records each 'request' and answers it with JSON describing what it saw.
 */
export function appView(server: net.Server): { connections: ConnectionView[]; requests: RequestView[] } {
  const connections: ConnectionView[] = [];
  const requests: RequestView[] = [];
  const isHttp = server instanceof http.Server;
  server.on('connection', (socket: net.Socket) => {
    const record: ConnectionView = { ...view(socket), data: Buffer.alloc(0), ended: false, errors: [] };
    connections.push(record);
    socket.on('end', () => (record.ended = true));
    if (isHttp) return;
    socket.on('error', (e: NodeJS.ErrnoException) => record.errors.push(e.code ?? e.message));
    socket.on('data', (d: Buffer) => (record.data = Buffer.concat([record.data, d])));
  });
  if (isHttp) {
    server.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
      const record: RequestView = { ...view(req.socket), method: req.method, url: req.url, data: Buffer.alloc(0) };
      requests.push(record);
      req.on('data', (d: Buffer) => (record.data = Buffer.concat([record.data, d])));
      req.on('end', () => {
        const body = JSON.stringify({ method: req.method, remoteAddress: req.socket.remoteAddress, length: record.data.length, sha: sha(record.data) });
        res.setHeader('content-type', 'application/json');
        res.end(body);
      });
    });
  }
  return { connections, requests };
}

export interface ErrorRecord {
  error: ProtocolError;
  socket: net.Socket;
  destroyed: boolean;
  remoteAddress: string | undefined;
}

/** Collects the server's 'proxyProtocolError' events. */
export function errors(server: net.Server): ErrorRecord[] {
  const list: ErrorRecord[] = [];
  server.on('proxyProtocolError', (error: ProtocolError, socket: net.Socket) => {
    list.push({ error, socket, destroyed: socket.destroyed, remoteAddress: socket.remoteAddress });
  });
  return list;
}

export interface DropRecord {
  reason: ProxyProtocolDropReason;
  socket: net.Socket;
  destroyed: boolean;
  remoteAddress: string | undefined;
}

/** Collects the server's 'proxyProtocolDrop' events. */
export function drops(server: net.Server): DropRecord[] {
  const list: DropRecord[] = [];
  server.on('proxyProtocolDrop', (reason: ProxyProtocolDropReason, socket: net.Socket) => {
    list.push({ reason, socket, destroyed: socket.destroyed, remoteAddress: socket.remoteAddress });
  });
  return list;
}

export async function listen(server: net.Server, host = HOST): Promise<number> {
  server.listen(0, host);
  await once(server, 'listening');
  return (server.address() as net.AddressInfo).port;
}

export function connectionCount(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => server.getConnections((error, count) => (error ? reject(error) : resolve(count))));
}

export type Kind = 'net' | 'http';

export interface Served {
  server: net.Server;
  port: number;
  app: ReturnType<typeof appView>;
  errors: ErrorRecord[];
  drops: DropRecord[];
  /** Waits until the server has no connections left. */
  settled(): Promise<void>;
  close(): Promise<void>;
}

/** A net or http server recorded by `appView` and `errors`, with the library attached unless `options` is null. */
export async function serve(kind: Kind, options: Options | null, { allowHalfOpen = false }: { allowHalfOpen?: boolean } = {}): Promise<Served> {
  const server = kind === 'net' ? net.createServer({ allowHalfOpen }) : http.createServer();
  const app = appView(server);
  const errs = errors(server);
  const dropped = drops(server);
  if (options !== null) attach(server, options);
  const port = await listen(server);
  return {
    server,
    port,
    app,
    errors: errs,
    drops: dropped,
    settled: () => until(async () => (await connectionCount(server)) === 0),
    close: () => close(server, port),
  };
}

/** Destroys every connection to the server, server and client side, and closes it. */
export async function close(server: net.Server, port = (server.address() as net.AddressInfo | null)?.port): Promise<void> {
  for (const [socket, target] of clients) if (target === port) socket.destroy();
  for (const [key, socket] of arrivals) if (key.startsWith(`${port}|`)) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** Status code and JSON body of an HTTP/1.1 response. */
export function parseResponse(raw: Buffer): { status: number | undefined; body: any; head: string } {
  const text = raw.toString('latin1');
  const end = text.indexOf('\r\n\r\n');
  if (end < 0) return { status: undefined, body: undefined, head: text };
  const head = text.slice(0, end);
  const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]);
  let body: unknown = text.slice(end + 4);
  try {
    body = JSON.parse(body as string);
  } catch {
    // keep the text
  }
  return { status, body, head };
}

/** An HTTP response without its Date header, to compare two servers' answers. */
export const comparable = (raw: Buffer): string => raw.toString('latin1').replace(/\r\nDate: [^\r]*/i, '');

/** Collects process warnings while a test runs, with Node's printer off so the run's output stays clean. */
export function collectWarnings(): { list: (Error & { code?: string })[]; stop(): void } {
  const list: (Error & { code?: string })[] = [];
  const printers = process.listeners('warning');
  process.removeAllListeners('warning');
  const onWarning = (warning: Error) => list.push(warning);
  process.on('warning', onWarning);
  return {
    list,
    stop: () => {
      process.off('warning', onWarning);
      for (const printer of printers) process.on('warning', printer as (warning: Error) => void);
    },
  };
}

/** Records uncaught exceptions while a test runs. */
export function watchUncaught(): { list: unknown[]; stop(): void } {
  const list: unknown[] = [];
  const onError = (e: unknown) => list.push(e);
  process.on('uncaughtException', onError);
  return { list, stop: () => process.off('uncaughtException', onError) };
}

export interface RunNodeResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** Runs `node -e code` in a child process (killed after `timeout` ms) and collects its output. */
export function runNode(code: string, timeout = 20_000): Promise<RunNodeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL' });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.once('error', reject);
    child.once('close', (c, signal) => resolve({ code: c, signal, stdout, stderr }));
  });
}
