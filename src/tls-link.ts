import * as net from 'node:net';
import type * as tls from 'node:tls';
import type { State } from './attach';
import { isTaken, opaque } from './registry';
import { copyApplied, markRead, realRemote, wasRead } from './socket';
import { warnTlsOnPipe } from './warnings';

// A raw socket's entry: where it is kept, and its 'close' listener.
const entries = new WeakMap<object, { state: State; key: string | undefined; unlink: () => void }>();

// Node reports the same four values on a raw socket and the TLSSocket over it.
function tuple(remoteAddress: unknown, remotePort: unknown, localAddress: unknown, localPort: unknown): string | undefined {
  if (remoteAddress === undefined || remotePort === undefined || localAddress === undefined || localPort === undefined) return undefined;
  return `${remoteAddress}|${remotePort}|${localAddress}|${localPort}`;
}

// Node's own getters as the copy loaded them, which neither properties of a socket's own, such as code that passes
// sockets in or runs during the handshake may define, nor getters patched in later change.
const ENDS = (['remoteAddress', 'remotePort', 'localAddress', 'localPort'] as const).map((name) => Object.getOwnPropertyDescriptor(net.Socket.prototype, name)?.get);

/**
 * What Node reports for a socket's two ends: remote address and port, then local address and port. Undefined for a
 * socket sealed before Node cached them, as its getters then throw.
 */
function ends(socket: net.Socket): unknown[] | undefined {
  try {
    return ENDS.map((get) => (get === undefined ? undefined : Reflect.apply(get, socket, [])));
  } catch {
    return undefined;
  }
}

/** The 4-tuple in what `ends` found. */
function realTuple(found: unknown[] | undefined): string | undefined {
  if (found === undefined) return undefined;
  const [remoteAddress, remotePort, localAddress, localPort] = found;
  return tuple(remoteAddress, remotePort, localAddress, localPort);
}

/** What a stream that isn't a net.Socket, which Node's getters can't read, reports for its two ends. */
function injected(stream: net.Socket): unknown[] {
  const { address, port } = realRemote(stream);
  return [address, port, stream.localAddress, stream.localPort];
}

/**
 * Records a raw socket a TLS server reads, with or without a header, until its TLSSocket is linked or it closes: under
 * the 4-tuple Node reports for it, as link() reads its TLSSocket, where it has one. Returns false if nothing could link
 * its TLSSocket to it.
 */
export function remember(state: State, raw: net.Socket, headed: boolean): boolean {
  // past its 'close', an entry would never be removed
  if (raw.destroyed || entries.has(raw)) return true;
  const found = raw instanceof net.Socket ? ends(raw) : injected(raw);
  // sealed before Node read its addresses, so only tlsSocket.socket can link it
  if (found === undefined) return PARENTED;
  const [address, port, localAddress, localPort] = found;
  // a Unix socket, a named pipe or an injected stream that isn't a network socket
  const addressless = address === undefined && localAddress === undefined;
  // Such an entry is never linked by, only warned of, so one without a header has no use.
  if (addressless && !headed) return true;
  const key = addressless ? undefined : tuple(address, port, localAddress, localPort);
  // A TCP socket reset before it was accepted lacks one end, and its TLSSocket too: no 4-tuple could link them, and
  // tlsSocket.socket needs no entry.
  if (!addressless && key === undefined) return true;
  if (--state.sweepIn <= 0) {
    sweep(state);
    // the swept streams' hooks may have closed the server, which destroyed this one
    if (raw.destroyed || entries.has(raw)) return true;
  }
  const unlink = (): void => forget(raw);
  if (key === undefined) state.unkeyed.add(raw);
  else state.links.set(key, raw);
  entries.set(raw, { state, key, unlink });
  raw.on('close', unlink);
  // Its 'newListener' hook may have let it go before the listener was added.
  if (entries.get(raw)?.unlink !== unlink) raw.removeListener('close', unlink);
  return true;
}

// A stream destroyed without a 'close' would stay. Sweeping whenever as many sockets have come as were left at the last
// sweep keeps the cost per connection constant. A destroyed TCP socket's TLSSocket has no 4-tuple left to link by.
/** Lets go of the destroyed raw sockets, each through `attempt`, and returns whether there were any. */
export function sweep(state: State, attempt: (step: () => void) => void = (step) => step()): boolean {
  // Letting one go runs its hooks, which may add or destroy others: those are for the next sweep.
  const destroyed = [...state.unkeyed, ...state.links.values()].filter((raw) => raw.destroyed);
  for (const raw of destroyed) attempt(() => forget(raw));
  state.sweepIn = state.unkeyed.size + state.links.size;
  return destroyed.length > 0;
}

/**
 * Removes a raw socket's entry, and returns what removes its 'close' listener, which runs the stream's hooks and so
 * comes once the library's state is final.
 */
