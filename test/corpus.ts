import { AWS_NLB_HEADER, HAPROXY_CRC_VERDICTS, ssl, v1, v2 } from './encode';
import { request, V1_HEADER, V2_HEADER, VISITOR } from './helpers';

// HAProxy 3.4's TCP health checks with send-proxy, send-proxy-v2, and send-proxy-v2 with proxy-v2-options (CRC32C and an
// empty SSL TLV), captured by scripts/verify-proxies.sh. Each sends its header and resets the connection at once.
export const HAPROXY_CHECKS: readonly Buffer[] = [
  Buffer.from('PROXY TCP4 10.231.40.21 10.231.40.10 44926 7001\r\n', 'latin1'),
  Buffer.from('0d0a0d0a000d0a515549540a20000000', 'hex'),
  Buffer.from('0d0a0d0a000d0a515549540a2000000f030004889da1df2000050000000000', 'hex'),
];

export const VALID: readonly Buffer[] = [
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

export const MALFORMED_V1: Readonly<Record<string, string>> = {
  'unknown with suffix': 'PROXY UNKNOWNX\r\n',
  'unknown protocol': 'PROXY GARBAGE\r\n',
  'bare LF': 'PROXY TCP4 192.0.2.1 198.51.100.2 1 2\n',
  'CR then X': 'PROXY TCP4 192.0.2.1 198.51.100.2 1 2\rX',
  'double space': 'PROXY TCP4  192.0.2.1 198.51.100.2 1 2\r\n',
  'leading zero address': 'PROXY TCP4 01.2.3.4 198.51.100.2 1 2\r\n',
  'leading zero port': 'PROXY TCP4 192.0.2.1 198.51.100.2 0443 2\r\n',
  'port too large': 'PROXY TCP4 192.0.2.1 198.51.100.2 65536 2\r\n',
  'six digit port': 'PROXY TCP4 192.0.2.1 198.51.100.2 100000 2\r\n',
  'empty port': 'PROXY TCP4 192.0.2.1 198.51.100.2  2\r\n',
  zone: 'PROXY TCP6 fe80::1%eth0 ::1 1 2\r\n',
  'trailing space': 'PROXY TCP4 192.0.2.1 198.51.100.2 1 2 \r\n',
  'too few fields': 'PROXY TCP4 192.0.2.1 198.51.100.2 1\r\n',
  'too many fields': 'PROXY TCP4 192.0.2.1 198.51.100.2 1 2 3\r\n',
  'lowercase protocol': 'PROXY tcp4 192.0.2.1 198.51.100.2 1 2\r\n',
  'no CRLF in 108 bytes': 'PROXY UNKNOWN ' + 'x'.repeat(94),
  'CRLF past 107': 'PROXY UNKNOWN ' + 'x'.repeat(92) + '\r\n',
  'non-ASCII in address': 'PROXY TCP4 192.0.2.\xb9 198.51.100.2 1 2\r\n',
  'tab after PROXY': 'PROXY\tTCP4 192.0.2.1 198.51.100.2 1 2\r\n',
  'no space after PROXY': 'PROXYTCP4 192.0.2.1 198.51.100.2 1 2\r\n',
  'two spaces after PROXY': 'PROXY  TCP4 192.0.2.1 198.51.100.2 1 2\r\n',
};

const INET = { family: 'ipv4', transport: 'tcp', source: '192.0.2.1', destination: '192.0.2.2', sourcePort: 1, destinationPort: 2 } as const;

/** A header with an ALPN TLV, with `length` written into the header's length field, too short for the TLV, and cut there. */
function overrun(length: number): Buffer {
  const header = v2({ family: 'unspec', transport: 'unspec', tlvs: [{ type: 0x01, value: Buffer.from('h2') }] });
  header.writeUInt16BE(length, 14);
  return header.subarray(0, 16 + length);
}

/** The v2 headers with a TLV that runs past the declared end. */
export const TLV_OVERRUNS: Readonly<Record<string, Buffer>> = {
  'value too long': overrun(4),
  'truncated TLV header': overrun(2),
};

export const MALFORMED_V2: Readonly<Record<string, Buffer>> = {
  'crc length 3': v2({ ...INET, tlvs: [{ type: 0x03, value: new Uint8Array(3) }] }),
  'crc length 5': v2({ ...INET, tlvs: [{ type: 0x03, value: new Uint8Array(5) }] }),
  'version 1': v2({ ...INET, rawByte13: 0x11 }),
  'command 2': v2({ ...INET, rawByte13: 0x22 }),
  'family 4': v2({ ...INET, rawByte14: 0x41 }),
  'transport 3': v2({ ...INET, rawByte14: 0x13 }),
  'length 8 for inet': v2({ ...INET, lengthOverride: 8 }).subarray(0, 24),
  ...TLV_OVERRUNS,
};

export function badCrc(): Buffer {
  const header = v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', source: VISITOR.address, destination: '198.51.100.9', sourcePort: VISITOR.port, destinationPort: 443, crc: true });
  header[16]! ^= 1;
  return header;
}

const latin1 = (text: string) => Buffer.from(text, 'latin1');

const INPUTS: [string, Buffer][] = [
  ['V1_HEADER', V1_HEADER],
  ['V2_HEADER', V2_HEADER],
  ['AWS_NLB_HEADER', Buffer.from(AWS_NLB_HEADER, 'hex')],
  ...VALID.map((bytes, i): [string, Buffer] => [`VALID[${i}]`, bytes]),
  ...HAPROXY_CHECKS.map((bytes, i): [string, Buffer] => [`HAPROXY_CHECKS[${i}]`, bytes]),
  ...HAPROXY_CRC_VERDICTS.map(([name, hex]): [string, Buffer] => [`HAPROXY_CRC_VERDICTS: ${name}`, Buffer.from(hex, 'hex')]),
  ['nginx, TCP6 with an IPv4 destination', latin1('PROXY TCP6 fd6e:7a5c:1b2d:40::100 10.231.40.22 51082 8019\r\n')],
  ['nginx, TCP4 with an IPv6 destination', latin1('PROXY TCP4 10.231.40.100 fd6e:7a5c:1b2d:40::22 48626 8024\r\n')],
  ...Object.entries(MALFORMED_V1).map(([name, line]): [string, Buffer] => [`MALFORMED_V1: ${name}`, latin1(line)]),
  ...Object.entries(MALFORMED_V2).map(([name, bytes]): [string, Buffer] => [`MALFORMED_V2: ${name}`, bytes]),
  ['a v1 line without ports', latin1('PROXY TCP4 203.0.113.7\r\n')],
  ['a v2 header of version 3', v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', rawByte13: 0x31 })],
  ['a v1 line with a tab after PROXY', latin1('PROXY\tTCP4 203.0.113.7 198.51.100.9 51234 443\r\n')],
  ['an unknown v1 protocol', latin1('PROXY GARBAGE\r\n')],
  ['badCrc()', badCrc()],
  ['request()', request()],
  ['a TLS record header', Buffer.from('1603010005', 'hex')],
];

// each input once, under its first name
const unique = new Map<string, { name: string; bytes: Buffer }>();
for (const [name, bytes] of INPUTS) {
  const key = bytes.toString('hex');
  if (!unique.has(key)) unique.set(key, { name, bytes });
}

/**
 * Every fixed input the suite has, named: the lists above, V1_HEADER, V2_HEADER, AWS_NLB_HEADER, each
 * HAPROXY_CRC_VERDICTS header, the two nginx captures in parse-v1.test.ts, the broken inputs of attach-table.test.ts,
 * request() from helpers.ts and the bytes 16 03 01 00 05.
 */
export const CORPUS: readonly { name: string; bytes: Buffer }[] = [...unique.values()];
