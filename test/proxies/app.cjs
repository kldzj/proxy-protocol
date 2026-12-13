'use strict';
// The server behind the proxies in compose.yml. Each route has its own http server, attached with `from` set to the
// proxies' addresses. Every connection, request and rejection is printed as one JSON line, and a request's line is
// also its response. The raw recorders don't use the package: they print the exact header bytes a proxy sent, and the
// path of the request after it.
const http = require('node:http');
const net = require('node:net');
const { attach, proxyHeader } = require('@kldzj/proxy-protocol');

const ROUTES = {
  'haproxy-v1': 7001,
  'haproxy-v2': 7002,
  'haproxy-v2-tls': 7003,
  'haproxy-tcp-check': 7004,
  'nginx-v1': 7011,
  'nginx-v2': 7012,
  'nginx-v1-tls': 7013,
  'nginx-v2-tls': 7014,
  'nginx-dual-v1': 7015,
  'nginx-dual-v2': 7016,
  'nginx-realip-v1': 7017,
  'nginx-realip-v2': 7018,
  'nginx-realip6-v1': 7019,
  'nginx-realip6-v2': 7020,
  'traefik-v1': 7021,
  'traefik-v2': 7022,
  forged: 7031,
};
const RECORDERS = {
  'nginx-dual-v1-raw': 7095,
  'nginx-dual-v2-raw': 7096,
  'nginx-realip-v1-raw': 7097,
  'nginx-realip6-v1-raw': 7098,
  'nginx-realip6-v2-raw': 7099,
};
const FROM = (process.env.FROM ?? '').split(',').filter(Boolean);

// Buffers as hex rather than JSON's array of numbers.
function hex(key, value) {
  const raw = this[key];
  return Buffer.isBuffer(raw) ? raw.toString('hex') : value;
}

function print(line) {
  process.stdout.write(`${JSON.stringify(line, hex)}\n`);
}

function seen(route, socket) {
  return {
    route,
    remoteAddress: socket.remoteAddress,
    remoteFamily: socket.remoteFamily,
    remotePort: socket.remotePort,
    header: proxyHeader(socket) ?? null,
  };
}

const V2_SIGNATURE = Buffer.from('0d0a0d0a000d0a515549540a', 'hex');

// Where the header ends in `bytes`, or -1 while it is incomplete.
function headerEnd(bytes) {
  if (bytes.subarray(0, 12).equals(V2_SIGNATURE)) return bytes.length >= 16 ? Math.min(16 + bytes.readUInt16BE(14), bytes.length) : -1;
  const crlf = bytes.indexOf('\r\n');
  return crlf === -1 ? -1 : crlf + 2;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '::', resolve);
  });
}

const listening = [];

for (const [route, port] of Object.entries(ROUTES)) {
  const server = http.createServer((req, res) => {
    const line = { kind: 'request', path: req.url, ...seen(route, req.socket) };
    print(line);
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify(line, hex));
  });
  attach(server, { from: FROM });
  server.on('connection', (socket) => print({ kind: 'connection', ...seen(route, socket) }));
  server.on('proxyProtocolError', (error, socket) => {
    print({ kind: 'rejected', route, peer: socket.remoteAddress, code: error.code, message: error.message, received: error.received });
  });
  listening.push(listen(server, port));
}

for (const [route, port] of Object.entries(RECORDERS)) {
  const server = net.createServer((socket) => {
    let bytes = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', function collect(chunk) {
      bytes = Buffer.concat([bytes, chunk]);
      const end = headerEnd(bytes);
      const requestEnd = end === -1 ? -1 : bytes.indexOf('\r\n', end);
      if (requestEnd === -1 && bytes.length < 512) return;
      socket.off('data', collect);
      const header = bytes.subarray(0, end === -1 ? bytes.length : end);
      const path = requestEnd === -1 ? undefined : bytes.subarray(end, requestEnd).toString('latin1').split(' ')[1];
      const line = { kind: 'raw', route, path, peer: socket.remoteAddress, header, text: header.toString('latin1') };
      print(line);
      const body = JSON.stringify(line, hex);
      socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    });
  });
  listening.push(listen(server, port));
}

Promise.all(listening).then(
  () => print({ kind: 'ready', from: FROM }),
  (error) => {
    print({ kind: 'failed', message: error.message });
    process.exit(1);
  },
);
