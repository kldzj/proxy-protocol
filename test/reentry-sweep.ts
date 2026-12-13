// The sweep for reentry.test.ts, in its own process so that an 'error' nothing listens for is thrown as it would be in
// an app, and where it lands is part of what is checked. Argument: net, tls, tls-addressed, pairs or sweep. Prints
// { total, hooked, driven, reached, failures }: the cases whose hooks all ran their action, those whose driver ran,
// and those where both did.
//
// An app's stream runs its own code inside the library: in its 'newListener' and 'removeListener' hooks, which fire on
// each listener the library adds or removes, in its _read, which the library's reads call, and in a getter for its
// emit, which Node reads for each event. A getter for its push checks that the library never reads it. Every
// combination of hook, action and driver below must give one outcome, before the server's 'close', and leave nothing
// behind, push and emit included. The only 'error' that may go unheard is one a hook emits itself while the stream has
// no 'error' listener, which throws there as it would without the library.
import net from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { attach, inspectState } from '../src/attach';

const HEADER = Buffer.from('PROXY TCP4 203.0.113.7 198.51.100.9 51234 443\r\n', 'latin1');
const GARBAGE = Buffer.from('GET / HTTP/1.1\r\n\r\n', 'latin1');
const HEADER_TIMEOUT = 10;

interface Case {
  name: string;
  server: net.Server;
  stream: Duplex;
  variant: Variant;
  outcomes: string[];
  // the server's, shared with every case on it: outcomes, its 'close' and close() callbacks, in order
  log: string[];
  // the test's own listeners
  known: Set<Function>;
  // listeners added by anyone else before the stream was handed on
  library: Set<Function>;
  libraryAdds: number;
  libraryErrorAdds: number;
  handed: boolean;
  // close() was called on its server
  closed: boolean;
  armed: boolean;
  // errors emitted with no 'error' listener, with whether a hook's action was running
  unheard: { error: unknown; own: boolean }[];
  // a hook's action is running
  acting: number;
  // emitted while one of the library's 'error' listeners was on
  heard: boolean;
  threw?: unknown;
  hooks: number;
  ran: number;
  // emit('connection') returned, and the driver was called
  driven: boolean;
  // the test's own pushes running, which the push getter doesn't count as the library's
  pushing: number;
  // the hooks in the stream's _read and its emit getter
  onRead?: () => void;
  onEmitRead?: () => void;
  // the stream's own push and emit, which the library must leave as they were
  push: PropertyDescriptor;
  emit: PropertyDescriptor;
  // what checkSettled saw, which cleaning up must not change
  settledOutcomes: number;
  settledUnheard: number;
  bad: string[];
}

type Action = (c: Case) => unknown;

function push(c: Case, chunk: Buffer | null): boolean {
  c.pushing++;
  try {
    return c.stream.push(chunk);
  } finally {
    c.pushing--;
  }
}

const shutDown = (c: Case): void => {
  c.closed = true;
  c.server.close(() => c.log.push('a close() callback'));
};

const ACTIONS: Record<string, Action> = {
  close: shutDown,
  destroy: (c) => c.stream.destroy(),
  destroyWithError: (c) => c.stream.destroy(new Error('destroyed')),
  end: (c) => push(c, null),
  header: (c) => push(c, HEADER),
  garbage: (c) => push(c, GARBAGE),
  // every write fails
  write: (c) => c.stream.write('x'),
  emitError: (c) => c.stream.emit('error', new Error('emitted')),
};

const DRIVERS: Record<string, Action> = {
  none: () => {},
  header: (c) => push(c, HEADER),
  headerAndData: (c) => push(c, Buffer.concat([HEADER, Buffer.from('data')])),
  headerAndEnd: (c) => {
    push(c, HEADER);
    push(c, null);
  },
  garbage: (c) => push(c, GARBAGE),
  end: (c) => push(c, null),
  destroy: (c) => c.stream.destroy(),
  destroyWithError: (c) => c.stream.destroy(new Error('driver')),
  close: shutDown,
  write: (c) => c.stream.write('x'),
};
// pushed before the stream is passed on, which the library reads within the emit
const BUFFERED: Record<string, Action> = {
  bufferedHeader: DRIVERS.header!,
  bufferedHeaderAndData: DRIVERS.headerAndData!,
  bufferedHeaderAndEnd: DRIVERS.headerAndEnd!,
  bufferedGarbage: DRIVERS.garbage!,
};
const ALL_DRIVERS: Record<string, Action> = { ...DRIVERS, ...BUFFERED };

