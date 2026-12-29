import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runNode } from './helpers';

// These tests load the built package by its own name, so they need `pnpm build` first (the CI order).

test('exports exactly the public API', () => {
  const api = require('@kldzj/proxy-protocol') as Record<string, unknown>;
  assert.deepEqual(Object.keys(api).sort(), ['ProtocolError', 'attach', 'default', 'parse', 'proxy', 'proxyHeader']);
  assert.equal(api.default, api.proxy);
  for (const name of ['attach', 'parse', 'proxy', 'proxyHeader', 'ProtocolError']) assert.equal(typeof api[name], 'function', name);
});

test('ESM import works', async () => {
  const result = await runNode(`
    const src = "import proxyDefault, { attach, parse, proxy, proxyHeader, ProtocolError } from '@kldzj/proxy-protocol';" +
      "console.log(JSON.stringify([typeof attach, typeof parse, typeof proxy, typeof proxyHeader, typeof ProtocolError, proxyDefault.proxy === proxy, new ProtocolError('missing', 'x').code]));";
    require('node:child_process').execFileSync(process.execPath, ['--input-type=module', '-e', src], { stdio: 'inherit' });
  `);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim(), '["function","function","function","function","function",true,"missing"]');
});

test('socket-properties, a module for its types, loads with require and import and exports nothing', async () => {
  assert.deepEqual(Object.keys(require('@kldzj/proxy-protocol/socket-properties') as object), []);
  const result = await runNode(`
    const src = "const ns = await import('@kldzj/proxy-protocol/socket-properties'); console.log(JSON.stringify(Object.keys(ns.default)));";
    require('node:child_process').execFileSync(process.execPath, ['--input-type=module', '-e', src], { stdio: 'inherit' });
  `);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim(), '[]');
});

test('./parse exports parse alone, with require and import', async () => {
  assert.deepEqual(Object.keys(require('@kldzj/proxy-protocol/parse') as object), ['parse']);
  const result = await runNode(`
    const src = "const ns = await import('@kldzj/proxy-protocol/parse'); console.log(JSON.stringify([typeof ns.parse, Object.keys(ns.default)]));";
    require('node:child_process').execFileSync(process.execPath, ['--input-type=module', '-e', src], { stdio: 'inherit' });
  `);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim(), '["function",["parse"]]');
});

test('deep imports are blocked', () => {
  const deeps = [
    '@kldzj/proxy-protocol/dist/attach',
    '@kldzj/proxy-protocol/dist/index.js',
    '@kldzj/proxy-protocol/dist/parse',
    '@kldzj/proxy-protocol/dist/parse-entry.js',
    '@kldzj/proxy-protocol/src/attach',
  ];
  for (const deep of deeps) {
    assert.throws(() => require(deep), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, deep);
  }
});

test('no runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.peerDependencies, undefined);
});
