/**
 * The checks scripts/verify-proxies.sh runs once the stack in compose.yml is up. Each row sends one curl request
 * through a proxy and compares three views of that connection: what curl saw (its own address and port), what the app
 * saw (remoteAddress and proxyHeader()), and what the proxy logged. HAProxy's health checks are compared with its own
 * stats, and hand-built headers check that a broken CRC is rejected. Prints a table and exits 1 if any row fails.
 *
 * Environment: PP_PROJECT and PP_COMPOSE_FILE name the stack, PP_CLIENT_CN is the client certificate's CN, and CERTS
 * is read by compose.yml.
 */
import { execFile } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const PROJECT = setting('PP_PROJECT');
const FILE = setting('PP_COMPOSE_FILE');
const CLIENT_CN = setting('PP_CLIENT_CN');

function setting(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** Resolves with the exit code and output, whatever the exit code. */
function run(file, args, timeout = 60_000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

const compose = (...args) => run('docker', ['compose', '-p', PROJECT, '-f', FILE, ...args]);

async function logs(service) {
  const { stdout, stderr } = await compose('logs', '--no-color', '--no-log-prefix', service);
  return `${stdout}${stderr}`.split('\n').filter(Boolean);
}

function jsonLines(lines) {
  return lines.flatMap((line) => {
    if (!line.startsWith('{')) return [];
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

/** `::ffff:10.0.0.1` as `10.0.0.1`; anything else unchanged. */
function unmapped(address) {
  return typeof address === 'string' && address.startsWith('::ffff:') && isIPv4(address.slice(7)) ? address.slice(7) : address;
}

const hex = (type) => `0x${type.toString(16).padStart(2, '0')}`;
const hasCrc = (header) => header.tlvs.some((t) => t.type === 0x03);

// ---------------------------------------------------------------------------------------------------------------------
// The stack
// ---------------------------------------------------------------------------------------------------------------------

async function addresses(service) {
  const id = (await compose('ps', '-q', service)).stdout.trim();
  const { stdout } = await run('docker', ['inspect', id]);
  const networks = Object.values(JSON.parse(stdout)[0].NetworkSettings.Networks);
  return { ipv4: networks[0].IPAddress, ipv6: networks[0].GlobalIPv6Address };
}

/** Fails with the logs of any service that isn't running, such as a proxy that refused its config. */
async function running() {
  const { stdout } = await compose('ps', '--all', '--format', '{{.Service}} {{.State}}');
  const stopped = stdout.split('\n').filter(Boolean).map((l) => l.split(' ')).filter(([, state]) => state !== 'running');
  if (stopped.length === 0) return;
  const tails = await Promise.all(stopped.map(async ([service]) => `${service}:\n${(await logs(service)).slice(-10).join('\n')}`));
  throw new Error(`not running: ${stopped.map((s) => s.join(' ')).join(', ')}\n${tails.join('\n')}`);
}

async function waitForApp() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const lines = jsonLines(await logs('app'));
    if (lines.some((l) => l.kind === 'ready')) return;
    const failed = lines.find((l) => l.kind === 'failed');
    if (failed) throw new Error(`the app didn't start: ${failed.message}`);
    await sleep(250);
  }
  throw new Error(`the app wasn't ready within 30 s:\n${(await logs('app')).slice(-20).join('\n')}`);
}

async function versions() {
  const [haproxy, nginx, traefik, node] = await Promise.all([
    compose('exec', '-T', 'haproxy', 'haproxy', '-v'),
    compose('exec', '-T', 'nginx', 'nginx', '-v'),
    compose('exec', '-T', 'traefik', 'traefik', 'version'),
    compose('exec', '-T', 'app', 'node', '--version'),
  ]);
  return [
    (haproxy.stdout.match(/HAProxy version \S+/) ?? ['HAProxy ?'])[0],
    (`${nginx.stdout}${nginx.stderr}`.match(/nginx\/\S+/) ?? ['nginx ?'])[0],
    `Traefik ${(traefik.stdout.match(/Version:\s+(\S+)/) ?? [, '?'])[1]}`,
    `Node.js ${node.stdout.trim()}`,
  ].join(', ');
}

// ---------------------------------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------------------------------

const TLS_ARGS = ['--cacert', '/certs/ca.pem', '--cert', '/certs/client.crt', '--key', '/certs/client.key'];

/** One request from the client container. `seen` is curl's write-out: local_ip, local_port, remote_ip, http_code... */
async function curl({ host, port, tls }, address, path) {
  const name = `${host}.test`;
  const literal = isIPv4(address) ? address : `[${address}]`;
  const args = ['exec', '-T', 'client', 'curl', '-sS', '--max-time', '10', '--http1.1', '--resolve', `${name}:${port}:${literal}`];
  if (tls) args.push(...TLS_ARGS);
  args.push('-w', '\n%{json}', `${tls ? 'https' : 'http'}://${name}:${port}${path}`);
  const { code, stdout, stderr } = await compose(...args);
  const cut = stdout.lastIndexOf('\n');
  let seen = {};
  try {
    seen = JSON.parse(stdout.slice(cut + 1));
  } catch {}
  return { code, seen, text: stdout.slice(0, Math.max(cut, 0)), error: stderr.trim() };
}

/** Sends a request through every frontend until each answers, for at most 30 s in all. */
async function warmUp(frontends, proxies) {
  const deadline = Date.now() + 30_000;
  let waiting = [...frontends];
  while (waiting.length > 0 && Date.now() < deadline) {
    const results = await Promise.all(waiting.map((f) => curl(f, proxies[f.host].ipv4, '/warm-up')));
    waiting = waiting.filter((_, i) => results[i].seen.http_code !== 200);
    if (waiting.length > 0) await sleep(500);
  }
  return waiting;
}

/** HAProxy's view of each server: `${backend}/${server}` to its row of the stats CSV. */
async function haproxyStats(proxies) {
  const { text } = await curl({ host: 'haproxy', port: 8404 }, proxies.haproxy.ipv4, '/stats;csv');
  const [head, ...rows] = text.split('\n').filter(Boolean);
  const names = (head ?? '').replace(/^# /, '').split(',');
  const stats = new Map();
  for (const row of rows) {
    const values = Object.fromEntries(row.split(',').map((v, i) => [names[i], v]));
    stats.set(`${values.pxname}/${values.svname}`, values);
  }
  return stats;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------------------------------

const MODES = [
  { proxy: 'haproxy', mode: 'v1', port: 8001, route: 'haproxy-v1', version: 1 },
  { proxy: 'haproxy', mode: 'v2', port: 8002, route: 'haproxy-v2', version: 2 },
  { proxy: 'haproxy', mode: 'v2, TLS, every TLV', port: 8003, route: 'haproxy-v2-tls', version: 2, tls: true },
  { proxy: 'nginx', mode: 'v1', port: 8011, route: 'nginx-v1', version: 1 },
  { proxy: 'nginx', mode: 'v2', port: 8012, route: 'nginx-v2', version: 2 },
  { proxy: 'nginx', mode: 'v1, TLS', port: 8013, route: 'nginx-v1-tls', version: 1, tls: true },
  { proxy: 'nginx', mode: 'v2, TLS', port: 8014, route: 'nginx-v2-tls', version: 2, tls: true },
  // An IPv4 client on a dual-stack [::] listener. A raw twin records the exact header.
  { proxy: 'nginx', mode: 'v1, [::] listener', port: 8015, route: 'nginx-dual-v1', version: 1, dual: true, families: ['ipv4'], raw: 8017 },
  { proxy: 'nginx', mode: 'v2, [::] listener', port: 8016, route: 'nginx-dual-v2', version: 2, dual: true, families: ['ipv4'], raw: 8018 },
  // Behind HAProxy, nginx sends the client's address from HAProxy's header, with its own as the destination. Its v1
  // line keeps each address in its own family, so an IPv6 client's line carries nginx's IPv4 address, and over IPv6 an
  // IPv4 client's line carries nginx's IPv6 address. Its v2 header has one family, so where the two differ it sends
  // IPv6 with the IPv4 address mapped.
  { proxy: 'nginx', mode: 'v1, behind HAProxy', host: 'haproxy', port: 8004, hop: 8019, route: 'nginx-realip-v1', version: 1, raw: 8006 },
  { proxy: 'nginx', mode: 'v2, behind HAProxy', host: 'haproxy', port: 8005, hop: 8020, route: 'nginx-realip-v2', version: 2 },
  { proxy: 'nginx', mode: 'v1, behind HAProxy over IPv6', host: 'haproxy', port: 8007, hop: 8024, via: 'ipv6', route: 'nginx-realip6-v1', version: 1, families: ['ipv4'], raw: 8008 },
  { proxy: 'nginx', mode: 'v2, behind HAProxy over IPv6', host: 'haproxy', port: 8009, hop: 8026, via: 'ipv6', route: 'nginx-realip6-v2', version: 2, raw: 8010 },
  { proxy: 'traefik', mode: 'v1', port: 8021, route: 'traefik-v1', version: 1 },
  { proxy: 'traefik', mode: 'v2', port: 8022, route: 'traefik-v2', version: 2 },
];
const ROWS = MODES.flatMap((m) => (m.families ?? ['ipv4', 'ipv6']).map((family) => ({
  ...m,
  family,
  host: m.host ?? m.proxy,
  path: `/${m.route}-${family}`,
})));

/** Collects the failed checks of one row. */
class Checks {
  failures = [];
  equal(what, actual, expected) {
    if (actual !== expected) this.failures.push(`${what} ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
  ok(what, value) {
    if (!value) this.failures.push(what);
  }
  result(detail) {
    return this.failures.length > 0 ? { status: 'FAIL', detail: this.failures.join('; ') } : { status: 'pass', detail: detail() };
  }
}

function checkTls(c, header, authority) {
  c.equal('alpn', header.alpn, 'http/1.1');
  c.equal('authority', header.authority, authority);
  c.ok('no tls', header.tls);
  if (!header.tls) return;
  c.equal('tls.encrypted', header.tls.encrypted, true);
  c.equal('tls.certInConnection', header.tls.certInConnection, true);
  c.equal('tls.certVerified', header.tls.certVerified, true);
  c.equal('tls.commonName', header.tls.commonName, CLIENT_CN);
}

/** One request row. `logged` are the proxy's log entries ({ address, port, id? }). */
function checkRequest(row, result, app, logged, client, proxies) {
  const c = new Checks();
  const { seen } = result;
  if (result.code !== 0 || seen.http_code !== 200) {
    c.failures.push(`${result.error || `curl: exit ${result.code}`}${seen.http_code ? `, HTTP ${seen.http_code}` : ''}`);
  }
  const request = app.find((l) => l.kind === 'request' && l.path === row.path);
  if (!request) {
    c.failures.push('the app logged no request');
    return c.result();
  }

  const { header } = request;
  const expected = client[row.family];
  // behind HAProxy, nginx's own address
  const own = row.hop ? proxies.nginx[row.via ?? 'ipv4'] : undefined;
  // nginx on [::] sees an IPv4 client as ::ffff:a.b.c.d. Its v1 line keeps that form, and its v2 header demotes it to
  // IPv4. Behind HAProxy, its v2 header maps whichever of the client's address and its own is IPv4 when they differ.
  const mapped = (address) => `::ffff:${address}`;
  const mixed = row.hop !== undefined && row.version === 2 && isIPv4(expected) !== isIPv4(own);
  const sent = (row.dual && row.version === 1) || (mixed && isIPv4(expected)) ? mapped(expected) : expected;
  const family = isIPv4(sent) ? 'ipv4' : 'ipv6';
  c.equal('route', request.route, row.route);
  c.equal('local_ip', seen.local_ip, expected);
  c.equal('remoteAddress', request.remoteAddress, sent);
  c.equal('remoteFamily', request.remoteFamily, family === 'ipv4' ? 'IPv4' : 'IPv6');
  c.equal('remotePort', request.remotePort, seen.local_port);
  c.ok('no header', header);
  if (header) {
    c.equal('version', header.version, row.version);
    c.equal('command', header.command, 'proxy');
    c.equal('transport', header.transport, 'tcp');
    c.equal('family', header.family, family);
    c.equal('source.address', header.source?.address, sent);
    c.equal('source.port', header.source?.port, seen.local_port);
    // the address the client connected to, or behind HAProxy, nginx's own
    const destination = row.hop
      ? { address: mixed && isIPv4(own) ? mapped(own) : own, port: row.hop }
      : { address: row.dual && row.version === 1 ? mapped(seen.remote_ip) : seen.remote_ip, port: seen.remote_port };
    c.equal('destination.address', header.destination?.address, destination.address);
    c.equal('destination.port', header.destination?.port, destination.port);
  }

  const entry = logged.find((e) => e.port === seen.local_port && unmapped(e.address) === expected);
  c.ok(`no ${row.proxy} log entry for ${expected} port ${seen.local_port}`, entry);
  if (entry) c.equal(`${row.proxy} logged client`, entry.address, row.dual ? mapped(expected) : expected);

  if (header && row.proxy === 'haproxy' && row.tls) {
    checkTls(c, header, 'haproxy.test');
    // the request got through, so the CRC matched
    c.ok('no CRC32C TLV', hasCrc(header));
    for (const field of ['version', 'cipher', 'signatureAlgorithm', 'keyAlgorithm']) c.ok(`no tls.${field}`, header.tls?.[field]);
    const id = header.uniqueId ? Buffer.from(header.uniqueId, 'hex').toString('latin1') : undefined;
    c.ok('no uniqueId', id);
    if (entry) c.equal('uniqueId', id, entry.id);
  }
  if (header && row.proxy === 'nginx' && row.version === 2) {
    c.ok('no CRC32C TLV', hasCrc(header));
    if (row.tls) checkTls(c, header, 'nginx.test');
  }

  return c.result(() => {
    const extras = [];
    if (header.tlvs.length > 0) extras.push(`TLVs ${header.tlvs.map((t) => hex(t.type)).join(' ')}`);
    if (header.uniqueId) extras.push('uniqueId as logged');
    const seenBy = row.dual
      ? row.version === 1
        ? `as nginx logged curl's ${expected}`
        : `as curl saw it; nginx logged ${entry.address} and sent IPv4`
      : sent !== expected
        ? `curl's ${expected} as nginx logged it, sent mapped beside nginx's IPv6 address`
        : `as curl and the ${row.proxy} log saw it`;
    const more = extras.length ? `; ${extras.join(', ')}` : '';
    return `${request.remoteAddress} port ${request.remotePort}, ${seenBy}${more}`;
  });
}

/** Rejections a row expects or reports. */
const accounted = new Set();

/** The app's rejection of a row's request: the request after the header names the row. */
const rejectionOf = (app, row) =>
  app.find((l) => l.kind === 'rejected' && l.route === row.route && Buffer.from(l.received, 'hex').includes(`GET ${row.path} `));

/** A row whose header the app rejected fails, with the v1 line it got. Undefined when nothing was rejected. */
function checkRejection(row, app) {
  const rejected = rejectionOf(app, row);
  if (!rejected) return undefined;
  accounted.add(rejected);
  const received = Buffer.from(rejected.received, 'hex');
  const line = row.version === 1 ? received.subarray(0, received.indexOf('\r\n')).toString('latin1') : undefined;
  return { status: 'FAIL', detail: `the app rejected it as ${rejected.code}${line ? `: ${JSON.stringify(line)}` : ''}` };
}

/** HAProxy's HTTP health checks on one backend: they reach the app with the backend's header, and HAProxy sees 200s. */
function checkHealth(backend, route, app, stats, proxies, appAddress, expect) {
  const c = new Checks();
  const checks = app.filter((l) => l.kind === 'request' && l.route === route && l.path === '/health-check');
  c.ok('no health check reached the app', checks.length > 0);
  for (const { header, remoteAddress } of checks) {
    c.equal('version', header?.version, expect.version);
    if (expect.version === 1) {
      // HAProxy writes its own addresses into a check's v1 header
      c.equal('command', header?.command, 'proxy');
      c.equal('source.address', header?.source?.address, proxies.haproxy.ipv4);
      c.equal('destination.address', header?.destination?.address, appAddress);
      c.equal('remoteAddress', remoteAddress, proxies.haproxy.ipv4);
    } else {
      c.equal('command', header?.command, 'local');
      c.equal('family', header?.family, 'unspec');
      c.equal('source', header?.source, undefined);
      // LOCAL keeps the real peer
      c.equal('remoteAddress', unmapped(remoteAddress), proxies.haproxy.ipv4);
      if (expect.crc) c.ok('no CRC32C TLV', header && hasCrc(header));
    }
    if (c.failures.length > 0) break;
  }
  const server = stats.get(`${backend}/app`);
  c.equal(`HAProxy's ${backend}/app status`, server?.status, 'UP');
  c.equal(`HAProxy's ${backend}/app check_status`, server?.check_status, 'L7OK');
  return c.result(() => {
    const { header } = checks[0];
    const tlvs = header.tlvs.length ? `, TLVs ${header.tlvs.map((t) => hex(t.type)).join(' ')}` : '';
    const what = expect.version === 1 ? `v1 from ${header.source.address} to ${header.destination.address}` : 'LOCAL';
    return `${checks.length} checks reached the app as ${what}${tlvs}; HAProxy: UP, L7OK`;
  });
}

/**
 * HAProxy's plain TCP checks send the header and reset. Most are gone before the app accepts them; one accepted in time
 * gets its LOCAL header applied like any other. None may be reported.
 */
function checkTcpHealth(app, stats) {
  const c = new Checks();
  const rejected = app.filter((l) => l.kind === 'rejected' && l.route === 'haproxy-tcp-check');
  for (const l of rejected) accounted.add(l);
  c.equal('rejections', rejected.map((l) => l.code).join(', '), '');
  const reached = app.filter((l) => l.kind === 'connection' && l.route === 'haproxy-tcp-check').length;
  const server = stats.get('app-tcp-check/app');
  c.equal("HAProxy's app-tcp-check/app status", server?.status, 'UP');
  c.equal("HAProxy's app-tcp-check/app check_status", server?.check_status, 'L4OK');
  return c.result(() => `none reported, ${reached} of them reached the app; HAProxy: UP, L4OK`);
}

function checkForged(mode, result, app) {
  const c = new Checks();
  if (mode === 'good') {
    if (result.error) c.failures.push(`forger: ${result.error}`);
    c.ok(`answer ${JSON.stringify(result.response.split('\r\n')[0])}`, result.response.startsWith('HTTP/1.1 200'));
    const request = app.find((l) => l.kind === 'request' && l.path === '/forged-good');
    c.ok('the app logged no request', request);
    if (request) {
      c.equal('remoteAddress', request.remoteAddress, '192.0.2.7');
      c.equal('remotePort', request.remotePort, 4321);
      c.ok('no CRC32C TLV', hasCrc(request.header));
    }
    return c.result(() => `accepted, ${result.source}`);
  }
  c.equal('answer', result.response, '');
  const rejected = app.find((l) => l.kind === 'rejected' && l.route === 'forged');
  c.ok('the app logged no rejection', rejected);
  if (rejected) {
    accounted.add(rejected);
    c.equal('code', rejected.code, 'checksum');
    c.ok('received is not the forged header', rejected.received.startsWith(result.sent));
  }
  return c.result(() => `rejected: checksum, "${rejected.message}"`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Proxy logs
// ---------------------------------------------------------------------------------------------------------------------

function haproxyLog(lines) {
  return lines.flatMap((line) => {
    const m = line.match(/proxy-log frontend=(\S+) client=(\S+) port=(\d+) id=(\S*)/);
    return m ? [{ frontend: m[1], address: m[2], port: Number(m[3]), id: m[4] === '-' ? undefined : m[4] }] : [];
  });
}

function nginxLog(lines) {
  return lines.flatMap((line) => {
    const m = line.match(/proxy-log server=(\d+) client=(\S+) port=(\d+)/);
    return m ? [{ server: Number(m[1]), address: m[2], port: Number(m[3]) }] : [];
  });
}

function traefikLog(lines) {
  return jsonLines(lines).flatMap((l) => {
    if (l.message !== 'Handling TCP connection' || typeof l.remoteAddr !== 'string') return [];
    const cut = l.remoteAddr.lastIndexOf(':');
    return [{ address: l.remoteAddr.slice(0, cut).replace(/^\[|\]$/g, ''), port: Number(l.remoteAddr.slice(cut + 1)) }];
  });
}

const answered = (app, row) => app.some((l) => l.kind === 'request' && l.path === row.path) || rejectionOf(app, row) !== undefined;

/** The rows (and forged headers) whose app or proxy log lines aren't in yet. */
function missingLines(appLines, logged, results) {
  const missing = [];
  for (const row of ROWS) {
    const port = results.get(row).seen.local_port;
    // curl never connected, so no line will come
    if (!port) continue;
    const raw = !row.raw || appLines.some((l) => l.kind === 'raw' && l.path === `${row.path}-raw`);
    const proxyLogged = logged[row.proxy].some((e) => e.port === port);
    if (!answered(appLines, row) || !raw || !proxyLogged) missing.push(`${row.proxy} ${row.mode} ${row.family}`);
  }
  for (const mode of ['good', 'bad']) {
    const path = `/forged-${mode}`;
    if (!answered(appLines, { path, route: 'forged' })) missing.push(`forged ${mode}`);
  }
  return missing;
}

/** Reads the logs until every row's lines are in, for at most 15 s: nginx and HAProxy log a connection when it ends. */
async function collect(results) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const [app, haproxy, nginx, traefik] = await Promise.all(['app', 'haproxy', 'nginx', 'traefik'].map(logs));
    const appLines = jsonLines(app);
    const logged = { haproxy: haproxyLog(haproxy), nginx: nginxLog(nginx), traefik: traefikLog(traefik) };
    const missing = missingLines(appLines, logged, results);
    if (missing.length === 0) return { appLines, logged };
    if (Date.now() >= deadline) {
      console.log(`lines still missing after 15 s: ${missing.join(', ')}`);
      return { appLines, logged };
    }
    await sleep(250);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------------------------------

function table(rows) {
  const head = ['proxy', 'mode', 'client', 'result', 'detail'];
  const cells = rows.map((r) => [r.proxy, r.mode, r.client, r.status, r.detail]);
  const width = head.slice(0, 4).map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const line = (c) => c.map((v, i) => (i < 4 ? v.padEnd(width[i]) : v)).join('  ').trimEnd();
  return [line(head), line([...width.map((w) => '-'.repeat(w)), '------']), ...cells.map(line)].join('\n');
}

/** nginx's headers for the rows where it maps addresses or mixes families, exact where a raw twin recorded them. */
function nginxLines(app) {
  const lines = [];
  for (const row of ROWS.filter((r) => r.raw || r.hop)) {
    const label = `nginx ${row.mode}, ${row.family === 'ipv4' ? 'IPv4' : 'IPv6'} client`;
    const raw = app.find((l) => l.kind === 'raw' && l.path === `${row.path}-raw`);
    const request = app.find((l) => l.kind === 'request' && l.path === row.path);
    if (raw) lines.push(`${label}: ${row.version === 1 ? JSON.stringify(raw.text) : `hex ${raw.header}`}`);
    else if (request?.header?.source) {
      const { family, source, destination } = request.header;
      lines.push(`${label}: accepted, ${family} ${source.address} ${destination.address} ${source.port} ${destination.port}`);
    }
  }
  return lines;
}

async function main() {
  await waitForApp();
  await running();
  console.log(await versions());
  const client = await addresses('client');
  const app = await addresses('app');
  const proxies = { haproxy: await addresses('haproxy'), nginx: await addresses('nginx'), traefik: await addresses('traefik') };
  console.log(`client ${client.ipv4} and ${client.ipv6 || '(no IPv6 address)'}`);

  const frontends = [8001, 8002, 8003, 8004, 8005, 8007, 8009, 8011, 8013, 8021, 8022].map((port) => ROWS.find((r) => r.port === port));
  const cold = await warmUp(frontends, proxies);
  if (cold.length > 0) console.log(`not answering after 30 s: ${cold.map((f) => `${f.host}:${f.port}`).join(', ')}`);

  const results = new Map();
  for (const row of ROWS) {
    const target = proxies[row.host][row.family];
    results.set(row, await curl(row, target, row.path));
    if (row.raw) await curl({ ...row, port: row.raw }, target, `${row.path}-raw`);
  }
  const forged = {};
  for (const mode of ['good', 'bad']) {
    const { stdout, stderr } = await compose('exec', '-T', 'forger', 'node', '/pp/test/proxies/forge.cjs', app.ipv4, '7031', mode, `/forged-${mode}`);
    try {
      forged[mode] = JSON.parse(stdout.trim().split('\n').pop());
    } catch {
      forged[mode] = { response: '', error: (stderr || stdout).trim() || 'no output' };
    }
  }
  const stats = await haproxyStats(proxies);
  const ids = (await compose('ps', '-q')).stdout.split('\n').filter(Boolean);
  const memory = await run('docker', ['stats', '--no-stream', '--format', '{{.Name}} {{.MemUsage}}', ...ids]);
  console.log(`memory: ${memory.stdout.trim().split('\n').map((l) => l.replace(`${PROJECT}-`, '').replace(/-1 /, ' ')).join(', ')}`);

  const { appLines, logged } = await collect(results);

  const out = [];
  for (const row of ROWS) {
    const verdict = checkRejection(row, appLines) ?? checkRequest(row, results.get(row), appLines, logged[row.proxy], client, proxies);
    const who = row.dual ? 'IPv4 to [::]' : row.family === 'ipv4' ? 'IPv4' : 'IPv6';
    out.push({ proxy: row.proxy, mode: row.mode, client: who, ...verdict });
  }
  const health = (mode, backend, route, expect) => ({
    proxy: 'haproxy',
    mode,
    client: 'HAProxy',
    ...checkHealth(backend, route, appLines, stats, proxies, app.ipv4, expect),
  });
  out.push(
    health('v1 health check', 'app-v1', 'haproxy-v1', { version: 1 }),
    health('v2 health check', 'app-v2', 'haproxy-v2', { version: 2 }),
    health('v2 health check, every TLV', 'app-v2-tls', 'haproxy-v2-tls', { version: 2, crc: true }),
    { proxy: 'haproxy', mode: 'v2 TCP health check', client: 'HAProxy', ...checkTcpHealth(appLines, stats) },
    { proxy: 'forged', mode: 'v2, right CRC32C', client: 'node', ...checkForged('good', forged.good, appLines) },
    { proxy: 'forged', mode: 'v2, CRC32C one bit off', client: 'node', ...checkForged('bad', forged.bad, appLines) },
  );

  const unexpected = appLines.filter((l) => l.kind === 'rejected' && !accounted.has(l));
  out.push({
    proxy: 'app',
    mode: 'other rejections',
    client: '-',
    status: unexpected.length === 0 ? 'pass' : 'FAIL',
    detail: unexpected.length === 0 ? 'none' : unexpected.slice(0, 5).map((l) => `${l.route} from ${l.peer}: ${l.code}`).join('; '),
  });

  console.log(`\n${table(out)}\n`);
  const lines = nginxLines(appLines);
  if (lines.length > 0) console.log(`nginx's headers:\n  ${lines.join('\n  ')}\n`);
  const failed = out.filter((r) => r.status === 'FAIL').length;
  console.log(`${out.length - failed} passed, ${failed} failed`);
  return failed === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`verify-proxies: ${error.stack ?? error}`);
    process.exit(1);
  },
);
