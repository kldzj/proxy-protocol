import { SocketAddress } from 'node:net';
import { crcFieldsMatch } from './crc32c';
import type { Endpoint, ProxyHeader, Tlv } from './header';
import { decodeTlvs } from './tlvs';

export const V1_MAX = 107;
export const V2_MAX = 16384;
/** Top-level TLVs in a v2 header. Real senders use a dozen at most, and each costs about 150 bytes while its socket lives. */
export const TLV_MAX = 64;

export type Decision =
  | { kind: 'header'; header: ProxyHeader; length: number }
  | { kind: 'more' }
  | { kind: 'none' }
  | { kind: 'broken'; code: 'malformed' | 'checksum'; message: string };

const V2_SIGNATURE = [0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a];
// HAProxy's spec recognizes v1 by "PROXY" alone, so a line with another byte after it is a broken header.
const V1_SIGNATURE = [0x50, 0x52, 0x4f, 0x58, 0x59];
const SPACE = 0x20;
const CR = 0x0d;
const LF = 0x0a;
const UNIX_PATH = 108;
const CRC_TLV = 0x03;

const MORE: Decision = { kind: 'more' };
const NONE: Decision = { kind: 'none' };

type Broken = Extract<Decision, { kind: 'broken' }>;
const malformed = (message: string): Broken => ({ kind: 'broken', code: 'malformed', message });

type Match = 'full' | 'partial' | 'no';

function matchSignature(bytes: Uint8Array, signature: readonly number[]): Match {
  const n = Math.min(bytes.length, signature.length);
  for (let i = 0; i < n; i++) if (bytes[i] !== signature[i]) return 'no';
  return bytes.length >= signature.length ? 'full' : 'partial';
}

/** True once the whole v2 signature or `PROXY` has arrived. */
export function signatureMatched(bytes: Uint8Array): boolean {
  return matchSignature(bytes, V2_SIGNATURE) === 'full' || matchSignature(bytes, V1_SIGNATURE) === 'full';
}

function makeHeader(
  base: Pick<ProxyHeader, 'version' | 'command' | 'family' | 'transport'>,
  endpoints: { source: Endpoint; destination: Endpoint } | undefined,
  tlvs: readonly Tlv[],
): ProxyHeader {
  return { ...base, ...endpoints, ...(tlvs.length === 0 ? undefined : decodeTlvs(tlvs)), tlvs };
}

const FALLBACK = 'The PROXY protocol header could not be read.';

// "PROXY UNKNOWN\r\n"
const V1_MIN = 15;

/** How many more bytes can follow `bytes` without going past the end of a header they start, or 0 once `decide` answers. */
export function wanted(bytes: Uint8Array): number {
  return decide(bytes).kind === 'more' ? needed(bytes) : 0;
}

/** How many more bytes can follow `bytes`, which `decide` says need more, without going past the end of a header. */
export function needed(bytes: Uint8Array): number {
  const have = bytes.length;
  if (have === 0) return 1;
  if (bytes[0] === V2_SIGNATURE[0]) {
    if (have < V2_SIGNATURE.length) return V2_SIGNATURE.length - have;
    if (have < 16) return 16 - have;
    return 16 + u16(bytes, 14) - have;
  }
  if (have < V1_SIGNATURE.length) return V1_SIGNATURE.length - have;
  if (have < V1_MIN) return V1_MIN - have;
  // the line ends at the first CR LF
  return bytes[have - 1] === CR ? 1 : 2;
}

/** Never throws. The catch is a last line of defence; the fuzz tests call `decideUnchecked` so a throw can't hide in it. */
export function decide(bytes: Uint8Array): Decision {
  try {
    return decideUnchecked(bytes);
  } catch {
    return malformed(FALLBACK);
  }
}

/**
 * Looks at the bytes received so far and says whether they hold a complete header, need more bytes, are not a
 * header, or are a broken one. Exported for tests only; it is not part of the package's API.
 */
export function decideUnchecked(bytes: Uint8Array): Decision {
  if (bytes.length === 0) return MORE;
  const v2 = matchSignature(bytes, V2_SIGNATURE);
  if (v2 === 'full') return decideV2(bytes);
  if (v2 === 'partial') return MORE;
  const v1 = matchSignature(bytes, V1_SIGNATURE);
  if (v1 === 'full') return decideV1(bytes);
  if (v1 === 'partial') return MORE;
  return NONE;
}

function formatAddress(address: string, family: 'ipv4' | 'ipv6'): string | undefined {
  try {
    return new SocketAddress({ address, family }).address;
  } catch {
    return undefined;
  }
}

