import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { Duplex, PassThrough } from 'node:stream';
import { test } from 'node:test';
import { attach } from '../src/attach';
import { proxyHeader } from '../src/socket';
import { delay, HOST, listen, runNode, turns, until, V1_HEADER, VISITOR } from './helpers';

const line = (address: string): Buffer => Buffer.from(`PROXY TCP4 ${address} 198.51.100.9 1111 443\r\n`, 'latin1');
const GET = Buffer.from('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n', 'latin1');
const LB = '203.0.113.9';

/** Code that reads the first chunk, passes the socket on and puts the chunk back, in the shapes multiplexers use. */
const PUT_BACK: Record<string, (socket: net.Socket, emit: () => void) => void> = {
  'once data, emit, unshift': (s, emit) =>
    s.once('data', (chunk: Buffer) => {
      emit();
      s.unshift(chunk);
    }),
  'once data, pause, emit, unshift, resume': (s, emit) =>
    s.once('data', (chunk: Buffer) => {
      s.pause();
      emit();
      s.unshift(chunk);
      s.resume();
    }),
  'readable read, emit, unshift': (s, emit) =>
    s.once('readable', () => {
      const chunk: Buffer | null = s.read();
      emit();
      if (chunk !== null) s.unshift(chunk);
    }),
  'once data, emit, nextTick unshift': (s, emit) =>
    s.once('data', (chunk: Buffer) => {
      emit();
      process.nextTick(() => s.unshift(chunk));
    }),
  'once data, pause, unshift, emit, nextTick resume': (s, emit) =>
    s.once('data', (chunk: Buffer) => {
      s.pause();
      s.unshift(chunk);
      emit();
      process.nextTick(() => s.resume());
    }),
};

/**
 * The load balancer's header comes first, the visitor's own bytes, which start with a header of their own, a little
 * later. Returns what the app saw, or the outcome.
 */
async function putBack(kind: 'net' | 'http', front: (socket: net.Socket, emit: () => void) => void): Promise<string[]> {
  const seen: string[] = [];
  const app =
    kind === 'net'
      ? net.createServer((s) => {
          let got = '';
          s.on('data', (chunk: Buffer) => (got += chunk.toString('latin1')));
          s.on('error', () => {});
          s.on('end', () => {
            seen.push(`${s.remoteAddress} ${JSON.stringify(got.slice(0, 20))}`);
            s.end();
          });
        })
      : http.createServer((req, res) => {
          seen.push(`${req.socket.remoteAddress} ${req.url}`);
          res.end();
        });
  attach(app, { from: HOST, headerTimeout: 1_000 });
  app.on('proxyProtocolError', (e: { code: string }) => seen.push(`error ${e.code}`));
  app.on('proxyProtocolDrop', (reason: string) => seen.push(`drop ${reason}`));
  app.on('clientError', (_e: Error, s: net.Socket) => {
    seen.push(`clientError ${s.remoteAddress}`);
    s.destroy();
  });
  const outer = net.createServer((s) => {
    s.on('error', () => {});
    front(s, () => app.emit('connection', s));
  });
  const port = await listen(outer);
  const client = net.connect(port, HOST);
  client.on('error', () => {});
  client.resume();
  await once(client, 'connect');
  client.write(line(LB));
  await delay(30);
  client.end(Buffer.concat([line('6.6.6.6'), kind === 'net' ? Buffer.from('hi') : GET]));
  await Promise.race([once(client, 'close'), delay(1_500)]);
  client.destroy();
  outer.close();
  app.close();
  return seen;
}

test("the header put back with unshift() by the code that passed the socket on is read, and the visitor's own bytes reach the app as data", async () => {
  const rows = Object.entries(PUT_BACK).flatMap(([name, front]) =>
    (['net', 'http'] as const).map(async (kind) => ({ name: `${kind}, ${name}`, seen: await putBack(kind, front) })),
  );
  for (const { name, seen } of await Promise.all(rows)) {
    // An http server can't parse the visitor's header as a request, as without the library.
    assert.deepEqual(seen, [name.startsWith('net') ? `${LB} "PROXY TCP4 6.6.6.6 1"` : `clientError ${LB}`], name);
  }
});

