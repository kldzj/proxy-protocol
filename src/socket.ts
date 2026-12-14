import type * as net from 'node:net';
import { isIPv4 } from 'node:net';
import type { Duplex } from 'node:stream';
import { types } from 'node:util';
import type { ProxyHeader } from './header';
import { isRead, peerOf, setHeader, setPeer, setRead, storedHeader } from './registry';

const REMOTE = ['remoteAddress', 'remotePort', 'remoteFamily'] as const;
const CLIENT = ['clientAddress', 'clientPort', 'proxyAddress', 'proxyPort'] as const;
const ADDRESSES = [...REMOTE, ...CLIENT] as const;

// Not enumerable, like Node's own getters, so Object.keys(socket) and a spread look as they do without the library.
const writable = (value: unknown): PropertyDescriptor => ({ value, writable: true, enumerable: false, configurable: true });
// Without `writable`, so a property of the socket's own keeps whether it can be written, and a new one can't be.
const fixed = (value: unknown): PropertyDescriptor => ({ value, enumerable: false, configurable: true });

// All or none are defined, as a Proxy may refuse any one of them.
function defineAll(socket: object, properties: [string, PropertyDescriptor][]): boolean {
  const before = properties.map(([name]) => Reflect.getOwnPropertyDescriptor(socket, name));
  let done = 0;
  while (done < properties.length) {
    const [name, descriptor] = properties[done]!;
    if (!Reflect.defineProperty(socket, name, descriptor)) break;
    done++;
  }
  if (done === properties.length) return true;
  while (done > 0) {
    done--;
    const name = properties[done]![0];
    const was = before[done];
    if (was === undefined) Reflect.deleteProperty(socket, name);
    else Reflect.defineProperty(socket, name, was);
  }
  return false;
}

// A sealed stream takes no new properties, and one may have a remoteAddress of its own that can't be redefined.
function definable(socket: object, names: readonly string[]): boolean {
  const extensible = Object.isExtensible(socket);
  return names.every((name) => {
    const own = Object.getOwnPropertyDescriptor(socket, name);
    return own === undefined ? extensible : own.configurable === true;
  });
}

function addresses(header: ProxyHeader): { source: { address: string; port: number }; destination: { address: string; port: number } } | undefined {
  const { source, destination } = header;
  const hasAddresses =
    header.command === 'proxy' &&
    (header.family === 'ipv4' || header.family === 'ipv6') &&
    (header.transport === 'tcp' || header.transport === 'udp') &&
    source !== undefined && 'address' in source &&
    destination !== undefined && 'address' in destination;
  return hasAddresses ? { source, destination } : undefined;
}

/** Whether the socket can take the visitor's addresses from the header, which applyHeader then puts on it. */
export function fits(socket: net.Socket, header: ProxyHeader, overrideRemote: boolean): boolean {
  return addresses(header) === undefined || definable(socket, overrideRemote ? ADDRESSES : CLIENT);
}

/**
 * Records the header and, for headers with an IP source and destination, puts the visitor's addresses on the socket.
 * Returns false for a socket that can't take them, leaving none of them on it, and for one that refused a mark in a copy
 * alone.
 */
export function applyHeader(socket: net.Socket, header: ProxyHeader, overrideRemote: boolean): boolean {
  const both = addresses(header);
  if (both !== undefined) {
    if (!fits(socket, header, overrideRemote)) return false;
    const { source, destination } = both;
    // as primitives, so later changes to the header object don't reach them
    const { address, port } = source;
    const family = isIPv4(address) ? 'IPv4' : 'IPv6';
    const properties: [string, PropertyDescriptor][] = [
      ['clientAddress', writable(address)],
      ['clientPort', writable(port)],
      ['proxyAddress', writable(destination.address)],
      ['proxyPort', writable(destination.port)],
    ];
    if (overrideRemote) {
      // values rather than getters, as a getter of its own on each socket would leave all but the first in V8's slow mode
      properties.push(['remoteAddress', fixed(address)], ['remotePort', fixed(port)], ['remoteFamily', fixed(family)]);
    }
    // already read when the connection arrived, so Node answers from its cache
    const peer = overrideRemote ? { address: socket.remoteAddress, port: socket.remotePort } : undefined;
    if (!defineAll(socket, properties)) return false;
    if (peer !== undefined && !setPeer(socket, peer)) return false;
  }
  return setHeader(socket, header);
}

/** The address and port the socket reported before `applyHeader` overrode them. */
export function realRemote(socket: net.Socket): { address: string | undefined; port: number | undefined } {
  return peerOf(socket) ?? { address: socket.remoteAddress, port: socket.remotePort };
}

/**
 * Gives `to` the read mark and what `applyHeader` set on `from`, descriptors included, so a TLSSocket reports the same.
 * Returns false if `to` refused any of it, leaving none of the addresses on it.
 */
export function copyApplied(from: object, to: net.Socket): boolean {
  if (isRead(from) && !setRead(to)) return false;
  const header = storedHeader(from);
  if (header !== undefined && !setHeader(to, header)) return false;
  const peer = peerOf(from);
  if (peer !== undefined && !setPeer(to, peer)) return false;
  const properties: [string, PropertyDescriptor][] = [];
  let permanent = false;
  for (const name of ADDRESSES) {
    const descriptor = Object.getOwnPropertyDescriptor(from, name);
    if (descriptor) {
      if (!descriptor.configurable) permanent = true;
      properties.push([name, descriptor]);
    }
  }
  // Sealing the raw socket made its descriptors permanent. Try the whole copy against the same
  // constraints first, as a later refusal couldn't undo even the first of those definitions.
  if (permanent) {
    if (types.isProxy(to)) return false;
    const trial = Object.create(null);
    for (const [name] of properties) {
      const current = Reflect.getOwnPropertyDescriptor(to, name);
      if (current) Object.defineProperty(trial, name, current);
    }
    if (!Object.isExtensible(to)) Object.preventExtensions(trial);
    for (const [name, descriptor] of properties) if (!Reflect.defineProperty(trial, name, descriptor)) return false;
  }
  return defineAll(to, properties);
}

const UNUSED = Symbol('unused');
function noop(): void {}

// http2's compatibility sockets are Proxies that run a socket's methods on the session's socket. Like every
// EventEmitter's, its removeListener returns the emitter it ran on, here that socket.
function unwrap(value: object): object | undefined {
  if (!types.isProxy(value)) return undefined;
  try {
    const self: unknown = (value as { removeListener?: (event: symbol, listener: () => void) => unknown }).removeListener?.(UNUSED, noop);
    return typeof self === 'object' && self !== null && self !== value ? self : undefined;
  } catch {
    return undefined;
  }
}

/** `proxyHeader` for any value. */
export function headerOf(value: unknown): ProxyHeader | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const header = storedHeader(value);
  if (header !== undefined) return header;
  const socket = unwrap(value);
  return socket === undefined ? undefined : storedHeader(socket);
}

/** The PROXY protocol header read from `socket`, or `undefined` for a socket that had none or that the library never saw. */
export function proxyHeader(socket: Duplex): ProxyHeader | undefined {
  return headerOf(socket);
}

export function wasRead(value: unknown): boolean {
  return typeof value === 'object' && value !== null && isRead(value);
}

/** Marks the socket read, and returns whether other copies of the library will see it. */
export function markRead(socket: object): boolean {
  return setRead(socket);
}
