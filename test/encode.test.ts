import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32c } from '../src/crc32c';
import { AWS_NLB_HEADER, HAPROXY_CRC_VERDICTS, ssl, v1, v2 } from './encode';

const SIG = Buffer.from('0d0a0d0a000d0a515549540a', 'hex');

test('v1 writes the text line', () => {
  const b = v1({ family: 'TCP4', source: '192.0.2.1', destination: '198.51.100.2', sourcePort: 56324, destinationPort: 443 });
  assert.equal(b.toString('latin1'), 'PROXY TCP4 192.0.2.1 198.51.100.2 56324 443\r\n');
  assert.equal(v1('UNKNOWN').toString('latin1'), 'PROXY UNKNOWN\r\n');
});

test('v2 IPv4 header layout', () => {
  const b = v2({ family: 'ipv4', transport: 'tcp', source: '172.31.7.113', destination: '172.31.10.31', sourcePort: 51442, destinationPort: 80 });
  assert.deepEqual(b.subarray(0, 12), SIG);
  assert.deepEqual(b.subarray(12, 16), Buffer.from([0x21, 0x11, 0x00, 0x0c]));
  assert.equal(b.toString('hex', 16), 'ac1f0771ac1f0a1fc8f20050');
});

test('v2 IPv6, unix, local and unspec', () => {
  const six = v2({ family: 'ipv6', transport: 'udp', source: '2001:db8::1', destination: '::ffff:1.2.3.4', sourcePort: 1, destinationPort: 2 });
  assert.deepEqual(six.subarray(12, 16), Buffer.from([0x21, 0x22, 0x00, 0x24]));
  assert.equal(six.toString('hex', 16, 32), '20010db8000000000000000000000001');
  assert.equal(six.toString('hex', 32, 48), '00000000000000000000ffff01020304');
  const un = v2({ family: 'unix', transport: 'tcp', sourcePath: '/a', destinationPath: '/b' });
  assert.deepEqual(un.subarray(12, 16), Buffer.from([0x21, 0x31, 0x00, 0xd8]));
  assert.equal(un.subarray(16, 19).toString('latin1'), '/a\0');
  assert.equal(un.subarray(124, 126).toString('latin1'), '/b');
  const local = v2({ command: 'local' });
  assert.deepEqual(local, Buffer.concat([SIG, Buffer.from([0x20, 0x00, 0x00, 0x00])]));
});

test('v2 malformed-case overrides and TLVs', () => {
  const b = v2({ rawByte13: 0x31, rawByte14: 0x99, lengthOverride: 7, tlvs: [{ type: 0x04, value: Uint8Array.of(1, 2) }] });
  assert.deepEqual(b.subarray(12, 16), Buffer.from([0x31, 0x99, 0x00, 0x07]));
  assert.equal(b.toString('hex', 16), '0400020102');
});

test('crc appends a correct checksum TLV when there is no placeholder', () => {
  const b = v2({ crc: true });
  assert.equal(b.length, 16 + 7);
  assert.deepEqual(b.subarray(12, 16), Buffer.from([0x21, 0x00, 0x00, 0x07]));
  assert.deepEqual(b.subarray(16, 19), Buffer.from([0x03, 0x00, 0x04]));
  const stored = b.readUInt32BE(19);
  b.fill(0, 19, 23);
  assert.equal(crc32c(b), stored);
});

test('crc: true reproduces the AWS NLB capture', () => {
  const b = v2({
    family: 'ipv4',
    transport: 'tcp',
    source: '172.31.7.113',
    destination: '172.31.10.31',
    sourcePort: 51442,
    destinationPort: 80,
    crc: true,
    tlvs: [
      { type: 0x03, value: new Uint8Array(4) },
      { type: 0xea, value: Buffer.concat([Buffer.from([0x01]), Buffer.from('vpce-08d2bf15fac5001c9')]) },
      { type: 0x04, value: new Uint8Array(36) },
    ],
  });
  assert.equal(b.toString('hex'), AWS_NLB_HEADER);
});

