import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, TLV_MAX, V2_MAX } from '../src/parse';
import { AWS_NLB_HEADER, HAPROXY_CRC_VERDICTS, ssl, v2 } from './encode';

function broken(b: Uint8Array, code: 'malformed' | 'checksum', label: string) {
  const d = decide(b);
  assert.equal(d.kind, 'broken', label);
  if (d.kind === 'broken') {
    assert.equal(d.code, code, label);
    assert.ok(d.message.length > 0);
  }
}

test('AWS NLB header', () => {
  const b = Buffer.from(AWS_NLB_HEADER, 'hex');
  const d = decide(b);
  assert.equal(d.kind, 'header');
  if (d.kind !== 'header') return;
  assert.equal(d.length, 100);
  assert.deepEqual(d.header.source, { address: '172.31.7.113', port: 51442 });
  assert.deepEqual(d.header.destination, { address: '172.31.10.31', port: 80 });
  assert.deepEqual(d.header.tlvs.map((t) => t.type), [0x03, 0xea, 0x04]);
  assert.equal(d.header.version, 2);
  assert.equal(d.header.command, 'proxy');
  assert.equal(d.header.transport, 'tcp');
  assert.equal(d.header.tlvs[0]!.value.toString('hex'), 'e8d6892d');
});

test('any flipped CRC byte is a checksum failure', () => {
  const b = Buffer.from(AWS_NLB_HEADER, 'hex');
  const at = b.indexOf(Buffer.from('e8d6892d', 'hex'));
  assert.ok(at > 0);
  for (let i = 0; i < 4; i++) {
    const c = Buffer.from(b);
    c[at + i] = c[at + i]! ^ 0x01;
    broken(c, 'checksum', `byte ${i}`);
  }
});

test('a corrupted body byte also fails the checksum', () => {
  const b = Buffer.from(AWS_NLB_HEADER, 'hex');
  b[20] = b[20]! ^ 0xff;
  broken(b, 'checksum', 'body');
});

test('structure errors', () => {
  const ok = { family: 'ipv4', transport: 'tcp', source: '192.0.2.1', destination: '192.0.2.2', sourcePort: 1, destinationPort: 2 } as const;
  broken(v2({ ...ok, tlvs: [{ type: 0x03, value: new Uint8Array(3) }] }), 'malformed', 'crc length 3');
  broken(v2({ ...ok, tlvs: [{ type: 0x03, value: new Uint8Array(5) }] }), 'malformed', 'crc length 5');
  broken(v2({ ...ok, rawByte13: 0x11 }), 'malformed', 'version 1');
  broken(v2({ ...ok, rawByte13: 0x22 }), 'malformed', 'command 2');
  broken(v2({ ...ok, rawByte14: 0x41 }), 'malformed', 'family 4');
  broken(v2({ ...ok, rawByte14: 0x13 }), 'malformed', 'transport 3');
  broken(v2({ ...ok, lengthOverride: 8 }).subarray(0, 24), 'malformed', 'length 8 for inet');
});

test('a TLV that runs past the declared end', () => {
  const b = v2({ family: 'unspec', transport: 'unspec', tlvs: [{ type: 0x01, value: Buffer.from('h2') }] });
  b.writeUInt16BE(4, 14);
  broken(b.subarray(0, 20), 'malformed', 'value too long');
  const c = v2({ family: 'unspec', transport: 'unspec', tlvs: [{ type: 0x01, value: Buffer.from('h2') }] });
  c.writeUInt16BE(2, 14);
  broken(c.subarray(0, 18), 'malformed', 'truncated TLV header');
});

test('too long is decided at 16 bytes, naming the limit', () => {
  const b = v2({ family: 'unspec', transport: 'unspec', lengthOverride: V2_MAX - 16 + 1 });
  const d = decide(b.subarray(0, 16));
  assert.equal(d.kind, 'broken');
  if (d.kind === 'broken') {
    assert.equal(d.code, 'malformed');
    assert.match(d.message, /16384/);
  }
});

test('a header of exactly the cap is accepted', () => {
  const value = Buffer.alloc(V2_MAX - 16 - 3, 1);
  const b = v2({ family: 'unspec', transport: 'unspec', tlvs: [{ type: 0x04, value }] });
  assert.equal(b.length, V2_MAX);
  const d = decide(b);
  assert.equal(d.kind, 'header');
  if (d.kind === 'header') assert.equal(d.length, V2_MAX);
});

