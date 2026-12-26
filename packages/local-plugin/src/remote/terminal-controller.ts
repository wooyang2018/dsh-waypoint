/**
 * Route gateway terminal calls by Session.
 *
 * The stock terminal-controller row provides the service; this module patches it
 * per method. The Host's Typert Gateway resolves a Remote method per call, so an
 * assignment onto the service instance reaches every caller — the same mechanism
 * `remote/files.ts` relies on for the file tree.
 *
 * Local Sessions keep the stock implementation. Mirrored Sessions are forwarded to
 * `RemoteTerminals`, which drives the remote Host's native terminal controller.
 * There is no local terminal state here: native frames (including acknowledgements
 * and screen snapshots) cross unchanged, and each browser attachment gets its own
 * native attachment through an attachment id.
 *
 * @module dsh-waypoint/remote/terminal-controller
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {
  TerminalController,
  TerminalCreateRequest,
  TerminalEnvironment,
  TerminalFrame,
  TerminalHandBackOutcome,
  TerminalInput,
  TerminalRetentionFrame,
  TerminalScreenPage,
  TerminalScreenRequest,
  TerminalShell,
  WebTerminalId,
  WebTerminalInfo,
} from '@deepseek-ai/dsh-api-terminal-controller'
import type { AgentTerminal, AgentTerminalRequest } from '@deepseek-ai/dsh-api-terminal-controller'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { RemoteTerminalInputWindow } from '@dsh-waypoint/protocol'
import { replaceMethods } from './install.ts'
import type { RemoteTerminals } from './terminal.ts'

/** The gateway invocation fields the stock attach path and this adapter use. */
interface Invocation {
  uplink?<T>(): AsyncIterable<T>
  readonly uplinkWindow?: RemoteTerminalInputWindow
}

/**
 * Call a captured stock method with the *call's* `this`, never one fixed at
 * install time.
 *
 * The Typert Gateway does not call a service method on the instance: it builds a
 * per-call view with `receiverContext.extend({ invocation })` and applies the
 * method to that view. `attach` is the method that depends on it — the stock
 * implementation reads `this.ctx.invocation.uplink` for terminal input — so a
 * delegate bound with `.bind(controller)` binds the *install-time* context, where
 * `invocation` is undefined, and a purely local terminal then fails with
 * "Terminal attachment requires a Remote invocation".
 *
 * Forwarding the receiver keeps that per-call context intact while the state
 * behind it (terminals, config, lifetime) still resolves to the same instance.
 */
function delegate<Args extends unknown[], Result>(
  thisArg: unknown,
  method: (this: unknown, ...args: Args) => Result,
  args: Args,
): Result {
  return Reflect.apply(method, thisArg, args) as Result
}

/** Maximum commands sent in one input POST. */
const MAX_INPUT_BATCH_COMMANDS = 64
/** Maximum encoded command bytes per input POST (leaves room under the agent's 256 KiB body cap). */
const MAX_INPUT_BATCH_BYTES = 192 * 1024

