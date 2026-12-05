/**
 * One SSH local-forward tunnel to a remote agent.
 *
 * The tunnel binds `127.0.0.1` only and forwards to the remote agent's
 * loopback port. It never exposes a public interface and never starts a
 * shell on the remote side (`-N`).
 *
 * @module dsh-waypoint/ssh/tunnel
 */

import { createServer } from 'node:net'
import { LocalError } from '../errors.ts'
import { SshChild } from './child-process.ts'
import { resolveCommand } from './command.ts'
import { baseSshArgs } from './probe.ts'
import type { ParsedSshTarget } from './target.ts'

/** Tunnel options. */
export interface TunnelOptions {
  readonly sshBinary: string
  readonly target: ParsedSshTarget
  readonly remotePort: number
  readonly connectTimeoutMs: number
  readonly strictHostKeyChecking: 'yes' | 'no' | 'ask' | 'accept-new'
  /** Reverse forward used by the local model credential proxy. */
  readonly reverseForward?: { readonly remotePort: number; readonly localPort: number }
  /** Called once when an unexpected exit happens. */
  readonly onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void
}

/** Build the tunnel argv (exported for tests). */
export function tunnelArgs(options: TunnelOptions, localPort: number): string[] {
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
    '-L', `127.0.0.1:${localPort}:127.0.0.1:${options.remotePort}`,
    ...options.reverseForward === undefined ? [] : [
      '-R', `127.0.0.1:${options.reverseForward.remotePort}:127.0.0.1:${options.reverseForward.localPort}`,
    ],
    options.target.destination,
  ]
}

/** Ask the OS for one free loopback port. */
export async function allocateLocalPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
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
export function waitForPort(port: number, timeoutMs: number): Promise<void> {
  return SshChild.awaitLoopbackPort(port, timeoutMs)
}

/** A started SSH tunnel. */
export class Tunnel {
  readonly localPort: number
  readonly localUrl: string

  readonly #options: TunnelOptions
  readonly #child: SshChild

  private constructor(options: TunnelOptions, localPort: number, child: SshChild) {
    this.#options = options
    this.localPort = localPort
    this.localUrl = `http://127.0.0.1:${localPort}`
    this.#child = child
  }

  /** Start a tunnel, retrying port allocation if the first bind races. */
  static async start(options: TunnelOptions, attempts = 3): Promise<Tunnel> {
    let lastError: unknown
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const localPort = await allocateLocalPort()
      const invocation = resolveCommand(options.sshBinary)
      const child = SshChild.spawn(invocation, tunnelArgs(options, localPort), {
        onExit: options.onExit,
        failure: {
          spawnFailed: error => new LocalError('ssh/tunnel-failed', `SSH tunnel failed to spawn: ${String(error)}`, { cause: error }),
          exitedBeforeReady: exit => new LocalError('ssh/tunnel-failed', [
            `SSH tunnel exited before it was ready (code ${String(exit.code)}, signal ${String(exit.signal)})`,
            exit.stderr === '' ? '' : `: ${exit.stderr.split('\n')[0]}`,
          ].join('')),
        },
      })
      const tunnel = new Tunnel(options, localPort, child)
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
      waitForPort(this.localPort, this.#options.connectTimeoutMs),
      this.#child.failure(),
    ])
    // A port-forward is only useful if ssh is still alive after the bind.
    if (this.#child.exited) {
      throw new LocalError('ssh/tunnel-failed', `SSH tunnel exited immediately: ${this.stderr.split('\n')[0] ?? 'unknown error'}`)
    }
  }
}
