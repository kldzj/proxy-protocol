// Clients for limits.test.ts that send one header and request each and then stay connected, in their own process so
// they cost the measured server nothing. Arguments: port, connections. The header comes as the first IPC message, in
// hex; the process reports { ready } once every request is answered and exits when the IPC channel closes.
import net from 'node:net';

const [port, count] = process.argv.slice(2).map(Number) as [number, number];
const REQUEST = Buffer.from('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n', 'latin1');

function answered(header: Buffer): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port, host: '127.0.0.1', noDelay: true });
    let received = '';
    socket.on('error', reject);
    socket.on('connect', () => socket.write(Buffer.concat([header, REQUEST])));
    socket.on('data', (d: Buffer) => {
      received += d.toString('latin1');
      if (received.endsWith('\r\n\r\nok')) resolve(socket);
    });
  });
}

process.once('message', async (hex: string) => {
  const header = Buffer.from(hex, 'hex');
  const sockets = await Promise.all(Array.from({ length: count }, () => answered(header)));
  process.send?.({ ready: sockets.length });
});
process.on('disconnect', () => process.exit(0));
