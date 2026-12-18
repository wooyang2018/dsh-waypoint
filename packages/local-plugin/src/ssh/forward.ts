/**
 * Loopback port forwards for remote dev servers.
 *
 * The right-sidebar browser renders a page the client machine loads: a URL
 * typed there reaches `127.0.0.1` *here*, not on the remote host, so a dev
 * server listening on the remote loopback is unreachable from it. This module
 * is the missing hop — an `ssh -N -L` child that publishes remote loopback
 * ports on local loopback, which the unmodified native browser can then load.
 *
 * Two properties are load-bearing:
 *
 * - The remote end of every forward is the literal `127.0.0.1`. A user-supplied
 *   host would turn this into a proxy into the remote LAN, so it is not a
 *   configurable value anywhere in this file.
 * - The local bind is a dedicated IPv4 loopback literal, and the browser
 *   authority is that endpoint's own `127/8` host (`loopback.ts`). Ports share a
 *   browser cookie jar; distinct hosts do not, which is why endpoints do not
 *   share `127.0.0.1`. `localhost` resolves to `::1` first on Windows, so the
 *   bind stays the IPv4 literal even when the authority is `localhost`.
 *
 * @module dsh-waypoint/ssh/forward
 */

import { LocalError } from '../errors.ts'
import { SshChild } from './child-process.ts'
import { resolveCommand } from './command.ts'
import { isIpv4LoopbackLiteral } from './loopback.ts'
import { baseSshArgs } from './probe.ts'
import type { ParsedSshTarget } from './target.ts'

/** One `-L` spec: a local loopback port published for one remote loopback port. */
export interface ForwardSpec {
  /**
   * Browser authority's host for this endpoint: a dedicated `127/8` alias, or
   * `localhost` when the machine refuses every alias.
   */
  readonly localHost: string
  /** SSH bind address, always an IPv4 loopback literal; defaults to {@link localHost}. */
  readonly bindHost?: string
  readonly localPort: number
  readonly remotePort: number
}

/** Highest number of published ports one host may carry. */
export const MAX_FORWARDS = 32

/** Lowest local port this feature will bind; below 1024 is privileged. */
export const MIN_LOCAL_PORT = 1_024

/** Highest valid TCP port. */
export const MAX_PORT = 65_535

/** Options for one forward-carrying ssh child. */
export interface PortForwardOptions {
  readonly sshBinary: string
  readonly target: ParsedSshTarget
  /** The one port this child publishes. */
  readonly forward: ForwardSpec
  readonly connectTimeoutMs: number
  readonly strictHostKeyChecking: 'yes' | 'no' | 'ask' | 'accept-new'
  /** Called once when an unexpected exit happens. */
  readonly onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void
}

/** Whether a value is a usable TCP port number. */
export function isPortNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PORT
}

/**
 * What `ssh` says when the local end of `-L` could not be bound.
 *
 * Only the two unambiguous "somebody else holds this port" phrasings are listed.
 * `Could not request local forwarding` is deliberately absent: it also covers a
 * remote-side refusal and a permissions problem, and retrying either on another
 * port would hide the cause instead of fixing it.
 */
const LOCAL_BIND_REFUSALS = ['Address already in use', 'cannot listen to port'] as const

/**
 * Whether one ssh stderr says the local bind was refused because the port was taken.
 *
 * Matching text is not ideal, but `ssh` is the one that binds this port and it
 * reports the refusal only in words; there is no exit code or fd to read. Keeping
 * the phrases here — in the module that builds the argv — means the caller never
 * has to know them.
 * @param stderr - the child's captured stderr.
 * @returns whether the local bind lost a race for the port.
 */
export function isLocalBindRefusal(stderr: string): boolean {
  return LOCAL_BIND_REFUSALS.some(phrase => stderr.includes(phrase))
}

/**
 * Whether a failed start was a local port that somebody else took first.
 *
 * The caller's question, not the module's: `planLocalPort` cannot answer it,
 * because it releases the port it probed and `ssh` binds it later. Only the
 * child's own refusal says the gap was lost.
 * @param error - whatever {@link PortForwardTunnel.start} rejected with.
 * @returns whether re-picking the local port can fix it.
 */
export function localPortWasTaken(error: unknown): boolean {
  return error instanceof LocalError && error.details.localPortInUse === true
}

/**
 * Validate one forward and return the reason it is unusable, if any.
 *
 * Exported so the host API rejects with the same rule the argv builder enforces,
 * instead of two validators that drift apart.
 */
export function forwardProblem(remotePort: unknown, localPort: unknown): string | undefined {
  if (!isPortNumber(remotePort)) return 'remote port must be an integer between 1 and 65535'
  if (localPort !== undefined && localPort !== null) {
    if (!isPortNumber(localPort)) return 'local port must be an integer between 1 and 65535'
    if (localPort < MIN_LOCAL_PORT) return `local port must be at least ${String(MIN_LOCAL_PORT)}`
  }
  return undefined
}

