import { crc32c } from '../src/crc32c';

export const AWS_NLB_HEADER =
  '0d0a0d0a000d0a515549540a21110054ac1f0771ac1f0a1fc8f20050030004e8d6892dea001701767063652d3038643262663135666163353030316339040024000000000000000000000000000000000000000000000000000000000000000000000000';

// Headers with several CRC32C TLVs, from 192.0.2.<n> to 10.0.0.1:8080, and what an HAProxy 3.4.9 `accept-proxy`
// listener did with each. It zeroes each CRC32C field in turn and checks the header as it then stands, with the earlier
// fields still zeroed, and closes the connection at the first mismatch.
export const HAPROXY_CRC_VERDICTS: [string, string, 'header' | 'checksum'][] = [
  ['two, each over the header with it and every earlier one zeroed', '0d0a0d0a000d0a515549540a21110022c00002020a00000110001f90030004df1bb73d04000155030004ecbaa1eb04000156', 'header'],
  ['two, both over the header with every CRC32C field zeroed', '0d0a0d0a000d0a515549540a21110022c00002030a00000110001f90030004941dc16604000155030004941dc16604000156', 'checksum'],
  ['two, the first right over the second as sent, the second wrong', '0d0a0d0a000d0a515549540a21110022c00002040a00000110001f900300049592349204000155030004deadbeef04000156', 'checksum'],
  ['two, the first wrong, the second right', '0d0a0d0a000d0a515549540a21110022c00002050a00000110001f90030004deadbeef040001550300048222f4b904000156', 'checksum'],
  ['three, each over the header with it and every earlier one zeroed', '0d0a0d0a000d0a515549540a2111002dc00002060a00000110001f9003000498e6cdc704000155030004cfd85bf804000156030004964e246004000157', 'header'],
];

const SIGNATURE = Buffer.from('0d0a0d0a000d0a515549540a', 'hex');
const UNIX_PATH = 108;

type RawTlv = { type: number; value: Uint8Array };

export function v1(
  line: { family: 'TCP4' | 'TCP6'; source: string; destination: string; sourcePort: number; destinationPort: number } | 'UNKNOWN',
): Buffer {
  if (line === 'UNKNOWN') return Buffer.from('PROXY UNKNOWN\r\n', 'latin1');
  return Buffer.from(
    `PROXY ${line.family} ${line.source} ${line.destination} ${line.sourcePort} ${line.destinationPort}\r\n`,
    'latin1',
  );
}

const DECIMAL = /^(?:0|[1-9][0-9]{0,2})$/;
const HEX_GROUP = /^[0-9a-fA-F]{1,4}$/;

function ipv4(text: string): Buffer {
  const parts = text.split('.');
  if (parts.length !== 4 || parts.some((p) => !DECIMAL.test(p) || Number(p) > 255)) throw new Error(`bad IPv4 ${text}`);
  return Buffer.from(parts.map(Number));
}

function ipv6(text: string): Buffer {
  const bad = () => new Error(`bad IPv6 ${text}`);
  // a bare IPv4 address has no colon
  if (!text.includes(':')) throw bad();
  let t = text;
  const tail = t.lastIndexOf(':') + 1;
  if (t.slice(tail).includes('.')) {
    const b = ipv4(t.slice(tail));
    t = `${t.slice(0, tail)}${b.readUInt16BE(0).toString(16)}:${b.readUInt16BE(2).toString(16)}`;
  }
  const halves = t.split('::');
  if (halves.length > 2) throw bad();
  const groups = (s: string) => (s === '' ? [] : s.split(':'));
  const head = groups(halves[0]!);
  const rest = halves.length === 2 ? groups(halves[1]!) : [];
  // `::` stands for at least one group
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (halves.length === 2 && fill < 1) throw bad();
  const all = [...head, ...Array<string>(fill).fill('0'), ...rest];
  // parseInt would read '12zz' as 0x12
  if (all.length !== 8 || !all.every((g) => HEX_GROUP.test(g))) throw bad();
  const out = Buffer.alloc(16);
  all.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16), i * 2));
  return out;
}

