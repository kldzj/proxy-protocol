import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SocketAddress } from 'node:net';
import type { ProxyHeader } from '../src/header';
import { decide, decideUnchecked, type Decision, needed, wanted } from '../src/parse';
import { AWS_NLB_HEADER, ssl, v1, v2 } from './encode';

const SEED = Number(process.env.FUZZ_SEED ?? 0x5eed1234) >>> 0;
const ROUNDS = 3000;
const RANDOM_ROUNDS = 20000;
const TRIP_ROUNDS = 5000;
const SIG = Buffer.from('0d0a0d0a000d0a515549540a', 'hex');

// mulberry32
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function check(input: Uint8Array, label: string) {
  let d: Decision;
  try {
    d = decideUnchecked(input);
  } catch (e) {
    assert.fail(`decideUnchecked threw (${label}, seed ${SEED}): ${String(e)}`);
  }
  if (d.kind === 'header') assert.ok(d.length <= input.length, `length ${d.length} > ${input.length} (${label}, seed ${SEED})`);
  assert.deepEqual(decide(input), d, `decide differs (${label}, seed ${SEED})`);
}

const VALID: Buffer[] = [
  v1({ family: 'TCP4', source: '192.0.2.1', destination: '198.51.100.2', sourcePort: 56324, destinationPort: 443 }),
  v1({ family: 'TCP6', source: '2001:db8::1', destination: '::ffff:192.0.2.1', sourcePort: 1, destinationPort: 2 }),
  v1('UNKNOWN'),
  Buffer.from(AWS_NLB_HEADER, 'hex'),
  v2({ family: 'ipv4', transport: 'tcp', source: '192.0.2.1', destination: '192.0.2.2', sourcePort: 1, destinationPort: 2, tlvs: [{ type: 0x01, value: Buffer.from('h2') }, { type: 0x03, value: new Uint8Array(4) }], crc: true }),
  v2({
    family: 'ipv6',
    transport: 'tcp',
    source: '2001:db8::1',
    destination: '2001:db8::2',
    sourcePort: 5,
    destinationPort: 6,
    tlvs: [{ type: 0x20, value: ssl({ flags: 1, verify: 0, sub: [{ type: 0x21, value: Buffer.from('TLSv1.3') }] }) }, { type: 0x05, value: Buffer.alloc(16, 7) }],
  }),
  v2({ family: 'unix', transport: 'tcp', sourcePath: '/run/a.sock', destinationPath: '/run/b.sock' }),
  v2({ command: 'local', family: 'unspec', transport: 'unspec' }),
];

test('arbitrary bytes never make the parser throw', () => {
  const next = rng(SEED);
  for (let i = 0; i < RANDOM_ROUNDS; i++) {
    const body = Buffer.alloc(Math.floor(next() * 300));
    for (let k = 0; k < body.length; k++) body[k] = Math.floor(next() * 256);
    // Start with a real signature (and a plausible header word for v2) so the inputs get past the first checks.
    const heads = [Buffer.alloc(0), Buffer.from('PROXY '), Buffer.from('PROXY TCP4 '), Buffer.from('PROXY TCP6 '), Buffer.concat([SIG, Buffer.from([0x21, 0x11])]), Buffer.concat([SIG, Buffer.from([0x20, 0x21])])];
    check(Buffer.concat([heads[i % heads.length]!, body]), `random ${i}`);
  }
});

test('mutated headers never make the parser throw', () => {
  const next = rng(SEED ^ 0x9e3779b9);
  const int = (n: number) => Math.floor(next() * n);
  for (let i = 0; i < ROUNDS; i++) {
    const base = Buffer.from(VALID[i % VALID.length]!);
    let b: Buffer = base;
    const edits = 1 + int(3);
    for (let e = 0; e < edits; e++) {
      switch (int(5)) {
        case 0:
          b[int(b.length)] = int(256);
          break;
        case 1:
          b = b.subarray(0, int(b.length + 1));
          break;
        case 2:
          b = Buffer.concat([b, Buffer.from(Array.from({ length: int(40) }, () => int(256)))]);
          break;
        case 3:
          if (b.length >= 16 && b.subarray(0, 12).equals(SIG)) b.writeUInt16BE(int(2) ? int(65536) : int(300), 14);
          break;
        default:
          if (b.length > 0) b[int(b.length)] = b[int(b.length)]! ^ (1 << int(8));
      }
    }
    check(b, `mutation ${i}`);
  }
});

