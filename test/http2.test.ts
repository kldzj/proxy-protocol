import assert from 'node:assert/strict';
import { once } from 'node:events';
import http2 from 'node:http2';
import type net from 'node:net';
import { test } from 'node:test';
import { attach, inspectState } from '../src/attach';
import type { ProxyHeader } from '../src/header';
import type { Options } from '../src/options';
import { decide } from '../src/parse';
import { proxyHeader } from '../src/socket';
import {
  bounded,
  bytewise,
  close,
  connectionCount,
  HOST,
  LISTED,
  listen,
  prefixed,
  readAll,
  send,
  serverRead,
  until,
  V1_HEADER,
  V2_HEADER,
  VISITOR,
  VISITOR6,
} from './helpers';

const EMPTY = Buffer.alloc(0);

const HEADERS = [
  { name: 'v1', header: V1_HEADER, visitor: VISITOR },
  { name: 'v2', header: V2_HEADER, visitor: VISITOR6 },
];

interface Seen {
  where: string;
  remoteAddress: string | undefined;
  remotePort: number | undefined;
  header: ProxyHeader | undefined;
  links: number;
}

interface H2cServed {
  server: http2.Http2Server;
  port: number;
  seen: Seen[];
  close(): Promise<void>;
}

interface Answer {
  status: number;
  body: { remoteAddress?: string; remotePort?: number; path?: string };
}

function parsed(bytes: Buffer): ProxyHeader {
  const decision = decide(bytes);
  assert.equal(decision.kind, 'header');
  return (decision as { header: ProxyHeader }).header;
}

/** An h2c server whose app answers with the address it saw, attached unless `options` is null. */
async function serveH2c(options: Options | null): Promise<H2cServed> {
  const seen: Seen[] = [];
  const look = (where: string, socket: net.Socket) => {
    seen.push({ where, remoteAddress: socket.remoteAddress, remotePort: socket.remotePort, header: proxyHeader(socket), links: inspectState(server)?.links ?? 0 });
  };
  const server = http2.createServer((req, res) => {
    look('req.socket', req.socket);
    look('stream.session.socket', req.stream.session!.socket);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ remoteAddress: req.socket.remoteAddress, remotePort: req.socket.remotePort, path: req.url }));
  });
  if (options !== null) attach(server, options);
  const port = await listen(server);
  return { server, port, seen, close: () => bounded(close(server, port), 5_000, 'the h2c server to close') };
}

/** Connects, sends `before` as separate reads, then opens an h2c session with `prefix` in front of its preface and makes `requests` requests. */
async function exchange(s: H2cServed, before: Buffer[], prefix: Buffer = EMPTY, requests = 1): Promise<Answer[]> {
  const client = await send(s.port, []);
  // wrapped first: an h2c server sends its SETTINGS once the header is read, before the client session exists
  const stream = prefixed(client.socket, prefix);
  let total = 0;
  for (const chunk of before) {
    await new Promise<void>((resolve) => client.socket.write(chunk, () => resolve()));
    total += chunk.length;
    await serverRead(client.socket, total);
  }
  const session = http2.connect(`http://localhost:${s.port}`, { createConnection: () => stream });
  session.on('error', () => {});
  try {
    const answers: Answer[] = [];
    for (let i = 0; i < requests; i++) {
      const request = session.request({ ':path': `/request-${i}` });
      request.end();
      const [[headers], body] = await bounded(Promise.all([once(request, 'response'), readAll(request)]), 10_000, 'the h2c response');
      answers.push({ status: Number((headers as http2.IncomingHttpHeaders)[':status']), body: JSON.parse(body.toString()) });
    }
    return answers;
  } finally {
    session.destroy();
    client.socket.destroy();
  }
}

/** Checks one request's answer and what the app saw of both sockets. */
function sawVisitor(s: H2cServed, from: number, answers: Answer[], visitor: { address: string; port: number }, header: ProxyHeader, what: string): void {
  assert.deepEqual(answers, [{ status: 200, body: { remoteAddress: visitor.address, remotePort: visitor.port, path: '/request-0' } }], what);
  const views = s.seen.slice(from);
  assert.deepEqual(views.map((view) => view.where), ['req.socket', 'stream.session.socket'], what);
  for (const view of views) {
    assert.equal(view.remoteAddress, visitor.address, `${what}, ${view.where}`);
    assert.equal(view.remotePort, visitor.port, `${what}, ${view.where}`);
    assert.deepEqual(view.header, header, `${what}, ${view.where}`);
    assert.equal(view.links, 0, `${what}, ${view.where}: h2c needs no link`);
  }
}

for (const { name, header, visitor } of HEADERS) {
  const expected = parsed(header);

  test(`h2c: a ${name} header and the client preface in one chunk`, async () => {
    const s = await serveH2c({ from: LISTED });
    try {
      sawVisitor(s, 0, await exchange(s, [], header), visitor, expected, 'one chunk');
    } finally {
      await s.close();
    }
  });

  test(`h2c: a ${name} header split at every byte boundary, then the client preface`, async () => {
    const s = await serveH2c({ from: LISTED });
    try {
      for (let i = 1; i <= header.length; i++) {
        const from = s.seen.length;
        sawVisitor(s, from, await exchange(s, [header.subarray(0, i)], header.subarray(i)), visitor, expected, `split at ${i}`);
      }
    } finally {
      await s.close();
    }
  });

  test(`h2c: a ${name} header one byte at a time, then the client preface`, async () => {
    const s = await serveH2c({ from: LISTED });
    try {
      sawVisitor(s, 0, await exchange(s, bytewise(header)), visitor, expected, 'one byte at a time');
    } finally {
      await s.close();
    }
  });
}

test('h2c, strict off: a session without a header works as on a server without the library', async () => {
  const lib = await serveH2c({ from: LISTED, strict: false });
  const control = await serveH2c(null);
  try {
    const withLib = await exchange(lib, [], EMPTY, 3);
    const without = await exchange(control, [], EMPTY, 3);
    const comparable = (answers: Answer[]) => answers.map(({ status, body }) => ({ status, remoteAddress: body.remoteAddress, path: body.path }));
    assert.deepEqual(comparable(withLib), comparable(without));
    assert.deepEqual(comparable(withLib).map((answer) => answer.remoteAddress), [HOST, HOST, HOST]);
    assert.ok(lib.seen.every((view) => view.header === undefined && view.remoteAddress === HOST));
    await until(async () => (await connectionCount(lib.server)) === 0);
    assert.deepEqual(inspectState(lib.server), { pending: 0, links: 0 });
  } finally {
    await lib.close();
    await control.close();
  }
});