function port(n = 0): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}

function path(p = ''): Buffer {
  if (Buffer.byteLength(p) > UNIX_PATH) throw new Error(`Unix path over ${UNIX_PATH} bytes: ${p}`);
  const b = Buffer.alloc(UNIX_PATH);
  b.write(p);
  return b;
}

function tlv(t: RawTlv): Buffer {
  const head = Buffer.alloc(3);
  head[0] = t.type;
  head.writeUInt16BE(t.value.length, 1);
  return Buffer.concat([head, t.value]);
}

const FAMILY = { unspec: 0, ipv4: 1, ipv6: 2, unix: 3 } as const;
const TRANSPORT = { unspec: 0, tcp: 1, udp: 2 } as const;

export function v2(opts: {
  command?: 'proxy' | 'local';
  family?: 'ipv4' | 'ipv6' | 'unix' | 'unspec';
  transport?: 'tcp' | 'udp' | 'unspec';
  source?: string;
  destination?: string;
  sourcePort?: number;
  destinationPort?: number;
  sourcePath?: string;
  destinationPath?: string;
  tlvs?: RawTlv[];
  /**
   * Fills every type 0x03 TLV in `tlvs` with a CRC32C, or appends one if there is none. Each is filled as HAProxy checks
   * it: the CRC of the header with it and every earlier one zeroed.
   */
  crc?: boolean;
  rawByte13?: number;
  rawByte14?: number;
  lengthOverride?: number;
}): Buffer {
  const family = opts.family ?? 'unspec';
  const transport = opts.transport ?? 'unspec';
  let addresses = Buffer.alloc(0);
  if (family === 'ipv4') {
    addresses = Buffer.concat([ipv4(opts.source ?? '0.0.0.0'), ipv4(opts.destination ?? '0.0.0.0'), port(opts.sourcePort), port(opts.destinationPort)]);
  } else if (family === 'ipv6') {
    addresses = Buffer.concat([ipv6(opts.source ?? '::'), ipv6(opts.destination ?? '::'), port(opts.sourcePort), port(opts.destinationPort)]);
  } else if (family === 'unix') {
    addresses = Buffer.concat([path(opts.sourcePath), path(opts.destinationPath)]);
  }

  const tlvs = [...(opts.tlvs ?? [])];
  if (opts.crc && !tlvs.some((t) => t.type === 0x03)) tlvs.push({ type: 0x03, value: new Uint8Array(4) });
  const tail = Buffer.concat(tlvs.map(tlv));

  const head = Buffer.alloc(4);
  head[0] = opts.rawByte13 ?? 0x20 | (opts.command === 'local' ? 0 : 1);
  head[1] = opts.rawByte14 ?? (FAMILY[family] << 4) | TRANSPORT[transport];
  head.writeUInt16BE(opts.lengthOverride ?? addresses.length + tail.length, 2);

  const out = Buffer.concat([SIGNATURE, head, addresses, tail]);
  if (opts.crc) {
    const fields: number[] = [];
    let at = 16 + addresses.length;
    for (const t of tlvs) {
      if (t.type === 0x03) fields.push(at + 3);
      at += 3 + t.value.length;
    }
    for (const field of fields) out.fill(0, field, field + 4);
    // the last first, since the earlier ones are summed over it
    for (let i = fields.length - 1; i >= 0; i--) {
      const sum = Buffer.from(out);
      for (const earlier of fields.slice(0, i)) sum.fill(0, earlier, earlier + 4);
      out.writeUInt32BE(crc32c(sum), fields[i]!);
    }
  }
  return out;
}

export function ssl(opts: { flags: number; verify: number; sub?: RawTlv[] }): Uint8Array {
  const head = Buffer.alloc(5);
  head[0] = opts.flags;
  head.writeUInt32BE(opts.verify, 1);
  return Buffer.concat([head, ...(opts.sub ?? []).map(tlv)]);
}
