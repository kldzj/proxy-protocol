import http from 'http';
import { expect } from 'chai';
import ProxyWrap, * as pkg from '../src';
import { exchange, listen, v1Proxied, client } from './helpers';

describe('exports', function () {
  it('has proxy as a named export, the same function as the default export', function () {
    expect(pkg.proxy).to.be.a('function');
    expect(pkg.proxy).to.equal(ProxyWrap);
  });

  it("serves the README's example through require(...).proxy(http)", async function () {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const proxiedHttp = require('../src').proxy(http, { strict: true, overrideRemote: true });
    const server = proxiedHttp.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
      res.setHeader('connection', 'close');
      res.end(`IP = ${req.socket.remoteAddress}:${req.socket.remotePort}`);
    });
    try {
      const port = await listen(server);
      const reply = await exchange(port, [v1Proxied + 'GET / HTTP/1.1\r\nHost: example.com\r\n\r\n']);
      expect(reply.data).to.match(new RegExp(`\r\n\r\nIP = ${client.address}:${client.port}$`));
    } finally {
      server.close();
    }
  });

  it('has ProtocolError and defaults as named exports', function () {
    expect(pkg.ProtocolError).to.be.a('function');
    expect(new pkg.ProtocolError('x')).to.be.an.instanceOf(Error);
    expect(pkg.defaults).to.be.an('object');
  });

  it('names ProtocolError in its name, message and stack', function () {
    const error = new pkg.ProtocolError('PROXY header too long');
    expect(error.name).to.equal('ProtocolError');
    expect(String(error)).to.equal('ProtocolError: PROXY header too long');
    expect((error.stack as string).split('\n')[0]).to.equal('ProtocolError: PROXY header too long');
  });
});
