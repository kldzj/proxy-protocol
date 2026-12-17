import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import type { ProxyHeader } from '../src/header';
import { peerOf } from '../src/registry';
import { applyHeader, copyApplied, markRead, proxyHeader, wasRead } from '../src/socket';

async function pair(): Promise<{ server: net.Socket; client: net.Socket; close: () => void }> {
  const listener = net.createServer();
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const accepted = new Promise<net.Socket>((resolve) => listener.once('connection', resolve));
  const client = net.connect((listener.address() as net.AddressInfo).port, '127.0.0.1');
  const server = await accepted;
  return {
    server,
    client,
    close: () => {
      client.destroy();
      server.destroy();
      listener.close();
    },
  };
}

const tcp4: ProxyHeader = {
  version: 1,
  command: 'proxy',
  family: 'ipv4',
  transport: 'tcp',
  source: { address: '203.0.113.7', port: 12345 },
  destination: { address: '198.51.100.1', port: 443 },
  tlvs: [],
};

const noAddress: [string, ProxyHeader][] = [
  ['LOCAL', { version: 2, command: 'local', family: 'unspec', transport: 'unspec', tlvs: [] }],
  ['UNKNOWN', { version: 1, command: 'proxy', family: 'unspec', transport: 'unspec', tlvs: [] }],
  [
    'AF_UNIX',
    {
      version: 2,
      command: 'proxy',
      family: 'unix',
      transport: 'tcp',
      source: { path: '/run/a' },
      destination: { path: '/run/b' },
      tlvs: [],
    },
  ],
];

test('overrideRemote puts the visitor in the remote properties and the 1.x names', async () => {
  const { server, close } = await pair();
  try {
    const local = server.localAddress;
    const localPort = server.localPort;
    applyHeader(server, tcp4, true);
    assert.equal(server.remoteAddress, '203.0.113.7');
    assert.equal(server.remotePort, 12345);
    assert.equal(server.remoteFamily, 'IPv4');
    const s = server as any;
    assert.equal(s.clientAddress, '203.0.113.7');
    assert.equal(s.clientPort, 12345);
    assert.equal(s.proxyAddress, '198.51.100.1');
    assert.equal(s.proxyPort, 443);
    assert.equal(proxyHeader(server), tcp4);
    assert.equal(server.localAddress, local);
    assert.equal(server.localPort, localPort);
  } finally {
    close();
  }
});

test('without overrideRemote the real address stays and the 1.x names are set', async () => {
  const { server, close } = await pair();
  try {
    applyHeader(server, tcp4, false);
    assert.equal(server.remoteAddress, '127.0.0.1');
    const s = server as any;
    assert.equal(s.clientAddress, '203.0.113.7');
    assert.equal(s.clientPort, 12345);
    assert.equal(s.proxyAddress, '198.51.100.1');
    assert.equal(s.proxyPort, 443);
  } finally {
    close();
  }
});

test('an IPv4-mapped IPv6 source is IPv6 and written as given', async () => {
  const { server, close } = await pair();
  try {
    applyHeader(
      server,
      { ...tcp4, family: 'ipv6', source: { address: '::ffff:192.0.2.1', port: 1 }, destination: { address: '2001:db8::1', port: 2 } },
      true,
    );
    assert.equal(server.remoteFamily, 'IPv6');
    assert.equal(server.remoteAddress, '::ffff:192.0.2.1');
  } finally {
    close();
  }
});

test('UDP headers set the addresses too', async () => {
  const { server, close } = await pair();
  try {
    applyHeader(server, { ...tcp4, transport: 'udp' }, true);
    assert.equal(server.remoteAddress, '203.0.113.7');
  } finally {
    close();
  }
});

for (const [name, header] of noAddress) {
  test(`${name} keeps the real address and leaves the 1.x names undefined`, async () => {
    const { server, close } = await pair();
    try {
      applyHeader(server, header, true);
      assert.equal(server.remoteAddress, '127.0.0.1');
      assert.equal(server.remoteFamily, 'IPv4');
      const s = server as any;
      for (const k of ['clientAddress', 'clientPort', 'proxyAddress', 'proxyPort']) assert.equal(s[k], undefined, k);
      assert.equal(proxyHeader(server), header);
    } finally {
      close();
    }
  });
}

