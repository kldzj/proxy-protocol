import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { decide } from '../src/parse';
import { parse, type ParseResult } from '../src/parse-entry';
import { badCrc } from './corpus';
import { v2 } from './encode';
import { runNode, V1_HEADER, V2_HEADER } from './helpers';

const text = (s: string) => Buffer.from(s, 'latin1');

test('a header comes back with its length, and the bytes after it are left out', () => {
  for (const header of [V1_HEADER, V2_HEADER]) {
    const result = parse(Buffer.concat([header, text('GET')]));
    assert.equal(result.kind, 'header');
    if (result.kind !== 'header') continue;
    assert.equal(result.length, header.length);
    assert.deepEqual(result, decide(header));
    assert.deepEqual(Object.keys(result).sort(), ['header', 'kind', 'length']);
  }
});

test('more says how many bytes may follow', () => {
  const cases: [string, Uint8Array, number][] = [
    ['nothing', new Uint8Array(0), 1],
    ['the v2 signature', V2_HEADER.subarray(0, 12), 4],
    ["the v2 header's first 16 bytes", V2_HEADER.subarray(0, 16), V2_HEADER.length - 16],
    ['PROXY and an unknown protocol', text('PROXY XYZ'), 6],
    ['an invalid v1 line without CR LF', text('PROXY XYZ 0123456'), 2],
    ['an invalid v1 line ending in CR', text('PROXY XYZ 0123456\r'), 1],
  ];
  for (const [label, bytes, needed] of cases) assert.deepEqual(parse(bytes), { kind: 'more', needed }, label);

  // reading `needed` bytes at a time stops at the header's last byte
  for (const header of [V1_HEADER, V2_HEADER]) {
    const stream = Buffer.concat([header, text('GET / HTTP/1.1\r\n')]);
    let have = 0;
    let result = parse(stream.subarray(0, have));
    while (result.kind === 'more') {
      have += result.needed;
      assert.ok(have <= header.length, `${have} bytes read of a ${header.length} byte header`);
      result = parse(stream.subarray(0, have));
    }
    assert.equal(result.kind, 'header');
    assert.equal(have, header.length);
  }
});

test('none for every first byte but 0x0D and P', () => {
  for (let b = 0; b < 256; b++) {
    const result = parse(Uint8Array.of(b));
    if (b === 0x0d || b === 0x50) assert.equal(result.kind, 'more', `0x${b.toString(16)}`);
    else assert.deepEqual(result, { kind: 'none' }, `0x${b.toString(16)}`);
  }
});

test('broken carries the code attach() closes the connection with', () => {
  const cases: [Uint8Array, 'malformed' | 'checksum'][] = [
    [badCrc(), 'checksum'],
    [text('PROXY TCP4 203.0.113.7\r\n'), 'malformed'],
  ];
  for (const [bytes, code] of cases) {
    const result = parse(bytes);
    assert.equal(result.kind, 'broken', code);
    if (result.kind !== 'broken') continue;
    assert.equal(result.code, code);
    assert.equal(typeof result.message, 'string');
    assert.ok(result.message.length > 0, code);
    assert.deepEqual(Object.keys(result).sort(), ['code', 'kind', 'message']);
  }
});

test('each result is a fresh object', () => {
  const inputs: [string, Uint8Array][] = [
    ['header', V1_HEADER],
    ['more', V1_HEADER.subarray(0, 3)],
    ['none', text('GET')],
    ['broken', badCrc()],
  ];
  for (const [kind, bytes] of inputs) {
    const first = parse(bytes);
    const second = parse(bytes);
    assert.equal(first.kind, kind);
    assert.notEqual(first, second, kind);
    assert.deepEqual(first, second, kind);
    if (first.kind === 'header' && second.kind === 'header') assert.notEqual(first.header, second.header);
  }

  for (const [kind, bytes] of inputs.filter(([kind]) => kind === 'none' || kind === 'more')) {
    const first = parse(bytes);
    (first as { kind: string }).kind = 'header';
    assert.equal(parse(bytes).kind, kind);
    assert.equal(decide(bytes).kind, kind);
  }
});

test("only the view's own bytes are read", () => {
  for (const header of [V1_HEADER, V2_HEADER]) {
    const alone = parse(header);
    const big = new Uint8Array(7 + header.length + 9).fill(0xff);
    big.set(header, 7);
    assert.deepEqual(parse(new Uint8Array(big.buffer, 7, header.length)), alone);
    // the header's last byte lies outside this view
    const short = header.subarray(0, header.length - 1);
    assert.deepEqual(parse(new Uint8Array(big.buffer, 7, short.length)), parse(short));

    const pooled = Buffer.from(header);
    assert.ok(pooled.buffer.byteLength > pooled.length, 'a slice of the pool');
    assert.deepEqual(parse(pooled), alone);
  }

  // own length, byteOffset and buffer properties don't change which bytes are read
  const unix = Uint8Array.from(v2({ command: 'proxy', family: 'unix', transport: 'tcp', sourcePath: '/outside/the/view', destinationPath: '/dst' }));
  const first = text('PROXY TCP4 192.0.2.1 198.51.100.9 1 2\r\n');
  const second = text('PROXY TCP4 192.0.2.2 198.51.100.9 1 2\r\n');
  const lines = new Uint8Array(first.length + second.length);
  lines.set(first);
  lines.set(second, first.length);
  const cases: [string, Uint8Array, unknown, ParseResult][] = [
    ['length', new Uint8Array(unix.buffer, 0, 16), unix.length, { kind: 'more', needed: unix.length - 16 }],
    ['byteOffset', new Uint8Array(lines.buffer, 0, first.length), first.length, parse(first)],
    ['buffer', new Uint8Array(lines.buffer, 0, first.length), Uint8Array.from(second).buffer, parse(first)],
  ];
  for (const [key, view, value, expected] of cases) {
    assert.deepEqual(parse(view), expected, `${key} as it is`);
    Object.defineProperty(view, key, { value });
    assert.deepEqual(parse(view), expected, `an own ${key}`);
  }
});

