/**
 * A loopback endpoint that belongs to exactly one published service.
 *
 * Ports do not partition browser cookies: `http://127.0.0.1:5173` and
 * `http://127.0.0.1:9000` are the same cookie jar. Every DSH Web UI and every
 * forwarded dev server sharing `127.0.0.1` therefore accumulates cookies in one
 * bucket, so each published endpoint gets a distinct loopback address.
 *
 * The address stays inside loopback. It is not a security boundary: all of
 * `127/8` reaches this machine on a stack that routes it (Linux and Windows do;
 * macOS needs an `lo0` alias). It is the browser's origin boundary that makes
 * the isolation work. A host that refuses every alias still gets `localhost` as
 * its browser authority (never the `127.0.0.1` DSH itself uses).
 *
 * @module dsh-waypoint/ssh/loopback
 */

import { randomInt } from 'node:crypto'
import { createServer } from 'node:net'

/** How many fresh addresses one allocation may try before giving up. */
const ALLOCATION_ATTEMPTS = 8

/** How many random addresses one attempt may probe before giving up. */
const PROBE_ATTEMPTS = 64

/** Loopback hosts already handed out in this process. */
const used = new Set<string>()

/**
 * Whether a host literal is IPv4 loopback (`127/8`).
 *
 * Deliberately not a hostname check: the forward binds this literal, so
 * `localhost` (which resolves to `::1` first on Windows) is not acceptable.
 *
 * @param value Candidate host literal.
 * @returns True for canonical dotted-quad 127.x.y.z.
 */
export function isIpv4LoopbackLiteral(value: string): boolean {
  const parts = value.split('.')
  return parts.length === 4
    && parts[0] === '127'
    && parts.every(part => /^(0|[1-9]\d{0,2})$/u.test(part) && Number(part) <= 255)
}

/**
 * Whether one loopback port can be bound right now.
 *
 * This is the single bindability probe shared by endpoint allocation and the
 * port-forward planner. It is a snapshot, not a reservation: another process
 * can take the port before `ssh` binds it, which is why the forward caller
 * still handles a lost bind race.
 */
export async function portIsFree(port: number, host: string): Promise<boolean> {
  return await new Promise<boolean>(resolvePromise => {
    const server = createServer()
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      server.removeAllListeners()
      server.close(() => resolvePromise(value))
    }
    server.once('error', () => { finish(false) })
    server.listen(port, host, () => { finish(true) })
  })
}

/** Whether this machine can bind any port on one loopback address right now. */
async function canBind(host: string): Promise<boolean> {
  return await portIsFree(0, host)
}

/**
 * A fresh random 127/8 literal, never 127.0.0.1 and never reused in-process.
 *
 * @returns A bindable host, or undefined when this machine refuses every alias.
 */
export async function allocateLoopbackHost(): Promise<string | undefined> {
  for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt += 1) {
    // The last octet excludes 0 and 255, which some stacks treat as network and
    // broadcast even on loopback. The first octet is fixed by loopback itself.
    const candidate = `127.${String(randomInt(0, 256))}.${String(randomInt(0, 256))}.${String(randomInt(1, 255))}`
    if (candidate === '127.0.0.1' || used.has(candidate)) continue
    if (!await canBind(candidate)) continue
    used.add(candidate)
    return candidate
  }
  return undefined
}

/**
 * Ask the OS for one free port on an already chosen loopback address.
 *
 * @param host Validated loopback literal.
 * @returns A free port on that host.
 */
export async function allocateLoopbackPort(host: string): Promise<number> {
  if (!isIpv4LoopbackLiteral(host)) throw new Error(`not an IPv4 loopback literal: ${host}`)
  return await new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, host, () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        reject(new Error('could not allocate a loopback port'))
        return
      }
      const port = address.port
      server.close(error => (error === undefined ? resolve(port) : reject(error)))
    })
  })
}

/**
 * One published endpoint's browser authority and the address ssh binds.
 *
 * They differ on a host that refuses every `127/8` alias (macOS without a
 * configured `lo0` alias): `host` is then `localhost` — a browser authority
 * that is not the `127.0.0.1` DSH uses — while `bindHost` stays the IPv4
 * literal so Windows and Node probes never land on `::1` unexpectedly.
 */
export interface LoopbackEndpoint {
  readonly host: string
  readonly bindHost: string
  readonly port: number
}

/**
 * Allocate an address this process has not used and a port that binds on it.
 *
 * A machine that refuses every non-`127.0.0.1` loopback address (macOS without
 * an `lo0` alias, for one) gets `localhost` as its browser authority and
 * `127.0.0.1` as its bind address — still outside the shared cookie bucket DSH
 * itself uses, never a silent return to it.
 *
 * @returns The endpoint to publish on.
 */
export async function allocateLoopbackEndpoint(): Promise<LoopbackEndpoint> {
  let lastError: unknown
  for (let attempt = 0; attempt < ALLOCATION_ATTEMPTS; attempt += 1) {
    const host = await allocateLoopbackHost()
    if (host === undefined) {
      lastError = new Error('no bindable 127/8 loopback address was available')
      continue
    }
    try {
      return { host, bindHost: host, port: await allocateLoopbackPort(host) }
    } catch (error) {
      lastError = error
    }
  }
  // This kernel routes only 127.0.0.1. `localhost` is still a different browser
  // cookie authority from the 127.0.0.1 DSH itself uses, and DSH's Host fence
  // accepts it. Every published port shares that jar on such a host; that is
  // strictly better than failing every tunnel, and it still fixes the reported
  // DSH Web UI failure. The bind address stays the IPv4 literal.
  try {
    return { host: 'localhost', bindHost: '127.0.0.1', port: await allocateLoopbackPort('127.0.0.1') }
  } catch (error) {
    throw new Error(
      `could not allocate a loopback endpoint for a published service: ${error instanceof Error ? error.message : String(error)}`,
      lastError === undefined ? { cause: error } : { cause: lastError },
    )
  }
}
