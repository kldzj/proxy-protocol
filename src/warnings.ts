import { firstWarning } from './registry';

const TLS_PIPE =
  "On Node.js before 26.14, TLS sockets get no addresses and no proxyHeader() from the PROXY protocol header when their server listens on a Unix socket or named pipe, or is fed streams injected with emit('connection') that aren't network sockets. Node.js 26.14 or later fixes this.";
const TLS_PIPE_CODE = 'KLDZJ_PROXY_PROTOCOL_TLS_PIPE';

/** Warns once per process, whichever copy of the library notices it, that a TLSSocket went without its header. */
export function warnTlsOnPipe(): void {
  if (firstWarning(TLS_PIPE_CODE)) process.emitWarning(TLS_PIPE, { code: TLS_PIPE_CODE });
}
