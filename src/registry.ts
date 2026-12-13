import { types } from 'node:util';
import type { ProxyHeader } from './header';

export interface Peer {
  address: string | undefined;
  port: number | undefined;
}

/**
 * What the copies of the library in one global scope share, such as two versions in node_modules: which sockets one of
 * them read or holds, what it found, which servers one attached, and which warnings one gave. Each member keeps its
 * meaning in every version. A later version may add members, which is why the registry is not frozen, and a copy adds
 * the members it knows to a registry an earlier version made.
 */
interface Registry {
  /** Sockets an attached server read, with or without a header. */
  readonly read: WeakSet<object>;
  readonly headers: WeakMap<object, ProxyHeader>;
  /** The peer a socket reported before its remote properties were overridden. */
  readonly peers: WeakMap<object, Peer>;
  /** Attached servers, with what attached them: `attach`, or the creator of a `proxy` copy. */
  readonly servers: WeakMap<object, string>;
  /** Sockets an attached server holds or has let go of unread, which every other attached server leaves alone. */
  readonly taken: WeakSet<object>;
  /** The codes of the warnings a copy gave. */
  readonly warned: Set<string>;
}

// as the copy loads, so that code that replaces them later doesn't answer for the registry
const { apply, defineProperty, getOwnPropertyDescriptor, isExtensible } = Reflect;

const KEY = Symbol.for('@kldzj/proxy-protocol');
// A registry made before an `added` member existed lacks it, and a copy adds it there.
const MEMBERS: { [name in keyof Registry]: { is: (value: unknown) => boolean; make: () => Registry[name]; added: boolean } } = {
  read: { is: types.isWeakSet, make: () => new WeakSet(), added: false },
  headers: { is: types.isWeakMap, make: () => new WeakMap(), added: false },
  peers: { is: types.isWeakMap, make: () => new WeakMap(), added: false },
  servers: { is: types.isWeakMap, make: () => new WeakMap(), added: false },
  taken: { is: types.isWeakSet, make: () => new WeakSet(), added: true },
  warned: { is: types.isSet, make: () => new Set(), added: true },
};
const NAMES = Object.keys(MEMBERS) as (keyof Registry)[];
const fixed = (value: unknown): PropertyDescriptor => ({ value, enumerable: false, writable: false, configurable: false });

function create(): Registry {
  const made = {};
  for (const name of NAMES) Object.defineProperty(made, name, fixed(MEMBERS[name].make()));
  return made as Registry;
}

// What a property holds for good: the value of a data property that is neither writable nor configurable, and no
// Proxy, which could answer differently each time. Undefined for anything else.
function kept(target: object, key: PropertyKey): { value: unknown } | undefined {
  const descriptor = getOwnPropertyDescriptor(target, key);
  if (descriptor === undefined || !('value' in descriptor) || descriptor.writable !== false || descriptor.configurable !== false) return undefined;
  return types.isProxy(descriptor.value) ? undefined : { value: descriptor.value };
}

/** The shared registry, made on first use, or one of this copy's own that is `alone`; undefined if the key holds something else. */
function find(): { registry: Registry; alone: boolean } | undefined {
  try {
    if (getOwnPropertyDescriptor(globalThis, KEY) === undefined) {
      const made = create();
      // false where the global scope takes no new properties, as under SES lockdown
      return { registry: made, alone: !defineProperty(globalThis, KEY, fixed(made)) };
    }
    const found = kept(globalThis, KEY)?.value;
    if (typeof found !== 'object' || found === null) return undefined;
    const members: Partial<Record<keyof Registry, unknown>> = {};
    for (const name of NAMES) {
      const { is, make, added } = MEMBERS[name];
      if (added && getOwnPropertyDescriptor(found, name) === undefined) defineProperty(found, name, fixed(make()));
      const member = kept(found, name);
      if (member === undefined || !is(member.value)) return undefined;
      members[name] = member.value;
    }
    return { registry: members as Registry, alone: false };
  } catch {
    return undefined;
  }
}

// the methods of the members' types as the copy loads, so that nothing put on a member or its prototype answers for it
const call =
  <T>(method: (...args: any[]) => T) =>
  (self: object, ...args: unknown[]): T =>
    apply(method, self, args);
