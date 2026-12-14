import { once } from 'node:events';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import readline from 'node:readline';
import { Duplex, duplexPair, Readable, Writable } from 'node:stream';
import tls from 'node:tls';
import { attach } from '../src/attach';
import { HOST, prefixed, serverRead, V1_HEADER } from './helpers';
import { CERT, KEY } from './tls-helpers';

// Live comparisons for what an app sees of a connection, run side by side with plain Node in the same process. A socket
// the server accepts itself is compared with plain Node's for the same bytes without the header. A socket passed in is
// compared with the same socket passed through `relay`, plain Node code that does what the library promises for it, and
// what the code that passes it on hears is compared with plain Node's for the same bytes, header included.

export const HEADER = V1_HEADER;
// lines for readline, and a character of three bytes that a split can cut
export const PAYLOAD = Buffer.from('line1\nline2 €\n', 'utf8');
const CUT = PAYLOAD.length - 3;

export type Mutation = 'none' | 'drop' | 'add' | 'swap';

/** The payload with one byte dropped, one added or two swapped, which every comparison must notice. */
export function mutate(bytes: Buffer, mutation: Mutation): Buffer {
  const at = 3;
  if (mutation === 'drop') return Buffer.concat([bytes.subarray(0, at), bytes.subarray(at + 1)]);
  if (mutation === 'add') return Buffer.concat([bytes.subarray(0, at), Buffer.from('x'), bytes.subarray(at)]);
  if (mutation === 'swap') return Buffer.concat([bytes.subarray(0, at), bytes.subarray(at + 1, at + 2), bytes.subarray(at, at + 1), bytes.subarray(at + 2)]);
  return bytes;
}

// how a client sends the header and the payload: in one write, the header first, or with part of the payload
export const SHAPES = ['together', 'apart', 'split'] as const;
export type Shape = (typeof SHAPES)[number];
export const MARKS = [0, 1, 16, undefined] as const;
export type Mark = (typeof MARKS)[number];

const APP_KINDS = {
  data: (s: Duplex) => s.on('data', () => {}),
  setEncoding: (s: Duplex) => {
    s.setEncoding('utf8');
    s.on('data', () => {});
  },
  forAwait: (s: Duplex) => {
    (async () => {
      for await (const _ of s);
    })().catch(() => {});
  },
  pipe: (s: Duplex) => s.pipe(new Writable({ write: (_chunk, _encoding, done) => done() })),
  readableLoop: (s: Duplex) => s.on('readable', () => {
    while (s.read() !== null);
  }),
  pauseThenData: (s: Duplex) => {
    s.pause();
    setTimeout(() => {
      s.on('data', () => {});
      s.resume();
    }, 5);
  },
  lateData: (s: Duplex) => setImmediate(() => s.on('data', () => {})),
  readline: (s: Duplex) => readline.createInterface({ input: s }).on('line', () => {}),
  resumeDrain: (s: Duplex) => s.resume(),
  resumeThenData: (s: Duplex) => {
    s.resume();
    s.on('data', () => {});
  },
  onceData: (s: Duplex) => s.once('data', () => s.on('data', () => {})),
  neverRead: () => {},
  // pauses, puts a byte of its own first and reads
  prefix: (s: Duplex) => {
    s.pause();
    s.unshift(Buffer.from('#'));
    s.on('data', () => {});
    s.resume();
  },
  kick: (s: Duplex) => {
    s.on('data', () => {});
    s.read(0);
  },
  pull: (s: Duplex) => {
    s.on('data', () => {});
    s.read();
  },
  tickData: (s: Duplex) => process.nextTick(() => s.on('data', () => {})),
} satisfies Record<string, (socket: Duplex) => unknown>;
export type AppKind = keyof typeof APP_KINDS;
export const APPS = Object.keys(APP_KINDS) as AppKind[];

