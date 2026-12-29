import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
import proxyDefault, { attach, parse, proxy, proxyHeader, type Endpoint, type Options, type ParseResult, type ProxyHeader, type ProxyProtocolDropReason, type Range, type Tlv } from '@kldzj/proxy-protocol';

const server: http.Server = attach(http.createServer(), { from: '10.0.0.0/8' });
const netServer: net.Server = attach(net.createServer(), { from: ['10.0.0.0/8', '::1'], strict: false, headerTimeout: 5000 });
const secure: tls.Server = attach(tls.createServer(), { from: 'anywhere', overrideRemote: false });
void [server, netServer, secure];

const reasons: ProxyProtocolDropReason[] = ['closed', 'reset', 'server-closed', 'destroyed'];
// @ts-expect-error a ProtocolError code is no drop reason
const notReason: ProxyProtocolDropReason = 'timeout';
server.on('proxyProtocolDrop', (reason: ProxyProtocolDropReason, socket: net.Socket) => [reason, socket.remoteAddress]);
void [reasons, notReason];

const options: Options = { from: 'anywhere' };
const range: Range = '10.0.0.0/8';
void [options, range];

// @ts-expect-error from is required
attach(server, {});
// @ts-expect-error the 1.x options are gone
attach(server, { from: 'anywhere', ignoreStrictExceptions: true });
// @ts-expect-error a module is not a server
attach(http, { from: 'anywhere' });

declare const req: http.IncomingMessage;
declare const h2req: http2.Http2ServerRequest;
declare const tlsSocket: tls.TLSSocket;
// @ts-expect-error the socket properties are typed only through @kldzj/proxy-protocol/socket-properties
void tlsSocket.clientAddress;
const header: ProxyHeader | undefined = proxyHeader(req.socket);
void [proxyHeader(h2req.socket), proxyHeader(h2req.stream.session!.socket), proxyHeader(tlsSocket)];
// http types these sockets as Duplex streams
server.on('upgrade', (_req, socket) => proxyHeader(socket));
server.on('clientError', (_error, socket) => proxyHeader(socket));
// @ts-expect-error the request is not its socket
proxyHeader(req);
// @ts-expect-error a plain object is not a socket
proxyHeader({ remoteAddress: '10.0.0.1' });
const id: string | undefined = header?.gcp?.pscConnectionId;
void id;
// @ts-expect-error pscConnectionId is a string
const big: bigint | undefined = header?.gcp?.pscConnectionId;
void big;
const endpoint: Endpoint | undefined = header?.source;
const tlv: Tlv | undefined = header?.tlvs[0];
void [endpoint, tlv];

// the wrapper keeps the module's own types
const wrapped = proxy(http, { from: '10.0.0.0/8' });
const created: http.Server = wrapped.createServer((req, res) => res.end(req.url));
const h2 = proxy(http2, { from: '10.0.0.0/8' });
const secureH2: http2.Http2SecureServer = h2.createSecureServer({ allowHTTP1: true });
const plainH2: http2.Http2Server = h2.createServer();
void [created, secureH2, plainH2, wrapped.STATUS_CODES];
// @ts-expect-error createServer keeps http's argument types
wrapped.createServer(42);
// @ts-expect-error options are required
proxy(http);

const sameDefault: typeof proxy = proxyDefault;
void sameDefault;

declare const bytes: Uint8Array;
const result: ParseResult = parse(bytes);
// @ts-expect-error only a header result has a header
void result.header;
if (result.kind === 'header') {
  const parsed: [ProxyHeader, number] = [result.header, result.length];
  void parsed;
}
if (result.kind === 'more') {
  const needed: number = result.needed;
  // @ts-expect-error needed is a number
  const notNeeded: string = result.needed;
  void [needed, notNeeded];
}
if (result.kind === 'broken') {
  const code: 'malformed' | 'checksum' = result.code;
  const codes: (typeof result.code)[] = ['malformed', 'checksum'];
  const message: string = result.message;
  void [code, codes, message];
}
// @ts-expect-error parse takes bytes, not text
parse('PROXY UNKNOWN\r\n');
void parse(Buffer.alloc(0));