test('every proper prefix of a valid header waits for more, and the whole thing is a header', () => {
  for (const [n, h] of VALID.entries()) {
    for (let k = 0; k < h.length; k++) {
      const d = decideUnchecked(h.subarray(0, k));
      assert.equal(d.kind, 'more', `header ${n}, prefix ${k}`);
    }
    const d = decideUnchecked(h);
    assert.equal(d.kind, 'header', `header ${n}`);
    if (d.kind === 'header') assert.equal(d.length, h.length);
  }
});

// Reads `input` as the library does, `wanted()` bytes at a time, and returns how many it read when it stopped.
function step(input: Uint8Array): number {
  let have = 0;
  for (let want = wanted(input.subarray(0, 0)); want > 0 && have < input.length; want = wanted(input.subarray(0, have))) {
    have = Math.min(have + want, input.length);
  }
  return have;
}

test('reading what wanted() asks for stops at the end of every header, before what follows it', () => {
  const next = rng(SEED ^ 0x85ebca6b);
  const tail = () => Buffer.from(Array.from({ length: Math.floor(next() * 40) }, () => Math.floor(next() * 256)));
  for (const [n, h] of VALID.entries()) {
    for (let k = 0; k < h.length; k++) {
      const want = wanted(h.subarray(0, k));
      assert.ok(want >= 1 && k + want <= h.length, `header ${n}, prefix ${k} wants ${want}`);
    }
    assert.equal(wanted(h), 0, `header ${n}`);
    for (const after of [Buffer.alloc(0), Buffer.from('\r\n\r\nGET / HTTP/1.1\r\n'), tail(), tail()]) {
      assert.equal(step(Buffer.concat([h, after])), h.length, `header ${n}, then ${after.toString('hex')}`);
    }
  }
  for (let i = 0; i < ROUNDS; i++) {
    const base = Buffer.from(VALID[i % VALID.length]!);
    base[Math.floor(next() * base.length)] = Math.floor(next() * 256);
    const input = Buffer.concat([base, tail()]);
    const d = decide(input);
    if (d.kind === 'header') assert.equal(step(input), d.length, `mutation ${i}: ${input.toString('hex')}`);
  }
});

test("reading as the library does, deciding each time and reading what needed() asks for, ends with a decision equal to the whole input's, having read just the header for a header", () => {
  const next = rng(SEED ^ 0x27d4eb2f);
  const int = (n: number) => Math.floor(next() * n);
  const tail = () => Buffer.from(Array.from({ length: int(64) }, () => int(256)));
  const v4 = () => Array.from({ length: 4 }, () => int(256)).join('.');
  const v6 = () => Array.from({ length: 8 }, () => int(65536).toString(16)).join(':');
  const kinds = new Map<string, number>();
  for (let i = 0; i < ROUNDS * 3; i++) {
    const shape = int(4);
    let h: Buffer;
    if (shape === 0) h = v1({ family: 'TCP4', source: v4(), destination: v4(), sourcePort: int(65536), destinationPort: int(65536) });
    else if (shape === 1) h = v1({ family: 'TCP6', source: v6(), destination: int(2) ? v6() : v4(), sourcePort: int(65536), destinationPort: int(65536) });
    else h = Buffer.from(VALID[int(VALID.length)]!);
    for (let k = int(3) === 0 ? 1 + int(3) : 0; k > 0; k--) h[int(h.length)] = int(256);
    const input = Buffer.concat([h, tail()]);
    const whole = decide(input);
    let have = 0;
    let d = decide(input.subarray(0, 0));
    while (d.kind === 'more' && have < input.length) {
      const want = needed(input.subarray(0, have));
      assert.ok(want >= 1, `${i}: needed ${want} at ${have} (seed ${SEED})`);
      have = Math.min(have + want, input.length);
      d = decide(input.subarray(0, have));
    }
    kinds.set(d.kind, (kinds.get(d.kind) ?? 0) + 1);
    const label = `${i}: ${input.toString('hex')} (seed ${SEED})`;
    if (d.kind === 'more') {
      assert.equal(whole.kind, 'more', label);
      continue;
    }
    assert.deepEqual(d, whole, label);
    if (d.kind === 'header') assert.equal(have, d.length, label);
    // what isn't a header shows within a v2 signature's length
    else if (d.kind === 'none') assert.ok(have <= SIG.length, label);
  }
  for (const kind of ['header', 'broken', 'none']) assert.ok((kinds.get(kind) ?? 0) >= 50, `${kind}: ${kinds.get(kind)}`);
});

