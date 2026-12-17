import { AsyncResource } from 'node:async_hooks';
import * as net from 'node:net';
import { Duplex } from 'node:stream';
import { MAX_RECEIVED, ProtocolError, type ProtocolErrorCode } from './errors';
import type { ProxyHeader } from './header';
import { type Options, type ResolvedOptions, resolveOptions } from './options';
import { type Decision, decide, needed, signatureMatched, V2_MAX } from './parse';
import { attachedBy, isTaken, markRefusedTls, opaque, refusal, refusedTls, setAttached, setTaken, shared } from './registry';
import { applyHeader, fits, headerOf, markRead, wasRead } from './socket';
import { carry, inherit, type Refusal, release as unlinkTls, remember, sweep, unreadableEnds } from './tls-link';

/**
 * Why a connection the library held, or dropped as it arrived, ended without reaching your code or
 * `'proxyProtocolError'`. Its peer ended it (`'closed'`), its peer reset it, it failed or other code destroyed it with
 * an error (`'reset'`), the server's `close()` or `closeAllConnections()` destroyed it (`'server-closed'`), or other
 * code destroyed it without an error (`'destroyed'`).
 */
export type ProxyProtocolDropReason = 'closed' | 'reset' | 'server-closed' | 'destroyed';

type Emit = (this: net.Server, event: string | symbol, ...args: unknown[]) => boolean;
type Method = (this: net.Server, ...args: unknown[]) => unknown;

export interface State {
  options: ResolvedOptions;
  /** A tls.Server, https and http2's secure servers included: its app sees TLSSockets, not the raw sockets. */
  secure: boolean;
  /** An http.Server, which reads the socket's handle, so that a paused socket's requests reach it all the same. */
  http: boolean;
  /**
   * A TLS or HTTP/2 server, which reads what a socket buffers on the next tick, so that it gets the socket before Node
   * sets the flow as the library's 'readable' listener goes.
   */
  early: boolean;
  /** Sockets the library still holds, each with what lets it go when the server closes. */
  pending: Map<net.Socket, () => void>;
  /** `${remoteAddress}|${remotePort}|${localAddress}|${localPort}` to the raw socket, for TLS servers. */
  links: Map<string, net.Socket>;
  /** Raw sockets of TLS servers with a header and no addresses, such as a pipe's, which only `tlsSocket.socket` can link. */
  unkeyed: Set<net.Socket>;
  /** How many more raw or TLS sockets before destroyed entries are swept out of `links` and `unkeyed`. */
  sweepIn: number;
  /** How many times close() or closeAllConnections() has been called, for a hand-on that one interrupts. */
  shutdowns: number;
  /** How many close() or closeAllConnections() calls are running. Connections that arrive meanwhile are dropped. */
  closing: number;
  /** close() was called, and the server's 'close' or 'listening' is still to come. Connections that arrive are dropped. */
  stopping: boolean;
  /** While close() or closeAllConnections() lets held connections go, the calls their hooks make, to run after its own. */
  deferred: (() => unknown)[] | undefined;
  /** Drops queued and not yet emitted, which the server's 'close' and with it the callbacks of close() wait for. */
  queued: number;
  /** The server's emit from before `attach`, resolved at call time. */
  originalEmit: Emit;
}

export const states = new WeakMap<net.Server, State>();

/** For tests: how many sockets the library holds and keeps for linking for `server`. */
export function inspectState(server: net.Server): { pending: number; links: number } | undefined {
  const state = states.get(server);
  return state && { pending: state.pending.size, links: state.links.size + state.unkeyed.size };
}

// With this many bytes the decision function always has an answer.
const LIMIT = V2_MAX;
const EMPTY = Buffer.alloc(0);
// setTimeout fires at once, with a warning, for longer delays, so a longer headerTimeout waits this long
const MAX_DELAY = 2 ** 31 - 1;

const MISSING = 'The connection did not start with a PROXY protocol header. Send the header from the proxy, or set strict: false to also accept connections without one.';
const UNTRUSTED = "The connection came from an address that is not listed in from. Add the proxy's address to from, or set strict: false to hand such connections on untouched.";
const ENDED = 'The connection ended before its PROXY protocol header was complete.';
const UNSUPPORTED =
  "The socket can't take the visitor's address from the PROXY protocol header, as its own remoteAddress or another of its address properties can't be redefined. Set overrideRemote: false if only remoteAddress is fixed, or pass in a stream the library can add properties to.";
const UNSHARED =
  "In a global scope that takes no new properties, the library marks each socket it reads on the socket itself, for other copies of the library to see, and this socket can't take the mark. Pass in a stream the library can add properties to.";
const DECODES =
  'The socket decodes what it reads into text or objects, so no PROXY protocol header can be read from it. Pass in a stream that reads bytes, and call setEncoding() only once your code has it.';
const CONSUMED =
  "Other code read from the socket before the library could read its PROXY protocol header, and didn't put what it read back, so the bytes that follow can't be trusted to start with the header. Pass the socket on before reading from it, or put back what your code read with unshift().";
const UNCOUNTED =
  "Other code read from the socket before the library read its PROXY protocol header, and as the socket doesn't count all the bytes it holds, the library can't tell whether they were put back. Pass the stream on before reading from it, and leave it to the library until your code has it.";
