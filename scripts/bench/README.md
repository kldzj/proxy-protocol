# Comparing two builds

Run `pnpm build` and give the runner two directories containing the built `index.js` and its siblings.
Start with the same build twice to see how much the result varies on this machine.

```sh
node scripts/bench/run.mjs dist dist
node scripts/bench/run.mjs ../baseline/dist dist --version 1
node scripts/bench/run.mjs ../baseline/dist dist --protocol tcp --mapped
node scripts/bench/run.mjs ../baseline/dist dist --protocol http --split
node scripts/bench/run.mjs ../baseline/dist dist --protocol https --connections 200 --warmup 200
```

Each build runs in a separate Node.js process with its own registry. Each gets one warm-up batch.
The client then runs paired batches in alternating order, first A then B, then B then A.
Only one server is listening at a time, on a fresh loopback port for each batch.
Each build reuses one attached server and sees the same trusted peer throughout. This measures repeated
connections from a load balancer. Peer address caches stay warm, so the results tell you little about misses.

Each connection carries one PROXY header with the same IPv4 endpoints and no TLVs, then a single byte
for TCP or an HTTP/1.1 request with `Connection: close` for HTTP and HTTPS. The server checks the parsed
header and visitor address. The client checks every reply. HTTPS includes a new TLS handshake each time.
It needs the OpenSSL command-line tool to generate a temporary certificate in memory before warm-up.

| Option | Default | Meaning |
| --- | --- | --- |
| `--protocol` | `http` | `tcp`, `http` or `https` |
| `--version` | `2` | PROXY header version, `1` or `2` |
| `--mapped` | off | Accept the IPv4 client on `::ffff:127.0.0.1` and check the peer address. Requires dual-stack support. |
| `--split` | off | Wait for the server to consume the first header byte before sending the rest. Includes an extra listener and a message between processes. |
| `--connections` | 1000 | Connections per measured batch |
| `--warmup` | 1000 | Connections per build before measurement |
| `--concurrency` | 16 | Maximum clients in flight |
| `--rounds` | 8 | Number of pairs, always even |
| `--server-cpu` | unset | Linux CPU number for both server processes, using `taskset` |

On Linux, use `lscpu -e=CPU,CORE,SOCKET` to choose two different physical cores. For example, if
CPUs 2 and 4 are on different cores, run the client on 2 and servers on 4.

```sh
taskset -c 2 node scripts/bench/run.mjs ../baseline/dist dist --server-cpu 4 --warmup 10000 --rounds 12
```

The JSON output lists each pair in argument order. `cpuUs` counts server user and system CPU time per
connection in microseconds, including validation and batch control. `perSecond` counts completed connections
per second by the client's clock. `pairedSavingsUs` is the median of the first build's CPU time minus the
second's within each pair. A positive value favors the second build. `wins` counts pairs where it used less CPU.

Compare like workloads. In particular, keep split runs separate because of the extra coordination.
Repeat with the arguments reversed and inspect the raw pairs for warm-up effects. Allow time between large
runs for the OS to release connection tracking entries. Each command opens
`2 × (warmup + rounds × connections)` short-lived connections.