/** What an app saw of a socket. */
export interface AppView {
  /** Every 'data' chunk emitted once the app had the socket, in order: bytes as latin1, or text. */
  got: string;
  /** Whether any chunk was text. */
  text: boolean;
  /** What was still buffered at the end. */
  left: string;
  ended: boolean;
  closed: boolean;
  readyState: string;
  /** What the socket buffered as the app got it, which tells TLS and HTTP/2 servers' raw listeners apart. */
  buffered: number;
}

const show = (chunk: unknown): string => (typeof chunk === 'string' ? chunk : Buffer.from(chunk as Buffer).toString('latin1'));

/**
 * Runs the app on the socket, and records each chunk the socket emits from now on, whoever reads it, by wrapping its
 * emit. `done()` stops recording and reads what is still buffered.
 */
function watch(socket: Duplex, kind: AppKind): { view: AppView; done(): AppView } {
  const view: AppView = { got: '', text: false, left: '', ended: false, closed: false, readyState: '', buffered: socket.readableLength };
  let recording = true;
  const emit = socket.emit;
  socket.emit = function (this: Duplex, event: string | symbol, ...args: unknown[]): boolean {
    if (recording) {
      if (event === 'data') {
        view.got += show(args[0]);
        if (typeof args[0] === 'string') view.text = true;
      }
      else if (event === 'end') view.ended = true;
      else if (event === 'close') view.closed = true;
    }
    return Reflect.apply(emit, this, [event, ...args]) as boolean;
  };
  socket.on('error', () => {});
  APP_KINDS[kind](socket);
  return {
    view,
    done: () => {
      recording = false;
      view.readyState = (socket as net.Socket).readyState ?? (socket.destroyed ? 'closed' : 'open');
      for (let chunk: unknown; socket.readableLength > 0 && (chunk = socket.read()) !== null; ) view.left += show(chunk);
      return view;
    },
  };
}

const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A reader drains the socket through 'close'. A paused app may leave bytes buffered, either all that remain or enough
 * to stop reads at its highWaterMark. Only then can an unchanged view mean it's done: the first or last write may
 * still be on its way.
 */
async function steady(get: () => { socket?: net.Socket; view?: AppView }, total: number): Promise<void> {
  const start = Date.now();
  let last = '';
  let same = 0;
  while (Date.now() - start < 2_000) {
    await settle(8);
    const { socket, view } = get();
    if (socket === undefined || view === undefined) continue;
    if (view.closed) return;
    const { bytesRead, readableLength, readableHighWaterMark } = socket;
    if (socket.destroyed || socket.readableFlowing || readableLength === 0 || (bytesRead < total && readableLength < readableHighWaterMark)) {
      same = 0;
      continue;
    }
    // Give the app and front their deferred reads and resumes before taking a paused snapshot.
    const now = JSON.stringify([view, bytesRead, readableLength]);
    same = now === last ? same + 1 : 0;
    last = now;
    if (same >= (bytesRead >= total ? 3 : 10)) return;
  }
  const { socket } = get();
  throw new Error(`Socket did not settle: read ${socket?.bytesRead} of ${total} bytes, buffered ${socket?.readableLength}, flowing ${socket?.readableFlowing}`);
}

/** Sends the header and payload together, or waits for the server to read the first part before sending the rest. */
async function write(client: net.Socket, shape: Shape, header: Buffer, payload: Buffer): Promise<void> {
  if (shape === 'together') {
    client.end(Buffer.concat([header, payload]));
    return;
  }
  const first = shape === 'apart' ? header : Buffer.concat([header, payload.subarray(0, CUT)]);
  const rest = shape === 'apart' ? payload : payload.subarray(CUT);
  if (first.length > 0) {
    client.write(first);
    await serverRead(client, first.length);
  }
  client.end(rest);
}

