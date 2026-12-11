import { spawn } from 'child_process';
import path from 'path';
import { expect } from 'chai';
import { ProxyOptions } from '../src';
import {
  client,
  ipv4Block,
  ipv6Block,
  LOCAL,
  PROXY,
  TCP4,
  TCP6,
  UNSPEC,
  v2Header,
  v2Signature,
} from './helpers';

interface ChildResult {
  answer: { data: string; closed: 'end' | 'reset' };
  rejections: {
    message: string;
    header: string;
    isProtocolError: boolean;
    socketDestroyed: boolean;
    remoteAddress?: string;
  }[];
  valid: { clientAddress?: string; data: string };
}

// Runs one connection in a child process (see fixtures/rejection-child.js) and resolves with what it printed. A
// crash shows as a non-zero exit code with the error on stderr.
function runChild(
  chunks: (string | Buffer)[],
  options: Partial<ProxyOptions>,
  listen = true
): Promise<{ code: number | null; stderr: string; result?: ChildResult }> {
  const config = {
    options,
    listen,
    pause: 25,
    chunks: chunks.map((chunk) => Buffer.from(chunk).toString('base64')),
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'fixtures', 'rejection-child.js'), JSON.stringify(config)], {
      cwd: path.join(__dirname, '..'),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => (stdout += data));
    child.stderr.on('data', (data) => (stderr += data));
    const timer = setTimeout(() => child.kill(), 20000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = stdout.trim().split('\n').pop();
      resolve({ code, stderr, result: line ? JSON.parse(line) : undefined });
    });
  });
}

const body = 'GET / HTTP/1.1\r\nHost: example.com\r\n\r\n';
const ipv4 = ipv4Block(client.address, '198.51.100.20', client.port, 443);

interface Case {
  name: string;
  chunks: (string | Buffer)[];
  // the message of the ProtocolError the server reports
  message: string;
  // the start of the bytes the server had received when it rejected the header
  header: string | Buffer;
}

// Headers a strict server rejects.
const rejected: Case[] = [
  {
    name: 'a v1 header that is not a v1 header (PROXY GARBAGE)',
    chunks: ['PROXY GARBAGE\r\n' + body],
    message: 'PROXY protocol malformed header',
    header: 'PROXY GARBAGE\r\n',
  },
  {
    name: 'a first write shorter than 12 bytes that is not PROXY',
    chunks: ['hello', ' world\n'],
    message: 'non-PROXY protocol connection',
    header: 'hello',
  },
  {
    name: 'a v2 header with an unsupported version',
    chunks: [Buffer.concat([v2Header(0x11, TCP4, ipv4), Buffer.from(body)])],
    message: 'PROXY protocol malformed header',
    header: v2Signature,
  },
  {
    name: 'a v2 header with an unknown command',
    chunks: [Buffer.concat([v2Header(0x22, TCP4, ipv4), Buffer.from(body)])],
    message: 'PROXY protocol malformed header',
    header: v2Signature,
  },
  {
    name: 'a v2 header with an unknown address family',
    chunks: [Buffer.concat([v2Header(PROXY, 0x41, ipv4), Buffer.from(body)])],
    message: 'PROXY protocol malformed header',
    header: v2Signature,
  },
  {
    name: 'a v2 header whose length is too short for its addresses',
    chunks: [Buffer.concat([v2Header(PROXY, TCP4, ipv4.subarray(0, 4)), Buffer.from(body)])],
    message: 'PROXY protocol malformed header',
    header: v2Signature,
  },
  {
    name: 'a v1 header ended by LF alone',
    chunks: ['PROXY TCP4 1.2.3.4 5.6.7.8 1 2\n' + body],
    message: 'PROXY protocol malformed header',
    header: 'PROXY TCP4 1.2.3.4 5.6.7.8 1 2\n',
  },
  {
    name: 'a v1 header with a CR that no LF follows',
    chunks: ['PROXY TCP4 1.2.3.4 5.6.7.8 1 2\rX'],
    message: 'PROXY protocol malformed header',
    header: 'PROXY TCP4 1.2.3.4 5.6.7.8 1 2\rX',
  },
  {
    name: 'a v1 header with no CRLF in its first 107 bytes',
    chunks: ['PROXY ' + 'A'.repeat(60), 'A'.repeat(60)],
    message: 'PROXY header too long',
    header: 'PROXY AAAA',
  },
  {
    name: 'a v1 header cut off by the client closing the connection',
    chunks: ['PROXY TCP4 1.2.'],
    message: 'PROXY header incomplete',
    header: 'PROXY TCP4 1.2.',
  },
  {
    name: 'a v2 header cut off by the client closing the connection',
    chunks: [v2Header(PROXY, TCP4, ipv4).subarray(0, 20)],
    message: 'PROXY header incomplete',
    header: v2Signature,
  },
  {
    name: 'a connection that is not PROXY at all',
    chunks: [body],
    message: 'non-PROXY protocol connection',
    header: 'GET / HTTP/1.1',
  },
];

