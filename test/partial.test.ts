import { expect } from 'chai';
import {
  client,
  exchange,
  Exchange,
  httpServer,
  netServer,
  parseReport,
  proxy,
  PROXY,
  TCP4,
  TestServer,
  ipv4Block,
  v1Proxied,
  v2Header,
  v2Proxied,
} from './helpers';

// Splits `buf` at the given offsets.
function split(buf: string | Buffer, ...offsets: number[]): Buffer[] {
  const bytes = Buffer.from(buf);
  const points = [0, ...offsets, bytes.length];
  return points.slice(1).map((end, i) => bytes.subarray(points[i], end));
}

// Every byte on its own.
function bytewise(buf: string | Buffer): Buffer[] {
  return [...Buffer.from(buf)].map((byte) => Buffer.from([byte]));
}

const body = 'hello\r\nand some more data\r\n';
const crlf = v1Proxied.length - 2;

// v2 with a TLV after the addresses (a PP2_TYPE_NOOP of 3 bytes); the header length covers both
const v2WithTlv = v2Header(
  PROXY,
  TCP4,
  Buffer.concat([ipv4Block(client.address, proxy.address, client.port, proxy.port), Buffer.from([0x04, 0, 3, 1, 2, 3])])
);

const v1Splits: [string, Buffer[]][] = [
  ['inside the signature', split(v1Proxied + body, 3)],
  ['right after the signature', split(v1Proxied + body, 5)],
  ['inside the source address', split(v1Proxied + body, 'PROXY TCP4 192.0.'.length)],
  ['right before the CRLF', split(v1Proxied + body, crlf)],
  ['between CR and LF', split(v1Proxied + body, crlf + 1)],
  ['right after the header', split(v1Proxied + body, v1Proxied.length)],
  ['in three places', split(v1Proxied + body, 2, 20, crlf + 1)],
];

const v2Splits: [string, Buffer[]][] = [
  ['inside the signature', split(Buffer.concat([v2Proxied, Buffer.from(body)]), 5)],
  ['right after the signature', split(Buffer.concat([v2Proxied, Buffer.from(body)]), 12)],
  ['inside the length field', split(Buffer.concat([v2Proxied, Buffer.from(body)]), 15)],
  ['inside the address block', split(Buffer.concat([v2Proxied, Buffer.from(body)]), 20)],
  ['right after the header', split(Buffer.concat([v2Proxied, Buffer.from(body)]), v2Proxied.length)],
  ['inside a TLV', split(Buffer.concat([v2WithTlv, Buffer.from(body)]), v2WithTlv.length - 2)],
];

const proxied = {
  remoteAddress: client.address,
  remotePort: client.port,
  clientAddress: client.address,
  clientPort: client.port,
  proxyAddress: proxy.address,
  proxyPort: proxy.port,
};

