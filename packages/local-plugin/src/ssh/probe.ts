/**
 * SSH discovery of the remote agent's private state file.
 *
 * This is the only command the local plugin runs before a tunnel exists. It
 * is fixed, bounded, and never interpolates user input into shell syntax.
 *
 * @module dsh-waypoint/ssh/probe
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { sshBaseArgs } from '@dsh-waypoint/installer'
import {
  isAgentDiscoveryState,
  isAgentLive,
  isAgentReachable,
  type AgentDiscoveryState,
} from '@dsh-waypoint/protocol'
import { LocalError } from '../errors.ts'
import { resolveCommand } from './command.ts'
import type { ParsedSshTarget } from './target.ts'

const execFileAsync = promisify(execFile)

/** Probe options. */
export interface AgentProbeOptions {
  readonly sshBinary: string
  readonly timeoutMs: number
  readonly strictHostKeyChecking: 'yes' | 'no' | 'ask' | 'accept-new'
  readonly remoteStateFile: string
}

/** Successful discovery. */
export interface DiscoveryResult {
  readonly state: AgentDiscoveryState
  readonly latencyMs: number
}

/** Shell-quote one literal for the fixed remote command. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

/** Build the fixed `cat` command for a remote state path. */
export function discoveryCommand(remoteStateFile: string): string {
  const path = remoteStateFile.trim()
  if (path === '') throw new LocalError('host/invalid', 'remote state file must not be empty')
  if (/[\u0000-\u001f]/u.test(path)) {
    throw new LocalError('host/invalid', 'remote state file must not contain control characters')
  }
  if (path === '~') return 'cat -- "$HOME" 2>/dev/null || true'
  if (path.startsWith('~/')) {
    const rest = path.slice(2)
    // Inside double quotes only these characters need escaping. The path comes
    // from plugin config, but quote it correctly instead of trusting that.
    return `cat -- "$HOME/${rest.replace(/([\\"$`])/gu, '\\$1')}" 2>/dev/null || true`
  }
  return `cat -- ${shellQuote(path)} 2>/dev/null || true`
}

/**
 * The same read, plus the one fact the file cannot state about itself.
 *
 * A process killed by a signal gets no turn to rewrite `agent.json`, so the file
 * keeps a port and a pid that are both gone. `isAgentLive` can only check the
 * document's shape, so a caller that trusted it spent a reconnect budget dialing
 * a dead port — measured on a real host, where SIGKILLing `dsh web` left
 * `port: 40023, pid: 749387` and no process at all.
 *
 * The liveness test runs **on the host**, because that is where the pid lives:
 * `kill -0` succeeds for an owned process and fails for a pid that is gone. The
 * answer is emitted as a separate `ALIVE=` line so the state document itself stays
 * byte-for-byte what the agent wrote.
 *
 * @param remoteStateFile - the state path from plugin config.
 * @returns a script that prints `ALIVE=0|1` and then the document, or nothing.
 */
export function discoveryWithLivenessCommand(remoteStateFile: string): string {
  const read = discoveryCommand(remoteStateFile)
  // `python3` is not guaranteed on every host, so the liveness line is best-effort
  // shell: `sed` pulls the pid out of the document this command already read.
  return [
    'DOC="$(' + read + ')"',
    'if [ -z "$DOC" ]; then exit 0; fi',
    'PID=$(printf "%s" "$DOC" | sed -n \'s/.*"pid": *\\([0-9][0-9]*\\).*/\\1/p\' | head -1)',
    'if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then echo "ALIVE=1"; else echo "ALIVE=0"; fi',
    'printf "%s" "$DOC"',
  ].join('\n')
}

/**
 * SSH argv shared by discovery and tunnel startup.
 *
 * Forwarded from `@dsh-waypoint/installer` rather than repeated here: the two
 * copies were identical, and the one that drifted would have been the one whose
 * host-key or keepalive option silently stopped matching the installer's.
 */
export function baseSshArgs(target: ParsedSshTarget, options: {
  timeoutMs: number
  strictHostKeyChecking: 'yes' | 'no' | 'ask' | 'accept-new'
}): string[] {
  return sshBaseArgs(target, options)
}

