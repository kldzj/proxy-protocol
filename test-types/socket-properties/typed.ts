// A program of its own, as the import types the properties for every file of the program it is in. test-types/api.ts
// checks that they stay untyped without it.
import '@kldzj/proxy-protocol/socket-properties';
import http from 'node:http';
import * as net from 'net';
import * as nodeNet from 'node:net';
import tls from 'node:tls';

declare const socket: net.Socket;
declare const nodeSocket: nodeNet.Socket;
declare const tlsSocket: tls.TLSSocket;

const clientAddress: string | undefined = socket.clientAddress;
const clientPort: number | undefined = nodeSocket.clientPort;
const proxyAddress: string | undefined = tlsSocket.proxyAddress;
const proxyPort: number | undefined = new nodeNet.Socket().proxyPort;
void [clientAddress, clientPort, proxyAddress, proxyPort];

http.createServer((req, res) => {
  const { clientAddress, clientPort, proxyAddress, proxyPort } = req.socket;
  res.end(JSON.stringify([clientAddress, clientPort, proxyAddress, proxyPort]));
});

// @ts-expect-error set only when a header with IP addresses arrived
const always: string = socket.clientAddress;
// @ts-expect-error a port is a number
const text: string | undefined = tlsSocket.proxyPort;
void [always, text];
