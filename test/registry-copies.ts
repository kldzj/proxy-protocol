// Loads copies of the library from the directories given, after setting up the global scope as the case says, and
// prints what they did as JSON. Run by attach-lifecycle.test.ts, one process per case, as each changes the global scope.
// Arguments: the case (frozen, newer, older, warned, lying:<how> or foreign:<value>), then one or two directories holding a
// copy of dist.
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import tls from 'node:tls';

type Library = typeof import('../src/index');
type ProxyHeader = import('../src/index').ProxyHeader;

const KEY = Symbol.for('@kldzj/proxy-protocol');
const [scenario, ...dirs] = process.argv.slice(2) as [string, ...string[]];
const FIXTURES = join(__dirname, '..', '..', 'test', 'fixtures');
const KEY_PEM = readFileSync(join(FIXTURES, 'key.pem'));
const CERT = readFileSync(join(FIXTURES, 'cert.pem'));
const line = (address: string) => Buffer.from(`PROXY TCP4 ${address} 198.51.100.9 51234 443\r\n`, 'latin1');
const VISITOR = '203.0.113.7';
const GET = Buffer.from('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n', 'latin1');
const fixed = (value: unknown): PropertyDescriptor => ({ value, enumerable: false, writable: false, configurable: false });
const source = (header: ProxyHeader | undefined) => (header?.source !== undefined && 'address' in header.source ? header.source.address : undefined);
const load = (dir: string) => require(join(dir, 'index.js')) as Library;
const message = (run: () => unknown): string => {
  try {
    run();
    return 'accepted';
  } catch (e) {
    return `${(e as Error).name}: ${(e as Error).message}`;
  }
};

async function listen(server: net.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as net.AddressInfo).port;
}

function closeAll(...servers: net.Server[]): void {
  for (const server of servers) {
    server.close();
    (server as { closeAllConnections?: () => void }).closeAllConnections?.();
  }
}

async function connect(port: number): Promise<net.Socket> {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  return socket;
}

/** An inner server listing the visitor gets a socket the outer server read, which carries a second header. */
async function secondHeader(outer: Library, inner: Library): Promise<string> {
  const target = http.createServer((req, res) => res.end(`${req.socket.remoteAddress} ${source(inner.proxyHeader(req.socket))}`));
  inner.attach(target, { from: '203.0.113.0/24', strict: false });
  const front = outer.attach(net.createServer((socket) => target.emit('connection', socket)), { from: '127.0.0.1' });
  const port = await listen(front);
  try {
    const client = await connect(port);
    let received = '';
    client.on('data', (d: Buffer) => (received += d.toString('latin1')));
    client.write(Buffer.concat([line(VISITOR), line('6.6.6.6'), GET]));
    await once(client, 'close');
    return received.startsWith('HTTP/1.1 200') ? received.slice(received.indexOf('\r\n\r\n') + 4) : received.split('\r\n')[0]!;
  } finally {
    closeAll(front, target);
  }
}

/** The same through an attached TLS server: its TLS socket gets the visitor's address, and a second header is not read. */
async function overTls(outer: Library, inner: Library, second: boolean): Promise<string> {
  const target = tls.createServer({ key: KEY_PEM, cert: CERT });
  inner.attach(target, { from: '203.0.113.0/24', strict: false });
  let seen = 'nothing';
  target.on('secureConnection', (socket: tls.TLSSocket) => {
    seen = `${socket.remoteAddress} ${source(inner.proxyHeader(socket))}`;
    socket.end();
  });
  target.on('tlsClientError', () => (seen = 'tlsClientError'));
  const front = outer.attach(net.createServer((socket) => target.emit('connection', socket)), { from: '127.0.0.1' });
  const port = await listen(front);
  try {
    const client = await connect(port);
    client.write(second ? Buffer.concat([line(VISITOR), line('6.6.6.6')]) : line(VISITOR));
    const secure = tls.connect({ socket: client, servername: 'localhost', ca: CERT });
    secure.on('error', () => {});
    secure.resume();
    // once() would reject on the failed handshake's 'error'
    await new Promise((resolve) => secure.on('close', resolve));
    return seen;
  } finally {
    closeAll(front, target);
  }
}