/** A net server, attached or not, whose app is `kind`, and a client that sends `header` and the payload. */
export async function direct(kind: AppKind, attached: boolean, shape: Shape, mark: Mark, mutation: Mutation = 'none'): Promise<AppView> {
  const server = net.createServer(mark === undefined ? {} : { highWaterMark: mark });
  let watched: ReturnType<typeof watch> | undefined;
  let raw: net.Socket | undefined;
  server.on('connection', (socket: net.Socket) => {
    raw = socket;
    watched = watch(socket, kind);
  });
  if (attached) attach(server, { from: HOST });
  server.listen(0, HOST);
  await once(server, 'listening');
  const client = net.connect((server.address() as net.AddressInfo).port, HOST);
  client.on('error', () => {});
  client.resume();
  await once(client, 'connect');
  const header = attached ? HEADER : Buffer.alloc(0);
  const payload = mutate(PAYLOAD, mutation);
  try {
    await write(client, shape, header, payload);
    await steady(() => ({ socket: raw, view: watched?.view }), header.length + payload.length);
    return watched?.done() ?? missing();
  } finally {
    raw?.destroy();
    client.destroy();
    server.close();
  }
}

function missing(): AppView {
  return { got: '', text: false, left: '', ended: false, closed: false, readyState: 'never handed on', buffered: 0 };
}

const V1 = Buffer.from('PROXY ', 'latin1');
const V2 = Buffer.from('\r\n\r\n\0\r\nQUIT\n', 'latin1');

/** The length of the PROXY header `bytes` start with once it is complete, 0 if they can't start one, else undefined. */
function headerEnd(bytes: Buffer): number | undefined {
  for (const signature of [V1, V2]) {
    const n = Math.min(bytes.length, signature.length);
    if (!bytes.subarray(0, n).equals(signature.subarray(0, n))) continue;
    if (bytes.length < signature.length) return undefined;
    if (signature === V1) {
      const end = bytes.indexOf('\r\n');
      return end < 0 ? undefined : end + 2;
    }
    if (bytes.length < 16) return undefined;
    const total = 16 + bytes.readUInt16BE(14);
    return bytes.length < total ? undefined : total;
  }
  return 0;
}

// isPaused() is also true while a 'readable' listener keeps a stream from flowing
function paused(socket: Duplex): boolean {
  const flowing = socket.readableFlowing;
  (socket as { readableFlowing: boolean | null }).readableFlowing = null;
  const result = socket.isPaused();
  (socket as { readableFlowing: boolean | null }).readableFlowing = flowing;
  return result;
}

export type Target = 'net' | 'http' | 'early';

/**
 * Plain Node code that passes a socket on to `target` as the library promises to: it reads the PROXY header from the
 * socket's buffer, byte by byte so as never to read past it, and leaves what follows there. With the header already in,
 * it passes the socket on at once. Otherwise it waits with a 'readable' listener, and passes it on a tick after removing
 * the listener, once Node has set the flow, keeping a pause of other code that Node didn't lift as their last
 * 'readable' listener went, or at once for servers that read the socket themselves on the next tick.
 */
export function relay(target: net.Server, socket: Duplex, kind: Target): void {
  let got = Buffer.alloc(0);
  const take = (): boolean => {
    while (headerEnd(got) === undefined && socket.readableLength > 0) {
      const byte: Buffer | null = socket.read(1);
      if (byte === null) break;
      got = Buffer.concat([got, byte]);
    }
    return headerEnd(got) !== undefined;
  };
  const pass = (): void => {
    const end = headerEnd(got);
    if (end === 0 && got.length > 0) socket.unshift(got);
    if (socket.readableLength === 0) socket.read(0);
    target.emit('connection', socket);
  };
  if (socket.readableLength > 0 && take()) return pass();
  let lifted = false;
  let others = false;
  const onReadable = (): void => {
    const end = socket.readableLength === 0;
    if (!take() && !end) {
      if (socket.readableLength === 0) socket.read(0);
      return;
    }
    if (others && socket.listenerCount('readable') === 1) lifted = true;
    const keep = kind === 'net' && !lifted && paused(socket);
    socket.removeListener('readable', onReadable);
    if (kind === 'early') return pass();
    process.nextTick(() => {
      if (keep && socket.readableFlowing !== false) (socket as { readableFlowing: boolean | null }).readableFlowing = false;
      pass();
    });
  };
  const listen = (later: boolean): void => {
    lifted = later && socket.readableFlowing === null;
    others = socket.listenerCount('readable') > 0;
    socket.on('readable', onReadable);
  };
  // after Node sets the flow of a stream whose last 'readable' listener just went
  if (socket.readableFlowing === false && socket.listenerCount('readable') === 0 && socket.listenerCount('data') === 0) process.nextTick(listen, true);
  else listen(false);
}

