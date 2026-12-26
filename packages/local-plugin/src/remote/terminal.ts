/**
 * Thin router/proxy for terminal requests on mirrored Sessions.
 *
 * The native DSH terminal controller on the remote Host owns every PTY, screen
 * buffer, acknowledgement, quota and retention timer. This module only maps a
 * local Session to `{ hostId, remoteSessionId }` through `mirrorFor`, forwards
 * each operation to that host's agent, and keeps a short-lived environment cache
 * (the stock `environment()` method is synchronous) plus the persistent set of
 * terminals this plugin created, so the security switch can close them even
 * after the local Host restarts.
 *
 * @module dsh-waypoint/remote/terminal
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {
  TerminalEnvironment,
  TerminalFrame,
  TerminalHandBackOutcome,
  TerminalInput,
  TerminalScreenPage,
  TerminalScreenRequest,
  TerminalShell,
  WebTerminalInfo,
} from '@deepseek-ai/dsh-api-terminal-controller'
import {
  NATIVE_TERMINAL_DEFAULT_LIMITS,
  type RemoteAgentClient,
  type RemoteTerminalEnvironment,
  type RemoteTerminalInput,
  type RemoteTerminalInputWindow,
  type RemoteTerminalRetentionFrame,
  type RemoteTerminalScreenRequest,
} from '@dsh-waypoint/protocol'
import { LocalError } from '../errors.ts'
import type { RemoteHostsService } from '../service.ts'
import type { PathAttributionPort, SessionRoutingPort } from '../mirror/contracts.ts'
import { OwnedTerminalStore, ownedTerminalKey, type OwnedTerminal } from './owned-terminals.ts'

/** Native limits cached per host; the cwd inside an environment entry is per Session. */
type NativeLimits = Pick<RemoteTerminalEnvironment, 'maxInputBytes' | 'maxBufferedBytes' | 'maxCols' | 'maxRows' | 'scrollback'>

interface WorkingDirectoryLike {
  get(session: Agent['session']): string
}

interface CachedEnvironment {
  readonly environment: RemoteTerminalEnvironment
  readonly at: number
}

/** The slice of `SessionRoutingPort` + path attribution this router needs. */
export type TerminalMirrors = PathAttributionPort & Pick<SessionRoutingPort, 'mirrorFor'>

/** One host's side of the terminal bridge. */
export class RemoteTerminals {
  readonly #ctx: Context
  readonly #hosts: RemoteHostsService
  readonly #mirrors: TerminalMirrors
  /** Environment answers observed from the native controller, per local Session. */
  readonly #environments = new Map<string, CachedEnvironment>()
  /** Native limits per host, shared by all of its Sessions. */
  readonly #knownLimits = new Map<string, NativeLimits>()
  /** Environment refreshes already in flight, per local Session. */
  readonly #refreshing = new Set<string>()
  /** Native terminals this plugin created, persisted so the security switch survives a local restart. */
  readonly #owned = new Map<string, OwnedTerminal>()
  readonly #ownedStore: OwnedTerminalStore
  /** Active proxy streams/holds this process opened, aborted by closeOwned/dispose. */
  readonly #active = new Set<AbortController>()

