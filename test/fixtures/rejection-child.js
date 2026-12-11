'use strict';
// Runs one connection against a wrapped net server in a process of its own, so that a crash ends this process and
// not mocha. Prints one JSON line with the answer, the 'proxyProtocolError' events and the answer to a valid
// connection made afterwards. Usage: node rejection-child.js '<json config>'; see rejection.test.ts.
require('ts-node').register({ transpileOnly: true });
const net = require('net');
const wrapper = require('../../src');
const { exchange, v1Proxied } = require('../helpers');

const config = JSON.parse(process.argv[2]);
const ProtocolError = wrapper.ProtocolError;

const server = wrapper.default(net, config.options).createServer({ allowHalfOpen: true }, (socket) => {
  const received = [];
  socket.on('data', (data) => received.push(data));
  socket.on('end', () => {
    const report = {
      remoteAddress: socket.remoteAddress,
      clientAddress: socket.clientAddress,
      clientPort: socket.clientPort,
      proxyAddress: socket.proxyAddress,
      proxyPort: socket.proxyPort,
      data: Buffer.concat(received).toString('latin1'),
    };
    socket.end(JSON.stringify(report));
  });
});

const rejections = [];
if (config.listen) {
  server.on('proxyProtocolError', (error, socket) => {
    rejections.push({
      message: error.message,
      header: error.header,
      isProtocolError: typeof ProtocolError === 'function' && error instanceof ProtocolError,
      socketDestroyed: socket.destroyed,
      remoteAddress: socket.remoteAddress,
    });
  });
}

server.listen(0, '127.0.0.1', async () => {
  const { port } = server.address();
  const chunks = config.chunks.map((chunk) => Buffer.from(chunk, 'base64'));
  const answer = await exchange(port, chunks, config.pause);
  // a crash happens on the next tick after the socket is destroyed; give it time to show
  await new Promise((resolve) => setTimeout(resolve, 50));
  const valid = await exchange(port, [v1Proxied + 'still here']);
  process.stdout.write(`${JSON.stringify({ answer, rejections, valid: JSON.parse(valid.data) })}\n`);
  server.close();
});
