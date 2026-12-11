'use strict';
// Sends a v2 PROXY header of the largest size to a wrapped net server one byte per write, and reports what that cost
// the server. Run as: node --expose-gc trickle-child.js '<json config>'; see trickle.test.ts.
require('ts-node').register({ transpileOnly: true });
const net = require('net');
const wrapper = require('../../src');
const { client, ipv4Block, PROXY, proxy, TCP4, v2Header } = require('../helpers');

// config.send: how many bytes of the header to send; config.then: data to send after the whole header, or null to
// close the connection while the header is still incomplete
const config = JSON.parse(process.argv[2]);

// IPv4 addresses and a NOOP TLV that fills the length field to its largest value, 65535
const tlvLength = 65535 - 12 - 3;
const header = v2Header(
  PROXY,
  TCP4,
  Buffer.concat([
    ipv4Block(client.address, proxy.address, client.port, proxy.port),
    Buffer.from([0x04, tlvLength >> 8, tlvLength & 0xff]),
    Buffer.alloc(tlvLength),
  ])
);

let concatenated = 0;
const concat = Buffer.concat;
Buffer.concat = function (...args) {
  const result = concat.apply(this, args);
  concatenated += result.length;
  return result;
};

const tick = () => new Promise((resolve) => setImmediate(resolve));
// Heap in use once garbage is collected. The short wait lets V8 release memory freed in the background.
const memory = async () => {
  await new Promise((resolve) => setTimeout(resolve, 100));
  global.gc();
  global.gc();
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return heapUsed + arrayBuffers;
};

const server = wrapper.default(net, { strict: true, overrideRemote: true }).createServer({ allowHalfOpen: true }, (socket) => {
  const received = [];
  socket.on('data', (data) => received.push(data));
  socket.on('end', () =>
    socket.end(JSON.stringify({ clientAddress: socket.clientAddress, data: Buffer.concat(received).toString() }))
  );
});
const reads = { count: 0, bytes: 0 };
let accepted;
server.on('connection', (socket) => {
  accepted = socket;
  const read = socket.read;
  socket.read = function (...args) {
    const chunk = read.apply(this, args);
    if (chunk) {
      reads.count++;
      reads.bytes += chunk.length;
    }
    return chunk;
  };
});

server.listen(0, '127.0.0.1', async () => {
  const socket = net.connect(server.address().port, '127.0.0.1');
  socket.setNoDelay(true);
  const reply = new Promise((resolve) => {
    let data = '';
    socket.on('data', (chunk) => (data += chunk));
    socket.on('close', () => resolve(data));
  });
  await new Promise((resolve) => socket.once('connect', resolve));
  await tick();
  const send = config.send === 'all' ? header.length : config.send;
  const before = await memory();
  const started = Date.now();
  for (let i = 0; i < send; i++) {
    socket.write(header.subarray(i, i + 1));
    // The next byte goes out once the server has read this one, so that each read gets one byte on any system.
    while (reads.bytes <= i) {
      if (accepted?.destroyed) throw new Error(`the server closed the connection after ${reads.bytes} bytes`);
      await tick();
    }
  }
  const headerReads = reads.count;
  const ms = Date.now() - started;
  const growth = (await memory()) - before;
  if (config.then === null) socket.destroy();
  else socket.end(config.then);
  const answer = config.then === null ? null : JSON.parse(await reply);
  process.stdout.write(`${JSON.stringify({ headerLength: header.length, reads: headerReads, growth, concatenated, ms, answer })}\n`);
  server.close();
});