interface Variant {
  emitClose: boolean;
  autoDestroy: boolean;
  // _destroy fails, at once or on a later turn
  failing?: 'sync' | 'async';
}

const VARIANTS: Variant[] = [
  { emitClose: true, autoDestroy: true },
  { emitClose: false, autoDestroy: true },
  { emitClose: true, autoDestroy: false },
  { emitClose: false, autoDestroy: false },
  { emitClose: true, autoDestroy: true, failing: 'sync' },
  { emitClose: true, autoDestroy: true, failing: 'async' },
  { emitClose: false, autoDestroy: true, failing: 'async' },
];

const describe = (variant: Variant): string =>
  `emitClose=${variant.emitClose} autoDestroy=${variant.autoDestroy}${variant.failing ? ` destroy fails ${variant.failing}` : ''}`;

// The library adds and removes one 'readable' listener, one 'end' one, two 'error' ones, its own and the guard of a
// stream it lets go, and one 'close' one, two on a TLS server, where the link to the TLSSocket has its own. The guard's
// 'close' listener is never added to these streams, which are closed as soon as they are destroyed. It calls the
// stream's _read as it reads, and Node reads its emit for each event the reads bring.
type Hook = 'newListener' | 'removeListener' | '_read' | 'emit';
const HOOKED: { hooks: readonly Hook[]; event: string; nth: number }[] = [
  { hooks: ['newListener', 'removeListener'], event: 'error', nth: 1 },
  { hooks: ['newListener', 'removeListener'], event: 'error', nth: 2 },
  { hooks: ['newListener', 'removeListener'], event: 'close', nth: 1 },
  { hooks: ['newListener', 'removeListener'], event: 'end', nth: 1 },
  { hooks: ['newListener', 'removeListener'], event: 'readable', nth: 1 },
  { hooks: ['_read'], event: 'read', nth: 1 },
  ...[1, 2, 3, 4].map((nth) => ({ hooks: ['emit'] as Hook[], event: 'emit', nth })),
];
const HOOKED_TLS = [...HOOKED, { hooks: ['newListener', 'removeListener'] as Hook[], event: 'close', nth: 2 }];

// errors a stream emitted with no listener, which the process sees as uncaught
const unheard = new WeakSet<object>();
const foreign: string[] = [];
process.on('uncaughtException', (error) => {
  if (!unheard.has(error)) foreign.push(String(error));
});

function libraryPresent(c: Case): string[] {
  return c.stream.eventNames().flatMap((name) => c.stream.listeners(name).filter((fn) => c.library.has(fn)).map(() => String(name)));
}