/** What the code that passes a socket on does with it before and after the emit. */
export interface Front {
  /** Runs at the front server's 'connection'. `emit` passes the socket on; `log` collects what the front hears. */
  (socket: net.Socket, emit: () => void, log: { heard: string }): void;
}

// as bytes, whatever encoding the app sets for both
const hear = (_socket: Duplex, log: { heard: string }) => (chunk: unknown) => (log.heard += (typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)).toString('latin1'));

// a 'readable' listener that reads the first byte, puts it back and passes the socket on, as a sniffing multiplexer does
function sniff(socket: net.Socket, emit: () => void): void {
  socket.once('readable', () => {
    const byte: Buffer | null = socket.read(1);
    if (byte !== null) socket.unshift(byte);
    emit();
  });
}

export const FRONTS: Record<string, Front> = {
  'emit at once': (_s, emit) => emit(),
  'listens, emit at once': (s, emit, log) => {
    s.on('data', hear(s, log));
    emit();
  },
  'paused and listens, emit, resume later': (s, emit, log) => {
    s.pause();
    s.on('data', hear(s, log));
    emit();
    setTimeout(() => s.resume(), 20);
  },
  'paused, emit': (s, emit) => {
    s.pause();
    emit();
  },
  'paused, listens for readable, emit, stops listening later': (s, emit) => {
    s.pause();
    const listener = (): void => {};
    s.on('readable', listener);
    emit();
    setTimeout(() => s.removeListener('readable', listener), 5);
  },
  'paused, emit, resume later': (s, emit) => {
    s.pause();
    emit();
    setTimeout(() => s.resume(), 20);
  },
  'once data, pause, unshift, emit': (s, emit) => {
    s.once('data', (chunk: Buffer) => {
      s.pause();
      s.unshift(chunk);
      emit();
    });
  },
  'resume, emit': (s, emit) => {
    s.resume();
    emit();
  },
  'pipe, emit': (s, emit, log) => {
    s.pipe(new Writable({ write: (chunk: Buffer, _encoding, done) => done(void hear(s, log)(chunk)) }));
    emit();
  },
  'emit, pipe': (s, emit, log) => {
    emit();
    s.pipe(new Writable({ write: (chunk: Buffer, _encoding, done) => done(void hear(s, log)(chunk)) }));
  },
  'listens and reads past nothing, emit': (s, emit, log) => {
    const heard = hear(s, log);
    s.on('data', (chunk) => {
      heard(chunk);
      s.read(0);
    });
    emit();
  },
  'once data, pause, emit, unshift, resume': (s, emit) => {
    s.once('data', (chunk: Buffer) => {
      s.pause();
      emit();
      s.unshift(chunk);
      s.resume();
    });
  },
  'once data, pause, listen, emit, unshift, resume': (s, emit, log) => {
    s.once('data', (chunk: Buffer) => {
      s.pause();
      s.on('data', hear(s, log));
      emit();
      s.unshift(chunk);
      s.resume();
    });
  },
  'once data, pause, emit, unshift, resume later': (s, emit) => {
    s.once('data', (chunk: Buffer) => {
      s.pause();
      emit();
      s.unshift(chunk);
      setTimeout(() => s.resume(), 20);
    });
  },
  'sniff with readable, emit': (s, emit) => sniff(s, emit),
  'pause, sniff with readable, emit': (s, emit) => {
    s.pause();
    sniff(s, emit);
  },
  'once data, emit, unshift': (s, emit) => {
    s.once('data', (chunk: Buffer) => {
      emit();
      s.unshift(chunk);
    });
  },
  'readable read, emit, unshift': (s, emit) => {
    s.once('readable', () => {
      const chunk: Buffer | null = s.read();
      emit();
      if (chunk !== null) s.unshift(chunk);
    });
  },
  'once data, emit, nextTick unshift': (s, emit) => {
    s.once('data', (chunk: Buffer) => {
      emit();
      process.nextTick(() => s.unshift(chunk));
    });
  },
};