/** Build the single-forward child's argv (exported for tests). */
export function forwardArgs(options: PortForwardOptions): string[] {
  const forward = options.forward
  if (forward.localHost !== 'localhost' && !isIpv4LoopbackLiteral(forward.localHost)) {
    throw new LocalError('port/invalid', `local host must be an IPv4 loopback literal or localhost: ${forward.localHost}`, {
      ui: { key: 'error.portInvalid' },
    })
  }
  const problem = forwardProblem(forward.remotePort, forward.localPort)
  if (problem !== undefined) {
    throw new LocalError('port/invalid', problem, {
      details: { remotePort: forward.remotePort, localPort: forward.localPort },
      ui: { key: 'error.portInvalid' },
    })
  }
  // The remote end is the literal loopback: never a user-supplied host.
  const bindHost = forward.bindHost ?? forward.localHost
  if (!isIpv4LoopbackLiteral(bindHost)) {
    throw new LocalError('port/invalid', `local bind host must be an IPv4 loopback literal: ${bindHost}`, {
      ui: { key: 'error.portInvalid' },
    })
  }
  return [
    ...baseSshArgs(options.target, {
      timeoutMs: options.connectTimeoutMs,
      strictHostKeyChecking: options.strictHostKeyChecking,
    }),
    '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-L', `${bindHost}:${String(forward.localPort)}:127.0.0.1:${String(forward.remotePort)}`,
    options.target.destination,
  ]
}

/**
 * Pick the local port for one forward.
 *
 * The same port number is preferred because it is the only choice that lets a
 * dev server's own absolute URLs keep working: a page served from `:5173` that
 * links to `http://localhost:5173/assets/x.js` needs the browser to find that at
 * the same port. The Settings card's hint covers the case where it cannot.
 *
 * When the remote port is unavailable locally the forward takes an ephemeral
 * one instead: publishing the page somewhere the user did not ask for is worse
 * than telling them the port is busy, but nothing asked for a specific local
 * port in the first place.
 *
 * @param isFree - bind probe, injected for tests.
 * @param allocate - ephemeral-port allocator, injected for tests.
 */
export async function planLocalPort(
  remotePort: number,
  isFree: (port: number) => Promise<boolean>,
  allocate: () => Promise<number>,
): Promise<number> {
  const problem = forwardProblem(remotePort, undefined)
  if (problem !== undefined) throw new LocalError('port/invalid', problem, { ui: { key: 'error.portInvalid' } })
  if (await isFree(remotePort)) return remotePort
  return await allocate()
}

/** A started single-port forward ssh child. */
export class PortForwardTunnel {
  /** Browser authority host for this endpoint. */
  readonly localHost: string
  /** Local loopback port this child publishes. */
  readonly localPort: number
  /** SSH bind address; equals localHost except for the localhost fallback. */
  readonly bindHost: string

  readonly #options: PortForwardOptions
  readonly #child: SshChild

  private constructor(options: PortForwardOptions, child: SshChild) {
    this.#options = options
    this.#child = child
    this.localHost = options.forward.localHost
    this.localPort = options.forward.localPort
    this.bindHost = options.forward.bindHost ?? options.forward.localHost
  }

  /**
   * Start one child for one forward.
   *
   * Nothing is retried here: `ExitOnForwardFailure=yes` makes any occupied local
   * port exit the whole child, and only the caller knows which ports were named
   * explicitly (and must therefore stay put). Re-planning belongs there.
   */
  static async start(options: PortForwardOptions): Promise<PortForwardTunnel> {
    const invocation = resolveCommand(options.sshBinary)
    const child = SshChild.spawn(invocation, forwardArgs(options), {
      onExit: options.onExit,
      failure: {
        spawnFailed: error => new LocalError('port/forward-failed', `port forward failed to spawn: ${String(error)}`, { cause: error }),
        exitedBeforeReady: exit => {
          // Mark the one refusal the caller can retry, and only that one: it
          // releases the port it probed long before `ssh` binds it, so losing the
          // gap is ordinary and re-picking the local port is a real fix. Every
          // other failure keeps its unmarked shape, so nothing silently retries a
          // problem another port cannot solve.
          const stderr = exit.stderr.split('\n')[0] ?? ''
          const localPort = options.forward.localPort
          return new LocalError('port/forward-failed', [
            `port forward exited before it was ready (code ${String(exit.code)}, signal ${String(exit.signal)})`,
            stderr === '' ? '' : `: ${stderr}`,
          ].join(''), {
            ui: { key: 'error.portForwardFailed' },
            ...isLocalBindRefusal(exit.stderr)
              ? { details: { localPort, localPortInUse: true } }
              : {},
          })
        },
      },
    })
    const tunnel = new PortForwardTunnel(options, child)
    try {
      await tunnel.#awaitReady()
      return tunnel
    } catch (error) {
      await tunnel.stop()
      throw error instanceof LocalError
        ? error
        : new LocalError('port/forward-failed', `could not establish port forward to ${options.target.canonical}`, {
          cause: error,
          retryable: true,
          ui: { key: 'error.portForwardFailed' },
        })
    }
  }

  /** Child process id. */
  get pid(): number | undefined {
    return this.#child.pid
  }

  /** Captured stderr tail. */
  get stderr(): string {
    return this.#child.stderr
  }

  /** Stop the child; idempotent. */
  async stop(): Promise<void> {
    await this.#child.stop()
  }

  async #awaitReady(): Promise<void> {
    const exited = this.#child.failure()
    await Promise.race([
      SshChild.awaitLoopbackPort(this.bindHost, this.localPort, this.#options.connectTimeoutMs),
      exited,
    ])
    // A forward is only useful if ssh is still alive after the bind.
    if (this.#child.exited) {
      throw new LocalError('port/forward-failed', `port forward exited immediately: ${this.stderr.split('\n')[0] ?? 'unknown error'}`, {
        ui: { key: 'error.portForwardFailed' },
      })
    }
  }
}
