/**
 * One SSH local-forward tunnel to a remote agent.
 *
 * The tunnel binds a dedicated IPv4 loopback address and forwards to the remote
 * agent's loopback port. It never exposes a public interface and never starts a
 * shell on the remote side (`-N`). The dedicated address is what keeps the
 * remote Web UI out of the browser's shared `127.0.0.1` cookie jar.
 *
 * @module dsh-waypoint/ssh/tunnel
 */

import { createServer } from 'node:net'
import { LocalError } from '../errors.ts'
import { SshChild } from './child-process.ts'
import { resolveCommand } from './command.ts'
import { allocateLoopbackEndpoint, isIpv4LoopbackLiteral } from './loopback.ts'
import { baseSshArgs } from './probe.ts'
import type { ParsedSshTarget } from './target.ts'

/** Tunnel options. */
export interface TunnelOptions {
  readonly sshBinary: string
  readonly target: ParsedSshTarget
  readonly remotePort: number
  readonly connectTimeoutMs: number
  readonly strictHostKeyChecking: 'yes' | 'no' | 'ask' | 'accept-new'
  /** Local IPv4 loopback address to bind; a fresh endpoint is allocated when absent. */
  readonly localHost?: string
  /** Reverse forward used by the local model credential proxy. */
  readonly reverseForward?: { readonly remotePort: number; readonly localPort: number }
  /** Called once when an unexpected exit happens. */
  readonly onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void
}

/** Build the tunnel argv (exported for tests). */
export function tunnelArgs(options: TunnelOptions, localHost: string, localPort: number): string[] {
  if (!isIpv4LoopbackLiteral(localHost)) {
    throw new LocalError('host/invalid', `local tunnel address must be an IPv4 loopback literal: ${localHost}`)
  }
  if (!Number.isInteger(options.remotePort) || options.remotePort < 1 || options.remotePort > 65_535) {
    throw new LocalError('host/invalid', `remote agent port is invalid: ${String(options.remotePort)}`)
  }
  return [
    ...baseSshArgs(options.target, {
      timeoutMs: options.connectTimeoutMs,
      strictHostKeyChecking: options.strictHostKeyChecking,
    }),
    '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-L', `${localHost}:${localPort}:127.0.0.1:${options.remotePort}`,
    ...options.reverseForward === undefined ? [] : [
      '-R', `127.0.0.1:${options.reverseForward.remotePort}:127.0.0.1:${options.reverseForward.localPort}`,
    ],
    options.target.destination,
  ]
}

/**
 * Ask the OS for one free loopback port.
 *
 * @deprecated callers publishing a service should use
 *   {@link allocateLoopbackEndpoint}; this remains for lower-level probing.
 */
export async function allocateLocalPort(host = '127.0.0.1'): Promise<number> {
  return new Promise<number>((resolve, reject) => {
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
 * Wait until a loopback port accepts a TCP connection.
 *
 * Re-exported from `child-process.ts` so this module's surface is unchanged;
 * nothing in the repository imports it.
 */
export function waitForPort(host: string, port: number, timeoutMs: number): Promise<void> {
  return SshChild.awaitLoopbackPort(host, port, timeoutMs)
}

/** A started SSH tunnel. */
export class Tunnel {
  readonly localHost: string
  /** The IPv4 loopback address `ssh` actually binds (differs from `localHost` for the `localhost` fallback). */
  readonly bindHost: string
  readonly localPort: number
  readonly localUrl: string

  readonly #options: TunnelOptions
  readonly #child: SshChild

  private constructor(options: TunnelOptions, localHost: string, boundHost: string, localPort: number, child: SshChild) {
    this.#options = options
    this.localHost = localHost
    this.bindHost = boundHost
    this.localPort = localPort
    this.localUrl = `http://${localHost}:${localPort}`
    this.#child = child
  }

  /** Start a tunnel, retrying port allocation if the first bind races. */
  static async start(options: TunnelOptions, attempts = 3): Promise<Tunnel> {
    let lastError: unknown
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const endpoint = options.localHost === undefined
        ? await allocateLoopbackEndpoint()
        : {
          host: options.localHost,
          bindHost: options.localHost,
          port: await allocateLocalPort(options.localHost),
        }
      const invocation = resolveCommand(options.sshBinary)
      const child = SshChild.spawn(invocation, tunnelArgs(options, endpoint.bindHost, endpoint.port), {
        onExit: options.onExit,
        failure: {
          spawnFailed: error => new LocalError('ssh/tunnel-failed', `SSH tunnel failed to spawn: ${String(error)}`, { cause: error }),
          exitedBeforeReady: exit => new LocalError('ssh/tunnel-failed', [
            `SSH tunnel exited before it was ready (code ${String(exit.code)}, signal ${String(exit.signal)})`,
            exit.stderr === '' ? '' : `: ${exit.stderr.split('\n')[0]}`,
          ].join('')),
        },
      })
      const tunnel = new Tunnel(options, endpoint.host, endpoint.bindHost, endpoint.port, child)
      try {
        await tunnel.#awaitReady()
        return tunnel
      } catch (error) {
        lastError = error
        await tunnel.stop()
      }
    }
    throw lastError instanceof LocalError
      ? lastError
      : new LocalError('ssh/tunnel-failed', `could not establish SSH tunnel to ${options.target.canonical}`, {
        cause: lastError,
        retryable: true,
      })
  }

  /** Child process id. */
  get pid(): number | undefined {
    return this.#child.pid
  }

  /** Captured stderr tail. */
  get stderr(): string {
    return this.#child.stderr
  }

  /** Stop the tunnel; idempotent. */
  async stop(): Promise<void> {
    await this.#child.stop()
  }

  async #awaitReady(): Promise<void> {
    await Promise.race([
      waitForPort(this.bindHost, this.localPort, this.#options.connectTimeoutMs),
      this.#child.failure(),
    ])
    // A port-forward is only useful if ssh is still alive after the bind.
    if (this.#child.exited) {
      throw new LocalError('ssh/tunnel-failed', `SSH tunnel exited immediately: ${this.stderr.split('\n')[0] ?? 'unknown error'}`)
    }
  }
}
