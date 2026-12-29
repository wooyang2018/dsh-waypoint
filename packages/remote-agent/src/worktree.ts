/**
 * Native worktree UI bridge for the remote agent.
 *
 * rc.1 moved the worktree lifecycle out of `forgePanel` into the Session-addressed
 * `worktreeUi` Remote namespace. The native `worktreeUi` controller runs in this
 * DSH Host's process and drives `ctx.worktrees` there. This module never
 * reimplements worktree state, Git operations or checkout discovery: invocations
 * travel through the carrier-independent Typert Gateway as the owner browser peer
 * with the native Session id in the generated `sessionId` wire field.
 *
 * Native refusals are business outcomes here, not waypoint protocol failures:
 * a unary call returns `{ ok:false, error }` unchanged so the local adapter can
 * rebuild the code the browser branches on. A watch refusal before its first
 * frame is the only one that crosses as a JSON answer; a later failure is a
 * dropped stream, because native state after a first frame cannot be replaced
 * with a made-up success.
 *
 * @module dsh-waypoint-agent/worktree
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  RemoteProtocolError,
  worktreeUiMethod,
  isWorktreeUiJsonValue,
  isWorktreeUiRequest,
  type WorktreeUiFailure,
  type WorktreeUiMethodSpec,
  type WorktreeUiOutcome,
  type WorktreeUiRequest,
  type JsonValue,
} from '@dsh-waypoint/protocol'

/** The owner peer a trusted in-process caller speaks for. */
interface PeerScope {
  readonly signal: AbortSignal
  readonly principal: { readonly kind: string }
}

interface GatewayInvokeRequest {
  readonly namespace: string
  readonly method: string
  readonly args: Readonly<Record<string, unknown>>
  readonly peer: PeerScope
  readonly signal?: AbortSignal
}

interface NativeGatewayLike {
  invoke(request: GatewayInvokeRequest): Promise<unknown>
  stream(request: GatewayInvokeRequest): Promise<AsyncIterable<unknown>>
}

interface NativeConnectionLike {
  readonly browserPeer: PeerScope | undefined
}

interface BridgeServices {
  readonly gateway: NativeGatewayLike
  readonly peer: PeerScope
  readonly worktreeUi: object
}

type NativeOutcome =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'native-failure'; readonly error: WorktreeUiFailure }

/** One error is native only when DSH itself marked it so. */
function nativeFailureOf(error: unknown): WorktreeUiFailure | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const candidate = error as { isDSHRemoteError?: unknown, code?: unknown, message?: unknown, details?: unknown }
  if (candidate.isDSHRemoteError !== true || typeof candidate.code !== 'string' || candidate.code === '') return undefined
  const message = typeof candidate.message === 'string' ? candidate.message : String(candidate.message ?? '')
  return {
    code: candidate.code,
    message,
    ...candidate.details === undefined ? {} : { details: candidate.details as WorktreeUiFailure['details'] },
  }
}

function worktreeWireArgs(sessionId: string, args: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return { ...args, sessionId }
}

/** Validate the syntactic request envelope and that it chooses a method of the requested carrier. */
export function asWorktreeUiRequest(value: unknown, carrier: 'call' | 'stream'): WorktreeUiRequest {
  if (!isWorktreeUiRequest(value)) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: 'body must be { method, args } for a listed worktreeUi method, with no sessionId in args',
    })
  }
  const spec = worktreeUiMethod(value.method)
  if (spec === undefined || spec.mode !== carrier) {
    throw new RemoteProtocolError({
      code: 'request/invalid',
      message: `worktreeUi/${value.method} is not a ${carrier} method`,
    })
  }
  return value
}

/**
 * Native bridge for one agent. Services resolve at call time so a profile that
 * lacks worktree UI, native Gateway or an owner peer keeps booting without it,
 * and a hot-removed service cannot be called through a stale captured reference.
 */
export class NativeWorktreeUiBridge {
  readonly #ctx: Context

  constructor(ctx: Context) {
    this.#ctx = ctx
  }

  /** Whether the native worktree UI controller, gateway and owner peer exist right now. */
  available(): boolean {
    return this.#services() !== undefined
  }

