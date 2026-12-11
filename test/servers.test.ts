import net, { Socket } from 'net';
import { expect } from 'chai';
import ProxyWrap from '../src';
import { client, listen, parseReport, v1Proxied } from './helpers';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A net server from `wrapped` that answers each connection with its report once the client half-closes.
function reporter(wrapped: any) {
  return wrapped.createServer({ allowHalfOpen: true }, (socket: Socket) => {
    const received: Buffer[] = [];
    socket.on('data', (data) => received.push(data));
    socket.on('end', () =>
      socket.end(JSON.stringify({ clientAddress: (socket as any).clientAddress, data: Buffer.concat(received).toString() }))
    );
  });
}

// Connects and writes `first`, and returns the socket and a promise of everything the server sends back.
async function open(port: number, first: string) {
  const socket = net.connect(port, '127.0.0.1');
  const received: Buffer[] = [];
  const reply = new Promise<string>((resolve) => {
    socket.on('data', (data) => received.push(data));
    socket.on('close', () => resolve(Buffer.concat(received).toString()));
  });
  socket.on('error', () => undefined);
  await new Promise((resolve) => socket.once('connect', resolve));
  if (first) socket.write(first);
  await delay(25);
  return { socket, reply };
}

describe('a connection that fails before its PROXY header is complete', function () {
  this.timeout(10000);

  it("is closed and emits 'close' to listeners added after the server was made", async function () {
    const server = reporter(ProxyWrap(net, { strict: true, overrideRemote: true }));
    const closed: string[] = [];
    server.on('connection', (socket: Socket) => {
      const peer = socket.remoteAddress as string;
      socket.on('close', () => closed.push(peer));
    });
    const port = await listen(server);
    try {
      // a reset before any data, and a reset in the middle of a header
      for (const first of ['', v1Proxied.slice(0, 15)]) {
        const { socket } = await open(port, first);
        (socket as any).resetAndDestroy();
      }
      for (let i = 0; i < 40 && closed.length < 2; i++) await delay(25);
      expect(closed).to.deep.equal(['127.0.0.1', '127.0.0.1']);
    } finally {
      server.close();
    }
  });
});

describe('servers made from one wrapped module', function () {
  this.timeout(10000);

  it('closing one server leaves connections to another alone', async function () {
    const wrapped = ProxyWrap(net, { strict: true, overrideRemote: true });
    const a = reporter(wrapped);
    const b = reporter(wrapped);
    await listen(a);
    const port = await listen(b);
    try {
      // a connection to b that is still waiting for the rest of its header
      const { socket, reply } = await open(port, v1Proxied.slice(0, 15));
      await new Promise((resolve) => a.close(resolve));
      socket.end(v1Proxied.slice(15) + 'hello');
      expect(parseReport({ data: await reply, closed: 'end' })).to.deep.equal({ clientAddress: client.address, data: 'hello' });
    } finally {
      b.close();
    }
  });

  it('keeps one bookkeeping listener per server however many connections close', async function () {
    const server = reporter(ProxyWrap(net, { strict: true, overrideRemote: true }));
    const port = await listen(server);
    try {
      const before = server.listenerCount('proxiedConnection');
      for (let i = 0; i < 3; i++) {
        const { socket, reply } = await open(port, v1Proxied);
        socket.end('x');
        await reply;
      }
      expect(server.listenerCount('proxiedConnection')).to.equal(before);
    } finally {
      server.close();
    }
  });
});