test('a v1 IPv4 address is read as Node reads it: four decimal octets up to 255 without leading zeros, kept as written', () => {
  const next = rng(SEED ^ 0x165667b1);
  const int = (n: number) => Math.floor(next() * n);
  const reference = (text: string): string | undefined => {
    if (!/^[0-9.]{7,15}$/.test(text)) return undefined;
    try {
      return new SocketAddress({ address: text, family: 'ipv4' }).address;
    } catch {
      return undefined;
    }
  };
  const octet = () => {
    const n = int(4) === 0 ? 256 + int(744) : int(256);
    return int(6) === 0 ? `0${n}` : String(n);
  };
  const texts = new Set(['0.0.0.0', '255.255.255.255', '1.2.3.4', '01.2.3.4', '1.2.3.04', '256.1.1.1', '1.2.3', '1.2.3.4.', '.1.2.3.4', '1..2.3', '1.2.3.4.5', '00.0.0.0', '0.0.0.00']);
  for (let i = 0; i < 20000; i++) {
    if (i % 2 === 0) {
      texts.add(Array.from({ length: int(2) ? 4 : 3 + int(3) }, octet).join('.') + (int(10) === 0 ? '.' : ''));
    } else {
      texts.add(Array.from({ length: 1 + int(17) }, () => '0123456789..'[int(12)]).join(''));
    }
  }
  let valid = 0;
  for (const text of texts) {
    const expected = reference(text);
    const d = decideUnchecked(Buffer.from(`PROXY TCP4 ${text} 192.0.2.2 1 2\r\n`, 'latin1'));
    if (expected === undefined) {
      assert.equal(d.kind, 'broken', text);
    } else {
      valid++;
      assert.equal(expected, text, text);
      assert.deepEqual(d.kind === 'header' && d.header.source, { address: text, port: 1 }, text);
    }
  }
  assert.ok(valid > 500, String(valid));
});

test('wanted() asks for nothing once the bytes are decided', () => {
  for (const decided of ['GET / HTTP/1.1\r\n', 'PROXY TCP9 x\r\n', 'PROXY TCP4 192.0.2.1 192.0.2.2 1 2\r\nGET']) {
    assert.notEqual(decide(Buffer.from(decided)).kind, 'more', decided);
    assert.equal(wanted(Buffer.from(decided)), 0, decided);
  }
  assert.equal(wanted(Buffer.alloc(0)), 1);
});

type Fields = Pick<ProxyHeader, 'alpn' | 'authority' | 'uniqueId' | 'netns' | 'tls' | 'aws' | 'azure' | 'gcp'>;
type Field = keyof Fields;
type Tls = NonNullable<ProxyHeader['tls']>;