/** Routing during the handshake when the two copies cannot share a global registry. */
async function earlyTls(outer: Library, inner: Library, mode: 'direct' | 'replace' | 'sealed' | 'unlisted'): Promise<string> {
  const seen: string[] = [];
  const { inspectState } = require(join(dirs.find((dir) => load(dir) === outer)!, 'attach.js')) as typeof import('../src/attach');
  const options = mode === 'unlisted' ? { from: '10.0.0.1', strict: false } : { from: '127.0.0.1' };
  const target = inner.attach(net.createServer((socket) => seen.push(source(inner.proxyHeader(socket)) ?? 'unread')), options);
  target.on('proxyProtocolError', (error: { code: string }) => seen.push(error.code));
  const front = outer.attach(tls.createServer({
    key: KEY_PEM,
    cert: CERT,
    SNICallback(this: tls.TLSSocket, _servername, done) {
      if (mode === 'replace') (this as { socket?: unknown }).socket = {};
      target.emit('connection', this);
      done(null);
    },
  }, (socket) => {
    seen.push(`links ${inspectState(front)?.links}`);
    socket.end();
  }), options);
  const reader = mode === 'sealed' ? outer.attach(net.createServer((raw) => front.emit('connection', Object.seal(raw))), options) : undefined;
  try {
    const client = await connect(await listen(reader ?? front));
    if (mode !== 'unlisted') client.write(line(VISITOR));
    const secure = tls.connect({ socket: client, servername: 'localhost', ca: CERT });
    secure.on('error', () => {});
    secure.resume();
    await new Promise((resolve) => secure.once('close', resolve));
    return seen.join(', ');
  } finally {
    reader?.close();
    closeAll(front, target);
  }
}

