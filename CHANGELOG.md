# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package uses
[Semantic Versioning](https://semver.org/).

Versions up to 1.0.1 have no changelog. The [git tags](https://github.com/kldzj/proxy-protocol/tags) show what
they contain.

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
