import * as proxyProtocol from 'proxy-protocol-js';
import { Server, Socket } from 'net';
import ProtocolError from './errors/ProtocolError';

export { ProtocolError };

export interface ProxyOptions {
  strict: boolean;
  // unused: a rejected connection never emits 'error' on its socket
  ignoreStrictExceptions: boolean;
  overrideRemote: boolean;
  timeout?: number;
}

export const defaults: ProxyOptions = {
  strict: true,
  ignoreStrictExceptions: false,
  overrideRemote: true,
};

// The values of options left out. 1.x keeps them all off, so that connections without a PROXY header, such as health
// checks, are not dropped. 2.0.0 applies `defaults` instead.
const optionsLeftOut: ProxyOptions = {
  strict: false,
  ignoreStrictExceptions: false,
  overrideRemote: false,
};

// What a server does when an option is left out, for the warning below.
const leftOutEffects = {
  strict: 'Without strict, connections that send no PROXY header are accepted.',
  overrideRemote:
    "Without overrideRemote, socket.remoteAddress is the load balancer's address for every visitor, and the " +
    "visitor's address is in socket.clientAddress.",
};

let warnedAboutOptionsLeftOut = false;

// Tells users who left out strict or overrideRemote what 1.x does without them, once per process.
function warnAboutOptionsLeftOut(passed?: Partial<ProxyOptions>) {
  if (warnedAboutOptionsLeftOut) return;
  const leftOut = (['strict', 'overrideRemote'] as const).filter((name) => passed?.[name] === undefined);
  if (leftOut.length === 0) return;
  warnedAboutOptionsLeftOut = true;
  const names = leftOut.length === 2 ? 'strict and overrideRemote options' : `${leftOut[0]} option`;
  const message =
    `The ${names} of @kldzj/proxy-protocol ${leftOut.length === 2 ? 'were' : 'was'} left out. ` +
    leftOut.map((name) => leftOutEffects[name]).join(' ') +
    ' Pass strict and overrideRemote explicitly, as true or false, to choose the behaviour and silence this warning.';
  process.emitWarning(message, { type: 'Warning', code: 'KLDZJ_PROXY_PROTOCOL_DEFAULTS' });
}

export interface ProxyHeaders {
  remoteAddress: string;
  remotePort: number;
  localAddress: string;
  localPort: number;
}

const proxyProtocolFields = ['remoteAddress', 'remotePort', 'clientAddress', 'clientPort', 'proxyAddress', 'proxyPort'];

const v1Signature = Buffer.from('PROXY');
const v2Signature = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);
// A v1 header is at most 107 bytes long, CRLF included: "PROXY UNKNOWN", two IPv6 addresses and two ports.
const v1MaxLength = 107;
// A v2 header starts with 16 bytes: the signature, the version and command, the family, and the length of the rest.
const v2PreambleLength = 16;
const v2MaxLength = v2PreambleLength + 0xffff;

const mapV1ProxyInfo = (info: proxyProtocol.V1ProxyProtocol): ProxyHeaders => ({
  localAddress: info.destination.ipAddress,
  localPort: info.destination.port,
  remoteAddress: info.source.ipAddress,
  remotePort: info.source.port,
});