/** A stream whose hooks report what the library does to it, and which records each 'error' nothing listens for. */
function makeCase(name: string, server: net.Server, variant: Variant, addressed = false): Case {
  const { failing, ...options } = variant;
  let onRead: (() => void) | undefined;
  const stream = new Duplex({
    ...options,
    read() {
      onRead?.();
    },
    write(_chunk, _encoding, callback) {
      callback(new Error('write failed'));
    },
    destroy(error, callback) {
      if (failing === undefined) callback(error);
      else if (failing === 'sync') callback(new Error('destroy failed'));
      else setImmediate(() => callback(new Error('destroy failed later')));
    },
  });
  // so that a TLS server links it by its 4-tuple
  if (addressed) Object.assign(stream, ADDRESSES);
  const c: Case = {
    name,
    server,
    stream,
    variant,
    outcomes: [],
    log: logs.get(server)!,
    known: new Set(),
    library: new Set(),
    libraryAdds: 0,
    libraryErrorAdds: 0,
    handed: false,
    closed: false,
    armed: true,
    unheard: [],
    acting: 0,
    heard: false,
    hooks: 0,
    ran: 0,
    driven: false,
    pushing: 0,
    push: {},
    emit: {},
    settledOutcomes: 0,
    settledUnheard: 0,
    bad: [],
  };
  onRead = () => c.onRead?.();
  const pushes = stream.push;
  Object.defineProperty(stream, 'push', {
    configurable: true,
    enumerable: false,
    get() {
      if (c.pushing === 0 && !c.handed) c.bad.push('read its push');
      return pushes;
    },
  });
  c.push = Object.getOwnPropertyDescriptor(stream, 'push')!;
  const emit = stream.emit;
  const emits = function (this: Duplex, event: string | symbol, ...args: unknown[]): boolean {
    if (event === 'error' && this.listenerCount('error') === 0) {
      // what a hook's action emits, or makes the stream emit, as it runs
      c.unheard.push({ error: args[0], own: c.acting > 0 });
      if (typeof args[0] === 'object' && args[0] !== null) unheard.add(args[0]);
    } else if (event === 'error' && this.listeners('error').some((fn) => c.library.has(fn))) {
      c.heard = true;
    }
    return Reflect.apply(emit, this, [event, ...args]);
  } as Duplex['emit'];
  const broken = (): boolean => stream.destroyed || stream.errored !== null;
  // as the event being emitted began, before the action of a hook in the getter below
  let brokenAtEmit = false;
  // read by Node for each event
  Object.defineProperty(stream, 'emit', {
    configurable: true,
    enumerable: false,
    get() {
      if (c.pushing === 0 && c.acting === 0) {
        brokenAtEmit = broken();
        c.onEmitRead?.();
      }
      return emits;
    },
  });
  c.emit = Object.getOwnPropertyDescriptor(stream, 'emit')!;
  const track = (event: string | symbol, fn: Function): void => {
    if (c.handed || c.known.has(fn)) return;
    c.library.add(fn);
    c.libraryAdds++;
    if (event === 'error') c.libraryErrorAdds++;
  };
  c.known.add(track);
  stream.on('newListener', track);
  // before any hook's action, which may break the stream as this listener goes
  const untrack = (event: string | symbol, fn: Function): void => {
    if (event !== 'error' || c.handed || c.outcomes.length > 0 || !c.library.has(fn)) return;
    if (!libraryPresent(c).includes('error') && (c.acting > 0 ? broken() : brokenAtEmit)) c.bad.push("let go of its last 'error' listener on a broken stream");
  };
  c.known.add(untrack);
  stream.on('removeListener', untrack);
  return c;
}

/**
 * Runs `action` in `hook` the `nth` time the library adds or removes a listener for `event`, calls the stream's _read
 * or Node reads its emit.
 */
function hookInto(c: Case, hook: Hook, event: string, nth: number, action: Action): void {
  let count = 0;
  c.hooks++;
  const act = (): void => {
    if (!c.armed || c.handed || c.outcomes.length > 0 || ++count !== nth) return;
    c.ran++;
    c.acting++;
    try {
      action(c);
    } finally {
      c.acting--;
    }
  };
  if (hook === '_read') {
    c.onRead = act;
    return;
  }
  if (hook === 'emit') {
    c.onEmitRead = act;
    return;
  }
  const run = (name: string | symbol, fn: Function): void => {
    if (name !== event || !c.library.has(fn)) return;
    if (!c.armed || ++count !== nth) return;
    c.ran++;
    c.acting++;
    try {
      action(c);
    } finally {
      c.acting--;
    }
  };
  c.known.add(run);
  c.stream.on(hook, run);
}

// whether the stream's push and emit are its own again
function restored(c: Case): boolean {
  const same = (a: PropertyDescriptor | undefined, b: PropertyDescriptor): boolean => a !== undefined && a.get === b.get && a.value === b.value;
  return same(Object.getOwnPropertyDescriptor(c.stream, 'push'), c.push) && same(Object.getOwnPropertyDescriptor(c.stream, 'emit'), c.emit);
}

// Each case has a server of its own, so these never meet another case's link.
const ADDRESSES = { remoteAddress: '192.0.2.1', remotePort: 40000, localAddress: '192.0.2.2', localPort: 443 };

const logs = new WeakMap<net.Server, string[]>();

function outcome(c: Case | undefined, what: string): void {
  if (c === undefined) return;
  c.outcomes.push(what);
  for (const after of ["the server's 'close'", 'a close() callback']) if (c.log.includes(after)) c.bad.push(`${what} after ${after}`);
  c.log.push(what);
}

