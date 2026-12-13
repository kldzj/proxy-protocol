import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, signatureMatched, V1_MAX } from '../src/parse';
import { v1 } from './encode';

const text = (s: string) => Buffer.from(s, 'latin1');
const line = (s: string) => decide(text(s));

function malformed(s: string, label = s) {
  const d = line(s);
  assert.equal(d.kind, 'broken', label);
  if (d.kind === 'broken') {
    assert.equal(d.code, 'malformed', label);
    assert.ok(d.message.length > 0);
  }
}

test('a TCP4 line is a header and trailing bytes are left alone', () => {
  const l = v1({ family: 'TCP4', source: '192.0.2.1', destination: '198.51.100.2', sourcePort: 56324, destinationPort: 443 });
  const d = decide(Buffer.concat([l, text('GET')]));
  assert.equal(d.kind, 'header');
  if (d.kind !== 'header') return;
  assert.equal(d.length, l.length);
  assert.deepEqual(d.header, {
    version: 1,
    command: 'proxy',
    family: 'ipv4',
    transport: 'tcp',
    source: { address: '192.0.2.1', port: 56324 },
    destination: { address: '198.51.100.2', port: 443 },
    tlvs: [],
  });
});

test('TCP6 addresses are normalised like Node writes them', () => {
  const a = line('PROXY TCP6 2001:0db8:0000:0000:0000:0000:0000:0001 2001:db8::2 1 2\r\n');
  assert.equal(a.kind, 'header');
  if (a.kind === 'header') {
    assert.deepEqual(a.header.source, { address: '2001:db8::1', port: 1 });
    assert.equal(a.header.family, 'ipv6');
  }
  const b = line('PROXY TCP6 ::ffff:192.0.2.1 ::1 1 2\r\n');
  assert.equal(b.kind, 'header');
  if (b.kind === 'header') {
    assert.deepEqual(b.header.source, { address: '::ffff:192.0.2.1', port: 1 });
    assert.equal(b.header.family, 'ipv6');
  }
});

test('a TCP6 line may carry a plain IPv4 address in either field, which keeps its family, as nginx sends behind another proxy', () => {
  // captured from nginx 1.31.11 (v1, set_real_ip_from behind HAProxy, IPv6 visitor): its own address is IPv4
  const captured = line('PROXY TCP6 fd6e:7a5c:1b2d:40::100 10.231.40.22 51082 8019\r\n');
  assert.equal(captured.kind, 'header');
  if (captured.kind === 'header') {
    assert.deepEqual(captured.header, {
      version: 1,
      command: 'proxy',
      family: 'ipv6',
      transport: 'tcp',
      source: { address: 'fd6e:7a5c:1b2d:40::100', port: 51082 },
      destination: { address: '10.231.40.22', port: 8019 },
      tlvs: [],
    });
  }
  const mirrored = line('PROXY TCP6 10.231.40.22 fd6e:7a5c:1b2d:40::100 8019 51082\r\n');
  assert.equal(mirrored.kind, 'header');
  if (mirrored.kind === 'header') {
    assert.equal(mirrored.header.family, 'ipv6');
    assert.deepEqual(mirrored.header.source, { address: '10.231.40.22', port: 8019 });
    assert.deepEqual(mirrored.header.destination, { address: 'fd6e:7a5c:1b2d:40::100', port: 51082 });
  }
  for (const bad of ['01.2.3.4', '1.2.3', '256.1.1.1', '1.2.3.4%eth0']) malformed(`PROXY TCP6 ::1 ${bad} 1 2\r\n`, `TCP6 with ${bad}`);
});