const UNCARRIED =
  "The TLS socket can't take the visitor's address and the library's marks from the socket under it, as code that ran during its handshake fixed one of its properties or made it take no new properties. Leave the TLS socket's properties alone until your code has it.";
const OPAQUE = "The socket is a Proxy, whose traps would answer for the library's marks on the stream it wraps. Pass in the stream itself.";
const OPAQUE_UNDER = "The TLS socket is over a Proxy, whose traps would answer for the library's marks on the socket it wraps. Make the TLS socket over the socket itself.";
const HELD_UNDER =
  'The TLS socket was made over a socket that an attached server still holds for its PROXY protocol header. Make the TLS socket once your code has the socket from that server.';
const UNLINKED =
  "Node.js can't report the socket's addresses, which the library needs to link the TLS socket to its header. Pass the socket in before sealing it.";
const UNREADABLE = "Node.js can't report the socket's addresses, as code made it take no new properties before Node.js read them. Pass the socket in before sealing it.";
const SEALED_WHILE_HELD =
  "Node.js can't report the socket's addresses, which the library needs to link the TLS socket to its header, as code made it take no new properties while the library was reading that header. Leave the socket's properties alone until your code has it.";
const SEALED_IN_HANDSHAKE =
  "Node.js can't report the TLS socket's addresses, which the library needs to link it to its header, as code that ran during its handshake made it take no new properties before Node.js read them. Leave the TLS socket's properties alone until your code has it.";
const EARLY = "The library can't link this TLS socket to the connection under it during the handshake. Pass it on from the TLS server's 'secureConnection' listener.";
const LISTENER_HOOK = "A stream hook threw while the library was setting up the connection. Check the stream's newListener and removeListener hooks.";
const READ_FAILED = "The stream threw while the library was reading the PROXY protocol header. Check its read() method and 'data' listeners.";
const REFUSALS: Record<Refusal['reason'], string> = {
  opaque: OPAQUE_UNDER, held: HELD_UNDER, uncarried: UNCARRIED, unlinked: UNLINKED, sealed: SEALED_IN_HANDSHAKE, early: EARLY, hook: LISTENER_HOOK,
};
const FROZEN = "The socket is frozen, so the library can't listen to it for its PROXY protocol header or put the visitor's address on it. Pass in a stream that isn't frozen.";
const timedOut = (ms: number) => `No complete PROXY protocol header arrived within headerTimeout (${ms} ms). Check that the proxy sends one, or raise headerTimeout.`;

function ignore(): void {}

// isPaused() is also true while a 'readable' listener keeps the stream from flowing, as the library's does. With
// readableFlowing null for the call, it tells whether other code paused the stream.
function pausedByOthers(socket: net.Socket): boolean {
  const flowing = socket.readableFlowing;
  setFlowing(socket, null);
  try {
    return socket.isPaused();
  } finally {
    setFlowing(socket, flowing);
  }
}

function setFlowing(socket: net.Socket, flowing: boolean | null): void {
  (socket as { readableFlowing: boolean | null }).readableFlowing = flowing;
}

const MODULES: [string, () => { createServer: unknown }][] = [
  ['http', () => require('node:http')],
  ['https', () => require('node:https')],
  ['http2', () => require('node:http2')],
  ['net', () => require('node:net')],
  ['tls', () => require('node:tls')],
];

function describe(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return `a ${typeof value}`;
  const name: unknown = value.constructor?.name;
  return typeof name === 'string' && name !== 'Object' ? `an object of class ${name}` : 'a plain object';
}

// Each check looks for a method of the class first, so that a server of another kind loads no module it doesn't use.
function isTlsServer(server: net.Server): boolean {
  return typeof (server as { addContext?: unknown }).addContext === 'function' && server instanceof (require('node:tls') as typeof import('node:tls')).Server;
}

function isHttpServer(server: net.Server): boolean {
  return typeof (server as { closeAllConnections?: unknown }).closeAllConnections === 'function' && server instanceof (require('node:http') as typeof import('node:http')).Server;
}

let http2Server: Function | undefined;

// Node doesn't export the class of http2.createServer()'s servers.
function isHttp2Server(server: net.Server): boolean {
  if (typeof (server as { updateSettings?: unknown }).updateSettings !== 'function') return false;
  http2Server ??= Object.getPrototypeOf((require('node:http2') as typeof import('node:http2')).createServer()).constructor as Function;
  return server instanceof http2Server;
}

/** `attach`, or the creator of a module that `proxy` wrapped. Refusals name what the user called. */
type Caller = 'attach' | 'createServer' | 'createSecureServer';

function notServer(value: unknown, caller: Caller): string {
  if (caller !== 'attach') return `proxy(module, options) needs the module's ${caller}() to return a net, tls, http, https or http2 server, got ${describe(value)}`;
  const create = typeof value === 'object' && value !== null ? (value as { createServer?: unknown; createSecureServer?: unknown }) : undefined;
  if (create && (typeof create.createServer === 'function' || typeof create.createSecureServer === 'function')) {
    const name = MODULES.find(([, load]) => load().createServer === create.createServer)?.[0];
    if (name === undefined) return 'attach(server, options) needs a server, not a module, use proxy(module, options) to wrap the module or pass the server it creates';
    return `attach(server, options) needs a server, not the ${name} module, use proxy(${name}, options) to wrap the module or pass a server such as ${name}.createServer()`;
  }
  return `attach(server, options) needs a net, tls, http, https or http2 server, got ${describe(value)}`;
}