test("bytes that other code read and handed to the stream's listeners itself, instead of putting them back, close the socket as unsupported", async () => {
  for (const kind of ['net', 'http'] as const) {
    const seen = await putBack(kind, (s, emit) =>
      s.once('data', (chunk: Buffer) => {
        emit();
        s.emit('data', chunk);
      }),
    );
    assert.deepEqual(seen, ['error unsupported'], kind);
  }
});

test("a socket read before it was passed on, with what was read put back by the time the header's bytes are needed, is read; one never put back is closed as unsupported, saying why", async () => {
  const server = attach(net.createServer(), { from: HOST, headerTimeout: 200 });
  const outcomes: string[] = [];
  server.on('connection', (s: net.Socket) => outcomes.push(`handed on ${s.remoteAddress}`));
  server.on('proxyProtocolError', (e: Error & { code: string }) => outcomes.push(`error ${e.code}: ${e.message}`));
  const outer = net.createServer((s) => {
    s.on('error', () => {});
    s.once('data', (chunk: Buffer) => {
      s.pause();
      server.emit('connection', s);
      // the second connection's chunk is kept
      if (outcomes.length === 0) setTimeout(() => s.unshift(chunk), 20);
    });
  });
  const port = await listen(outer);
  for (let i = 0; i < 2; i++) {
    const client = net.connect(port, HOST);
    client.on('error', () => {});
    await once(client, 'connect');
    client.write(V1_HEADER);
    await Promise.race([once(client, 'close'), delay(400)]);
    client.destroy();
  }
  outer.close();
  assert.equal(outcomes.length, 2);
  assert.equal(outcomes[0], `handed on ${VISITOR.address}`);
  assert.match(outcomes[1]!, /^error unsupported: Other code read from the socket before the library could read its PROXY protocol header, and didn't put what it read back/);
});

const UNCOUNTED_ERROR = /^error unsupported: Other code read from the socket before the library read its PROXY protocol header, and as the socket doesn't count all the bytes it holds/;

test("a stream that doesn't count what it read and was read before it was passed on is closed as unsupported within the emit, emptied or not; one read only after is handed on", async () => {
  const outcomes: string[] = [];
  const server = attach(net.createServer(), { from: 'anywhere' });
  server.on('connection', () => outcomes.push('handed on'));
  server.on('proxyProtocolError', (e: Error & { code: string }) => outcomes.push(`error ${e.code}: ${e.message}`));
  const read = new PassThrough();
  read.write(Buffer.concat([V1_HEADER, Buffer.from('x')]));
  read.read(1);
  read.unshift(V1_HEADER.subarray(0, 1));
  server.emit('connection', read);
  assert.equal(outcomes.length, 1, 'put back');
  // with nothing more to come, so only the check as it arrives can refuse it
  const emptied = new PassThrough();
  emptied.write(V1_HEADER);
  emptied.read();
  server.emit('connection', emptied);
  assert.equal(outcomes.length, 2, 'emptied');
  const fresh = new PassThrough();
  server.emit('connection', fresh);
  fresh.write(Buffer.concat([V1_HEADER, Buffer.from('x')]));
  await turns();
  assert.equal(outcomes.length, 3);
  assert.match(outcomes[0]!, UNCOUNTED_ERROR);
  assert.match(outcomes[1]!, UNCOUNTED_ERROR);
  assert.equal(outcomes[2], 'handed on');
});

/** What an attached net server's app saw of a stream passed in, or the outcome, a few turns after `start` ran. */
async function passIn(start: (emit: (stream: Duplex) => void) => void): Promise<string[]> {
  const seen: string[] = [];
  const server = attach(net.createServer(), { from: 'anywhere', headerTimeout: 1_000 });
  server.on('connection', (s: net.Socket) => {
    let got = '';
    s.on('data', (chunk: Buffer) => (got += chunk.toString('latin1')));
    setImmediate(() => seen.push(`app ${s.remoteAddress} ${JSON.stringify(got.slice(0, 12))}`));
  });
  server.on('proxyProtocolError', (e: Error & { code: string }) => seen.push(`error ${e.code}: ${e.message}`));
  server.on('proxyProtocolDrop', (reason: string) => seen.push(`drop ${reason}`));
  start((stream) => server.emit('connection', stream));
  await turns(6);
  return seen;
}

const SPOOF = Buffer.concat([line(LB), line('6.6.6.6'), Buffer.from('hello, this is the payload')]);
const L = line(LB).length;
const CONSUMED_ERROR = /^error unsupported: Other code read from the socket before the library could read its PROXY protocol header, and didn't put what it read back/;

test("a stream whose count of bytes read doesn't cover what it holds, and that other code read the header from, is closed as unsupported; one that wasn't read is handed on", async () => {
  class Fixed extends Duplex {
    bytesRead = 0;
    override _read(): void {}
    override _write(_chunk: unknown, _encoding: string, callback: () => void): void {
      callback();
    }
  }
  const rows: Record<string, () => Duplex> = {
    'a net.Socket without a handle': () => new net.Socket(),
    'a stream whose bytesRead stays 0': () => new Fixed(),
  };
  for (const [name, make] of Object.entries(rows)) {
    const read = await passIn((emit) => {
      const stream = make();
      stream.push(SPOOF);
      stream.read(L);
      emit(stream);
    });
    assert.equal(read.length, 1, name);
    assert.match(read[0]!, UNCOUNTED_ERROR, name);
    const unread = await passIn((emit) => {
      const stream = make();
      stream.push(SPOOF);
      emit(stream);
    });
    assert.deepEqual(unread, [`app ${LB} "PROXY TCP4 6"`], `${name}, not read`);
  }
});

test('a socket whose first chunk a parent process read and sent along with the handle, put back by the child, is read there, as cluster sticky sessions do', async () => {
  const child = `
    const net = require('node:net');
    const { attach } = require('@kldzj/proxy-protocol');
    const server = attach(net.createServer((s) => {
      let got = '';
      s.on('data', (d) => (got += d));
      s.on('end', () => process.send(s.remoteAddress + ' ' + JSON.stringify(got)));
    }), { from: '127.0.0.1' });
    server.on('proxyProtocolError', (e) => process.send('error ' + e.code));
    process.on('message', (m, socket) => {
      socket.unshift(Buffer.from(m, 'base64'));
      server.emit('connection', socket);
    });
    process.send('ready');
  `;
  const result = await runNode(`
    const net = require('node:net');
    const { spawn } = require('node:child_process');
    const worker = spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    worker.once('message', () => {
      const front = net.createServer({ pauseOnConnect: false }, (s) => {
        s.once('data', (chunk) => {
          s.pause();
          worker.send(chunk.toString('base64'), s);
        });
      });
      front.listen(0, '127.0.0.1', () => {
        const c = net.connect(front.address().port, '127.0.0.1', () => {
          c.write('PROXY TCP4 203.0.113.7 198.51.100.9 51234 443\\r\\nfirst ');
          setTimeout(() => c.end('second'), 50);
        });
        c.on('error', () => {});
      });
      worker.on('message', (m) => {
        console.log(m);
        worker.kill();
        process.exit(0);
      });
    });
  `);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim(), '203.0.113.7 "first second"');
});