function serve(secure: boolean, strict: boolean, cases: Map<Duplex, Case>): net.Server {
  const server = attach(secure ? tls.createServer({}) : net.createServer(), { from: 'anywhere', strict, headerTimeout: HEADER_TIMEOUT });
  const log: string[] = [];
  logs.set(server, log);
  server.on('close', () => log.push("the server's 'close'"));
  const of = (socket: unknown): Case | undefined => cases.get(socket as Duplex);
  server.prependListener('connection', (socket: Duplex) => {
    const c = of(socket);
    if (c === undefined) return;
    outcome(c, 'handed on');
    if (socket.destroyed || socket.errored || socket.readableEnded) c.bad.push('handed on unusable');
    if (c.heard) c.bad.push('handed on after an error the library heard');
    if (c.closed) c.bad.push('handed on after close()');
    if (!restored(c)) c.bad.push('handed on without its own push or emit');
    const left = libraryPresent(c);
    // the link from a TLS server's raw socket to its TLSSocket stays until they are linked or the raw socket closes
    const allowed = secure ? ['close'] : [];
    if (left.length > allowed.length || left.some((name) => !allowed.includes(name))) c.bad.push(`handed on with ${left.join(',')}`);
    c.handed = true;
    const quiet = (): void => {};
    c.known.add(quiet);
    socket.on('error', quiet);
  });
  server.on('proxyProtocolError', (error: { code: string }, socket: Duplex) => outcome(of(socket), `error ${error.code}`));
  server.on('proxyProtocolDrop', (reason: string, socket: Duplex) => outcome(of(socket), `drop ${reason}`));
  // tls servers emit it for a TLSSocket's failed handshake, which isn't what is checked here
  server.on('tlsClientError', () => {});
  return server;
}

function inject(c: Case, driver: string): void {
  try {
    const before = driver in BUFFERED;
    if (before) ALL_DRIVERS[driver]!(c);
    c.server.emit('connection', c.stream);
    c.driven = true;
    if (!before) ALL_DRIVERS[driver]!(c);
  } catch (error) {
    c.threw = error;
  }
}

/** After a deadline timer created before it, and what that deadline queues. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, HEADER_TIMEOUT * 3));
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

// what a hook's action emitted, or made the stream emit, as it ran, with no 'error' listener on
const own = (c: Case, error: unknown): boolean => c.unheard.some((unheard) => unheard.own && unheard.error === error);

function checkSettled(c: Case): void {
  if (c.threw !== undefined && !own(c, c.threw)) c.bad.push(`threw ${String(c.threw)}`);
  const stray = c.unheard.find((unheard) => !unheard.own);
  if (stray !== undefined) c.bad.push(`uncaught ${String(stray.error)}`);
  if (c.outcomes.length !== 1) c.bad.push(`outcomes ${JSON.stringify(c.outcomes)}`);
  const state = inspectState(c.server)!;
  if (state.pending !== 0) c.bad.push(`pending ${state.pending}`);
  if (!c.handed && state.links !== 0) c.bad.push(`links ${state.links} after ${c.outcomes[0] ?? 'no outcome'}`);
  if (!c.handed && !c.stream.destroyed) c.bad.push('not destroyed');
  if (!restored(c)) c.bad.push('left without its own push or emit');
  if (c.closed) for (const after of ["the server's 'close'", 'a close() callback']) if (!c.log.includes(after)) c.bad.push(`close() without ${after}`);
  c.settledOutcomes = c.outcomes.length;
  c.settledUnheard = c.unheard.length;
}

async function cleanUp(cases: Case[]): Promise<void> {
  for (const c of cases) {
    c.armed = false;
    c.stream.destroy();
    c.server.close();
  }
  await settle();
  for (const c of cases) {
    const { pending, links } = inspectState(c.server)!;
    if (pending !== 0) c.bad.push(`pending ${pending} after close()`);
    if (links !== 0) c.bad.push(`links ${links} after close()`);
    if (!c.log.includes("the server's 'close'")) c.bad.push("no 'close' after close()");
    const left = libraryPresent(c);
    // A stream that emits no 'close' and fails its _destroy later keeps the guard against that failure, and the 'close'
    // listener that would take it off.
    if (!c.variant.emitClose && c.variant.failing === 'async') for (const name of ['close', 'error']) if (left.includes(name)) left.splice(left.indexOf(name), 1);
    if (c.stream.closed && left.length > 0) c.bad.push(`closed with ${left.join(',')}`);
    if (c.outcomes.length !== c.settledOutcomes) c.bad.push(`outcomes ${JSON.stringify(c.outcomes)} after close()`);
    const stray = c.unheard.slice(c.settledUnheard).find((unheard) => !unheard.own);
    if (stray !== undefined) c.bad.push(`uncaught ${String(stray.error)} after close()`);
  }
}

type Failures = Map<string, { count: number; example: string }>;
// With SWEEP_UNREACHED set, the cases whose hooks didn't all run, or whose driver didn't, are listed on stderr.
const unreached = new Map<string, number>();

/** Adds the cases' failures, grouped by what went wrong and in which hook and action, with one case each. */
function collect(cases: Case[], failures: Failures): void {
  for (const c of cases) {
    for (const bad of c.bad) {
      const key = `${c.name.split(' driver=')[0]}: ${bad}`;
      const group = failures.get(key) ?? { count: 0, example: c.name };
      group.count++;
      failures.set(key, group);
    }
  }
}

