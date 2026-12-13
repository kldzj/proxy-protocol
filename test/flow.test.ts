import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { attach } from '../src/attach';
import {
  APPS,
  type AppKind,
  type AppView,
  direct,
  FRONTS,
  HEADER,
  httpRequest,
  MARKS,
  type Mark,
  type Mutation,
  type PassOptions,
  passed,
  request,
  type Shape,
  SHAPES,
  secure,
  type Source,
  stream,
  type TlsKind,
} from './flow';
import { HOST } from './helpers';

// Each row runs plain Node and the library side by side, now, and compares what the app saw. Nothing is pinned.

/** Runs the tasks, `limit` at a time, and returns their results in order. */
async function all<T>(tasks: (() => Promise<T>)[], limit = 120): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

const markName = (mark: Mark): string => (mark === undefined ? 'default mark' : `mark ${mark}`);

function differences<T>(rows: { name: string; expected: T; actual: T }[]): string[] {
  return rows.filter(({ expected, actual }) => JSON.stringify(expected) !== JSON.stringify(actual)).map(({ name, expected, actual }) => `${name}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
}

// what an app sees, without what the socket buffered as it got it, which differs by design
const seen = ({ buffered: _, ...view }: AppView): Omit<AppView, 'buffered'> => view;

test('a socket the server accepts itself: every app sees what it would without the library and without the header', async () => {
  const rows = APPS.flatMap((kind) => SHAPES.flatMap((shape) => MARKS.map((mark) => ({ kind, shape, mark }))));
  const results = await all(rows.map(({ kind, shape, mark }) => async () => {
    const [plain, attached] = await Promise.all([direct(kind, false, shape, mark), direct(kind, true, shape, mark)]);
    return { name: `${kind}, ${shape}, ${markName(mark)}`, expected: seen(plain), actual: seen(attached) };
  }));
  assert.deepEqual(differences(results), []);
  // a row that saw nothing would compare equal and prove nothing
  for (const { name, expected } of results) assert.ok(expected.got.length + expected.left.length > 0, name);
});

test("a socket the server accepts itself: the app's 'data' chunks are those it would get without the library and without the header", async () => {
  const chunks = async (attached: boolean, mark: Mark, size: number): Promise<number[]> => {
    const sizes: number[] = [];
    let ended: () => void;
    const end = new Promise<void>((resolve) => (ended = resolve));
    const server = net.createServer(mark === undefined ? {} : { highWaterMark: mark }, (socket) => {
      socket.on('data', (chunk: Buffer) => sizes.push(chunk.length));
      socket.on('end', () => ended());
    });
    if (attached) attach(server, { from: HOST });
    server.listen(0, HOST);
    await once(server, 'listening');
    const client = net.connect((server.address() as net.AddressInfo).port, HOST);
    client.on('error', () => {});
    await once(client, 'connect');
    client.end(Buffer.concat([attached ? HEADER : Buffer.alloc(0), Buffer.alloc(size, 'x')]));
    await end;
    client.destroy();
    server.close();
    return sizes;
  };
  for (const mark of [undefined, 16, 1] as Mark[]) {
    for (const size of [1, 17, 1000]) {
      const plain = await chunks(false, mark, size);
      assert.deepEqual(await chunks(true, mark, size), plain, `${markName(mark)}, ${size} bytes`);
    }
  }
});

async function comparePassed(rows: { front: string; kind: AppKind; shape: Shape; options?: PassOptions }[]): Promise<string[]> {
  const results = await all(rows.map(({ front, kind, shape, options = {} }) => async () => {
    const pass = FRONTS[front]!;
    const [library, relayed, plain] = await Promise.all([passed(pass, kind, 'library', shape, options), passed(pass, kind, 'relay', shape, options), passed(pass, kind, 'plain', shape, options)]);
    const name = `${front}, ${kind}, ${shape}${options.loose ? ', strict: false without a header' : ''}${options.mark === undefined ? '' : `, front ${markName(options.mark)}`}`;
    const rows = [{ name: `${name}: app`, expected: seen(relayed.app) as unknown, actual: seen(library.app) as unknown }];
    // Without a header the library reads the first bytes and puts them back, which the passing code's listeners hear
    // twice, as the README lists.
    // An app that puts a byte of its own first does so before the header without the library, and after it with. One
    // that decodes text changes what the passing code hears from the moment it gets the socket, which comes later with
    // the library, so it is compared with plain code that reads the header first.
    const own = (heard: string): string => (kind === 'prefix' ? heard.replace('#', '') : heard);
    const expected = kind === 'setEncoding' ? relayed.heard : plain.heard;
    if (!options.loose) rows.push({ name: `${name}: passing code`, expected: own(expected), actual: own(library.heard) });
    return rows;
  }));
  return differences(results.flat());
}

// apps that read at once, late, through their own buffer, or not at all
const SOME_APPS: AppKind[] = ['data', 'setEncoding', 'readableLoop', 'resumeDrain', 'prefix', 'tickData', 'lateData', 'neverRead'];

test('a socket passed in: the app sees what plain code that reads the header first gives it, and the code that passed it on hears the bytes off the wire', async () => {
  const rows = Object.keys(FRONTS).flatMap((front) => (front === 'emit at once' || front === 'listens, emit at once' ? APPS : SOME_APPS).flatMap((kind) => SHAPES.map((shape) => ({ front, kind, shape }))));
  assert.deepEqual(await comparePassed(rows), []);
});

test('a socket passed in by a front at highWaterMark 0 or 1, or to a server with strict: false and no header, compares the same', async () => {
  const fronts = ['emit at once', 'listens, emit at once', 'listens and reads past nothing, emit', 'once data, pause, unshift, emit', 'once data, pause, emit, unshift, resume later', 'paused and listens, emit, resume later'];
  const kinds: AppKind[] = ['data', 'setEncoding', 'readableLoop', 'resumeDrain', 'lateData', 'tickData', 'neverRead'];
  const variants: PassOptions[] = [{ mark: 0 }, { mark: 1 }, { loose: true }];
  const rows = fronts.flatMap((front) => kinds.flatMap((kind) => variants.map((options) => ({ front, kind, shape: 'together' as Shape, options }))));
  assert.deepEqual(await comparePassed(rows), []);
});

test('streams that are no sockets: duplexPair and custom streams, in pieces and at any mark, give the app what plain code that reads the header first does', async () => {
  const sources: Source[] = ['pair', 'sync', 'async', 'direct push', 'unshift', 'bypass', 'latin1', 'base64'];
  const rows = sources.flatMap((source) => SOME_APPS.flatMap((kind) => MARKS.flatMap((mark) => [2, 15].map((pieces) => ({ source, kind, mark, pieces })))));
  const results = await all(rows.map(({ source, kind, mark, pieces }) => async () => {
    const [library, relayed] = await Promise.all([stream(source, kind, 'library', mark, pieces), stream(source, kind, 'relay', mark, pieces)]);
    return { name: `${source}, ${kind}, ${markName(mark)}, ${pieces} pieces`, expected: seen(relayed), actual: seen(library) };
  }), rows.length);
  assert.deepEqual(differences(results), []);
});

test('http: the request, every header with Host among them, the body and the status are what they would be without the library', async () => {
  const rows = SHAPES.map((shape) => async () => {
    const [plain, attached, front, relayed, library] = await Promise.all([
      httpRequest(false, shape, 'direct'),
      httpRequest(true, shape, 'direct'),
      // a front that pauses the socket as it passes it on and resumes it later
      httpRequest(false, shape, 'plain'),
      httpRequest(false, shape, 'relay'),
      httpRequest(true, shape, 'library'),
    ]);
    assert.equal(plain.status, 'HTTP/1.1 200 OK', shape);
    assert.equal(front.status, 'HTTP/1.1 200 OK', shape);
    return [
      { name: `${shape}, accepted`, expected: plain, actual: attached },
      { name: `${shape}, passed in paused`, expected: front, actual: library },
      { name: `${shape}, passed in paused, as plain code that reads the header first`, expected: relayed, actual: library },
    ];
  });
  assert.deepEqual(differences<unknown>((await all(rows)).flat()), []);
});

test('tls, https, h2 and h2c: the handshake and the request go through, and a raw listener hears what the socket buffered as it got it', async () => {
  const kinds: TlsKind[] = ['tls', 'https', 'h2', 'h2c'];
  const rows = kinds.flatMap((kind) => (['together', 'apart'] as const).map((shape) => async () => {
    const [plain, attached] = await Promise.all([secure(kind, false, shape), secure(kind, true, shape)]);
    assert.equal(plain.answer, 'answered', kind);
    // Node's TLS socket and HTTP/2 session read what the raw socket buffers through its stream, which the README lists
    return { name: `${kind}, ${shape}`, expected: { answer: plain.answer, heard: plain.heard + attached.buffered }, actual: { answer: attached.answer, heard: attached.heard } };
  }));
  const results = await all(rows);
  assert.deepEqual(differences(results), []);
  assert.ok(results.some(({ name, actual }) => name.endsWith('together') && actual.heard > 0), 'a header with the first bytes leaves them buffered');
});

test('tls, https, h2 and h2c on a socket passed in: the handshake goes through, and code that listens or pipes hears the header and what the socket buffered', async () => {
  const kinds: TlsKind[] = ['tls', 'https', 'h2', 'h2c'];
  const fronts = ['emit at once', 'sniff with readable, emit', 'listens, emit at once', 'pipe, emit', 'emit, pipe', 'once data, pause, unshift, emit'];
  // fronts that hear nothing of their own
  const deaf = ['emit at once', 'sniff with readable, emit', 'once data, pause, unshift, emit'];
  const rows = kinds.flatMap((kind) => fronts.flatMap((front) => (['together', 'apart'] as const).map((shape) => async () => {
    const [plain, attached] = await Promise.all([secure(kind, false, shape, FRONTS[front]), secure(kind, true, shape, FRONTS[front])]);
    assert.equal(plain.answer, 'answered', `${kind}, ${front}`);
    const heard = deaf.includes(front) ? plain.front : plain.front + HEADER.length + attached.buffered;
    return { name: `${kind}, ${front}, ${shape}`, expected: { answer: plain.answer, front: heard }, actual: { answer: attached.answer, front: attached.front } };
  })));
  assert.deepEqual(differences(await all(rows)), []);
});

test('each comparison notices a byte dropped, added or swapped for every app, and another Host', async () => {
  const mutations: Mutation[] = ['drop', 'add', 'swap'];
  const rows = APPS.flatMap((kind) => mutations.map((mutation) => async () => {
    const [plain, attached] = await Promise.all([direct(kind, false, 'together', undefined), direct(kind, true, 'together', undefined, mutation)]);
    const [relayed, library] = await Promise.all([passed(FRONTS['emit at once']!, kind, 'relay', 'together'), passed(FRONTS['emit at once']!, kind, 'library', 'together', { mutation })]);
    return { name: `${kind}, ${mutation}`, accepted: JSON.stringify(seen(plain)) !== JSON.stringify(seen(attached)), passedIn: JSON.stringify(seen(relayed.app)) !== JSON.stringify(seen(library.app)) };
  }));
  const results = await all(rows);
  assert.deepEqual(results.filter((row) => !row.accepted || !row.passedIn), []);
  const [plain, attached] = await Promise.all([httpRequest(false, 'together', 'direct'), httpRequest(true, 'together', 'direct', request('example.other'))]);
  assert.notDeepEqual(attached, plain);
});
