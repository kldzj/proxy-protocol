import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// test-types/readme.ts compiles every TypeScript block of the README (pnpm test:types). These tests check that it holds
// exactly those blocks, so that an edit to one of the two files can't leave the other behind.

const root = join(__dirname, '../..');

function read(file: string): string {
  return readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
}

/** An import statement, which may span lines, with the line break after it. */
const IMPORT = /^import [^;]*;$\n?/gm;

/**
 * The README's TypeScript blocks, in order: each one's section, its import statements, and the rest without its
 * leading blank lines.
 */
function readmeBlocks(): { section: string; imports: string[]; code: string }[] {
  const readme = read('README.md');
  return [...readme.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map((match) => {
    const headings = [...readme.slice(0, match.index).matchAll(/^#+ (.*)$/gm)];
    const block = match[1]!.replace(/\n$/, '');
    const rest = block.replace(IMPORT, '').split('\n');
    while (rest[0] === '') rest.shift();
    return { section: headings.at(-1)?.[1] ?? '', imports: block.match(IMPORT) ?? [], code: rest.join('\n') };
  });
}

/** The blocks of test-types/readme.ts: the lines between `// #region README: …` and `// #endregion`, dedented. */
function compiledBlocks(): { section: string; code: string }[] {
  const pattern = /^( *)\/\/ #region README: (.*)\n([\s\S]*?)^ *\/\/ #endregion$/gm;
  return [...read('test-types/readme.ts').matchAll(pattern)].map(([, indent, section, block]) => ({
    section: section!,
    code: block!
      .replace(/\n$/, '')
      .split('\n')
      .map((line) => line.slice(indent!.length))
      .join('\n'),
  }));
}

/**
 * Each name a file's imports bring in, as `name from module`, with `default ` before a default import's and `type `
 * before a type-only import's, mapped to the identifier it binds. Imports of the reader's own files (`./…`) are left
 * out.
 */
function importedNames(source: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const [statement, type = '', clause, module] of source.matchAll(/^import (type )?([^;]*?) from '([^']+)';$/gm)) {
    if (module!.startsWith('.')) continue;
    const parts = /^(?:([\w$]+)(?:,\s*)?)?(?:\{([^}]*)\})?$/.exec(clause!.trim());
    assert.ok(parts, `can't read ${statement}`);
    const [, name, list = ''] = parts;
    if (name !== undefined) names.set(`${type}default ${name} from ${module}`, name);
    for (const entry of list.replace(/\/\/.*$/gm, '').split(',').map((part) => part.trim())) {
      if (entry === '') continue;
      const [imported, local = imported] = entry.replace(/^type /, '').split(/\s+as\s+/) as [string, string?];
      names.set(`${type}${entry.replace(/\s+as\s+.*$/, '')} from ${module}`, local);
    }
  }
  return names;
}

/** Whether `code`, without its line comments, uses `identifier` other than as a property name. */
function uses(code: string, identifier: string): boolean {
  const escaped = identifier.replace(/\$/g, '\\$');
  return new RegExp(`(?<![\\w$.])${escaped}(?![\\w$])`).test(code.replace(/\/\/.*$/gm, ''));
}

/** GitHub's anchor for a heading: lower case, without punctuation other than `-` and `_`, spaces as `-`. */
function slug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/** The anchors of a Markdown file's headings, outside code blocks, with GitHub's suffix for repeated ones. */
function anchors(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const [, text] of markdown.replace(/^```[\s\S]*?^```$/gm, '').matchAll(/^#{1,6} (.*)$/gm)) {
    const base = slug(text!);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    out.add(count === 0 ? base : `${base}-${count}`);
  }
  return out;
}

test('test-types/readme.ts holds every TypeScript block of the README, in order, as the README has it', () => {
  const expected = readmeBlocks();
  const compiled = compiledBlocks();
  assert.ok(expected.length > 0, 'the README has no TypeScript block');
  for (const [i, { section, code }] of expected.entries()) {
    assert.equal(compiled[i]?.code, code, `block ${i + 1} of the README, under "${section}"`);
    assert.equal(compiled[i]?.section, section, `the region of block ${i + 1} names its section`);
  }
  assert.equal(compiled.length, expected.length, 'test-types/readme.ts has more blocks than the README');
});

test('TypeScript blocks are fenced as ts, the fence the other tests read', () => {
  const fences = [...read('README.md').matchAll(/^```(.*)$/gm)].map(([, info]) => info!);
  for (const info of fences) {
    if (/^(ts|typescript|tsx|mts|cts)\b/i.test(info)) assert.equal(info, 'ts', `fence \`\`\`${info} as \`\`\`ts`);
  }
});

test("test-types/readme.ts imports everything the README's blocks import, from the same module", () => {
  const imported = importedNames(read('test-types/readme.ts'));
  for (const { imports } of readmeBlocks()) {
    for (const name of importedNames(imports.join('')).keys()) {
      assert.ok(imported.has(name), `test-types/readme.ts doesn't import ${name}`);
    }
  }
});

test('each README block imports exactly what its code uses', () => {
  const known = importedNames(read('test-types/readme.ts'));
  for (const { section, imports, code } of readmeBlocks()) {
    const own = importedNames(imports.join(''));
    for (const [name, identifier] of known) {
      if (uses(code, identifier)) assert.ok(own.has(name), `the block under "${section}" uses ${identifier} without importing it`);
    }
    for (const [name, identifier] of own) assert.ok(uses(code, identifier), `the block under "${section}" imports ${name} but doesn't use it`);
  }
});

test('every link to a section of the README, from the README or the newest CHANGELOG section, has its heading', () => {
  const readme = read('README.md');
  const known = anchors(readme);
  const changelog = read('CHANGELOG.md');
  const newest = changelog.slice(changelog.indexOf('\n## ')).split(/\n(?=## )/)[1] ?? '';
  const links = [
    ...[...readme.matchAll(/\]\(#([^)]+)\)/g)].map(([, anchor]) => ({ anchor: anchor!, from: 'README.md' })),
    ...[...newest.matchAll(/\]\(https:\/\/github\.com\/kldzj\/proxy-protocol#([^)]+)\)/g)].map(([, anchor]) => ({
      anchor: anchor!,
      from: 'CHANGELOG.md',
    })),
  ];
  assert.ok(links.length > 0, 'no links to check');
  for (const { anchor, from } of links) assert.ok(known.has(anchor), `${from} links to #${anchor}, which the README lacks`);
});
