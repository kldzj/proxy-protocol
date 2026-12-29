// scripts/check-types-ts5.sh compiles this, parse.ts and socket-properties.ts as a CommonJS project without
// esModuleInterop and skipLibCheck, so the package's .d.ts files must not need interop. Together they touch every
// exported .d.ts file.
import * as http from 'node:http';
import { attach, ProtocolError, proxy, proxyHeader, type Options, type ProxyHeader, type ProxyProtocolDropReason } from '@kldzj/proxy-protocol';

const options: Options = { from: '10.0.0.0/8' };
const server: http.Server = attach(http.createServer(), options);
server.on('request', (req: http.IncomingMessage) => {
  const header: ProxyHeader | undefined = proxyHeader(req.socket);
  void header?.source;
});
server.on('upgrade', (_req, socket) => proxyHeader(socket));
server.on('proxyProtocolError', (error: ProtocolError) => error.code);
server.on('proxyProtocolDrop', (reason: ProxyProtocolDropReason) => reason);
const wrapped: http.Server = proxy(http, options).createServer();
void wrapped;