test('LOCAL', () => {
  const d = decide(v2({ command: 'local', family: 'unspec', transport: 'unspec' }));
  assert.equal(d.kind, 'header');
  if (d.kind !== 'header') return;
  assert.equal(d.header.command, 'local');
  assert.equal(d.header.family, 'unspec');
  assert.ok(!('source' in d.header));
  const e = decide(v2({ command: 'local', family: 'ipv4', transport: 'tcp', source: '192.0.2.1', destination: '192.0.2.2', sourcePort: 1, destinationPort: 2 }));
  assert.equal(e.kind, 'header');
  if (e.kind !== 'header') return;
  assert.equal(e.header.command, 'local');
  assert.ok(!('source' in e.header) && !('destination' in e.header));
});

test('LOCAL still reads and checks its TLVs', () => {
  const b = v2({ command: 'local', family: 'unspec', transport: 'unspec', tlvs: [{ type: 0x04, value: Buffer.alloc(3) }], crc: true });
  b[b.length - 1] = b[b.length - 1]! ^ 1;
  broken(b, 'checksum', 'local crc');
});

test('transport unspec carries no addresses', () => {
  const d = decide(v2({ family: 'ipv4', transport: 'unspec', source: '192.0.2.1', destination: '192.0.2.2', sourcePort: 1, destinationPort: 2 }));
  assert.equal(d.kind, 'header');
  if (d.kind !== 'header') return;
  assert.equal(d.header.transport, 'unspec');
  assert.ok(!('source' in d.header));
});

test('UDP over IPv4', () => {
  const d = decide(v2({ family: 'ipv4', transport: 'udp', source: '192.0.2.1', destination: '192.0.2.2', sourcePort: 1, destinationPort: 2 }));
  assert.equal(d.kind, 'header');
  if (d.kind !== 'header') return;
  assert.equal(d.header.transport, 'udp');
  assert.deepEqual(d.header.source, { address: '192.0.2.1', port: 1 });
  assert.deepEqual(d.header.destination, { address: '192.0.2.2', port: 2 });
});

test('IPv6', () => {
  const d = decide(v2({ family: 'ipv6', transport: 'tcp', source: '2001:db8::1', destination: '2001:db8::2', sourcePort: 5, destinationPort: 6 }));
  assert.equal(d.kind, 'header');
  if (d.kind !== 'header') return;
  assert.equal(d.header.family, 'ipv6');
  assert.deepEqual(d.header.source, { address: '2001:db8::1', port: 5 });
  assert.deepEqual(d.header.destination, { address: '2001:db8::2', port: 6 });
});

test('IPv4-mapped IPv6 keeps Node formatting', () => {
  const d = decide(v2({ family: 'ipv6', transport: 'tcp', source: '::ffff:192.0.2.1', destination: '::1', sourcePort: 5, destinationPort: 6 }));
  assert.equal(d.kind, 'header');
  if (d.kind === 'header') assert.deepEqual(d.header.source, { address: '::ffff:192.0.2.1', port: 5 });
});

test('Unix paths end at the first NUL', () => {
  const d = decide(v2({ family: 'unix', transport: 'tcp', sourcePath: '/run/a.sock', destinationPath: '/run/b.sock' }));
  assert.equal(d.kind, 'header');
  if (d.kind !== 'header') return;
  assert.equal(d.header.family, 'unix');
  assert.deepEqual(d.header.source, { path: '/run/a.sock' });
  assert.deepEqual(d.header.destination, { path: '/run/b.sock' });
});

test('a full 108-byte Unix path has no NUL', () => {
  const p = '/'.repeat(108);
  const d = decide(v2({ family: 'unix', transport: 'tcp', sourcePath: p, destinationPath: 'b' }));
  assert.equal(d.kind, 'header');
  if (d.kind === 'header') assert.deepEqual(d.header.source, { path: p });
});

test('prefixes wait for more', () => {
  const full = Buffer.from(AWS_NLB_HEADER, 'hex');
  for (let n = 1; n < 16; n++) assert.equal(decide(full.subarray(0, n)).kind, 'more', `${n} bytes`);
  for (const n of [16, 17, 40, 99]) assert.equal(decide(full.subarray(0, n)).kind, 'more', `${n} bytes`);
  assert.equal(decide(full.subarray(0, 100)).kind, 'header');
});

test('a wrong byte is decided as soon as it arrives', () => {
  const b = v2({ family: 'ipv4', transport: 'tcp', rawByte13: 0x11 });
  assert.equal(decide(b.subarray(0, 12)).kind, 'more');
  assert.equal(decide(b.subarray(0, 13)).kind, 'broken');
  const c = v2({ family: 'ipv4', transport: 'tcp', rawByte14: 0x41 });
  assert.equal(decide(c.subarray(0, 14)).kind, 'broken');
});

