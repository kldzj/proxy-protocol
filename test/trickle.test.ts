import { execFile } from 'child_process';
import path from 'path';
import { expect } from 'chai';
import { client } from './helpers';

interface TrickleResult {
  headerLength: number;
  // how many reads the server made while the header arrived: one per byte
  reads: number;
  // bytes of heap the process gained while the header was arriving
  growth: number;
  // bytes copied by Buffer.concat while the header was arriving
  concatenated: number;
  ms: number;
  answer: { clientAddress?: string; data: string } | null;
}

// Runs fixtures/trickle-child.js, which sends a 65551-byte v2 header one byte per write.
function trickle(send: number | 'all', then: string | null): Promise<TrickleResult> {
  const child = path.join(__dirname, 'fixtures', 'trickle-child.js');
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--expose-gc', child, JSON.stringify({ send, then })],
      { cwd: path.join(__dirname, '..'), timeout: 60000 },
      (error, stdout) => (error ? reject(error) : resolve(JSON.parse(stdout.trim().split('\n').pop() as string)))
    );
  });
}

describe('a header that arrives one byte at a time', function () {
  this.timeout(70000);
  const MiB = 1024 * 1024;

  it('costs the server little memory while it waits', async function () {
    const result = await trickle(30000, null);
    expect(result.reads).to.equal(30000);
    expect(result.growth, `grew by ${(result.growth / MiB).toFixed(1)} MiB`).to.be.below(3 * MiB);
  });

  it('is put together in linear time at its largest size', async function () {
    const result = await trickle('all', 'hello');
    expect(result.reads).to.equal(result.headerLength);
    expect(result.answer).to.deep.equal({ clientAddress: client.address, data: 'hello' });
    expect(result.concatenated, 'bytes copied by Buffer.concat').to.be.below(4 * result.headerLength);
    expect(result.ms).to.be.below(30000);
  });
});
