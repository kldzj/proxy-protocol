import net from 'net';
import { expect } from 'chai';
import ProxyWrap, { defaults } from '../src';
import { exchange, netServer, parseReport, TestServer, v1Proxied, client } from './helpers';

// Options left out are all off in 1.x (optionsLeftOut in src/index.ts), whatever `defaults` says.
describe('options left out (1.x behaviour)', function () {
  let server: TestServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('exports the documented defaults unchanged', function () {
    expect(defaults).to.deep.equal({ strict: true, ignoreStrictExceptions: false, overrideRemote: true });
  });

  it('reports the options in effect, all off, when none are passed', function () {
    const wrapped: any = ProxyWrap(net);
    const created = wrapped.createServer();
    const off = { strict: false, ignoreStrictExceptions: false, overrideRemote: false };
    expect(wrapped.options).to.deep.equal(off);
    expect(created.proxyOptions).to.deep.equal(off);
  });

  it('with no options, serves a connection that sends no PROXY header', async function () {
    server = await netServer();
    const reply = await exchange(server.port, ['hello']);
    expect(parseReport(reply)).to.include({ remoteAddress: '127.0.0.1', data: 'hello' });
    expect(server.rejections).to.have.length(0);
  });

  it('with no options, sets clientAddress from a PROXY header but leaves remoteAddress alone', async function () {
    server = await netServer();
    const reply = await exchange(server.port, [v1Proxied + 'hello']);
    expect(parseReport(reply)).to.include({
      remoteAddress: '127.0.0.1',
      clientAddress: client.address,
      clientPort: client.port,
      data: 'hello',
    });
  });

  it('with { strict: true } alone, leaves remoteAddress alone', async function () {
    server = await netServer({ strict: true });
    const reply = await exchange(server.port, [v1Proxied + 'hello']);
    expect(parseReport(reply)).to.include({ remoteAddress: '127.0.0.1', clientAddress: client.address });
  });

  it('with { strict: true } alone, drops a connection that sends no PROXY header', async function () {
    server = await netServer({ strict: true });
    const reply = await exchange(server.port, ['GET / HTTP/1.1\r\nHost: example.com\r\n\r\n']);
    expect(reply.data).to.equal('');
  });

  it('with { overrideRemote: true } alone, still serves a connection that sends no PROXY header', async function () {
    server = await netServer({ overrideRemote: true });
    const reply = await exchange(server.port, ['hello']);
    expect(parseReport(reply)).to.include({ remoteAddress: '127.0.0.1', data: 'hello' });
    const proxied = await exchange(server.port, [v1Proxied + 'hello']);
    expect(parseReport(proxied)).to.include({ remoteAddress: client.address, remotePort: client.port });
  });
});