test('a socket whose first chunk other code read and put back twice, so that the count shows more than was read, is closed as unsupported', async () => {
  const seen: string[] = [];
  const server = attach(net.createServer(), { from: HOST, headerTimeout: 1_000 });
  server.on('connection', (s: net.Socket) => seen.push(`app ${s.remoteAddress}`));
  server.on('proxyProtocolError', (e: Error & { code: string }) => seen.push(`error ${e.code}: ${e.message}`));
  const outer = net.createServer((s) => {
    s.on('error', () => {});
    s.once('data', (chunk: Buffer) => {
      s.pause();
      const rest = chunk.subarray(L);
      s.unshift(rest);
      s.unshift(rest);
      server.emit('connection', s);
    });
  });
  const port = await listen(outer);
  const client = net.connect(port, HOST);
  client.on('error', () => {});
  await once(client, 'connect');
  client.write(SPOOF);
  await until(() => seen.length > 0);
  client.destroy();
  outer.close();
  assert.equal(seen.length, 1);
  assert.match(seen[0]!, UNCOUNTED_ERROR);
});

test("a stream without a count that other code reads while the library holds it, before the library's first read, is closed as unsupported", async () => {
  const rows: Record<string, (emit: (stream: Duplex) => void) => void> = {
    'read right after the bytes came': (emit) => {
      const stream = new PassThrough();
      emit(stream);
      stream.write(SPOOF);
      stream.read(L);
    },
    "read in a 'readable' listener added before the library's": (emit) => {
      const stream = new PassThrough();
      let done = false;
      stream.on('readable', () => {
        if (!done) {
          done = true;
          stream.read(L);
        }
      });
      emit(stream);
      stream.write(SPOOF);
    },
  };
  for (const [name, start] of Object.entries(rows)) {
    const seen = await passIn(start);
    assert.equal(seen.length, 1, name);
    assert.match(seen[0]!, UNCOUNTED_ERROR, name);
  }
});