function twice(caller: Caller, by: Caller): string {
  if (caller === 'attach') {
    if (by === 'attach') return 'attach(server, options) was already called for this server, call it once per server';
    return `attach(server, options) got a server that a proxy() copy's ${by}() already attached, leave out this attach() call`;
  }
  if (by === 'attach') return `proxy(module, options) got a server from ${caller}() that is already attached, attach the server or wrap its module, not both`;
  return `proxy(module, options) got a server from ${caller}() that a proxy() copy already attached, return a new server from each call and wrap the module once`;
}

function paused(caller: Caller): string {
  const called = caller === 'attach' ? 'attach(server, options)' : 'proxy(module, options)';
  const fix = caller === 'attach' ? 'Create the server without pauseOnConnect to attach to it' : `Call ${caller}() without pauseOnConnect`;
  return `${called} has to read the first bytes of each connection, but a server created with pauseOnConnect keeps them unread for another process. ${fix}`;
}

// The library puts its own emit(), close(), closeAllConnections() and [Symbol.asyncDispose]() on the server and, in a
// copy alone, its mark.
function takes(server: net.Server): boolean {
  if (!shared(server)) return false;
  for (const name of ['emit', 'close', 'closeAllConnections', Symbol.asyncDispose]) {
    const descriptor = Reflect.getOwnPropertyDescriptor(server, name);
    if (descriptor !== undefined ? !descriptor.configurable : !Object.isExtensible(server) && typeof (server as unknown as Record<PropertyKey, unknown>)[name] === 'function') return false;
  }
  return true;
}

function sealed(caller: Caller): string {
  const called = caller === 'attach' ? 'attach(server, options) got a server' : `proxy(module, options) got a server from ${caller}()`;
  return `${called} that is sealed, frozen or takes no new properties, and the library puts its own emit() and close() on the server and marks it as attached. Attach the server before you seal it`;
}

/** Reads the PROXY protocol header of every connection the server accepts before the server or the app sees it. */
export function attach<S extends net.Server>(server: S, options: Options): S {
  return install(server, 'attach', () => resolveOptions(options, 'attach'));
}

/**
 * `attach` with its options resolved by `resolve`, which runs before the checks on the server, as an option's getter
 * may attach it.
 */
export function install<S extends net.Server>(server: S, caller: Caller, resolve: () => ResolvedOptions): S {
  const refused = refusal(caller === 'attach' ? 'attach(server, options)' : 'proxy(module, options)');
  if (refused !== undefined) throw new TypeError(refused);
  if (!(server instanceof net.Server)) throw new TypeError(notServer(server, caller));
  const resolved = resolve();
  // by any copy of the library
  const by = attachedBy(server);
  if (by !== undefined) throw new TypeError(twice(caller, by as Caller));
  // net.Server keeps its pauseOnConnect option under this name, which Node doesn't document.
  if ((server as { pauseOnConnect?: unknown }).pauseOnConnect) throw new TypeError(paused(caller));
  if (!takes(server)) throw new TypeError(sealed(caller));
  // a copy alone, whose mark on the server another copy would otherwise miss
  if (!setAttached(server, caller)) throw new TypeError(sealed(caller));

  // An emit already on the instance (another tool's wrapper) is kept; otherwise the prototype's is looked up per call,
  // so a tool that patches the prototype later still runs.
  const own: Emit | undefined = Object.hasOwn(server, 'emit') ? server.emit : undefined;
  const state: State = {
    options: resolved,
    secure: isTlsServer(server),
    http: isHttpServer(server),
    early: isTlsServer(server) || isHttp2Server(server),
    pending: new Map(),
    links: new Map(),
    unkeyed: new Set(),
    sweepIn: 0,
    shutdowns: 0,
    closing: 0,
    stopping: false,
    deferred: undefined,
    queued: 0,
    originalEmit: function (this: net.Server) {
      return Reflect.apply(own ?? Object.getPrototypeOf(server).emit, this, arguments);
    },
  };

  function emit(this: net.Server, event: string | symbol, socket?: unknown, second?: unknown): boolean {
    if (event === 'close' && state.queued > 0) {
      const args = arguments;
      process.nextTick(() => Reflect.apply(emit, this, args));
      return this.listenerCount('close') > 0;
    }
    if (event === 'close' || event === 'listening') state.stopping = false;
    let failure: { thrown: unknown } | undefined;
    if (event === 'connection' && socket instanceof Duplex) {
      // What emit returns before any listener runs, even if the socket is held or refused.
      const heard = this.listenerCount('connection') > 0;
      if (refusedTls(socket)) return heard;
      // before its read mark, which its traps would answer for
      if (opaque(socket)) return connection(this, state, socket as net.Socket, arguments, heard);
      if (!wasRead(socket)) {
        const inherited = inherit(socket);
        if (inherited === undefined) return connection(this, state, socket as net.Socket, arguments, heard);
        if (inherited !== true && 'reason' in inherited) {
          refuseTls(this, state, socket as net.Socket, inherited);
          return heard;
        }
        if (inherited !== true) failure = inherited;
      }
      // Read by another attached server, so its TLSSocket is linked here. One that couldn't be would go on unread. A
      // frozen socket takes no listeners, so Node's tls throws on it, as it does without the library.
      if (state.secure) {
        let linkable;
        try {
          linkable = remember(state, socket as net.Socket, headerOf(socket) !== undefined);
        } catch (error) {
          // As for a held stream, keep the setup exception even if a hook throws again during cleanup.
          try {
            refuseTls(this, state, socket as net.Socket, { reason: 'hook', cleanup: unlinkTls(socket) });
          } finally {
            throw error;
          }
        }
        if (!linkable && !Object.isFrozen(socket)) {
          refuseTls(this, state, socket as net.Socket, { reason: 'unlinked' });
          if (failure) throw failure.thrown;
          return heard;
        }
        if (typeof linkable === 'object') failure ??= linkable;
      }
    }
    // before Node's tls, https and http2 listeners see the TLSSocket
    if (state.secure) {
      const tlsSocket = event === 'secureConnection' ? socket : event === 'tlsClientError' || event === 'keylog' ? second : undefined;
      if (tlsSocket instanceof net.Socket) {
        if (refusedTls(tlsSocket)) return false;
        // A linked TLSSocket reports the visitor's address, which must not be looked up as a 4-tuple.
        if (!wasRead(tlsSocket)) {
          const result = carry(state, tlsSocket);
          if (result !== true && 'reason' in result) {
            refuseTls(this, state, tlsSocket, result);
            return false;
          }
          if (result !== true) failure = result;
        }
      }
    }
    const delivered = Reflect.apply(own ?? Object.getPrototypeOf(server).emit, this, arguments);
    if (failure) throw failure.thrown;
    return delivered;
  }

  Object.defineProperty(server, 'emit', { value: emit, writable: true, configurable: true, enumerable: false });
  wrapClose(server, state, 'close');
  if (typeof (server as { closeAllConnections?: unknown }).closeAllConnections === 'function') wrapClose(server, state, 'closeAllConnections');
  if (typeof (server as { [Symbol.asyncDispose]?: unknown })[Symbol.asyncDispose] === 'function') wrapClose(server, state, Symbol.asyncDispose);
  states.set(server, state);
  return server;
}