test('a TCP4 line may carry an IPv6 address in either field, which keeps its family, as nginx sends behind another proxy', () => {
  // captured from nginx 1.31.11 (v1, set_real_ip_from behind HAProxy over IPv6, IPv4 visitor): its own address is IPv6
  const captured = line('PROXY TCP4 10.231.40.100 fd6e:7a5c:1b2d:40::22 48626 8024\r\n');
  assert.equal(captured.kind, 'header');
  if (captured.kind === 'header') {
    assert.deepEqual(captured.header, {
      version: 1,
      command: 'proxy',
      family: 'ipv4',
      transport: 'tcp',
      source: { address: '10.231.40.100', port: 48626 },
      destination: { address: 'fd6e:7a5c:1b2d:40::22', port: 8024 },
      tlvs: [],
    });
  }
  const mirrored = line('PROXY TCP4 fd6e:7a5c:1b2d:0040:0::22 10.231.40.100 8024 48626\r\n');
  assert.equal(mirrored.kind, 'header');
  if (mirrored.kind === 'header') {
    assert.equal(mirrored.header.family, 'ipv4');
    assert.deepEqual(mirrored.header.source, { address: 'fd6e:7a5c:1b2d:40::22', port: 8024 });
    assert.deepEqual(mirrored.header.destination, { address: '10.231.40.100', port: 48626 });
  }
  for (const bad of ['fe80::1%eth0', '1::2::3', '12345::1']) malformed(`PROXY TCP4 192.0.2.1 ${bad} 1 2\r\n`, `TCP4 with ${bad}`);
});

test('both addresses of a v1 line may be in the other family, each keeping its own under the declared family', () => {
  const tcp6 = line('PROXY TCP6 192.0.2.1 198.51.100.2 56324 443\r\n');
  assert.equal(tcp6.kind, 'header');
  if (tcp6.kind === 'header') {
    assert.deepEqual(tcp6.header, {
      version: 1,
      command: 'proxy',
      family: 'ipv6',
      transport: 'tcp',
      source: { address: '192.0.2.1', port: 56324 },
      destination: { address: '198.51.100.2', port: 443 },
      tlvs: [],
    });
  }
  const tcp4 = line('PROXY TCP4 2001:db8::1 2001:db8::2 56324 443\r\n');
  assert.equal(tcp4.kind, 'header');
  if (tcp4.kind === 'header') {
    assert.deepEqual(tcp4.header, {
      version: 1,
      command: 'proxy',
      family: 'ipv4',
      transport: 'tcp',
      source: { address: '2001:db8::1', port: 56324 },
      destination: { address: '2001:db8::2', port: 443 },
      tlvs: [],
    });
  }
});

test('the longest lines are headers', () => {
  const full = 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff';
  const l6 = `PROXY TCP6 ${full} ${full} 65535 65535\r\n`;
  assert.equal(l6.length, 104);
  assert.equal(line(l6).kind, 'header');
  const unknown = 'PROXY UNKNOWN ' + 'x'.repeat(V1_MAX - 16) + '\r\n';
  assert.equal(unknown.length, V1_MAX);
  assert.equal(line(unknown).kind, 'header');
});

test('PROXY UNKNOWN carries no addresses', () => {
  const d = line('PROXY UNKNOWN\r\n');
  assert.equal(d.kind, 'header');
  if (d.kind !== 'header') return;
  assert.deepEqual(d.header, { version: 1, command: 'proxy', family: 'unspec', transport: 'unspec', tlvs: [] });
  assert.ok(!('source' in d.header) && !('destination' in d.header));
});

test('malformed v1 lines', () => {
  const cases: Record<string, string> = {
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
  for (const [label, s] of Object.entries(cases)) malformed(s, label);
});

test('port 0 is valid', () => {
  const d = line('PROXY TCP4 192.0.2.1 198.51.100.2 0 0\r\n');
  assert.equal(d.kind, 'header');
});

test('prefixes wait for more, other starts are not headers', () => {
  for (const s of ['', 'P', 'PROX', 'PROXY', 'PROXY TCP4 192.0.2.1', 'PROXY TCP4 192.0.2.1 198.51.100.2 1 2\r']) {
    assert.equal(line(s).kind, 'more', JSON.stringify(s));
  }
  for (const s of ['GET / HTTP/1.1\r\n', 'PROP', 'X', 'proxy ']) {
    assert.equal(line(s).kind, 'none', JSON.stringify(s));
  }
});

// HAProxy's spec recognizes v1 by its first five bytes and requires the space after them.
test('a line that starts with PROXY and has no space after it is malformed as soon as that byte arrives', () => {
  for (const s of ['PROXY\t', 'PROXYX', 'PROXY\r\n']) assert.equal(line(s).kind, 'broken', JSON.stringify(s));
});

test('signatureMatched needs the whole signature', () => {
  assert.equal(signatureMatched(text('PROX')), false);
  assert.equal(signatureMatched(text('PROXY')), true);
  assert.equal(signatureMatched(text('PROXY ')), true);
  assert.equal(signatureMatched(text('')), false);
});
