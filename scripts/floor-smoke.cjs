'use strict';
process.on('warning', (warning) => {
  console.error(warning);
  process.exit(1);
});

const assert = require('node:assert/strict');
const net = require('node:net');
const { attach, parse, proxy, proxyHeader, ProtocolError, default: wrapper } = require('@kldzj/proxy-protocol');
const { parse: parseEntry } = require('@kldzj/proxy-protocol/parse');

assert.equal(wrapper, proxy);
assert.deepEqual(Object.keys(require('@kldzj/proxy-protocol/socket-properties')), []);
assert.equal(typeof ProtocolError, 'function');

const LINE = 'PROXY TCP4 203.0.113.7 198.51.100.9 51234 443\r\n';
for (const read of [parse, parseEntry]) {
  const result = read(Buffer.from(LINE, 'latin1'));
  assert.equal(result.kind, 'header');
  assert.equal(result.header.source.address, '203.0.113.7');
}

const seen = [];
const server = attach(net.createServer(), { from: '127.0.0.1' });
server.on('connection', (socket) => {
  seen.push({ address: socket.remoteAddress, port: socket.remotePort, header: proxyHeader(socket) });
  socket.end('ok');
});
server.listen(0, '127.0.0.1', () => {
  const client = net.connect(server.address().port, '127.0.0.1');
  client.on('connect', () => client.write(LINE));
  client.resume();
  client.on('close', () => {
    server.close();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].address, '203.0.113.7');
    assert.equal(seen[0].port, 51234);
    assert.equal(seen[0].header.source.address, '203.0.113.7');
    console.log('cjs ok');
  });
});
