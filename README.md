# @kldzj/proxy-protocol

Load balancers such as HAProxy, nginx, Traefik and AWS Network Load Balancer can send a PROXY protocol header at the
start of each TCP connection, with the visitor's address in it. This package reads that header, v1 or v2, on any
Node.js `net`, `http`, `https`, `tls` or `http2` server, so `socket.remoteAddress` is the visitor's address instead of
the load balancer's.

- [Install](#install)
- [Quick start](#quick-start)
- [Frameworks](#frameworks)
- [Options](#options)
- [What happens to a connection](#what-happens-to-a-connection)
- [The header](#the-header)
- [Errors](#errors)
- [Notes](#notes)
- [`proxy(module, options)`](#proxymodule-options)
- [Upgrading from 1.x](#upgrading-from-1x)
- [History](#history)

## Install

2.0.0 is still a release candidate, so it's published under the `next` tag. Once 2.0.0 is stable, drop the `@next`.

```sh
npm install @kldzj/proxy-protocol@next
pnpm add @kldzj/proxy-protocol@next
yarn add @kldzj/proxy-protocol@next
bun add @kldzj/proxy-protocol@next
```

### Requirements

- Node.js 22 or later.
- No runtime dependencies.
- For the types, TypeScript 5.2 or later and `@types/node` 22 or later. `Options`, `Range`, `ProxyHeader`, `Endpoint`,
  `Tlv`, `ParseResult`, `ProtocolErrorCode` and `ProxyProtocolDropReason` are exported as types.
- `require('@kldzj/proxy-protocol')` and `import { attach } from '@kldzj/proxy-protocol'` both work. In an ES module,
  use named imports. Because the package is CommonJS, a default import is the whole module object.
- Tested on Linux, macOS and Windows with Node.js 22, 24 and 26, and behind real HAProxy, nginx and Traefik.

## Quick start

```ts
import http from 'node:http';
import { attach } from '@kldzj/proxy-protocol';

const server = http.createServer((req, res) => {
  res.end(`Your address is ${req.socket.remoteAddress}\n`);
});
attach(server, { from: ['10.0.0.0/8'] }); // your load balancer's addresses
server.listen(8080);
```

Every connection from `10.0.0.0/8` must now start with a PROXY header, and `req.socket.remoteAddress` is the visitor's
address from that header. Connections from other addresses are closed.
[What happens to a connection](#what-happens-to-a-connection) has the details. [`proxyHeader(socket)`](#the-header)
returns everything else the header carried.

Turn the header on at the load balancer as well, for example with `send-proxy-v2` on HAProxy's `server` line or
`proxy_protocol on` in an nginx `stream` server. Until then, the server closes every connection from the load balancer.

`attach(server, options)` returns the server. It works before or after `listen()`, but connections accepted before the
call aren't read.

## Frameworks

Any framework that exposes its Node.js server works the same way. When Express's `trust proxy` and Fastify's
`trustProxy` are off, which is the default, `req.ip` and `request.ip` come from the socket and hold the visitor's
address.

### Express

```ts
import express from 'express';
import { attach } from '@kldzj/proxy-protocol';

const app = express();
app.get('/', (req, res) => {
  res.send(`Your address is ${req.ip}`);
});

attach(app.listen(8080), { from: ['10.0.0.0/8'] });
```

### Fastify

Attach to `fastify.server` before calling `listen()`.

```ts
import Fastify from 'fastify';
import { attach } from '@kldzj/proxy-protocol';

const fastify = Fastify();
fastify.get('/', async (request) => `Your address is ${request.ip}`);

attach(fastify.server, { from: ['10.0.0.0/8'] });
await fastify.listen({ port: 8080, host: '0.0.0.0' });
```

### NestJS

In `main.ts`, attach to `app.getHttpServer()` before calling `listen()`.

```ts
import { NestFactory } from '@nestjs/core';
import { attach } from '@kldzj/proxy-protocol';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  attach(app.getHttpServer(), { from: ['10.0.0.0/8'] });
  await app.listen(3000);
}
bootstrap();
```

### Next.js

`next start` and `output: 'standalone'` start a server of their own, which `attach` can't reach. Run Next.js from a
[custom server](https://nextjs.org/docs/app/guides/custom-server) such as this `server.mjs`. Next.js doesn't compile
that file, so it's plain JavaScript.

```ts
import { createServer } from 'node:http';
import next from 'next';
import { attach } from '@kldzj/proxy-protocol';

const dev = process.env.NODE_ENV !== 'production';
const app = next({ dev });
const handle = app.getRequestHandler();
await app.prepare();

const server = createServer((req, res) => {
  req.headers['x-forwarded-for'] = req.socket.remoteAddress;
  handle(req, res);
});
attach(server, { from: ['10.0.0.0/8'], strict: !dev });
server.listen(3000);
```

Next.js sets `X-Forwarded-For` from the socket only when a request has none, so the server overwrites it on every
request. Otherwise a client could send its own. Next.js 16 fills in `X-Forwarded-Host`, `X-Forwarded-Port` and
`X-Forwarded-Proto` the same way, and the server leaves them alone, so a client can still send its own. Next.js never
sets `X-Real-IP`, so that header always comes from the client.

With `strict: !dev`, your browser can connect in development, where nothing sends a header. In production, this file
takes the place of `next start`. Build the app, then start the server with `NODE_ENV=production`.

```sh
next build
NODE_ENV=production node server.mjs
```

Pages Router API routes get Node.js's `req`, where `req.socket.remoteAddress` is the visitor's address. In the App
Router, route handlers and server components have no socket, so they read the address from that header with
`headers()`, as this `app/ip/route.ts` does.

```ts
import { headers } from 'next/headers';

export async function GET() {
  const ip = (await headers()).get('x-forwarded-for');
  return new Response(`Your address is ${ip}`);
}
```

### Other Node.js servers

`attach` works the same on `net`, `https` and `tls` servers, and on both cleartext and secure `http2` servers. The
visitor's address is on the socket your code receives.

| Server | Socket |
|---|---|
| `net` | the socket passed to a `'connection'` listener |
| `tls` | the socket passed to a `'secureConnection'` listener |
| `http`, `https` | `req.socket` |
| `http2` | `req.socket` in the compatibility API, `stream.session.socket` for streams |

TLS servers on Node.js before 26.14 have [two gaps](#tls-servers-on-nodejs-before-2614).

## Options

| Option | Default | What it does |
|---|---|---|
| `from` | required | The addresses of your load balancers. An IPv4 or IPv6 address, a CIDR range such as `'10.0.0.0/8'` or `'2001:db8::/32'`, a list of them, or `'anywhere'`. |
| `strict` | `true` | Close connections from listed addresses that don't start with a header, and every connection from other addresses. With `false`, both are handed on as they are. |
| `overrideRemote` | `true` | Set `remoteAddress`, `remotePort` and `remoteFamily` to the visitor's. With `false`, they stay the load balancer's. |
| `headerTimeout` | `10_000` | Milliseconds a connection has to send its whole header. |

Invalid options throw a `TypeError` ([Mistakes in your code](#mistakes-in-your-code)).

### `from`

Before it reads anything from a connection, the library checks the address the connection comes from against `from`.
Only listed addresses may send a header. An IPv4 client of a dual-stack server, whose `remoteAddress` is
`::ffff:10.1.2.3`, matches IPv4 entries such as `10.0.0.0/8`. A zone on the address, such as `%eth0`, is ignored.

`from: 'anywhere'` trusts every peer. Use it only when nothing but the load balancer can reach the server, since anyone
who can connect can then send a header with any address in it. A server on a Unix socket or a Windows named pipe has no
peer address, so it needs `'anywhere'`. There, `'anywhere'` means any process that can connect to the socket.

### The visitor's address

An address from the header keeps its own family, whatever the server listens on. A visitor at `203.0.113.7` keeps that
address even on a dual-stack `::` server, where a direct IPv4 client's `remoteAddress` is `::ffff:203.0.113.7`.
IPv6 addresses are in the same format as Node.js's `remoteAddress`, such as `2001:db8::1`. Each address in a v1 line
also keeps its own family, even when it differs from the line's `TCP4` or `TCP6`. For example, nginx behind another
proxy puts a plain IPv4 address in a `TCP6` line. With `overrideRemote` on, `remoteFamily` matches the address.

Whether `overrideRemote` is on or off, a header with IP addresses also sets the properties 1.x set. `clientAddress` and
`clientPort` are the visitor's address and port. `proxyAddress` and `proxyPort` are the address and port the visitor
connected to, usually the load balancer's. Node.js's types don't have them, so add
`import '@kldzj/proxy-protocol/socket-properties';` to one of your files to type them on `net.Socket` and the TLS
sockets that extend it. [`proxyHeader(socket)`](#the-header) returns the same values, typed, in its `source` and
`destination` fields.

### `headerTimeout`

`headerTimeout` counts from the moment a connection arrives, so a peer that sends its header a byte at a time can't hold
the connection past it. It applies on every kind of server and must be a positive, finite number. Node.js timers wait at
most 2,147,483,647 ms, about 24.8 days, and a longer `headerTimeout`, such as `Number.MAX_SAFE_INTEGER`, acts as that
maximum. Once the header is read, the library sets no timeout of its own. `http`, `https` and `http2` servers have their
own timeouts. For an idle timeout on a `net` or `tls` server, call `socket.setTimeout(ms)` in the `'connection'` or
`'secureConnection'` listener, and end the socket on its `'timeout'` event.

## What happens to a connection

The peer is the address the TCP connection comes from, usually your load balancer. It's listed when it matches
[`from`](#from). The table is for connections the server reads itself. For sockets that another attached server has
read, is reading or has closed, see [One header per connection](#one-header-per-connection).

| Peer | Sends | `strict: true` (default) | `strict: false` |
|---|---|---|---|
| listed | a valid header | header applied, handed on | same |
| listed | a header that breaks the protocol | closed as `malformed`, or `checksum` for a wrong CRC32C | same |
| listed | anything else | closed as `missing` | handed on unchanged |
| listed | nothing before `headerTimeout` | closed as `timeout` | handed on unchanged |
| listed | a header cut off after its signature (`PROXY` for v1, 12 fixed bytes for v2), at `headerTimeout` | closed as `timeout` | same |
| listed | part of a signature, at `headerTimeout` | closed as `timeout` | handed on unchanged |
| listed | nothing, and closes | dropped as `closed` | handed on, and your code sees it end |
| not listed | anything, or nothing before `headerTimeout` | closed as `untrusted` | handed on at once, unread |
| not listed | nothing, and closes | dropped as `closed` | handed on at once |

Each row that says "closed as" emits [`'proxyProtocolError'`](#errors) on the server, and each row that says "dropped
as" emits [`'proxyProtocolDrop'`](#dropped-connections). A connection reset while it sends its header is dropped as
`reset`.

With `strict: false`, the library never reads from an unlisted peer, so a PROXY header it sends is handed on as data and
changes no address.

`server.close()`, `closeAllConnections()` and `server[Symbol.asyncDispose]()`, which `await using` calls, destroy the
connections the library still holds and drop them as `server-closed`, so closing waits only for the connections your
code is handling. These drops come before the server's
`'close'` event and the callback of `close()`. Until that event, a connection your code passes in that the library
would read is dropped as `server-closed` too.

## The header

`proxyHeader(socket)` returns the parsed header of a connection, or `undefined` for one that had no header or that the
library never saw. Pass it the socket your code receives ([Other Node.js servers](#other-nodejs-servers)).

```ts
import { proxyHeader } from '@kldzj/proxy-protocol';

server.on('request', (req, res) => {
  // The load balancer ended TLS and checked the visitor's client certificate.
  const tls = proxyHeader(req.socket)?.tls;
  if (tls?.certVerified) res.end(`Hello, ${tls.commonName}\n`);
  else res.writeHead(403).end();
});
```

Besides the addresses, a v2 header can carry extra fields, called TLVs. The library decodes the TLVs listed in the table
below, from `alpn` to `gcp`, and keeps every TLV in `tlvs`, with its `value` as a `Buffer`. A known TLV whose value
doesn't decode is left out of the fields and stays in `tlvs`.

| Field | Type | What it is |
|---|---|---|
| `version` | `1 \| 2` | The header's version. |
| `command` | `'proxy' \| 'local'` | `'local'` for the proxy's own connections, such as health checks. |
| `family` | `'ipv4' \| 'ipv6' \| 'unix' \| 'unspec'` | The address family the header declares. |
| `transport` | `'tcp' \| 'udp' \| 'unspec'` | The transport. |
| `source` | `{ address, port }` or `{ path }` | The visitor. Missing when the header carries no addresses. |
| `destination` | `{ address, port }` or `{ path }` | What the visitor connected to. |
| `alpn` | `string` | The protocol the visitor negotiated over TLS, such as `'h2'`. |
| `authority` | `string` | The host name the visitor asked for, such as the TLS server name (SNI). |
| `uniqueId` | `Buffer` | An ID the proxy gave the connection, up to 128 bytes. |
| `netns` | `string` | The name of the network namespace the proxy accepted the connection in. |
| `tls` | `object` | How the visitor connected to the proxy over TLS ([below](#tls-fields)). |
| `aws` | `{ vpceId: string }` | The VPC endpoint the visitor came through, such as `'vpce-08d2bf15fac5001c9'`. |
| `azure` | `{ linkId: number }` | The link ID of the Azure private endpoint the visitor came through. |
| `gcp` | `{ pscConnectionId: string }` | The Google Cloud Private Service Connect connection ID, as a decimal string, since it's a 64-bit number. |
| `tlvs` | `{ type, value }[]` | Every TLV in the header, decoded or not. |

`LOCAL` headers, v1 `PROXY UNKNOWN`, and v2 headers for Unix sockets or with an unspecified family or transport carry
no IP addresses. Their connections keep the socket's own addresses and don't get `clientAddress` and the other 1.x
properties, but `proxyHeader()` still returns what they carried. A v2 header for UDP sets the addresses like a TCP one,
with `transport: 'udp'`.

### TLS fields

| Field | What it is |
|---|---|
| `encrypted` | The visitor connected to the proxy over TLS. |
| `certInConnection` | The visitor sent a client certificate on this connection. |
| `certInSession` | The visitor sent a client certificate at least once in this TLS session. |
| `certVerified` | The visitor sent a client certificate over TLS and the proxy verified it. |
| `verifyResult` | The raw verify result from the header. |
| `version` | The TLS version, such as `'TLSv1.3'`. |
| `commonName` | The common name (CN) of the client certificate. |
| `cipher` | The cipher, such as `'ECDHE-RSA-AES128-GCM-SHA256'`. |
| `signatureAlgorithm` | The signature algorithm of the proxy's own certificate, such as `'RSA-SHA256'`. |
| `keyAlgorithm` | The key algorithm of the proxy's own certificate, such as `'RSA2048'`. |
| `group` | The key exchange group, such as `'secp256r1'`. |
| `signatureScheme` | The signature scheme the proxy used in the handshake, such as `'rsa_pss_rsae_sha256'`. |
| `certificate` | The client certificate, DER-encoded, as a `Buffer`. |

Check `certVerified` rather than `verifyResult === 0`. Proxies don't agree on `verifyResult` when the visitor sent no
certificate, and `certVerified` is only true when one was sent.

### `parse(bytes)`

`parse(bytes)` reads a PROXY header, v1 or v2, from bytes your code already has, such as a UDP datagram, a buffer
another server read or a test fixture. The `kind` of its result says what the bytes start with.

| `kind` | Fields | What it means |
|---|---|---|
| `header` | `header`, `length` | The bytes start with a complete header, `length` bytes long. `header` is what `proxyHeader()` returns for a connection that sends it. |
| `more` | `needed` | The bytes may start a header, but there are too few of them to tell. |
| `none` | | The bytes don't start with a PROXY header. |
| `broken` | `code`, `message` | The bytes start a header that `attach()` would close the connection for. `code` is `'malformed'` or `'checksum'`, as in [Errors](#errors), and `message` says what's wrong. |

`needed` is how many more bytes can follow without going past the end of the header. A reader that reads at most that
many before it calls `parse()` again, with all the bytes so far, leaves the data after the header unread. The fields of
a v1 line are checked once its CR LF arrives, so a line that is already invalid, such as `PROXY XYZ`, answers `more`
until then.

`readHeader` reads a socket this way, and the echo server below sends back what follows the header. It settles with
`parse()`'s answer, or with `more` if the connection ends first.

```ts
import net, { type Socket } from 'node:net';
import { parse, type ParseResult } from '@kldzj/proxy-protocol';

function readHeader(socket: Socket): Promise<ParseResult> {
  return new Promise((resolve) => {
    let bytes = Buffer.alloc(0);
    let result = parse(bytes);
    const done = () => {
      socket.off('readable', onReadable).off('end', done).off('close', done).off('error', done);
      resolve(result);
    };
    const onReadable = () => {
      // only the end of the stream brings 'readable' with nothing buffered
      if (socket.readableLength === 0) return done();
      // reads while bytes are buffered, as Node.js emits no new 'readable' for them, and never past what parse() needs
      while (result.kind === 'more' && socket.readableLength > 0) {
        bytes = Buffer.concat([bytes, socket.read(Math.min(result.needed, socket.readableLength))]);
        result = parse(bytes);
      }
      if (result.kind !== 'more') done();
    };
    socket.on('readable', onReadable).on('end', done).on('close', done).on('error', done);
    if (socket.readableLength > 0) onReadable();
    // a socket that has ended or closed emits none of these again
    if (result.kind === 'more' && !socket.readable) done();
  });
}

const server = net.createServer(async (socket) => {
  socket.on('error', (error) => console.warn(error.message));
  const deadline = setTimeout(() => socket.destroy(), 10_000);
  const result = await readHeader(socket);
  clearTimeout(deadline);
  if (result.kind !== 'header') return socket.destroy();
  const visitor = result.header.source;
  if (visitor && 'address' in visitor) socket.write(`Your address is ${visitor.address}\n`);
  socket.pipe(socket);
});
server.listen(8080);
```

The server listens for `'error'` itself, since `readHeader` removes its listeners once it settles. It gives each
connection 10 seconds from the moment it arrives to send its header, so a peer that sends a byte at a time can't stretch
that limit. For `none` and `broken`, the bytes `readHeader` read are gone from the socket, which suits a server that
requires the header. A server that also accepts connections without one can use `attach()` with `strict: false`.

In a test, `parse()` can check what your own code writes, such as the header a TCP relay sends to its backend.

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '@kldzj/proxy-protocol';
import { encodeProxyHeader } from './relay.js';

test('encodeProxyHeader writes a v2 header for TCP over IPv4', () => {
  const visitor = { address: '203.0.113.7', port: 51234 };
  const relay = { address: '10.0.0.5', port: 443 };
  const bytes = encodeProxyHeader(visitor, relay);
  assert.deepEqual(parse(bytes), {
    kind: 'header',
    length: bytes.length,
    header: {
      version: 2,
      command: 'proxy',
      family: 'ipv4',
      transport: 'tcp',
      source: visitor,
      destination: relay,
      tlvs: [],
    },
  });
});
```

`parse()` takes any `Uint8Array`, including a `Buffer`, and throws a `TypeError` only for an argument of another type,
such as a string or an `ArrayBuffer`.

`@kldzj/proxy-protocol/parse` exports `parse()` and the types `ParseResult`, `ProxyHeader`, `Endpoint` and `Tlv`. It
loads only the parser, without `attach()`, for code that doesn't serve connections. Like the rest of the package,
`parse()` needs Node.js 22 or later.

## Errors

When the library rejects a connection, the server emits `'proxyProtocolError'` with a `ProtocolError` and the socket.
The socket is already destroyed. Its `remoteAddress` normally gives you the peer's address for your logs. A socket
forwarded by another attached server keeps any visitor address that server already applied. The address can be
unavailable if the raw or TLS socket was sealed before Node.js read it.

The library rejects connections without throwing or emitting `'error'` on the socket, with or without a
`'proxyProtocolError'` listener. Exceptions from your own listeners and stream hooks still propagate. Passing in a
frozen socket with `emit('connection')` can still throw, from that call or later from Node.js's own code, as the socket
can't take the properties that Node.js and the library add. A frozen socket that reaches Node.js's TLS code can also
make Node.js abort the process when the peer hangs up, with or without the library, so don't freeze sockets.

```ts
import type { Socket } from 'node:net';
import type { ProtocolError } from '@kldzj/proxy-protocol';

server.on('proxyProtocolError', (error: ProtocolError, socket: Socket) => {
  console.warn(`Closed a connection from ${socket.remoteAddress} (${error.code}): ${error.message}`);
});
```

The library writes `error.message` itself and never puts the peer's bytes in it. Those are in `error.received`, a
`Buffer` of up to the first 256 bytes, which you can log as hex. `ProtocolError` is exported, so
`instanceof ProtocolError` works.

| `code` | What happened | What to do |
|---|---|---|
| `untrusted` | The connection came from an address that isn't in `from`. | Add the load balancer's address to `from`. Checks that connect directly need [their own port or `strict: false`](#health-checks-and-kubernetes-probes). |
| `missing` | A listed peer sent something other than a PROXY header. | Turn the header on at the load balancer, or set `strict: false` to accept connections without one. |
| `malformed` | The header breaks the protocol, is longer than the limit (107 bytes for v1, 16 KiB for v2), has more than 64 TLVs, or the connection ended in the middle of it. | Check the load balancer's PROXY protocol settings. |
| `checksum` | The v2 header's CRC32C doesn't match its contents, so the header was changed in transit or forged. | Check what sits between the load balancer and the server. |
| `timeout` | No complete header arrived within `headerTimeout`. | Check that the load balancer sends one, or raise `headerTimeout`. |
| `unsupported` | The library can't read the socket's header safely, or can't give the socket the visitor's address, as when other code read from it first. | Find the cause in [Sockets closed as `unsupported`](#sockets-closed-as-unsupported). |

### Sockets closed as `unsupported`

These are the causes, with what to do about each.

| Cause | What to do |
|---|---|
| The socket is a Proxy, or a TLS socket made over one. | Pass in the stream itself, and make TLS sockets over it. |
| The stream decodes what it reads into text or objects. | Call `setEncoding()` only once your code has the socket. |
| The socket takes no new properties, or has a `remoteAddress` of its own that can't be redefined. | Pass in a stream the library can add properties to, or set `overrideRemote: false` if only `remoteAddress` is fixed. |
| The socket is frozen, so the library can't listen to it. | Pass in a stream that isn't frozen. |
| Other code read from the socket and didn't put the bytes back ([Sockets passed in](#sockets-passed-in-with-emitconnection)). | Pass the socket in before reading from it, or put back what you read with `unshift()`. |
| Other code read from a stream that doesn't count the bytes it holds, such as a `PassThrough`, before the library read the header ([Sockets passed in](#sockets-passed-in-with-emitconnection)). | Pass the stream in before reading from it, and leave it alone until your code has it. |
| The socket comes from the `'upgrade'` or `'connect'` event of an `http` server without the library, whose parser read the request from it ([Sockets passed in](#sockets-passed-in-with-emitconnection)). | Attach that `http` server too, or pass such sockets only to servers without the library. |
| On a TLS server, code that ran during the handshake, such as an `SNICallback`, sealed the TLS socket or fixed one of its address properties. | Change a TLS socket's properties only once your code has it. |
| Node.js couldn't read the addresses of a socket that was sealed before it was passed in, or while a TLS server held it for its header. | Seal a socket only once the server has handed it to your code. |
| A stream hook threw while the library was setting up the connection. | Check the stream's `'newListener'` and `'removeListener'` hooks. The original exception still propagates. |
| The stream threw while the library was reading the header. | Check its `read()` method and `'data'` listeners. The original exception still propagates. |
| A TLS socket was passed on during the handshake and the receiving server couldn't link it to the connection under it. | Pass it on from the TLS server's `'secureConnection'` listener. |
| A TLS socket was made over a socket that an attached server still holds for its header ([One header per connection](#one-header-per-connection)). | Make the TLS socket once your code has the socket from that server. |
| The global scope takes no new properties, as under SES lockdown, so each copy of the library marks the sockets it reads on the socket itself, and this stream can't take the mark. | Pass in a stream the library can add properties to. |

### Dropped connections

Each connection the library holds is handed on to your code, closed with `'proxyProtocolError'`, or dropped. A
connection is dropped when it ends before there is anything to report, such as a health check that connects and closes.
The server then emits `'proxyProtocolDrop'` with the reason and the socket, which is already destroyed. Its
`remoteAddress` is still the peer's, since the library puts the visitor's address on a socket only as it hands the
connection on. The library never logs drops itself, so listen for the event to count or log them.

```ts
import type { ProxyProtocolDropReason } from '@kldzj/proxy-protocol';

const drops = new Map<ProxyProtocolDropReason, number>();
server.on('proxyProtocolDrop', (reason: ProxyProtocolDropReason) => {
  drops.set(reason, (drops.get(reason) ?? 0) + 1);
});
```

| `reason` | What happened |
|---|---|
| `closed` | The peer ended the connection before sending anything. |
| `reset` | The peer reset the connection or it failed, or other code destroyed the socket with an error, before or while the library held it. A connection reset before the server accepted it has no address to check against `from`. A strict server drops it this way too, and one with `strict: false` hands it on unread. |
| `server-closed` | `server.close()`, `closeAllConnections()` or disposing the server destroyed it. |
| `destroyed` | Other code destroyed the socket without an error, before or while the library held it. |

### Mistakes in your code

These mistakes throw a `TypeError` whose message says what to do instead. `attach` and `proxy` check the options when
they are called, and throw for

- options that aren't an object, or that have no `from`;
- a `from` that is an empty list, or neither a string nor a list, such as `null`;
- an entry in `from` that isn't an IP address or a CIDR range, such as a host name, an address with a zone such as
  `fe80::1%eth0`, or a bad prefix length such as `/33` on an IPv4 address, and `'anywhere'` listed with other entries;
- a range with host bits set, such as `10.0.0.1/8`, or an IPv4 address or range in IPv4-mapped form, such as
  `::ffff:10.0.0.0/104` (both messages suggest `10.0.0.0/8`);
- a `strict` or `overrideRemote` that isn't `true` or `false`, and a `headerTimeout` that isn't a positive, finite
  number of milliseconds;
- an unknown option, such as `overideRemote`, and the 1.x options `timeout` and `ignoreStrictExceptions`.

`attach` also throws when it is called for

- a module such as `http` (the message names `proxy`), or anything else that isn't a `net`, `tls`, `http`, `https` or
  `http2` server;
- a server created with `pauseOnConnect`;
- a server the library can't put its own `emit()`, `close()`, `closeAllConnections()` and `[Symbol.asyncDispose]()` on.
  That is a server with one of them as a property of its own that can't be redefined, or one that takes no new
  properties and gets one of them from its prototype, as a sealed or frozen server does. Where the global scope takes
  no new properties either, the library marks the server itself, so it refuses every server that takes no new
  properties;
- a server that already has the library. That includes a server attached by an earlier `attach` call, by the `proxy`
  copy that created it, or by another installed copy.

`proxy` also throws when it is called with `null` or anything else that isn't an object, with an object that has no
`createServer` or `createSecureServer`, such as `{}`, and with a server, where the message names `attach`.

The copy's `createServer` or `createSecureServer` throws when it creates a server, if the module's own function returns
something that isn't a server, a server created with `pauseOnConnect`, a server `attach` refuses because it can't put
its methods on it, or a server that already has the library.

`attach` and `proxy` both throw if `globalThis[Symbol.for('@kldzj/proxy-protocol')]`, where copies of the library keep
what they share, holds something the library didn't put there.

Creating a `ProtocolError` with a code other than the six above throws as well.

## Notes

### Health checks and Kubernetes probes

Health checks from the load balancer come from a listed address, so with `strict` on they need a header too. HAProxy's
v2 checks send a `LOCAL` header, which carries no addresses and passes. Its v1 checks send a header with HAProxy's own
addresses. A check that connects and closes without sending anything is dropped as `closed`.

HAProxy's plain TCP checks send a header and reset the connection at once. A check accepted in time is handed to your
code with its header. A check reset before the server accepted it has lost its peer's address, so a strict server drops
it as `reset`, and one with `strict: false` hands it on unread, with the header as data. A check that reaches your code
ends as it would without the library, usually with an `ECONNRESET` error. On a server with `from: 'anywhere'`, which
needs no peer address, every such check reaches your code with its header.

A Kubernetes probe connects to the pod directly. A `tcpSocket` probe connects and closes, so it passes and is dropped
as `closed`. An `httpGet` probe sends a request without a header. A strict server closes it as `untrusted`, or as
`missing` if the node's address is in `from`, and the probe fails. Serve such probes on a separate port without
`attach`, or set `strict: false`. That is safe while `from` lists your load balancer, because the library still reads
headers only from listed peers.

### Code that sees the proxy's address

The `blockList` option of `net.createServer()`, `server.maxConnections` and its `'drop'` event, and the `net.server.socket`
diagnostics channel all take effect before the visitor's address is on the socket. They see the load balancer's
address, so block visitors in your own code after the header. TLS callbacks such as `pskCallback` also see the load
balancer's address until the TLS socket reaches the server or a callback passes it to another attached server.

### What your code sees of a connection

Your code gets a connection that the server accepted itself as it would without the library and without the header. It
reads the same bytes after the header, each once and in order, then `'end'` and `'close'`, with whichever stream API it
uses. The `'connection'` listeners run once the header is complete instead of when the connection is accepted. These
are the other differences.

- Bytes that came with the header are already in the socket's buffer when the `'connection'` listeners run. A `read()`
  there returns them, and the first `'data'` can come before a `process.nextTick()` callback that the listener queues
  after it starts reading.
- A TCP socket's `bytesRead` counts the header's bytes, which your code doesn't get. A TLS socket's counts only the
  bytes it decrypted.
- A server created with a `highWaterMark` of 0 hands on sockets with a mark of 1. The library reads such a socket's
  header a byte at a time, and Node.js raises the mark of a stream that is read past it.
- On `tls`, `https` and `http2` servers, a `'data'` listener on the TCP socket in a `'connection'` listener hears the
  client's first bytes if they came with the header, such as the TLS ClientHello or the HTTP/2 preface. Node.js's TLS
  socket and HTTP/2 session take the bytes already in the TCP socket's buffer through its stream, while the bytes that
  come later go straight from the connection to them, as without the library. The handshake and the requests go
  through either way.
- Once your code has the socket, the library has added nothing to it but the visitor's address in `remoteAddress`,
  `remotePort`, `remoteFamily`, `clientAddress`, `clientPort`, `proxyAddress` and `proxyPort`, and has no listeners
  on it. On TLS servers it keeps one `'close'` listener on the TCP socket, on every Node.js version, until the server
  emits the TLS socket over it in an event such as `'secureConnection'`, code passes that TLS socket to another
  attached server, or the TCP socket closes. While it holds a socket, it listens for `'readable'`, `'error'`, `'end'`
  and `'close'`.

### Sockets that were read

The library reads the header with `read()` before your code gets the socket, so `socket.readableDidRead` and
`stream.Readable.isDisturbed(socket)` are true. Code that refuses a stream that was read from, such as
`new Response(socket)`, throws a `TypeError`. A socket from an unlisted peer that a server with `strict: false` hands on
unread is untouched.

### One header per connection

The library reads one header per connection, and whatever follows it is handed on as data. Two proxies in a row that
both send a header, such as Cloudflare Spectrum in front of an AWS Network Load Balancer, deliver two, so switch the
header off on one of them.

If another attached server is still reading a socket's header or has closed the socket, an attached server you pass it
to leaves it alone. Its listeners don't get the socket, and it emits no event for it.

A socket that another attached server has read keeps that server's header, and this server's `from` and `strict` don't
apply to it. The same goes for the TLS sockets of an attached `tls`, `https` or secure `http2` server that your code
passes on to another server, as ALPN or SNI routing does, since they count as read when the TCP socket under them was.
On TCP this also works when a handshake callback such as `SNICallback` passes the socket on. The receiving server
gets the header as soon as it gets the socket. Later callbacks see the same socket with the header applied.
Leave `tlsSocket.socket` as Node.js set it, especially on streams without TCP addresses.

Copies of the library that share one global scope, such as two versions in node_modules, share this state. A copy
loaded in a `vm` context has that context's global scope, and shares nothing with copies outside it. Processes share
nothing either, so a socket moved to another process is read again there, as with
[sticky sessions](#sockets-passed-in-with-emitconnection).

On Node.js before 26.14, wait for `'secureConnection'` to pass on a TLS socket over a Unix socket, named pipe or
injected stream without TCP endpoints. If the global scope takes no new properties, also wait when passing a socket
between copies or when the first server let an unlisted peer through unread with `strict: false`. During the handshake
the receiving server can't identify the connection in these cases and closes it as `unsupported`. For routing during
the handshake on TCP, use 2.0.0-rc.1 or later on both servers.

On Node.js 26.14 and later, any TLS socket over a socket that was read counts as read, such as one from a TLS server
without the library or one your code makes for STARTTLS. An attached server you pass it to gives it the header of the
socket under it and reads none of its own. If an attached server still holds the socket under it for its header, the
TLS socket is closed as `unsupported` instead. Before 26.14 nothing links such a TLS socket to the socket under it. An
attached server it reaches reads it as a new connection from the load balancer, and takes a header that the visitor
sends inside TLS. On those versions, attach the TLS server as well, and pass a TLS socket your code makes only to
servers without the library. Even on 26.14 and later, a TLS socket made over another stream that wraps the socket
isn't linked to it. Pass such a TLS socket only to servers without the library, or to ones whose `from` doesn't list
the address it reports.

When an attached `net` server passes its sockets to a `tls`, `https` or secure `http2` server with
`emit('connection', socket)`, as a protocol multiplexer does, the TLS sockets get the visitor's address only if the TLS
server is attached as well.

### Sockets passed in with `emit('connection')`

A protocol multiplexer, or other code that passes a socket to an attached server with `server.emit('connection',
socket)`, keeps the socket as it would without the library. Its listeners and pipes hear the bytes as they come off the
wire, the header included, each once and in order, and the library undoes nothing that code set up.

The server's app gets the socket as it would from code that waited for the header, read it, put the rest back with
`unshift()` and then called `emit('connection', socket)`. If the whole header is in the socket already, the app's
`'connection'` listeners run within your `emit()` call. Otherwise they run once the rest of the header arrives.

The library reads the header from the socket's own buffer through the stream API, so bytes that your code puts back with
`unshift()` are read first, in their order. `push()` adds bytes after what the socket already holds, so it can't put
them back. If your code read bytes from the socket and didn't put them back by the time the library needs them, what
follows can't be trusted to start with the header, and a socket from a listed peer or on a strict server is closed as
`unsupported`.

A `net.Socket` with a connection counts the bytes it read, which shows this. The count covers what was read through that
socket object in this process, so bytes taken from the file descriptor directly, or read by another process that has the
handle, can't be seen. A stream without a count, such as a `PassThrough` or a `net.Socket` without a connection, is
closed as `unsupported` if other code read from it before the library's first read. So is a socket that holds more bytes
than its count shows and was read from, as when bytes are put back twice. The library can't see reads from a stream
without a count between the pieces it reads itself, so pass such a stream in before reading from it, and leave it alone
until the app has it.

With sticky sessions across processes, attach only the worker's server. A worker can't see what the primary read, and
reads the first bytes of each socket it gets as the header. Put the primary's first chunk back with `unshift()`, as
`@socket.io/sticky` does, and those bytes are the load balancer's header. If the primary's server has the library too,
it has read the header already. A chunk replayed with `socket.emit('data', chunk)` never reaches the socket's buffer.
Either way the worker reads the visitor's own bytes as the header, and the visitor chooses its address.

A socket from the `'upgrade'` or `'connect'` event of an `http` server without the library is closed as `unsupported`
from a listed peer or on a strict server, because the server's parser read the request from it. Its count can't tell
that request from a header that other code took off, so the library fails closed. The same goes for any code that reads
the opening bytes of a protocol from the connection itself before it passes the socket on. If that `http` server is
attached too, it read the socket's header first, and other attached servers hand the socket on with the visitor's
address ([One header per connection](#one-header-per-connection)). So attach that server as well, or pass such sockets
only to servers without the library.

These are the differences from the same code without the library.

- The listeners of the code that passed the socket on hear the header in the pieces the library reads it in, which
  never go past its end.
- They may hear an extra `'resume'` as the library stops listening and Node.js restarts the flow for their `'data'`
  listeners.
- With `strict: false`, the library reads the first bytes of a listed peer's socket without a header, up to 12 of them,
  and puts them back, so those listeners hear them twice. The stream API has no way to read bytes without emitting them
  as `'data'`.
- A pause of the code that passed the socket on is kept, unless Node.js lifts it as that code's last `'readable'`
  listener goes. `http`, `tls`, `https` and `http2` servers read the connection themselves and get the request either
  way, as without the library, so the library doesn't keep the pause for them.
- An app that starts to read on a later tick misses the bytes that flow to the `'data'` listeners or pipes of the code
  that passed the socket on, as it would from code that read the header first.
- If nothing listens for `'data'` and the stream holds several chunks when the header completes, the library takes
  them in one read, and the bytes after the header reach the app as one chunk. Code that reads the header with
  `read()` and puts the rest back does the same.
- A stream with a `highWaterMark` of 0 gets a mark of 1, and on TLS servers the code that passed the socket on hears
  the client's first bytes if they came with the header, as for a socket the server accepted itself
  ([What your code sees of a connection](#what-your-code-sees-of-a-connection)).

The library guards against what arrives over the network, and against code that passes sockets in the way Node.js
documents. Code that has a socket can always make the library read what it wants, for example by putting back a header
of its own with `unshift()`. Some things such code might do aren't supported and can let a visitor choose its address.
One example is writing the internal fields Node.js keeps on a socket, such as `_peername`.

### TLS servers on Node.js before 26.14

On `tls`, `https` and secure `http2` servers, the library reads the header from the TCP socket and copies the visitor's
address to the TLS socket on top of it. Node.js before 26.14 has no documented link between the two sockets, so the
library matches them by their addresses and ports. That leaves two gaps, which Node.js 26.14 and later close.

- If a client hangs up or resets before the handshake finishes, the `remoteAddress` of its `'tlsClientError'` socket
  is `undefined`. After OpenSSL errors and handshake timeouts, the socket does carry the visitor's address.
- If the server's connections have no remote address, its TLS sockets carry nothing from the header. Their
  `remoteAddress` is `undefined`, `proxyHeader()` returns `undefined` for them, and none of the 1.x properties is set.
  That's the case on a Unix socket or a named pipe, and for streams that aren't network sockets, passed in with
  `server.emit('connection', stream)`, even if your code gave the stream address and port properties. Such TLS sockets
  still count as read once the handshake completes, so another attached server they are passed on to reads no header
  from inside TLS. The first time a TLS socket goes without its header this way, the library
  warns once for the process, with the code `KLDZJ_PROXY_PROTOCOL_TLS_PIPE`. It can't tell which connection a TLS
  socket belongs to, so it warns when one arrives while a connection without addresses that sent a header is still
  open. That TLS socket may have had no header itself, in which case the warning comes early.

### Protocols where the server speaks first

In SMTP, FTP, MySQL and many game protocols, the server sends the first bytes. With `strict: false`, a client from a
listed address that waits for the greeting sends nothing, so the library hands it on only once `headerTimeout` has
passed. Clients from other addresses are handed on at once. Keep `strict` on for these protocols.

A TLS socket your code makes for STARTTLS, as SMTP and IMAP servers do, has the load balancer's address, and
`proxyHeader()` returns `undefined` for it. Read the visitor's address from the original socket, or pass that socket to
`proxyHeader()`. Whether you can pass the TLS socket on to an attached server depends on the Node.js version
([One header per connection](#one-header-per-connection)).

## `proxy(module, options)`

`proxy` is the API from 1.x. It returns a copy of a module such as `http`, in which `createServer` and
`createSecureServer` call `attach` on each server they create.

```ts
import http from 'node:http';
import { proxy } from '@kldzj/proxy-protocol';

const server = proxy(http, { from: ['10.0.0.0/8'] }).createServer((req, res) => {
  res.end(`Your address is ${req.socket.remoteAddress}\n`);
});
server.listen(8080);
```

Everything else on the copy is taken unchanged from the module. The copy's `Server` constructor isn't wrapped, so a
server made with `new Server()` isn't attached until you call `attach` on it. `proxy` doesn't change the module itself.
Set properties such as `globalAgent` on the module. Whether setting one on the copy reaches the module depends on the
property. `proxy` reads the options once, when it's called, and ignores later changes to the object.

## Upgrading from 1.x

- Add `from` with your load balancer's addresses, or `from: 'anywhere'` to trust every peer as 1.x did.
- `proxy()` returns a copy of the module and leaves the module itself unchanged, so use the value it returns. The
  copy's `Server` constructor isn't wrapped. Use `createServer`, or call `attach` on a server you construct
  ([`proxy(module, options)`](#proxymodule-options)).
- For other modules 1.x accepted, such as `spdy`, and for servers that a framework creates, call
  [`attach`](#quick-start) on the server.
- `strict` and `overrideRemote` now default to `true`, so `remoteAddress` is the visitor's address and connections
  without a header are closed. That includes health checks that send a request without a header
  ([Health checks](#health-checks-and-kubernetes-probes)). Pass `strict: false` to accept them. The
  `KLDZJ_PROXY_PROTOCOL_DEFAULTS` warning is gone.
- Remove `ignoreStrictExceptions` and `timeout`, which now throw. `headerTimeout` limits how long the header may take.
  On `net` and `tls` servers, the 1.x `timeout` kept applying after the header and ended idle connections. To keep
  that behavior, set an idle timeout on each socket, as [`headerTimeout`](#headertimeout) shows.
- `ProtocolError` has a `code`. The bytes received are now a `Buffer` in `received`. 1.x held them as ASCII text in
  `header`. The messages have changed since 1.x, which used `PROXY header timed out` and
  `non-PROXY protocol connection` among others. Match on `error.code` rather than the message.
- The `defaults` export, the wrapped module's `options` property and `server.proxyOptions` are gone.
- With `strict` on, a connection that closes without sending anything is no longer handed on.
- With `strict: false`, a listed peer that sends nothing is handed on once `headerTimeout` has passed. 1.0.2 closed
  and reported such a connection after `timeout` ran out. If you relied on that, keep `strict` on.
- `remoteFamily` now matches the address from the header. 1.x kept the server's own family.
- v1 addresses are checked, so a line with an invalid one is closed as `malformed`. IPv6 addresses from v1 lines are in
  the same format as Node.js's `remoteAddress`.
- A TLS server on a Unix socket or a named pipe needs Node.js 26.14 or later for its TLS sockets to get the header's
  addresses ([TLS servers on Node.js before 26.14](#tls-servers-on-nodejs-before-2614)).
- Node.js 22 or later is required.
- Only `@kldzj/proxy-protocol`, its `package.json` and two subpaths can be imported.
  `@kldzj/proxy-protocol/socket-properties` types `clientAddress` and the other 1.x properties on sockets
  ([The visitor's address](#the-visitors-address)), and `@kldzj/proxy-protocol/parse` exports
  [`parse(bytes)`](#parsebytes).

## History

1.x was a TypeScript port of [proxywrap](https://github.com/cusspvz/proxywrap) by
[Josh Dague](https://github.com/daguej) and [José Moreira](https://github.com/cusspvz). 2.0 is a new implementation,
written from the [PROXY protocol spec](https://www.haproxy.org/download/3.4/doc/proxy-protocol.txt). Thanks to Josh and
José for proxywrap.

## License

[MIT](https://github.com/kldzj/proxy-protocol/blob/main/LICENSE)
