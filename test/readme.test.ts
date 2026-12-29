import assert from 'node:assert/strict';
import { test } from 'node:test';
import { read, readmeBlocks } from './readme-blocks';

// test-types/readme.ts compiles every TypeScript block of the README (pnpm test:types). These tests check that it holds
// exactly those blocks, so that an edit to one of the two files can't leave the other behind.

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

/**
 * `code` without its comments and the text of its strings and template literals, keeping each `${…}` expression.
 * Regular expression literals aren't recognised, and the README's blocks have none.
 */
function codeOnly(code: string): string {
  let out = '';
  let i = 0;
  let depth = 0;
  // the brace depth at each open `${`
  const substitutions: number[] = [];
  // reads template text up to its closing backtick or the next `${`
  const templateText = () => {
    while (i < code.length) {
      const c = code[i++];
      if (c === '\\') i++;
      else if (c === '`') return;
      else if (c === '$' && code[i] === '{') {
        i++;
        substitutions.push(depth);
        return;
      }
    }
  };
  while (i < code.length) {
    const c = code[i]!;
    if (code.startsWith('//', i)) {
      const end = code.indexOf('\n', i);
      i = end === -1 ? code.length : end;
    } else if (code.startsWith('/*', i)) {
      const end = code.indexOf('*/', i + 2);
      i = end === -1 ? code.length : end + 2;
      out += ' ';
    } else if (c === "'" || c === '"') {
      for (i++; i < code.length && code[i] !== c && code[i] !== '\n'; i++) if (code[i] === '\\') i++;
      i++;
      out += ' ';
    } else if (c === '`' || (c === '}' && substitutions.at(-1) === depth)) {
      if (c === '}') substitutions.pop();
      i++;
      templateText();
      out += ' ';
    } else {
      if (c === '{') depth++;
      else if (c === '}') depth--;
      out += c;
      i++;
    }
  }
  return out;
}

/** Whether `code` uses `identifier` other than as a property name, in a comment or as text in a string. */
function uses(code: string, identifier: string): boolean {
  const escaped = identifier.replace(/\$/g, '\\$');
  return new RegExp(`(?<![\\w$.])${escaped}(?![\\w$])`).test(codeOnly(code));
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

test("an identifier is used in code and in a template literal's ${…}, and not in comments or as text", () => {
  const used = ["`it's ${proxy(x)}, isn't it`", '`${`${proxy}`}`', '`${ { a: proxy }.a }`', "f('a', proxy)", '`${a}` + proxy', "'//' + proxy"];
  for (const code of used) assert.ok(uses(code, 'proxy'), code);
  const unused = ["command: 'proxy'", '"proxy"', '`proxy ${a}`', '`${ {} } proxy`', "'it\\'s proxy'", '// proxy', '/* proxy */', 'x.proxy', 'proxyHeader'];
  for (const code of unused) assert.ok(!uses(code, 'proxy'), code);
});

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
  const version = /^## (\S+)/.exec(newest)?.[1];
  assert.ok(version, "the newest CHANGELOG section's heading has no version");
  const fromReadme = [...readme.matchAll(/\]\(#([^)]+)\)/g)].map(([, anchor]) => anchor!);
  // links to the repository's front page, or to the README at a tag
  const untagged = [...newest.matchAll(/\]\(https:\/\/github\.com\/kldzj\/proxy-protocol#([^)]+)\)/g)];
  const tagged = [...newest.matchAll(/\]\(https:\/\/github\.com\/kldzj\/proxy-protocol\/blob\/([^/)]+)\/README\.md#([^)]+)\)/g)];
  for (const [, tag] of tagged) assert.equal(tag, `v${version}`, `the newest CHANGELOG section, ${version}, links to the README at ${tag}`);
  const fromChangelog = [...untagged.map(([, anchor]) => anchor!), ...tagged.map(([, , anchor]) => anchor!)];
  assert.ok(fromReadme.length > 0, 'no links to check');
  for (const anchor of fromReadme) assert.ok(known.has(anchor), `README.md links to #${anchor}, which the README lacks`);
  for (const anchor of fromChangelog) assert.ok(known.has(anchor), `CHANGELOG.md links to #${anchor}, which the README lacks`);
  assert.ok(fromChangelog.length > 0, `the newest CHANGELOG section links to no README section (link one at v${version})`);
});
