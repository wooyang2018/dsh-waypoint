/**
 * One owned `ssh` child process, and the loopback probe its tunnels wait on.
 *
 * The agent tunnel and the port-forward child are the same thing underneath: a
 * long-lived `ssh -N` whose stderr explains a failure, which has to be stopped in
 * two steps, and which is only useful once the local port it was asked to bind
 * accepts a connection. Two copies of that meant the stderr window, the
 * SIGTERM/SIGKILL escalation and the port probe had to be fixed twice, and only
 * one copy ever got a fix.
 *
 * What stays with each caller is what actually differs: the argv, how many ports
 * are involved, how a pre-ready exit is worded, and whether a bind race is retried.
 *
 * @module dsh-waypoint/ssh/child-process
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { connect } from 'node:net'
import type { CommandInvocation } from './command.ts'

/** Bytes of stderr kept for diagnostics. */
const STDERR_WINDOW_BYTES = 8 * 1024

/** How long a stop waits for SIGTERM before escalating, and then for SIGKILL. */
const TERM_GRACE_MS = 2_000
const KILL_GRACE_MS = 1_000

/** How often the ready check re-probes the port. */
const PORT_PROBE_INTERVAL_MS = 80

/** What one exit reports to the owner. */
export interface SshChildExit {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stderr: string
}

/**
 * How a child that dies before it is ready is described to its owner.
 *
 * A tunnel speaks in `ssh/tunnel-failed`, a port forward in `port/forward-failed`
 * with its own `ui` key, so the wording and the code stay with the caller; this
 * object is only the hook that keeps one race.
 */
export interface SshChildFailure {
  /** Describe a spawn failure. */
  spawnFailed(error: unknown): Error
  /** Describe an exit before readiness, with the stderr captured so far. */
  exitedBeforeReady(exit: SshChildExit): Error
}

/** Options for {@link SshChild.spawn}. */
export interface SshChildOptions {
  /** Called once when the process exits without `stop()` having been called. */
  readonly onExit?: (info: SshChildExit) => void
  readonly failure: SshChildFailure
}

/** One started `ssh` child. */
export class SshChild {
  readonly #child: ChildProcess
  readonly #failure: SshChildFailure
  readonly #stderr: Buffer[] = []
  #stderrBytes = 0
  #stopping = false
  #exited = false

  private constructor(child: ChildProcess, options: SshChildOptions) {
    this.#child = child
    this.#failure = options.failure
    child.stderr?.on('data', (chunk: Buffer) => {
      this.#stderr.push(chunk)
      this.#stderrBytes += chunk.length
      while (this.#stderrBytes > STDERR_WINDOW_BYTES && this.#stderr.length > 1) {
        const removed = this.#stderr.shift()
        this.#stderrBytes -= removed?.length ?? 0
      }
    })
    child.once('exit', (code, signal) => {
      this.#exited = true
      if (this.#stopping) return
      options.onExit?.({ code, signal, stderr: this.stderr })
    })
  }

  /** Spawn one child and start collecting its stderr. */
  static spawn(invocation: CommandInvocation, args: readonly string[], options: SshChildOptions): SshChild {
    const child = spawn(invocation.command, [...invocation.prefixArgs, ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    return new SshChild(child, options)
  }

  /**
   * Wait until a loopback port accepts a TCP connection.
   *
   * Polls the listener rather than reading the child's output: `ssh -N` prints
   * nothing on a successful bind, so a refused-connection-then-accepted is the
   * only evidence there is that the forward is up.
   *
   * @param host - the local loopback address the child should have bound.
   * @param port - the local loopback port the child should have bound.
   * @param timeoutMs - how long to keep probing before giving up.
   */
  static async awaitLoopbackPort(host: string, port: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (await tryConnect(host, port)) return
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${host}:${String(port)}`)
      await new Promise(resolve => setTimeout(resolve, PORT_PROBE_INTERVAL_MS))
    }
  }

  /** Child process id. */
  get pid(): number | undefined {
    return this.#child.pid
  }

  /** Captured stderr tail. */
  get stderr(): string {
    return Buffer.concat(this.#stderr).toString('utf8').trim()
  }

  /** Whether the process has exited already. */
  get exited(): boolean {
    return this.#exited
  }

  /**
   * Rejects when the process fails before it is ready.
   *
   * Raced against the port wait, so a child that died immediately is reported with
   * its own stderr instead of as a full-length timeout. Once the port answers, the
   * race abandons this promise; a later rejection is handled by the race itself,
   * which is why no caller has to keep a handler on it.
   */
  failure(): Promise<never> {
    return new Promise<never>((_, reject) => {
      this.#child.once('error', error => {
        reject(this.#failure.spawnFailed(error))
      })
      this.#child.once('exit', (code, signal) => {
        if (this.#stopping) return
        reject(this.#failure.exitedBeforeReady({ code, signal, stderr: this.stderr }))
      })
    })
  }

  /**
   * Stop the child; idempotent.
   *
   * SIGTERM first so `ssh` can close its forward, then SIGKILL once the grace
   * period expires: a child that ignores the first signal would otherwise outlive
   * the Host that started it.
   */
  async stop(): Promise<void> {
    if (this.#stopping) return
    this.#stopping = true
    if (this.#exited) return
    // Windows does not have SIGTERM. Node maps `kill('SIGTERM')` to
    // `TerminateProcess`, which fails outright for a process this library did not
    // create in a signal-capable way — and a failed kill is reported as `false`,
    // not thrown, so the escalation below never runs and the `ssh -N` child
    // survives its host. Those leftovers then hold their remote forwards open;
    // measured on this checkout, fifteen tunnels accumulated across two days of
    // acceptance runs, each one still holding a port on the far side.
    //
    // `taskkill /T /F` is the same tool `drivers/host.mjs` uses to stop the
    // Electron launcher for the same reason. `/T` also takes the children ssh
    // may have started.
    if (process.platform === 'win32' && this.#child.pid !== undefined) {
      try {
        execFileSync('taskkill', ['/pid', String(this.#child.pid), '/T', '/F'], { stdio: 'ignore' })
      } catch {
        // Already gone, or not ours any more; the wait below settles it either way.
      }
      await waitForExit(this.#child, TERM_GRACE_MS)
      return
    }
    this.#child.kill('SIGTERM')
    const exited = await waitForExit(this.#child, TERM_GRACE_MS)
    if (!exited) {
      this.#child.kill('SIGKILL')
      await waitForExit(this.#child, KILL_GRACE_MS)
    }
  }
}

function tryConnect(host: string, port: number): Promise<boolean> {
  return new Promise<boolean>(resolvePromise => {
    const socket = connect({ host, port })
    const finish = (value: boolean): void => {
      socket.removeAllListeners()
      socket.destroy()
      resolvePromise(value)
    }
    socket.once('connect', () => { finish(true) })
    socket.once('error', () => { finish(false) })
    socket.setTimeout(500, () => { finish(false) })
  })
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>(resolvePromise => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolvePromise(true)
      return
    }
    const timer = setTimeout(() => resolvePromise(false), timeoutMs)
    timer.unref?.()
    child.once('exit', () => {
      clearTimeout(timer)
      resolvePromise(true)
    })
  })
}
