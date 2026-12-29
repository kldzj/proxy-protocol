import type { Socket } from 'node:net';
import { parse, type ParseResult } from '../src/index';

/**
 * Reads the PROXY protocol header at the start of `socket` and leaves the bytes after it unread. Settles with parse()'s
 * answer, or with `more` if the connection ends first.
 */
export function readHeader(socket: Socket): Promise<ParseResult> {
  return new Promise((resolve) => {
    let bytes = Buffer.alloc(0);
    let result = parse(bytes);
    const done = () => {
      socket.off('readable', onReadable).off('end', done).off('close', done).off('error', done);
      resolve(result);
    };
    const onReadable = () => {
      // only the end of the stream brings 'readable' with nothing buffered
      if (socket.readableLength === 0) return done();
      // reads while bytes are buffered, as Node.js emits no new 'readable' for them, and never past what parse() needs
      while (result.kind === 'more' && socket.readableLength > 0) {
        bytes = Buffer.concat([bytes, socket.read(Math.min(result.needed, socket.readableLength))]);
        result = parse(bytes);
      }
      if (result.kind !== 'more') done();
    };
    socket.on('readable', onReadable).on('end', done).on('close', done).on('error', done);
    if (socket.readableLength > 0) onReadable();
    // a socket that has ended or closed emits none of these again
    if (result.kind === 'more' && !socket.readable) done();
  });
}
