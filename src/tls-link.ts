import * as net from 'node:net';
import { Duplex } from 'node:stream';
import type * as tls from 'node:tls';
import type { State } from './attach';
import { type Handshake, handshakeFor, handshakeOf, isTaken, opaque, recordHandshake, removeHandshake, sharesHandshakes } from './registry';
import { copyApplied, markRead, wasRead } from './socket';
import { warnTlsOnPipe } from './warnings';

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

/** A sealed TCP socket on which even reading remoteAddress may throw. */
export function unreadableEnds(socket: net.Socket): boolean {
  return !Object.isExtensible(socket) && socket instanceof net.Socket && ends(socket) === undefined;
}

/** The 4-tuple in what `ends` found. */
function realTuple(found: unknown[]): string | undefined {
  const [remoteAddress, remotePort, localAddress, localPort] = found;
  return tuple(remoteAddress, remotePort, localAddress, localPort);
}

// A cleanup hook may throw after the library has removed the entry. Finish this socket's dispatch first.
type Success = true | { thrown: unknown };

/**
 * Records a raw socket a TLS server reads, with or without a header, until its TLSSocket is linked or it closes: under
 * the 4-tuple Node reports on both, where it has one. Returns false if Node couldn't read the addresses.
 */
export function remember(state: State, raw: net.Socket, headed: boolean): Success | false {
  // past its 'close', an entry would never be removed
  if (raw.destroyed || handshakeOf(raw)) return true;
  // Node's TLSSocket over an injected stream has no TCP endpoints, even if the stream has address properties.
  const found = raw instanceof net.Socket ? ends(raw) : [];
  // A socket sealed before Node cached its addresses has no fallback if the handshake replaces tlsSocket.socket.
  if (found === undefined) return false;
  const [address, port, localAddress, localPort] = found;
  // a Unix socket, a named pipe or an injected stream that isn't a network socket
  const addressless = address === undefined && localAddress === undefined;
  // Only the warning needs an entry on these streams. The direct parent link works without one.
  if (addressless && !headed) return true;
  const key = addressless ? undefined : tuple(address, port, localAddress, localPort);
  // A TCP socket reset before it was accepted lacks one end, and its TLSSocket too: no 4-tuple could link them, and
  // tlsSocket.socket needs no entry.
  if (!addressless && key === undefined) return true;
  let result: Success = true;
  if (--state.sweepIn <= 0) {
    const swept = sweep(state);
    if (swept) result = swept;
    // the swept streams' hooks may have closed the server, which destroyed this one
    if (raw.destroyed || handshakeOf(raw)) return result;
  }
  const unlink = (): void => {
    if (handshakeOf(raw) === entry) release(raw)?.();
  };
  const entry: Handshake = {
    raw,
    release() {
      removeHandshake(key, entry);
      if (key === undefined) state.unkeyed.delete(raw);
      else if (state.links.get(key) === raw) state.links.delete(key);
      return () => raw.removeListener('close', unlink);
    },
  };
  if (key === undefined) state.unkeyed.add(raw);
  else state.links.set(key, raw);
  recordHandshake(key, entry);
  raw.on('close', unlink);
  // Its 'newListener' hook may have let it go before the listener was added.
  if (handshakeOf(raw) !== entry) raw.removeListener('close', unlink);
  return result;
}

// A stream destroyed without a 'close' would stay. Sweeping whenever as many sockets have come as were left at the last
// sweep keeps the cost per connection constant. A destroyed TCP socket's TLSSocket has no 4-tuple left to link by.
/** Lets go of every destroyed raw socket. Returns false if there were none, or the first hook failure if any. */
export function sweep(state: State): Success | false {
  // Letting one go runs its hooks, which may add or destroy others: those are for the next sweep.
  const destroyed = [...state.unkeyed, ...state.links.values()].filter((raw) => raw.destroyed);
  let result: Success = true;
  for (const raw of destroyed) result = forget(raw, result);
  state.sweepIn = state.unkeyed.size + state.links.size;
  return destroyed.length > 0 && result;
}

/**
 * Removes a raw socket's entry, and returns what removes its 'close' listener, which runs the stream's hooks and so
 * comes once the library's state is final.
 */
export function release(raw: object): (() => void) | undefined {
  return handshakeOf(raw)?.release();
}

/** Release a link while keeping the first cleanup exception for the caller to rethrow after dispatch. */
function forget(raw: object, result: Success): Success {
  try {
    release(raw)?.();
  } catch (thrown) {
    if (result === true) return { thrown };
  }
  return result;
}

// Only `tlsSocket.socket` could link these. Remove destroyed streams as we go so the next check skips them.
function warnIfUnkeyed(state: State): Success {
  let result: Success = true;
  for (const raw of state.unkeyed) {
    if (!raw.destroyed) {
      warnTlsOnPipe();
      break;
    }
    result = forget(raw, result);
  }
  return result;
}

/** Why the library can't hand on a TLS socket or link the raw socket under it. */
export interface Refusal {
  reason: 'opaque' | 'held' | 'uncarried' | 'unlinked' | 'sealed' | 'early' | 'hook';
  cleanup?: () => void;
}