const FIELDS: Record<number, Field> = { 0x01: 'alpn', 0x02: 'authority', 0x05: 'uniqueId', 0x20: 'tls', 0x30: 'netns', 0xe0: 'gcp', 0xea: 'aws', 0xee: 'azure' };
const SSL_TEXT = { 0x21: 'version', 0x22: 'commonName', 0x23: 'cipher', 0x24: 'signatureAlgorithm', 0x25: 'keyAlgorithm', 0x26: 'group', 0x27: 'signatureScheme' } as const;
// fields that an empty TLV leaves out, as a rule of its own
const EMPTY_LEFT_OUT: Field[] = ['alpn', 'authority', 'uniqueId', 'netns', 'aws'];
// the README's order
const ORDER: Field[] = ['alpn', 'authority', 'uniqueId', 'netns', 'tls', 'aws', 'azure', 'gcp'];
const TLS_ORDER = ['encrypted', 'certInConnection', 'certInSession', 'certVerified', 'verifyResult', ...Object.values(SSL_TEXT), 'certificate'];
// one to four UTF-8 bytes each, with a NUL and a DEL among them
const TEXT_CHARS = ['a', 'Z', '0', '-', '.', '/', ' ', '~', '\u0000', '\u007f', 'é', 'ß', '€', '中', '😀'];
const NOT_PRINTABLE = [0x00, 0x09, 0x1f, 0x7f, 0x80, 0xc3, 0xff];

/** A random TLV for the round trip, with what the library must decode it to, or undefined where it must not decode. */
interface Case {
  type: number;
  value: Buffer;
  decoded: Fields[Field] | undefined;
  /** For a TLS TLV, the fields it has an empty sub-TLV for. */
  empty?: Set<string>;
}

