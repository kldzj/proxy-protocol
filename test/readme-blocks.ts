import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '../..');

/** A file of the repository, with LF line endings. */
export function read(file: string): string {
  return readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
}

/** An import statement, which may span lines, with the line break after it. */
const IMPORT = /^import [^;]*;$\n?/gm;

/**
 * The README's TypeScript blocks, in order: each one's section, its import statements, and the rest without its
 * leading blank lines.
 */
export function readmeBlocks(): { section: string; imports: string[]; code: string }[] {
  const readme = read('README.md');
  return [...readme.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map((match) => {
    const headings = [...readme.slice(0, match.index).matchAll(/^#+ (.*)$/gm)];
    const block = match[1]!.replace(/\n$/, '');
    const rest = block.replace(IMPORT, '').split('\n');
    while (rest[0] === '') rest.shift();
    return { section: headings.at(-1)?.[1] ?? '', imports: block.match(IMPORT) ?? [], code: rest.join('\n') };
  });
}
