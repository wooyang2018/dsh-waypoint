/**
 * Bind a test server to a loopback port that this machine's clients can reach.
 *
 * `server.listen(0)` asks the kernel for any free port, and "free" is not the
 * property these tests need. Two independent things make a bound port unreachable:
 *
 * 1. **`fetch` refuses 82 numbers** as a request-smuggling defence (undici bundles
 *    the list; 6000, 6665–6669, 10080 and others). Connecting throws
 *    `TypeError: fetch failed` with `cause.code === 'bad port'`.
 * 2. **A host firewall can block inbound connections to a port even when nothing
 *    of ours is wrong.** This machine's managed endpoint-security agent installs
 *    `Block`/`In` rules over a list of service ports — 8888, 8899, 6379, 1433,
 *    3306, 5432, 11211, 5000, 1521 — and a connection to one of them times out at
 *    the TCP layer, before HTTP exists. That is a different error (`ETIMEDOUT`)
 *    from the same symptom, and no list of undici's ports can predict it.
 *
 * The second cause is why this helper **probes instead of consulting a list**. An
 * earlier version mirrored undici's numbers, which fixed the first cause and left
 * the second: on this machine the ephemeral range is 1024–15000 (not the Windows
 * default 49152+), so 9 firewall-blocked ports sit inside it and about 0.06% of
 * binds land on one. With roughly 46 binds per suite run, that is a failure every
 * ~36 runs, on a different test each time — the shape that gets dismissed as
 * flaky.
 *
 * Probing is the only check that survives a change to either list, and it costs a
 * loopback round trip on the ports that would otherwise have failed.
 *
 * @module test/listen
 */

/**
 * Ports `fetch` refuses before it opens a socket.
 *
 * Kept for the cheap rejection and as documentation of cause 1; the probe below is
 * what actually decides. Mirrors undici's `badPorts`, which Node bundles rather
 * than exposes.
 */
const BLOCKED_PORTS: readonly number[] = [
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697,
  10080,
]

const BLOCKED = new Set(BLOCKED_PORTS)

/** The slice of `node:net`'s `Server` this helper touches. */
export interface Listenable {
  listen(port: number, host: string, callback: () => void): unknown
  close(callback: (error?: Error) => void): unknown
  address(): string | { readonly port: number } | null
}

/**
 * Whether `fetch` refuses to reach this port before connecting.
 *
 * Answers cause 1 only. A `false` means "undici will try", not "the port works":
 * a firewall can still time the connection out.
 */
export function isBlockedPort(port: number): boolean {
  return BLOCKED.has(port)
}

/**
 * Whether a loopback server bound to `port` actually answers a raw TCP connection.
 *
 * Deliberately `node:net` rather than `fetch`: a blocked port must be recognised
 * without going through the HTTP client's own policy, and the failure being caught
 * (a firewall dropping SYNs) happens below HTTP.
 *
 * There is no socket timeout here, and that is a correction rather than an
 * omission. This function used to arm `socket.setTimeout(500)` on the belief that a
 * dropped connection "never reports an error on its own — it simply never
 * completes". Measured on the machine this was written for, a firewall-dropped SYN
 * comes back as `ETIMEDOUT` after ~304 ms, so the `error` branch settled it first
 * and the timer could not fire. Keeping a timeout that is unreachable by
 * construction is worse than having none: it reads as a bound on how long the probe
 * can take, which it never was.
 *
 * What actually bounds this is the connect itself. A refused port reports
 * `ECONNREFUSED` immediately, a dropped one reports `ETIMEDOUT` in a few hundred
 * milliseconds, and a functioning one connects at once. If a future platform makes
 * a connect hang with no error at all, the probe would need its timer back — and
 * the fix then is a real timeout, not a longer one.
 *
 * @param port - the port to probe.
 * @returns true when the connection completes.
 */
async function reachable(port: number): Promise<boolean> {
  const { connect } = await import('node:net')
  return new Promise<boolean>(resolve => {
    const socket = connect(port, '127.0.0.1')
    const settle = (answer: boolean): void => {
      socket.destroy()
      resolve(answer)
    }
    socket.once('connect', () => { settle(true) })
    socket.once('error', () => { settle(false) })
  })
}

/**
 * Bind `server` to a loopback port this machine can actually reach.
 *
 * @param server - a server that has not been bound yet.
 * @param attempts - how many binds to try before giving up. Every candidate is
 *   probed, so reaching the end means this machine refused several ports in a row,
 *   not that luck ran out.
 * @returns the bound port.
 * @throws when every attempt produced an unreachable port.
 */
export async function listenReachable(server: Listenable, attempts = 8): Promise<number> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('the server bound no port, so no reachable one can be reported')
    }
    // The cheap check first: a blocked port would make the probe below wait for
    // its full timeout, and this loop may run several times.
    if (!BLOCKED.has(address.port) && await reachable(address.port)) return address.port
    // Close before re-binding: a bound-but-unusable server holds its port until the
    // process exits, and leaving several open would leak handles into the next test.
    await new Promise<void>((resolve, reject) => {
      server.close(error => { error === undefined ? resolve() : reject(error) })
    })
  }
  throw new Error(
    `could not bind a port this machine can reach in ${String(attempts)} attempts; `
    + 'every candidate was refused or dropped',
  )
}