function cases(int: (n: number) => number) {
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
  const bytes = (n: number) => Buffer.from(Array.from({ length: n }, () => int(256)));
  const printable = (n: number) => Array.from({ length: n }, () => String.fromCharCode(0x20 + int(0x5f))).join('');
  const spoil = (value: Buffer, bad: number) => {
    const at = int(value.length + 1);
    return Buffer.concat([value.subarray(0, at), Buffer.from([bad]), value.subarray(at)]);
  };

  /** Text and its strict UTF-8 decoding: empty, broken with a byte UTF-8 never has or a cut sequence, or whole. */
  function text(): { value: Buffer; utf8: string | undefined } {
    const r = int(6);
    if (r === 0) return { value: Buffer.alloc(0), utf8: '' };
    const s = (int(8) === 0 ? '\ufeff' : '') + Array.from({ length: 1 + int(12) }, () => pick(TEXT_CHARS)).join('');
    const value = Buffer.from(s, 'utf8');
    if (r === 1) return { value: spoil(value, 0xff), utf8: undefined };
    if (r === 2) return { value: Buffer.concat([value, Buffer.from([0xe2, 0x82])]), utf8: undefined };
    return { value, utf8: s };
  }

  function ascii(): { value: Buffer; text: string | undefined } {
    const r = int(5);
    if (r === 0) return { value: Buffer.alloc(0), text: undefined };
    const s = printable(1 + int(16));
    if (r === 1) return { value: spoil(Buffer.from(s, 'latin1'), pick(NOT_PRINTABLE)), text: undefined };
    return { value: Buffer.from(s, 'latin1'), text: s };
  }

  function nonEmptyText(type: number): Case {
    const { value, utf8 } = text();
    return { type, value, decoded: value.length > 0 ? utf8 : undefined };
  }

  function ssl(): Case {
    const flags = int(8);
    const verify = int(2) ? 0 : int(2 ** 32);
    const tls: Tls = {
      encrypted: (flags & 0x01) !== 0,
      certInConnection: (flags & 0x02) !== 0,
      certInSession: (flags & 0x04) !== 0,
      certVerified: verify === 0 && (flags & 0x01) !== 0 && (flags & 0x06) !== 0,
      verifyResult: verify,
    };
    const subs: { type: number; value: Buffer }[] = [];
    const empty = new Set<string>();
    for (let n = int(7); n > 0; n--) {
      // 0x29 is no sub-TLV the spec defines
      const type = 0x21 + int(9);
      if (type === 0x28) {
        const der = bytes(int(4) === 0 ? 0 : 1 + int(30));
        subs.push({ type, value: der });
        if (der.length === 0) empty.add('certificate');
        else tls.certificate ??= Buffer.from(der);
      } else if (type === 0x29) {
        subs.push({ type, value: bytes(int(8)) });
      } else {
        const name = SSL_TEXT[type as keyof typeof SSL_TEXT];
        // empty more often than text() makes it, as each field needs its own count of them
        const { value, utf8 } = int(4) === 0 ? { value: Buffer.alloc(0), utf8: '' } : type !== 0x22 && int(2) === 0 ? (({ value, text }) => ({ value, utf8: text }))(ascii()) : text();
        // all but the common name are US-ASCII
        const decoded = type === 0x22 || utf8 === undefined || /^[\x20-\x7e]*$/.test(utf8) ? utf8 : undefined;
        subs.push({ type, value });
        if (value.length === 0) empty.add(name);
        else if (decoded !== undefined && tls[name] === undefined) tls[name] = decoded;
      }
    }
    const head = Buffer.alloc(5);
    head[0] = flags;
    head.writeUInt32BE(verify, 1);
    const value = Buffer.concat([head, ...subs.map((sub) => Buffer.concat([Buffer.from([sub.type, sub.value.length >> 8, sub.value.length & 0xff]), sub.value]))]);
    switch (int(10)) {
      case 0:
        return { type: 0x20, value: value.subarray(0, int(5)), decoded: undefined };
      case 1:
        // a sub-TLV header cut short
        return { type: 0x20, value: Buffer.concat([value, Buffer.from([0x21, 0x00])]), decoded: undefined };
      case 2:
        // a sub-TLV that runs past the end
        return { type: 0x20, value: Buffer.concat([value, Buffer.from([0x22, 0x00, 0x09, 0x41])]), decoded: undefined };
      default:
        return { type: 0x20, value, decoded: tls, empty };
    }
  }

  function aws(): Case {
    const id = `vpce-${Array.from({ length: 17 }, () => int(16).toString(16)).join('')}`;
    switch (int(6)) {
      case 0:
        return { type: 0xea, value: Buffer.from([0x02, ...Buffer.from(id)]), decoded: undefined };
      case 1:
        return { type: 0xea, value: Buffer.from([0x01]), decoded: undefined };
      case 2:
        return { type: 0xea, value: Buffer.concat([Buffer.from([0x01]), spoil(Buffer.from(id), pick(NOT_PRINTABLE))]), decoded: undefined };
      case 3:
        return { type: 0xea, value: Buffer.alloc(0), decoded: undefined };
      default: {
        const vpceId = int(4) === 0 ? printable(1 + int(30)) : id;
        return { type: 0xea, value: Buffer.from([0x01, ...Buffer.from(vpceId, 'latin1')]), decoded: { vpceId } };
      }
    }
  }

  function azure(): Case {
    const linkId = int(2 ** 32);
    const le = [linkId & 0xff, (linkId >>> 8) & 0xff, (linkId >>> 16) & 0xff, linkId >>> 24];
    switch (int(5)) {
      case 0:
        return { type: 0xee, value: Buffer.from([0x02, ...le]), decoded: undefined };
      case 1:
        return { type: 0xee, value: Buffer.from(int(2) ? [0x01, ...le.slice(0, 3)] : [0x01, ...le, 0]), decoded: undefined };
      default:
        return { type: 0xee, value: Buffer.from([0x01, ...le]), decoded: { linkId } };
    }
  }

  function gcp(): Case {
    if (int(4) === 0) return { type: 0xe0, value: bytes(pick([0, 1, 7, 9, 16])), decoded: undefined };
    const id = (BigInt(int(2 ** 32)) << 32n) | BigInt(int(2 ** 32));
    const value = Buffer.from(Array.from({ length: 8 }, (_, k) => Number((id >> BigInt(56 - 8 * k)) & 0xffn)));
    return { type: 0xe0, value, decoded: { pscConnectionId: id.toString() } };
  }

  function uniqueId(): Case {
    const r = int(5);
    const value = bytes(r === 0 ? 129 + int(20) : r === 1 ? 0 : 1 + int(128));
    return { type: 0x05, value, decoded: value.length > 0 && value.length <= 128 ? Buffer.from(value) : undefined };
  }

  function netns(): Case {
    const { value, text: decoded } = ascii();
    return { type: 0x30, value, decoded };
  }

  const makers: (() => Case)[] = [
    () => nonEmptyText(0x01),
    () => nonEmptyText(0x02),
    uniqueId,
    ssl,
    netns,
    gcp,
    aws,
    azure,
    () => ({ type: 0x04, value: bytes(int(20)), decoded: undefined }),
    // unknown, including the application range around the cloud TLVs
    () => ({ type: pick([0x40 + int(0xa0), 0xe1, 0xe5, 0xef]), value: bytes(int(20)), decoded: undefined }),
    // filled by the encoder
    () => ({ type: 0x03, value: Buffer.alloc(4), decoded: undefined }),
  ];
  return () => pick(makers)();
}

