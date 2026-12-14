import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveOptions } from '../src/options';

const attach = (o: unknown) => resolveOptions(o, 'attach');
const bad = (o: unknown, re: RegExp, caller: 'attach' | 'proxy' = 'attach') =>
  assert.throws(() => resolveOptions(o, caller), (e: unknown) => e instanceof TypeError && re.test(e.message));

test('from is required', () => {
  for (const o of [undefined, {}, null, 'anywhere', 5, []]) bad(o, /from:.*'anywhere'/s);
});

test('an empty from list is refused', () => bad({ from: [] }, /no addresses/));

test('a CIDR range matches IPv4 peers, mapped peers and nothing else', () => {
  const r = attach({ from: '10.0.0.0/8' });
  assert.equal(r.trusts('10.1.2.3'), true);
  assert.equal(r.trusts('::ffff:10.1.2.3'), true);
  assert.equal(r.trusts('::FFFF:10.1.2.3'), true);
  assert.equal(r.trusts('::ffff:a01:203'), true);
  assert.equal(r.trusts('11.0.0.1'), false);
  assert.equal(r.trusts('::ffff:11.0.0.1'), false);
  assert.equal(r.trusts(undefined), false);
  assert.equal(r.trusts('not an address'), false);
});

test("repeated peers are checked against each server's own list, even after many other peers", () => {
  const first = attach({ from: '10.0.0.0/8' });
  const second = attach({ from: '192.0.2.0/24' });
  const check = () => {
    for (const peer of ['10.0.0.1', '::ffff:10.0.0.1']) {
      assert.equal(first.trusts(peer), true);
      assert.equal(second.trusts(peer), false);
    }
    assert.equal(first.trusts('192.0.2.1'), false);
    assert.equal(second.trusts('192.0.2.1'), true);
    assert.equal(first.trusts(undefined), false);
  };
  check();
  check();
  for (let i = 0; i < 2048; i++) {
    const peer = `10.0.${i >> 8}.${i & 255}`;
    assert.equal(first.trusts(peer), true);
    assert.equal(second.trusts(peer), false);
  }
  check();
});

test('a list mixes IPv6 ranges and single addresses', () => {
  const r = attach({ from: ['2001:db8::/32', '::1', '192.0.2.7'] });
  assert.equal(r.trusts('2001:db8::5'), true);
  assert.equal(r.trusts('2001:db9::5'), false);
  assert.equal(r.trusts('::1'), true);
  assert.equal(r.trusts('192.0.2.7'), true);
  assert.equal(r.trusts('192.0.2.8'), false);
});

test('an IPv6 zone on the peer is ignored', () => {
  const r = attach({ from: 'fe80::/10' });
  assert.equal(r.trusts('fe80::1%eth0'), true);
  assert.equal(r.trusts('fec0::1%eth0'), false);
});

test('an IPv4 address with a zone is no address, so it is not trusted', () => {
  const r = attach({ from: '10.0.0.0/8' });
  assert.equal(r.trusts('10.1.2.3%eth0'), false);
  assert.equal(r.trusts('::ffff:10.1.2.3%eth0'), true);
});

test('anywhere trusts every peer', () => {
  const r = attach({ from: 'anywhere' });
  assert.equal(r.trusts(undefined), true);
  assert.equal(r.trusts('8.8.8.8'), true);
});

test('zero-length prefixes match everything of their family', () => {
  assert.equal(attach({ from: '0.0.0.0/0' }).trusts('8.8.8.8'), true);
  assert.equal(attach({ from: '::/0' }).trusts('2001:db8::1'), true);
});

test('host bits are refused and the network address is shown', () => {
  bad({ from: '10.0.0.1/8' }, /10\.0\.0\.0\/8/);
  bad({ from: '2001:db8::1/32' }, /2001:db8::\/32/);
});

test('IPv4-mapped entries are refused and the IPv4 form is shown', () => {
  bad({ from: '::ffff:10.0.0.0/104' }, /10\.0\.0\.0\/8/);
  bad({ from: '::ffff:10.0.0.1' }, /10\.0\.0\.1/);
  bad({ from: ['192.0.2.7', '::ffff:10.0.0.1'] }, /10\.0\.0\.1/);
});