test('the address properties are configurable and read-only, and the header is kept off the socket', async () => {
  const { server, close } = await pair();
  try {
    const symbols = Object.getOwnPropertySymbols(server);
    applyHeader(server, tcp4, true);
    assert.equal(Object.getOwnPropertyDescriptor(server, 'remoteAddress')?.configurable, true);
    assert.throws(() => {
      'use strict';
      (server as { remoteAddress: string }).remoteAddress = '6.6.6.6';
    }, TypeError);
    assert.equal(server.remoteAddress, '203.0.113.7');
    assert.deepEqual(Object.getOwnPropertySymbols(server), symbols);
    assert.equal(proxyHeader(server), tcp4);
  } finally {
    close();
  }
});

test("the visitor's address and port stay what the header said when the header object changes later", async () => {
  const { server, close } = await pair();
  try {
    const header = structuredClone(tcp4) as ProxyHeader & { source: { address: string; port: number } };
    applyHeader(server, header, true);
    header.source.address = '192.0.2.66';
    header.source.port = 1;
    (header as { source: unknown }).source = { address: '192.0.2.67', port: 2 };
    assert.deepEqual([server.remoteAddress, server.remotePort, server.remoteFamily], ['203.0.113.7', 12345, 'IPv4']);
  } finally {
    close();
  }
});

const ADDRESS_PROPERTIES = ['remoteAddress', 'remotePort', 'remoteFamily', 'clientAddress', 'clientPort', 'proxyAddress', 'proxyPort'];

test('an existing writable remoteAddress stays writable and its descriptor is copied to the second socket', () => {
  const raw = new net.Socket();
  const copy = new net.Socket();
  try {
    Object.defineProperty(raw, 'remoteAddress', { value: '127.0.0.1', writable: true, enumerable: true, configurable: true });
    assert.equal(applyHeader(raw, tcp4, true), true);
    assert.equal(copyApplied(raw, copy), true);
    for (const socket of [raw, copy]) {
      assert.deepEqual(Object.getOwnPropertyDescriptor(socket, 'remoteAddress'), {
        value: '203.0.113.7', writable: true, enumerable: false, configurable: true,
      });
      assert.equal(Object.getOwnPropertyDescriptor(socket, 'remotePort')?.writable, false);
      assert.equal(Object.getOwnPropertyDescriptor(socket, 'clientPort')?.writable, true);
    }
  } finally {
    raw.destroy();
    copy.destroy();
  }
});

test("the address properties stay out of Object.keys, like Node.js's own remote getters, on the socket and its copy", async () => {
  for (const overrideRemote of [true, false]) {
    const a = await pair();
    const b = await pair();
    try {
      // Node caches the peer on the instance once it is read, as applyHeader does
      void a.server.remoteAddress;
      const keys = Object.keys(a.server);
      applyHeader(a.server, tcp4, overrideRemote);
      copyApplied(a.server, b.server);
      assert.deepEqual(Object.keys(a.server), keys, `overrideRemote ${overrideRemote}`);
      for (const socket of [a.server, b.server]) {
        assert.deepEqual(Object.keys(socket).filter((key) => ADDRESS_PROPERTIES.includes(key)), [], `overrideRemote ${overrideRemote}`);
        const own = ADDRESS_PROPERTIES.filter((name) => Object.hasOwn(socket, name));
        assert.equal(own.length, overrideRemote ? 7 : 4);
        for (const name of own) assert.equal(Object.getOwnPropertyDescriptor(socket, name)!.enumerable, false, name);
        const s = socket as any;
        assert.deepEqual(
          [s.remoteAddress, s.clientAddress, s.clientPort, s.proxyAddress, s.proxyPort],
          [overrideRemote ? '203.0.113.7' : '127.0.0.1', '203.0.113.7', 12345, '198.51.100.1', 443],
        );
      }
    } finally {
      a.close();
      b.close();
    }
  }
});

