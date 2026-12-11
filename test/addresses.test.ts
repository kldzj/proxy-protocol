import crypto from 'crypto';
import net, { AddressInfo } from 'net';
import { expect } from 'chai';
import ProxyWrap from '../src';
import {
  exchange,
  ipv4Block,
  ipv6Block,
  ipv6Bytes,
  LOCAL,
  listen,
  netServer,
  parseReport,
  PROXY,
  TCP4,
  TCP6,
  TestServer,
  UDP4,
  UNIX_STREAM,
  UNSPEC,
  v2Header,
} from './helpers';

// How Node.js itself writes an IPv6 address given as 16 bytes, as in socket.remoteAddress.
function nodeFormat(bytes: Buffer): string {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
  return new net.SocketAddress({ address: groups.join(':'), family: 'ipv6' }).address;
}

const data = 'hello';

describe('addresses from a PROXY header', function () {
  this.timeout(20000);
  let server: TestServer;
  before(async () => {
    server = await netServer({ strict: true, overrideRemote: true });
  });
  after(() => server.close());
  const rejected = () => server.rejections.splice(0).map(({ error }) => error.message);

  describe('v2 with IPv6 addresses', function () {
    it('sets the client and proxy addresses and ports', async function () {
      const header = v2Header(PROXY, TCP6, ipv6Block('2001:db8::1', '2001:db8:0:1::443', 40000, 443));
      const reply = await exchange(server.port, [Buffer.concat([header, Buffer.from(data)])]);
      expect(rejected()).to.deep.equal([]);
      expect(parseReport(reply)).to.deep.equal({
        remoteAddress: '2001:db8::1',
        remotePort: 40000,
        clientAddress: '2001:db8::1',
        clientPort: 40000,
        proxyAddress: '2001:db8:0:1::443',
        proxyPort: 443,
        data,
      });
    });

    it('writes addresses as Node.js does (RFC 5952)', async function () {
      const edges = [
        '::',
        '::1',
        '1::',
        '::ffff:192.0.2.1',
        '::192.0.2.1',
        '::ffff:0:0',
        '::ffff:0:192.0.2.1',
        '64:ff9b::192.0.2.1',
        '1:0:0:1:0:0:0:1',
        '1:0:0:1:0:0:1:1',
        '1:0:1:1:1:1:1:1',
        '2001:db8:0:0:1:0:0:1',
        '2001:db8::',
        'fe80::a00:27ff:fe9f:4016',
        'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
        '0:0:0:0:0:0:0:2',
        '0:0:0:0:0:1:0:0',
      ].map(ipv6Bytes);
      // random addresses, with zero words made common so that runs of zeroes are too
      const random = Array.from({ length: 200 }, () => {
        const bytes = crypto.randomBytes(16);
        for (let i = 0; i < 16; i += 2) if (bytes[i] < 128) bytes.writeUInt16BE(0, i);
        return bytes;
      });
      for (const bytes of [...edges, ...random]) {
        const header = v2Header(PROXY, TCP6, Buffer.concat([bytes, ipv6Bytes('::1'), Buffer.from([0, 1, 0, 2])]));
        const report = parseReport(await exchange(server.port, [Buffer.concat([header, Buffer.from(data)])], 0));
        expect(report.clientAddress, bytes.toString('hex')).to.equal(nodeFormat(bytes));
      }
      expect(rejected()).to.deep.equal([]);
    });

    it("matches the remoteAddress Node.js gives an IPv4 client of an IPv6 server", async function () {
      // a dual-stack server sees 127.0.0.1 as ::ffff:127.0.0.1
      const dual = ProxyWrap(net, { strict: true, overrideRemote: false }).createServer({ allowHalfOpen: true }, (socket) =>
        socket.on('data', () => socket.end(JSON.stringify([socket.remoteAddress, (socket as any).clientAddress])))
      );
      try {
        await new Promise<void>((resolve, reject) => {
          dual.once('error', reject);
          dual.listen(0, '::', () => resolve());
        });
      } catch (err) {
        this.skip(); // no IPv6 on this machine
      }
      try {
        const { port } = dual.address() as AddressInfo;
        const header = v2Header(PROXY, TCP6, ipv6Block('::ffff:127.0.0.1', '::1', 1, 2));
        const reply = await exchange(port, [Buffer.concat([header, Buffer.from(data)])]);
        const [remoteAddress, clientAddress] = JSON.parse(reply.data);
        expect(remoteAddress).to.equal('::ffff:127.0.0.1');
        expect(clientAddress).to.equal(remoteAddress);
      } finally {
        dual.close();
      }
    });
  });

  // Headers that carry no client address to use: the connection keeps its real addresses, as without a header.
  const keepReal: [string, Buffer | string][] = [
    ['v2 LOCAL with no address block (a health check)', v2Header(LOCAL, UNSPEC)],
    ['v2 LOCAL with an IPv4 address block', v2Header(LOCAL, TCP4, ipv4Block('10.0.0.1', '10.0.0.2', 1, 2))],
    ['v2 LOCAL with an unknown family, which LOCAL ignores', v2Header(LOCAL, 0x41, [1, 2, 3])],
    ['v2 PROXY with AF_UNSPEC', v2Header(PROXY, UNSPEC)],
    ['v2 PROXY with AF_UNSPEC and an address block', v2Header(PROXY, UNSPEC, ipv4Block('10.0.0.1', '10.0.0.2', 1, 2))],
    ['v2 PROXY with AF_UNIX', v2Header(PROXY, UNIX_STREAM, Buffer.alloc(216, 0x61))],
    ['v1 PROXY UNKNOWN', 'PROXY UNKNOWN\r\n'],
    ['v1 PROXY UNKNOWN with addresses, which are ignored', 'PROXY UNKNOWN 10.0.0.1 10.0.0.2 1 2\r\n'],
  ];

  for (const [name, header] of keepReal) {
    it(`${name} keeps the real addresses`, async function () {
      const reply = await exchange(server.port, [Buffer.concat([Buffer.from(header), Buffer.from(data)])]);
      expect(rejected()).to.deep.equal([]);
      expect(parseReport(reply)).to.deep.equal({ remoteAddress: '127.0.0.1', remotePort: parseReport(reply).remotePort, data });
    });
  }

  it('v1 PROXY UNKNOWN of the longest form (107 bytes) keeps the real addresses', async function () {
    const max = 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff';
    const header = `PROXY UNKNOWN ${max} ${max} 65535 65535\r\n`;
    expect(header.length).to.equal(107);
    const report = parseReport(await exchange(server.port, [header.slice(0, 60), header.slice(60) + data]));
    expect(rejected()).to.deep.equal([]);
    expect(report).to.include({ remoteAddress: '127.0.0.1', data });
    expect(report).to.not.have.property('clientAddress');
  });

  it('v1 PROXY UNKNOWNX is malformed', async function () {
    const reply = await exchange(server.port, ['PROXY UNKNOWNX\r\n' + data]);
    expect(reply.data).to.equal('');
    expect(rejected()).to.deep.equal(['PROXY protocol malformed header']);
  });

  it('v2 PROXY over UDP still sets the addresses, as 1.0.1 did', async function () {
    const header = v2Header(PROXY, UDP4, ipv4Block('192.0.2.10', '198.51.100.20', 1, 2));
    const report = parseReport(await exchange(server.port, [Buffer.concat([header, Buffer.from(data)])]));
    expect(rejected()).to.deep.equal([]);
    expect(report).to.include({ remoteAddress: '192.0.2.10', clientAddress: '192.0.2.10', proxyAddress: '198.51.100.20' });
  });
});