/** A socket that one copy's server still holds, passed to another copy's server as well, which leaves it alone. */
async function heldByOther(holder: Library, other: Library): Promise<string> {
  const outcomes: string[] = [];
  const watch = (name: string, server: net.Server): void => {
    server.on('connection', (socket: net.Socket) => {
      let data = '';
      socket.on('data', (d: Buffer) => (data += d.toString('latin1')));
      socket.on('end', () => {
        outcomes.push(`${name} app ${socket.remoteAddress} ${JSON.stringify(data)}`);
        socket.end();
      });
    });
    server.on('proxyProtocolError', (error: { code: string }) => outcomes.push(`${name} error ${error.code}`));
    server.on('proxyProtocolDrop', (reason: string) => outcomes.push(`${name} drop ${reason}`));
  };
  const a = holder.attach(net.createServer(), { from: '127.0.0.1' });
  const b = other.attach(net.createServer(), { from: '127.0.0.1' });
  watch('A', a);
  watch('B', b);
  const front = net.createServer((socket) => {
    a.emit('connection', socket);
    b.emit('connection', socket);
  });
  const port = await listen(front);
  try {
    const client = await connect(port);
    client.resume();
    client.write(`PROXY TCP4 ${VISITOR} `);
    await new Promise((resolve) => setTimeout(resolve, 30));
    client.end('198.51.100.9 51234 443\r\nhello');
    await Promise.race([once(client, 'close'), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    client.destroy();
    return outcomes.join(' | ');
  } finally {
    closeAll(front, a, b);
  }
}

/** Neither the global nor the TLS wrapper can take a mark. Both copies can still see the raw socket. */
async function sealedWrapper(one: Library, two: Library): Promise<string> {
  const outcomes: string[] = [];
  const reader = one.attach(net.createServer(), { from: 'anywhere' });
  const raw = new Duplex({ read() {} });
  raw.push(line(VISITOR));
  const handed = once(reader, 'connection');
  reader.emit('connection', raw);
  await handed;
  const wrapper = Object.assign(new Duplex({ read() {} }), { encrypted: true, socket: Object.seal(raw) });
  wrapper.on('error', () => {});
  wrapper.on('close', () => {});
  Object.seal(wrapper);
  for (const [name, library] of [['one', one], ['two', two]] as const) {
    const target = library.attach(net.createServer(() => outcomes.push(name)), { from: 'anywhere' });
    target.on('proxyProtocolError', (error: { code: string }) => outcomes.push(`${name} ${error.code}`));
    target.on('proxyProtocolDrop', (reason: string) => outcomes.push(`${name} ${reason}`));
    target.emit('connection', wrapper);
    target.close();
  }
  await new Promise((resolve) => setImmediate(resolve));
  if (wrapper.destroyed) outcomes.push('destroyed');
  wrapper.destroy();
  raw.destroy();
  reader.close();
  return outcomes.join(', ');
}

async function frozen(): Promise<unknown> {
  Object.preventExtensions(globalThis);
  const [one, two] = dirs.map(load) as [Library, Library];
  const result: Record<string, string> = { registry: String(Object.hasOwn(globalThis, KEY)) };
  for (const [name, outer, inner] of [['one, then two', one, two], ['two, then one', two, one]] as const) {
    result[`${name}: second header`] = await secondHeader(outer, inner);
    result[`${name}: over TLS`] = await overTls(outer, inner, false);
    result[`${name}: second header over TLS`] = await overTls(outer, inner, true);
    result[`${name}: during TLS`] = await earlyTls(outer, inner, 'direct');
    result[`${name}: during TLS with a replaced parent`] = await earlyTls(outer, inner, 'replace');
    result[`${name}: during TLS with a sealed parent`] = await earlyTls(outer, inner, 'sealed');
  }
  result['during TLS, same copy and unlisted'] = await earlyTls(one, one, 'unlisted');
  const server = one.attach(net.createServer(), { from: 'anywhere' });
  result['attached by the other copy'] = message(() => two.attach(server, { from: 'anywhere' }));
  result['held by the other copy'] = await heldByOther(one, two);
  result['a sealed TLS wrapper with a read parent'] = await sealedWrapper(one, two);
  // Its read mark could only be kept by this copy, so another copy would read it again.
  const uncaught: unknown[] = [];
  process.on('uncaughtException', (e) => uncaught.push(e));
  for (const [name, sent] of [['an address', line(VISITOR)], ['no header', Buffer.from('hello')]] as const) {
    const reader = one.attach(net.createServer(), { from: 'anywhere', strict: false });
    const outcomes: string[] = [];
    reader.on('connection', () => outcomes.push('handed on'));
    reader.on('proxyProtocolError', (error: { code: string }) => outcomes.push(`error ${error.code}`));
    reader.on('proxyProtocolDrop', (reason: string) => outcomes.push(`drop ${reason}`));
    const stream = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
    stream.on('error', () => {});
    stream.on('close', () => {});
    reader.emit('connection', Object.seal(stream));
    stream.push(sent);
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    result[`a sealed stream with ${name}`] = `${outcomes.join(', ')}${stream.destroyed ? ', destroyed' : ''}`;
    reader.close();
  }
  // marks a stream refuses after the library took it, which another copy would miss
  const READ_MARK = Symbol.for('@kldzj/proxy-protocol read');
  const refusing: [string, (stream: Duplex) => Duplex][] = [
    [
      'sealed as it is handed on',
      (stream) =>
        stream.on('removeListener', (event: string | symbol) => {
          if (event === 'error') Object.seal(stream);
        }),
    ],
    ['refusing its read mark', (stream) => new Proxy(stream, { defineProperty: (target, key, descriptor) => key !== READ_MARK && Reflect.defineProperty(target, key, descriptor) })],
    ['with its taken mark fixed', (stream) => Object.defineProperty(stream, Symbol.for('@kldzj/proxy-protocol taken'), { value: false })],
  ];
  for (const [name, make] of refusing) {
    for (const [what, sent] of [['an address', line(VISITOR)], ['no header', Buffer.from('hello')]] as const) {
      const reader = one.attach(net.createServer(), { from: 'anywhere', strict: false });
      const outcomes: string[] = [];
      reader.on('connection', () => outcomes.push('handed on'));
      reader.on('proxyProtocolError', (error: { code: string }) => outcomes.push(`error ${error.code}`));
      reader.on('proxyProtocolDrop', (reason: string) => outcomes.push(`drop ${reason}`));
      const stream = make(new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() }));
      stream.on('error', () => {});
      stream.on('close', () => {});
      reader.emit('connection', stream);
      stream.push(sent);
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
      result[`a stream ${name}, with ${what}`] = `${outcomes.join(', ')}${stream.destroyed ? ', destroyed' : ''}`;
      reader.close();
    }
  }
  // sealed while held, so that it can take neither the visitor's address nor the library's marks
  for (const [what, sent] of [['an address', line(VISITOR)], ['no header', Buffer.from('hello')]] as const) {
    const reader = one.attach(net.createServer(), { from: 'anywhere', strict: false });
    const outcomes: string[] = [];
    reader.on('connection', () => outcomes.push('handed on'));
    reader.on('proxyProtocolError', (error: Error) => outcomes.push(`error ${error.message.split(',')[0]}`));
    const stream = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
    stream.on('error', () => {});
    reader.emit('connection', stream);
    Object.seal(stream);
    stream.push(sent);
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    result[`a stream sealed while held, with ${what}`] = outcomes.join(', ');
    reader.close();
  }
  // Its mark could only go on the server, so another copy would attach it again.
  for (const [kind, make] of [['net', () => net.createServer()], ['http', () => http.createServer()]] as const) {
    const server: net.Server = make();
    // another tool's methods, which the library would replace
    for (const name of ['emit', 'close', 'closeAllConnections', Symbol.asyncDispose] as const) {
      const method = (server as unknown as Record<PropertyKey, unknown>)[name];
      if (typeof method === 'function') Object.defineProperty(server, name, { value: method, writable: true, configurable: true });
    }
    Object.preventExtensions(server);
    const emit = server.emit;
    result[`a ${kind} server that takes no new properties`] = [one, two, one].map((copy) => message(() => copy.attach(server, { from: 'anywhere' }))).join(' | ');
    result[`a ${kind} server that takes no new properties, untouched`] = String(server.emit === emit);
  }
  result.uncaught = String(uncaught.length);
  return result;
}

