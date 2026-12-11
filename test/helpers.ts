import http from 'http';
import net, { AddressInfo, Server, Socket } from 'net';
import ProxyWrap, { ProxyOptions } from '../src';

// Builders for PROXY headers, written out byte by byte so that the tests do not depend on the parser they test.

export const v2Signature = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);

export const PROXY = 0x21; // version 2, PROXY command
export const LOCAL = 0x20; // version 2, LOCAL command
export const TCP4 = 0x11;
export const UDP4 = 0x12;
export const TCP6 = 0x21;
export const UNIX_STREAM = 0x31;
export const UNSPEC = 0x00;

export function v2Header(versionCommand: number, family: number, block: Buffer | number[] = []): Buffer {
  const body = Buffer.from(block);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length, 0);
  return Buffer.concat([v2Signature, Buffer.from([versionCommand, family]), length, body]);
}

function port(value: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(value, 0);
  return buf;
}

export function ipv4Bytes(address: string): Buffer {
  return Buffer.from(address.split('.').map((part) => parseInt(part, 10)));
}

// Accepts any text form, including '::' and a trailing dotted quad.
export function ipv6Bytes(address: string): Buffer {
  const groups = (part: string): number[] =>
    part === ''
      ? []
      : part.split(':').flatMap((group) => {
          if (!group.includes('.')) return [parseInt(group, 16)];
          const [a, b, c, d] = ipv4Bytes(group);
          return [(a << 8) | b, (c << 8) | d];
        });
  const [head, tail] = address.split('::');
  const words =
    tail === undefined
      ? groups(head)
      : [...groups(head), ...new Array(8 - groups(head).length - groups(tail).length).fill(0), ...groups(tail)];
  const buf = Buffer.alloc(16);
  words.forEach((word, i) => buf.writeUInt16BE(word, i * 2));
  return buf;
}

export function ipv4Block(source: string, destination: string, sourcePort: number, destinationPort: number): Buffer {
  return Buffer.concat([ipv4Bytes(source), ipv4Bytes(destination), port(sourcePort), port(destinationPort)]);
}

export function ipv6Block(source: string, destination: string, sourcePort: number, destinationPort: number): Buffer {
  return Buffer.concat([ipv6Bytes(source), ipv6Bytes(destination), port(sourcePort), port(destinationPort)]);
}

// A typical v1 and v2 header with the addresses the tests expect.
export const client = { address: '192.0.2.10', port: 51234 };
export const proxy = { address: '198.51.100.20', port: 443 };
export const v1Proxied = `PROXY TCP4 ${client.address} ${proxy.address} ${client.port} ${proxy.port}\r\n`;
export const v2Proxied = v2Header(PROXY, TCP4, ipv4Block(client.address, proxy.address, client.port, proxy.port));

export function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The errors a client gets when the server resets the connection. Writing after the reset gives EPIPE, or
// ECONNABORTED on Windows.
export const resetCodes = ['ECONNRESET', 'EPIPE', 'ECONNABORTED'];

export interface Exchange {
  data: string;
  // how the server closed the connection: a clean end, or a reset (Windows and macOS can report a reset where Linux
  // reports an end)
  closed: 'end' | 'reset';
}

// Connects, writes the chunks one at a time with a pause between them so that the server reads them separately,
// half-closes, and resolves with everything the server sent once it closes the connection.
export function exchange(port: number, chunks: (string | Buffer)[], pause = 25): Promise<Exchange> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const received: Buffer[] = [];
    socket.setNoDelay(true);
    socket.on('data', (data) => received.push(data));
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (resetCodes.includes(err.code as string)) {
        resolve({ data: Buffer.concat(received).toString('latin1'), closed: 'reset' });
      } else {
        reject(err);
      }
    });
    socket.on('end', () => resolve({ data: Buffer.concat(received).toString('latin1'), closed: 'end' }));
    socket.once('connect', async () => {
      for (const [i, chunk] of chunks.entries()) {
        if (i > 0) await delay(pause);
        if (socket.destroyed) return;
        socket.write(chunk);
      }
      if (!socket.destroyed) socket.end();
    });
  });
}

export interface SocketReport {
  remoteAddress?: string;
  remotePort?: number;
  clientAddress?: string;
  clientPort?: number;
  proxyAddress?: string;
  proxyPort?: number;
  data: string;
}

function report(socket: Socket, data: string): SocketReport {
  const s = socket as any;
  return {
    remoteAddress: s.remoteAddress,
    remotePort: s.remotePort,
    clientAddress: s.clientAddress,
    clientPort: s.clientPort,
    proxyAddress: s.proxyAddress,
    proxyPort: s.proxyPort,
    data,
  };
}

export interface TestServer {
  server: any;
  port: number;
  // every 'proxyProtocolError' the server emitted, in order
  rejections: { error: any; socket: Socket }[];
  close(): Promise<void>;
}

async function start(server: any): Promise<TestServer> {
  const rejections: { error: any; socket: Socket }[] = [];
  server.on('proxyProtocolError', (error: any, socket: Socket) => rejections.push({ error, socket }));
  const port = await listen(server);
  return {
    server,
    port,
    rejections,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// A wrapped net server that reads each connection to its end, then answers with a JSON SocketReport.
export function netServer(options?: Partial<ProxyOptions>): Promise<TestServer> {
  const server = ProxyWrap(net, options).createServer({ allowHalfOpen: true }, (socket: Socket) => {
    const received: Buffer[] = [];
    socket.on('data', (data) => received.push(data));
    socket.on('end', () => socket.end(JSON.stringify(report(socket, Buffer.concat(received).toString('latin1')))));
  });
  return start(server);
}

// A wrapped http server that answers each request with a JSON SocketReport whose data is the request line, the Host
// header and the body.
export function httpServer(options?: Partial<ProxyOptions>): Promise<TestServer> {
  const server = ProxyWrap(http, options).createServer((req, res) => {
    const received: Buffer[] = [];
    req.on('data', (data) => received.push(data));
    req.on('end', () => {
      const data = `${req.method} ${req.url} ${req.headers.host} ${Buffer.concat(received).toString('latin1')}`;
      res.setHeader('connection', 'close');
      res.end(JSON.stringify(report(req.socket, data)));
    });
  });
  return start(server);
}

// The JSON report at the end of a net or http reply.
export function parseReport(reply: Exchange): SocketReport {
  return JSON.parse(reply.data.slice(reply.data.indexOf('{')));
}