export type Via = 'library' | 'relay' | 'plain';

/**
 * A front server that passes each socket on to a net server whose app is `kind`: an attached one, one behind `relay`, or
 * a plain one with the header on the wire all the same.
 */
export interface PassOptions {
  /** strict: false, with no header sent */
  loose?: boolean;
  /** the front server's highWaterMark */
  mark?: Mark;
  mutation?: Mutation;
}

export async function passed(front: Front, kind: AppKind, via: Via, shape: Shape, { loose = false, mark, mutation = 'none' }: PassOptions = {}): Promise<{ app: AppView; heard: string }> {
  const target = net.createServer();
  let watched: ReturnType<typeof watch> | undefined;
  let raw: net.Socket | undefined;
  let handed: net.Socket | undefined;
  target.on('connection', (socket: net.Socket) => {
    handed = socket;
    watched = watch(socket, kind);
  });
  if (via === 'library') attach(target, { from: HOST, strict: !loose });
  const log = { heard: '' };
  const outer = net.createServer(mark === undefined ? {} : { highWaterMark: mark }, (socket) => {
    raw = socket;
    socket.on('error', () => {});
    front(socket, () => (via === 'relay' ? relay(target, socket, 'net') : target.emit('connection', socket)), log);
  });
  outer.listen(0, HOST);
  await once(outer, 'listening');
  const client = net.connect((outer.address() as net.AddressInfo).port, HOST);
  client.on('error', () => {});
  client.resume();
  await once(client, 'connect');
  const payload = mutate(PAYLOAD, mutation);
  const header = loose ? Buffer.alloc(0) : HEADER;
  try {
    await write(client, shape, header, payload);
    // the fronts that resume later do so 20 ms after the emit
    await settle(25);
    await steady(() => ({ socket: handed, view: watched?.view }), header.length + payload.length);
    const app = watched?.done() ?? missing();
    return { app, heard: log.heard };
  } finally {
    raw?.destroy();
    client.destroy();
    outer.close();
    target.close();
  }
}

export type Source = 'pair' | 'sync' | 'async' | 'direct push' | 'unshift' | 'bypass' | 'latin1' | 'base64';

/**
 * A stream that isn't a socket, passed in with the header and payload in pieces: written to the other side of a
 * duplexPair; pushed by a Duplex's _read at once, on a later turn, or with Readable.prototype.push; or, after the emit,
 * put back with unshift(), pushed with Readable.prototype.push, or pushed as latin1 or base64 text.
 */