/**
 * Discover one host's running agent.
 *
 * The four ways this fails are four different problems with four different
 * remedies, and the code each one throws is what lets a caller tell them apart.
 * They used to share `agent/unavailable`, which the connect path reads as "this
 * host was never provisioned here" and answers by reinstalling — so a graceful
 * `systemctl restart` (which leaves `port: null` and a `stoppedAt` behind) ran a
 * full `npm install` against a host whose only problem was that nothing was
 * listening. See {@link LocalErrorCode}.
 */
export async function discoverAgent(
  target: ParsedSshTarget,
  options: AgentProbeOptions,
): Promise<DiscoveryResult> {
  const started = Date.now()
  // The liveness line is the host's own answer, not an inference from the file:
  // a signalled process leaves a document that still names a port and a pid.
  const command = discoveryWithLivenessCommand(options.remoteStateFile)
  let stdout: string
  let stderr: string
  try {
    const invocation = resolveCommand(options.sshBinary)
    const result = await execFileAsync(
      invocation.command,
      [...invocation.prefixArgs, ...baseSshArgs(target, options), target.destination, command],
      {
        timeout: options.timeoutMs,
        maxBuffer: 256 * 1024,
        encoding: 'utf8',
        windowsHide: true,
      },
    )
    stdout = result.stdout
    stderr = result.stderr
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean; signal?: string }
    const detail = (failure.stderr ?? '').trim().split('\n')[0] ?? ''
    const message = failure.killed === true
      ? `SSH discovery timed out after ${options.timeoutMs}ms`
      : detail !== ''
        ? `SSH discovery failed: ${detail}`
        : `SSH discovery failed: ${failure.message}`
    throw new LocalError('ssh/probe-failed', message, {
      details: { host: target.canonical, ...failure.code === undefined ? {} : { code: failure.code } },
      cause: error,
    })
  }

  // The script prints `ALIVE=0|1` and then the document. Splitting here keeps the
  // JSON parseable and gives the liveness answer a name of its own instead of
  // smuggling it into the state file's shape.
  const aliveLine = /^ALIVE=([01])$/mu.exec(stdout)
  const pidAlive = aliveLine?.[1] === '1'
  const document = stdout.split('\n').filter(line => !line.startsWith('ALIVE=')).join('\n')

  if (document.trim() === '') {
    const hint = stderr.trim() === '' ? '' : ` (${stderr.trim().split('\n')[0]})`
    throw new LocalError(
      'agent/unavailable',
      `remote agent state file was not found at ${options.remoteStateFile}; install dsh-waypoint-agent and start the remote DSH web host${hint}`,
      { details: { host: target.canonical, remoteStateFile: options.remoteStateFile } },
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(document)
  } catch (error) {
    // A torn read of a file another process is rewriting lands here. Nothing is
    // missing from the host, so this must not invite a reinstall.
    throw new LocalError('agent/state-unreadable', 'remote agent state file is not valid JSON', {
      details: { host: target.canonical, remoteStateFile: options.remoteStateFile },
      cause: error,
    })
  }
  if (!isAgentDiscoveryState(parsed)) {
    throw new LocalError('agent/state-unreadable', 'remote agent state file has an unexpected shape', {
      details: { host: target.canonical, remoteStateFile: options.remoteStateFile },
    })
  }
  // Two independent facts, and both must hold. `isAgentLive` reads the document;
  // `pidAlive` is the host saying the process it names still exists. A signalled
  // process leaves the first true and the second false — the case that used to
  // spend a whole reconnect budget dialing a port nobody listens on.
  if (!isAgentReachable(parsed, pidAlive)) {
    throw new LocalError(
      'agent/stopped',
      isAgentLive(parsed)
        ? 'remote agent state file names a process that is no longer running; start `dsh web` on the remote host'
        : 'remote agent is installed but its DSH web listener is not running; start `dsh web` on the remote host',
      {
        details: {
          host: target.canonical,
          remoteStateFile: options.remoteStateFile,
          pid: parsed.pid,
          pidAlive,
          ...parsed.stoppedAt === undefined ? {} : { stoppedAt: parsed.stoppedAt },
        },
      },
    )
  }
  return { state: parsed, latencyMs: Date.now() - started }
}