type Handoff = Success | Refusal;

// Removing the raw socket's 'close' listener runs hooks that may throw or pass the TLS socket on again.
// On failure, remove it as the caller closes the refused socket.
function transfer(raw: object, socket: net.Socket): Handoff {
  if (!copyApplied(raw, socket)) return { reason: 'uncarried', cleanup: release(raw) };
  return forget(raw, true);
}

// documented from Node 26.14 and kept after a destroy; an injected stream is no net.Socket
function parentOf(tlsSocket: tls.TLSSocket): unknown {
  return (tlsSocket as { socket?: unknown }).socket;
}

/**
 * Gives a TLS socket what the attached server that read the raw socket found. During a handshake, another server
 * may receive it before the TLS server has had a chance to call carry(). For STARTTLS or an unattached TLS server,
 * only tlsSocket.socket links the two. Returns undefined if there is nothing to give.
 */
export function inherit(socket: object): Handoff | undefined {
  if ((socket as { encrypted?: unknown }).encrypted !== true) return undefined;
  const parent = parentOf(socket as tls.TLSSocket);
  if (typeof parent === 'object' && parent !== null) {
    // A Proxy's traps would answer for the marks of the socket it wraps, which may have been read.
    if (opaque(parent)) return { reason: 'opaque' };
    // Its header may be applied already, with the read mark to come as it is handed on.
    if (isTaken(parent) && !wasRead(parent)) return { reason: 'held' };
  }
  if (socket instanceof (require('node:tls') as typeof tls).TLSSocket) {
    const found = ends(socket);
    // Even a read parent with no addresses to copy can't make the wrapper's throwing getters usable. Mid-handshake,
    // code that had the TLS socket during its handshake sealed it, usually a handshake callback, or the app that made it
    // for STARTTLS. After it, the seal may date from an unattached server's handshake, which the library can't see, but
    // it came before the socket was passed in either way.
    if (found === undefined) return { reason: socket.alpnProtocol === null ? 'sealed' : 'unlinked' };
    const key = realTuple(found);
    const raw = key === undefined ? undefined : handshakeFor(key)?.raw;
    if (raw && raw !== socket && !raw.destroyed) {
      if (!wasRead(raw)) return { reason: 'held' };
      return transfer(raw, socket);
    }
    // A real parent can also be unread, as when strict is off and the peer isn't listed. In that case the
    // receiving server applies its own options. Without a parent or a shared TCP lookup, wait for the handshake.
    const hasParent = parent instanceof Duplex && parent !== socket;
    if (!hasParent && socket.alpnProtocol === null && (key === undefined || !sharesHandshakes)) return { reason: 'early' };
  }
  if (!wasRead(parent)) return undefined;
  return transfer(parent as object, socket as net.Socket);
}

/** Gives an unread TLSSocket its raw socket's read mark, header and addresses. */
export function carry(state: State, socket: net.Socket): Handoff {
  const result = give(state, socket);
  // Count each TLS socket toward the next sweep so an abandoned raw socket can go even on the last handoff.
  if (--state.sweepIn > 0) return result;
  if (result !== true && 'reason' in result) {
    // The refusal must be visible to any stream hooks the sweep runs.
    const cleanup = result.cleanup;
    result.cleanup = () => {
      try {
        cleanup?.();
      } catch (error) {
        sweep(state);
        throw error;
      }
      const swept = sweep(state);
      if (typeof swept === 'object') throw swept.thrown;
    };
    return result;
  }
  const swept = sweep(state);
  return result === true && swept ? swept : result;
}

function give(state: State, socket: net.Socket): Handoff {
  // A callback can replace tlsSocket.socket. Prefer the matching TCP connection while it is on record.
  const found = ends(socket);
  // sealed by code that ran during its handshake
  if (found === undefined) return { reason: 'sealed' };
  const key = realTuple(found);
  const raw = key === undefined ? undefined : state.links.get(key);
  if (raw !== undefined && !raw.destroyed) return transfer(raw, socket);
  const parent = parentOf(socket as tls.TLSSocket);
  if (wasRead(parent)) return transfer(parent as object, socket);
  // A listed peer's raw socket is read and on record, so one that missed was relabelled or hidden by properties of its
  // own. Taken as unread, its visitor could send a header from inside TLS. An unlisted peer's goes on as it came.
  if (parent !== undefined || key !== undefined) {
    if (state.options.trusts(found[0] as string | undefined) && !markRead(socket)) return { reason: 'uncarried' };
    return true;
  }
  // Nothing links it, and its raw socket may have been read. Taken as read, another server's from and strict don't
  // apply to it, where taken as unread its visitor could send a header from inside TLS and choose its address.
  if (!markRead(socket)) return { reason: 'uncarried' };
  // Without tlsSocket.socket, nothing links an address-less raw socket's header to its TLSSocket.
  return found[0] === undefined ? warnIfUnkeyed(state) : true;
}