export async function stream(source: Source, kind: AppKind, via: Exclude<Via, 'plain'>, mark: Mark, pieces: number): Promise<AppView> {
  const target = net.createServer();
  let watched: ReturnType<typeof watch> | undefined;
  target.on('connection', (socket: Duplex) => {
    watched = watch(socket, kind);
  });
  if (via === 'library') attach(target, { from: 'anywhere' });
  const bytes = Buffer.concat([HEADER, PAYLOAD]);
  const step = Math.ceil(bytes.length / pieces);
  const chunks: (Buffer | null)[] = [];
  for (let at = 0; at < bytes.length; at += step) chunks.push(bytes.subarray(at, at + step));
  chunks.push(null);
  const options = mark === undefined ? {} : { readableHighWaterMark: mark };
  const pulled = source === 'sync' || source === 'async' || source === 'direct push';
  let socket: Duplex;
  let other: Duplex | undefined;
  if (source === 'pair') {
    [socket, other] = duplexPair(options);
  } else {
    socket = new Duplex({
      ...options,
      ...(source === 'base64' ? { defaultEncoding: 'base64' } : {}),
      read() {
        if (!pulled) return;
        const chunk = chunks.shift();
        if (chunk === undefined) return;
        if (source === 'async') setImmediate(() => !this.destroyed && this.push(chunk));
        else if (source === 'direct push') Readable.prototype.push.call(this, chunk);
        else this.push(chunk);
      },
      write: (_chunk, _encoding, done) => done(),
    });
  }
  if (via === 'relay') relay(target, socket, 'net');
  else target.emit('connection', socket);
  if (!pulled) {
    for (const [i, chunk] of chunks.entries()) {
      if (other !== undefined) {
        if (chunk === null) other.end();
        else other.write(chunk);
      } else if (source === 'unshift' && i === 0) {
        socket.unshift(chunk);
      } else if (source === 'bypass' || chunk === null) {
        Readable.prototype.push.call(socket, chunk);
      } else if (source === 'latin1') {
        socket.push(chunk.toString('latin1'), 'latin1');
      } else if (source === 'base64') {
        socket.push(chunk.toString('base64'));
      } else {
        socket.push(chunk);
      }
      await settle(1);
    }
  }
  await settle(30);
  const view = watched?.done() ?? missing();
  socket.destroy();
  other?.destroy();
  target.close();
  return view;
}

/** What an HTTP server saw of a request, and what its client got back. */
export interface HttpView {
  method?: string;
  url?: string;
  headers?: string[];
  body: string;
  status: string;
}

const REQUEST_BODY = 'name=value&other=\xe9';

export function request(host = 'example.test'): Buffer {
  return Buffer.from(`POST /path?q=1 HTTP/1.1\r\nHost: ${host}\r\nContent-Type: text/plain\r\nContent-Length: ${REQUEST_BODY.length}\r\nConnection: close\r\n\r\n${REQUEST_BODY}`, 'latin1');
}

/**
 * An http server, attached or not, and a client that sends a request with `header` before it, straight to it or through
 * a front server that pauses the socket, passes it on and resumes it later, as `front` says.
 */
export async function httpRequest(attached: boolean, shape: Shape, how: 'direct' | Via, sent: Buffer = request()): Promise<HttpView> {
  const view: HttpView = { body: '', status: '' };
  const server = http.createServer((req, res) => {
    view.method = req.method;
    view.url = req.url;
    view.headers = req.rawHeaders;
    req.setEncoding('latin1');
    req.on('data', (chunk: string) => (view.body += chunk));
    req.on('end', () => res.end('ok'));
  });
  server.on('clientError', (error: NodeJS.ErrnoException, socket: net.Socket) => {
    view.status = `clientError ${error.code}`;
    socket.destroy();
  });
  if (attached) attach(server, { from: HOST });
  const outer = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.pause();
    if (how === 'relay') relay(server, socket, 'http');
    else server.emit('connection', socket);
    setTimeout(() => socket.resume(), 40);
  });
  const entry = how === 'direct' ? server : outer;
  entry.listen(0, HOST);
  await once(entry, 'listening');
  const client = net.connect((entry.address() as net.AddressInfo).port, HOST);
  client.on('error', () => {});
  let response = '';
  client.setEncoding('latin1');
  client.on('data', (chunk: string) => (response += chunk));
  await once(client, 'connect');
  const header = attached || how === 'relay' ? HEADER : Buffer.alloc(0);
  const cut = shape === 'apart' ? 0 : 2;
  if (shape === 'together') client.write(Buffer.concat([header, sent]));
  else {
    client.write(Buffer.concat([header, sent.subarray(0, cut)]));
    await settle(10);
    client.write(sent.subarray(cut));
  }
  await Promise.race([once(client, 'close'), settle(400)]);
  view.status ||= response.split('\r\n')[0] ?? '';
  client.destroy();
  server.close();
  outer.close();
  return view;
}