const weakSetHas = call(WeakSet.prototype.has);
const weakSetAdd = call(WeakSet.prototype.add);
const weakMapGet = call(WeakMap.prototype.get);
const weakMapSet = call(WeakMap.prototype.set);
const setHas = call(Set.prototype.has);
const setAdd = call(Set.prototype.add);
const isProxy = types.isProxy;

const found = find();
// read once, so nothing that changes the global scope later reaches them
const { read, headers, peers, servers, taken, warned } = found?.registry ?? create();
// Copies that can't share a registry agree through the sockets and servers themselves, where those take properties.
const alone = found?.alone ?? false;
const ON_OBJECT = {
  read: Symbol.for('@kldzj/proxy-protocol read'),
  header: Symbol.for('@kldzj/proxy-protocol header'),
  peer: Symbol.for('@kldzj/proxy-protocol peer'),
  server: Symbol.for('@kldzj/proxy-protocol server'),
  taken: Symbol.for('@kldzj/proxy-protocol taken'),
};

// Whether the mark is there for other copies to see: always with a shared registry.
function put(target: object, key: symbol, value: unknown): boolean {
  if (!alone) return true;
  try {
    return defineProperty(target, key, { value, enumerable: false, writable: false, configurable: true });
  } catch {
    // a Proxy that throws
    return false;
  }
}

function own(target: object, key: symbol): unknown {
  if (!alone) return undefined;
  try {
    const descriptor = getOwnPropertyDescriptor(target, key);
    return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

/** Whether other copies will see what this one records on `target`. */
export function shared(target: object): boolean {
  return !alone || (!isProxy(target) && isExtensible(target));
}

/** A Proxy, which is a second identity for its target, and whose traps would answer for the marks on it. */
export function opaque(target: object): boolean {
  return isProxy(target);
}

/** Why `attach` or `proxy`, named by `called`, can't run: something other than a registry under the key. */
export function refusal(called: string): string | undefined {
  if (found !== undefined) return undefined;
  return `${called} found something other than its registry at globalThis[Symbol.for('@kldzj/proxy-protocol')], so it can't tell which connections another copy of the library has read. Leave that key to the library`;
}

// Each set function returns whether other copies will see it, which only a copy alone can fail at.

export function isRead(target: object): boolean {
  return weakSetHas(read, target) || own(target, ON_OBJECT.read) === true;
}

export function setRead(target: object): boolean {
  weakSetAdd(read, target);
  return put(target, ON_OBJECT.read, true);
}

export function storedHeader(target: object): ProxyHeader | undefined {
  return (weakMapGet(headers, target) as ProxyHeader | undefined) ?? (own(target, ON_OBJECT.header) as ProxyHeader | undefined);
}

export function setHeader(target: object, header: ProxyHeader): boolean {
  weakMapSet(headers, target, header);
  return put(target, ON_OBJECT.header, header);
}

export function peerOf(target: object): Peer | undefined {
  return (weakMapGet(peers, target) as Peer | undefined) ?? (own(target, ON_OBJECT.peer) as Peer | undefined);
}

export function setPeer(target: object, peer: Peer): boolean {
  weakMapSet(peers, target, peer);
  return put(target, ON_OBJECT.peer, peer);
}

/** What attached `server`, in any copy. */
export function attachedBy(server: object): string | undefined {
  return (weakMapGet(servers, server) as string | undefined) ?? (own(server, ON_OBJECT.server) as string | undefined);
}

// Only a server the mark went on is recorded, as one that refused it isn't attached.
export function setAttached(server: object, by: string): boolean {
  if (!put(server, ON_OBJECT.server, by)) return false;
  weakMapSet(servers, server, by);
  return true;
}

/** Whether an attached server, in any copy, holds the socket or has let go of it unread. */
export function isTaken(socket: object): boolean {
  return weakSetHas(taken, socket) || own(socket, ON_OBJECT.taken) === true;
}

export function setTaken(socket: object): boolean {
  weakSetAdd(taken, socket);
  return put(socket, ON_OBJECT.taken, true);
}

/** Records the warning `code`, and returns whether no copy of the library had given it before. */
export function firstWarning(code: string): boolean {
  if (setHas(warned, code)) return false;
  setAdd(warned, code);
  return true;
}