// Valid headers that are easy to get wrong.
const accepted: { name: string; chunks: (string | Buffer)[]; report: Record<string, unknown> }[] = [
  {
    name: 'a v1 header split across two writes',
    chunks: ['PROXY TCP4 1.2.', '3.4 5.6.7.8 1 2\r\n' + body],
    report: { clientAddress: '1.2.3.4', clientPort: 1, proxyAddress: '5.6.7.8', proxyPort: 2, data: body },
  },
  {
    name: 'a v2 header with IPv6 addresses',
    chunks: [Buffer.concat([v2Header(PROXY, TCP6, ipv6Block('2001:db8::1', '2001:db8::2', 40000, 443)), Buffer.from(body)])],
    report: { clientAddress: '2001:db8::1', clientPort: 40000, proxyAddress: '2001:db8::2', proxyPort: 443, data: body },
  },
  {
    name: 'a v2 LOCAL header (a health check)',
    chunks: [Buffer.concat([v2Header(LOCAL, UNSPEC), Buffer.from(body)])],
    report: { remoteAddress: '127.0.0.1', data: body },
  },
];

function expectRejected(result: ChildResult | undefined, c: Case) {
  expect(result, 'the child printed no result').to.not.equal(undefined);
  const { answer, rejections, valid } = result as ChildResult;
  expect(answer.data, 'the rejected connection reached the server').to.equal('');
  expect(rejections).to.have.length(1);
  const [rejection] = rejections;
  expect(rejection.message).to.equal(c.message);
  expect(rejection.isProtocolError, 'the error is a ProtocolError').to.equal(true);
  expect(rejection.socketDestroyed, 'the socket is destroyed when the event fires').to.equal(true);
  expect(rejection.remoteAddress, 'the peer address is readable in the listener').to.equal('127.0.0.1');
  // ProtocolError#header holds the bytes received so far, decoded as ASCII
  const expected = Buffer.from(c.header).toString('ascii');
  expect(rejection.header.slice(0, expected.length)).to.equal(expected);
  expect(valid).to.include({ clientAddress: client.address, data: 'still here' });
}

describe('a rejected PROXY header never crashes the process', function () {
  this.timeout(30000);

  for (const c of rejected) {
    it(`strict: ${c.name}`, async function () {
      const { code, stderr, result } = await runChild(c.chunks, { strict: true });
      expect(code, `the process exited with ${code}:\n${stderr}`).to.equal(0);
      expectRejected(result, c);
    });
  }

  for (const c of accepted) {
    it(`strict: ${c.name} is accepted`, async function () {
      const { code, stderr, result } = await runChild(c.chunks, { strict: true });
      expect(code, `the process exited with ${code}:\n${stderr}`).to.equal(0);
      expect(result?.rejections).to.deep.equal([]);
      expect(JSON.parse(result?.answer.data as string)).to.include(c.report);
      expect(result?.valid).to.include({ clientAddress: client.address, data: 'still here' });
    });
  }

  // A header that starts like PROXY is held to the protocol whether the server is strict or not.
  for (const name of ['(PROXY GARBAGE)', 'unsupported version', 'first 107 bytes', 'v1 header cut off']) {
    const c = rejected.find((r) => r.name.includes(name)) as Case;
    it(`not strict: ${c.name}`, async function () {
      const { code, stderr, result } = await runChild(c.chunks, { strict: false });
      expect(code, `the process exited with ${code}:\n${stderr}`).to.equal(0);
      expectRejected(result, c);
    });
  }

  it('strict, with no proxyProtocolError listener', async function () {
    for (const c of rejected.filter((r) => r.name.includes('GARBAGE') || r.name.includes('shorter than 12'))) {
      const { code, stderr, result } = await runChild(c.chunks, { strict: true }, false);
      expect(code, `${c.name}: the process exited with ${code}:\n${stderr}`).to.equal(0);
      expect(result?.answer.data).to.equal('');
      expect(result?.valid).to.include({ clientAddress: client.address, data: 'still here' });
    }
  });

  it('strict with ignoreStrictExceptions, which still reports the rejection', async function () {
    const c = rejected.find((r) => r.name.includes('GARBAGE')) as Case;
    const { code, stderr, result } = await runChild(c.chunks, { strict: true, ignoreStrictExceptions: true });
    expect(code, `the process exited with ${code}:\n${stderr}`).to.equal(0);
    expectRejected(result, c);
  });
});
