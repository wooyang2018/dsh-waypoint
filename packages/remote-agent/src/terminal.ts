/**
 * Native terminal bridge for mirror clients.
 *
 * The PTYs live in this remote DSH Host's own terminal controller. This module
 * does not allocate processes or keep output history: it forwards requests
 * through the carrier-independent Typert Gateway (`invoke` for unary methods,
 * `stream` for roster/retain/attach) and calls the controller directly for the
 * public methods that are not Remote-exported (`readScreen`, `inspectActivity`,
 * `handBack`). `ack`, `inputWindow`, screen snapshots, writer ownership,
 * quotas and retention therefore stay native.
 *
 * Each mirrored attachment has one native attachment: the local Host assigns
 * the attachment id, sends ordered native command batches to it, and frames
 * (including acknowledgements and refusals) return on the same id's stream.
 *
 * @module dsh-waypoint-agent/terminal
 */
import { accessSync, constants, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import {
  RemoteProtocolError,
  type RemoteTerminalActivity,
  type RemoteTerminalEnvironment,
  type RemoteTerminalFrame,
  type RemoteTerminalHandBackOutcome,
  type RemoteTerminalInfo,
  type RemoteTerminalInput,
  type RemoteTerminalInputWindow,
  type RemoteTerminalRetentionFrame,
  type RemoteTerminalScreenPage,
  type RemoteTerminalScreenRequest,
  type RemoteTerminalShell,
} from '@dsh-waypoint/protocol'

/** The owner peer a trusted in-process caller speaks for. */
interface PeerScope {
  readonly signal: AbortSignal
  readonly principal: { readonly kind: string }
}

interface InvokeRemoteRequestLike {
  readonly namespace: string
  readonly method: string
  readonly args: Readonly<Record<string, unknown>>
  readonly uplink?: AsyncIterable<unknown>
  readonly uplinkWindow?: RemoteTerminalInputWindow | undefined
  readonly peer: PeerScope
  readonly signal?: AbortSignal
}

interface TypertGatewayLike {
  invoke(request: InvokeRemoteRequestLike): Promise<unknown>
  stream(request: InvokeRemoteRequestLike): Promise<AsyncIterable<unknown>>
}

interface ConnectionLike {
  readonly browserPeer: PeerScope | undefined
}

interface NativeTerminalControllerLike {
  readScreen(agent: unknown, id: string, request: RemoteTerminalScreenRequest): Promise<RemoteTerminalScreenPage>
  inspectActivity(agent: unknown, id: string): Promise<RemoteTerminalActivity>
  handBack(agent: unknown, id: string, confirmed: boolean): Promise<RemoteTerminalHandBackOutcome>
}

interface BridgeServices {
  readonly gateway: TypertGatewayLike
  readonly controller: NativeTerminalControllerLike
  readonly peer: PeerScope
}

interface AttachmentRecord {
  readonly sessionId: string
  readonly terminalId: string
  readonly queue: TerminalInputQueue
  readonly control: AbortController
}

/** Maximum commands one attachment may hold before its native uplink consumes them. */
const MAX_ATTACHMENT_QUEUE_COMMANDS = 256
/** Maximum encoded command bytes one attachment may hold. */
const MAX_ATTACHMENT_QUEUE_BYTES = 1024 * 1024
/** Native Gateway's per-stream inbox default; used only when a caller sends no window. */
const DEFAULT_UPLINK_WINDOW: RemoteTerminalInputWindow = { maxBytes: 256 * 1024, frameOverheadBytes: 64 }

/**
 * Resolve the remote user's login shell for host identity/diagnostics.
 * Prefer the passwd entry, then $SHELL; accept only an executable absolute path.
 * @param env - process environment; `SHELL` is the second candidate.
 * @param loginShell - passwd shell; defaults to the running account's entry.
 * @param executable - executable check, injectable for tests.
 * @returns the login shell, or `/bin/bash` when no candidate is executable.
 */
export function resolveLoginShell(
  env: NodeJS.ProcessEnv = process.env,
  loginShell: string | undefined = passwdLoginShell(),
  executable: (path: string) => boolean = isExecutableFile,
): string {
  for (const candidate of [loginShell, env.SHELL]) {
    const path = candidate?.trim()
    if (path === undefined || path === '' || !path.startsWith('/')) continue
    if (executable(path)) return path
  }
  return '/bin/bash'
}

function passwdLoginShell(): string | undefined {
  try {
    return userInfo().shell ?? undefined
  } catch {
    return undefined
  }
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Bounded ordered command queue consumed by one native attachment's uplink. */
class TerminalInputQueue implements AsyncIterable<RemoteTerminalInput> {
  readonly #items: { value: RemoteTerminalInput; size: number }[] = []
  readonly #waiters: ((result: IteratorResult<RemoteTerminalInput>) => void)[] = []
  #bytes = 0
  #closed = false

  get closed(): boolean { return this.#closed }

  /** Enqueue a validated batch atomically; false when capacity or lifetime refuses it. */
  tryPush(commands: readonly RemoteTerminalInput[]): boolean {
    if (this.#closed || commands.length === 0) return false
    const encoded = commands.map(command => ({ value: command, size: Buffer.byteLength(JSON.stringify(command), 'utf8') }))
    const total = encoded.reduce((sum, item) => sum + item.size, 0)
    if (this.#items.length + encoded.length > MAX_ATTACHMENT_QUEUE_COMMANDS
      || this.#bytes + total > MAX_ATTACHMENT_QUEUE_BYTES) return false
    for (const item of encoded) {
      const waiter = this.#waiters.shift()
      if (waiter !== undefined) {
        waiter({ value: item.value, done: false })
      } else {
        this.#items.push(item)
        this.#bytes += item.size
      }
    }
    return true
  }

  next(): Promise<IteratorResult<RemoteTerminalInput>> {
    const item = this.#items.shift()
    if (item !== undefined) {
      this.#bytes -= item.size
      return Promise.resolve({ value: item.value, done: false })
    }
    if (this.#closed) return Promise.resolve({ value: undefined, done: true })
    return new Promise(resolve => { this.#waiters.push(resolve) })
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    for (const waiter of this.#waiters.splice(0)) waiter({ value: undefined, done: true })
  }

  return(): Promise<IteratorResult<RemoteTerminalInput>> {
    this.close()
    return Promise.resolve({ value: undefined, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterator<RemoteTerminalInput> { return this }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Translate a native/gateway failure into the waypoint wire vocabulary. */
function mapNativeError(error: unknown, operation: string): RemoteProtocolError {
  if (error instanceof RemoteProtocolError) return error
  const code = errorCode(error)
  const message = errorMessage(error)
  const rawDetails = typeof error === 'object' && error !== null ? (error as { details?: unknown }).details : undefined
  const details = typeof rawDetails === 'object' && rawDetails !== null && !Array.isArray(rawDetails)
    ? rawDetails as Record<string, unknown>
    : undefined
  if (code === 'terminal/unavailable' || code === 'session/not-found' || code === 'session/not-live' || code === 'terminal/limit-reached') {
    return new RemoteProtocolError({ code, message, ...(details === undefined ? {} : { details }), cause: error })
  }
  return new RemoteProtocolError({
    code: 'terminal/error',
    message: `native terminal ${operation} failed: ${message}`,
    cause: error,
  })
}

/**
 * Proxy of this host's native terminal controller for one mirror client.
 *
 * Services are looked up at call time: the terminal controller is part of the
 * normal DSH web composition but can be absent in a custom profile, and the
 * agent must keep booting without it.
 */
export class NativeTerminalBridge {
  readonly #ctx: Context
  readonly #resolveAgent: (sessionId: string) => Promise<unknown>
  readonly #attachments = new Map<string, AttachmentRecord>()

  constructor(ctx: Context, resolveAgent: (sessionId: string) => Promise<unknown>) {
    this.#ctx = ctx
    this.#resolveAgent = resolveAgent
  }

  /** Whether the three native services this bridge needs are present. */
  available(): boolean {
    return this.#services() !== undefined
  }

  #services(): BridgeServices | undefined {
    const gateway = this.#ctx.get('typertGateway') as unknown as TypertGatewayLike | undefined
    const controller = this.#ctx.get('terminalController') as unknown as NativeTerminalControllerLike | undefined
    const connection = this.#ctx.get('connection') as unknown as ConnectionLike | undefined
    const peer = connection?.browserPeer
    if (gateway === undefined || controller === undefined || peer === undefined) return undefined
    return { gateway, controller, peer }
  }

  #requireServices(): BridgeServices {
    const services = this.#services()
    if (services === undefined) {
      throw new RemoteProtocolError({
        code: 'terminal/unavailable',
        message: 'native terminal controller is unavailable on this remote DSH host',
      })
    }
    return services
  }

  #agent(sessionId: string): Promise<unknown> {
    return this.#resolveAgent(sessionId)
  }

  async #invoke<T>(method: string, args: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<T> {
    const { gateway, peer } = this.#requireServices()
    try {
      return await gateway.invoke({ namespace: 'terminal', method, args, peer, ...(signal === undefined ? {} : { signal }) }) as T
    } catch (error) {
      throw mapNativeError(error, `terminal/${method}`)
    }
  }

  /** List one remote Session's retained terminals. */
  async list(sessionId: string): Promise<readonly RemoteTerminalInfo[]> {
    const roster = await this.#invoke<unknown>('list', { sessionId })
    return Array.isArray(roster) ? roster as RemoteTerminalInfo[] : []
  }

  /** Read the Session's current directory and native terminal limits. */
  async environment(sessionId: string): Promise<RemoteTerminalEnvironment> {
    await this.#agent(sessionId)
    return await this.#invoke<RemoteTerminalEnvironment>('environment', { agentId: sessionId })
  }

  /** Discover shells in the Session's execution environment. */
  async shells(sessionId: string): Promise<readonly RemoteTerminalShell[]> {
    await this.#agent(sessionId)
    return await this.#invoke<readonly RemoteTerminalShell[]>('shells', { agentId: sessionId })
  }

  /** Allocate one user terminal through the native controller. */
  async create(sessionId: string, request: unknown): Promise<RemoteTerminalInfo> {
    await this.#agent(sessionId)
    return await this.#invoke<RemoteTerminalInfo>('create', { agentId: sessionId, request })
  }

  /** Rename one terminal through the native controller. */
  async rename(sessionId: string, id: string, title: string): Promise<void> {
    await this.#agent(sessionId)
    await this.#invoke<void>('rename', { agentId: sessionId, id, title })
  }

  /** Close one terminal through the native controller. */
  async close(sessionId: string, id: string): Promise<void> {
    await this.#agent(sessionId)
    await this.#invoke<void>('close', { agentId: sessionId, id })
  }

  /** Stream native roster frames for one Session. */
  async *watch(sessionId: string, signal: AbortSignal): AsyncGenerator<readonly RemoteTerminalInfo[]> {
    const { gateway, peer } = this.#requireServices()
    try {
      const stream = await gateway.stream({ namespace: 'terminal', method: 'watch', args: { sessionId }, peer, signal })
      for await (const roster of stream) yield roster as readonly RemoteTerminalInfo[]
    } catch (error) {
      if (signal.aborted) return
      throw mapNativeError(error, 'terminal/watch')
    }
  }

  /** Hold one terminal through the native retention stream. */
  async *retain(sessionId: string, id: string, signal: AbortSignal): AsyncGenerator<RemoteTerminalRetentionFrame> {
    const { gateway, peer } = this.#requireServices()
    try {
      const stream = await gateway.stream({ namespace: 'terminal', method: 'retain', args: { sessionId, id }, peer, signal })
      for await (const frame of stream) yield frame as RemoteTerminalRetentionFrame
    } catch (error) {
      if (signal.aborted) return
      throw mapNativeError(error, 'terminal/retain')
    }
  }

  /** Render a screen page through the native controller's direct (non-Remote) method. */
  async readScreen(sessionId: string, id: string, request: RemoteTerminalScreenRequest): Promise<RemoteTerminalScreenPage> {
    const { controller } = this.#requireServices()
    const agent = await this.#agent(sessionId)
    try {
      return await controller.readScreen(agent, id, request)
    } catch (error) {
      throw mapNativeError(error, 'readScreen')
    }
  }

  /** Observe shell activity through the native controller's direct method. */
  async inspectActivity(sessionId: string, id: string): Promise<RemoteTerminalActivity> {
    const { controller } = this.#requireServices()
    const agent = await this.#agent(sessionId)
    try {
      return await controller.inspectActivity(agent, id)
    } catch (error) {
      throw mapNativeError(error, 'inspectActivity')
    }
  }

  /** Return input control of an Agent terminal to its Agent. */
  async handBack(sessionId: string, id: string, confirmed: boolean): Promise<RemoteTerminalHandBackOutcome> {
    const { controller } = this.#requireServices()
    const agent = await this.#agent(sessionId)
    try {
      return await controller.handBack(agent, id, confirmed)
    } catch (error) {
      throw mapNativeError(error, 'handBack')
    }
  }

  /**
   * Open one attachment: register its ordered uplink queue, open the native
   * attach stream on it, and yield the native frames unchanged.
   *
   * The caller (SSE route) passes a signal tied to the HTTP request; aborting
   * it cancels the native attachment and releases writer ownership. The queue
   * is closed in `finally`, so an ended stream cannot leave a blocked uplink.
   */
  async *attach(params: {
    readonly sessionId: string
    readonly terminalId: string
    readonly attachmentId: string
    readonly signal: AbortSignal
    readonly uplinkWindow?: RemoteTerminalInputWindow | undefined
  }): AsyncGenerator<RemoteTerminalFrame> {
    const { gateway, peer } = this.#requireServices()
    await this.#agent(params.sessionId)
    if (this.#attachments.has(params.attachmentId)) {
      throw new RemoteProtocolError({
        code: 'request/invalid',
        message: `terminal attachment ${params.attachmentId} already exists`,
      })
    }
    const queue = new TerminalInputQueue()
    const control = new AbortController()
    const record: AttachmentRecord = {
      sessionId: params.sessionId,
      terminalId: params.terminalId,
      queue,
      control,
    }
    this.#attachments.set(params.attachmentId, record)
    const signal = AbortSignal.any([params.signal, control.signal])
    try {
      const stream = await gateway.stream({
        namespace: 'terminal',
        method: 'attach',
        args: { agentId: params.sessionId, id: params.terminalId },
        uplink: queue,
        uplinkWindow: params.uplinkWindow ?? DEFAULT_UPLINK_WINDOW,
        peer,
        signal,
      })
      for await (const frame of stream) yield frame as RemoteTerminalFrame
    } catch (error) {
      if (params.signal.aborted) return
      throw mapNativeError(error, 'terminal/attach')
    } finally {
      if (this.#attachments.get(params.attachmentId) === record) this.#attachments.delete(params.attachmentId)
      queue.close()
      if (!control.signal.aborted) control.abort()
    }
  }

  /**
   * Queue one ordered batch of native commands on an existing attachment.
   * The HTTP 2xx only means "enqueued"; native acceptance arrives as `ack`
   * frames on the attachment stream.
   */
  input(sessionId: string, terminalId: string, attachmentId: string, commands: readonly RemoteTerminalInput[]): void {
    this.#requireServices()
    const record = this.#attachments.get(attachmentId)
    if (record === undefined || record.sessionId !== sessionId || record.terminalId !== terminalId) {
      throw new RemoteProtocolError({
        code: 'terminal/unavailable',
        message: `terminal attachment ${attachmentId} is unavailable`,
      })
    }
    if (record.queue.closed) {
      throw new RemoteProtocolError({
        code: 'terminal/unavailable',
        message: `terminal attachment ${attachmentId} is unavailable`,
      })
    }
    if (!record.queue.tryPush(commands)) {
      throw new RemoteProtocolError({
        code: 'terminal/error',
        message: `terminal attachment ${attachmentId} input queue is full or invalid`,
        httpStatus: 429,
      })
    }
  }

  /** Abort every proxied attachment when the agent unloads; native terminals stay untouched. */
  dispose(): void {
    for (const record of this.#attachments.values()) {
      record.queue.close()
      if (!record.control.signal.aborted) record.control.abort()
    }
    this.#attachments.clear()
  }
}