test('every prefix of an IPv6 header with TLVs waits for more', () => {
  const full = v2({
    family: 'ipv6',
    transport: 'tcp',
    source: '2001:db8::1',
    destination: '2001:db8::2',
    sourcePort: 5,
    destinationPort: 6,
    tlvs: [
      { type: 0x01, value: Buffer.from('h2') },
      { type: 0x20, value: ssl({ flags: 0x01, verify: 0, sub: [{ type: 0x21, value: Buffer.from('TLSv1.3') }] }) },
    ],
    crc: true,
  });
  for (let n = 0; n < full.length; n++) assert.equal(decide(full.subarray(0, n)).kind, 'more', `${n} bytes`);
  const d = decide(full);
  assert.equal(d.kind, 'header');
  if (d.kind === 'header') assert.equal(d.length, full.length);
});

test('a structure error wins over a CRC32C mismatch, before or after the CRC32C TLV', () => {
  const ok = { family: 'ipv4', transport: 'tcp', source: '192.0.2.1', destination: '192.0.2.2', sourcePort: 1, destinationPort: 2 } as const;
  const crc = { type: 0x03, value: new Uint8Array(4) };
  const noop = { type: 0x04, value: new Uint8Array(2) };
  for (const [name, tlvs] of [['CRC32C first', [crc, noop]], ['CRC32C last', [noop, crc]]] as const) {
    const b = v2({ ...ok, tlvs: [...tlvs], crc: true });
    const field = b.indexOf(Buffer.from([0x03, 0x00, 0x04]), 28) + 3;
    b[field] = b[field]! ^ 1;
    broken(b, 'checksum', `${name}, wrong CRC32C only`);
    // the NOOP's length, now past the end of the header
    b.writeUInt16BE(0x40, b.indexOf(Buffer.from([0x04, 0x00, 0x02]), 28) + 1);
    broken(b, 'malformed', `${name}, and a TLV that runs past the end`);
  }
  broken(v2({ ...ok, tlvs: [crc] }), 'checksum', 'a zero CRC32C');
  broken(v2({ ...ok, tlvs: [crc, { type: 0x03, value: new Uint8Array(5) }] }), 'malformed', 'a zero CRC32C, then one of 5 bytes');
});

test('a corrupted signature is not a header', () => {
  const b = Buffer.from(AWS_NLB_HEADER, 'hex');
  b[5] = 0x00;
  assert.equal(decide(b).kind, 'none');
});

test('trailing application bytes do not change the length', () => {
  const h = v2({ family: 'ipv4', transport: 'tcp', source: '192.0.2.1', destination: '192.0.2.2', sourcePort: 1, destinationPort: 2 });
  const d = decide(Buffer.concat([h, Buffer.from('GET / HTTP/1.1\r\n')]));
  assert.equal(d.kind, 'header');
  if (d.kind === 'header') assert.equal(d.length, h.length);
});

test('a header without TLVs gets its own empty list even when the next bytes look like a TLV', () => {
  const address = { family: 'ipv4', transport: 'tcp', source: '192.0.2.1', destination: '192.0.2.2' } as const;
  for (const header of [v2(address), v2({ ...address, command: 'local' }), v2({})]) {
    const a = decide(header);
    const b = decide(Buffer.concat([header, Buffer.from([0x01, 0, 2, 0x68, 0x32])]));
    assert.equal(a.kind, 'header');
    assert.deepEqual(b, a);
    if (a.kind !== 'header' || b.kind !== 'header') continue;
    assert.deepEqual(a.header.tlvs, []);
    assert.notEqual(a.header.tlvs, b.header.tlvs);
    assert.ok(!('alpn' in b.header));
  }
});

test('TLV values view one copy of the TLVs, which holds nothing of the input around them', () => {
  const h = Buffer.from(AWS_NLB_HEADER, 'hex');
  const input = Buffer.concat([h, Buffer.from('GET / HTTP/1.1\r\n')]);
  const d = decide(input);
  assert.equal(d.kind, 'header');
  if (d.kind !== 'header') return;
  const { tlvs } = d.header;
  const before = tlvs.map((tlv) => Buffer.from(tlv.value));
  input.fill(0);
  assert.deepEqual(
    tlvs.map((tlv) => tlv.value),
    before,
  );
  // every value's memory is exactly the TLVs as sent, after the 12-byte IPv4 address block
  const copy = tlvs[0]!.value.buffer;
  assert.equal(copy.byteLength, h.length - 16 - 12);
  assert.deepEqual(Buffer.from(copy), h.subarray(16 + 12));
  for (const tlv of tlvs) assert.equal(tlv.value.buffer, copy);
});

