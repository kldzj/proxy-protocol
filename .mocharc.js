'use strict';
const flags = process.allowedNodeEnvironmentFlags;
// the canonical name first: Node.js 22 has only the experimental one, which later versions may drop
const stripTypes = ['--strip-types', '--experimental-strip-types'].find((flag) => flags.has(flag));

module.exports = {
  require: ['ts-node/register'],
  extension: ['ts'],
  spec: ['test/**/*.test.ts'],
  globals: ['setImmediate', 'clearImmediate'],
  'check-leaks': true,
  timeout: 10000,
  exit: true,
  reporter: 'spec',
  color: true,
  // passed to the Node.js that runs the tests, if it has them
  'node-option': [
    // Mocha imports each test file before it requires it, and Node.js would then strip the types itself and warn,
    // instead of leaving the file to ts-node.
    ...(stripTypes ? [`no-${stripTypes.slice(2)}`] : []),
    // Tests leave options out on purpose. test/warning.test.ts checks the warning in processes of its own.
    ...(flags.has('--disable-warning') ? ['disable-warning=KLDZJ_PROXY_PROTOCOL_DEFAULTS'] : []),
  ],
};
