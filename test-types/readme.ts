// Every TypeScript block of README.md, so that each one compiles against the built package, as a reader would use it.
// Each block sits in a function of its own, or in a namespace if it exports, between `// #region README: <its section>`
// and `// #endregion`, as it is in the README but for its import statements, which are gathered here;
// test/readme.test.ts checks that the two agree.
import http, { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { NestFactory } from '@nestjs/core';
import express from 'express';
import Fastify from 'fastify';
import next from 'next';
import { headers } from 'next/headers';
import { attach, proxy, proxyHeader } from '@kldzj/proxy-protocol';
import type { ProtocolError, ProxyProtocolDropReason } from '@kldzj/proxy-protocol';

// What the blocks take from the text around them.
declare const server: http.Server;
// The reader's own module, which the NestJS block imports from './app.module'.
declare class AppModule {}

export function quickStart(): void {
  // #region README: Quick start
  const server = http.createServer((req, res) => {
    res.end(`Your address is ${req.socket.remoteAddress}\n`);
  });
  attach(server, { from: ['10.0.0.0/8'] }); // your load balancer's addresses
  server.listen(8080);
  // #endregion
}

export function expressExample(): void {
  // #region README: Express
  const app = express();
  app.get('/', (req, res) => {
    res.send(`Your address is ${req.ip}`);
  });

  attach(app.listen(8080), { from: ['10.0.0.0/8'] });
  // #endregion
}

export async function fastifyExample(): Promise<void> {
  // #region README: Fastify
  const fastify = Fastify();
  fastify.get('/', async (request) => `Your address is ${request.ip}`);

  attach(fastify.server, { from: ['10.0.0.0/8'] });
  await fastify.listen({ port: 8080, host: '0.0.0.0' });
  // #endregion
}

export function nestExample(): void {
  // #region README: NestJS
  async function bootstrap() {
    const app = await NestFactory.create(AppModule);
    attach(app.getHttpServer(), { from: ['10.0.0.0/8'] });
    await app.listen(3000);
  }
  bootstrap();
  // #endregion
}

export async function nextExample(): Promise<void> {
  // #region README: Next.js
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
  // #endregion
}

export namespace nextRouteHandler {
  // #region README: Next.js
  export async function GET() {
    const ip = (await headers()).get('x-forwarded-for');
    return new Response(`Your address is ${ip}`);
  }
  // #endregion
}

export function headerExample(): void {
  // #region README: The header
  server.on('request', (req, res) => {
    // The load balancer ended TLS and checked the visitor's client certificate.
    const tls = proxyHeader(req.socket)?.tls;
    if (tls?.certVerified) res.end(`Hello, ${tls.commonName}\n`);
    else res.writeHead(403).end();
  });
  // #endregion
}

export function errorsExample(): void {
  // #region README: Errors
  server.on('proxyProtocolError', (error: ProtocolError, socket: Socket) => {
    console.warn(`Closed a connection from ${socket.remoteAddress} (${error.code}): ${error.message}`);
  });
  // #endregion
}

export function dropsExample(): void {
  // #region README: Dropped connections
  const drops = new Map<ProxyProtocolDropReason, number>();
  server.on('proxyProtocolDrop', (reason: ProxyProtocolDropReason) => {
    drops.set(reason, (drops.get(reason) ?? 0) + 1);
  });
  // #endregion
}

export function proxyExample(): void {
  // #region README: `proxy(module, options)`
  const server = proxy(http, { from: ['10.0.0.0/8'] }).createServer((req, res) => {
    res.end(`Your address is ${req.socket.remoteAddress}\n`);
  });
  server.listen(8080);
  // #endregion
}