test('a view whose buffer was detached reads as empty', () => {
  const buffer = new ArrayBuffer(3 + V1_HEADER.length);
  const bytes = new Uint8Array(buffer, 3);
  bytes.set(V1_HEADER);
  structuredClone(buffer, { transfer: [buffer] });
  assert.equal(bytes.length, 0);
  assert.deepEqual(parse(bytes), { kind: 'more', needed: 1 });
});

test('a Uint8Array from another realm is read', () => {
  const foreign = vm.runInNewContext('new Uint8Array([0x50, 0x52])') as Uint8Array;
  assert.ok(!(foreign instanceof Uint8Array));
  assert.deepEqual(parse(foreign), { kind: 'more', needed: 3 });
  for (const header of [V1_HEADER, V2_HEADER]) {
    assert.deepEqual(parse(vm.runInNewContext('Uint8Array.from(bytes)', { bytes: [...header] }) as Uint8Array), parse(header));
  }
});

test('anything but a Uint8Array is a TypeError', () => {
  const claimsTag = new Uint16Array(2);
  Object.defineProperty(claimsTag, Symbol.toStringTag, { value: 'Uint8Array' });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const lookalike = /got an object that only looks like a Uint8Array\b/;
  const cases: [unknown, RegExp][] = [
    ['PROXY TCP4 203.0.113.7 198.51.100.9 51234 443\r\n', /got a string$/],
    [new ArrayBuffer(4), /got an object of class ArrayBuffer$/],
    [new DataView(new ArrayBuffer(4)), /got an object of class DataView$/],
    [[0x50], /got an object of class Array$/],
    [null, /got null$/],
    [undefined, /got undefined$/],
    [new Uint16Array(2), /got an object of class Uint16Array$/],
    [claimsTag, /got an object of class Uint16Array$/],
    [{ [Symbol.toStringTag]: 'Uint8Array', length: 2, 0: 0x50, 1: 0x52 }, /got a plain object$/],
    [revoked.proxy, /got an object$/],
    [new Proxy(new Uint8Array(2), {}), lookalike],
    [new Proxy(Buffer.alloc(2), {}), lookalike],
    [vm.runInNewContext('new Proxy(new Uint8Array(2), {})'), lookalike],
    [Object.create(Uint8Array.prototype), lookalike],
  ];
  for (const [value, named] of cases) {
    assert.throws(
      () => parse(value as Uint8Array),
      (error: unknown) => {
        assert.ok(error instanceof TypeError);
        assert.match(error.message, /Uint8Array/);
        assert.match(error.message, named);
        return true;
      },
    );
  }

  class Bytes extends Uint8Array {}
  assert.deepEqual(parse(Bytes.from(V1_HEADER)), parse(V1_HEADER), 'a subclass is a Uint8Array');
});

// These load the built package, so they need `pnpm build` first.
const PARSER = ['dist/crc32c.js', 'dist/parse-entry.js', 'dist/parse.js', 'dist/tlvs.js'];

test("the ./parse entry loads only the parser's modules", async () => {
  const result = await runNode(`
    const { dirname, relative, sep } = require('node:path');
    require('@kldzj/proxy-protocol/parse');
    const root = dirname(require.resolve('@kldzj/proxy-protocol/package.json'));
    const files = Object.keys(require.cache).filter((f) => f.startsWith(root + sep)).map((f) => relative(root, f).split(sep).join('/'));
    console.log(JSON.stringify(files.sort()));
  `);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), PARSER);
});

test("the parser's modules require no Node.js module but node:net", () => {
  const allowed = new Set(['node:net', ...PARSER.map((file) => `./${basename(file, '.js')}`)]);
  let named = 0;
  for (const file of PARSER) {
    const code = readFileSync(join(__dirname, '..', '..', file), 'utf8');
    const modules = [...code.matchAll(/\brequire\("([^"]*)"\)/g)].map((match) => match[1]!);
    assert.equal(modules.length, code.match(/\brequire\(/g)?.length ?? 0, `${file} names each module it requires`);
    for (const module of modules) assert.ok(allowed.has(module), `${file} requires ${module}`);
    named += modules.length;
  }
  assert.ok(named > 0);
});