test('a socket from which other code read a single byte before passing it on is closed as unsupported, saying why', async () => {
  const seen: string[] = [];
  const server = attach(net.createServer(), { from: HOST, headerTimeout: 1_000 });
  server.on('connection', (s: net.Socket) => seen.push(`app ${s.remoteAddress}`));
  server.on('proxyProtocolError', (e: Error & { code: string }) => seen.push(`error ${e.code}: ${e.message}`));
  const outer = net.createServer((s) => {
    s.on('error', () => {});
    s.once('readable', () => {
      s.read(1);
      server.emit('connection', s);
    });
  });
  const port = await listen(outer);
  const client = net.connect(port, HOST);
  client.on('error', () => {});
  await once(client, 'connect');
  client.write(V1_HEADER);
  await until(() => seen.length > 0);
  client.destroy();
  outer.close();
  assert.equal(seen.length, 1);
  assert.match(seen[0]!, CONSUMED_ERROR);
});

test("a strict server reads little of what an unlisted peer sent before it closes the socket, so code that passed it on hears little of it as 'data'", async () => {
  const server = attach(net.createServer(), { from: '10.0.0.0/8' });
  let heard = 0;
  let events = 0;
  const seen: string[] = [];
  server.on('connection', () => seen.push('app'));
  server.on('proxyProtocolError', (e: { code: string }) => seen.push(`${e.code} after ${heard <= 256 && events <= 4 ? 'at most 256 bytes in 4 events' : `${heard} bytes in ${events} events`}`));
  let passed: net.Socket | undefined;
  const outer = net.createServer((s) => {
    s.on('error', () => {});
    s.on('data', (chunk: Buffer) => {
      heard += chunk.length;
      events++;
    });
    s.pause();
    passed = s;
  });
  const port = await listen(outer);
  const client = net.connect(port, HOST);
  client.on('error', () => {});
  await once(client, 'connect');
  client.write(Buffer.alloc(4_000, 0x41));
  try {
    await until(() => passed?.readableLength === 4_000);
    server.emit('connection', passed);
    await until(() => seen.length > 0);
    await turns();
    assert.deepEqual(seen, ['untrusted after at most 256 bytes in 4 events']);
    assert.ok(heard <= 256 && events <= 4, `heard ${heard} bytes in ${events} events in all`);
  } finally {
    client.destroy();
    outer.close();
  }
});

test("emit('connection') returns false with no 'connection' listener and true with one, for a socket held and one handed on at once, as without the library", async () => {
  for (const listening of [false, true]) {
    for (const buffered of [false, true]) {
      const server = attach(net.createServer(), { from: 'anywhere' });
      if (listening) server.on('connection', () => {});
      const stream = new PassThrough();
      if (buffered) stream.write(V1_HEADER);
      assert.equal(server.emit('connection', stream), listening, `${listening ? 'a listener' : 'no listener'}, ${buffered ? 'handed on at once' : 'held'}`);
      if (!buffered) stream.write(V1_HEADER);
      await turns();
      stream.destroy();
    }
  }
});

test("a stream passed in after it ended and then failed is dropped as 'reset'", async () => {
  const seen = await passIn((emit) => {
    const stream = new PassThrough();
    stream.on('error', () => {});
    stream.end();
    stream.resume();
    stream.once('end', () => {
      stream.destroy(new Error('failed after its end'));
      emit(stream);
    });
  });
  assert.deepEqual(seen, ['drop reset']);
});

