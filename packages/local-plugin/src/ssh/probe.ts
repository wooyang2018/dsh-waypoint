/**
 * SSH discovery of the remote agent's private state file.
 *
 * This is the only command the local plugin runs before a tunnel exists. It
 * is fixed, bounded, and never interpolates user input into shell syntax.
 *
 * The state file names the last process that bound a listener. Liveness is a
 * host-side fact — pid existence, command name, and whether the recorded port
 * accepts a connection — so the probe reports those beside the document and the
 * result distinguishes `live`, `not-running`, `unreadable` and `absent` instead
 * of inferring health from the document's shape.
 *
 * @module dsh-waypoint/ssh/probe
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { sshBaseArgs } from '@dsh-waypoint/installer'
import {
  isAgentDiscoveryState,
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
  readonly strictHostKeyChecking: 'yes' | 'no' | 'accept-new'
  readonly remoteStateFile: string
}

/** Why a valid state record does not describe a serving listener. */
export type NotRunningReason = 'pid-dead' | 'command-mismatch' | 'port-closed'

/** The recorded process is alive and its port answers (or could not be checked). */
export interface DiscoveryLive {
  readonly kind: 'live'
  readonly state: AgentDiscoveryState
  readonly latencyMs: number
}

/** A valid state record whose process or port is not serving. */
export interface DiscoveryNotRunning {
  readonly kind: 'not-running'
  readonly state: AgentDiscoveryState
  readonly latencyMs: number
  readonly reason: NotRunningReason
}

/** A state file that exists but is not a valid version-2 discovery document. */
export interface DiscoveryUnreadable {
  readonly kind: 'unreadable'
  readonly latencyMs: number
  readonly reason: string
}

/** No state file (or an empty one): this host has no record of an installed agent. */
export interface DiscoveryAbsent {
  readonly kind: 'absent'
  readonly latencyMs: number
}

/** What one discovery probe observed on the host. */
export type DiscoveryResult =
  | DiscoveryLive
  | DiscoveryNotRunning
  | DiscoveryUnreadable
  | DiscoveryAbsent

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
 * The read plus the facts only the host can answer.
 *
 * A signalled or exited process leaves a document naming a port and a pid that
 * are both gone. The probe therefore runs on the host: `kill -0` answers whether
 * the pid exists, `ps -p <pid> -o comm=` names what it is (empty when `ps` is
 * unavailable), and a one-second bash `/dev/tcp` attempt answers whether the
 * recorded port accepts a connection (`unknown` when bash or `timeout` is not
 * available). The document itself is printed last, byte-for-byte.
 *
 * @param remoteStateFile - the state path from plugin config.
 * @returns a script printing `ALIVE=`, `COMM=`, `PORT_OPEN=` and the document.
 */
export function discoveryProbeCommand(remoteStateFile: string): string {
  const read = discoveryCommand(remoteStateFile)
  return [
    'DOC="$(' + read + ')"',
    'if [ -z "$DOC" ]; then exit 0; fi',
    'PID=$(printf "%s" "$DOC" | sed -n \'s/.*"pid": *\\([0-9][0-9]*\\).*/\\1/p\' | head -1)',
    'PORT=$(printf "%s" "$DOC" | sed -n \'s/.*"port": *\\([0-9][0-9]*\\).*/\\1/p\' | head -1)',
    'if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then echo "ALIVE=1"; else echo "ALIVE=0"; fi',
    'COMM=""',
    'if [ -n "$PID" ]; then COMM=$(ps -p "$PID" -o comm= 2>/dev/null | head -1 | tr -d "\\r"); fi',
    'echo "COMM=$COMM"',
    'PORT_STATE=unknown',
    'if [ -n "$PORT" ] && command -v bash >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1; then',
    '  if timeout 1 bash -c "exec 3<>/dev/tcp/127.0.0.1/$PORT" 2>/dev/null; then PORT_STATE=1; else PORT_STATE=0; fi',
    'fi',
    'echo "PORT_OPEN=$PORT_STATE"',
    'printf "%s" "$DOC"',
  ].join('\n')
}

/**
 * Whether a reported command name looks like the node/dsh process that hosts
 * the agent. `undefined` means the host could not name the process.
 */
export function agentCommandKind(command: string): boolean | undefined {
  const trimmed = command.trim()
  if (trimmed === '') return undefined
  return /(^|\/)(node|dsh)(?:-MainThread)?(?:\s|$)|dsh-waypoint/u.test(trimmed)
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
  strictHostKeyChecking: 'yes' | 'no' | 'accept-new'
}): string[] {
  return sshBaseArgs(target, options)
}

/**
 * Discover one host's agent state and its host-side liveness facts.
 *
 * Only a failure to run SSH at all throws (`ssh/probe-failed`). Everything the
 * document and the host probe say comes back as one of four results; callers
 * apply the recovery policy, never a guess based on the document's shape.
 */
export async function discoverAgent(
  target: ParsedSshTarget,
  options: AgentProbeOptions,
): Promise<DiscoveryResult> {
  const started = Date.now()
  const command = discoveryProbeCommand(options.remoteStateFile)
  let stdout: string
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

  const latencyMs = Date.now() - started
  return interpretDiscoveryOutput(stdout, latencyMs)
}

/**
 * Turn one probe's stdout into a discovery result. Pure apart from the latency
 * the caller measured, so the classification can be tested without SSH.
 */
export function interpretDiscoveryOutput(stdout: string, latencyMs: number): DiscoveryResult {
  const aliveLine = /^ALIVE=([01])$/mu.exec(stdout)
  const pidAlive = aliveLine?.[1] === '1'
  const commLine = /^COMM=(.*)$/mu.exec(stdout)
  const commandName = commLine?.[1] ?? ''
  const portLine = /^PORT_OPEN=(0|1|unknown)$/mu.exec(stdout)
  const portOpen = portLine?.[1] ?? 'unknown'
  const document = stdout
    .split('\n')
    .filter(line => !/^(?:ALIVE|COMM|PORT_OPEN)=/u.test(line))
    .join('\n')
  if (document.trim() === '') {
    return { kind: 'absent', latencyMs }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(document)
  } catch {
    return {
      kind: 'unreadable',
      latencyMs,
      reason: 'remote agent state file is not valid JSON',
    }
  }
  if (!isAgentDiscoveryState(parsed)) {
    return {
      kind: 'unreadable',
      latencyMs,
      reason: 'remote agent state file has an unexpected shape',
    }
  }

  const looksLikeAgent = agentCommandKind(commandName)
  if (!pidAlive) {
    return { kind: 'not-running', state: parsed, latencyMs, reason: 'pid-dead' }
  }
  if (looksLikeAgent === false) {
    return { kind: 'not-running', state: parsed, latencyMs, reason: 'command-mismatch' }
  }
  if (portOpen === '0') {
    return { kind: 'not-running', state: parsed, latencyMs, reason: 'port-closed' }
  }
  return { kind: 'live', state: parsed, latencyMs }
}
