/**
 * Minimal SSH/scp process wrapper for the installer.
 *
 * The installer is not a long-lived service; it needs one validated
 * destination, bounded commands, and streaming output. Runtime host control
 * lives in dsh-waypoint's more complete SSH layer.
 *
 * @module @dsh-waypoint/installer/ssh
 */

import { spawn } from 'node:child_process'
import { installerErrorForExit } from './errors.ts'

/** One validated destination. */
export interface ParsedTarget {
  readonly raw: string
  readonly destination: string
  readonly port: number | null
  readonly canonical: string
}

/** Target parsing failure. */
export class SshTargetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SshTargetError'
  }
}

/**
 * Whether one captured stream is also echoed to local stderr.
 *
 * Extracted so the rule is testable without spawning anything: on Windows a
 * stub that accepts arbitrary argv cannot be built from Node alone, so a
 * process-level test would be skipped there and prove nothing. The rule itself
 * is where the credential leak lived — remote stdout carries the agent state
 * file, whose `token` grants the whole remote write surface — so it is the part
 * worth pinning.
 *
 * @param stream which remote stream produced the chunk.
 * @param options the call's SSH options.
 * @returns true when `--verbose` is on and this stream may be echoed.
 */
export function shouldEcho(
  stream: 'stdout' | 'stderr',
  options: { readonly verbose: boolean; readonly echoStdout?: boolean | undefined },
): boolean {
  if (!options.verbose) return false
  // stderr is diagnostics, never a payload; stdout may carry a secret.
  return stream === 'stderr' || options.echoStdout !== false
}

/** Validate an SSH destination without invoking a shell. */
export function parseTarget(raw: string): ParsedTarget {
  const input = raw.trim()
  if (input === '') throw new SshTargetError('SSH target must not be empty')
  if (/[\s\u0000-\u001f]/u.test(input)) throw new SshTargetError('SSH target must not contain whitespace')
  if (input.startsWith('-')) throw new SshTargetError('SSH target must not start with "-"')

  let user: string | null = null
  let hostAndPort = input
  if (input.startsWith('ssh://')) {
    let url: URL
    try {
      url = new URL(input)
    } catch (error) {
      throw new SshTargetError(`invalid ssh URL: ${input}`)
    }
    if (url.protocol !== 'ssh:') throw new SshTargetError(`unsupported scheme: ${url.protocol}`)
    if (url.pathname !== '' && url.pathname !== '/') throw new SshTargetError('ssh URL must not contain a path')
    user = url.username === '' ? null : decodeURIComponent(url.username)
    const port = url.port === '' ? null : Number(url.port)
    return validate(input, user, url.hostname, port)
  }

  const at = input.indexOf('@')
  if (at >= 0) {
    user = input.slice(0, at)
    hostAndPort = input.slice(at + 1)
  }
  let host = hostAndPort
  let port: number | null = null
  const colon = hostAndPort.lastIndexOf(':')
  if (colon >= 0) {
    const portText = hostAndPort.slice(colon + 1)
    if (!/^\d{1,5}$/u.test(portText)) throw new SshTargetError(`invalid SSH port: ${portText}`)
    host = hostAndPort.slice(0, colon)
    port = Number(portText)
  }
  return validate(input, user, host, port)
}

function validate(raw: string, user: string | null, host: string, port: number | null): ParsedTarget {
  if (user !== null && !/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/u.test(user)) {
    throw new SshTargetError(`invalid SSH user: ${JSON.stringify(user)}`)
  }
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,252}[A-Za-z0-9])?$/u.test(host)) {
    throw new SshTargetError(`unsupported SSH host: ${JSON.stringify(host)}`)
  }
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
    throw new SshTargetError(`invalid SSH port: ${String(port)}`)
  }
  const destination = user === null ? host : `${user}@${host}`
  return {
    raw,
    destination,
    port,
    canonical: port === null ? destination : `${destination}:${port}`,
  }
}

