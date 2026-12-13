import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProtocolError } from '../src/index';

test('ProtocolError carries its code, message and the bytes received', () => {
  const e = new ProtocolError('malformed', 'bad', Buffer.from('PROXY X\r\n'));
  assert.ok(e instanceof Error);
  assert.equal(e.name, 'ProtocolError');
  assert.equal(e.code, 'malformed');
  assert.equal(e.message, 'bad');
  assert.deepEqual(e.received, Buffer.from('PROXY X\r\n'));
  assert.match(e.stack!, /^ProtocolError: bad/);
});

test('received keeps at most the first 256 bytes, copied', () => {
  const src = Buffer.alloc(300, 7);
  const e = new ProtocolError('timeout', 'x', src);
  assert.equal(e.received.length, 256);
  src[0] = 0;
  assert.equal(e.received[0], 7);
});

test('received defaults to an empty buffer', () => assert.equal(new ProtocolError('missing', 'x').received.length, 0));

// A view of Node's shared pool would carry other connections' bytes into a structuredClone or a log of error.received.buffer.
test('received has memory of its own, never a view of the shared buffer pool', () => {
  for (const bytes of [undefined, Buffer.from('PROXY X\r\n'), Buffer.alloc(300, 7)]) {
    const { received } = new ProtocolError('malformed', 'x', bytes);
    assert.equal(received.byteOffset, 0, String(bytes?.length));
    assert.equal(received.buffer.byteLength, received.length, String(bytes?.length));
  }
});

test('an unknown code throws a TypeError', () => assert.throws(() => new ProtocolError('nope' as never, 'x'), TypeError));
