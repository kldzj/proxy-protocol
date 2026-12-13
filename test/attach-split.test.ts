import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bytewise,
  comparable,
  type Kind,
  LISTED,
  parseResponse,
  REQUEST_BODY,
  request,
  send,
  type Served,
  serve,
  serverRead,
  sha,
  until,
  V1_HEADER,
  V2_HEADER,
  VISITOR,
  VISITOR6,
} from './helpers';

const KINDS: Kind[] = ['net', 'http'];
const HEADERS = [
  { name: 'v1', header: V1_HEADER, visitor: VISITOR.address },
  { name: 'v2 IPv6 with TLVs', header: V2_HEADER, visitor: VISITOR6.address },
];
const V2_SIGNATURE = V2_HEADER.subarray(0, 12);

/** What the app saw of one connection: net's data and end, or http's answer. */
async function exchange(kind: Kind, s: Served, chunks: Buffer[]): Promise<Record<string, unknown>> {
  if (kind === 'net') {
    const n = s.app.connections.length;
    await send(s.port, chunks, { end: true });
    await until(() => s.app.connections[n]?.ended === true);
    const view = s.app.connections[n]!;
    return { remoteAddress: view.remoteAddress, length: view.data.length, sha: sha(view.data) };
  }
  const client = await send(s.port, chunks);
  await client.closed;
  const response = parseResponse(client.received());
  if (typeof response.body !== 'object') return { status: response.status, response: comparable(client.received()) };
  return { status: response.status, ...response.body };
}

/** Runs the same chunks against the attached server and a server without the library, and compares what the apps saw. */
async function sameAsWithout(kind: Kind, chunks: Buffer[], served: { lib: Served; control: Served }): Promise<void> {
  const control = await exchange(kind, served.control, chunks);
  const lib = await exchange(kind, served.lib, chunks);
  assert.deepEqual(lib, control);
}