/** Options shared by every remote command. */
export interface SshOptions {
  readonly binary: string
  readonly strictHostKeyChecking: 'yes' | 'no' | 'ask' | 'accept-new'
  readonly timeoutMs: number
  readonly verbose: boolean
  /**
   * Echo the remote stdout to stderr while `verbose` is on. Defaults to true.
   *
   * A command whose output carries a secret must turn this off: `discoverState`
   * reads the agent state file, whose `token` grants the remote agent's full
   * write surface, so echoing it would print a live credential into the
   * terminal, `journald`, and any CI log capturing stderr.
   */
  readonly echoStdout?: boolean
  /** Optional streaming callback for the bootstrap script; never used as UI text directly. */
  readonly onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void
}

/** Options shared by every upload. */
export interface ScpOptions {
  /** scp binary; defaults to the sibling of {@link SshOptions.binary}. */
  readonly binary: string
  readonly strictHostKeyChecking: 'yes' | 'no' | 'ask' | 'accept-new'
  readonly verbose: boolean
  readonly timeoutMs?: number
}

/** Result of a remote command. */
export interface RemoteResult {
  readonly stdout: string
  readonly stderr: string
  readonly code: number
}

/**
 * Build the common ssh argv.
 *
 * This is the one copy of the option list. The plugin's tunnel, port forwards and
 * discovery start from it through `baseSshArgs`, and it has to live on this side:
 * the plugin may depend on the installer, never the reverse, so the other
 * direction would be a package-level cycle.
 *
 * The timeout stays a caller parameter rather than a constant here, because
 * rounding it to whole seconds is a policy each caller sets for its own command.
 *
 * @param target - the validated destination whose port goes on the argv.
 * @param options - connect timeout and host-key policy.
 */