test("a socket refused as its header is handed on, as the code that passed it on made it decode text, still carries the peer's address", async () => {
  const seen: string[] = [];
  const server = attach(net.createServer(), { from: HOST });
  server.on('connection', () => seen.push('handed on'));
  server.on('proxyProtocolError', (e: Error & { code: string }, s: net.Socket) => {
    seen.push(`error ${e.code}: ${e.message.split(',')[0]}`, `${s.remoteAddress} ${s.clientAddress} ${proxyHeader(s)}`);
  });
  const outer = net.createServer((s) => {
    s.on('error', () => {});
    s.on('data', (chunk: Buffer) => {
      if (chunk.includes(0x0a)) s.setEncoding('utf8');
    });
    server.emit('connection', s);
  });
  const port = await listen(outer);
  const client = net.connect(port, HOST);
  client.on('error', () => {});
  await once(client, 'connect');
  client.write(Buffer.concat([V1_HEADER, Buffer.from('hello')]));
  await until(() => seen.length > 0);
  client.destroy();
  outer.close();
  assert.deepEqual(seen, ['error unsupported: The socket decodes what it reads into text or objects', `${HOST} undefined undefined`]);
});

test("a socket from an http server's 'upgrade' or 'connect' event goes through another attached server with the visitor's address if that http server is attached too, and is closed as unsupported if it isn't", async () => {
  const requests = {
    upgrade: 'GET /chat HTTP/1.1\r\nHost: localhost\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n',
    connect: 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n',
  };
  for (const [event, request] of Object.entries(requests)) {
    for (const attached of [true, false]) {
      const seen: string[] = [];
      const inner = attach(net.createServer(), { from: HOST });
      inner.on('connection', (s: net.Socket) => seen.push(`handed on ${s.remoteAddress}`));
      inner.on('proxyProtocolError', (e: Error & { code: string }) => seen.push(`error ${e.code}`));
      const front = http.createServer();
      if (attached) attach(front, { from: HOST });
      let passed = false;
      front.on(event, (_req: http.IncomingMessage, socket: net.Socket) => {
        passed = true;
        inner.emit('connection', socket);
      });
      const port = await listen(front);
      const client = net.connect(port, HOST);
      client.on('error', () => {});
      await once(client, 'connect');
      client.write(attached ? Buffer.concat([V1_HEADER, Buffer.from(request)]) : request);
      await until(() => passed);
      // what the read socket gets next shows the library that the request wasn't put back
      client.write('hello');
      await until(() => seen.length > 0);
      await turns();
      client.destroy();
      front.close();
      const label = `${event}, ${attached ? 'attached' : 'without the library'}`;
      assert.deepEqual(seen, [attached ? `handed on ${VISITOR.address}` : 'error unsupported'], label);
    }
  }
});

test("emit('connection') returns true when the app's only listener was added with once(), whether the header is in or comes later", async () => {
  for (const buffered of [true, false]) {
    const server = attach(net.createServer(), { from: 'anywhere' });
    let handed = 0;
    server.once('connection', () => handed++);
    const stream = new PassThrough();
    if (buffered) stream.write(V1_HEADER);
    assert.equal(server.emit('connection', stream), true, buffered ? 'buffered' : 'held');
    if (!buffered) stream.write(V1_HEADER);
    await turns();
    assert.equal(handed, 1);
    assert.equal(server.listenerCount('connection'), 0);
  }
});

test("the first 'data' comes after the app's 'connection' listeners return and after 'resume', as without the library", async () => {
  const order = async (attached: boolean, held: boolean): Promise<string[]> => {
    const steps: string[] = [];
    const server = net.createServer((s) => {
      steps.push('connection');
      process.nextTick(() => steps.push('tick'));
      s.on('resume', () => steps.push('resume'));
      s.on('data', (chunk: Buffer) => steps.push(`data ${chunk}`));
      steps.push('returned');
    });
    if (attached) attach(server, { from: 'anywhere' });
    const stream = new Duplex({ read() {}, write: (_chunk, _encoding, done) => done() });
    const sent = Buffer.concat([attached ? V1_HEADER : Buffer.alloc(0), Buffer.from('A')]);
    if (!held) stream.push(sent);
    server.emit('connection', stream);
    if (held) stream.push(sent);
    await turns();
    stream.destroy();
    return steps;
  };
  const plain = await order(false, false);
  assert.deepEqual(plain, ['connection', 'returned', 'tick', 'resume', 'data A']);
  assert.deepEqual(await order(true, false), plain);
  assert.deepEqual(await order(true, true), plain);
});