// close() waits for every connection, and http's closeAllConnections() knows only the sockets its parser has seen, so a
// socket still sending its header would keep close() waiting until its deadline and outlive closeAllConnections().
// http2.createServer()'s servers dispose through net.Server's close(), past the instance's.
// Like emit, a method already on the instance is kept.
function wrapClose(server: net.Server, state: State, name: 'close' | 'closeAllConnections' | typeof Symbol.asyncDispose): void {
  const own: Method | undefined = Object.hasOwn(server, name) ? (server as unknown as Record<PropertyKey, Method>)[name] : undefined;
  const wrapper = ({
    [name](this: net.Server): unknown {
      const original = (): unknown => Reflect.apply(own ?? Object.getPrototypeOf(server)[name], this, arguments);
      state.shutdowns++;
      if (name !== 'closeAllConnections') state.stopping = true;
      // called by a stream's hook as a call before it lets the stream go, so it runs after that call's own
      if (state.deferred !== undefined) {
        const deferred = state.deferred;
        if (name !== Symbol.asyncDispose) {
          deferred.push(original);
          return name === 'close' ? this : undefined;
        }
        return new Promise((resolve, reject) => {
          deferred.push(() => {
            try {
              resolve(original());
            } catch (error) {
              reject(error);
            }
          });
        });
      }
      // A stream's hooks run as it is let go, and may throw. The rest are let go and the server closed all the same.
      let failure: { thrown: unknown } | undefined;
      const attempt = (step: () => unknown): void => {
        try {
          step();
        } catch (thrown) {
          failure ??= { thrown };
        }
      };
      const deferred: (() => unknown)[] = [];
      state.closing++;
      try {
        state.deferred = deferred;
        try {
          // Letting a stream go runs its hooks, which may destroy linked streams, so this goes on until nothing is held
          // and nothing destroyed is linked. Destroyed streams that never emit 'close' would stay linked.
          for (let swept = true; state.pending.size > 0 || swept; ) {
            for (const shut of state.pending.values()) attempt(shut);
            const result = state.secure && sweep(state);
            swept = result !== false;
            if (typeof result === 'object') failure ??= result;
          }
        } finally {
          state.deferred = undefined;
        }
        let result: unknown;
        try {
          result = original();
        } finally {
          for (const call of deferred) attempt(call);
        }
        if (failure) throw failure.thrown;
        return result;
      } finally {
        state.closing--;
      }
    },
  } as Record<PropertyKey, Method>)[name];
  Object.defineProperty(server, name, { value: wrapper, writable: true, configurable: true, enumerable: false });
}

