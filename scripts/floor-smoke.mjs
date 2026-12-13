import assert from 'node:assert/strict';
import net from 'node:net';

process.on('warning', (warning) => {
  console.error(warning);
  process.exit(1);
});

// after the listener: a static import would load the library before it
const { default: proxyDefault, attach, proxy, proxyHeader, ProtocolError } = await import('@kldzj/proxy-protocol');

assert.equal(proxyDefault.proxy, proxy);
assert.deepEqual(Object.keys((await import('@kldzj/proxy-protocol/socket-properties')).default), []);
assert.equal(typeof ProtocolError, 'function');

const seen = [];
const server = attach(net.createServer(), { from: '127.0.0.1' });
server.on('connection', (socket) => {
  seen.push({ address: socket.remoteAddress, port: socket.remotePort, header: proxyHeader(socket) });
  socket.end('ok');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const client = net.connect(server.address().port, '127.0.0.1');
client.on('connect', () => client.write('PROXY TCP4 203.0.113.7 198.51.100.9 51234 443\r\n'));
client.resume();
await new Promise((resolve) => client.on('close', resolve));
server.close();
assert.equal(seen.length, 1);
assert.equal(seen[0].address, '203.0.113.7');
assert.equal(seen[0].port, 51234);
console.log('esm ok');