test("the library leaves nothing on a socket it handed on but the visitor's address, and while it holds one listens only for 'readable', 'error', 'end' and 'close'", async () => {
  const server = attach(net.createServer(), { from: HOST });
  const events = ['readable', 'error', 'end', 'close', 'data', 'pause', 'resume', 'finish', 'drain', 'timeout'] as const;
  type Listeners = Record<string, Function[]>;
  const listeners = (s: net.Socket): Listeners => Object.fromEntries(events.map((event) => [event, s.listeners(event)]));
  const minus = (a: Listeners, b: Listeners): Record<string, number> => Object.fromEntries(events.map((event) => [event, a[event]!.filter((f) => !b[event]!.includes(f)).length]));
  let before: { names: string[]; symbols: symbol[]; listeners: Listeners } | undefined;
  let holding: Listeners | undefined;
  let others: Listeners | undefined;
  let after: typeof before;
  const outer = net.createServer((s) => {
    before = { names: Object.getOwnPropertyNames(s), symbols: Object.getOwnPropertySymbols(s), listeners: listeners(s) };
    server.emit('connection', s);
    holding = listeners(s);
    // what Node's diagnostics channel subscribers in the test helpers add as the emit returns
    process.nextTick(() => (others = listeners(s)));
  });
  server.on('connection', (s: net.Socket) => {
    after = { names: Object.getOwnPropertyNames(s), symbols: Object.getOwnPropertySymbols(s), listeners: listeners(s) };
  });
  const port = await listen(outer);
  const client = net.connect(port, HOST);
  client.on('error', () => {});
  await once(client, 'connect');
  await delay(20);
  client.write(V1_HEADER);
  await delay(50);
  client.destroy();
  outer.close();
  server.close();
  assert.ok(before && holding && others && after);
  assert.deepEqual(minus(holding, before.listeners), { readable: 1, error: 1, end: 1, close: 1, data: 0, pause: 0, resume: 0, finish: 0, drain: 0, timeout: 0 });
  const kept = Object.fromEntries(events.map((event) => [event, [...before!.listeners[event]!, ...others![event]!.filter((f) => !holding![event]!.includes(f))]]));
  assert.deepEqual(minus(after.listeners, kept), Object.fromEntries(events.map((event) => [event, 0])));
  assert.deepEqual(minus(kept, after.listeners), Object.fromEntries(events.map((event) => [event, 0])));
  assert.deepEqual(after.symbols, before.symbols);
  // Node caches the peer's address as _peername once something reads remoteAddress, as the library does at arrival.
  assert.deepEqual(
    after.names.filter((name) => !before!.names.includes(name) && name !== '_peername').sort(),
    ['clientAddress', 'clientPort', 'proxyAddress', 'proxyPort', 'remoteAddress', 'remoteFamily', 'remotePort'],
  );
  assert.deepEqual(before.names.filter((name) => !after!.names.includes(name)), []);
});

test("the library's mark symbols that other code puts on a socket mean nothing where copies share a registry: the socket is read", async () => {
  const server = attach(net.createServer(), { from: 'anywhere' });
  const seen: string[] = [];
  server.on('connection', (s: net.Socket) => seen.push(`handed on ${s.remoteAddress}`));
  server.on('proxyProtocolError', (e: { code: string }) => seen.push(`error ${e.code}`));
  const stream = new PassThrough();
  for (const name of ['read', 'taken']) Object.defineProperty(stream, Symbol.for(`@kldzj/proxy-protocol ${name}`), { value: true });
  server.emit('connection', stream);
  stream.write(V1_HEADER);
  await turns();
  assert.deepEqual(seen, [`handed on ${VISITOR.address}`]);
});