/** The decoded fields: for each, the first TLV of its type that decodes. */
function expectedFields(tlvs: Case[]): Partial<Fields> {
  const out: Partial<Record<Field, unknown>> = {};
  for (const { type, decoded } of tlvs) {
    const field = FIELDS[type];
    if (field !== undefined && decoded !== undefined && out[field] === undefined) out[field] = decoded;
  }
  return out as Partial<Fields>;
}

function decodedFields(header: ProxyHeader): Partial<Fields> {
  return Object.fromEntries(Object.values(FIELDS).filter((field) => field in header).map((field) => [field, header[field]]));
}

test('random valid headers decode to what was encoded', () => {
  const next = rng(SEED ^ 0x7f4a7c15);
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
  const bytes = (n: number) => Buffer.from(Array.from({ length: n }, () => int(256)));
  const v6 = () => Array.from({ length: 8 }, () => (int(3) === 0 ? '0' : int(65536).toString(16).padStart(int(2) ? 1 : 4, '0'))).join(':');
  const v4 = () => Array.from({ length: 4 }, () => int(256)).join('.');
  const fmt = (address: string, family: 'ipv4' | 'ipv6') => new SocketAddress({ address, family }).address;
  const randomTlv = cases(int);
  // every decoded field, in a round that decodes it and in one that leaves it out
  const seen = new Map<string, number>();
  const count = (key: string) => seen.set(key, (seen.get(key) ?? 0) + 1);

  for (let i = 0; i < TRIP_ROUNDS; i++) {
    const label = `round trip ${i}`;
    let wire: Buffer;
    let tlvs: Case[] = [];
    let source: unknown;
    let destination: unknown;
    let version: 1 | 2 = 2;
    const sp = int(65536);
    const dp = int(65536);

    const kind = int(5);
    if (kind === 0) {
      version = 1;
      const a = v4();
      const b = v4();
      wire = v1({ family: 'TCP4', source: a, destination: b, sourcePort: sp, destinationPort: dp });
      source = { address: a, port: sp };
      destination = { address: b, port: dp };
    } else if (kind === 1) {
      version = 1;
      const a = v6();
      const b = v6();
      wire = v1({ family: 'TCP6', source: a, destination: b, sourcePort: sp, destinationPort: dp });
      source = { address: fmt(a, 'ipv6'), port: sp };
      destination = { address: fmt(b, 'ipv6'), port: dp };
    } else {
      for (let n = int(9); n > 0; n--) tlvs.push(randomTlv());
      const fam = pick(['ipv4', 'ipv6', 'unix', 'unspec'] as const);
      const transport = pick(['tcp', 'udp'] as const);
      const a = fam === 'ipv4' ? v4() : v6();
      const b = fam === 'ipv4' ? v4() : v6();
      // a CRC32C placeholder has to be filled
      const crc = int(3) === 0 || tlvs.some((t) => t.type === 0x03);
      const pa = `/run/${int(1e6)}.sock`;
      const pb = `/run/${int(1e6)}.sock`;
      wire = v2({
        command: 'proxy',
        family: fam,
        transport,
        source: a,
        destination: b,
        sourcePort: sp,
        destinationPort: dp,
        sourcePath: pa,
        destinationPath: pb,
        tlvs,
        crc,
      });
      if (crc && !tlvs.some((t) => t.type === 0x03)) tlvs = [...tlvs, { type: 0x03, value: Buffer.alloc(4), decoded: undefined }];
      if (fam === 'ipv4') {
        source = { address: a, port: sp };
        destination = { address: b, port: dp };
      } else if (fam === 'ipv6') {
        source = { address: fmt(a, 'ipv6'), port: sp };
        destination = { address: fmt(b, 'ipv6'), port: dp };
      } else if (fam === 'unix') {
        source = { path: pa };
        destination = { path: pb };
      }
    }

    const trailing = bytes(int(3) === 0 ? int(20) : 0);
    const d = decideUnchecked(Buffer.concat([wire, trailing]));
    if (d.kind !== 'header') assert.fail(`${label} (seed ${SEED}): got ${d.kind}${d.kind === 'broken' ? `, ${d.message}` : ''}`);
    assert.equal(d.length, wire.length, label);
    assert.equal(d.header.version, version, label);
    assert.deepEqual(d.header.source, source, `${label} source (seed ${SEED})`);
    assert.deepEqual(d.header.destination, destination, `${label} destination (seed ${SEED})`);
    // The encoder filled in the CRC32C values, so compare types and lengths for those and bytes for the rest.
    assert.deepEqual(
      d.header.tlvs.map((t) => [t.type, t.value.length]),
      tlvs.map((t) => [t.type, t.value.length]),
      `${label} tlvs (seed ${SEED})`,
    );
    for (const [k, t] of tlvs.entries()) if (t.type !== 0x03) assert.deepEqual(d.header.tlvs[k]!.value, t.value, `${label} tlv ${k} (seed ${SEED})`);
    const expected = expectedFields(tlvs);
    assert.deepEqual(decodedFields(d.header), expected, `${label} decoded fields (seed ${SEED})`);
    const addresses = source === undefined ? [] : ['source', 'destination'];
    const order = ['version', 'command', 'family', 'transport', ...addresses, ...ORDER.filter((field) => field in expected), 'tlvs'];
    assert.deepEqual(Object.keys(d.header), order, `${label} field order (seed ${SEED})`);
    if (expected.tls) assert.deepEqual(Object.keys(d.header.tls!), TLS_ORDER.filter((key) => key in expected.tls!), `${label} tls field order (seed ${SEED})`);
    for (const field of Object.values(FIELDS)) {
      if (!tlvs.some((t) => FIELDS[t.type] === field)) continue;
      count(`${field} ${field in expected ? 'decoded' : 'left out'}`);
      if (EMPTY_LEFT_OUT.includes(field) && !(field in expected) && tlvs.some((t) => FIELDS[t.type] === field && t.value.length === 0)) count(`${field} left out empty`);
    }
    if (expected.tls) {
      for (const name of [...Object.values(SSL_TEXT), 'certificate'] as const) if (expected.tls[name] !== undefined) count(`tls.${name}`);
      const decoding = tlvs.find((t) => t.type === 0x20 && t.decoded !== undefined)!;
      for (const name of [...Object.values(SSL_TEXT), 'certificate'] as const) if (decoding.empty!.has(name) && expected.tls[name] === undefined) count(`tls.${name} left out empty`);
    }
  }
  const missing = [
    ...Object.values(FIELDS).flatMap((field) => [`${field} decoded`, `${field} left out`]),
    ...[...Object.values(SSL_TEXT), 'certificate'].map((name) => `tls.${name}`),
    ...EMPTY_LEFT_OUT.map((field) => `${field} left out empty`),
    ...[...Object.values(SSL_TEXT), 'certificate'].map((name) => `tls.${name} left out empty`),
  ].filter((key) => (seen.get(key) ?? 0) < 20);
  assert.deepEqual(missing, [], `rarely generated (seed ${SEED})`);
});
