// Express, Fastify, NestJS and Next.js aren't dependencies. These are the parts of them that README.md's examples use,
// typed as @types/express 5, fastify 5, @nestjs/core 12 and next 16 type them.

declare module 'express' {
  import type { IncomingMessage, Server, ServerResponse } from 'node:http';

  interface Request extends IncomingMessage {
    readonly ip: string | undefined;
  }
  interface Response extends ServerResponse {
    send(body: string): this;
  }
  interface Express {
    get(path: string, handler: (req: Request, res: Response) => void): this;
    listen(port: number, callback?: (error?: Error) => void): Server;
  }
  export default function express(): Express;
}

declare module 'fastify' {
  import type { Server } from 'node:http';

  interface FastifyRequest {
    readonly ip: string;
  }
  interface FastifyInstance {
    server: Server;
    get(path: string, handler: (request: FastifyRequest) => Promise<unknown>): this;
    listen(options?: { port?: number; host?: string }): Promise<string>;
  }
  export default function Fastify(): FastifyInstance;
}

declare module '@nestjs/core' {
  interface INestApplication {
    getHttpServer(): any;
    listen(port: number | string): Promise<any>;
  }
  export const NestFactory: {
    create(module: unknown): Promise<INestApplication>;
  };
}

declare module 'next' {
  import type { IncomingMessage, ServerResponse } from 'node:http';

  interface NextWrapperServer {
    getRequestHandler(): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    prepare(): Promise<void>;
  }
  export default function next(options: { dev?: boolean }): NextWrapperServer;
}

declare module 'next/headers' {
  export function headers(): Promise<Headers>;
}
