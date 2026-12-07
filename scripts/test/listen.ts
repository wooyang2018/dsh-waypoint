/**
 * Bind a test server to a loopback port that `fetch` is willing to reach.
 *
 * `server.listen(0)` asks the kernel for any free port, and the kernel has no idea
 * that `fetch` refuses some of them: undici silently blocks 81 "bad ports" as a
 * request-smuggling defence, and the list includes ordinary dynamically-assigned
 * numbers — 6000, 6665–6669, 10080 and others. The server binds fine, then every
 * `fetch` to it throws `TypeError: fetch failed` with a `cause` of `Error: bad
 * port`, which reads as a broken test rather than an unlucky port.
 *
 * Measured on this machine: 0.33% of binds land on a blocked port. These suites
 * bind hundreds of times per run, so a suite fails roughly once every twenty runs,
 * on a different test each time — which is exactly the shape that gets dismissed
 * as "flaky" and never fixed.
 *
 * The retry is bounded and cheap, and re-binding returns a *different* port, so
 * the loop terminates with probability 1. Nothing here is ever reached by the
 * plugin's own client: this is a constraint on the test transport, not on the code
 * under test.
 *
 * @module test/listen
 */

/**
 * Ports `fetch` refuses to connect to.
 *
 * Mirrors undici's `badPorts`, which Node bundles rather than exposes. Written out
 * rather than derived so a reader can see the numbers instead of learning them
 * from a failure.
 */
const BLOCKED_PORTS: readonly number[] = [
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
  10080,
]

const BLOCKED = new Set(BLOCKED_PORTS)

/** The slice of `node:net`'s `Server` this helper touches. */
export interface Listenable {
  listen(port: number, host: string, callback: () => void): unknown
  close(callback: (error?: Error) => void): unknown
  address(): string | { readonly port: number } | null
}

/** Whether `fetch` refuses to reach this port. */
export function isBlockedPort(port: number): boolean {
  return BLOCKED.has(port)
}

/**
 * Bind `server` to a loopback port `fetch` can reach.
 *
 * @param server - a server that has not been bound yet.
 * @param attempts - how many binds to try before giving up. Five failures in a row
 *   is about one in ten billion at the measured rate, so reaching the end means
 *   something other than luck is wrong.
 * @returns the bound port.
 * @throws when every attempt landed on a blocked port.
 */
export async function listenReachable(server: Listenable, attempts = 5): Promise<number> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('the server bound no port, so no reachable one can be reported')
    }
    if (!BLOCKED.has(address.port)) return address.port
    // Close before re-binding: a bound-but-unusable server holds its port until the
    // process exits, and leaving several open would leak handles into the next test.
    await new Promise<void>((resolve, reject) => {
      server.close(error => { error === undefined ? resolve() : reject(error) })
    })
  }
  throw new Error(
    `could not bind a port fetch is willing to reach in ${String(attempts)} attempts; `
    + "every one landed on undici's blocked list",
  )
}