// Node's address getters cache what they read on the socket, and throw on one sealed before then. A remoteAddress of the
// socket's own answers the library's check of the peer, but Node's getters still throw. In a process of its own, where
// no helper's channel subscriber makes Node.js read the addresses.
test("a socket sealed before Node.js read its addresses, with or without a remoteAddress of its own, passed into an attached net, http or http2 server, is closed as unsupported whatever its header and the server's options, and emit doesn't throw", async () => {
  const result = await runNode(`
    const net = require('node:net');
    const http = require('node:http');
    const http2 = require('node:http2');
    const { attach } = require('@kldzj/proxy-protocol');
    const KINDS = { net: () => net.createServer(), http: () => http.createServer(), http2: () => http2.createServer() };
    const OPTIONS = {
      listed: { from: '127.0.0.1' },
      anywhere: { from: 'anywhere' },
      'unlisted, strict on': { from: '192.0.2.0/24' },
      'unlisted, strict: false': { from: '192.0.2.0/24', strict: false },
    };
    const HOW = { sealed: Object.seal, 'made to take no new properties': Object.preventExtensions };
    const OWN = { 'nothing of its own': false, 'its own remoteAddress': true };
    const HEADERS = { 'v1 with addresses': 'PROXY TCP4 203.0.113.7 198.51.100.9 51234 443\\r\\n', 'v1 UNKNOWN': 'PROXY UNKNOWN\\r\\n', 'no header': '' };
    const uncaught = [];
    process.on('uncaughtException', (e) => uncaught.push(e.constructor.name + ': ' + e.message));
    async function row(kind, options, how, own, header) {
      const seen = [];
      const server = attach(KINDS[kind](), { ...OPTIONS[options], headerTimeout: 200 });
      server.on('connection', () => seen.push('handed on'));
      server.on('proxyProtocolError', (e) => seen.push('error ' + e.code + ': ' + e.message));
      server.on('proxyProtocolDrop', (reason) => seen.push('drop ' + reason));
      const front = net.createServer((s) => {
        s.on('error', () => {});
        if (OWN[own]) Object.defineProperty(s, 'remoteAddress', { value: '127.0.0.1', configurable: true });
        HOW[how](s);
        try {
          seen.push('emit returned ' + server.emit('connection', s));
        } catch (e) {
          seen.push('emit threw ' + e.constructor.name);
        }
      });
      await new Promise((resolve) => front.listen(0, '127.0.0.1', resolve));
      const c = net.connect(front.address().port, '127.0.0.1', () => HEADERS[header] && c.write(HEADERS[header]));
      c.on('error', () => {});
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 300);
        c.once('close', () => { clearTimeout(timer); resolve(); });
      });
      c.destroy();
      front.close();
      server.close();
      return seen;
    }
    (async () => {
      const results = {};
      for (const kind of Object.keys(KINDS)) {
        for (const options of Object.keys(OPTIONS)) {
          for (const how of Object.keys(HOW)) {
            for (const own of Object.keys(OWN)) {
              for (const header of Object.keys(HEADERS)) {
                results[[kind, options, how, own, header].join(', ')] = await row(kind, options, how, own, header);
              }
            }
          }
        }
      }
      console.log(JSON.stringify({ results, uncaught }));
      process.exit(0);
    })();
  `);
  assert.equal(result.stderr, '');
  const { results, uncaught } = JSON.parse(result.stdout) as { results: Record<string, string[]>; uncaught: string[] };
  assert.deepEqual(uncaught, []);
  assert.equal(Object.keys(results).length, 3 * 4 * 2 * 2 * 3);
  for (const [row, seen] of Object.entries(results)) {
    assert.equal(seen.length, 2, `${row}: ${seen.join(' | ')}`);
    assert.equal(seen[0], 'emit returned true', row);
    // The message is about this socket and this server, which has no TLS socket to link, whatever its options.
    assert.match(seen[1]!, /^error unsupported: .*as code made it take no new properties before Node\.js read them\. Pass the socket in before sealing it\.$/, row);
    assert.doesNotMatch(seen[1]!, /TLS/, row);
  }
});

