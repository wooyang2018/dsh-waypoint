/**
 * Remote PTY terminals for mirrored Sessions.
 *
 * The stock terminal controller spawns processes in the local execution
 * environment. For a mirror, this manager talks to the remote agent's PTY API
 * over the existing SSH tunnel and exposes the browser protocol the normal
 * terminal UI consumes.
 *
 * @module dsh-waypoint/remote/terminal
 */

import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { TerminalFrame, TerminalInput, TerminalShell, WebTerminalInfo } from '@deepseek-ai/dsh-api-terminal-controller'
import {
  AGENT_TERMINAL_BUFFER_BYTES,
  AGENT_TERMINAL_MAX_COLS,
  AGENT_TERMINAL_MAX_ROWS,
  type RemoteAgentClient,
} from '@dsh-waypoint/protocol'
import { LocalError } from '../errors.ts'
import type { RemoteHostsService } from '../service.ts'
import type { PathAttributionPort } from '../mirror/contracts.ts'

interface AgentTerminalRecord {
  readonly sessionId: string
  /**
   * Host whose agent owns the PTY.
   *
   * Terminal ids are namespaced by host, and this table is shared by every host,
   * so the record has to carry its owner: one host's roster read must never prune
   * another host's entries, and routing by `sessionId` alone strands a terminal
   * as soon as its Session is closed.
   */
  readonly hostId: string
  info: WebTerminalInfo
}

/** Remote agent PTYs are user-owned; rc.2's WebTerminalInfo requires the ownership fields. */
function userTerminal(info: WebTerminalInfo): WebTerminalInfo {
  return { ...info, origin: 'user', control: 'user' }
}

/** One host-side terminal manager. */
export class RemoteTerminals {
  #ctx: Context
  #hosts: RemoteHostsService
  #mirrors: PathAttributionPort
  #terminals = new Map<string, AgentTerminalRecord>()

  constructor(ctx: Context, hosts: RemoteHostsService, mirrors: PathAttributionPort) {
    this.#ctx = ctx
    this.#hosts = hosts
    this.#mirrors = mirrors
  }

  /** Whether this Session owns a mirrored workspace. */
  isMirrored(sessionId: string): boolean {
    return this.#context(sessionId) !== undefined
  }

  /** Return the remote cwd/limits for one Session. */
  environment(sessionId: string): { cwd: string; maxInputBytes: number; maxBufferedBytes: number; maxCols: number; maxRows: number; scrollback: number } {
    const context = this.#context(sessionId)
    return {
      cwd: context?.remoteRoot ?? '/',
      maxInputBytes: 64 * 1024,
      maxBufferedBytes: AGENT_TERMINAL_BUFFER_BYTES,
      maxCols: AGENT_TERMINAL_MAX_COLS,
      maxRows: AGENT_TERMINAL_MAX_ROWS,
      scrollback: 4_000,
    }
  }

  /** The remote user's login shell for one Session; bash when the host reports none. */
  shells(sessionId?: string): TerminalShell[] {
    if (!this.#allowed()) return []
    const context = sessionId === undefined ? undefined : this.#context(sessionId)
    const loginShell = context === undefined ? undefined : this.#hosts.hostInfoFor(context.hostId)?.loginShell
    const path = loginShell !== undefined && loginShell.trim() !== '' ? loginShell.trim() : '/bin/bash'
    return [{ path, name: basename(path), args: [] }]
  }

  /** Terminals retained for one Session. */
  async list(sessionId: string): Promise<WebTerminalInfo[]> {
    if (!this.#allowed()) return []
    const context = this.#context(sessionId)
    if (context === undefined) return []
    const live = await this.#client(context.hostId).listTerminals()
    const liveIds = new Set(live.map(info => info.id))
    // `listTerminals` answers one host's whole roster, so only that host's
    // records may be judged by it. Pruning every key is what emptied the other
    // hosts' lists the moment this one polled, and the reload loop below only
    // refreshes survivors, so nothing ever put them back.
    for (const [id, record] of this.#terminals) {
      if (record.hostId === context.hostId && !liveIds.has(id)) this.#terminals.delete(id)
    }
    for (const info of live) {
      const tracked = this.#terminals.get(info.id)
      if (tracked !== undefined) this.#terminals.set(info.id, { ...tracked, info: userTerminal(info as unknown as WebTerminalInfo) })
    }
    return [...this.#terminals.values()]
      .filter(item => item.sessionId === sessionId)
      .map(item => item.info)
  }

  /** Allocate a PTY through the agent API. */
  async create(sessionId: string, request: { id?: string; shellPath?: string; cols?: number; rows?: number }): Promise<WebTerminalInfo> {
    this.#assertAllowed()
    const context = this.#context(sessionId)
    if (context === undefined) throw new LocalError('agent/unavailable', 'terminal is only available for mirrored sessions')
    const id = request.id ?? randomUUID()
    const existing = this.#terminals.get(id)
    if (existing !== undefined) {
      // A caller-supplied id is unique only within one host's agent, so an id
      // already tracked for a different host is a collision rather than a repeat
      // `create`; returning that record would hand back another machine's PTY.
      if (existing.hostId !== context.hostId) {
        throw new LocalError('request/invalid', `terminal ${id} already exists on another host`, {
          retryable: false,
        })
      }
      // A finished shell is not a terminal: the agent keeps one for a refresh, so
      // this record may outlive the process it names. Asking again replaces the
      // record below, while a running one stays a repeat.
      if (existing.info.state === 'running') return existing.info
    }
    const info = userTerminal(await this.#client(context.hostId).createTerminal({
      id,
      cwd: context.remoteRoot,
      title: `Remote · ${context.remoteRoot.split('/').at(-1) ?? context.remoteRoot}`,
      ...request.shellPath === undefined ? {} : { shellPath: request.shellPath },
      cols: request.cols ?? 80,
      rows: request.rows ?? 24,
    }) as unknown as WebTerminalInfo)
    this.#terminals.set(id, { sessionId, hostId: context.hostId, info })
    return info
  }

  /** Feed input/resize into one remote PTY. */
  async input(id: string, input: TerminalInput): Promise<void> {
    this.#assertAllowed()
    const record = this.#terminals.get(id)
    if (record === undefined) throw new LocalError('agent/unavailable', `terminal ${id} is unavailable`)
    await this.#client(record.hostId).terminalInput(id, input.type === 'write'
      ? { type: 'write', data: input.data }
      : { type: 'resize', cols: input.cols, rows: input.rows })
  }