function connection(server: net.Server, state: State, socket: net.Socket, args: IArguments, heard: boolean): boolean {
  const { options } = state;
  // Node's first remoteAddress lookup may itself need to add a property to a socket passed in already sealed. Closing a
  // frozen one makes Node.js throw later from its own code, so servers other than TLS ones let it make emit throw below.
  // TLS servers close it, as one let past could reach Node's tls code, which aborts the process once the peer hangs up.
  if (!opaque(socket) && unreadableEnds(socket) && (state.secure || !Object.isFrozen(socket))) {
    if (isTaken(socket)) return heard;
    if (state.secure) refuseTls(server, state, socket, { reason: 'unlinked' });
    else settleAtArrival(server, state, socket, 'proxyProtocolError', new ProtocolError('unsupported', UNREADABLE, EMPTY));
    return heard;
  }
  // before the check below, as a stream's own remoteAddress getter may pass it to another attached server
  const listed = options.trusts(socket.remoteAddress);
  // Before the marks below, which its traps would answer for. A TLSSocket over it reports the peer, which a server
  // further on may list.
  if ((listed || options.strict || state.secure) && opaque(socket)) {
    settleAtArrival(server, state, socket, 'proxyProtocolError', new ProtocolError('unsupported', OPAQUE, EMPTY));
    return heard;
  }
  // Held or let go of unread by an attached server, this one or another, so this one leaves it alone.
  if (isTaken(socket)) return heard;
  if (!listed && !options.strict) return Reflect.apply(state.originalEmit, server, args);
  const marked = setTaken(socket);
  const reason = arrivedGone(socket, listed);
  if (reason !== undefined) {
    settleAtArrival(server, state, socket, 'proxyProtocolDrop', reason);
  } else if (state.closing > 0 || state.stopping) {
    // brought in by a hook or a drop listener as the server closes, which would leave it held after that
    settleAtArrival(server, state, socket, 'proxyProtocolDrop', 'server-closed');
  } else if (!marked) {
    settleAtArrival(server, state, socket, 'proxyProtocolError', new ProtocolError('unsupported', UNSHARED, EMPTY));
  } else if (decodes(socket)) {
    settleAtArrival(server, state, socket, 'proxyProtocolError', new ProtocolError('unsupported', DECODES, EMPTY));
  } else if (Object.isFrozen(socket)) {
    // It takes no listeners, so it can't be held, and its destroy() throws as other code's listeners do.
    settleAtArrival(server, state, socket, 'proxyProtocolError', new ProtocolError('unsupported', FROZEN, EMPTY));
  } else {
    // Node emits just the event and the socket. Only an emit from other code may have more to keep.
    hold(server, state, socket, listed, args.length === 2 ? undefined : Array.from(args));
  }
  return heard;
}

// Closes a TLS socket, or a raw socket under one to come, that would show the app the proxy's address, or be read again
// by another attached server.
function refuseTls(server: net.Server, state: State, socket: net.Socket, { reason, cleanup }: Refusal): void {
  markRefusedTls(socket);
  // Read before the destroy, so that Node answers from its cache with the peer's address for the logs. Its getter throws
  // on a socket sealed before then.
  try {
    void socket.remoteAddress;
  } catch {}
  settleAtArrival(server, state, socket, 'proxyProtocolError', new ProtocolError('unsupported', REFUSALS[reason], EMPTY), cleanup);
}

function settleAtArrival(server: net.Server, state: State, socket: net.Socket, event: string, value: unknown, teardown?: () => void): void {
  const resource = new AsyncResource('PROXY_PROTOCOL');
  // after this emit returns, as from a held socket, and queued before the stream's hooks run
  later(state, () => resource.runInAsyncScope(state.originalEmit, server, event, value, socket));
  letGo(socket, teardown);
}

// Emits an outcome on the next tick, ahead of the server's 'close'.
function later(state: State, emit: () => void): void {
  state.queued++;
  process.nextTick(() => {
    state.queued--;
    emit();
  });
}

// reads text or objects, from which no header can be taken without changing what the app reads
function decodes(socket: net.Socket): boolean {
  return socket.readableEncoding !== null || socket.readableObjectMode;
}

/**
 * Destroys a socket the library won't hand on, keeping any error it still emits from going uncaught. `teardown` removes
 * the library's listeners behind that guard, as a stream's hooks run on each change and may emit an 'error' at once.
 */
function letGo(socket: net.Socket, teardown?: () => void): void {
  // a stream closed without an error is destroyed already, with nothing left to emit
  if (teardown === undefined && socket.closed && !socket.errored) return;
  const unguard = (): void => {
    socket.removeListener('error', ignore);
  };
  try {
    guard(socket);
  } finally {
    try {
      teardown?.();
    } finally {
      socket.destroy();
      // An open stream emits its 'error' before its 'close'. A closed one has it queued, behind the destroy() callback
      // this may run in. One without an error loses the guard after the outcome, as its hooks may throw then.
      if (!socket.closed) socket.once('close', unguard);
      else if (socket.errored) setImmediate(unguard);
      else process.nextTick(unguard);
    }
  }
}

// A 'newListener' hook may emit an 'error' as the guard comes, which with no 'error' listener there is thrown before the
// guard is on, as without the library. The guard is added again before that error goes on, for the stream's own.
function guard(socket: net.Socket): void {
  try {
    socket.on('error', ignore);
  } finally {
    if (!socket.rawListeners('error').includes(ignore)) socket.on('error', ignore);
  }
}

// destroyed, failed, or with its end emitted, which the app would never see
function unusable(socket: net.Socket): boolean {
  return socket.destroyed || socket.errored !== null || socket.readableEnded;
}

/** Why a socket that failed, ended or was destroyed is dropped: a reset or an error, its peer's end, or other code. */
function gone(socket: net.Socket): ProxyProtocolDropReason {
  if (socket.errored) return 'reset';
  return socket.readableEnded ? 'closed' : 'destroyed';
}