test('malformed entries are refused and named', () => {
  for (const entry of ['10.0.0.0/33', 'fe80::1%eth0', 'localhost', '', '10.0.0.0/', '010.0.0.1', '10.0.0.0/08x', '::/129', '10.0.0.0/-1']) {
    bad({ from: entry }, new RegExp(entry.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')));
    bad({ from: ['127.0.0.1', entry] }, /from\[1\]/);
  }
  bad({ from: [5] }, /from\[0\]/);
  bad({ from: ['anywhere'] }, /'anywhere'.*on its own/);
  bad({ from: 5 }, /from must be an address/);
});

test('a from that is neither a string nor a list is refused as a whole, not as an entry', () => {
  const cases: [unknown, string][] = [
    [null, 'null'],
    [5, 'a number'],
    [true, 'a boolean'],
    [{}, 'an object'],
    [() => '10.0.0.1', 'a function'],
    [5n, 'a bigint'],
  ];
  for (const [from, named] of cases) {
    bad({ from }, new RegExp(`^attach\\(server, options\\) from must be an address, a list of addresses or 'anywhere', not ${named}$`));
  }
});

test('an entry of from that is not a string is named with what it is', () => {
  bad({ from: [5] }, /^attach\(server, options\) from\[0\] is a number, not a string; write an address such as "10\.0\.0\.1" or a range such as "10\.0\.0\.0\/8"$/);
  bad({ from: ['10.0.0.1', null] }, /^attach\(server, options\) from\[1\] is null, not a string; write/);
  bad({ from: [['10.0.0.1']] }, /^attach\(server, options\) from\[0\] is a list, not a string; write/);
  bad({ from: [{}] }, /^attach\(server, options\) from\[0\] is an object, not a string; write/);
});

test('strict and overrideRemote must be booleans', () => {
  bad({ from: 'anywhere', strict: 'yes' }, /strict must be true or false/);
  bad({ from: 'anywhere', overrideRemote: 1 }, /overrideRemote must be true or false/);
});

test('headerTimeout must be a positive finite number', () => {
  for (const x of [0, -1, Infinity, NaN, '10']) bad({ from: 'anywhere', headerTimeout: x }, /headerTimeout/);
  assert.equal(attach({ from: 'anywhere', headerTimeout: 250 }).headerTimeout, 250);
});

test('unknown options are refused, with a hint for known mistakes', () => {
  bad({ from: 'anywhere', overideRemote: true }, /overideRemote.*overrideRemote/);
  bad({ from: 'anywhere', ignoreStrictExceptions: true }, /never throw/);
  bad({ from: 'anywhere', timeout: 5000 }, /headerTimeout for the PROXY header, and for an idle timeout call socket\.setTimeout\(\) in the 'connection' or 'secureConnection' listener and end the socket on its 'timeout' event$/);
  bad({ from: 'anywhere', whatever: 1 }, /whatever/);
});

test('every own key is checked, symbols and keys that are not enumerable too, and no hint comes from Object.prototype', () => {
  const hidden = Object.defineProperty({ from: 'anywhere' }, 'overideRemote', { value: false, enumerable: false });
  bad(hidden, /does not know the option 'overideRemote', did you mean 'overrideRemote'\?$/);
  bad({ from: 'anywhere', [Symbol('strict')]: false }, /does not know the option Symbol\(strict\), the options are from, strict, overrideRemote, headerTimeout$/);
  const hiddenSymbol = Object.defineProperty({ from: 'anywhere' }, Symbol.for('x'), { value: 1, enumerable: false });
  bad(hiddenSymbol, /Symbol\(x\)/);
  for (const key of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    const options = Object.defineProperty({ from: 'anywhere' }, key, { value: 1, enumerable: true });
    bad(options, new RegExp(`does not know the option '${key}', the options are from, strict, overrideRemote, headerTimeout$`));
  }
  assert.equal(attach(Object.defineProperty({}, 'from', { value: 'anywhere', enumerable: false })).strict, true);
});

test('only own options count, and each is read once', () => {
  bad(Object.create({ from: 'anywhere' }), /needs from:/);
  const inherited = Object.assign(Object.create({ strict: false, overrideRemote: false, headerTimeout: -1 }), { from: 'anywhere' });
  const r = attach(inherited);
  assert.deepEqual([r.strict, r.overrideRemote, r.headerTimeout], [true, true, 10_000]);
  const reads: string[] = [];
  const counted = Object.defineProperties({}, Object.fromEntries(
    Object.entries({ from: '10.0.0.0/8', strict: false, overrideRemote: false, headerTimeout: 5 }).map(([key, value]) => [
      key,
      { enumerable: true, get: () => (reads.push(key), value) },
    ]),
  ));
  const o = attach(counted);
  assert.deepEqual([o.trusts('10.1.2.3'), o.strict, o.overrideRemote, o.headerTimeout], [true, false, false, 5]);
  assert.deepEqual(reads.sort(), ['from', 'headerTimeout', 'overrideRemote', 'strict']);
});

test('defaults', () => {
  const r = attach({ from: 'anywhere' });
  assert.equal(r.strict, true);
  assert.equal(r.overrideRemote, true);
  assert.equal(r.headerTimeout, 10_000);
  const o = attach({ from: 'anywhere', strict: false, overrideRemote: false });
  assert.equal(o.strict, false);
  assert.equal(o.overrideRemote, false);
});

test('messages name the calling function', () => {
  bad(undefined, /^proxy\(/, 'proxy');
  bad({ from: 'anywhere', strict: 1 }, /^proxy\(/, 'proxy');
  bad({ from: 'nope' }, /^proxy\(/, 'proxy');
  bad(undefined, /^attach\(/);
});

test('the caller object is not retained', () => {
  const from = ['10.0.0.0/8'];
  const r = attach({ from });
  from[0] = '11.0.0.0/8';
  from.push('12.0.0.0/8');
  assert.equal(r.trusts('10.0.0.1'), true);
  assert.equal(r.trusts('11.0.0.1'), false);
  assert.equal(r.trusts('12.0.0.1'), false);
});

test('messages never echo the whole options object', () => {
  assert.throws(() => attach({ from: 'anywhere', secret: 'hunter2', strict: 1 }), (e: unknown) => !String((e as Error).message).includes('hunter2'));
});

test('IPv4 peers match only IPv4 entries and IPv6 peers only IPv6 entries', () => {
  const v6 = attach({ from: '::/0' });
  assert.equal(v6.trusts('8.8.8.8'), false);
  assert.equal(v6.trusts('::ffff:8.8.8.8'), false);
  assert.equal(v6.trusts('2001:db8::1'), true);
  const v4 = attach({ from: '0.0.0.0/0' });
  assert.equal(v4.trusts('2001:db8::1'), false);
  assert.equal(v4.trusts('8.8.8.8'), true);
  assert.equal(v4.trusts('::ffff:8.8.8.8'), true);
});