/** Install the mirrored-Session gateway routing; returns its restorer. */
export function installRemoteTerminalController(
  ctx: Context,
  controller: TerminalController,
  terminals: RemoteTerminals,
): () => void {
  // Captured unbound on purpose: the call-time receiver carries the invocation
  // the stock implementations need. See `delegate`.
  const original = {
    environment: controller.environment,
    shells: controller.shells,
    list: controller.list,
    watch: controller.watch,
    create: controller.create,
    retain: controller.retain,
    attach: controller.attach,
    rename: controller.rename,
    close: controller.close,
    openForAgent: controller.openForAgent,
    readScreen: controller.readScreen,
    inspectActivity: controller.inspectActivity,
    handBack: controller.handBack,
  }
  const isMirror = (agent: Agent): boolean => terminals.isMirrored(String(agent.id))
  const isMirrorSession = (sessionId: SessionId): boolean => terminals.isMirrored(String(sessionId))

  const replacements: Record<(typeof PATCHED_TERMINAL_METHODS)[number], unknown> = {
    environment: function (this: TerminalController, agent: Agent, signal: AbortSignal): TerminalEnvironment {
      signal.throwIfAborted()
      return isMirror(agent) ? terminals.environment(agent, signal) : delegate(this, original.environment, [agent, signal])
    },
    shells: function (this: TerminalController, agent: Agent, signal: AbortSignal): Promise<TerminalShell[]> {
      signal.throwIfAborted()
      return isMirror(agent) ? terminals.shells(String(agent.id)) : delegate(this, original.shells, [agent, signal])
    },
    list: function (this: TerminalController, sessionId: SessionId): WebTerminalInfo[] | Promise<WebTerminalInfo[]> {
      return isMirrorSession(sessionId) ? terminals.list(String(sessionId)) : delegate(this, original.list, [sessionId])
    },
    create: function (this: TerminalController, agent: Agent, request: TerminalCreateRequest, signal: AbortSignal): Promise<WebTerminalInfo> {
      return isMirror(agent) ? terminals.create(String(agent.id), request) : delegate(this, original.create, [agent, request, signal])
    },
    watch: function (this: TerminalController, sessionId: SessionId, signal: AbortSignal): AsyncIterable<WebTerminalInfo[]> {
      if (!isMirrorSession(sessionId)) return delegate(this, original.watch, [sessionId, signal])
      return terminals.watch(String(sessionId), signal)
    },
    retain: function (this: TerminalController, sessionId: SessionId, id: WebTerminalId, signal: AbortSignal): AsyncIterable<TerminalRetentionFrame> {
      if (!isMirrorSession(sessionId)) return delegate(this, original.retain, [sessionId, id, signal])
      return terminals.retain(String(sessionId), String(id), signal) as unknown as AsyncIterable<TerminalRetentionFrame>
    },
    attach: function (this: TerminalController, agent: Agent, id: WebTerminalId, signal: AbortSignal): AsyncIterable<TerminalFrame> {
      if (!isMirror(agent)) return delegate(this, original.attach, [agent, id, signal])
      const invocation = (this as unknown as { ctx?: { invocation?: Invocation } }).ctx?.invocation
      if (invocation === undefined || invocation.uplink === undefined) {
        throw new Error('Terminal attachment requires a Remote invocation')
      }
      const uplink = <T>(): AsyncIterable<T> => invocation.uplink!<T>()
      return attachMirrorTerminal(
        terminals,
        String(agent.id),
        String(id),
        randomUUID(),
        uplink<TerminalInput>(),
        invocation.uplinkWindow,
        signal,
        message => ctx.logger.warn('dsh-waypoint: remote terminal input failed: %s', message),
      )
    },
    rename: function (this: TerminalController, agent: Agent, id: WebTerminalId, title: string): void | Promise<void> {
      return isMirror(agent) ? terminals.rename(String(agent.id), String(id), title) : delegate(this, original.rename, [agent, id, title])
    },
    handBack: function (this: TerminalController, agent: Agent, id: WebTerminalId, confirmed: boolean): Promise<TerminalHandBackOutcome> {
      return isMirror(agent)
        ? terminals.handBack(String(agent.id), String(id), confirmed)
        : delegate(this, original.handBack, [agent, id, confirmed])
    },
    close: function (this: TerminalController, agent: Agent, id: WebTerminalId): Promise<void> {
      return isMirror(agent) ? terminals.close(String(agent.id), String(id)) : delegate(this, original.close, [agent, id])
    },
    openForAgent: function (this: TerminalController, agent: Agent, request: AgentTerminalRequest, signal: AbortSignal): Promise<AgentTerminal> {
      if (!isMirror(agent)) return delegate(this, original.openForAgent, [agent, request, signal])
      // DSH's Agent terminal contract includes session-sandbox confinement,
      // screen reads, foreground inspection and input-control hand-back. This
      // bridge has none of those for a locally-initiated Agent terminal, so it
      // refuses instead of handing out an unconfined shell or a half-working
      // handle. The remote Agent's own terminals live on the remote DSH natively
      // and still appear in the roster/list above.
      return Promise.reject(remoteAgentTerminalUnavailable())
    },
    readScreen: function (this: TerminalController, agent: Agent, id: WebTerminalId, request: TerminalScreenRequest): Promise<TerminalScreenPage> {
      return isMirror(agent)
        ? terminals.readScreen(String(agent.id), String(id), request)
        : delegate(this, original.readScreen, [agent, id, request])
    },
    inspectActivity: function (this: TerminalController, agent: Agent, id: WebTerminalId): Promise<'idle' | 'busy' | 'unknown'> {
      return isMirror(agent)
        ? terminals.inspectActivity(String(agent.id), String(id))
        : delegate(this, original.inspectActivity, [agent, id])
    },
  }

  return replaceMethods(controller, replacements)
}