// Writes a 16-byte IPv6 address the way Node.js writes socket.remoteAddress (libuv's inet_ntop, RFC 5952): lowercase
// hex without leading zeroes, the longest run of two or more zero groups (the first, if tied) as '::', and the last
// 4 bytes as a dotted quad for IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) addresses.
function formatIPv6(bytes: ArrayLike<number>): string {
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i] << 8) | bytes[i + 1]);

  let zeroesStart = -1;
  let zeroesLength = 0;
  for (let i = 0; i < 8; ) {
    let end = i;
    while (end < 8 && groups[end] === 0) end++;
    if (end - i > zeroesLength) {
      zeroesStart = i;
      zeroesLength = end - i;
    }
    i = end === i ? i + 1 : end;
  }
  if (zeroesLength < 2) zeroesStart = -1;

  if (zeroesStart === 0 && (zeroesLength === 6 || (zeroesLength === 5 && groups[5] === 0xffff))) {
    const ipv4 = `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
    return zeroesLength === 6 ? `::${ipv4}` : `::ffff:${ipv4}`;
  }

  const hex = (from: number, to: number) => groups.slice(from, to).map((group) => group.toString(16)).join(':');
  if (zeroesStart === -1) return hex(0, 8);
  return `${hex(0, zeroesStart)}::${hex(zeroesStart + zeroesLength, 8)}`;
}

// The addresses of a v2 PROXY header, or null for a family with none to use (AF_UNSPEC, AF_UNIX), whose connections
// keep their real addresses.
const mapV2ProxyInfo = (info: proxyProtocol.V2ProxyProtocol): ProxyHeaders | null => {
  const address = info.proxyAddress;
  if (address instanceof proxyProtocol.IPv4ProxyAddress) {
    return {
      localAddress: address.destinationAddress.address.join('.'),
      localPort: address.destinationPort,
      remoteAddress: address.sourceAddress.address.join('.'),
      remotePort: address.sourcePort,
    };
  }
  if (address instanceof proxyProtocol.IPv6ProxyAddress) {
    return {
      localAddress: formatIPv6(address.destinationAddress.address),
      localPort: address.destinationPort,
      remoteAddress: formatIPv6(address.sourceAddress.address),
      remotePort: address.sourcePort,
    };
  }
  return null;
};

// What the bytes received so far say about the PROXY header at the start of a connection.
type Header =
  // the bytes so far match the start of a header; more are needed to tell
  | { status: 'incomplete' }
  // the connection does not start with a PROXY header
  | { status: 'none' }
  // the connection starts like a PROXY header, but the header is not valid
  | { status: 'invalid'; message: string }
  // a valid header of `length` bytes; `info` is null when it carries no addresses to use
  | { status: 'complete'; length: number; info: ProxyHeaders | null };

const incomplete: Header = { status: 'incomplete' };
const malformed: Header = { status: 'invalid', message: 'PROXY protocol malformed header' };
const tooLong: Header = { status: 'invalid', message: 'PROXY header too long' };

// Whether the start of `buf` is all of `signature`, a part of it so far, or something else.
function compareSignature(buf: Buffer, signature: Buffer): 'match' | 'prefix' | 'mismatch' {
  const length = Math.min(buf.length, signature.length);
  for (let i = 0; i < length; i++) {
    if (buf[i] !== signature[i]) return 'mismatch';
  }
  return buf.length >= signature.length ? 'match' : 'prefix';
}

function parseHeader(buf: Buffer): Header {
  const v1 = compareSignature(buf, v1Signature);
  if (v1 === 'match') return parseV1Header(buf);
  const v2 = compareSignature(buf, v2Signature);
  if (v2 === 'match') return parseV2Header(buf);
  // Decide as soon as a byte disagrees with both signatures, so that other protocols are never held back.
  return v1 === 'prefix' || v2 === 'prefix' ? incomplete : { status: 'none' };
}

function parseV1Header(buf: Buffer): Header {
  // The header ends at the first CRLF and is printable ASCII, so any other byte, a lone CR or LF included, rejects it.
  const end = Math.min(buf.length, v1MaxLength);
  for (let i = v1Signature.length; i < end; i++) {
    const byte = buf[i];
    if (byte === 0x0d) {
      if (i + 1 === v1MaxLength) return tooLong;
      if (i + 1 === buf.length) return incomplete;
      if (buf[i + 1] !== 0x0a) return malformed;
      return parseV1Line(buf.toString('latin1', 0, i + 2));
    }
    if (byte < 0x20 || byte > 0x7e) return malformed;
  }
  return buf.length >= v1MaxLength ? tooLong : incomplete;
}

// `line` is the whole header, CRLF included.
function parseV1Line(line: string): Header {
  // UNKNOWN may be followed by anything up to the CRLF, which the receiver ignores, and the connection keeps its real
  // addresses.
  if (line.startsWith('PROXY UNKNOWN ') || line === 'PROXY UNKNOWN\r\n') {
    return { status: 'complete', length: line.length, info: null };
  }
  try {
    return { status: 'complete', length: line.length, info: mapV1ProxyInfo(proxyProtocol.V1ProxyProtocol.parse(line)) };
  } catch (_e) {
    return malformed;
  }
}

function parseV2Header(buf: Buffer): Header {
  // The 13th byte holds the version, which must be 2, and the command, which must be LOCAL (0) or PROXY (1).
  if (buf.length > 12 && (buf[12] & 0xf0) !== 0x20) return malformed;
  if (buf.length > 12 && (buf[12] & 0x0f) > 0x01) return malformed;
  if (buf.length < v2PreambleLength) return incomplete;
  const length = v2PreambleLength + buf.readUInt16BE(14);
  if (buf.length < length) return incomplete;

  // LOCAL: the proxy opened the connection itself, for a health check. It keeps its real addresses, and the rest of
  // the header, the family included, is ignored.
  if ((buf[12] & 0x0f) === 0x00) return { status: 'complete', length, info: null };

  let header: proxyProtocol.V2ProxyProtocol;
  try {
    header = proxyProtocol.V2ProxyProtocol.parse(buf.subarray(0, length));
  } catch (_e) {
    return malformed;
  }
  return { status: 'complete', length, info: mapV2ProxyInfo(header) };
}

// True once the peer has closed its side and everything it sent has been read. Node.js has no public flag for this
// before 'end' is emitted, which is too late to give data back to the stream.
function receivedEnd(socket: Socket): boolean {
  const state = (socket as any)._readableState;
  return !state || Boolean(state.ended);
}

function createTLSSocketPropertyGetter(tlsSocket: any, propertyName: string) {
  return function () {
    return tlsSocket._parent[propertyName];
  };
}

function defineProperty(target: any, propertyName: string, getter: () => any) {
  Object.defineProperty(target, propertyName, {
    enumerable: false,
    configurable: true,
    get: getter,
  });
}

function defineSocketProperties(socket: Socket, proxyInfo: ProxyHeaders, overrideRemote: boolean) {
  const socketParams = {
    clientAddress: proxyInfo.remoteAddress,
    proxyAddress: proxyInfo.localAddress,
    clientPort: proxyInfo.remotePort,
    proxyPort: proxyInfo.localPort,
  };

  for (const [propertyName, propertyValue] of Object.entries(socketParams)) {
    defineProperty(socket, propertyName, () => propertyValue);
  }

  if (overrideRemote) {
    defineProperty(socket, 'remoteAddress', () => socketParams.clientAddress);
    defineProperty(socket, 'remotePort', () => socketParams.clientPort);
  }
}

// for require('@kldzj/proxy-protocol').proxy(http)
export { proxy };

// Wraps the given module (ie, http, https, net, tls, etc) interface so that
// `socket.remoteAddress` and `remotePort` work correctly when used with the
// PROXY protocol (http://haproxy.1wt.eu/download/1.5/doc/proxy-protocol.txt)
// The strict option drops connections without a PROXY header. In 1.x it is off unless passed (see optionsLeftOut).
export default function proxy<T extends Record<string, any>>(iface: T, _options?: Partial<ProxyOptions>): T {
  if (!iface) throw new Error(`iface is null/undefined`);
  warnAboutOptionsLeftOut(_options);
  const wrapped: Record<string, any> = {};

  const options: ProxyOptions = {
    ...optionsLeftOut,
    ..._options,
  };

  wrapped.options = options;

  const replaceListeners = (server: Server) => {
    // this server's connections that are still waiting for their PROXY header
    let sockets: Socket[] = [];

    // remove the connection listener attached by iface.Server and replace it with our own.
    const connectionListeners = server.listeners('connection') as ((...args: any[]) => void)[];
    server.removeAllListeners('connection');
    server.addListener('connection', connectionListener);

    // add the old connection listeners to a custom event, which we'll fire after processing the PROXY header
    for (const connectionListener of connectionListeners) {
      server.addListener('proxiedConnection', connectionListener);
    }

    // changing secure connection listeners to set remoteAddress property on socket
    const secureConnectionListeners = server.listeners('secureConnection');
    server.removeAllListeners('secureConnection');

    for (const secureConnectionListener of secureConnectionListeners) {
      server.addListener(
        'secureConnection',
        createSecureConnectionListener(server, secureConnectionListener as (...args: any[]) => void)
      );
    }

    server.addListener('close', () =>
      sockets.forEach((socket) => {
        socket.end();
        socket.destroy();
      })
    );

    const filterSocket = (socket: Socket) => {
      sockets = sockets.filter((s) => s !== socket);
    };

    server.addListener('proxiedConnection', filterSocket);
    server.addListener('connection', (socket) => {
      sockets.push(socket);
      socket.on('close', () => filterSocket(socket));
    });
  };

  // copy iface's exports to myself
  for (const k in iface) wrapped[k] = iface[k];
  ['createServer', 'createSecureServer']
    .filter((method) => iface[method])
    .forEach((method) => {
      wrapped[method] = function (...args: any[]) {
        const server = iface[method](...args);
        server.proxyOptions = options;
        replaceListeners(server);
        return server;
      };
    });

  function connectionListener(socket: Socket) {
    // @ts-ignore
    const self = this;
    const realEmit = socket.emit;
    let history: any[] | null = [];
    // set once the connection is handed to the server or rejected
    let settled = false;
    if ((self.timeout ?? options.timeout) && (socket as any).timeout === undefined) {
      // A connection still waiting for its header is destroyed: a client can ignore the half-close of end().
      socket.setTimeout(self.timeout ?? options.timeout, () => (settled ? socket.end() : reject('PROXY header timed out')));
    }

    // override the socket's event emitter so we can process data (and discard the PROXY protocol header) before the underlying Server gets it
    (socket as any).emit = (function () {
      let isReadable: boolean;

      return (event: string, ...rest: any[]) => {
        if (event === 'readable') {
          isReadable = true;
          return onReadable();
        }
        // delivered at once, so that the timeout can end a connection that is still waiting
        if (event === 'timeout') {
          return realEmit.apply(socket, [event]);
        }
        // 'data' carries the header, which onReadable consumes. Holding it, or 'readable', would grow by one entry per
        // read, so a client sending a byte at a time could fill the server's memory.
        if (event !== 'data') history?.push([event, ...rest]);

        // Only needed for node.js 0.10
        if (event === 'end' && !isReadable) {
          settled = true;
          self.emit('proxiedConnection', socket);
          restore();
        }
        // closed before the header was complete: fire the held events, so that 'close' reaches its listeners
        if (event === 'close' && !settled) {
          settled = true;
          restore();
        }
      };
    })();

    function restore() {
      if (socket.emit === realEmit || !history) return;

      // if (legacy) socket.removeListener('data', ondata);
      // restore normal socket functionality, and fire any events that were emitted while we had control of emit()
      socket.emit = realEmit;
      for (let i = 0; i < history.length; i++) {
        realEmit.apply(socket, history[i]);
        if (history[i][0] == 'end' && (socket as any).onend) (socket as any).onend();
      }
      history = null;
    }

    // Hands the connection to the server, with `rest`, the bytes after the header, still to be read.
    function accept(info: ProxyHeaders | null, rest: Buffer) {
      settled = true;
      socket.removeListener('error', ignoreError);
      socket.removeListener('readable', onReadable);

      if (info) {
        defineSocketProperties(socket, info, options.overrideRemote);
      }

      // events held while waiting are not fired again
      socket.emit = realEmit;
      history = null;
      // unshifting will fire the readable event
      socket.unshift(rest);

      self.emit('proxiedConnection', socket);

      if ((socket as any).ondata) {
        const data = socket.read();

        if (data) {
          (socket as any).ondata(data, 0, data.length);
        }
      }
    }

    // Closes a rejected connection and reports it as 'proxyProtocolError'. The socket is destroyed without an error,
    // since nothing outside this module would handle it yet.
    function reject(message: string) {
      settled = true;
      const error = new ProtocolError(message);
      error.header = buf.toString('ascii');

      // Node.js caches the peer address once read, so the listener can still log it after destroy()
      void socket.remoteAddress;
      socket.removeListener('readable', onReadable);
      socket.destroy();
      restore();
      self.emit('proxyProtocolError', error, socket);
    }

    // Errors while the header is pending (a reset, say) have nobody else to go to.
    const ignoreError = () => undefined;
    socket.on('error', ignoreError);
    socket.on('readable', onReadable);

    // the bytes received so far, until the header is complete
    let buf = Buffer.alloc(0);
    // the storage behind `buf`, grown by doubling so that a header arriving in small reads is copied only a few times
    let storage = buf;

    function append(chunk: Buffer) {
      if (buf.length === 0) {
        buf = storage = chunk;
        return;
      }
      const length = buf.length + chunk.length;
      if (length > storage.length) {
        storage = Buffer.concat([buf], Math.max(length, Math.min(Math.max(2 * storage.length, 128), v2MaxLength)));
      }
      chunk.copy(storage, buf.length);
      buf = storage.subarray(0, length);
    }

    function onReadable() {
      if (settled) return;
      let chunk = socket.read();

      if (chunk === null && buf.length === 0) {
        // The connection ended before sending anything: hand it to the server as it is.
        if (receivedEnd(socket)) accept(null, buf);
        return;
      }

      while (chunk !== null) {
        append(chunk);
        const header = parseHeader(buf);

        if (header.status === 'complete') {
          return accept(header.info, buf.subarray(header.length));
        }
        if (header.status === 'invalid') {
          return reject(header.message);
        }
        if (header.status === 'none') {
          return options.strict ? reject('non-PROXY protocol connection') : accept(null, buf);
        }

        chunk = socket.read();
      }

      // The header is not complete yet, so wait for more, unless the peer has closed its side.
      if (receivedEnd(socket)) {
        if (compareSignature(buf, v1Signature) === 'match' || compareSignature(buf, v2Signature) === 'match') {
          return reject('PROXY header incomplete');
        }
        // Only the start of a signature arrived, which makes it a connection without a header.
        return options.strict ? reject('non-PROXY protocol connection') : accept(null, buf);
      }
    }
  }

  function createSecureConnectionListener(context: Server, listener: (...args: any[]) => void) {
    return function (socket: Socket) {
      const properties = proxyProtocolFields;
      defineTLSSocketProperties(socket, properties);
      listener.call(context, socket);
    };
  }

  function defineTLSSocketProperties(tlsSocket: Socket, properties: string[]) {
    for (const propertyName of properties) {
      const getter = createTLSSocketPropertyGetter(tlsSocket, propertyName);
      defineProperty(tlsSocket, propertyName, getter);
    }
  }

  return wrapped as T;
}
