import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { decide } from '../src/parse';
import type { ProxyHeader } from '../src/header';
import { AWS_NLB_HEADER, ssl, v2 } from './encode';

type Raw = { type: number; value: Uint8Array };
const t = (type: number, value: string | number[] | Uint8Array): Raw => ({
  type,
  value: typeof value === 'string' ? Buffer.from(value) : Buffer.from(value),
});

function headerOf(bytes: Buffer): ProxyHeader {
  const d = decide(bytes);
  assert.equal(d.kind, 'header');
  return (d as Extract<typeof d, { kind: 'header' }>).header;
}

const decode = (...tlvs: Raw[]) => headerOf(v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', tlvs }));

test('alpn and authority', () => {
  assert.equal(decode(t(0x01, 'h2')).alpn, 'h2');
  assert.equal(decode(t(0x02, 'example.com')).authority, 'example.com');
});

test('authority that is not UTF-8 is left out and kept raw', () => {
  const h = decode(t(0x02, [0xff, 0xfe]));
  assert.equal(h.authority, undefined);
  assert.deepEqual(h.tlvs, [{ type: 0x02, value: Buffer.from([0xff, 0xfe]) }]);
});

test('alpn that is not UTF-8 is left out', () => {
  assert.equal(decode(t(0x01, [0xc3, 0x28])).alpn, undefined);
});

test('unique id is at most 128 bytes', () => {
  assert.equal(decode(t(0x05, Buffer.alloc(128, 1))).uniqueId?.length, 128);
  assert.equal(decode(t(0x05, Buffer.alloc(129, 1))).uniqueId, undefined);
});

test("the unique ID and the certificate view the header's own copy of its TLVs, never the input", () => {
  const input = v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', tlvs: [t(0x05, [1, 2, 3]), t(0x20, ssl({ flags: 0x03, verify: 0, sub: [t(0x28, [4, 5, 6])] }))] });
  const h = headerOf(input);
  const region = h.tlvs[0]!.value.buffer;
  assert.equal(region.byteLength, input.length - 16 - 12);
  assert.ok(h.uniqueId!.buffer === region, 'the unique ID views other memory');
  assert.ok(h.tls!.certificate!.buffer === region, 'the certificate views other memory');
  input.fill(0);
  assert.deepEqual(h.uniqueId, Buffer.from([1, 2, 3]));
  assert.deepEqual(h.tls!.certificate, Buffer.from([4, 5, 6]));
});

test('netns is printable ASCII', () => {
  assert.equal(decode(t(0x30, 'blue')).netns, 'blue');
  assert.equal(decode(t(0x30, [0x62, 0x00])).netns, undefined);
  assert.equal(decode(t(0x30, [0xc3, 0xa9])).netns, undefined);
});

test('aws endpoint id from a real NLB header', () => {
  assert.equal(headerOf(Buffer.from(AWS_NLB_HEADER, 'hex')).aws?.vpceId, 'vpce-08d2bf15fac5001c9');
});

test('aws with another subtype, or non-ASCII, is left out', () => {
  assert.equal(decode(t(0xea, [0x02, 0x61])).aws, undefined);
  assert.equal(decode(t(0xea, [0x01, 0xc3, 0xa9])).aws, undefined);
  assert.equal(decode(t(0xea, [0x01])).aws, undefined);
  assert.equal(decode(t(0xea, [])).aws, undefined);
});

test('azure link id is little-endian', () => {
  assert.equal(decode(t(0xee, [0x01, 0x2a, 0, 0, 0])).azure?.linkId, 42);
  assert.equal(decode(t(0xee, [0x01, 0xff, 0xff, 0xff, 0xff])).azure?.linkId, 0xffffffff);
  assert.equal(decode(t(0xee, [0x01, 0x2a, 0, 0])).azure, undefined);
  assert.equal(decode(t(0xee, [0x02, 0x2a, 0, 0, 0])).azure, undefined);
});

test('google cloud connection id is a decimal string', () => {
  assert.equal(decode(t(0xe0, [0, 0, 0, 0, 0, 0, 1, 0])).gcp?.pscConnectionId, '256');
  assert.equal(decode(t(0xe0, Array(8).fill(0xff))).gcp?.pscConnectionId, '18446744073709551615');
  assert.equal(decode(t(0xe0, Array(7).fill(0xff))).gcp, undefined);
  assert.equal(decode(t(0xe0, Array(9).fill(0xff))).gcp, undefined);
});

test('ssl without a certificate, as HAProxy sends it', () => {
  const h = decode(
    t(0x20, ssl({ flags: 0x01, verify: 0, sub: [t(0x21, 'TLSv1.3'), t(0x23, 'TLS_AES_128_GCM_SHA256')] })),
  );
  assert.deepEqual(h.tls, {
    encrypted: true,
    certInConnection: false,
    certInSession: false,
    certVerified: false,
    verifyResult: 0,
    version: 'TLSv1.3',
    cipher: 'TLS_AES_128_GCM_SHA256',
  });
});

test('ssl without a certificate, as nginx sends it', () => {
  const tls = decode(t(0x20, ssl({ flags: 0x01, verify: 1 }))).tls;
  assert.equal(tls?.certVerified, false);
  assert.equal(tls?.verifyResult, 1);
});

test('ssl with a verified certificate and every sub-TLV', () => {
  const der = Buffer.from([0x30, 0x01, 0x02]);
  const tls = decode(
    t(
      0x20,
      ssl({
        flags: 0x07,
        verify: 0,
        sub: [
          t(0x22, 'alice'),
          t(0x24, 'RSA-SHA256'),
          t(0x25, 'RSA2048'),
          t(0x26, 'secp256r1'),
          t(0x27, 'rsa_pss_rsae_sha256'),
          t(0x28, der),
        ],
      }),
    ),
  ).tls!;
  assert.equal(tls.certVerified, true);
  assert.equal(tls.certInConnection, true);
  assert.equal(tls.certInSession, true);
  assert.equal(tls.commonName, 'alice');
  assert.equal(tls.signatureAlgorithm, 'RSA-SHA256');
  assert.equal(tls.keyAlgorithm, 'RSA2048');
  assert.equal(tls.group, 'secp256r1');
  assert.equal(tls.signatureScheme, 'rsa_pss_rsae_sha256');
  assert.deepEqual(tls.certificate, der);
});

test('a failed verify with a certificate is not verified', () => {
  const tls = decode(t(0x20, ssl({ flags: 0x03, verify: 20 }))).tls;
  assert.equal(tls?.certVerified, false);
  assert.equal(tls?.verifyResult, 20);
});

test('verify above 2^31 stays unsigned', () => {
  assert.equal(decode(t(0x20, ssl({ flags: 0x03, verify: 0xffffffff }))).tls?.verifyResult, 0xffffffff);
});

test('the first usable sub-TLV of a type wins; bad text only drops that field', () => {
  const tls = decode(
    t(0x20, ssl({ flags: 0x01, verify: 0, sub: [t(0x21, [0xff]), t(0x21, 'TLSv1.2'), t(0x21, 'TLSv1.3'), t(0x2f, 'x')] })),
  ).tls;
  assert.equal(tls?.version, 'TLSv1.2');
});

// HAProxy's spec makes every SSL text sub-TLV US-ASCII except the common name, which is UTF-8.
test('the TLS fields other than the common name are printable ASCII, and the common name is UTF-8', () => {
  const types = [0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27];
  const value = ssl({ flags: 0x01, verify: 0, sub: types.map((type) => t(type, 'é')) });
  const h = decode(t(0x20, value));
  assert.deepEqual(Object.keys(h.tls!), ['encrypted', 'certInConnection', 'certInSession', 'certVerified', 'verifyResult', 'commonName']);
  assert.equal(h.tls!.commonName, 'é');
  assert.deepEqual(Buffer.from(h.tlvs[0]!.value), value, 'the raw TLV keeps the bytes');
  const control = decode(t(0x20, ssl({ flags: 0x01, verify: 0, sub: [t(0x21, 'TLS\u0001v1.3'), t(0x23, 'AES\u007f'), t(0x21, 'TLSv1.3')] }))).tls!;
  assert.equal(control.version, 'TLSv1.3', 'a later usable value of the type is taken');
  assert.equal('cipher' in control, false);
});

test('broken ssl TLVs leave tls out and do not throw', () => {
  const runsPast = Buffer.concat([ssl({ flags: 1, verify: 0 }), Buffer.from([0x21, 0x00, 0x09, 0x41])]);
  assert.equal(decode(t(0x20, runsPast)).tls, undefined);
  const cutHeader = Buffer.concat([ssl({ flags: 1, verify: 0 }), Buffer.from([0x21, 0x00])]);
  assert.equal(decode(t(0x20, cutHeader)).tls, undefined);
  assert.equal(decode(t(0x20, [0x01, 0, 0, 0])).tls, undefined);
  assert.equal(decode(t(0x20, [])).tls, undefined);
});

test('NOOP and unknown TLVs decode to nothing and stay in tlvs', () => {
  const h = decode(t(0x04, [0, 0, 0]), t(0xf3, 'x'));
  assert.deepEqual(Object.keys(h).sort(), ['command', 'destination', 'family', 'source', 'tlvs', 'transport', 'version']);
  assert.deepEqual(
    h.tlvs.map((x) => x.type),
    [0x04, 0xf3],
  );
});

test('a repeated TLV sets the field from its first decodable copy and every copy stays', () => {
  const h = decode(t(0x01, [0xff]), t(0x01, 'h2'), t(0x01, 'http/1.1'));
  assert.equal(h.alpn, 'h2');
  assert.equal(h.tlvs.length, 3);
});

test('LOCAL headers still decode their TLVs', () => {
  assert.equal(headerOf(v2({ command: 'local', tlvs: [t(0x01, 'h2')] })).alpn, 'h2');
});

test('a leading BOM is kept in decoded text', () => {
  const bom = [0xef, 0xbb, 0xbf];
  assert.equal(decode(t(0x02, [...bom, ...Buffer.from('admin.example.com')])).authority, '﻿admin.example.com');
  assert.equal(decode(t(0x01, [...bom, 0x68, 0x32])).alpn, '﻿h2');
  const tls = decode(t(0x20, ssl({ flags: 0x03, verify: 0, sub: [t(0x22, [...bom, ...Buffer.from('admin')])] }))).tls;
  assert.equal(tls?.commonName, '﻿admin');
});

test('certVerified needs the SSL bit, a certificate bit and verify 0', () => {
  assert.equal(decode(t(0x20, ssl({ flags: 0x02, verify: 0 }))).tls?.certVerified, false);
  assert.equal(decode(t(0x20, ssl({ flags: 0x04, verify: 0 }))).tls?.certVerified, false);
  assert.equal(decode(t(0x20, ssl({ flags: 0x03, verify: 0 }))).tls?.certVerified, true);
  assert.equal(decode(t(0x20, ssl({ flags: 0x05, verify: 0 }))).tls?.certVerified, true);
});

test('empty ALPN, AUTHORITY and NETNS values are left out', () => {
  const h = decode(t(0x01, []), t(0x02, []), t(0x30, []));
  assert.deepEqual(Object.keys(h).sort(), ['command', 'destination', 'family', 'source', 'tlvs', 'transport', 'version']);
});

test('empty TLS text sub-TLVs are left out, and a later value of the type is taken', () => {
  const types = [0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27];
  const empty = decode(t(0x20, ssl({ flags: 0x01, verify: 0, sub: types.map((type) => t(type, [])) }))).tls!;
  assert.deepEqual(Object.keys(empty), ['encrypted', 'certInConnection', 'certInSession', 'certVerified', 'verifyResult']);
  const later = decode(t(0x20, ssl({ flags: 0x01, verify: 0, sub: [t(0x21, []), t(0x23, []), t(0x21, 'TLSv1.3')] }))).tls!;
  assert.equal(later.version, 'TLSv1.3');
  assert.equal('cipher' in later, false);
});

test('an empty unique ID or certificate is left out, and a later one of the type is taken', () => {
  const empty = decode(t(0x05, []), t(0x20, ssl({ flags: 0x03, verify: 0, sub: [t(0x28, [])] })));
  assert.equal('uniqueId' in empty, false);
  assert.equal('certificate' in empty.tls!, false);
  const later = decode(t(0x05, []), t(0x05, [7]), t(0x20, ssl({ flags: 0x03, verify: 0, sub: [t(0x28, []), t(0x28, [0x30, 0x00])] })));
  assert.deepEqual(later.uniqueId, Buffer.from([7]));
  assert.deepEqual(later.tls!.certificate, Buffer.from([0x30, 0x00]));
});

test('fields that fail to decode are absent, not undefined', () => {
  const h = decode(
    t(0x01, [0xff]),
    t(0x02, [0xff]),
    t(0x05, Buffer.alloc(129)),
    t(0x30, [0x00]),
    t(0x20, [1]),
    t(0xea, [2]),
    t(0xee, [1]),
    t(0xe0, [1]),
  );
  for (const k of ['alpn', 'authority', 'uniqueId', 'netns', 'tls', 'aws', 'azure', 'gcp']) {
    assert.equal(k in h, false, k);
  }
});

/** The fields a README table under `heading` lists, in its order. */
function readmeFields(heading: string): string[] {
  // compiled tests run from build/test
  const readme = readFileSync(join(__dirname, '..', '..', 'README.md'), 'utf8').replace(/\r\n/g, '\n');
  const section = readme.slice(readme.indexOf(`\n${heading}\n`));
  const table = section.slice(section.indexOf('\n|')).split('\n\n')[0]!;
  return [...table.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]!);
}

