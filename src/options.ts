import { BlockList, isIP } from 'node:net';

export type Range = string;

export interface Options {
  /** Addresses or CIDR ranges of the proxies to trust, or `'anywhere'`. */
  from: Range | readonly Range[] | 'anywhere';
  /** Close connections from listed addresses that don't start with a header, and every connection from other addresses. With `false`, both are handed on as they are. Default `true`. */
  strict?: boolean;
  /** Set `remoteAddress`, `remotePort` and `remoteFamily` to the visitor's. With `false`, they stay the load balancer's. Default `true`. */
  overrideRemote?: boolean;
  /** Milliseconds a connection has to send its whole header. Default `10000`. */
  headerTimeout?: number;
}

export interface ResolvedOptions {
  trusts(peer: string | undefined): boolean;
  readonly strict: boolean;
  readonly overrideRemote: boolean;
  readonly headerTimeout: number;
}

const KNOWN = ['from', 'strict', 'overrideRemote', 'headerTimeout'];
const MAX_CACHED_PEERS = 1024;

const HINTS: Record<string, string> = {
  ignoreStrictExceptions: 'rejected connections never throw in 2.0, listen for the \'proxyProtocolError\' event instead',
  timeout: "use headerTimeout for the PROXY header, and for an idle timeout call socket.setTimeout() in the 'connection' or 'secureConnection' listener and end the socket on its 'timeout' event",
};

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

function show(entry: string): string {
  return JSON.stringify(entry.length > 64 ? `${entry.slice(0, 64)}...` : entry);
}

// what a value that isn't a string is, as a message names it
function kind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  const type = typeof value;
  return /^[aeiou]/.test(type) ? `an ${type}` : `a ${type}`;
}

// Parses a validated IPv4 or IPv6 literal (no zone) into big-endian bytes.
function toBytes(address: string): Uint8Array {
  if (isIP(address) === 4) return Uint8Array.from(address.split('.').map(Number));
  const words = (part: string): number[] =>
    part === ''
      ? []
      : part.split(':').flatMap((g) => {
          if (!g.includes('.')) return [parseInt(g, 16)];
          const [a, b, c, d] = g.split('.').map(Number) as [number, number, number, number];
          return [(a << 8) | b, (c << 8) | d];
        });
  const cut = address.indexOf('::');
  const head = words(cut < 0 ? address : address.slice(0, cut));
  const tail = cut < 0 ? [] : words(address.slice(cut + 2));
  const all = cut < 0 ? head : [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
  const out = new Uint8Array(16);
  all.forEach((w, i) => {
    out[i * 2] = w >> 8;
    out[i * 2 + 1] = w & 0xff;
  });
  return out;
}

function isMapped(bytes: Uint8Array): boolean {
  if (bytes.length !== 16 || bytes[10] !== 0xff || bytes[11] !== 0xff) return false;
  return bytes.subarray(0, 10).every((b) => b === 0);
}

function formatV4(b: Uint8Array): string {
  return Array.from(b).join('.');
}

function formatV6(b: Uint8Array): string {
  const words = Array.from({ length: 8 }, (_, i) => ((b[i * 2]! << 8) | b[i * 2 + 1]!).toString(16));
  let best = { at: -1, len: 0 };
  for (let i = 0; i < 8; ) {
    if (words[i] !== '0') {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && words[j] === '0') j++;
    if (j - i > best.len) best = { at: i, len: j - i };
    i = j;
  }
  if (best.len < 2) return words.join(':');
  return `${words.slice(0, best.at).join(':')}::${words.slice(best.at + best.len).join(':')}`;
}

function mask(bytes: Uint8Array, prefix: number): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    const bits = Math.min(8, Math.max(0, prefix - i * 8));
    out[i] = bytes[i]! & (0xff << (8 - bits)) & 0xff;
  }
  return out;
}

