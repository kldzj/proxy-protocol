// The ES module side of the floor smoke: static imports of the installed package, as an ES module user writes them.
// Named imports work through Node.js's detection of CommonJS exports; the default import is module.exports.
import assert from 'assert';
import net from 'net';
import proxyProtocol, { proxy, ProtocolError, defaults } from '@kldzj/proxy-protocol';

assert.strictEqual(typeof proxy, 'function', 'import { proxy } did not give the function');
assert.strictEqual(proxyProtocol.proxy, proxy);
assert.strictEqual(proxyProtocol.default, proxy);
assert.strictEqual(typeof ProtocolError, 'function', 'import { ProtocolError } did not give the class');
assert.deepStrictEqual(defaults, { strict: true, ignoreStrictExceptions: false, overrideRemote: true });
assert.strictEqual(typeof proxy(net, { strict: true, overrideRemote: true }).createServer, 'function');

console.log(`ES module smoke passed on Node ${process.versions.node}`);
