# proxy-protocol

Add PROXY v1 or v2 support to net, http, https, spdy and http2 servers. IPv4 and IPv6 protocols supported

## History

This module is a TypeScript rewrite of original [proxywrap](https://github.com/cusspvz/proxywrap) by [Josh Dague](https://github.com/daguej) and [José Moreira](https://github.com/cusspvz).

## What's the purpose of this module?

This module wraps node's various `Server` interfaces so that they are compatible with the [PROXY protocol](http://haproxy.1wt.eu/download/1.5/doc/proxy-protocol.txt). It automatically parses the PROXY headers and resets `socket.remoteAddress` and `socket.remotePort` so that they have the correct values.

This module is especially useful if you need to get the client IP address when you're behind an AWS ELB in TCP mode.

In HTTP or HTTPS mode (aka SSL termination at ELB), the ELB inserts `X-Forwarded-For` headers for you. However, in TCP mode, the ELB can't understand the underlying protocol, so you lose the client's IP address. With the PROXY protocol and this module, you're able to retain the client IP address with any protocol.

In order for this module to work with ELB, you must [enable the PROXY protocol on your ELB](http://docs.aws.amazon.com/ElasticLoadBalancing/latest/DeveloperGuide/enable-proxy-protocol.html) (or whatever proxy your app is behind).

## Compatibility

This module is only compatible with **LTS** and **latest stable** versions of [node](https://github.com/nodejs/node).

## Installing

```bash
npm install --save @kldzj/proxy-protocol
```

## Usage

**proxywrap** is a drop-in replacement. Here's a simple Express app:

```js
var http = require('http');
var proxiedHttp = require('@kldzj/proxy-protocol').proxy(http, { strict: true, overrideRemote: true });
var express = require('express');
var app = express();

// instead of http.createServer(app)
var srv = proxiedHttp.createServer(app).listen(80);

app.get('/', (req, res) => {
  res.send('IP = ' + req.socket.remoteAddress + ':' + req.socket.remotePort);
});
```

In TypeScript or an ES module, use `import { proxy } from '@kldzj/proxy-protocol'`. A default import in an ES module gives the whole module, because the package is CommonJS.

The magic happens in the `proxy()` call. It wraps the module's `Server` constructor and handles a bunch of messy details for you.

You can do the same with `net` (raw TCP streams), `https`, and `spdy`. It will probably work with other modules that follow the same pattern, but none have been tested.

_Note_: If you're wrapping [node-spdy](https://github.com/indutny/node-spdy), its exports are a little strange:

    var proxiedSpdy = require('@kldzj/proxy-protocol').proxy(require('spdy').server);

This also adds to all your sockets the properties:

- `socket.clientAddress` - The IP Address that connected to your PROXY.
- `socket.clientPort` - The Port used by who connected to your PROXY.
- `socket.proxyAddress` - The IP Address exposed on Client <-> Proxy side.
- `socket.proxyPort` - The Port exposed on Client <-> Proxy side. Useful for detecting SSL on AWS ELB.
- `socket.remoteAddress` [optional] - Same as `socket.clientAddress`, used for compatibility purposes.
- `socket.remotePort` [optional] - Same as `socket.clientPort`, used for compatibility purposes.

IPv6 addresses from a v2 header are written the way Node.js writes `socket.remoteAddress`, such as `2001:db8::1`. A v1 header's addresses are used as sent.

Some headers carry no client address. Proxies send a v2 `LOCAL` header for their own health checks, and v1 `PROXY UNKNOWN` or a v2 header for `AF_UNSPEC` or `AF_UNIX` says that the address is unknown or not an IP address. These connections are accepted and keep their real addresses, as a connection without a header does, and they get none of the properties above.

Anyone who can connect to your server directly can send a PROXY header with any address in it. Only the proxy (whether ELB, HAProxy, or something else) should be able to connect to node.

### Pass `strict` and `overrideRemote`

In 1.x, every option you leave out is off, whatever `defaults` says. With no options, connections that send no PROXY header are accepted, and `socket.remoteAddress` is the load balancer's address for every visitor. An IP allowlist that contains the load balancer then lets everyone in. Pass both options yourself, as in the example above:

```js
require('@kldzj/proxy-protocol').proxy(http, { strict: true, overrideRemote: true });
```

Until you pass both, with whichever values you want, the package prints one warning per process with the code `KLDZJ_PROXY_PROTOCOL_DEFAULTS`. 2.0.0 will apply `defaults` to the options you leave out.

## API

### `proxy(Server[, options])`

Wraps something that inherits from the `net` module, exposing a `Server` and `createServer`. Returns the same module patched to support the PROXY protocol. The package's default export is the same function.

Options:

- `strict`: Incoming connections must start with a PROXY header (v1 or v2), and a connection that doesn't is closed. With `strict` off, such connections are accepted and keep their real addresses. Turning it off poses a security risk, so turn it on in production.

- `overrideRemote`: Sets `socket.remoteAddress` and `socket.remotePort` to the client's address and port from the PROXY header. With it off, they hold the address and port of your load balancer, and the client's are in `socket.clientAddress` and `socket.clientPort`.

- `timeout`: An idle timeout in milliseconds for `net` and `tls` servers. A connection still waiting for its PROXY header when the time runs out is closed and reported through `'proxyProtocolError'`, including one that has sent nothing yet. After the header the timeout still applies, and an idle connection is ended. `http`, `https` and `http2` servers ignore this option. Call `server.setTimeout(ms)` on them instead, which treats a connection waiting for its header the same way. With no timeout, a connection whose header never completes is held until the client closes it.

- `ignoreStrictExceptions`: Has no effect since 1.0.2. In 1.0.1, a strict server without it could end the process with an `uncaughtException` when it rejected a connection. A rejected connection now never emits `'error'` on its socket, and the server emits `'proxyProtocolError'` instead.

### Event `'proxyProtocolError'`

The server emits `'proxyProtocolError'` with `(error, socket)` when it closes a connection because of its PROXY header. That happens for a header that is malformed, too long, cut off or still incomplete when a timeout runs out, and for a connection that sends data without a header when `strict` is on. A connection that starts with `PROXY` or the v2 signature and then breaks the protocol is closed whether `strict` is on or not. A connection that sent nothing before a timeout ran out also arrives here, with an empty `error.header`, and never reaches your server, with or without `strict`.

`error` is a `ProtocolError`, which the package exports, and `error.header` holds the bytes received so far as ASCII text. The socket is already destroyed, but `socket.remoteAddress` still gives the address that connected, for your logs.

```js
server.on('proxyProtocolError', (error, socket) => {
  console.warn('Closed %s: %s', socket.remoteAddress, error.message);
});
```

## Thanks

Thanks to all contributors and special thanks to [Josh Dague](https://github.com/daguej) for creating original [proxywrap](https://github.com/daguej/node-proxywrap).
