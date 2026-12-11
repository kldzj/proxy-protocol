import fs from 'fs';
import path from 'path';
import { AddressInfo, Socket } from 'net';
import { expect } from 'chai';
import * as proxyProtocol from 'proxy-protocol-js';
import ProxyWrap, { ProxyOptions } from '../src';
import { resetCodes } from './helpers';

function isSecureProtocol(protocol: string) {
  return protocol === 'https' || protocol == 'spdy' || protocol == 'http2';
}

const protocols: Record<string, any> = {
  net: require('net'),
  http: require('http'),
  https: require('https'),
  http2: require('http2'),
};

const secureOptions = {
  key: fs.readFileSync(path.join(__dirname, 'fixtures', 'key.pem')),
  cert: fs.readFileSync(path.join(__dirname, 'fixtures', 'cert.pem')),
};

// Resolves when the peer has closed the connection. Linux reports a server-side close as a clean end, while Windows
// and macOS can report a reset instead; both mean the connection was closed.
export function closedOrReset(client: Socket): Promise<'end' | 'reset'> {
  return new Promise((resolve, reject) => {
    client.once('end', () => resolve('end'));
    client.once('error', (err: NodeJS.ErrnoException) => {
      if (resetCodes.includes(err.code as string)) resolve('reset');
      else reject(err);
    });
  });
}

const defaults = {
  fakeConnect: {
    protocol: 'TCP4',
    autoCloseSocket: true,
    testAttributes: true,
    clientAddress: '10.10.10.1',
    proxyAddress: '10.10.10.254',
    remoteAddress: '10.10.10.1',
    clientPort: 12456,
    proxyPort: 80,
    headerJoinCRLF: true,
  },
};

export default {
  createServer: function (p: any, options: Partial<ProxyOptions>) {
    const pc = protocols[p];
    const proxy = ProxyWrap(pc, options);
    const server = proxy.createServer(isSecureProtocol(p) ? secureOptions : {});
    const host = '127.0.0.1';

    server._protocol = p;
    server._protocolConstructor = pc;
    server.host = host;

    // Start server on a free port that the system picks; this listener runs before any a test adds.
    server.once('listening', () => {
      server.port = (server.address() as AddressInfo).port;
    });
    server.listen(0, host);

    // Returns server
    return server;
  },

  fakeConnect: function (server: any, options?: any) {
    const p = server._protocol;

    // Prepare options
    options = {
      ...defaults.fakeConnect,
      ...options,
    };
    let header: Buffer | null;
    if (!options.header) {
      header = Buffer.from(
        new proxyProtocol.V2ProxyProtocol(
          proxyProtocol.Command.PROXY,
          proxyProtocol.TransportProtocol.STREAM,
          new proxyProtocol.IPv4ProxyAddress(
            proxyProtocol.IPv4Address.createFrom(options.clientAddress.split('.').map((p: string) => parseInt(p))),
            options.clientPort,
            proxyProtocol.IPv4Address.createFrom(options.proxyAddress.split('.').map((p: string) => parseInt(p))),
            options.proxyPort
          )
        ).build()
      );
    } else {
      header = Buffer.from(options.header);
    }

    // CRLF line endings, which Node.js 22 and later require
    const body = Buffer.from('GET /something/cool HTTP/1.1\r\nHost: example.com\r\n\r\n');

    return new Promise<void>(function (fulfill, reject) {
      if (typeof server.listening == 'boolean') {
        if (server.listening) {
          fulfill();
        } else {
          server.once('listening', () => fulfill());
          server.once('error', () => reject());
        }
      } else {
        fulfill();
      }
    }).then(function () {
      // A rejected header closes the connection and is reported on the server.
      let onRejected: (err: Error) => void = () => undefined;
      const connected = new Promise(function (fulfill, reject) {
        const client = new protocols.net.Socket(),
          host = server.host,
          port = server.port;
        const value = [undefined, client];

        onRejected = reject;
        server.on('proxyProtocolError', onRejected);

        server.once('proxiedConnection', function (socket: Socket) {
          value[0] = socket;

          socket.on('error', function (err: Error) {
            reject(err);
          });

          // the addresses to expect: those of the default header, or options.expected for a header of the test's own
          const expected = options.header ? options.expected : options;
          if (options.testAttributes && expected) {
            try {
              expect((socket as any).clientAddress).to.be.equal(expected.clientAddress, 'Client address does not match');
              expect((socket as any).proxyAddress).to.be.equal(expected.proxyAddress, 'Proxy address does not match');
              expect((socket as any).clientPort).to.be.equal(expected.clientPort, 'Client port does not match');
              expect((socket as any).proxyPort).to.be.equal(expected.proxyPort, 'Proxy port does not match');
              if (server.proxyOptions.overrideRemote) {
                expect(socket.remoteAddress).to.be.equal(expected.clientAddress, 'Remote address does not match');
                expect(socket.remotePort).to.be.equal(expected.clientPort, 'Remote port does not match');
              }
            } catch (err) {
              reject(err);
            }
          }

          if (options.autoCloseSocket && !isSecureProtocol(p)) {
            socket.end();
          } else {
            fulfill(value);
          }
        });

        client.once('connect', function () {
          // Send header and body
          client.write(Buffer.concat([header ?? Buffer.from(''), body]));
        });

        if (options.autoCloseSocket) {
          closedOrReset(client).then(() => fulfill(value), reject);
        }

        client.connect(port, host);
      });
      const stopListening = () => server.off('proxyProtocolError', onRejected);
      connected.then(stopListening, stopListening);
      return connected;
    });
  },
};
