/**
 * One collected child-process runner shared by every local command the installer spawns.
 *
 * `ssh` commands, script uploads, the agent tarball transfer and the Node.js
 * probe/install scripts all need the same lifecycle: bounded execution, an
 * output cap, captured streams and a single settlement. Keeping that here means
 * a timeout or a broken pipe cannot be handled correctly in one call site and
 * forgotten in another.
 *
 * @module @dsh-waypoint/installer/process
 */

import { spawn } from 'node:child_process'
import type { Readable } from 'node:stream'

/** Largest combined stdout+stderr kept before the child is killed. */
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024

/** Options for {@link runLocalProcess}. */
export interface LocalProcessOptions {
  /** Text or a readable stream piped to the child's stdin. */
  readonly input?: string | Readable
  readonly timeoutMs: number
  /** Override the combined output cap; defaults to 4 MiB. */
  readonly maxBytes?: number
  /** Called for each raw chunk after it is buffered, for optional echo or streaming. */
  readonly onOutput?: (stream: 'stdout' | 'stderr', chunk: Buffer) => void
  /** Error built when the child exceeds the timeout; receives the last non-empty output line. */
  readonly timeoutError: (lastOutput: string) => Error
  /** Called once the child settles, before the promise is resolved or rejected. */
  readonly onSettled?: () => void
}

/** Raw result of a finished child, whether or not it exited zero. */
export interface LocalProcessResult {
  readonly stdout: Buffer
  readonly stderr: Buffer
  readonly code: number
}

/** The last non-empty output line seen so far, trimmed and bounded. */
export function lastOutputLine(chunks: readonly Buffer[]): string {
  const text = Buffer.concat([...chunks]).toString('utf8')
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  return (lines[lines.length - 1] ?? '').slice(0, 300)
}

/**
 * Run a local executable to completion with bounded time and output.
 *
 * Resolves for any normal exit (including non-zero) so callers can map the exit
 * status to their own error type with the full result attached. Rejects only
 * when the process could not run, timed out, or overflowed its output cap.
 *
 * @param binary - executable to spawn without a shell.
 * @param args - argv passed verbatim.
 * @param options - input, timeout and streaming hooks.
 * @returns captured output and the exit code.
 */
export function runLocalProcess(
  binary: string,
  args: readonly string[],
  options: LocalProcessOptions,
): Promise<LocalProcessResult> {
  return new Promise<LocalProcessResult>((resolve, reject) => {
    const child = spawn(binary, [...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    let bytes = 0
    let settled = false
    let timer: NodeJS.Timeout | undefined

    const finish = (action: () => void): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      options.onSettled?.()
      action()
    }

    timer = setTimeout(() => {
      if (settled) return
      child.kill('SIGKILL')
      const last = lastOutputLine([...stdout, ...stderr])
      finish(() => reject(options.timeoutError(last)))
    }, options.timeoutMs)
    timer.unref?.()

    const append = (buffer: Buffer[], stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      bytes += chunk.length
      if (bytes > maxBytes) {
        child.kill('SIGKILL')
        return
      }
      buffer.push(chunk)
      try {
        options.onOutput?.(stream, chunk)
      } catch {
        // Reporting progress must never break the command it reports on.
      }
    }
    child.stdout.on('data', (chunk: Buffer) => append(stdout, 'stdout', chunk))
    child.stderr.on('data', (chunk: Buffer) => append(stderr, 'stderr', chunk))

    // EOF on our own stdin (EPIPE) happens whenever the remote side exits before
    // consuming all input; the exit status carries the diagnosis, so that error is
    // ignored and every other stdin error settles the run.
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE' && !settled) return
      finish(() => reject(error))
    })

    child.once('error', (error: Error) => {
      finish(() => reject(error))
    })

    child.once('exit', (code, signal) => {
      finish(() => {
        resolve({
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
          code: code ?? (signal === null ? 1 : 137),
        })
      })
    })

    const input = options.input
    if (input === undefined) {
      child.stdin.end()
    } else if (typeof input === 'string') {
      child.stdin.end(input)
    } else {
      input.once('error', (error: Error) => {
        child.kill('SIGKILL')
        finish(() => reject(error))
      })
      input.pipe(child.stdin)
    }
  })
}