export function release(raw: object): (() => void) | undefined {
  const entry = entries.get(raw);
  if (entry === undefined) return undefined;
  entries.delete(raw);
  if (entry.key === undefined) entry.state.unkeyed.delete(raw as net.Socket);
  else if (entry.state.links.get(entry.key) === raw) entry.state.links.delete(entry.key);
  return () => (raw as net.Socket).removeListener('close', entry.unlink);
}

/** Lets go of a raw socket's entry: once its TLSSocket is linked, or when it will never have one. */
export function forget(raw: object): void {
  release(raw)?.();
}

/** Whether a raw socket that only `tlsSocket.socket` could link is still open. Lets go of destroyed ones on the way. */
function unkeyedOpen(state: State): boolean {
  for (const raw of state.unkeyed) {
    if (!raw.destroyed) return true;
    forget(raw);
  }
  return false;
}

/** The raw socket read under `tlsSocket`: `tlsSocket.socket` where that was read, else the one remembered under its 4-tuple. */
export function link(state: State, tlsSocket: tls.TLSSocket): object | undefined {
  const parent = parentOf(tlsSocket);
  // Code in the handshake may have set it, or replaced Node's, so only a stream that was read stands for the raw socket.
  if (wasRead(parent)) {
    forget(parent as object);
    return parent as object;
  }
  const key = realTuple(ends(tlsSocket));
  const raw = key === undefined ? undefined : state.links.get(key);
  if (raw !== undefined) forget(raw);
  return raw;
}

// documented from Node 26.14 and kept after a destroy; an injected stream is no net.Socket
function parentOf(tlsSocket: tls.TLSSocket): unknown {
  return (tlsSocket as { socket?: unknown }).socket;
}

const [MAJOR = 0, MINOR = 0] = process.versions.node.split('.').map(Number);
/** Whether Node sets tlsSocket.socket, which links a TLSSocket to its raw socket without a 4-tuple. */
const PARENTED = MAJOR > 26 || (MAJOR === 26 && MINOR >= 14);

/**
 * Why a TLS socket is refused: it is over a Proxy, over a socket an attached server still holds, or it refused what
 * its raw socket has. A raw socket is refused when nothing could link its TLSSocket to it.
 */
export type Refusal = 'opaque' | 'held' | 'uncarried' | 'unlinked';

/**
 * Gives a TLS socket that other code made over a socket an attached server read, for STARTTLS or in a TLS server
 * without the library, what that socket has. Only `tlsSocket.socket` links the two: a 4-tuple of a server that isn't
 * attached is nowhere on record. Returns true once given, undefined if there is nothing to give, or why it is refused.
 */
export function inherit(socket: object): true | undefined | Refusal {
  if ((socket as { encrypted?: unknown }).encrypted !== true) return undefined;
  const parent = parentOf(socket as tls.TLSSocket);
  if (typeof parent === 'object' && parent !== null) {
    // A Proxy's traps would answer for the marks of the socket it wraps, which may have been read.
    if (opaque(parent)) return 'opaque';
    // Its header may be applied already, with the read mark to come as it is handed on.
    if (isTaken(parent) && !wasRead(parent)) return 'held';
  }
  if (!wasRead(parent)) return undefined;
  return copyApplied(parent as object, socket as net.Socket) || 'uncarried';
}

/** Gives a TLSSocket its raw socket's read mark, header and addresses, once. Returns false if it refused them. */
export function carry(state: State, socket: unknown): boolean {
  // A linked TLSSocket reports the visitor's address, which must not be looked up as a 4-tuple.
  if (!(socket instanceof net.Socket) || wasRead(socket)) return true;
  const given = give(state, socket as tls.TLSSocket);
  // Each TLSSocket counts toward the next sweep, as each raw socket does, so the entry of a stream destroyed without a
  // 'close' goes once its TLSSocket is done, even with no connection after it.
  if (--state.sweepIn <= 0) sweep(state);
  return given;
}

function give(state: State, socket: tls.TLSSocket): boolean {
  // An attached server it is passed on to, as ALPN or SNI routing does, then reads it only if its raw socket was unread.
  const raw = link(state, socket);
  if (raw !== undefined) return copyApplied(raw, socket);
  const found = ends(socket);
  if (found === undefined) return false;
  // A listed peer's raw socket is read and on record, so one that missed was relabelled or hidden by properties of its
  // own. Taken as unread, its visitor could send a header from inside TLS. An unlisted peer's goes on as it came.
  if (parentOf(socket) !== undefined || realTuple(found) !== undefined) {
    return !state.options.trusts(found[0] as string | undefined) || markRead(socket);
  }
  // Nothing links it, and its raw socket may have been read. Taken as read, another server's from and strict don't
  // apply to it, where taken as unread its visitor could send a header from inside TLS and choose its address.
  if (!markRead(socket)) return false;
  // Without tlsSocket.socket, nothing links an address-less raw socket's header to its TLSSocket.
  if (found[0] === undefined && unkeyedOpen(state)) warnTlsOnPipe();
  return true;
}
