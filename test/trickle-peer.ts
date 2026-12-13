// Trickling clients for limits.test.ts, in their own process so they cost the measured server nothing.
// Arguments: port, connections, header size, bytes per write. Connection i's header has source port 10000 + i.
import { once } from 'node:events';
import net from 'node:net';
import { v2 } from './encode';

const [port, count, size, step] = process.argv.slice(2).map(Number) as [number, number, number, number];

function header(i: number): Buffer {
  const tlv = { type: 0xe0, value: Buffer.alloc(size - 16 - 12 - 3, 0x2a) };
  return v2({ command: 'proxy', family: 'ipv4', transport: 'tcp', source: '203.0.113.7', destination: '198.51.100.9', sourcePort: 10_000 + i, destinationPort: 443, tlvs: [tlv] });
}

async function main(): Promise<void> {
  const sockets = Array.from({ length: count }, () => net.connect({ port, host: '127.0.0.1', noDelay: true }));
  for (const socket of sockets) socket.on('error', () => {});
  await Promise.all(sockets.map((socket) => once(socket, 'connect')));
  const headers = sockets.map((_, i) => header(i));
  const start = performance.now();
  let writes = 0;
  let quarter = 0;
  for (let at = 0; at < size; at += step) {
    for (const [i, socket] of sockets.entries()) socket.write(headers[i]!.subarray(at, at + step));
    writes += sockets.length;
    const reached = Math.floor((at * 4) / size);
    if (reached > quarter) {
      quarter = reached;
      process.send?.({ quarter });
    }
    // lets each round go out before the next
    await new Promise((resolve) => setImmediate(resolve));
  }
  process.send?.({ done: performance.now() - start, writes });
}

process.on('disconnect', () => process.exit(0));
void main();