// what inet_pton takes, four decimal octets up to 255 without leading zeros, which is also how Node formats them
const IPV4_TEXT = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$/;
const IPV6_TEXT = /^[0-9a-fA-F:.]{2,45}$/;
const PORT_TEXT = /^(?:0|[1-9][0-9]{0,4})$/;

// nginx behind another proxy declares the visitor's family and writes its own address in its own family, so either
// address of a TCP4 or TCP6 line may be IPv4 or IPv6. Each keeps its own family.
function parseV1Address(text: string): string | undefined {
  if (!text.includes(':')) return IPV4_TEXT.test(text) ? text : undefined;
  // The text check keeps zones and stray characters out before Node formats the address.
  return IPV6_TEXT.test(text) ? formatAddress(text, 'ipv6') : undefined;
}

function parsePort(text: string): number | undefined {
  if (!PORT_TEXT.test(text)) return undefined;
  const n = Number(text);
  return n <= 65535 ? n : undefined;
}

function decideV1(bytes: Uint8Array): Decision {
  const start = V1_SIGNATURE.length + 1;
  if (bytes.length > V1_SIGNATURE.length && bytes[V1_SIGNATURE.length] !== SPACE) return malformed('A PROXY v1 line needs a space after PROXY.');
  const limit = Math.min(bytes.length, V1_MAX);
  let end = -1;
  for (let i = start; i < limit; i++) {
    const b = bytes[i];
    if (b === LF) return malformed('A PROXY v1 line has a line feed without a carriage return before it.');
    if (b !== CR) continue;
    if (i + 2 > V1_MAX) return malformed(`The PROXY v1 line is longer than its ${V1_MAX} byte limit.`);
    if (i + 1 >= bytes.length) return MORE;
    if (bytes[i + 1] !== LF) return malformed('A PROXY v1 line has a carriage return that is not followed by a line feed.');
    end = i + 2;
    break;
  }
  if (end === -1) {
    return bytes.length >= V1_MAX ? malformed(`The PROXY v1 line has no end within its ${V1_MAX} byte limit.`) : MORE;
  }

  const content = Buffer.from(bytes.buffer, bytes.byteOffset + start, end - 2 - start).toString('latin1');
  if (content === 'UNKNOWN' || content.startsWith('UNKNOWN ')) {
    return {
      kind: 'header',
      header: makeHeader({ version: 1, command: 'proxy', family: 'unspec', transport: 'unspec' }, undefined, []),
      length: end,
    };
  }

  const fields = content.split(' ');
  const protocol = fields[0];
  if (protocol !== 'TCP4' && protocol !== 'TCP6') return malformed('The PROXY v1 protocol is not TCP4, TCP6 or UNKNOWN.');
  if (fields.length !== 5) return malformed('A PROXY v1 line needs exactly five fields separated by single spaces.');

  const family = protocol === 'TCP4' ? 'ipv4' : 'ipv6';
  const source = parseV1Address(fields[1]!);
  if (source === undefined) return malformed('The PROXY v1 source address is not a valid IPv4 or IPv6 address.');
  const destination = parseV1Address(fields[2]!);
  if (destination === undefined) return malformed('The PROXY v1 destination address is not a valid IPv4 or IPv6 address.');
  const sourcePort = parsePort(fields[3]!);
  if (sourcePort === undefined) return malformed('The PROXY v1 source port is not a number from 0 to 65535.');
  const destinationPort = parsePort(fields[4]!);
  if (destinationPort === undefined) return malformed('The PROXY v1 destination port is not a number from 0 to 65535.');

  return {
    kind: 'header',
    header: makeHeader(
      { version: 1, command: 'proxy', family, transport: 'tcp' },
      {
        source: { address: source, port: sourcePort },
        destination: { address: destination, port: destinationPort },
      },
      [],
    ),
    length: end,
  };
}

const FAMILIES = ['unspec', 'ipv4', 'ipv6', 'unix'] as const;
const TRANSPORTS = ['unspec', 'tcp', 'udp'] as const;
const ADDRESS_BLOCK = [0, 12, 36, 2 * UNIX_PATH] as const;

function u16(bytes: Uint8Array, at: number): number {
  return (bytes[at]! << 8) | bytes[at + 1]!;
}

function ipv4Text(bytes: Uint8Array, at: number): string {
  return `${bytes[at]}.${bytes[at + 1]}.${bytes[at + 2]}.${bytes[at + 3]}`;
}

function ipv6Text(bytes: Uint8Array, at: number): string {
  const groups: string[] = [];
  for (let i = 0; i < 8; i++) groups.push(u16(bytes, at + i * 2).toString(16));
  return formatAddress(groups.join(':'), 'ipv6') ?? groups.join(':');
}

