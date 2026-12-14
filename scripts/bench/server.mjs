// One process per build. Requiring both in one process would make them share the socket registry.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import { join } from 'node:path';

const { dist, protocol, version, mapped, split, cpu } = JSON.parse(process.argv[2]);
if (cpu !== undefined) execFileSync('taskset', ['-apc', String(cpu), String(process.pid)]);
const { attach, proxyHeader } = createRequire(import.meta.url)(join(dist, 'index.js'));
const host = mapped ? '::ffff:127.0.0.1' : '127.0.0.1';
const arrivals = channel('net.server.socket');
arrivals.subscribe(function accepted({ socket }) {
  assert.equal(socket.remoteAddress, host);
  if (!split) return arrivals.unsubscribe(accepted);
  // The library subscribed first. Acknowledge only after it read the first byte by itself.
  socket.once('readable', () => {
    assert.equal(socket.bytesRead, 1);
    assert.equal(socket.readableLength, 0);
    process.send({ consumed: socket.remotePort });
  });
});

let count = 0;
function check(socket) {
  const header = proxyHeader(socket);
  assert.equal(header.version, version);
  assert.equal(header.source.address, '203.0.113.7');
  assert.equal(header.source.port, 12345);
  assert.equal(header.destination.address, '198.51.100.1');
  assert.equal(header.destination.port, 443);
  assert.equal(socket.remoteAddress, header.source.address);
  assert.equal(socket.remotePort, header.source.port);
  count++;
}

function request(req, res) {
  check(req.socket);
  res.end('ok');
}

let cert;
function createServer() {
  if (protocol === 'http') return http.createServer(request);
  if (protocol === 'https') {
    // One temporary identity per server. Only the public certificate goes to the client.
    const identity = spawnSync('openssl', [
      'req', '-new', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-keyout', '-', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    ], { timeout: 10000 });
    if (identity.error) throw identity.error;
    if (identity.status !== 0) throw new Error('OpenSSL could not create the local benchmark certificate');
    cert = new X509Certificate(identity.stdout).toString();
    return https.createServer({ key: identity.stdout, cert }, request);
  }
  return net.createServer((socket) => {
    check(socket);
    socket.once('data', (data) => {
      assert.equal(data.toString(), '!');
      socket.end('ok');
    });
  });
}

const server = attach(createServer(), { from: '127.0.0.1' });
server.on('proxyProtocolError', (error) => { throw error; });
server.on('proxyProtocolDrop', (reason) => { throw new Error(reason); });

let start;
process.on('disconnect', () => process.exit());
process.on('message', (message) => {
  if (message === 'start') {
    server.listen(0, host, () => {
      count = 0;
      start = process.cpuUsage();
      process.send({ port: server.address().port, cert });
      cert = undefined;
    });
  } else {
    server.close(() => {
      const { user, system } = process.cpuUsage(start);
      process.send({ count, user, system });
    });
  }
});