interface Reach {
  total: number;
  hooked: number;
  driven: number;
  reached: number;
}

function count(cases: Case[]): Reach {
  const hooked = (c: Case): boolean => c.ran === c.hooks;
  for (const c of cases.filter((c) => !hooked(c) || !c.driven)) {
    const key = `${hooked(c) ? '' : 'hook '}${c.driven ? '' : 'driver '}${c.name.replace(/ strict=.*/, '')}`;
    unreached.set(key, (unreached.get(key) ?? 0) + 1);
  }
  return {
    total: cases.length,
    hooked: cases.filter(hooked).length,
    driven: cases.filter((c) => c.driven).length,
    reached: cases.filter((c) => hooked(c) && c.driven).length,
  };
}

function add(sum: Reach, more: Reach): Reach {
  return { total: sum.total + more.total, hooked: sum.hooked + more.hooked, driven: sum.driven + more.driven, reached: sum.reached + more.reached };
}

async function runBatches(all: Generator<() => Case>, failures: Failures, size = 1_000): Promise<Reach> {
  let sum: Reach = { total: 0, hooked: 0, driven: 0, reached: 0 };
  for (;;) {
    const batch: Case[] = [];
    while (batch.length < size) {
      const next = all.next();
      if (next.done) break;
      batch.push(next.value());
    }
    if (batch.length === 0) return sum;
    await settle();
    for (const c of batch) checkSettled(c);
    sum = add(sum, count(batch));
    await cleanUp(batch);
    collect(batch, failures);
  }
}

function* single(secure: boolean, drivers: string[], addressed = false): Generator<() => Case> {
  for (const { hooks, event, nth } of secure ? HOOKED_TLS : HOOKED) {
    for (const hook of hooks) {
      for (const action of Object.keys(ACTIONS)) {
        for (const driver of drivers) {
          for (const variant of VARIANTS) {
            for (const strict of [true, false]) {
              yield () => {
                const cases = new Map<Duplex, Case>();
                const server = serve(secure, strict, cases);
                const name = `${hook} ${event}#${nth} ${action} driver=${driver} strict=${strict} ${describe(variant)}`;
                const c = makeCase(name, server, variant, addressed);
                cases.set(c.stream, c);
                hookInto(c, hook, event, nth, ACTIONS[action]!);
                inject(c, driver);
                return c;
              };
            }
          }
        }
      }
    }
  }
}

// One hook changes the stream as the library removes a listener, and another emits an 'error' as the library adds its
// guard, which is where a guard that comes too late would let it through.
function* paired(secure: boolean): Generator<() => Case> {
  for (const { event, nth } of (secure ? HOOKED_TLS : HOOKED).filter((hooked) => hooked.hooks.includes('removeListener') && !(hooked.event === 'error' && hooked.nth === 2))) {
    for (const action of ['destroy', 'destroyWithError', 'close', 'end', 'write', 'emitError']) {
      for (const driver of secure ? ['header', 'headerAndData', 'bufferedHeaderAndData'] : ['header', 'headerAndData', 'garbage', 'none', 'bufferedHeader', 'bufferedGarbage']) {
        for (const variant of VARIANTS) {
          for (const strict of [true, false]) {
            yield () => {
              const cases = new Map<Duplex, Case>();
              const server = serve(secure, strict, cases);
              const name = `${secure ? 'tls ' : ''}removeListener ${event}#${nth} ${action} and newListener error#2 emitError driver=${driver} strict=${strict} ${describe(variant)}`;
              const c = makeCase(name, server, variant, secure);
              cases.set(c.stream, c);
              hookInto(c, 'removeListener', event, nth, ACTIONS[action]!);
              hookInto(c, 'newListener', 'error', 2, ACTIONS.emitError!);
              inject(c, driver);
              return c;
            };
          }
        }
      }
    }
  }
}