test(`a header of ${TLV_MAX} TLVs is read, and one with more is malformed, naming the limit`, () => {
  const tlvs = (n: number) => Array.from({ length: n }, (_, i) => ({ type: 0xe1, value: Buffer.from([i]) }));
  const ok = { family: 'ipv4', transport: 'tcp', source: '192.0.2.1', destination: '192.0.2.2', sourcePort: 1, destinationPort: 2 } as const;
  const d = decide(v2({ ...ok, tlvs: tlvs(TLV_MAX) }));
  assert.equal(d.kind, 'header');
  if (d.kind === 'header') assert.deepEqual(d.header.tlvs.map((tlv) => tlv.value[0]), Array.from({ length: TLV_MAX }, (_, i) => i));
  for (const b of [v2({ ...ok, tlvs: tlvs(TLV_MAX + 1) }), v2({ tlvs: Array.from({ length: Math.floor((V2_MAX - 16) / 3) }, () => ({ type: 0x04, value: new Uint8Array(0) })) })]) {
    const over = decide(b);
    assert.equal(over.kind, 'broken');
    if (over.kind !== 'broken') continue;
    assert.equal(over.code, 'malformed');
    assert.equal(over.message, `The PROXY v2 header has more than its limit of ${TLV_MAX} TLVs.`);
  }
});

test('works on a Uint8Array that is a slice of a larger buffer', () => {
  const h = Buffer.from(AWS_NLB_HEADER, 'hex');
  const big = Buffer.concat([Buffer.from('junk'), h, Buffer.from('tail')]);
  const d = decide(new Uint8Array(big.buffer, big.byteOffset + 4, h.length + 4));
  assert.equal(d.kind, 'header');
  if (d.kind === 'header') assert.equal(d.length, 100);
});

test('LOCAL is accepted even when its family block does not fit', () => {
  for (const [byte14, length] of [[0x11, 0], [0x21, 4]] as const) {
    const b = v2({ command: 'local', family: 'unspec', transport: 'unspec', rawByte14: byte14, lengthOverride: length });
    const full = Buffer.concat([b, Buffer.alloc(length)]);
    const d = decide(Buffer.concat([full, Buffer.from('GET')]));
    assert.equal(d.kind, 'header', `0x${byte14.toString(16)}`);
    if (d.kind !== 'header') continue;
    assert.equal(d.header.command, 'local');
    assert.equal(d.length, 16 + length);
    assert.ok(!('source' in d.header) && !('destination' in d.header));
    assert.deepEqual(d.header.tlvs, []);
  }
});

test('PROXY still needs its address block to fit', () => {
  broken(v2({ family: 'unspec', transport: 'unspec', rawByte14: 0x11, lengthOverride: 0 }), 'malformed', 'proxy inet length 0');
});

test('every CRC32C TLV is checked, and one that mismatches closes the header as checksum, as HAProxy does', () => {
  for (const [name, hex, verdict] of HAPROXY_CRC_VERDICTS) {
    const d = decide(Buffer.from(hex, 'hex'));
    if (verdict === 'checksum') {
      broken(Buffer.from(hex, 'hex'), 'checksum', name);
      continue;
    }
    assert.equal(d.kind, 'header', name);
    if (d.kind === 'header') assert.equal(d.header.tlvs.filter((t) => t.type === 0x03).length, name.startsWith('two') ? 2 : 3, name);
  }
});

test('CRC32C TLVs anywhere in the list are each checked', () => {
  const ok = { family: 'ipv6', transport: 'tcp', source: '2001:db8::1', destination: '2001:db8::2', sourcePort: 1, destinationPort: 2 } as const;
  const crc = { type: 0x03, value: new Uint8Array(4) };
  const b = v2({ ...ok, tlvs: [{ type: 0x01, value: Buffer.from('h2') }, crc, { type: 0x05, value: Buffer.alloc(9, 1) }, crc], crc: true });
  assert.equal(decide(b).kind, 'header');
  const fields = [16 + 36 + 5 + 3, b.length - 4];
  for (const at of [...fields, 20, b.length - 8]) {
    const c = Buffer.from(b);
    c[at] = c[at]! ^ 0x10;
    broken(c, 'checksum', `byte ${at}`);
  }
});

test('a header of nothing but CRC32C TLVs, as many as allowed, is checked in full', () => {
  const b = v2({ tlvs: Array.from({ length: TLV_MAX }, () => ({ type: 0x03, value: new Uint8Array(4) })), crc: true });
  const d = decide(b);
  assert.equal(d.kind, 'header');
  if (d.kind === 'header') assert.equal(d.header.tlvs.length, TLV_MAX);
  b[16 + 3] = b[16 + 3]! ^ 1;
  broken(b, 'checksum', 'the first field');
});
