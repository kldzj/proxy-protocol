import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32c, crcFieldsMatch } from '../src/crc32c';
import { AWS_NLB_HEADER } from './encode';

test('CRC32C check value', () => assert.equal(crc32c(Buffer.from('123456789')), 0xe3069283));

test('the AWS NLB capture checks out with its CRC field zeroed', () => {
  const h = Buffer.from(AWS_NLB_HEADER, 'hex');
  const zeroed = Buffer.from(h);
  zeroed.fill(0, 31, 35);
  assert.equal(crc32c(zeroed), 0xe8d6892d);
});

test('empty input', () => assert.equal(crc32c(new Uint8Array(0)), 0));

test('the result is unsigned and accepts a plain Uint8Array', () => {
  const r = crc32c(new Uint8Array(32).fill(0xff));
  assert.ok(r >= 0 && r <= 0xffffffff);
  assert.equal(r, 0x62a8ab43);
});

/** HAProxy's check, step by step: zero each field in turn and compare with the CRC of the whole buffer. */
function naive(header: Uint8Array, fields: number[]): boolean {
  const sum = Uint8Array.from(header);
  for (const at of fields) {
    const stored = Buffer.from(sum.subarray(at, at + 4)).readUInt32BE();
    sum.fill(0, at, at + 4);
    if (crc32c(sum) !== stored) return false;
  }
  return true;
}

/** Fills the fields from the last back, so each holds what `naive` expects. */
function fill(header: Uint8Array, fields: number[]): void {
  for (let i = fields.length - 1; i >= 0; i--) {
    const sum = Uint8Array.from(header);
    for (const at of fields.slice(0, i + 1)) sum.fill(0, at, at + 4);
    Buffer.from(header.buffer, header.byteOffset, header.length).writeUInt32BE(crc32c(sum), fields[i]!);
  }
}

test('crcFieldsMatch agrees with zeroing each field and summing the whole buffer again', () => {
  let seed = 0x1234567;
  const int = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  let matched = 0;
  for (let round = 0; round < 2000; round++) {
    const header = Uint8Array.from({ length: 4 + int(300) }, () => int(256));
    const fields: number[] = [];
    for (let at = int(8); at + 4 <= header.length && fields.length < 6; at += 4 + int(40)) fields.push(at);
    if (fields.length === 0) continue;
    if (int(2) === 0) fill(header, fields);
    if (int(3) === 0) header[int(header.length)] ^= 1 << int(8);
    const expected = naive(header, fields);
    assert.equal(crcFieldsMatch(header, fields), expected, `round ${round}`);
    if (expected) matched++;
  }
  assert.ok(matched > 300, `only ${matched} rounds had matching fields`);
});

test('crcFieldsMatch handles fields at both ends and a buffer that is one field', () => {
  for (const [length, fields] of [[4, [0]], [8, [0, 4]], [12, [0, 8]], [9, [5]]] as [number, number[]][]) {
    const header = Uint8Array.from({ length }, (_, i) => i * 37);
    fill(header, fields);
    assert.equal(crcFieldsMatch(header, fields), true, `${length} ${fields}`);
    header[fields.at(-1)!] ^= 0x80;
    assert.equal(crcFieldsMatch(header, fields), false, `${length} ${fields} flipped`);
  }
});