export function resolveOptions(options: unknown, caller: 'attach' | 'proxy'): ResolvedOptions {
  const call = caller === 'attach' ? 'attach(server, options)' : 'proxy(module, options)';
  const fail = (message: string): never => {
    throw new TypeError(`${call} ${message}`);
  };
  const fromHelp = `set from: to the addresses of your proxies, for example { from: ['10.0.0.0/8'] }, or to 'anywhere' to trust every peer`;

  if (typeof options !== 'object' || options === null || Array.isArray(options)) return fail(`needs an options object, ${fromHelp}`);
  const o = options as Record<string, unknown>;

  // own keys of every kind, as a key that isn't enumerable or is a symbol is as much a mistake
  for (const key of Reflect.ownKeys(o)) {
    if (typeof key === 'string' && KNOWN.includes(key)) continue;
    const name = typeof key === 'string' ? key : undefined;
    const near = name === undefined ? undefined : KNOWN.find((k) => distance(name.toLowerCase(), k.toLowerCase()) <= 2);
    const hint = name !== undefined && Object.hasOwn(HINTS, name) ? HINTS[name] : near ? `did you mean '${near}'?` : `the options are ${KNOWN.join(', ')}`;
    fail(`does not know the option ${name === undefined ? String(key) : `'${name}'`}, ${hint}`);
  }

  // own properties only, so nothing put on Object.prototype counts, each read once
  const own = (key: string, fallback?: unknown): unknown => {
    const value = Object.hasOwn(o, key) ? o[key] : undefined;
    return value === undefined ? fallback : value;
  };
  const from = own('from');
  const strict = own('strict', true);
  const overrideRemote = own('overrideRemote', true);
  const headerTimeout = own('headerTimeout', 10_000);
  if (from === undefined) fail(`needs from:, ${fromHelp}`);
  if (typeof strict !== 'boolean') fail('strict must be true or false');
  if (typeof overrideRemote !== 'boolean') fail('overrideRemote must be true or false');
  if (typeof headerTimeout !== 'number' || !Number.isFinite(headerTimeout) || headerTimeout <= 0) {
    fail(`headerTimeout must be a positive number of milliseconds, for example headerTimeout: 10000`);
  }

  const base = { strict: strict as boolean, overrideRemote: overrideRemote as boolean, headerTimeout: headerTimeout as number };
  if (from === 'anywhere') return { ...base, trusts: () => true };

  if (typeof from !== 'string' && !Array.isArray(from)) fail(`from must be an address, a list of addresses or 'anywhere', not ${kind(from)}`);
  const entries: unknown[] = Array.isArray(from) ? [...from] : [from];
  if (entries.length === 0) fail(`from lists no addresses, add the proxies to trust or use from: 'anywhere'`);

  // one list per family, so an IPv6 range covering ::ffff:0:0/96 never matches an IPv4 peer
  const lists = { ipv4: new BlockList(), ipv6: new BlockList() };
  entries.forEach((entry, index) => {
    const where = Array.isArray(from) ? `from[${index}]` : 'from';
    if (typeof entry !== 'string') return fail(`${where} is ${kind(entry)}, not a string; write an address such as "10.0.0.1" or a range such as "10.0.0.0/8"`);
    const problem = (why: string, fix: string): never => fail(`${where} ${show(entry)} ${why}, ${fix}`);
    if (entry === 'anywhere') return problem('cannot be listed with other entries', "use from: 'anywhere' on its own");

    const slash = entry.indexOf('/');
    const host = slash < 0 ? entry : entry.slice(0, slash);
    // net.isIP accepts a zone, but a zone is meaningless in a range
    const family = host.includes('%') ? 0 : isIP(host);
    if (family === 0) {
      const zone = host.includes('%') ? ', leave out the zone (the part after %)' : '';
      return problem('is not an IP address or CIDR range', `write an address such as "10.0.0.1" or a range such as "10.0.0.0/8"${zone}`);
    }
    const bits = family === 4 ? 32 : 128;
    let prefix = bits;
    if (slash >= 0) {
      const digits = entry.slice(slash + 1);
      if (!/^(0|[1-9]\d{0,2})$/.test(digits) || Number(digits) > bits) {
        return problem(`has an invalid prefix length`, `use a whole number from 0 to ${bits} after the slash, for example "${family === 4 ? '10.0.0.0/8' : '2001:db8::/32'}"`);
      }
      prefix = Number(digits);
    }
    const bytes = toBytes(host);
    if (family === 6 && isMapped(bytes) && prefix >= 96) {
      const v4 = bytes.subarray(12);
      const shown = slash < 0 ? formatV4(v4) : `${formatV4(mask(v4, prefix - 96))}/${prefix - 96}`;
      return problem('is an IPv4-mapped address', `peers are matched as IPv4, write "${shown}"`);
    }
    const network = mask(bytes, prefix);
    if (network.some((b, i) => b !== bytes[i])) {
      const fmt = family === 4 ? formatV4(network) : formatV6(network);
      return problem('has bits set after the prefix', `write "${fmt}/${prefix}"`);
    }
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (slash < 0) lists[type].addAddress(host, type);
    else lists[type].addSubnet(host, prefix, type);
  });

  // The lists never change. Load balancers connect repeatedly from a small set of addresses.
  // Keep only matches, so unrelated traffic can't displace them.
  const trusted = new Set<string>();
  return {
    ...base,
    trusts(peer) {
      if (typeof peer !== 'string') return false;
      if (trusted.has(peer)) return true;
      let address = peer;
      const zone = address.indexOf('%');
      if (zone >= 0) {
        address = address.slice(0, zone);
        // only IPv6 addresses have zones
        if (isIP(address) !== 6) return false;
      }
      const family = isIP(address);
      if (family === 0) return false;
      let matched: boolean;
      if (family === 6) {
        const bytes = toBytes(address);
        matched = isMapped(bytes) ? lists.ipv4.check(formatV4(bytes.subarray(12)), 'ipv4') : lists.ipv6.check(address, 'ipv6');
      } else {
        matched = lists.ipv4.check(address, 'ipv4');
      }
      if (matched && zone < 0) {
        if (trusted.size >= MAX_CACHED_PEERS) trusted.clear();
        trusted.add(address);
      }
      return matched;
    },
  };
}
