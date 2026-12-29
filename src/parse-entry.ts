import type { Endpoint, ProxyHeader, Tlv } from './header';
import { decide, needed } from './parse';

export type { Endpoint, ProxyHeader, Tlv };

/**
 * What `parse` found at the start of the bytes. A `header` is complete and `length` bytes long. `more` means the bytes
 * may start a header, and reading `needed` more never reads past its end. `none` means they don't start one. A
 * `broken` header carries the code `attach` closes the connection with.
 */
export type ParseResult =
  | { kind: 'header'; header: ProxyHeader; length: number }
  | { kind: 'more'; needed: number }
  | { kind: 'none' }
  | { kind: 'broken'; code: 'malformed' | 'checksum'; message: string };

// %TypedArray%.prototype's getters read the internal slots, so they work across realms and ignore own properties of the
// same names.
const TypedArray = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getter = (key: PropertyKey) => Object.getOwnPropertyDescriptor(TypedArray, key)!.get!;
const typedArrayName = getter(Symbol.toStringTag) as (this: unknown) => string | undefined;
const bufferOf = getter('buffer') as (this: Uint8Array) => ArrayBufferLike;
const byteOffsetOf = getter('byteOffset') as (this: Uint8Array) => number;
const lengthOf = getter('length') as (this: Uint8Array) => number;

/** A new view of exactly the bytes `bytes` covers, without copying them. */
function ownBytes(bytes: Uint8Array): Uint8Array {
  const length = lengthOf.call(bytes);
  // a view whose buffer is detached has length 0, and its buffer takes no new view
  return length === 0 ? new Uint8Array(0) : new Uint8Array(bufferOf.call(bytes), byteOffsetOf.call(bytes), length);
}

function describe(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return `a ${typeof value}`;
  try {
    const name: unknown = value.constructor?.name;
    // it failed the brand check, so it is a Proxy or an object made from a Uint8Array prototype
    if (value instanceof Uint8Array || name === 'Uint8Array') return 'an object that only looks like a Uint8Array, for example a Proxy of one';
    return typeof name === 'string' && name !== 'Object' ? `an object of class ${name}` : 'a plain object';
  } catch {
    return 'an object';
  }
}

/**
 * Reads a PROXY protocol header, v1 or v2, from the start of `bytes`. Throws a TypeError for an argument that isn't a
 * Uint8Array, and never for what the bytes hold.
 */
export function parse(bytes: Uint8Array): ParseResult {
  if (typedArrayName.call(bytes) !== 'Uint8Array') throw new TypeError(`parse(bytes) needs a Uint8Array such as a Buffer, got ${describe(bytes)}`);
  const view = ownBytes(bytes);
  const decision = decide(view);
  if (decision.kind === 'more') return { kind: 'more', needed: needed(view) };
  // a copy, as decide() returns one shared object for every none
  return { ...decision };
}