export type TlsKind = 'tls' | 'https' | 'h2' | 'h2c';

/** Whether the handshake and a request went through, and what a raw 'data' listener in 'connection' heard. */
export interface TlsView {
  answer: string;
  heard: number;
  buffered: number;
  /** the bytes the code that passed the socket on heard */
  front: number;
}

/**
 * A TLS, HTTPS, HTTP/2 or h2c server, attached or not, whose 'connection' listener counts the raw bytes it hears, and a
 * client that sends the header with its first bytes or before them, straight to it or through `front`.
 */
export async function secure(kind: TlsKind, attached: boolean, shape: 'together' | 'apart', front?: Front): Promise<TlsView> {
  const config = { key: KEY, cert: CERT };
  const answer = 'answered';
  let server: net.Server;
  if (kind === 'tls') server = tls.createServer(config, (socket) => socket.end(answer));
  else if (kind === 'https') server = https.createServer(config, (_req, res) => res.end(answer));
  else if (kind === 'h2') server = http2.createSecureServer(config, (_req, res) => res.end(answer));
  else server = http2.createServer((_req, res) => res.end(answer));
  const view: TlsView = { answer: '', heard: 0, buffered: 0, front: 0 };
  server.on('connection', (socket: net.Socket) => {
    view.buffered = socket.readableLength;
    socket.on('data', (chunk: Buffer) => (view.heard += chunk.length));
  });
  if (attached) attach(server, { from: HOST });
  const log = { heard: '' };
  const outer = net.createServer((socket) => {
    socket.on('error', () => {});
    front?.(socket, () => server.emit('connection', socket), log);
  });
  const entry = front === undefined ? server : outer;
  entry.listen(0, HOST);
  await once(entry, 'listening');
  const port = (entry.address() as net.AddressInfo).port;
  const raw = net.connect(port, HOST);
  raw.on('error', () => {});
  await once(raw, 'connect');
  // the header on its own before the client's first bytes, or with them
  let carrier: Duplex = raw;
  if (attached && shape === 'apart') {
    raw.write(HEADER);
    await settle(10);
  } else if (attached) {
    carrier = prefixed(raw, HEADER);
  }
  try {
    view.answer = await Promise.race([talk(kind, carrier, port), settle(2_000).then(() => 'timed out')]);
  } catch (error) {
    view.answer = `failed ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`;
  }
  view.front = log.heard.length;
  raw.destroy();
  server.close();
  outer.close();
  return view;
}

async function talk(kind: TlsKind, raw: Duplex, port: number): Promise<string> {
  if (kind === 'h2' || kind === 'h2c') {
    const session = kind === 'h2' ? http2.connect(`https://localhost:${port}`, { createConnection: () => tls.connect({ socket: raw, ca: CERT, servername: 'localhost', ALPNProtocols: ['h2'] }) }) : http2.connect(`http://localhost:${port}`, { createConnection: () => raw as net.Socket });
    session.on('error', () => {});
    try {
      const req = session.request({ ':path': '/' });
      req.setEncoding('utf8');
      let body = '';
      req.on('data', (chunk: string) => (body += chunk));
      await once(req, 'end');
      return body;
    } finally {
      session.destroy();
    }
  }
  const socket = tls.connect({ socket: raw, ca: CERT, servername: 'localhost' });
  socket.on('error', () => {});
  socket.setEncoding('utf8');
  let text = '';
  socket.on('data', (chunk: string) => (text += chunk));
  await once(socket, 'secureConnect');
  if (kind === 'https') socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  await once(socket, 'end');
  return kind === 'https' ? (text.split('\r\n\r\n')[1] ?? '') : text;
}