function pathText(bytes: Uint8Array, at: number): string {
  let n = 0;
  while (n < UNIX_PATH && bytes[at + n] !== 0) n++;
  return Buffer.from(bytes.buffer, bytes.byteOffset + at, n).toString('utf8');
}

function endpoints(
  bytes: Uint8Array,
  family: (typeof FAMILIES)[number],
  at: number,
): { source: Endpoint; destination: Endpoint } | undefined {
  if (family === 'ipv4') {
    return {
      source: { address: ipv4Text(bytes, at), port: u16(bytes, at + 8) },
      destination: { address: ipv4Text(bytes, at + 4), port: u16(bytes, at + 10) },
    };
  }
  if (family === 'ipv6') {
    return {
      source: { address: ipv6Text(bytes, at), port: u16(bytes, at + 32) },
      destination: { address: ipv6Text(bytes, at + 16), port: u16(bytes, at + 34) },
    };
  }
  if (family === 'unix') {
    return { source: { path: pathText(bytes, at) }, destination: { path: pathText(bytes, at + UNIX_PATH) } };
  }
  return undefined;
}

function decideV2(bytes: Uint8Array): Decision {
  const have = bytes.length;
  // Each fixed byte is judged as soon as it arrives.
  if (have > 12 && bytes[12]! >> 4 !== 2) return malformed('The PROXY v2 version is not 2.');
  if (have > 12 && (bytes[12]! & 0x0f) > 1) return malformed('The PROXY v2 command is not LOCAL or PROXY.');
  if (have > 13 && bytes[13]! >> 4 >= FAMILIES.length) return malformed('The PROXY v2 address family is not one this library knows.');
  if (have > 13 && (bytes[13]! & 0x0f) >= TRANSPORTS.length) return malformed('The PROXY v2 transport is not STREAM, DGRAM or UNSPEC.');
  if (have < 16) return MORE;

  const bodyLength = u16(bytes, 14);
  const total = 16 + bodyLength;
  if (total > V2_MAX) return malformed(`The PROXY v2 header is longer than its ${V2_MAX} byte limit.`);
  if (have < total) return MORE;

  const command = (bytes[12]! & 0x0f) === 0 ? 'local' : 'proxy';
  const family = FAMILIES[bytes[13]! >> 4]!;
  const transport = TRANSPORTS[bytes[13]! & 0x0f]!;

  const block = ADDRESS_BLOCK[bytes[13]! >> 4]!;
  if (block > bodyLength) {
    // A receiver must accept LOCAL whatever its family says, and health checks use it.
    if (command === 'local') return { kind: 'header', header: makeHeader({ version: 2, command, family, transport }, undefined, []), length: total };
    return malformed(`The PROXY v2 address block needs ${block} bytes but the header holds ${bodyLength}.`);
  }

  const tlvs = readTlvs(bytes, 16 + block, total);
  if (!Array.isArray(tlvs)) return tlvs;
  const live = command === 'proxy' && transport !== 'unspec' ? endpoints(bytes, family, 16) : undefined;
  return { kind: 'header', header: makeHeader({ version: 2, command, family, transport }, live, tlvs), length: total };
}

function readTlvs(bytes: Uint8Array, start: number, total: number): Tlv[] | Broken {
  if (start === total) return [];
  // One copy of the TLVs for every value to view: it holds nothing else, and never the socket's reads.
  const copy = Buffer.allocUnsafeSlow(total - start);
  copy.set(bytes.subarray(start, total));
  const tlvs: Tlv[] = [];
  const crcFields: number[] = [];
  let at = 0;
  while (at < copy.length) {
    if (at + 3 > copy.length) return malformed('A PROXY v2 TLV is cut off by the end of the header.');
    const type = copy[at]!;
    const length = u16(copy, at + 1);
    if (at + 3 + length > copy.length) return malformed('A PROXY v2 TLV runs past the end of the header.');
    if (type === CRC_TLV) {
      if (length !== 4) return malformed('The PROXY v2 CRC32C TLV is not 4 bytes long.');
      crcFields.push(start + at + 3);
    }
    if (tlvs.length === TLV_MAX) return malformed(`The PROXY v2 header has more than its limit of ${TLV_MAX} TLVs.`);
    tlvs.push({ type, value: copy.subarray(at + 3, at + 3 + length) });
    at += 3 + length;
  }

  if (crcFields.length > 0 && !crcFieldsMatch(bytes.subarray(0, total), crcFields)) {
    return { kind: 'broken', code: 'checksum', message: 'The PROXY v2 CRC32C does not match the header.' };
  }

  return tlvs;
}