test('ssl builds the client, verify and sub-TLV bytes', () => {
  const s = ssl({ flags: 0x01, verify: 0x01020304, sub: [{ type: 0x21, value: Buffer.from('TLSv1.3') }] });
  assert.equal(Buffer.from(s).toString('hex'), '0101020304' + '210007' + Buffer.from('TLSv1.3').toString('hex'));
  assert.equal(Buffer.from(ssl({ flags: 0, verify: 0 })).toString('hex'), '0000000000');
});

test('v2 refuses a Unix path over 108 bytes instead of cutting it', () => {
  const unix = (sourcePath: string) => v2({ family: 'unix', transport: 'tcp', sourcePath });
  assert.equal(unix('/'.repeat(108)).subarray(16, 124).toString('latin1'), '/'.repeat(108));
  assert.throws(() => unix('/'.repeat(109)), /over 108 bytes/);
  // counted in UTF-8 bytes, the way the parser reads a path
  assert.equal(unix('é'.repeat(54)).subarray(16, 124).toString('utf8'), 'é'.repeat(54));
  assert.throws(() => unix(`/${'é'.repeat(54)}`), /over 108 bytes/);
});

test('v2 refuses addresses that are not IPv4 or IPv6 text', () => {
  const six = (source: string) => v2({ family: 'ipv6', transport: 'tcp', source });
  const four = (source: string) => v2({ family: 'ipv4', transport: 'tcp', source });
  for (const junk of ['2001:db8::zz', '12zz::1', '::12345', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '1::2::3', ':1::', '1:2:3:4::5:6:7:8', '1.2.3.4', '::1.2.3', '::1.2.3.256', '']) {
    assert.throws(() => six(junk), /bad IPv[46]/, JSON.stringify(junk));
  }
  for (const junk of ['1..2.3', '1.2.3.', '256.0.0.1', '01.2.3.4', ' 1.2.3.4', '0x1.2.3.4', '1e2.0.0.1', '::1']) {
    assert.throws(() => four(junk), /bad IPv4/, JSON.stringify(junk));
  }
  const at = (b: Buffer) => b.toString('hex', 16, 32);
  assert.equal(at(six('::')), '0'.repeat(32));
  assert.equal(at(six('1:2:3:4:5:6:7:8')), '00010002000300040005000600070008');
  assert.equal(at(six('1:2:3:4:5:6:7::')), '00010002000300040005000600070000');
  assert.equal(at(six('::FFFF:203.0.113.7')), '00000000000000000000ffffcb007107');
  assert.equal(four('203.0.113.7').toString('hex', 16, 20), 'cb007107');
});

test('crc fills a placeholder in the middle of the TLV list and leaves the TLVs around it as they are', () => {
  const b = v2({
    command: 'local',
    tlvs: [
      { type: 0x01, value: Buffer.from('h2') },
      { type: 0x03, value: new Uint8Array(4) },
      { type: 0x04, value: Buffer.from([7, 7, 7]) },
    ],
    crc: true,
  });
  assert.equal(b.length, 16 + 5 + 7 + 6);
  assert.equal(b.toString('hex', 16, 24), '0100026832030004');
  assert.equal(b.toString('hex', 28), '040003070707');
  const stored = b.readUInt32BE(24);
  const zeroed = Buffer.from(b);
  zeroed.fill(0, 24, 28);
  assert.equal(crc32c(zeroed), stored);
  assert.notEqual(stored, 0);
});

test('crc fills several placeholders the way HAProxy checks them, reproducing the headers it accepted', () => {
  const crc = { type: 0x03, value: new Uint8Array(4) };
  const noop = (n: number) => ({ type: 0x04, value: Uint8Array.of(n) });
  const accepted = HAPROXY_CRC_VERDICTS.filter(([, , verdict]) => verdict === 'header').map(([, hex]) => hex);
  const built = ([[2, '192.0.2.2'], [3, '192.0.2.6']] as const).map(([count, source]) =>
    v2({
      family: 'ipv4',
      transport: 'tcp',
      source,
      destination: '10.0.0.1',
      sourcePort: 4096,
      destinationPort: 8080,
      tlvs: Array.from({ length: count }, (_, i) => [crc, noop(0x55 + i)]).flat(),
      crc: true,
    }).toString('hex'),
  );
  assert.deepEqual(built, accepted);
});