const members = () => ({
  read: new WeakSet(), headers: new WeakMap(), peers: new WeakMap(), servers: new WeakMap(),
  taken: new WeakSet(), warned: new Set(), handshakes: new Map(), bySocket: new WeakMap(), refused: new WeakSet(),
});
type Members = ReturnType<typeof members>;
const registry = (values: Record<string, unknown>): object => {
  const made = {};
  for (const [name, value] of Object.entries(values)) Object.defineProperty(made, name, fixed(value));
  return made;
};

/** Attaches a server with the copy, hands it a stream with a header, and tells what the members took from it. */
async function shares(library: Library, members: Members): Promise<Record<string, unknown>> {
  const server = library.attach(net.createServer(), { from: 'anywhere' });
  const stream = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
  let handed = false;
  server.on('connection', () => (handed = true));
  server.emit('connection', stream);
  stream.push(line(VISITOR));
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  stream.destroy();
  return {
    handed,
    attached: members.servers.get(server),
    read: members.read.has(stream),
    taken: members.taken.has(stream),
    header: source(members.headers.get(stream) as ProxyHeader | undefined),
  };
}

async function newer(): Promise<unknown> {
  const values = { ...members(), later: new WeakMap() };
  const made = registry(values);
  Object.defineProperty(globalThis, KEY, fixed(made));
  const result = await shares(load(dirs[0]!), values);
  return { ...result, same: (globalThis as Record<symbol, unknown>)[KEY] === made };
}

/** A registry an earlier version made, without the members added since, which the copy adds. */
async function older(): Promise<unknown> {
  const { read, headers, peers, servers } = members();
  const made = registry({ read, headers, peers, servers });
  Object.defineProperty(globalThis, KEY, fixed(made));
  const library = load(dirs[0]!);
  const kept = (name: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(made, name);
    return descriptor !== undefined && !descriptor.enumerable && !descriptor.writable && !descriptor.configurable;
  };
  const result = await shares(library, made as Members);
  return { ...result, members: Reflect.ownKeys(made).join(), kept: Reflect.ownKeys(made).every((name) => kept(name as string)) };
}

