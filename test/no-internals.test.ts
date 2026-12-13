import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const PATTERNS = [
  /\.\s*_[A-Za-z]/,
  /\[\s*['"`]_/,
  /\binternalBinding\b/,
  /\bprocess\.binding\b/,
  // the library's own keys only
  /\bSymbol\.for\((?!'@kldzj\/proxy-protocol[ '])/,
];

// compiled tests run from build/test, so the sources are two levels up
const srcDir = join(__dirname, '..', '..', 'src');

test('src uses documented Node.js APIs only', () => {
  const files = readdirSync(srcDir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length > 0);
  const found: string[] = [];
  for (const file of files) {
    readFileSync(join(srcDir, file), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        for (const pattern of PATTERNS) if (pattern.test(line)) found.push(`${file}:${i + 1} ${pattern}: ${line.trim()}`);
      });
  }
  assert.deepEqual(found, []);
});
