'use strict';
// Sends the app a hand-built PROXY v2 header with a CRC32C TLV, then an http request, and prints what came back as JSON.
//   node forge.cjs <host> <port> good|bad <path>
// `bad` flips one bit of the checksum. The CRC is computed here, independently of the package.
const net = require('node:net');

const [host, port, mode, path] = process.argv.slice(2);
if (!host || !port || (mode !== 'good' && mode !== 'bad') || !path) {
  console.error('usage: node forge.cjs <host> <port> good|bad <path>');
  process.exit(2);
}

const TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
  return c >>> 0;
});

function crc32c(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const SOURCE = [192, 0, 2, 7];
const SOURCE_PORT = 4321;

const addresses = Buffer.alloc(12);
Buffer.from(SOURCE).copy(addresses, 0);
Buffer.from(host.split('.').map(Number)).copy(addresses, 4);
addresses.writeUInt16BE(SOURCE_PORT, 8);
addresses.writeUInt16BE(Number(port), 10);
const crcTlv = Buffer.from([0x03, 0x00, 0x04, 0, 0, 0, 0]);
const head = Buffer.from('0d0a0d0a000d0a515549540a2111', 'hex');
const length = Buffer.alloc(2);
length.writeUInt16BE(addresses.length + crcTlv.length);
const header = Buffer.concat([head, length, addresses, crcTlv]);
const at = header.length - 4;
header.writeUInt32BE(crc32c(header), at);
if (mode === 'bad') header[at + 3] ^= 0x01;

const socket = net.connect({ host, port: Number(port) });
const chunks = [];
const timer = setTimeout(() => finish('no answer within 5 s'), 5000);
socket.on('connect', () => socket.write(Buffer.concat([header, Buffer.from(`GET ${path} HTTP/1.1\r\nhost: app\r\nconnection: close\r\n\r\n`)])));
socket.on('data', (chunk) => chunks.push(chunk));
socket.on('error', (error) => finish(error.code ?? error.message));
socket.on('close', () => finish());

let done = false;
function finish(error) {
  if (done) return;
  done = true;
  clearTimeout(timer);
  socket.destroy();
  const out = { source: `${SOURCE.join('.')}:${SOURCE_PORT}`, sent: header.toString('hex'), response: Buffer.concat(chunks).toString('utf8') };
  if (error) out.error = error;
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