test('copyApplied makes a second socket report the same', async () => {
  const a = await pair();
  const b = await pair();
  try {
    applyHeader(a.server, tcp4, true);
    copyApplied(a.server, b.server);
    assert.equal(b.server.remoteAddress, '203.0.113.7');
    assert.equal(b.server.remotePort, 12345);
    assert.equal(b.server.remoteFamily, 'IPv4');
    const s = b.server as any;
    assert.equal(s.clientAddress, '203.0.113.7');
    assert.equal(s.proxyPort, 443);
    assert.equal(proxyHeader(b.server), tcp4);
  } finally {
    a.close();
    b.close();
  }
});

test('a failed copy from a sealed socket leaves the peer address on the receiving socket', () => {
  const raw = new net.Socket();
  const to = new net.Socket();
  try {
    assert.equal(applyHeader(raw, tcp4, true), true);
    Object.seal(raw);
    Object.defineProperty(to, 'remoteAddress', { get: () => '127.0.0.1', configurable: true });
    Object.defineProperty(to, 'remotePort', { value: 1 });
    const before = new Map(ADDRESS_PROPERTIES.map((name) => [name, Object.getOwnPropertyDescriptor(to, name)]));
    assert.equal(copyApplied(raw, to), false);
    assert.equal(to.remoteAddress, '127.0.0.1');
    for (const [name, descriptor] of before) assert.deepEqual(Object.getOwnPropertyDescriptor(to, name), descriptor, name);
  } finally {
    raw.destroy();
    to.destroy();
  }
});

// The registry's peers member, which other copies of the library may read.
test('applyHeader records the address and port a socket had before the header overrode them, and nothing when it keeps them', async () => {
  const overridden = await pair();
  const kept = await pair();
  try {
    const before = { address: overridden.server.remoteAddress, port: overridden.server.remotePort };
    applyHeader(overridden.server, tcp4, true);
    assert.equal(overridden.server.remoteAddress, '203.0.113.7');
    assert.deepEqual(peerOf(overridden.server), before);
    applyHeader(kept.server, tcp4, false);
    assert.equal(peerOf(kept.server), undefined);
    assert.deepEqual([kept.server.remoteAddress, kept.server.remotePort], ['127.0.0.1', kept.client.localPort]);
  } finally {
    overridden.close();
    kept.close();
  }
});

test('copyApplied copies nothing else and does nothing for a bare socket', async () => {
  const a = await pair();
  const b = await pair();
  try {
    (a.server as any).other = 1;
    copyApplied(a.server, b.server);
    assert.equal((b.server as any).other, undefined);
    assert.equal(proxyHeader(b.server), undefined);
    assert.equal(b.server.remoteAddress, '127.0.0.1');
  } finally {
    a.close();
    b.close();
  }
});

test('proxyHeader returns undefined for anything without a header', async () => {
  const { server, close } = await pair();
  try {
    assert.equal(proxyHeader(server), undefined);
    assert.equal(proxyHeader({} as net.Socket), undefined);
    assert.equal(proxyHeader(null as unknown as net.Socket), undefined);
    assert.equal(proxyHeader(undefined as unknown as net.Socket), undefined);
    assert.equal(proxyHeader('x' as unknown as net.Socket), undefined);
  } finally {
    close();
  }
});

// as http2's compatibility socket is
test("a Proxy with only a get trap, which runs the socket's methods on the socket, still reads the header and the address", async () => {
  const { server, close } = await pair();
  try {
    applyHeader(server, tcp4, true);
    const wrapped = new Proxy(server, {
      get(t, k) {
        const value: unknown = Reflect.get(t, k);
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
    assert.equal(proxyHeader(wrapped), tcp4);
    assert.equal(wrapped.remoteAddress, '203.0.113.7');
  } finally {
    close();
  }
});

test('markRead and wasRead round-trip', async () => {
  const { server, close } = await pair();
  try {
    assert.equal(wasRead(server), false);
    markRead(server);
    assert.equal(wasRead(server), true);
  } finally {
    close();
  }
});