function* all(...parts: Generator<() => Case>[]): Generator<() => Case> {
  for (const part of parts) yield* part;
}

// A handed-on stream destroyed without a 'close' stays linked until a later connection's link sweeps it out, and its
// hook runs the action on that connection then. Or close() sweeps it out, and its hook passes in the next connection.
async function sweepingOut(failures: Failures): Promise<Reach> {
  const firsts: Case[] = [];
  const seconds: { c: Case; action: string; driver: string; byClose: boolean }[] = [];
  const plans = [
    ...Object.keys(ACTIONS)
      .filter((name) => !['header', 'garbage'].includes(name))
      .map((action) => ({ action, byClose: false })),
    { action: 'inject', byClose: true },
  ];
  for (const { action, byClose } of plans) {
    for (const driver of ['header', 'headerAndData', 'headerAndEnd']) {
      for (const variant of VARIANTS) {
        for (const strict of [true, false]) {
          for (const addressed of [false, true]) {
            const cases = new Map<Duplex, Case>();
            const server = serve(true, strict, cases);
            const name = `sweeping out ${byClose ? 'by close() ' : ''}${action} driver=${driver} strict=${strict} ${describe(variant)} addressed=${addressed}`;
            const first = makeCase(name, server, { emitClose: false, autoDestroy: true }, addressed);
            cases.set(first.stream, first);
            inject(first, 'header');
            firsts.push(first);
            // another 4-tuple, so the second isn't linked in place of the first
            const second = makeCase(name, server, variant, false);
            if (addressed) Object.assign(second.stream, { ...ADDRESSES, remotePort: ADDRESSES.remotePort + 1 });
            second.hooks = 1;
            cases.set(second.stream, second);
            seconds.push({ c: second, action, driver, byClose });
          }
        }
      }
    }
  }
  await settle();
  for (const [i, { c: second, action, driver, byClose }] of seconds.entries()) {
    const first = firsts[i]!;
    first.stream.destroy();
    const run = (event: string | symbol, fn: Function): void => {
      if (!first.armed || event !== 'close' || !first.library.has(fn)) return;
      second.ran++;
      if (byClose) inject(second, driver);
      else ACTIONS[action]!(second);
    };
    first.known.add(run);
    first.stream.on('removeListener', run);
    if (byClose) shutDown(second);
    else inject(second, driver);
  }
  await settle();
  for (const c of [...firsts, ...seconds.map(({ c }) => c)]) checkSettled(c);
  const both = [...firsts, ...seconds.map(({ c }) => c)];
  await cleanUp(both);
  collect(both, failures);
  return count(seconds.map(({ c }) => c));
}

async function main(which: string): Promise<void> {
  // TLS sockets over these address-less streams warn before Node.js 26.14, which isn't what is checked here
  process.removeAllListeners('warning');
  const failures: Failures = new Map();
  const headed = ['header', 'headerAndData', 'headerAndEnd', 'bufferedHeader', 'bufferedHeaderAndData', 'bufferedHeaderAndEnd'];
  const parts: Record<string, () => Promise<Reach>> = {
    net: () => runBatches(single(false, Object.keys(ALL_DRIVERS)), failures),
    tls: () => runBatches(single(true, headed), failures),
    'tls-addressed': () => runBatches(single(true, headed, true), failures),
    pairs: () => runBatches(all(paired(false), paired(true)), failures),
    sweep: () => sweepingOut(failures),
  };
  const reach = await parts[which]!();
  if (process.env.SWEEP_UNREACHED) process.stderr.write(`${[...unreached].map(([key, count]) => `${count} ${key}`).sort().join('\n')}\n`);
  const lines = [...failures].map(([key, { count, example }]) => `${key} (${count}, such as ${example})`).sort();
  for (const error of foreign) lines.push(`uncaught, from no stream: ${error}`);
  process.stdout.write(JSON.stringify({ ...reach, failures: lines }));
}

// The 'uncaughtException' listener above would hide a failure of the sweep itself.
main(process.argv[2]!).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