for (const kind of KINDS) {
  for (const { name, header, visitor } of HEADERS) {
    const after = kind === 'net' ? request('POST', REQUEST_BODY) : request();
    const flight = Buffer.concat([header, after]);
    const expected = kind === 'net'
      ? { remoteAddress: visitor, length: after.length, sha: sha(after) }
      : { status: 200, method: 'POST', remoteAddress: visitor, length: REQUEST_BODY.length, sha: sha(REQUEST_BODY) };

    test(`${kind}: a ${name} header and a request in one chunk`, async () => {
      const s = await serve(kind, { from: LISTED });
      try {
        assert.deepEqual(await exchange(kind, s, [flight]), expected);
        assert.deepEqual(s.errors, []);
      } finally {
        await s.close();
      }
    });

    test(`${kind}: a ${name} header and a request split at every byte boundary`, async () => {
      const s = await serve(kind, { from: LISTED });
      try {
        for (let i = 1; i < flight.length; i++) {
          const seen = await exchange(kind, s, [flight.subarray(0, i), flight.subarray(i)]);
          assert.deepEqual(seen, expected, `split at ${i}`);
        }
        assert.deepEqual(s.errors, []);
      } finally {
        await s.close();
      }
    });

    test(`${kind}: a ${name} header and a request one byte at a time`, async () => {
      const s = await serve(kind, { from: LISTED });
      try {
        assert.deepEqual(await exchange(kind, s, bytewise(flight)), expected);
        assert.deepEqual(s.errors, []);
      } finally {
        await s.close();
      }
    });
  }

  test(`${kind}, strict off: connections without a header reach the app as they do without the library`, async (t) => {
    const lib = await serve(kind, { from: LISTED, strict: false });
    const control = await serve(kind, null);
    const served = { lib, control };
    const plain = request();
    try {
      await t.test('a first write shorter than 12 bytes', async () => {
        await sameAsWithout(kind, [plain.subarray(0, 8), plain.subarray(8)], served);
      });
      await t.test('1 to 11 bytes of the v2 signature, then different bytes', async () => {
        for (let k = 1; k <= 11; k++) await sameAsWithout(kind, [V2_SIGNATURE.subarray(0, k), plain], served);
      });
      await t.test('PROPFIND, in one chunk and split after PRO', async () => {
        const propfind = request('PROPFIND');
        await sameAsWithout(kind, [propfind], served);
        await sameAsWithout(kind, [propfind.subarray(0, 3), propfind.subarray(3)], served);
      });
      await t.test('one byte at a time', async () => {
        await sameAsWithout(kind, bytewise(plain), served);
      });
      assert.deepEqual(lib.errors, []);
    } finally {
      await lib.close();
      await control.close();
    }
  });

  const STARTS = [
    { name: "'P'", bytes: Buffer.from('P') },
    { name: '5 bytes of the v2 signature', bytes: V2_SIGNATURE.subarray(0, 5) },
  ];
  const SIGNATURES = [
    { name: "'PROXY '", bytes: Buffer.from('PROXY ') },
    { name: 'the 12-byte v2 signature', bytes: V2_SIGNATURE },
  ];

  /** Sends `bytes`, then FIN: in the same write, or after the server has read the bytes. */
  async function endAfter(s: Served, bytes: Buffer, apart: boolean) {
    const client = await send(s.port, [bytes], { end: !apart });
    if (apart) {
      await serverRead(client.socket, bytes.length);
      client.socket.end();
    }
    return client;
  }

  for (const apart of [true, false]) {
    const how = apart ? 'then FIN' : 'with FIN';

    test(`${kind}, strict off: the start of a signature ${how} reaches the app with its end`, async () => {
      const lib = await serve(kind, { from: LISTED, strict: false });
      const control = await serve(kind, null);
      try {
        for (const { name, bytes } of STARTS) {
          // http's parser may refuse the bytes and close before the FIN arrives, so wait for the close, not for 'end'
          const sent = [lib, control].map(async (s) => {
            const client = await endAfter(s, bytes, apart);
            await client.closed;
            await s.settled();
            await new Promise((resolve) => setImmediate(resolve));
            const views = s.app.connections.splice(0);
            return { response: comparable(client.received()), views: views.map((v) => ({ data: v.data, ended: v.ended, remoteAddress: v.remoteAddress })) };
          });
          const [withLib, without] = await Promise.all(sent);
          assert.deepEqual(withLib, without, name);
          assert.equal(withLib!.views.length, 1, name);
          if (kind === 'net') assert.deepEqual(withLib!.views[0], { data: bytes, ended: true, remoteAddress: '127.0.0.1' }, name);
        }
        assert.deepEqual(lib.errors, []);
      } finally {
        await lib.close();
        await control.close();
      }
    });

    test(`${kind}, strict on: the start of a signature ${how} is closed as malformed`, async () => {
      for (const { name, bytes } of STARTS) {
        const s = await serve(kind, { from: LISTED });
        try {
          const client = await endAfter(s, bytes, apart);
          await client.closed;
          await until(() => s.errors.length === 1);
          await s.settled();
          assert.equal(s.errors[0]!.error.code, 'malformed', name);
          assert.deepEqual(s.errors[0]!.error.received, bytes, name);
          assert.equal(s.app.connections.length, 0, name);
        } finally {
          await s.close();
        }
      }
    });

    for (const strict of [true, false]) {
      test(`${kind}, strict ${strict ? 'on' : 'off'}: a whole signature ${how} is closed as malformed`, async () => {
        for (const { name, bytes } of SIGNATURES) {
          const s = await serve(kind, { from: LISTED, strict });
          try {
            const client = await endAfter(s, bytes, apart);
            await client.closed;
            await until(() => s.errors.length === 1);
            await s.settled();
            assert.equal(s.errors[0]!.error.code, 'malformed', name);
            assert.equal(s.app.connections.length, 0, name);
          } finally {
            await s.close();
          }
        }
      });
    }
  }
}