// Node.js throws later from its own code on a frozen socket that is closed, so these servers let emit throw at once. In a
// process of its own, where no helper's channel subscriber makes Node.js read the addresses.
test('a frozen socket passed into an attached net, http or http2 server makes emit throw if Node.js has yet to read its remote address, and goes to the server as before if strict: false lets it through after', async () => {
  const result = await runNode(`
    const net = require('node:net');
    const http = require('node:http');
    const http2 = require('node:http2');
    const { attach } = require('@kldzj/proxy-protocol');
    const KINDS = { net: () => net.createServer(), http: () => http.createServer(), http2: () => http2.createServer() };
    const OPTIONS = { listed: { from: '127.0.0.1' }, 'unlisted, strict: false': { from: '192.0.2.0/24', strict: false } };
    const READ = { 'nothing read': () => {}, 'remote address read': (s) => s.remoteAddress };
    const uncaught = [];
    process.on('uncaughtException', (e) => uncaught.push(e.constructor.name + ': ' + e.message));
    async function row(kind, options, read) {
      const seen = [];
      const server = attach(KINDS[kind](), { ...OPTIONS[options], headerTimeout: 200 });
      server.on('connection', () => seen.push('handed on'));
      server.on('proxyProtocolError', (e) => seen.push('error ' + e.code));
      const front = net.createServer((s) => {
        s.on('error', () => {});
        READ[read](s);
        Object.freeze(s);
        try {
          seen.push('emit returned ' + server.emit('connection', s));
        } catch (e) {
          seen.push('emit threw ' + e.constructor.name);
        }
      });
      await new Promise((resolve) => front.listen(0, '127.0.0.1', resolve));
      const c = net.connect(front.address().port, '127.0.0.1', () => c.write('PROXY UNKNOWN\\r\\n'));
      c.on('error', () => {});
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 300);
        c.once('close', () => { clearTimeout(timer); resolve(); });
      });
      c.destroy();
      front.close();
      server.close();
      return seen.join(' | ');
    }
    (async () => {
      const results = {};
      for (const kind of Object.keys(KINDS)) {
        for (const options of Object.keys(OPTIONS)) {
          for (const read of Object.keys(READ)) {
            // A listed peer's frozen socket is closed, which makes Node.js throw later.
            if (options === 'listed' && read !== 'nothing read') continue;
            results[kind + ', ' + options + ', ' + read] = await row(kind, options, read);
          }
        }
      }
      console.log(JSON.stringify({ results, uncaught }));
      process.exit(0);
    })();
  `);
  assert.equal(result.stderr, '');
  const { results, uncaught } = JSON.parse(result.stdout) as { results: Record<string, string>; uncaught: string[] };
  assert.deepEqual(uncaught, []);
  const expected: Record<string, string> = {};
  for (const kind of ['net', 'http', 'http2']) {
    expected[`${kind}, listed, nothing read`] = 'emit threw TypeError';
    expected[`${kind}, unlisted, strict: false, nothing read`] = 'emit threw TypeError';
    // Node's http code throws on it once it has it.
    expected[`${kind}, unlisted, strict: false, remote address read`] = kind === 'net' ? 'handed on | emit returned true' : 'emit threw TypeError';
  }
  assert.deepEqual(results, expected);
});

// A socket whose addresses Node.js read before it was sealed goes on as before.
test('a socket sealed after Node.js read its addresses is read as before: closed as unsupported if the header has addresses for it, handed on if not', async () => {
  const result = await runNode(`
    const net = require('node:net');
    const { attach } = require('@kldzj/proxy-protocol');
    const HEADERS = { 'v1 with addresses': 'PROXY TCP4 203.0.113.7 198.51.100.9 51234 443\\r\\n', 'v1 UNKNOWN': 'PROXY UNKNOWN\\r\\n' };
    async function row(header) {
      const seen = [];
      const server = attach(net.createServer(), { from: '127.0.0.1', headerTimeout: 200 });
      server.on('connection', (s) => seen.push('handed on ' + s.remoteAddress));
      server.on('proxyProtocolError', (e) => seen.push('error ' + e.code + ': ' + e.message.split(',')[0]));
      const front = net.createServer((s) => {
        s.on('error', () => {});
        void [s.remoteAddress, s.localAddress];
        Object.seal(s);
        seen.push('emit returned ' + server.emit('connection', s));
      });
      await new Promise((resolve) => front.listen(0, '127.0.0.1', resolve));
      const c = net.connect(front.address().port, '127.0.0.1', () => c.write(HEADERS[header]));
      c.on('error', () => {});
      await new Promise((resolve) => setTimeout(resolve, 150));
      c.destroy();
      front.close();
      server.close();
      return seen.join(' | ');
    }
    (async () => {
      const results = {};
      for (const header of Object.keys(HEADERS)) results[header] = await row(header);
      console.log(JSON.stringify(results));
      process.exit(0);
    })();
  `);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    'v1 with addresses': "emit returned true | error unsupported: The socket can't take the visitor's address from the PROXY protocol header",
    'v1 UNKNOWN': 'emit returned true | handed on 127.0.0.1',
  });
});