/** Why a socket that is passed on already ended, failed or lost its peer is dropped at once, or undefined to hold it. */
function arrivedGone(socket: net.Socket, listed: boolean): ProxyProtocolDropReason | undefined {
  if (socket.errored || socket.readableEnded || socket.destroyed) return gone(socket);
  if (!listed && peerGone(socket)) return 'reset';
  return undefined;
}

// A TCP socket reset before it was accepted has lost its peer's address, so a list can't match it; HAProxy's TCP health
// checks end this way. It is dropped rather than reported as untrusted, as its peer may well be listed. Unix sockets
// have no local address.
function peerGone(socket: net.Socket): boolean {
  return socket.remoteAddress === undefined && socket.localAddress !== undefined && !socket.connecting;
}

function hold(server: net.Server, state: State, socket: net.Socket, listed: boolean, args: unknown[] | undefined): void {
  const { options } = state;
  // Carries the async context of the connection's arrival to the listeners.
  const resource = new AsyncResource('PROXY_PROTOCOL');
  let store: Buffer = EMPTY;
  let have = 0;
  // the header is decided, so nothing more is read
  let decided = false;
  // handed on, reported or dropped
  let settled = false;
  // emitted an 'error', which a stream that doesn't destroy itself may do without changing its state
  let failed = false;
  // listening for 'readable', as the header wasn't all in the socket when it arrived
  let waiting = false;
  // what the library read for the app, with no header found
  let rest: Buffer = EMPTY;
  // the header found, put on the socket once nothing more can refuse it
  let found: ProxyHeader | undefined;
  // decide()'s answer for the first `verdictAt` bytes, so that a complete header is parsed once
  let verdict: Decision | undefined;
  let verdictAt = 0;
  // Only a stream that counts what it read shows that what other code read from it was put back, and only while the
  // count covers what it buffers and the library took. Bytes pushed or put back beyond what it read leave it behind.
  let counted = typeof (socket as { bytesRead?: unknown }).bytesRead === 'number';
  // Node lifted a pause of other code, or will, as their last 'readable' listener goes.
  let lifted = false;
  // others listened for 'readable' as the library started to
  let others = false;
  const wait = Math.min(options.headerTimeout, MAX_DELAY);

  state.pending.set(socket, shut);
  const timer = setTimeout(onDeadline, wait);
  timer.unref();
  // so that what the stream emits as the library reads it, or as its hooks run, settles it rather than throwing
  if (!add('error', onError) || !add('close', onClose) || !add('end', onEnd)) return;
  if (consumed()) {
    // Other code read from the stream. A count shows whether it puts the bytes back before the library reads.
    if (!counted) {
      reject('unsupported', UNCOUNTED);
      return;
    }
  } else if (socket.readableLength > 0) {
    // A header that is in already is read, and the socket handed on, within the emit that passed it in, where the app
    // would have it without the library.
    if (!pull() || settled) return;
    judge(false);
    if (decided || settled) return;
  }
  waiting = true;
  // Node sets the flow of a stream whose last 'readable' listener went on the next tick, and the library's listener
  // would keep it from lifting a pause, so a stream that doesn't flow and has no listeners is listened to after that.
  if (socket.readableFlowing === false && socket.listenerCount('readable') === 0 && socket.listenerCount('data') === 0) {
    process.nextTick(listen, true);
  } else {
    listen(false);
  }

  function listen(later: boolean): void {
    if (decided || settled) return;
    lifted = later && socket.readableFlowing === null;
    others = socket.listenerCount('readable') > 0;
    add('readable', onReadable);
  }

  // Returns false if a 'newListener' hook settled the connection, which removed the listeners before the one it was for.
  function add(event: string, listener: () => void): boolean {
    try {
      socket.on(event, listener);
    } catch (error) {
      // Without all its listeners the hold can't continue, even with strict off.
      interrupted(error, LISTENER_HOOK);
    }
    if (!settled) return true;
    socket.removeListener(event, listener);
    return false;
  }

  /**
   * Whether other code took bytes from the stream that the library can't read: what a net.Socket read is more than
   * what it still buffers and what the library took. A stream without that count shows only that it was read from
   * before the library read it.
   */
  function consumed(): boolean {
    if (counts()) return (socket as { bytesRead: number }).bytesRead > socket.readableLength + have;
    return have === 0 && socket.readableDidRead;
  }

  function counts(): boolean {
    if (counted && (socket as { bytesRead: number }).bytesRead < socket.readableLength + have) counted = false;
    return counted;
  }

  function onReadable(): void {
    if (decided || settled) return;
    // read by other code as it was held, before the library read it, which only a count could show was put back
    if (!counts() && consumed()) return reject('unsupported', UNCOUNTED);
    // 'readable' with nothing to read is the end of the stream, which comes before 'end'.
    const end = socket.readableLength === 0;
    if (!pull() || settled) return;
    judge(end);
  }

  function received(): Buffer {
    return have === store.length ? store : store.subarray(0, have);
  }

  function decision(): Decision {
    if (verdict === undefined || verdictAt !== have) {
      verdict = decide(received());
      verdictAt = have;
    }
    return verdict;
  }

  function append(chunk: Buffer): void {
    if (have === 0) {
      store = chunk;
    } else {
      if (have + chunk.length > store.length) {
        const grown = Buffer.alloc(Math.max(have + chunk.length, Math.min(store.length * 2, LIMIT)));
        store.copy(grown, 0, 0, have);
        store = grown;
      }
      chunk.copy(store, have);
    }
    have += chunk.length;
  }

  // Reads what the header needs of what is buffered, through the stream, so that its 'data' listeners hear the header
  // as they would without the library, and leaves what follows in the stream. On 'readable', with no 'data' listeners,
  // which alone hear reads, it takes what is buffered in one read, and the hand-on puts back what follows the header
  // while the stream is still emitting 'readable', so that the stream doesn't schedule another. Returns false once the
  // connection is refused, as the stream reads text or objects.
  function pull(): boolean {
    for (;;) {
      const n = socket.readableLength;
      if (n === 0 || settled) return true;
      if (have > 0 && (!listed || decision().kind !== 'more')) return true;
      // A read of more than the highWaterMark raises it, which a mark of 0 can't escape: the first read raises it to 1.
      const most = Math.max(socket.readableHighWaterMark, 1);
      const whole = waiting && listed && n <= most && socket.listenerCount('data') === 0;
      const want = whole ? n : needed(received());
      let chunk: unknown;
      try {
        chunk = socket.read(Math.min(want, n, most));
      } catch (error) {
        // A 'data' listener can throw after Node consumed the bytes but before read() returned them.
        interrupted(error, READ_FAILED);
      }
      if (chunk === null) return true;
      if (!Buffer.isBuffer(chunk)) {
        reject('unsupported', DECODES);
        return false;
      }
      append(chunk);
    }
  }

  // 'end' with the header still to come
  function onEnd(): void {
    judge(true);
  }

  function judge(end: boolean): void {
    if (decided || settled) return;
    if (consumed()) return reject('unsupported', CONSUMED);
    const bytes = received();
    if (!listed) {
      if (bytes.length > 0) reject('untrusted', UNTRUSTED);
      else if (end) drop('closed');
      return;
    }
    const answer = decision();
    switch (answer.kind) {
      case 'header':
        return handOn(bytes.subarray(answer.length), answer.header);
      case 'broken':
        return reject(answer.code, answer.message);
      case 'none':
        return options.strict ? reject('missing', MISSING) : handOn(bytes);
      case 'more':
        if (!end) return;
        if (bytes.length === 0) return options.strict ? drop('closed') : handOn(bytes);
        if (options.strict || signatureMatched(bytes)) return reject('malformed', ENDED);
        return handOn(bytes);
    }
  }

  function onDeadline(): void {
    if (decided) return;
    // destroyed or failed by other code, with its 'close' or 'error' still to come or, for a stream that emits neither,
    // never coming
    if (socket.destroyed || socket.errored) return drop(gone(socket));
    if (consumed()) return reject('unsupported', CONSUMED);
    if (!listed) return reject('untrusted', UNTRUSTED);
    const bytes = received();
    if (options.strict || signatureMatched(bytes)) return reject('timeout', timedOut(wait));
    handOn(bytes);
  }

  // A socket that fails or closes while held, or as it is handed on, is dropped. One that fails without destroying
  // itself is destroyed.
  function onError(): void {
    failed = true;
    drop('reset');
  }

  function onClose(): void {
    drop(gone(socket));
  }

  // Ends the hold once, whatever its outcome, before anything runs a stream's hooks, which may close the server.
  function claim(): boolean {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
    state.pending.delete(socket);
    return true;
  }

  // Destroys a socket the library won't hand on, with none of its listeners or TLS link left. The link goes before the
  // stream's hooks run, and onError stays until the guard is on, to hear what they emit.
  function discard(): void {
    const unlink = state.secure ? unlinkTls(socket) : undefined;
    letGo(socket, () => {
      let failure: { thrown: unknown } | undefined;
      for (const remove of [
        unlink,
        () => socket.removeListener('readable', onReadable),
        () => socket.removeListener('end', onEnd),
        () => socket.removeListener('close', onClose),
        () => socket.removeListener('error', onError),
      ]) {
        try {
          remove?.();
        } catch (thrown) {
          failure ??= { thrown };
        }
      }
      if (failure) throw failure.thrown;
    });
  }

  function drop(reason: ProxyProtocolDropReason): void {
    if (!claim()) return;
    try {
      discard();
    } finally {
      dropped(reason);
    }
  }

  function dropped(reason: ProxyProtocolDropReason): void {
    resource.runInAsyncScope(state.originalEmit, server, 'proxyProtocolDrop', reason, socket);
  }

  // A failed read or listener setup leaves no way to continue, even to collect more bytes for the error.
  function interrupted(error: unknown, message: string): never {
    if (claim()) refuse(new ProtocolError('unsupported', message, received()), { thrown: error });
    throw error;
  }

  function reject(code: ProtocolErrorCode, message: string): void {
    if (!claim()) return;
    try {
      more();
    } finally {
      refuse(new ProtocolError(code, message, received()));
    }
  }

  // what else the socket buffers, up to what the error shows, as it is closed
  function more(): void {
    while (have < MAX_RECEIVED && !socket.destroyed) {
      const n = socket.readableLength;
      if (n === 0 || decodes(socket)) return;
      const mark = socket.readableHighWaterMark;
      const chunk: unknown = mark === 0 ? socket.read() : socket.read(Math.min(MAX_RECEIVED - have, n, mark));
      if (!Buffer.isBuffer(chunk)) return;
      append(chunk);
    }
  }

  function refuse(error: ProtocolError, failure?: { thrown: unknown }): void {
    try {
      discard();
    } catch (thrown) {
      failure ??= { thrown };
    }
    resource.runInAsyncScope(state.originalEmit, server, 'proxyProtocolError', error, socket);
    if (failure) throw failure.thrown;
  }

  // For the server's close() or closeAllConnections(). The drop is queued before the destroy, which can queue the
  // server's 'close', so it comes before that event and close()'s callback, and a throwing listener can't throw out of
  // close().
  function shut(): void {
    const reason = socket.destroyed || socket.errored ? gone(socket) : 'server-closed';
    if (!claim()) return;
    later(state, () => dropped(reason));
    discard();
  }

  function handOn(after: Buffer, header?: ProxyHeader): void {
    // before a stream's hooks can run and push its end, which would judge it again
    decided = true;
    if (!shared(socket)) return reject('unsupported', UNSHARED);
    if (!state.secure) return prepare(after, header);
    // so that its TLSSocket is read as well
    let linkable;
    try {
      linkable = remember(state, socket, header !== undefined);
    } catch (error) {
      interrupted(error, LISTENER_HOOK);
    }
    // It was extensible as it arrived, or connection() would have refused it.
    if (!linkable) return reject('unsupported', SEALED_WHILE_HELD);
    // The swept sockets' hooks may have settled this one, or thrown before it was handed on.
    if (!settled) prepare(after, header);
    if (linkable !== true) throw linkable.thrown;
  }

  function prepare(after: Buffer, header?: ProxyHeader): void {
    if (header !== undefined && !fits(socket, header, options.overrideRemote)) return reject('unsupported', shared(socket) ? UNSUPPORTED : UNSHARED);
    found = header;
    rest = after;
    if (!waiting) return deliver(false);
    // As the last 'readable' listener goes, Node sets the stream's flow on the next tick: it resumes a stream with
    // 'data' listeners, paused or not, and lets the next reader start one without them. A pause of the code that passed
    // the socket on is kept, unless Node lifted it as their own last 'readable' listener went, and except on an http
    // server, which reads the socket's handle, so that a pause never held back its requests, and on the servers that
    // read the socket themselves.
    if (others && socket.listenerCount('readable') === 1) lifted = true;
    const paused = !state.early && !state.http && !lifted && pausedByOthers(socket);
    // before the listener goes, while the stream doesn't flow, so that it waits for the app
    put();
    if (settled) return;
    // A hook that throws as a listener goes throws after the outcome.
    try {
      socket.removeListener('readable', onReadable);
    } finally {
      if (state.early) deliver(false);
      // after Node sets the flow, which would otherwise undo what the app's 'connection' listeners set
      else process.nextTick(deliver, paused);
    }
  }

  // what the library read and the app reads next back in the stream
  function put(): void {
    if (rest.length > 0) socket.unshift(rest);
    rest = EMPTY;
  }

  function deliver(paused: boolean): void {
    if (settled) return;
    // A stream that failed may have its 'error' still to come.
    if (unusable(socket)) return drop(gone(socket));
    claim();
    const shutdowns = state.shutdowns;
    // The stream's hooks run on each change, and may fail or destroy it or close the server, which makes it a drop.
    const broken = (): boolean => failed || unusable(socket) || state.shutdowns !== shutdowns;
    const why = (): ProxyProtocolDropReason => (failed ? 'reset' : unusable(socket) ? gone(socket) : 'server-closed');
    const instead = (reason: ProxyProtocolDropReason): void => {
      try {
        discard();
      } finally {
        dropped(reason);
      }
    };
    const conclude = (): void => {
      if (broken()) return instead(why());
      // onError goes last, to hear what they emit. An 'error' they emit as it goes has no listener and is thrown, as
      // without the library, after the outcome.
      try {
        socket.removeListener('error', onError);
      } finally {
        if (broken()) {
          instead(why());
        } else if (decodes(socket)) {
          // since it arrived, by the code that passed it on or a hook
          refuse(new ProtocolError('unsupported', DECODES, received()));
        } else if (!markRead(socket)) {
          // a copy alone, with a socket that refused its read mark, which other copies would read again
          refuse(new ProtocolError('unsupported', UNSHARED, received()));
        } else if (found !== undefined && !applyHeader(socket, found, options.overrideRemote)) {
          // made to take no new properties since the header was read
          refuse(new ProtocolError('unsupported', shared(socket) ? UNSUPPORTED : UNSHARED, received()));
        } else {
          pass(paused);
        }
      }
    };
    // A hook that throws as a listener goes throws after the outcome.
    try {
      socket.removeListener('end', onEnd);
    } finally {
      try {
        socket.removeListener('close', onClose);
      } finally {
        conclude();
      }
    }
  }

  // Hands the socket on, with what came after the header where the app reads it next.
  function pass(paused: boolean): void {
    // what the passing code's 'data' listeners hear as the bytes go back, and throw, they throw after the hand-on
    try {
      if (paused && socket.readableFlowing !== false) setFlowing(socket, false);
      put();
      // Without the library the end, had it come with the header, would be emitted to the app.
      if (socket.readableLength === 0) socket.read(0);
    } finally {
      if (args === undefined) resource.runInAsyncScope(state.originalEmit, server, 'connection', socket);
      else resource.runInAsyncScope(state.originalEmit, server, ...args);
    }
  }
}
