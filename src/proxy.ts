import type * as net from 'node:net';
import { install } from './attach';
import { type Options, resolveOptions } from './options';
import { refusal } from './registry';

type Creator = (...args: unknown[]) => net.Server;

/** Returns a copy of `module` whose `createServer` and `createSecureServer` attach the library to the servers they create. */
export function proxy<M extends { createServer?: Function; createSecureServer?: Function }>(module: M, options: Options): M {
  const refused = refusal('proxy(module, options)');
  if (refused !== undefined) throw new TypeError(refused);
  if (typeof module !== 'object' || module === null) {
    throw new TypeError(`proxy(module, options) needs a module such as http, https, http2, net or tls, got ${module === null ? 'null' : `a ${typeof module}`}`);
  }
  const record = module as Record<string, unknown>;
  // read once, as a getter could answer otherwise for the copy
  const creators = { createServer: record.createServer, createSecureServer: record.createSecureServer };
  if (typeof creators.createServer !== 'function' && typeof creators.createSecureServer !== 'function') {
    if (typeof (module as { listen?: unknown }).listen === 'function') {
      throw new TypeError('proxy(module, options) needs a module with createServer, not a server. Use attach(server, options) to read the PROXY protocol header on a server');
    }
    throw new TypeError('proxy(module, options) needs a module with createServer or createSecureServer, such as http, https, http2, net or tls');
  }
  const resolved = resolveOptions(options, 'proxy');
  // Descriptors, as a spread would run getters such as http's, which load undici.
  const descriptors = Object.getOwnPropertyDescriptors(module) as Record<string, PropertyDescriptor>;
  for (const name of ['createServer', 'createSecureServer'] as const) {
    const create = creators[name];
    if (typeof create !== 'function' && descriptors[name] === undefined) continue;
    const value =
      typeof create === 'function'
        ? function (...args: unknown[]): net.Server {
            return install(Reflect.apply(create as Creator, module, args), name, () => resolved);
          }
        : create;
    descriptors[name] = { value, writable: true, enumerable: descriptors[name]?.enumerable ?? true, configurable: true };
  }
  return Object.defineProperties({}, descriptors) as M;
}
