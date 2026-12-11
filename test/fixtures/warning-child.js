'use strict';
// Wraps net once for each options value given, in a fresh process, and prints the warnings the process emitted as
// one JSON line. Usage: node warning-child.js '<json array of options, null for none>'; see warning.test.ts.
require('ts-node').register({ transpileOnly: true });
const net = require('net');
const wrapper = require('../../src');

const warnings = [];
process.on('warning', (warning) => warnings.push({ name: warning.name, code: warning.code, message: warning.message }));

for (const options of JSON.parse(process.argv[2])) {
  wrapper.default(net, options === null ? undefined : options).createServer();
}

// warnings are emitted on the next tick
setImmediate(() => process.stdout.write(`${JSON.stringify(warnings)}\n`));