  constructor(ctx: Context, hosts: RemoteHostsService, mirrors: TerminalMirrors, stateDir: string) {
    this.#ctx = ctx
    this.#hosts = hosts
    this.#mirrors = mirrors
    this.#ownedStore = new OwnedTerminalStore(stateDir, message => {
      this.#ctx.logger.warn('dsh-waypoint: %s', message)
    })
  }

  /** Load persisted ownership and reconcile a policy that starts disabled. */
  async start(): Promise<void> {
    await this.#ensureOwnedLoaded()
    if (!this.#allowed()) await this.closeOwned()
  }

  /** Whether this Session is a mirrored one (a draft mirror still counts). */
  isMirrored(localSessionId: string): boolean {
    return this.#mirrors.mirrorFor(localSessionId) !== undefined
  }

  /**
   * The stock `environment()` is synchronous and the native controller lives on
   * the other side of an SSH tunnel. Return a cached native answer when one is
   * available, otherwise synthesize from the Session's projected working
   * directory and the host's last known native limits (DSH defaults before the
   * first observation), and refresh from the native controller in the background.
   */
  environment(agent: Agent, _signal?: AbortSignal): TerminalEnvironment {
    const localSessionId = String(agent.id)
    const mirror = this.#mirror(localSessionId)
    const cached = this.#environments.get(localSessionId)
    const headerCwd = agent.session.header.cwd
    const context = typeof headerCwd === 'string' ? this.#mirrors.remoteFileContext(headerCwd) : undefined
    const remoteRoot = context?.remoteRoot ?? cached?.environment.cwd ?? '/'
    const workingDirectory = this.#ctx.get('workingDirectory') as unknown as WorkingDirectoryLike | undefined
    let projection: string | undefined
    try {
      projection = workingDirectory?.get(agent.session)
    } catch {
      projection = undefined
    }
    const projectedRemote = typeof projection === 'string' && projection !== ''
      && this.#mirrors.remoteFileContext(projection) === undefined
      ? projection
      : undefined
    const cwd = projectedRemote ?? cached?.environment.cwd ?? remoteRoot
    const limits = cached?.environment === undefined
      ? this.#limitsFor(mirror.hostId)
      : pickLimits(cached.environment)
    void this.#refreshEnvironment(localSessionId, mirror)
    return { cwd, ...limits }
  }

  /** Discover shells through the native controller on the owning host. */
  async shells(localSessionId: string): Promise<TerminalShell[]> {
    if (!this.#allowed()) return []
    const mirror = this.#route(localSessionId)
    const remote = await this.#remote(mirror, client => client.terminalShells(mirror.remoteSessionId))
    return remote as unknown as TerminalShell[]
  }

  /** List the native terminal roster of one mirrored Session. */
  async list(localSessionId: string): Promise<WebTerminalInfo[]> {
    if (!this.#allowed()) return []
    const mirror = this.#route(localSessionId)
    const remote = await this.#remote(mirror, client => client.listTerminals(mirror.remoteSessionId))
    return remote as unknown as WebTerminalInfo[]
  }

  /** Stream the native roster of one mirrored Session. */
  async *watch(localSessionId: string, signal: AbortSignal): AsyncGenerator<WebTerminalInfo[]> {
    if (!this.#allowed()) return
    const mirror = this.#route(localSessionId)
    const client = this.#client(mirror.hostId)
    const control = new AbortController()
    this.#active.add(control)
    const combined = AbortSignal.any([signal, control.signal])
    try {
      try {
        for await (const roster of client.watchTerminals(mirror.remoteSessionId, combined)) {
          yield roster as unknown as WebTerminalInfo[]
        }
      } catch (error) {
        if (combined.aborted) return
        throw translateError(error)
      }
    } finally {
      this.#active.delete(control)
    }
  }

  /** Allocate one native terminal in the Session's owning host. */
  async create(localSessionId: string, request: { readonly id?: unknown; readonly cols?: number; readonly rows?: number; readonly shellPath?: string }): Promise<WebTerminalInfo> {
    this.#assertAllowed()
    const mirror = this.#route(localSessionId)
    const id = String(request.id ?? '')
    if (!/^[\w-]{1,128}$/u.test(id)) {
      throw new LocalError('request/invalid', `terminal ${JSON.stringify(id)} is not a valid terminal id`, { retryable: false })
    }
    if (request.cols === undefined || request.rows === undefined) {
      throw new LocalError('request/invalid', 'terminal dimensions are required', { retryable: false })
    }
    const created = await this.#remote(mirror, client => client.createTerminal(mirror.remoteSessionId, {
      id,
      cols: request.cols as number,
      rows: request.rows as number,
      ...request.shellPath === undefined ? {} : { shellPath: request.shellPath },
    }))
    await this.#ensureOwnedLoaded()
    this.#recordOwned({ hostId: mirror.hostId, remoteSessionId: mirror.remoteSessionId, terminalId: id })
    return created as unknown as WebTerminalInfo
  }

  /** Forward one ordered batch of browser commands and sequence numbers. */
  async input(
    localSessionId: string,
    id: string,
    attachmentId: string,
    commands: readonly TerminalInput[],
  ): Promise<void> {
    this.#assertAllowed()
    const mirror = this.#route(localSessionId)
    await this.#remote(mirror, client => client.terminalInput(
      mirror.remoteSessionId,
      id,
      attachmentId,
      commands as unknown as readonly RemoteTerminalInput[],
    ))
  }

  /** Rename a native terminal on its owning host. */
  async rename(localSessionId: string, id: string, title: string): Promise<void> {
    const mirror = this.#route(localSessionId)
    await this.#remote(mirror, client => client.renameTerminal(mirror.remoteSessionId, id, title))
  }

  /** Close a native terminal on its owning host. */
  async close(localSessionId: string, id: string): Promise<void> {
    const mirror = this.#route(localSessionId)
    await this.#remote(mirror, client => client.closeTerminal(mirror.remoteSessionId, id))
    await this.#ensureOwnedLoaded()
    this.#forgetOwned({ hostId: mirror.hostId, remoteSessionId: mirror.remoteSessionId, terminalId: id })
  }

  /** Hold a native terminal for one window until the signal is cancelled. */
  async *retain(localSessionId: string, id: string, signal: AbortSignal): AsyncGenerator<RemoteTerminalRetentionFrame> {
    if (!this.#allowed()) return
    const mirror = this.#route(localSessionId)
    const client = this.#client(mirror.hostId)
    const control = new AbortController()
    this.#active.add(control)
    const combined = AbortSignal.any([signal, control.signal])
    try {
      try {
        for await (const frame of client.retainTerminal(mirror.remoteSessionId, id, combined)) {
          yield frame
        }
      } catch (error) {
        if (combined.aborted) return
        throw translateError(error)
      }
    } finally {
      this.#active.delete(control)
    }
  }

  /** Stream one native attachment, preserving native frames (ack included). */
  async *attach(
    localSessionId: string,
    id: string,
    attachmentId: string,
    signal: AbortSignal,
    window?: RemoteTerminalInputWindow,
  ): AsyncGenerator<TerminalFrame> {
    this.#assertAllowed()
    const mirror = this.#route(localSessionId)
    const client = this.#client(mirror.hostId)
    const control = new AbortController()
    this.#active.add(control)
    const combined = AbortSignal.any([signal, control.signal])
    try {
      try {
        for await (const frame of client.attachTerminal(mirror.remoteSessionId, id, attachmentId, combined, window)) {
          yield frame as unknown as TerminalFrame
        }
      } catch (error) {
        if (combined.aborted) return
        throw translateError(error)
      }
    } finally {
      this.#active.delete(control)
    }
  }

  /** Render a terminal screen page through the remote native controller. */
  async readScreen(localSessionId: string, id: string, request: TerminalScreenRequest): Promise<TerminalScreenPage> {
    this.#assertAllowed()
    const mirror = this.#route(localSessionId)
    const page = await this.#remote(mirror, client => client.readTerminalScreen(
      mirror.remoteSessionId,
      id,
      request as unknown as RemoteTerminalScreenRequest,
    ))
    return page as unknown as TerminalScreenPage
  }

  /** Observe shell activity through the remote native controller. */
  async inspectActivity(localSessionId: string, id: string): Promise<'idle' | 'busy' | 'unknown'> {
    this.#assertAllowed()
    const mirror = this.#route(localSessionId)
    return await this.#remote(mirror, client => client.terminalActivity(mirror.remoteSessionId, id))
  }

  /** Return input control of an Agent terminal to its Agent. */
  async handBack(localSessionId: string, id: string, confirmed: boolean): Promise<TerminalHandBackOutcome> {
    this.#assertAllowed()
    const mirror = this.#route(localSessionId)
    return await this.#remote(mirror, client => client.terminalHandBack(mirror.remoteSessionId, id, confirmed))
  }

  /**
   * Security switch turned off: abort every proxy stream and close only the
   * native terminals this plugin created (including those recorded before a
   * local Host restart). Terminals opened by the remote DSH itself (including
   * its Agent) are not ours to kill. Entries that already disappeared are
   * forgotten; entries whose host is unreachable stay recorded for a later retry.
   */
  async closeOwned(): Promise<void> {
    await this.#ensureOwnedLoaded()
    this.abortActive()
    for (const entry of [...this.#owned.values()]) {
      try {
        await this.#hosts.agentFor(entry.hostId).closeTerminal(entry.remoteSessionId, entry.terminalId)
        this.#forgetOwned(entry)
      } catch (error) {
        if (errorCode(error) === 'terminal/unavailable') {
          this.#forgetOwned(entry)
          continue
        }
        this.#ctx.logger.warn(
          'dsh-waypoint: could not close owned remote terminal %s on host %s: %s',
          entry.terminalId,
          entry.hostId,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    await this.#ownedStore.flush()
  }

  /** Plugin unload: drop proxy streams and caches; persisted ownership and native terminals remain. */
  async dispose(): Promise<void> {
    this.abortActive()
    this.#environments.clear()
    this.#knownLimits.clear()
    this.#refreshing.clear()
    await this.#ownedStore.flush()
  }

  async #ensureOwnedLoaded(): Promise<void> {
    await this.#ownedStore.load()
    for (const entry of this.#ownedStore.entries()) {
      const key = ownedTerminalKey(entry)
      if (!this.#owned.has(key)) this.#owned.set(key, entry)
    }
  }

  #recordOwned(entry: OwnedTerminal): void {
    this.#owned.set(ownedTerminalKey(entry), entry)
    this.#ownedStore.record(entry)
  }

  #forgetOwned(entry: OwnedTerminal): void {
    if (!this.#owned.delete(ownedTerminalKey(entry))) return
    this.#ownedStore.forget(entry)
  }

  private abortActive(): void {
    for (const control of this.#active) control.abort()
    this.#active.clear()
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

  #mirror(localSessionId: string): { hostId: string; remoteSessionId: string } {
    const mirror = this.#mirrors.mirrorFor(localSessionId)
    if (mirror === undefined) {
      throw new LocalError('agent/unavailable', `session ${localSessionId} is not a mirrored session`, { retryable: false })
    }
    return mirror
  }

  #route(localSessionId: string): { hostId: string; remoteSessionId: string } {
    const mirror = this.#mirror(localSessionId)
    if (mirror.remoteSessionId === '') {
      throw new LocalError(
        'terminal/unavailable',
        'this mirrored Session has no remote Session yet; send its first message before opening a terminal',
        { retryable: false },
      )
    }
    return mirror
  }

  #client(hostId: string): RemoteAgentClient {
    if (!this.#hosts.supportsAgent(hostId, 'terminal.native')) {
      throw new LocalError(
        'agent/unavailable',
        `remote host ${hostId} does not offer native terminals; its DSH terminal controller is unavailable`,
        { retryable: false, ui: { key: 'error.remoteTerminalUnavailable' } },
      )
    }
    return this.#hosts.agentFor(hostId)
  }

  async #remote<T>(
    mirror: { hostId: string; remoteSessionId: string },
    call: (client: RemoteAgentClient) => Promise<T>,
  ): Promise<T> {
    const client = this.#client(mirror.hostId)
    try {
      return await call(client)
    } catch (error) {
      throw translateError(error)
    }
  }

  #limitsFor(hostId: string): NativeLimits {
    return this.#knownLimits.get(hostId) ?? NATIVE_TERMINAL_DEFAULT_LIMITS
  }

  /** Refresh one Session's native environment in the background. */
  async #refreshEnvironment(localSessionId: string, mirror: { hostId: string; remoteSessionId: string }): Promise<void> {
    if (mirror.remoteSessionId === '' || this.#refreshing.has(localSessionId)) return
    this.#refreshing.add(localSessionId)
    try {
      const client = this.#client(mirror.hostId)
      const environment = await client.terminalEnvironment(mirror.remoteSessionId)
      this.#environments.set(localSessionId, { environment, at: Date.now() })
      this.#knownLimits.set(mirror.hostId, pickLimits(environment))
    } catch (error) {
      this.#ctx.logger.debug('dsh-waypoint: terminal environment refresh failed: %s', String(error))
    } finally {
      this.#refreshing.delete(localSessionId)
    }
  }
}

function pickLimits(environment: NativeLimits): NativeLimits {
  return {
    maxInputBytes: environment.maxInputBytes,
    maxBufferedBytes: environment.maxBufferedBytes,
    maxCols: environment.maxCols,
    maxRows: environment.maxRows,
    scrollback: environment.scrollback,
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
}

/**
 * Make a remote terminal failure speak DSH's own vocabulary for the two codes
 * the gateway maps specially; anything else is passed through unchanged.
 */
function translateError(error: unknown): unknown {
  if (error instanceof LocalError) return error
  const code = errorCode(error)
  const message = error instanceof Error ? error.message : String(error)
  if (code === 'terminal/unavailable') {
    return new LocalError('terminal/unavailable', message, { retryable: false, cause: error })
  }
  if (code === 'terminal/limit-reached') {
    const raw = typeof error === 'object' && error !== null ? (error as { details?: unknown }).details : undefined
    const limit = typeof raw === 'object' && raw !== null ? (raw as { limit?: unknown }).limit : undefined
    return new LocalError('terminal/limit-reached', message, {
      retryable: false,
      cause: error,
      ...typeof limit === 'number' ? { details: { limit } } : {},
    })
  }
  return error
}