test("decoded fields come out in the README's order, whatever the order on the wire", () => {
  const subs = [t(0x28, [0x30, 0x00]), t(0x27, 'rsa_pss_rsae_sha256'), t(0x26, 'X25519'), t(0x25, 'EC256'), t(0x24, 'ecdsa-with-SHA256'), t(0x23, 'TLS_AES_128_GCM_SHA256'), t(0x22, 'alice'), t(0x21, 'TLSv1.3')];
  const tlvs = (sub: Raw[]) => [
    t(0xee, [0x01, 0x2a, 0, 0, 0]),
    t(0xea, [0x01, ...Buffer.from('vpce-08d2bf15fac5001c9')]),
    t(0xe0, [0, 0, 0, 0, 0, 0, 1, 0]),
    t(0x30, 'blue'),
    t(0x20, ssl({ flags: 0x07, verify: 0, sub })),
    t(0x05, [1, 2, 3]),
    t(0x02, 'example.com'),
    t(0x01, 'h2'),
  ];
  const backwards = decode(...tlvs(subs));
  const forwards = decode(...tlvs([...subs].reverse()).reverse());
  assert.deepEqual(Object.keys(backwards), Object.keys(forwards));
  assert.deepEqual(Object.keys(backwards.tls!), Object.keys(forwards.tls!));
  assert.deepEqual(Object.keys(backwards), readmeFields('## The header'));
  assert.deepEqual(Object.keys(backwards.tls!), readmeFields('### TLS fields'));
  const { tlvs: _b, ...b } = backwards;
  const { tlvs: _f, ...f } = forwards;
  assert.deepEqual(b, f);
});
