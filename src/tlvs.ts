import type { ProxyHeader, Tlv } from './header';

type Decoded = Pick<ProxyHeader, 'alpn' | 'authority' | 'uniqueId' | 'netns' | 'tls' | 'aws' | 'azure' | 'gcp'>;
type Tls = NonNullable<ProxyHeader['tls']>;

const UNIQUE_ID_MAX = 128;
const SSL_FIXED = 5;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// The parser's TLV values view its own copy of the header's TLVs, so a view of them holds no one else's bytes.
function view(value: Uint8Array): Buffer {
  return Buffer.from(value.buffer, value.byteOffset, value.length);
}

function text(value: Uint8Array): string | undefined {
  try {
    return utf8.decode(value);
  } catch {
    return undefined;
  }
}

function ascii(value: Uint8Array): string | undefined {
  if (value.length === 0) return undefined;
  for (const b of value) if (b < 0x20 || b > 0x7e) return undefined;
  return view(value).toString('latin1');
}

/** Sub-TLVs of the SSL block as views into it, or undefined when they don't fit their container. */
function subTlvs(value: Uint8Array): { type: number; value: Uint8Array }[] | undefined {
  const out: { type: number; value: Uint8Array }[] = [];
  let at = SSL_FIXED;
  while (at < value.length) {
    if (at + 3 > value.length) return undefined;
    const length = (value[at + 1]! << 8) | value[at + 2]!;
    if (at + 3 + length > value.length) return undefined;
    out.push({ type: value[at]!, value: value.subarray(at + 3, at + 3 + length) });
    at += 3 + length;
  }
  return out;
}

// HAProxy's spec makes them US-ASCII, except the common name, which is UTF-8.
const SSL_TEXT = {
  0x21: ['version', ascii],
  0x22: ['commonName', text],
  0x23: ['cipher', ascii],
  0x24: ['signatureAlgorithm', ascii],
  0x25: ['keyAlgorithm', ascii],
  0x26: ['group', ascii],
  0x27: ['signatureScheme', ascii],
} as const;

// The README's order, whatever the order on the wire.
const FIELDS = ['alpn', 'authority', 'uniqueId', 'netns', 'tls', 'aws', 'azure', 'gcp'] as const satisfies readonly (keyof Decoded)[];
const SSL_FIELDS = [
  'version',
  'commonName',
  'cipher',
  'signatureAlgorithm',
  'keyAlgorithm',
  'group',
  'signatureScheme',
  'certificate',
] as const satisfies readonly (keyof Tls)[];

/** Copies the fields of `from` that are set onto `to`, in the order of `keys`. */
function assign<T extends object>(to: T, from: Partial<T>, keys: readonly (keyof T)[]): T {
  for (const key of keys) if (from[key] !== undefined) to[key] = from[key]!;
  return to;
}

function decodeSsl(value: Uint8Array): Tls | undefined {
  if (value.length < SSL_FIXED) return undefined;
  const subs = subTlvs(value);
  if (subs === undefined) return undefined;
  const flags = value[0]!;
  const verifyResult = ((value[1]! << 24) | (value[2]! << 16) | (value[3]! << 8) | value[4]!) >>> 0;
  const found: Partial<Tls> = {};
  for (const sub of subs) {
    if (sub.type === 0x28) {
      if (sub.value.length > 0) found.certificate ??= view(sub.value);
      continue;
    }
    const known = SSL_TEXT[sub.type as keyof typeof SSL_TEXT];
    if (known === undefined) continue;
    const [field, decode] = known;
    if (found[field] !== undefined || sub.value.length === 0) continue;
    const decoded = decode(sub.value);
    if (decoded !== undefined) found[field] = decoded;
  }
  const tls: Tls = {
    encrypted: (flags & 0x01) !== 0,
    certInConnection: (flags & 0x02) !== 0,
    certInSession: (flags & 0x04) !== 0,
    // Certificate bits without the SSL bit contradict each other, so they fail closed.
    certVerified: verifyResult === 0 && (flags & 0x01) !== 0 && (flags & 0x06) !== 0,
    verifyResult,
  };
  return assign(tls, found, SSL_FIELDS);
}

/** Decodes the TLVs this library knows. A TLV that doesn't decode is left out. Never throws. */
export function decodeTlvs(tlvs: readonly Tlv[]): Decoded {
  const out: Decoded = {};
  for (const { type, value } of tlvs) {
    switch (type) {
      case 0x01:
        if (out.alpn === undefined && value.length > 0) out.alpn = text(value);
        break;
      case 0x02:
        if (out.authority === undefined && value.length > 0) out.authority = text(value);
        break;
      case 0x05:
        if (out.uniqueId === undefined && value.length > 0 && value.length <= UNIQUE_ID_MAX) out.uniqueId = view(value);
        break;
      case 0x20:
        if (out.tls === undefined) out.tls = decodeSsl(value);
        break;
      case 0x30:
        if (out.netns === undefined) out.netns = ascii(value);
        break;
      case 0xe0:
        if (out.gcp === undefined && value.length === 8) out.gcp = { pscConnectionId: value.readBigUInt64BE().toString() };
        break;
      case 0xea: {
        if (out.aws !== undefined || value.length < 2 || value[0] !== 0x01) break;
        const vpceId = ascii(value.subarray(1));
        if (vpceId !== undefined) out.aws = { vpceId };
        break;
      }
      case 0xee:
        if (out.azure === undefined && value.length === 5 && value[0] === 0x01) out.azure = { linkId: value.readUInt32LE(1) };
        break;
    }
  }
  // Fields that never decoded stay absent rather than present as undefined.
  return assign<Decoded>({}, out, FIELDS);
}
