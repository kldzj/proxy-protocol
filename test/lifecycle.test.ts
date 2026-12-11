import fs from 'fs';
import http from 'http';
import net, { Socket } from 'net';
import path from 'path';
import tls from 'tls';
import { expect } from 'chai';
import ProxyWrap, { ProtocolError } from '../src';
import { client, exchange, listen, netServer, parseReport, proxy, v1Proxied } from './helpers';

// Connects, writes `first`, and resolves with how long the server took to close the connection, or with null if it
// was still open after `wait` ms.
function closesAfter(port: number, first: string, wait: number): Promise<number | null> {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket: Socket = net.connect(port, '127.0.0.1', () => socket.write(first));
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(null);
    }, wait);
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(Date.now() - started);
    });
    socket.resume();
  });
}

// Connects and writes `first`, keeping the client side open whatever the server does, as a hostile client can. Resolves
// with the number of connections `server` still has open after `wait` ms.
async function serverConnectionsAfter(server: net.Server, first: string, wait: number): Promise<number> {
  const { port } = server.address() as net.AddressInfo;
  const socket: Socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }, () => socket.write(first));
  socket.on('error', () => undefined);
  socket.resume();
  await new Promise((resolve) => setTimeout(resolve, wait));
  const count = await new Promise<number>((resolve, reject) =>
    server.getConnections((error, connections) => (error ? reject(error) : resolve(connections)))
  );
  socket.destroy();
  return count;
}

describe('a connection that sends nothing', function () {
  for (const strict of [true, false]) {
    it(`reaches the server and ends, with strict ${strict ? 'on' : 'off'}, as in 1.0.1`, async function () {
      const server = await netServer({ strict, overrideRemote: true });
      try {
        const report = parseReport(await exchange(server.port, []));
        expect(report).to.include({ remoteAddress: '127.0.0.1', data: '' });
        expect(server.rejections).to.deep.equal([]);
      } finally {
        await server.close();
      }
    });
  }
});

describe('a header that never completes', function () {
  this.timeout(10000);
  const partial = v1Proxied.slice(0, 15);
  const options = { strict: true, overrideRemote: true };

  // the messages of the 'proxyProtocolError' events `server` emits
  function rejections(server: net.Server): string[] {
    const messages: string[] = [];
    server.on('proxyProtocolError', (error: Error) => messages.push(error.message));
    return messages;
  }

  it('is closed and reported after the timeout option on a net server', async function () {
    const server = ProxyWrap(net, { ...options, timeout: 200 }).createServer(() => undefined);
    const messages = rejections(server);
    const port = await listen(server);
    try {
      const after = await closesAfter(port, partial, 3000);
      expect(after).to.be.a('number').within(150, 2000);
      expect(messages).to.deep.equal(['PROXY header timed out']);
    } finally {
      server.close();
    }
  });

  it('is closed and reported after server.setTimeout on an http server', async function () {
    const server = ProxyWrap(http, options).createServer(() => undefined);
    server.setTimeout(200);
    const messages = rejections(server);
    const port = await listen(server);
    try {
      const after = await closesAfter(port, partial, 3000);
      expect(after).to.be.a('number').within(150, 2000);
      expect(messages).to.deep.equal(['PROXY header timed out']);
    } finally {
      server.close();
    }
  });

  for (const strict of [true, false]) {
    it(`reports a connection that sent nothing before the timeout, with strict ${strict ? 'on' : 'off'}`, async function () {
      let handedOn = 0;
      const server = ProxyWrap(net, { strict, overrideRemote: true, timeout: 200 }).createServer(() => handedOn++);
      const reported: [string, string | undefined][] = [];
      server.on('proxyProtocolError', (error: ProtocolError) => reported.push([error.message, error.header]));
      const port = await listen(server);
      try {
        const after = await closesAfter(port, '', 3000);
        expect(after).to.be.a('number').within(150, 2000);
        expect(reported).to.deep.equal([['PROXY header timed out', '']]);
        expect(handedOn).to.equal(0);
      } finally {
        server.close();
      }
    });
  }

  it('is closed by the timeout even when the client ignores the end of the server side', async function () {
    const netServer = ProxyWrap(net, { ...options, timeout: 200 }).createServer(() => undefined);
    const httpServer = ProxyWrap(http, options).createServer(() => undefined);
    httpServer.setTimeout(200);
    for (const server of [netServer, httpServer]) {
      const messages = rejections(server);
      await listen(server);
      try {
        expect(await serverConnectionsAfter(server, partial, 1000)).to.equal(0);
        expect(messages).to.deep.equal(['PROXY header timed out']);
      } finally {
        server.close();
      }
    }
  });

  it('stays open on an http server, which ignores the timeout option', async function () {
    const server = ProxyWrap(http, { ...options, timeout: 200 }).createServer(() => undefined);
    const port = await listen(server);
    try {
      expect(await closesAfter(port, partial, 800)).to.equal(null);
    } finally {
      server.close();
    }
  });
});

describe('a tls server', function () {
  this.timeout(10000);

  it('gives the TLS socket the addresses from the PROXY header', async function () {
    const secure = {
      key: fs.readFileSync(path.join(__dirname, 'fixtures', 'key.pem')),
      cert: fs.readFileSync(path.join(__dirname, 'fixtures', 'cert.pem')),
    };
    const server = ProxyWrap(tls, { strict: true, overrideRemote: true }).createServer(secure, (socket: Socket) => {
      const s = socket as any;
      socket.end(JSON.stringify([s.remoteAddress, s.remotePort, s.clientAddress, s.clientPort, s.proxyAddress, s.proxyPort]));
    });
    const port = await listen(server);
    try {
      const reply = await new Promise<string>((resolve, reject) => {
        const raw = net.connect(port, '127.0.0.1', () => {
          raw.write(v1Proxied);
          const secured = tls.connect({ socket: raw, rejectUnauthorized: false });
          let data = '';
          secured.on('data', (chunk) => (data += chunk));
          secured.on('end', () => resolve(data));
          secured.on('error', reject);
        });
      });
      expect(JSON.parse(reply)).to.deep.equal([
        client.address,
        client.port,
        client.address,
        client.port,
        proxy.address,
        proxy.port,
      ]);
    } finally {
      server.close();
    }
  });
});