describe('a PROXY header that arrives in pieces', function () {
  this.timeout(20000);
  let server: TestServer;
  before(async () => {
    server = await netServer({ strict: true, overrideRemote: true });
  });
  after(() => server.close());
  // each test checks that the server rejected nothing
  const rejected = () => server.rejections.splice(0).map(({ error }) => error.message);

  for (const [name, chunks] of v1Splits) {
    it(`v1, split ${name}`, async function () {
      const reply = await exchange(server.port, chunks);
      expect(rejected()).to.deep.equal([]);
      expect(parseReport(reply)).to.deep.equal({ ...proxied, data: body });
    });
  }

  for (const [name, chunks] of v2Splits) {
    it(`v2, split ${name}`, async function () {
      const reply = await exchange(server.port, chunks);
      expect(rejected()).to.deep.equal([]);
      expect(parseReport(reply)).to.deep.equal({ ...proxied, data: body });
    });
  }

  it('v1 and v2, in one chunk with the data', async function () {
    for (const first of [v1Proxied + body, Buffer.concat([v2Proxied, Buffer.from(body)])]) {
      expect(parseReport(await exchange(server.port, [first]))).to.deep.equal({ ...proxied, data: body });
    }
    expect(rejected()).to.deep.equal([]);
  });

  it('v1, one byte at a time', async function () {
    const reply = await exchange(server.port, bytewise(v1Proxied + 'hi'), 5);
    expect(rejected()).to.deep.equal([]);
    expect(parseReport(reply)).to.deep.equal({ ...proxied, data: 'hi' });
  });

  it('v2, one byte at a time', async function () {
    const reply = await exchange(server.port, bytewise(Buffer.concat([v2Proxied, Buffer.from('hi')])), 5);
    expect(rejected()).to.deep.equal([]);
    expect(parseReport(reply)).to.deep.equal({ ...proxied, data: 'hi' });
  });

  it('v1 of the longest TCP6 form (104 bytes)', async function () {
    const max = 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff';
    const header = `PROXY TCP6 ${max} ${max} 65535 65535\r\n`;
    expect(header.length).to.equal(104);
    const reply = await exchange(server.port, split(header + body, 50, 103));
    expect(rejected()).to.deep.equal([]);
    expect(parseReport(reply)).to.include({ clientAddress: max, clientPort: 65535, data: body });
  });

  it('v1 and v2 to an http server, with a request body', async function () {
    const web = await httpServer({ strict: true, overrideRemote: true });
    try {
      const request = 'POST /form HTTP/1.1\r\nHost: example.com\r\nContent-Length: 11\r\n\r\nhello world';
      for (const chunks of [
        split(v1Proxied + request, 'PROXY TCP4 192.0.'.length, crlf + 1),
        split(Buffer.concat([v2Proxied, Buffer.from(request)]), 15, v2Proxied.length + 4),
      ]) {
        const report = parseReport(await exchange(web.port, chunks));
        expect(report).to.include({ remoteAddress: client.address, data: 'POST /form example.com hello world' });
      }
      expect(web.rejections).to.have.length(0);
    } finally {
      await web.close();
    }
  });
});

describe('a connection without a PROXY header, to a server that is not strict', function () {
  this.timeout(20000);
  let net: TestServer;
  let web: TestServer;
  before(async () => {
    net = await netServer({ strict: false, overrideRemote: true });
    web = await httpServer({ strict: false, overrideRemote: true });
  });
  after(() => Promise.all([net.close(), web.close()]));

  // Checks that the server got the connection as it came, without addresses from a header and without rejections.
  function expectUnproxied(server: TestServer, reply: Exchange, data: string) {
    expect(server.rejections.splice(0).map(({ error }) => error.message)).to.deep.equal([]);
    const report = parseReport(reply);
    expect(report).to.include({ remoteAddress: '127.0.0.1', data });
    expect(report).to.not.have.property('clientAddress');
  }

  it('reaches the server unchanged when the first write is shorter than 12 bytes', async function () {
    for (const chunks of [['hi'], ['hi', ' there'], ['GET /', ' HTTP/1.1\r\n\r\n']]) {
      expectUnproxied(net, await exchange(net.port, chunks), chunks.join(''));
    }
  });

  it('reaches the server unchanged when it starts like a signature and then ends', async function () {
    for (const data of ['P', 'PROX', '\r\n', '\r\n\r\n\0']) {
      expectUnproxied(net, await exchange(net.port, [data]), data);
    }
  });

  it('reaches the server unchanged when it starts like a signature and then differs', async function () {
    for (const data of ['PROXIMA', 'PRO\r\n', '\r\n\r\nhello', '\r\n\r\n\0\r\nQUIZ\n']) {
      expectUnproxied(net, await exchange(net.port, split(data, 3)), data);
    }
  });

  it('reaches the server unchanged one byte at a time', async function () {
    expectUnproxied(net, await exchange(net.port, bytewise('PROPFIND'), 5), 'PROPFIND');
  });

  for (const method of ['POST', 'PUT', 'PATCH', 'PROPFIND']) {
    it(`serves ${method} requests, whole and one byte at a time`, async function () {
      const request = `${method} /x HTTP/1.1\r\nHost: example.com\r\nContent-Length: 2\r\n\r\nok`;
      for (const [chunks, pause] of [
        [[request], 25],
        [bytewise(request), 2],
      ] as [Buffer[] | string[], number][]) {
        expectUnproxied(web, await exchange(web.port, chunks, pause), `${method} /x example.com ok`);
      }
    });
  }
});