/**
 * The methods this installer replaces.
 *
 * Exported so a test can assert the list against the Host's own Remote face
 * rather than against a hand-copied comment: a method the Host exposes but this
 * installer skips would silently run on the local PTY for a mirrored Session.
 */
export const PATCHED_TERMINAL_METHODS = [
  'environment',
  'shells',
  'list',
  'create',
  'openForAgent',
  'readScreen',
  'inspectActivity',
  'watch',
  'retain',
  'attach',
  'rename',
  'handBack',
  'close',
] as const

/** The refusal a mirrored Session's locally-initiated Agent terminal receives. */
function remoteAgentTerminalUnavailable(): Error {
  return Object.assign(
    new Error('mirrored Sessions do not open Agent terminals through this Host; the remote Agent opens native terminals on the remote side'),
    {
      code: 'terminal/unavailable',
      details: { reason: 'remote-agent-terminal-unavailable' },
    },
  )
}

/**
 * Stream one mirrored attachment and pump browser input to its remote queue.
 *
 * Lifecycle:
 * - The browser's command iterable is read continuously. When idle, the first
 *   command is posted immediately; while that POST is in flight, later commands
 *   accumulate and are sent as one ordered batch. Each command keeps its native
 *   `sequence`/`typed` fields — the native controller validates them and emits
 *   the `ack`/refusal frames that release the browser's input budget.
 * - Any input POST failure aborts the whole attachment. Commands are never
 *   replayed: a reconnect starts a fresh attachment with sequence 1.
 * - When the frame stream ends or the browser cancels, the pump is aborted and
 *   the native stream's finally releases input ownership.
 */
function attachMirrorTerminal(
  terminals: RemoteTerminals,
  localSessionId: string,
  terminalId: string,
  attachmentId: string,
  uplink: AsyncIterable<TerminalInput>,
  uplinkWindow: RemoteTerminalInputWindow | undefined,
  browserSignal: AbortSignal,
  warn: (message: string) => void,
): AsyncIterable<TerminalFrame> {
  return (async function* () {
    const abort = new AbortController()
    const signal = AbortSignal.any([browserSignal, abort.signal])
    const commands = uplink[Symbol.asyncIterator]()
    const queue: TerminalInput[] = []
    let reading = true
    let wake: (() => void) | undefined
    const notify = (): void => { wake?.(); wake = undefined }
    signal.addEventListener('abort', notify, { once: true })

    const readLoop = (async () => {
      try {
        for (;;) {
          const next = await commands.next()
          if (next.done === true) break
          queue.push(next.value)
          notify()
        }
      } catch (error) {
        if (!signal.aborted) warn(String(error))
      } finally {
        reading = false
        notify()
      }
    })()

    const pump = (async () => {
      try {
        while (!signal.aborted) {
          if (queue.length === 0) {
            if (!reading) break
            await new Promise<void>(resolve => { wake = resolve })
            continue
          }
          const batch = takeInputBatch(queue)
          await terminals.input(localSessionId, terminalId, attachmentId, batch)
        }
      } catch (error) {
        if (!signal.aborted) warn(String(error))
        abort.abort(error)
      }
    })()
    // Both loops are owned by this attachment; their failures are reported through
    // warn/abort above, never as unhandled rejections when the generator is cancelled.
    readLoop.catch(() => undefined)
    pump.catch(() => undefined)

    try {
      for await (const frame of terminals.attach(localSessionId, terminalId, attachmentId, signal, uplinkWindow)) {
        yield frame
      }
    } finally {
      abort.abort()
      signal.removeEventListener('abort', notify)
      // The gateway closes this invocation's uplink when the returned iterable is
      // returned; both loops then settle. Do not await the uplink here: the mux
      // releases it only after this generator returns.
      void readLoop
      void pump
    }
  })()
}

/** Take the largest ordered batch from the front of the input queue. */
function takeInputBatch(queue: TerminalInput[]): TerminalInput[] {
  const batch: TerminalInput[] = []
  let bytes = 0
  while (queue.length > 0 && batch.length < MAX_INPUT_BATCH_COMMANDS) {
    const command = queue[0] as TerminalInput
    const size = Buffer.byteLength(JSON.stringify(command), 'utf8')
    if (size > MAX_INPUT_BATCH_BYTES) {
      throw new Error(`terminal input command exceeds ${String(MAX_INPUT_BATCH_BYTES)} encoded bytes`)
    }
    if (batch.length > 0 && bytes + size > MAX_INPUT_BATCH_BYTES) break
    queue.shift()
    batch.push(command)
    bytes += size
  }
  return batch
}
