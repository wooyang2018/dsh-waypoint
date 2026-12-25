/**
 * Minimal SSH process wrapper for the installer.
 *
 * Every remote operation the installer performs travels over the configured
 * `ssh` binary: commands, uploaded package files and the bootstrap script itself
 * written to `bash -s`. There is no second transfer binary or protocol probe.
 *
 * @module @dsh-waypoint/installer/ssh
 */

import { createReadStream } from 'node:fs'
import { installerErrorForExit } from './errors.ts'
import { lastOutputLine, runLocalProcess } from './process.ts'
import { shellLiteral } from './shell.ts'

export { lastOutputLine }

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
 * Remote stdout may carry the agent state file, whose `token` grants the whole
 * remote write surface, so callers reading a secret turn stdout echo off.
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
    } catch {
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
   * write surface.
   */
  readonly echoStdout?: boolean
  /** Streaming callback for assembled output lines; never used as UI text directly. */
  readonly onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void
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
 * discovery start from it through `sshBaseArgs`, and it has to live on this side:
 * the plugin may depend on the installer, never the reverse.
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

/** Build the remote command that replaces one file atomically through stdin. */
export function uploadCommand(remote: string): string {
  const temp = `${remote}.tmp`
  return `cat > ${shellLiteral(temp)} && mv -f ${shellLiteral(temp)} ${shellLiteral(remote)}`
}

/**
 * Upload one local file to a remote path over the configured ssh binary.
 *
 * Bytes go to a sibling temp file and are renamed only after a complete
 * transfer, so the durable path a profile lockfile names is never truncated by
 * an interrupted upload.
 *
 * @param local - local file to read.
 * @param remote - absolute remote path.
 * @param target - validated destination.
 * @param options - ssh binary, host-key policy, timeout and echo.
 */
export async function uploadFile(
  local: string,
  remote: string,
  target: ParsedTarget,
  options: SshOptions,
): Promise<void> {
  const source = createReadStream(local)
  let failed: Error | undefined
  try {
    const result = await runLocalProcess(
      options.binary,
      [...sshBaseArgs(target, options), target.destination, uploadCommand(remote)],
      {
        input: source,
        timeoutMs: options.timeoutMs,
        onOutput: (stream, chunk) => {
          if (stream === 'stderr' && options.verbose) process.stderr.write(chunk)
        },
        timeoutError: last => new Error(`upload timed out after ${String(options.timeoutMs)}ms${last === '' ? '' : `: ${last}`}`),
      },
    )
    if (result.code === 0) return
    const detail = result.stderr.toString('utf8').trim().split(/\r?\n/u).pop() ?? ''
    failed = new Error(`upload failed with ${String(result.code)}${detail === '' ? '' : `: ${detail}`}`)
  } catch (error) {
    failed = error instanceof Error ? error : new Error(String(error))
  } finally {
    source.destroy()
  }
  throw failed
}

/** Run one command through the remote shell and collect bounded output. */
export async function runRemote(
  target: ParsedTarget,
  command: string,
  options: SshOptions,
): Promise<RemoteResult> {
  const result = await runLocalProcess(options.binary, [...sshBaseArgs(target, options), target.destination, command], {
    timeoutMs: options.timeoutMs,
    onOutput: (stream, chunk) => {
      if (shouldEcho(stream, options)) process.stderr.write(chunk)
    },
    timeoutError: () => new Error(`SSH command timed out after ${String(options.timeoutMs)}ms`),
  })
  const captured: RemoteResult = {
    stdout: result.stdout.toString('utf8'),
    stderr: result.stderr.toString('utf8'),
    code: result.code,
  }
  if (result.code === 0) return captured
  throw Object.assign(new Error(`remote command exited with ${String(result.code)}`), { result: captured })
}

/** Pipe a bootstrap script or remote script to `bash -s`. */
export async function runRemoteScript(
  target: ParsedTarget,
  script: string,
  options: SshOptions,
): Promise<RemoteResult> {
  const raw = await runLocalProcess(options.binary, [...sshBaseArgs(target, options), target.destination, 'bash -s'], {
    input: script,
    timeoutMs: options.timeoutMs,
    onOutput: (stream, chunk) => {
      if (options.verbose) process.stderr.write(chunk)
      try {
        options.onOutput?.(stream, chunk.toString('utf8'))
      } catch {
        // Progress reporting must never break the installer.
      }
    },
    timeoutError: last => new Error(
      `remote bootstrap timed out after ${String(options.timeoutMs)}ms${last === '' ? '' : ` (last output: ${last})`}`,
    ),
  })
  const result: RemoteResult = {
    stdout: raw.stdout.toString('utf8'),
    stderr: raw.stderr.toString('utf8'),
    code: raw.code,
  }
  if (result.code === 0) return result
  const tail = result.stderr
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line !== '')
    .slice(-2)
    .join(' | ')
    .slice(0, 500)
  const known = installerErrorForExit(result.code, tail === '' ? undefined : tail)
  if (known !== undefined) {
    throw Object.assign(known, { result })
  }
  const message = `remote bootstrap exited with ${String(result.code)}${tail === '' ? '' : `: ${tail}`}`
  throw Object.assign(new Error(message), { result })
}