export function sshBaseArgs(
  target: ParsedTarget,
  options: { readonly timeoutMs: number; readonly strictHostKeyChecking: 'yes' | 'no' | 'ask' | 'accept-new' },
): string[] {
  return [
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${Math.max(1, Math.ceil(options.timeoutMs / 1_000))}`,
    '-o', `StrictHostKeyChecking=${options.strictHostKeyChecking}`,
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    ...target.port === null ? [] : ['-p', String(target.port)],
  ]
}

/** Build the ssh argv for a command that carries the installer's own options. */
export function sshArgs(target: ParsedTarget, options: SshOptions): string[] {
  return sshBaseArgs(target, options)
}

/** Build the common scp argv. */
export function scpArgs(target: ParsedTarget, options: ScpOptions, local: string, remote: string): string[] {
  return [
    '-o', `StrictHostKeyChecking=${options.strictHostKeyChecking}`,
    ...target.port === null ? [] : ['-P', String(target.port)],
    local,
    `${target.destination}:${remote}`,
  ]
}

/** Upload one local file to a remote path. */
export function uploadFile(
  local: string,
  remote: string,
  target: ParsedTarget,
  options: ScpOptions,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(options.binary, scpArgs(target, options, local, remote), {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    const stderr: Buffer[] = []
    child.stderr.on('data', (chunk: Buffer) => {
      stderr.push(chunk)
      if (options.verbose) process.stderr.write(chunk)
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`scp timed out after ${String(options.timeoutMs ?? 120_000)}ms`))
    }, options.timeoutMs ?? 120_000)
    timer.unref?.()
    child.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', code => {
      clearTimeout(timer)
      if (code === 0) {
        resolve()
        return
      }
      const detail = Buffer.concat(stderr).toString('utf8').trim().split(/\r?\n/u).pop() ?? ''
      reject(new Error(`scp failed with ${String(code ?? 1)}${detail === '' ? '' : `: ${detail}`}`))
    })
  })
}

/** Run one command through the remote shell and collect bounded output. */
export function runRemote(
  target: ParsedTarget,
  command: string,
  options: SshOptions,
): Promise<RemoteResult> {
  return new Promise<RemoteResult>((resolve, reject) => {
    const child = spawn(options.binary, [...sshArgs(target, options), target.destination, command], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let bytes = 0
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      child.kill('SIGKILL')
      reject(new Error(`SSH command timed out after ${options.timeoutMs}ms`))
    }, options.timeoutMs)
    timer.unref?.()

    const append = (buffer: Buffer[], chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      bytes += chunk.length
      if (bytes > 4 * 1024 * 1024) {
        child.kill('SIGKILL')
        return
      }
      buffer.push(chunk)
      if (shouldEcho(stream, options)) process.stderr.write(chunk)
    }
    child.stdout.on('data', (chunk: Buffer) => append(stdout, chunk, 'stdout'))
    child.stderr.on('data', (chunk: Buffer) => append(stderr, chunk, 'stderr'))
    child.once('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const result: RemoteResult = {
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        code: code ?? (signal === null ? 1 : 137),
      }
      if (result.code === 0) resolve(result)
      else reject(Object.assign(new Error(`remote command exited with ${String(result.code)}`), { result }))
    })
  })
}

/**
 * The last non-empty line a remote script has printed so far.
 *
 * A bootstrap that hangs leaves the Settings card on the last progress line it
 * printed, and that line is the only evidence of *where* it hung. Relaying it
 * turns "timed out after 600000ms" into something a reader can act on. Trimmed
 * and bounded because it ends up inside an error message.
 *
 * @param chunks - stdout and stderr chunks collected from the remote script.
 * @returns the last non-empty line, or an empty string when nothing arrived.
 */
export function lastOutputLine(chunks: readonly Buffer[]): string {
  const text = Buffer.concat([...chunks]).toString('utf8')
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  return (lines[lines.length - 1] ?? '').slice(0, 300)
}

/** Pipe a bootstrap script to a remote `bash -s`. */
export function runRemoteScript(
  target: ParsedTarget,
  script: string,
  options: SshOptions,
): Promise<RemoteResult> {
  return new Promise<RemoteResult>((resolve, reject) => {
    const child = spawn(options.binary, [...sshArgs(target, options), target.destination, 'bash -s'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let bytes = 0
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      child.kill('SIGKILL')
      const last = lastOutputLine([...stdout, ...stderr])
      reject(new Error(
        `remote bootstrap timed out after ${String(options.timeoutMs)}ms${last === '' ? '' : ` (last output: ${last})`}`,
      ))
    }, options.timeoutMs)
    timer.unref?.()

    const append = (target: Buffer[], stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      bytes += chunk.length
      if (bytes > 4 * 1024 * 1024) {
        child.kill('SIGKILL')
        return
      }
      target.push(chunk)
      if (options.verbose) process.stderr.write(chunk)
      try {
        options.onOutput?.(stream, chunk.toString('utf8'))
      } catch {
        // Progress reporting must never break the installer.
      }
    }
    child.stdout.on('data', (chunk: Buffer) => append(stdout, 'stdout', chunk))
    child.stderr.on('data', (chunk: Buffer) => append(stderr, 'stderr', chunk))
    child.stdin.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.once('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const result: RemoteResult = {
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        code: code ?? (signal === null ? 1 : 137),
      }
      if (result.code === 0) {
        resolve(result)
        return
      }
      const tail = result.stderr
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(line => line !== '')
        .slice(-2)
        .join(' | ')
        .slice(0, 500)
      // A code `BOOTSTRAP_EXIT_CODES` describes carries a known cause; anything
      // else keeps the raw code so an unexpected shell failure is still visible.
      // The range is not written here on purpose: this comment said 21-26 long
      // after the table had grown to 30, and a reader who trusted it would have
      // looked for the cause of `exit 29` in the wrong place.
      const known = installerErrorForExit(result.code, tail === '' ? undefined : tail)
      if (known !== undefined) {
        reject(Object.assign(known, { result }))
        return
      }
      const message = `remote bootstrap exited with ${String(result.code)}${tail === '' ? '' : `: ${tail}`}`
      reject(Object.assign(new Error(message), { result }))
    })
    child.stdin.end(script)
  })
}
