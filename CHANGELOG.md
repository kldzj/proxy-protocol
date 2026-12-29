# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package uses
[Semantic Versioning](https://semver.org/).

Versions up to 1.0.1 have no changelog. The [git tags](https://github.com/kldzj/proxy-protocol/tags) show what
they contain.

## 2.0.0-rc.3 — 2026-12-29

### Added

- `parse(bytes)`, which reads a PROXY header, v1 or v2, from bytes your code already has, such as a UDP datagram or a
  test fixture. It returns the header and how many bytes it took, or says that more bytes are needed, that the bytes
  don't start a header or why the header is broken. `parse` and its result type, `ParseResult`, are exported from
  `@kldzj/proxy-protocol`.
  [`parse(bytes)`](https://github.com/kldzj/proxy-protocol/blob/v2.0.0-rc.3/README.md#parsebytes)
- `@kldzj/proxy-protocol/parse`, an import that loads only the parser, without `attach()`. It exports `parse()` and the
  types `ParseResult`, `ProxyHeader`, `Endpoint` and `Tlv`.

## 2.0.0-rc.2 — 2026-12-17

### Fixed

- Attached `net`, `http` and `http2.createServer()` servers now close a socket as `unsupported` if it was sealed
  before Node.js read its addresses, as TLS servers have since rc.1. Passing such a socket in with
  `emit('connection', socket)` used to throw a `TypeError`. Passing in a frozen socket can still throw, from that call
  or later from Node.js's own code.
  [Sockets closed as `unsupported`](https://github.com/kldzj/proxy-protocol/blob/v2.0.0-rc.2/README.md#sockets-closed-as-unsupported)
- When code that runs during a TLS handshake, such as an `SNICallback`, seals the TLS socket before Node.js has read
  its addresses, the `unsupported` error now says that the handshake code did it. In rc.1 the message said to pass
  the socket in before sealing it. A socket sealed while a TLS server held it for its header gets a message that says
  so too.

### Changed

- On `net`, `http` and `http2.createServer()` servers, a socket that code gave its own `remoteAddress` and then sealed,
  but not frozen, before Node.js read its addresses is now always closed as `unsupported`. With `strict` on, rc.1 closed
  it as `untrusted` if the peer wasn't listed, or as `missing` if a listed peer sent no header. It handed the socket on
  if its header had no addresses, such as v1 `UNKNOWN` or v2 `LOCAL`, or if `strict: false` let it through. On `http`
  and `http2.createServer()` servers, Node.js's own code then threw a `TypeError`.

## 2.0.0-rc.1 — 2026-12-15

### Fixed

- On Node.js before 26.14, a TLS socket passed from a handshake callback to another attached server on TCP now
  keeps the header the first server read. Both servers need 2.0.0-rc.1 or later for this. If Node.js can't link
  the sockets during the handshake, pass the TLS socket on from `'secureConnection'`.
  [One header per connection](https://github.com/kldzj/proxy-protocol/blob/v2.0.0-rc.1/README.md#one-header-per-connection)
- An injected stream with address properties keeps its own place on a TLS server, even when a TCP connection has
  the same addresses and ports. On Node.js before 26.14, the library now gives the documented
  `KLDZJ_PROXY_PROTOCOL_TLS_PIPE` warning for these streams too.
- On every supported Node.js version, a TLS server closes a socket as `unsupported` if sealing it prevented
  Node.js from reading its addresses.
- If a TLS socket can't take all the addresses from a sealed socket, it keeps its original address for the
  error report. A throwing cleanup hook no longer prevents a completed TLS handoff.
- If a listener throws during setup or a header read, the library now releases the connection immediately.
  With `strict: false`, the timeout could previously pass on a stream with missing bytes.

### Changed

- The library remembers up to 1,024 matching peer addresses per `from` list. It also creates fewer temporary
  arrays and buffer views when reading headers and passing sockets on, and skips TLV decoding for headers
  without TLVs.

## 2.0.0-rc.0 — 2026-12-13

2.0 is a new implementation, with `attach(server, options)` for any `net`, `http`, `https`, `tls` or `http2` server and
a required `from` option.
[Upgrading from 1.x](https://github.com/kldzj/proxy-protocol#upgrading-from-1x) lists what to change.

### Changed

- `from` is required. It lists the IPv4 and IPv6 addresses and CIDR ranges that may send a header. `from: 'anywhere'`
  trusts every peer, as 1.x did. With `strict` on, connections from other addresses are closed as `untrusted`. With
  `strict` off, they're handed on without being read.
  [What happens to a connection](https://github.com/kldzj/proxy-protocol#what-happens-to-a-connection)
- `strict` and `overrideRemote` now default to `true`, as 1.0.2 announced. Connections without a header are closed,
  and `remoteAddress` and `remotePort` are the visitor's.
- `remoteFamily` matches the address from the header. 1.x kept the server's own family.
- `proxy(module, options)` returns a copy of the module and leaves the module itself unchanged. On the copy, only
  `createServer` and `createSecureServer` call `attach` on each server they create, and the `Server` constructor isn't
  wrapped.
  [`proxy(module, options)`](https://github.com/kldzj/proxy-protocol#proxymodule-options)
- Options are checked when `attach` or `proxy` is called. A missing `from`, an invalid address or range, an unknown
  option and the removed 1.x options throw a `TypeError` that says what to do instead.
- `ProtocolError` has a `code`, one of `'malformed'`, `'missing'`, `'untrusted'`, `'timeout'`, `'checksum'` and
  `'unsupported'`. The bytes received are in `received`, a `Buffer` of at most 256 bytes, instead of `header`. The
  messages are new and never contain the peer's bytes.
- On a strict server, a connection that closes without sending anything is never handed on, and the server emits
  `'proxyProtocolDrop'` for it.
- With `strict` off, a listed peer that sends nothing is handed on once `headerTimeout` has passed. 1.0.2 closed and
  reported such a connection after `timeout` ran out.
- `server.close()`, `closeAllConnections()` and disposing the server with `await using` destroy the connections the
  library still holds and drop them as `server-closed`, so closing no longer waits for a connection that is still
  sending its header.
- v1 addresses are checked, so a line with an invalid one is closed as `malformed`. Each address in a line keeps its own
  family, even when it differs from the line's `TCP4` or `TCP6`, as with the plain IPv4 address nginx puts in a `TCP6`
  line behind another proxy. IPv6 addresses from v1 lines are in the same format as Node.js's `remoteAddress`.
- On Node.js before 26.14, the TLS sockets of a TLS server on a Unix socket or named pipe carry nothing from the header,
  and the library warns once per process with the code `KLDZJ_PROXY_PROTOCOL_TLS_PIPE`.
  [TLS servers on Node.js before 26.14](https://github.com/kldzj/proxy-protocol#tls-servers-on-nodejs-before-2614)
- Requires Node.js 22 or later, and TypeScript 5.2 or later for the types.
- The package has an exports map, so only `@kldzj/proxy-protocol`, `@kldzj/proxy-protocol/socket-properties` and
  `@kldzj/proxy-protocol/package.json` can be imported.
- No runtime dependencies.

### Added

- `attach(server, options)`, for any `net`, `http`, `https`, `tls` or `http2` server, including the one Express,
  Fastify, NestJS or a Next.js custom server creates.
  [Frameworks](https://github.com/kldzj/proxy-protocol#frameworks)
- Sockets your code passes in with `emit('connection', socket)` are read too. Code already listening on the socket hears
  the header, the server's app gets the rest, and a socket that other code read from first is closed as `unsupported`
  unless the library can tell the bytes were put back.
  [Sockets passed in](https://github.com/kldzj/proxy-protocol#sockets-passed-in-with-emitconnection)
- Several attached servers, and copies of the library that share a global scope, read each connection's header once.
  [One header per connection](https://github.com/kldzj/proxy-protocol#one-header-per-connection)
- The `headerTimeout` option, a deadline for the whole header that counts from the moment the connection arrives and
  applies on every kind of server. Its default is 10 seconds.
  [`headerTimeout`](https://github.com/kldzj/proxy-protocol#headertimeout)
- `proxyHeader(socket)`, which returns the parsed header with its version, command, family, transport, source and
  destination. [The header](https://github.com/kldzj/proxy-protocol#the-header)
- `@kldzj/proxy-protocol/socket-properties`, an import that adds `clientAddress`, `clientPort`, `proxyAddress` and
  `proxyPort` to the type of `net.Socket`. [The visitor's address](https://github.com/kldzj/proxy-protocol#the-visitors-address)
- Decoded v2 TLVs in `alpn`, `authority`, `uniqueId`, `netns`, `tls`, `aws`, `azure` and `gcp`. Every TLV, decoded or
  not, is also in `tlvs`.
- A CRC32C check for v2 headers that carry one. A mismatch closes the connection as `checksum`.
- The `'proxyProtocolDrop'` event, with a reason and the socket, for a connection that ends before the library hands
  it on or reports it, such as a health check that connects and closes. The library never logs these itself.
  [Dropped connections](https://github.com/kldzj/proxy-protocol#dropped-connections)
- Limits of 16 KiB and 64 TLVs on v2 headers. A header over either is closed as `malformed`.
- Tests against real HAProxy, nginx and Traefik.

### Removed

- The `timeout` option. `headerTimeout` limits how long the header may take. For the 1.x idle timeout on `net` and
  `tls` servers, call `socket.setTimeout(ms)` in the `'connection'` or `'secureConnection'` listener, and end the
  socket on its `'timeout'` event.
- The `ignoreStrictExceptions` option, which has had no effect since 1.0.2.
- The `defaults` export, the wrapped module's `options` property and `server.proxyOptions`.
- The `KLDZJ_PROXY_PROTOCOL_DEFAULTS` warning.

## 1.0.2 — 2026-12-11

Stops PROXY headers the package cannot read from crashing the process, and fixes headers that arrive in more than
one packet, IPv6 headers, health-check headers and the README's usage example. It also prints a warning if you
leave out `strict` or `overrideRemote`, which 1.x has never turned on by itself. Read "Changed" and "Options left
out" before you update.

### Fixed

- A server with `strict` on and `ignoreStrictExceptions` left out ended the whole process with an unhandled
  `'error'` event for many of the connections it rejected. Anyone who could reach the server could cause this. It
  happened for v2 headers with IPv6 addresses, v2 `LOCAL` headers without addresses (which proxies send for health
  checks), a v1 header split across two packets, a malformed line such as `PROXY GARBAGE`, and a first packet of
  fewer than 12 bytes that was not PROXY. Servers without `strict`, and those with `ignoreStrictExceptions: true`,
  were not affected. The connection is now closed without an error on its socket, and the server emits
  `'proxyProtocolError'` with the error and the socket.
- A header that arrived in more than one packet was judged on the first packet alone. A strict server rejected it,
  and a server without `strict` passed the bytes to your application, so an http server answered 400. The package
  now waits for the whole header, up to 107 bytes for v1, and the bytes after it reach your server unchanged.
  A connection without a header is still handed on as soon as its first bytes differ from a PROXY header.
- With a timeout set, a connection still waiting for its header was only half-closed when the time ran out, and a
  client that ignored the half-close kept it open. Such a connection is now destroyed and reported through
  `'proxyProtocolError'` as `PROXY header timed out`.
- v2 headers with IPv6 addresses set no addresses, and a strict server rejected them. Their addresses are now set,
  written the way Node.js writes `socket.remoteAddress`, such as `2001:db8::1`.
- `require('@kldzj/proxy-protocol').proxy(http)`, the README's example, threw `proxy is not a function`. The
  function is now exported as `proxy` as well as the default export, and ES modules can
  `import { proxy } from '@kldzj/proxy-protocol'`.
- Closing one server cut off the connections still waiting for their header on every other server made from the
  same wrapped module. Each server now keeps its own.
- A connection reset before its header was complete never emitted `'close'` to listeners added on the server's
  `'connection'` event, and the server kept it in its list of waiting connections until it closed. It now emits
  `'close'` and leaves the list.

### Changed (may need action)

- v2 `LOCAL` headers and v1 `PROXY UNKNOWN` headers now keep the connection's real addresses, as the PROXY
  protocol spec requires, and so do v2 headers for `AF_UNSPEC` or `AF_UNIX`. Proxies send `LOCAL` for their own
  health checks. 1.0.1 applied the addresses that some of these headers carried, so if your proxy sends `LOCAL`
  for client connections, those now show the proxy's address. A strict server rejected the other forms. None of
  these connections get `clientAddress`, `clientPort`, `proxyAddress` or `proxyPort`.
- A connection that starts with `PROXY` or the v2 signature and then breaks the protocol is closed whether `strict`
  is on or not, and reported through `'proxyProtocolError'`. That covers a malformed header, a v1 header longer
  than 107 bytes, and a header the client cut off by closing the connection. 1.0.1 passed these bytes to your
  application when `strict` was off.
- With a timeout set, a connection that sends nothing before the time runs out is closed and reported through
  `'proxyProtocolError'` as `PROXY header timed out`, with an empty `error.header`, whether `strict` is on or not.
  It no longer reaches your server. 1.0.1 half-closed it and then handed it to your server once the client closed.
- Rejected connections no longer emit `'error'` on their socket. If you listened for the `ProtocolError` there,
  listen for `'proxyProtocolError'` on the server.
- On a strict server, a short first packet that is not PROXY is now reported as `non-PROXY protocol connection`
  (1.0.1 said `PROXY protocol malformed header`). A header cut off by the client is reported as
  `PROXY header incomplete`.
- A `ProtocolError` is now named `ProtocolError` in its `name`, its stack and `String(error)` (1.0.1 said
  `Error`).
- `ignoreStrictExceptions` has no effect. A rejected connection can no longer end the process.

### Options left out

The README said that `strict` and `overrideRemote` default to `true`. In 1.x, a bug leaves both off when you
leave them out, and 1.0.2 keeps it that way so that updating does not drop any connections. With no
options, connections that send no PROXY header are accepted, and `socket.remoteAddress` is the load balancer's
address for every visitor. An IP allowlist that contains the load balancer then lets everyone in. Pass
`{ strict: true, overrideRemote: true }` yourself. 2.0.0 will apply the defaults to options left out.

### Added

- A warning, once per process, when `strict` or `overrideRemote` is left out. It names the options left out and
  says what 1.x does without them. Its code is `KLDZJ_PROXY_PROTOCOL_DEFAULTS`, so you can filter it, and passing
  both options, with any values, silences it.
- The server event `'proxyProtocolError'`, emitted with `(error, socket)` for each connection closed because of its
  PROXY header. `error.header` holds the bytes received.
- `ProtocolError` is exported, for `instanceof` checks in that listener.

### Docs

- The README describes what 1.x does with options left out, the new event and the headers that keep the real
  addresses. It explains that the `timeout` option applies to `net` and `tls` servers, and that `http`, `https`
  and `http2` servers need `server.setTimeout(ms)`. The usage example passes both options.