  #services(): BridgeServices | undefined {
    const gateway = this.#ctx.get('typertGateway') as unknown as NativeGatewayLike | undefined
    const worktreeUi = this.#ctx.get('worktreeUi') as unknown as object | undefined
    const connection = this.#ctx.get('connection') as unknown as NativeConnectionLike | undefined
    const peer = connection?.browserPeer
    if (gateway === undefined || worktreeUi === undefined || peer === undefined) return undefined
    return { gateway, peer, worktreeUi }
  }

  #require(): BridgeServices {
    const services = this.#services()
    if (services === undefined) {
      throw new RemoteProtocolError({
        code: 'worktree/unavailable',
        message: 'native worktree UI services are unavailable on this remote DSH host',
      })
    }
    return services
  }

  /** Call one allowed native method and keep a native refusal as a business outcome. */
  async call(sessionId: string, request: WorktreeUiRequest, signal?: AbortSignal): Promise<WorktreeUiOutcome> {
    const spec = worktreeUiMethod(request.method)
    if (spec === undefined || spec.mode !== 'call') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `worktreeUi/${request.method} is not a call method` })
    }
    const outcome = await this.#invoke(spec, sessionId, request.args, signal)
    if (outcome.kind === 'native-failure') return { ok: false, error: outcome.error }
    return outcome.value === undefined ? { ok: true } : { ok: true, value: outcome.value as JsonValue }
  }

  /**
   * Open one native watch. The first item is pulled before the HTTP response
   * commits; a native refusal from that pull is reported as an outcome, and
   * every later item or error is the stream's own.
   */
  async watch(sessionId: string, request: WorktreeUiRequest, signal: AbortSignal): Promise<
    | { readonly kind: 'refused'; readonly error: WorktreeUiFailure }
    | { readonly kind: 'frames'; readonly frames: AsyncIterable<unknown> }
  > {
    const spec = worktreeUiMethod(request.method)
    if (spec === undefined || spec.mode !== 'stream') {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `worktreeUi/${request.method} is not a stream method` })
    }
    let stream: AsyncIterable<unknown>
    try {
      const services = this.#require()
      stream = await services.gateway.stream({
        namespace: 'worktreeUi', method: spec.name, args: worktreeWireArgs(sessionId, request.args), peer: services.peer, signal,
      })
    } catch (error) {
      const failure = nativeFailureOf(error)
      if (failure !== undefined) return { kind: 'refused', error: failure }
      if (signal.aborted) return { kind: 'frames', frames: emptyIterable() }
      throw error
    }
    const iterator = stream[Symbol.asyncIterator]()
    let first: IteratorResult<unknown>
    try {
      first = await iterator.next()
    } catch (error) {
      await iterator.return?.(undefined).catch(() => undefined)
      const failure = nativeFailureOf(error)
      if (failure !== undefined) return { kind: 'refused', error: failure }
      if (signal.aborted) return { kind: 'frames', frames: emptyIterable() }
      throw error
    }
    const frames: AsyncIterable<unknown> = {
      async *[Symbol.asyncIterator]() {
        try {
          if (first.done !== true) yield first.value
          for (;;) {
            const next = await iterator.next()
            if (next.done === true) return
            yield next.value
          }
        } finally {
          await iterator.return?.(undefined).catch(() => undefined)
        }
      },
    }
    return { kind: 'frames', frames }
  }

  async #invoke(
    spec: WorktreeUiMethodSpec,
    sessionId: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
  ): Promise<NativeOutcome> {
    const services = this.#require()
    let value: unknown
    try {
      value = await services.gateway.invoke({
        namespace: 'worktreeUi',
        method: spec.name,
        args: worktreeWireArgs(sessionId, args),
        peer: services.peer,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      const failure = nativeFailureOf(error)
      if (failure !== undefined) return { kind: 'native-failure', error: failure }
      throw error
    }
    if (!isWorktreeUiJsonValue(value) && value !== undefined) {
      throw new RemoteProtocolError({ code: 'internal', message: `native worktreeUi/${spec.name} returned a value that cannot cross the wire` })
    }
    return { kind: 'value', value }
  }

  /** Static diagnostic for the capability and callers: no profile is touched. */
  inspect(): { readonly worktreeUi: boolean, readonly worktrees: boolean } {
    return {
      worktreeUi: this.available(),
      worktrees: this.#ctx.get('worktrees') !== undefined,
    }
  }
}

async function* emptyIterable(): AsyncGenerator<unknown> {
  // An empty successful iterator is a closed stream, not a synthetic worktree state.
}