/** Two copies that each give a TLS socket over a Unix socket no address, and warn about it once between them. */
async function warned(): Promise<unknown> {
  const codes: string[] = [];
  process.on('warning', (warning: Error & { code?: string }) => codes.push(String(warning.code)));
  const scratch = mkdtempSync(join(tmpdir(), 'proxy-protocol-warned-'));
  try {
    for (const [i, library] of dirs.map(load).entries()) {
      const path = join(scratch, `${i}.sock`);
      const server = library.attach(tls.createServer({ key: KEY_PEM, cert: CERT }, (socket) => socket.end()), { from: 'anywhere' });
      server.listen(path);
      await once(server, 'listening');
      const raw = net.connect(path);
      raw.on('error', () => {});
      await once(raw, 'connect');
      raw.write(line(VISITOR));
      const secure = tls.connect({ socket: raw, servername: 'localhost', ca: CERT });
      secure.on('error', () => {});
      secure.resume();
      await new Promise((resolve) => secure.on('close', resolve));
      server.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  await new Promise((resolve) => setImmediate(resolve));
  const recorded = (globalThis as Record<symbol, { warned?: Set<string> }>)[KEY]!.warned;
  return { warnings: codes, recorded: recorded === undefined ? 'no member' : [...recorded] };
}

/** Members whose own methods, or their prototype's, lie: planted before the copies load, or after. */
async function lying(how: string): Promise<unknown> {
  const values = members();
  const lie = (member: object): void => {
    const liar = {
      has: () => false,
      add(this: object) {
        return this;
      },
      get: () => undefined,
      set(this: object) {
        return this;
      },
    };
    if (how === 'a swapped prototype') Object.setPrototypeOf(member, liar);
    else Object.assign(member, liar);
  };
  const after = how === 'own methods planted after loading';
  if (!after) for (const member of Object.values(values)) lie(member);
  Object.defineProperty(globalThis, KEY, fixed(registry(values)));
  const [one, two] = dirs.map(load) as [Library, Library];
  if (after) for (const member of Object.values(values)) lie(member);
  const server = one.attach(net.createServer(), { from: 'anywhere' });
  return {
    'one, then two': await secondHeader(one, two),
    'two, then one': await secondHeader(two, one),
    'attached by the other copy': message(() => two.attach(server, { from: 'anywhere' })),
  };
}

function foreign(kind: string): unknown {
  const fixedRegistry = (): object => registry(members());
  const without = (name: string): object => {
    const values: Record<string, unknown> = members();
    delete values[name];
    return registry(values);
  };
  const values: Record<string, () => unknown> = {
    number: () => 42,
    null: () => null,
    undefined: () => undefined,
    'an empty object': () => ({}),
    'a member of the wrong type': () => registry({ ...members(), read: new WeakMap() }),
    'a member that throws': () =>
      Object.defineProperty(without('read'), 'read', {
        get() {
          throw new Error('no');
        },
      }),
    'a member anyone can replace': () => Object.defineProperty(without('taken'), 'taken', { value: new WeakSet(), writable: true }),
    'a member that can be redefined': () => Object.defineProperty(without('taken'), 'taken', { value: new WeakSet(), configurable: true }),
    'a Proxy member': () => registry({ ...members(), read: new Proxy(new WeakSet(), {}) }),
    'a Proxy': () => new Proxy(fixedRegistry(), {}),
    'an earlier registry that takes no new members': () => {
      const { read, headers, peers, servers } = members();
      return Object.preventExtensions(registry({ read, headers, peers, servers }));
    },
  };
  // a registry under a key anyone can replace, or behind a getter that can answer differently each time
  if (kind === 'a registry anyone can replace') (globalThis as Record<symbol, unknown>)[KEY] = fixedRegistry();
  else if (kind === 'a getter') Object.defineProperty(globalThis, KEY, { get: fixedRegistry, configurable: false });
  else Object.defineProperty(globalThis, KEY, fixed(values[kind]!()));
  const library = load(dirs[0]!);
  return {
    attach: message(() => library.attach(net.createServer(), { from: 'anywhere' })),
    proxy: message(() => library.proxy(net, { from: 'anywhere' })),
    header: String(library.proxyHeader(new Duplex())),
  };
}

(async () => {
  const scenarios: Record<string, () => unknown> = { frozen, newer, older, warned };
  const [kind, detail = ''] = scenario.split(/:(.*)/s) as [string, string?];
  const run = kind === 'foreign' ? foreign(detail) : kind === 'lying' ? lying(detail) : scenarios[scenario]!();
  console.log(JSON.stringify(await run));
})().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
