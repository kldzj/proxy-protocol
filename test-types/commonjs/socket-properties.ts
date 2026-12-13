import type {} from '@kldzj/proxy-protocol/socket-properties';
import * as net from 'node:net';
import * as tls from 'node:tls';

declare const socket: net.Socket;
declare const tlsSocket: tls.TLSSocket;
const typed: [string | undefined, number | undefined, string | undefined, number | undefined] = [
  socket.clientAddress,
  socket.clientPort,
  tlsSocket.proxyAddress,
  tlsSocket.proxyPort,
];
void typed;