  /** Rename a retained terminal. */
  async rename(id: string, title: string): Promise<void> {
    this.#assertAllowed()
    const record = this.#terminals.get(id)
    if (record === undefined) return
    await this.#client(record.hostId).renameTerminal(id, title)
    this.#terminals.set(id, { ...record, info: { ...record.info, title } })
  }

  /** Close one terminal. */
  async close(id: string): Promise<void> {
    const record = this.#terminals.get(id)
    if (record === undefined) return
    this.#terminals.delete(id)
    await this.#hosts.agentFor(record.hostId).closeTerminal(id).catch(() => {})
  }

  /** Stream frames for one attachment. */
  async *attach(id: string, signal: AbortSignal): AsyncGenerator<TerminalFrame> {
    this.#assertAllowed()
    const record = this.#terminals.get(id)
    if (record === undefined) throw new LocalError('agent/unavailable', `terminal ${id} is unavailable`)
    for await (const frame of this.#client(record.hostId).attachTerminal(id, signal)) {
      // The agent's `info.reason` (`closed` / `idle`) rides inside `info`
      // untouched. `WebTerminalInfo` has no such field, and a property it does
      // not declare is carried rather than rejected.
      yield frame as unknown as TerminalFrame
    }
  }

  /** Dispose every remote process. */
  async dispose(): Promise<void> {
    await Promise.allSettled([...this.#terminals].map(async ([id, terminal]) => {
      await this.#hosts.agentFor(terminal.hostId).closeTerminal(id)
    }))
    this.#terminals.clear()
  }

  /** Whether the local security policy still allows remote terminals. */
  #allowed(): boolean {
    return this.#hosts.securityState?.().effective.allowRemoteTerminal !== false
  }

  /** Refuse terminal operations with the policy's own error, not the platform's. */
  #assertAllowed(): void {
    if (this.#allowed()) return
    throw new LocalError(
      'terminal/disabled',
      'remote terminals are disabled by security settings',
      { retryable: false, ui: { key: 'error.remoteTerminalDisabled' } },
    )
  }

  #client(hostId: string): RemoteAgentClient {
    if (!this.#hosts.supportsAgent(hostId, 'terminal')) {
      // Two causes, and they need different sentences. An agent older than the
      // terminal contract is the reinstall case. But the same capability is also
      // withheld by a *current* agent whose host has no prebuilt
      // `@lydell/node-pty` for its platform — there the reinstall advice is a
      // dead end, so the refusal names the platform instead. `hostInfo` is what
      // tells them apart: a host that answers `host.info` is at least as new as
      // this client, so a missing `terminal` on it is the PTY's absence.
      const knowsCapabilities = this.#hosts.supportsAgent(hostId, 'host.info')
      if (knowsCapabilities) {
        throw new LocalError(
          'agent/unavailable',
          `the remote host ${hostId} has no prebuilt node-pty for its platform, so it serves no terminal; `
            + 'install a build for that OS/arch or use a shell there directly',
          { retryable: false, ui: { key: 'error.remoteTerminalUnavailable' } },
        )
      }
      throw new LocalError(
        'agent/unavailable',
        'remote agent does not advertise terminal; reinstall it',
        { retryable: false, ui: { key: 'error.agentOutdated' } },
      )
    }
    return this.#hosts.agentFor(hostId)
  }

  #context(sessionId: string): { hostId: string; remoteRoot: string; anchor: string } | undefined {
    const sessions = this.#ctx.get('sessions')
    const session = sessions?.get(sessionId as never)
    const cwd = session?.header.cwd
    if (cwd === undefined) return undefined
    return this.#mirrors.remoteFileContext(cwd)
  }
}
