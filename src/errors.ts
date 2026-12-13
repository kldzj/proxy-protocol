const CODES = ['malformed', 'missing', 'untrusted', 'timeout', 'checksum', 'unsupported'] as const;

export type ProtocolErrorCode = (typeof CODES)[number];

export const MAX_RECEIVED = 256;

/** The error a connection is destroyed with when the library can't use its PROXY header; `code` says why. */
export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;
  /** The first bytes read from the peer, at most 256. */
  readonly received: Buffer;

  constructor(code: ProtocolErrorCode, message: string, received?: Uint8Array) {
    if (typeof code !== 'string' || !(CODES as readonly string[]).includes(code)) throw new TypeError(`Unknown ProtocolError code: ${String(code)}`);
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    // A copy, so later changes to the caller's buffer don't reach the error, and outside the shared pool, whose other
    // bytes belong to other connections.
    const bytes = received?.subarray(0, MAX_RECEIVED) ?? new Uint8Array(0);
    this.received = Buffer.allocUnsafeSlow(bytes.length);
    this.received.set(bytes);
  }
}
