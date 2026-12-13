import { ProtocolError, type ProtocolErrorCode } from '@kldzj/proxy-protocol';

const code: ProtocolErrorCode = new ProtocolError('checksum', 'x').code;
void code;

// @ts-expect-error not an error code
new ProtocolError('nope', 'x');

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const exactly: Same<ProtocolErrorCode, 'malformed' | 'missing' | 'untrusted' | 'timeout' | 'checksum' | 'unsupported'> = true;
void exactly;
