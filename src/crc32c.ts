const POLY = 0x82f63b78;
const TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ POLY : c >>> 1;
  TABLE[i] = c;
}

/** CRC-32C (Castagnoli) as an unsigned 32-bit integer. Node's zlib.crc32 is plain CRC-32, so this has its own table. */
export function crc32c(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// x^0, in the bit order of the register
const ONE = 0x80000000;

// a·b modulo the polynomial
function multiply(a: number, b: number): number {
  let product = 0;
  for (let bit = ONE; bit !== 0; bit >>>= 1) {
    if (a & bit) product ^= b;
    b = b & 1 ? (b >>> 1) ^ POLY : b >>> 1;
  }
  return product >>> 0;
}

// Runs the register over n zero bytes, which multiplies it by x^(8n).
function zeros(register: number, n: number): number {
  for (let i = 0; i < n; i++) register = TABLE[register & 0xff]! ^ (register >>> 8);
  return register >>> 0;
}

function u32(bytes: Uint8Array, at: number): number {
  return ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
}

/**
 * Checks the 4-byte CRC32C fields at `fields`, ascending offsets into `header`, as HAProxy does: in turn, each is zeroed
 * and must hold the CRC32C of the header as it then stands, with the earlier ones still zeroed. Takes time linear in
 * the header's length however many fields it has, where checking each against a fresh CRC would take quadratic time.
 */
export function crcFieldsMatch(header: Uint8Array, fields: readonly number[]): boolean {
  // Zeroing a field changes the CRC by the CRC, from a zero register, of its value followed by as many zero bytes as
  // the header has after it, the value's register times x^(8n). The powers are built from the last field back.
  const changes = new Array<number>(fields.length);
  let power = ONE;
  let next = header.length - 4;
  for (let i = fields.length - 1; i >= 0; i--) {
    const at = fields[i]!;
    power = zeros(power, next - at);
    next = at;
    let value = 0;
    for (let k = at; k < at + 4; k++) value = TABLE[(value ^ header[k]!) & 0xff]! ^ (value >>> 8);
    changes[i] = multiply(power, value >>> 0);
  }
  let crc = crc32c(header);
  for (let i = 0; i < fields.length; i++) {
    crc = (crc ^ changes[i]!) >>> 0;
    if (crc !== u32(header, fields[i]!)) return false;
  }
  return true;
}
