'use strict';
// Smoke test for the packed package, run where the tarball is installed, down to Node.js 16. Plain CommonJS, so that
// the oldest Node.js can run it.
const assert = require('assert');
const http = require('http');
const net = require('net');
const pkg = require('@kldzj/proxy-protocol');

const warnings = [];
process.on('warning', (warning) => warnings.push(warning));

const v1Header = 'PROXY TCP4 192.0.2.10 198.51.100.20 51234 443\r\n';
// v2, PROXY command, TCP over IPv4: 203.0.113.7:40000 -> 198.51.100.20:443
const v2Header = Buffer.from([
  0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a, 0x21, 0x11, 0x00, 0x0c,
  203, 0, 113, 7, 198, 51, 100, 20, 0x9c, 0x40, 0x01, 0xbb,
]);

// v2, PROXY command, TCP over IPv6: [2001:db8::1]:40000 -> [2001:db8::2]:443
const v2Ipv6Header = Buffer.concat([
  Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a, 0x21, 0x21, 0x00, 0x24]),
  Buffer.from('20010db8000000000000000000000001', 'hex'),
  Buffer.from('20010db8000000000000000000000002', 'hex'),
  Buffer.from([0x9c, 0x40, 0x01, 0xbb]),
]);
// v2, LOCAL command, no address (a health check)
const v2LocalHeader = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a, 0x20, 0, 0, 0]);

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// Connects, writes each chunk in turn with a pause between them, and resolves with everything the server sent once it
// closes the connection.
function exchange(port, chunks) {
  return new Promise((resolve, reject) => {
    const client = net.connect(port, '127.0.0.1');
    const received = [];
    client.setNoDelay(true);
    client.on('data', (data) => received.push(data));
    client.on('error', (error) =>
      ['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(error.code) ? resolve({ data: '', reset: true }) : reject(error)
    );
    client.on('end', () => resolve({ data: Buffer.concat(received).toString(), reset: false }));
    client.on('connect', () => {
      chunks.forEach((chunk, i) => setTimeout(() => client.destroyed || client.write(chunk), i * 25));
    });
  });
}

// A wrapped net server that answers each connection with its addresses and the first data it received.
async function netServer(options) {
  const server = pkg.default(net, options).createServer((socket) => {
    socket.once('data', (data) => {
      const { remoteAddress, remotePort, clientAddress, clientPort } = socket;
      socket.end(JSON.stringify({ remoteAddress, remotePort, clientAddress, clientPort, data: data.toString() }));
    });
  });
  return { server, port: await listen(server) };
}

// A strict server that rejects headers stays up, reports each rejection, and then serves a valid connection.
async function checkRejections() {
  const { server, port } = await netServer({ strict: true, overrideRemote: true });
  const rejections = [];
  server.on('proxyProtocolError', (error, socket) => rejections.push({ error, socket }));
  for (const bad of ['PROXY GARBAGE\r\n', 'hello']) {
    const reply = await exchange(port, [bad]);
    assert.strictEqual(reply.data, '', `the server answered ${JSON.stringify(bad)}`);
  }
  assert.deepStrictEqual(
    rejections.map(({ error }) => error instanceof pkg.ProtocolError && String(error)),
    ['ProtocolError: PROXY protocol malformed header', 'ProtocolError: non-PROXY protocol connection'],
  );
  assert.strictEqual(rejections[0].error.header, 'PROXY GARBAGE\r\n');
  const valid = JSON.parse((await exchange(port, [v1Header + 'still here'])).data);
  assert.strictEqual(valid.data, 'still here', 'the server did not serve a valid connection after rejections');
  // A header that arrives in pieces is put together.
  const split = JSON.parse((await exchange(port, [v1Header.slice(0, 17), v1Header.slice(17) + 'split'])).data);
  assert.deepStrictEqual([split.clientAddress, split.data], ['192.0.2.10', 'split']);
  server.close();
}

// v2 IPv6 addresses are set; v2 LOCAL and v1 UNKNOWN keep the real addresses.
async function checkAddresses() {
  const { server, port } = await netServer({ strict: true, overrideRemote: true });
  const ipv6 = JSON.parse((await exchange(port, [Buffer.concat([v2Ipv6Header, Buffer.from('six')])])).data);
  assert.deepStrictEqual(ipv6, {
    remoteAddress: '2001:db8::1',
    remotePort: 40000,
    clientAddress: '2001:db8::1',
    clientPort: 40000,
    data: 'six',
  });
  for (const header of [v2LocalHeader, Buffer.from('PROXY UNKNOWN\r\n')]) {
    const real = JSON.parse((await exchange(port, [Buffer.concat([header, Buffer.from('real')])])).data);
    assert.deepStrictEqual([real.remoteAddress, real.clientAddress, real.data], ['127.0.0.1', undefined, 'real']);
  }
  server.close();
}

// Options left out are all off in 1.x, whatever `defaults` says.
async function checkOptionsLeftOut() {
  const off = { strict: false, ignoreStrictExceptions: false, overrideRemote: false };
  assert.deepStrictEqual(pkg.default(net).options, off, 'the options in effect with none passed');
  const plain = 'hello, no PROXY header\n';
  const cases = [
    { options: undefined, servesPlain: true, overrides: false },
    { options: {}, servesPlain: true, overrides: false },
    { options: { strict: true }, servesPlain: false, overrides: false },
    { options: { overrideRemote: true }, servesPlain: true, overrides: true },
    { options: { ignoreStrictExceptions: true }, servesPlain: true, overrides: false },
  ];
  for (const { options, servesPlain, overrides } of cases) {
    const name = JSON.stringify(options);
    const { server, port } = await netServer(options);
    const reply = await exchange(port, [plain]);
    if (servesPlain) {
      assert.deepStrictEqual(JSON.parse(reply.data).data, plain, `${name} did not serve a connection without a header`);
    } else {
      assert.strictEqual(reply.data, '', `${name} served a connection without a header`);
    }
    const proxied = JSON.parse((await exchange(port, [v1Header + 'hello'])).data);
    assert.strictEqual(proxied.clientAddress, '192.0.2.10', `${name} did not set clientAddress`);
    const remoteAddress = overrides ? '192.0.2.10' : '127.0.0.1';
    assert.strictEqual(proxied.remoteAddress, remoteAddress, `${name} set remoteAddress to ${proxied.remoteAddress}`);
    server.close();
  }
}

async function main() {
  assert.strictEqual(typeof pkg.default, 'function', 'the default export is not a function');
  assert.strictEqual(pkg.proxy, pkg.default, "the README's require(...).proxy is not the default export");
  assert.strictEqual(typeof pkg.ProtocolError, 'function', 'ProtocolError is not exported');
  assert.deepStrictEqual(pkg.defaults, { strict: true, ignoreStrictExceptions: false, overrideRemote: true });
  // what TypeScript (esModuleInterop) and bundlers do for a default import
  assert.strictEqual(pkg.__esModule ? pkg.default : pkg, pkg.proxy, 'a default import would not give the function');

  // an ES module's default import is module.exports (see floor-smoke.mjs)
  const esm = await import('@kldzj/proxy-protocol');
  assert.strictEqual(esm.default, pkg, 'the ES module import did not resolve to the CommonJS build');
  assert.strictEqual(esm.proxy, pkg.proxy, 'the ES module import has no named proxy export');

  // net: a v1 header followed by data in the same write.
  const strict = await netServer({ strict: true, overrideRemote: true });
  const v1 = JSON.parse((await exchange(strict.port, [v1Header + 'hello'])).data);
  assert.deepStrictEqual(v1, {
    remoteAddress: '192.0.2.10',
    remotePort: 51234,
    clientAddress: '192.0.2.10',
    clientPort: 51234,
    data: 'hello',
  });
  strict.server.close();

  // http: a v2 header followed by a request.
  const server = pkg.proxy(http, { strict: true, overrideRemote: true }).createServer((req, res) => {
    res.setHeader('connection', 'close');
    res.end(`${req.method} ${req.url} ${req.socket.remoteAddress}:${req.socket.remotePort}`);
  });
  const port = await listen(server);
  const reply = await exchange(port, [Buffer.concat([v2Header, Buffer.from('GET /smoke HTTP/1.1\r\nHost: x\r\n\r\n')])]);
  assert.ok(reply.data.endsWith('\r\n\r\nGET /smoke 203.0.113.7:40000'), `unexpected http reply: ${reply.data}`);
  server.close();

  await checkRejections();
  await checkAddresses();
  await checkOptionsLeftOut();

  // Leaving strict or overrideRemote out warns once per process, with a code of its own.
  assert.deepStrictEqual(
    warnings.map((warning) => [warning.name, warning.code]),
    [['Warning', 'KLDZJ_PROXY_PROTOCOL_DEFAULTS']],
    `unexpected warnings: ${warnings.map((warning) => warning.message).join(' | ')}`,
  );

  console.log(`floor smoke passed on Node ${process.versions.node}`);
}

// A hung connection should fail the check, not stall the job.
const timer = setTimeout(() => {
  console.error('floor smoke timed out');
  process.exit(1);
}, 30000);

main().then(
  () => clearTimeout(timer),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
