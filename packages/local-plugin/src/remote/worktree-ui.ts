/**
 * Route one mirrored Session's `worktreeUi` calls to the host that owns it.
 *
 * rc.1 moved the worktree lifecycle out of `forgePanel` into the Session-addressed
 * `worktreeUi` namespace. This is a pass-through, not a second worktree controller.
 * It never computes a checkout, worktree state, editable flag or failure text and
 * never stores a worktree frame: a call is one agent request carrying the remote
 * Session id, and `follow` is one SSE response forwarded as it arrives. The local
 * native controller serves non-mirrored Sessions unchanged.
 *
 * A native refusal keeps its code, message and details and is rebuilt with the
 * structural RemoteError marker so DSH's gateway can encode it unchanged. Failures
 * produced here use `waypoint/worktree-unavailable` with a reason and whether
 * reconnecting is useful.
 *
 * @module dsh-waypoint/remote/worktree-ui
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  RemoteProtocolError,
  WorktreeUiNativeFailure,
  type RemoteAgentClient,
  type WorktreeUiFailure,
  type WorktreeUiOutcome,
  type WorktreeUiRequest,
  type WorktreeUiUnavailableReason,
} from '@dsh-waypoint/protocol'
import { WorktreeUiUnavailableError } from '../errors.ts'

/** The host coordinates the worktree UI adapter needs (a subset of RemoteHostsService). */
export interface WorktreeUiHostsLike {
  /** Live health-based capability on this connection. */
  supportsAgent(hostId: string, capability: 'session.worktree'): boolean
  /** Connected agent client; throws the host's not-connected error. */
  agentFor(hostId: string): Pick<RemoteAgentClient, 'callWorktreeUi' | 'watchWorktreeUi'>
  /** Whether the host is reachable at all (health document present). */
  hostInfoFor(hostId: string): unknown
}

/** The mirror routing the worktree UI adapter needs. */
export interface WorktreeUiMirrorsLike {
  mirrorFor(localSessionId: string): { hostId: string; remoteSessionId: string } | undefined
  /** Resolve the remote id for a draft through the shared materialization single-flight. */
  remoteSessionForWorktreeUi(localSessionId: string): Promise<string>
  /**
   * The target for a `worktreeCleanup` query after the shadow was deleted by a
   * remote archive, or undefined when no receipt exists (a local Session keeps
   * the stock method).
   */
  worktreeCleanupTarget(localSessionId: string): { hostId: string; remoteSessionId: string } | undefined
}

/** Rebuild a native failure in the structural RemoteError shape the gateway preserves. */
function nativeFailure(error: WorktreeUiFailure): Error {
  return Object.assign(new Error(error.message), {
    name: 'RemoteError',
    isDSHRemoteError: true as const,
    code: error.code,
    ...(error.details === undefined ? {} : { details: error.details }),
  })
}

/**
 * A mirrored draft has no remote Session yet. The five control actions assume a
 * request or a created worktree exists, which a draft cannot have, so they are
 * refused locally with `mirror/unsupported` rather than materializing the draft
 * just to fail on the host.
 */
function draftRefusal(): Error {
  return Object.assign(new Error('this mirrored Session is still a draft and has no remote worktree yet; send a message first'), {
    name: 'RemoteError',
    code: 'mirror/unsupported',
    isDSHRemoteError: true as const,
    retryable: false,
    details: { reason: 'draft', retryable: false },
  })
}

/** The worktreeUi methods that materialize a draft (the user-facing entry points of a new Session). */
const MATERIALIZING_METHODS: ReadonlySet<string> = new Set(['follow', 'revisit', 'worktreeBases', 'requestWorktree'])

/** One request routed through the mirror's ownership and the host's connection. */
export class RemoteWorktreeUiPanels {
  readonly #ctx: Context
  readonly #hosts: WorktreeUiHostsLike
  readonly #mirrors: WorktreeUiMirrorsLike

  constructor(ctx: Context, hosts: WorktreeUiHostsLike, mirrors: WorktreeUiMirrorsLike) {
    this.#ctx = ctx
    this.#hosts = hosts
    this.#mirrors = mirrors
  }

  /** Whether this Session is a mirror (active or a draft) or an archived mirror we hold a cleanup receipt for. */
  owns(localSessionId: string): boolean {
    return this.#mirrors.mirrorFor(localSessionId) !== undefined
      || this.#mirrors.worktreeCleanupTarget(localSessionId) !== undefined
  }

  /** Refuse before touching a remote Session, in waypoint's own gateway-facing code. */
  #unavailable(
    reason: WorktreeUiUnavailableReason,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
    cause?: unknown,
  ): WorktreeUiUnavailableError {
    return new WorktreeUiUnavailableError(reason, message, {
      ...(cause === undefined ? {} : { cause }),
      details,
    })
  }

  /** Check that the host is connected and its agent advertises the worktree capability. */
  #assertCallable(hostId: string): void {
    if (!this.#hosts.supportsAgent(hostId, 'session.worktree')) {
      // A disconnected host has no health document, so supportsAgent answers false;
      // distinguish the two rather than telling the user to reinstall a live agent.
      if (this.#hosts.hostInfoFor(hostId) === undefined) {
        throw this.#unavailable('not-connected', `the host ${hostId} is not connected`, { hostId })
      }
      throw this.#unavailable('capability-missing', `the remote agent on ${hostId} does not advertise ${'session.worktree'}; reinstall it`, { hostId })
    }
  }

  /** Resolve the remote Session and its host for a call that may materialize a draft. */
  async #target(localSessionId: string, method: string): Promise<{ hostId: string; remoteSessionId: string }> {
    const active = this.#mirrors.mirrorFor(localSessionId)
    if (active === undefined) {
      const archived = method === 'worktreeCleanup' ? this.#mirrors.worktreeCleanupTarget(localSessionId) : undefined
      if (archived !== undefined) {
        this.#assertCallable(archived.hostId)
        return archived
      }
      throw this.#unavailable('not-connected', 'this Session is not a mirrored Session on a remote host')
    }
    this.#assertCallable(active.hostId)
    if (active.remoteSessionId !== '') return active
    if (!MATERIALIZING_METHODS.has(method)) {
      // `worktreeCleanup` on a draft answers "no attempt"; the control actions refuse.
      if (method === 'worktreeCleanup') return { hostId: active.hostId, remoteSessionId: '' }
      throw draftRefusal()
    }
    let remoteSessionId: string
    try {
      remoteSessionId = await this.#mirrors.remoteSessionForWorktreeUi(localSessionId)
    } catch (error) {
      throw this.#unavailable('materialize-failed', `the remote Session for this mirror could not be created: ${error instanceof Error ? error.message : String(error)}`, {}, error)
    }
    const current = this.#mirrors.mirrorFor(localSessionId)
    if (current === undefined || current.remoteSessionId === '' || current.remoteSessionId !== remoteSessionId || current.hostId !== active.hostId) {
      throw this.#unavailable('materialize-failed', 'the remote Session could not be mapped to this mirror')
    }
    this.#assertCallable(current.hostId)
    return current
  }

  /** The client for a live host, or a waypoint not-connected error rather than a native code. */
  #client(hostId: string): Pick<RemoteAgentClient, 'callWorktreeUi' | 'watchWorktreeUi'> {
    try {
      return this.#hosts.agentFor(hostId)
    } catch (error) {
      throw this.#unavailable('not-connected', `the host ${hostId} is not connected`, { hostId }, error)
    }
  }

  /** Classify a transport failure; a caller abort passes through as cancellation. */
  #transportError(error: unknown, signal: AbortSignal | undefined, method: string, hostId: string): unknown {
    if (signal?.aborted === true) return error
    if (error instanceof WorktreeUiNativeFailure) {
      return nativeFailure({ code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) })
    }
    if (error instanceof RemoteProtocolError) {
      if (error.code === 'internal') {
        return this.#unavailable('transport-failed', `the remote worktree reply for ${method} could not be relayed`, { hostId }, error)
      }
      return error
    }
    this.#ctx.logger.warn('dsh-waypoint: worktreeUi/%s transport failed on %s: %s', method, hostId, error instanceof Error ? error.message : String(error))
    return this.#unavailable('transport-failed', `the remote worktree call ${method} failed on ${hostId}`, { hostId }, error)
  }

  /**
   * Invoke one native unary method for a mirror.
   *
   * Native refusals in the outcome become the native RemoteError shape. Protocol
   * transport failures are waypoint's and are never rewritten to a native code.
   * Cancellation remains the gateway's `gateway/cancelled`.
   */
  async call(localSessionId: string, method: WorktreeUiRequest['method'], args: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
    const target = await this.#target(localSessionId, method)
    if (target.remoteSessionId === '') return null
    const client = this.#client(target.hostId)
    const request: WorktreeUiRequest = { method, args: args as WorktreeUiRequest['args'] }
    let result: WorktreeUiOutcome
    try {
      result = await client.callWorktreeUi(target.remoteSessionId, request, signal)
    } catch (error) {
      throw this.#transportError(error, signal, method, target.hostId)
    }
    if (result.ok === false) throw nativeFailure(result.error)
    return result.value
  }

  /**
   * Open one native `follow` watch for a mirror as an async iterable.
   *
   * The first native refusal (HTTP JSON 200) is thrown before any frame and becomes
   * the native RemoteError. A failure after any frame has reached the browser ends
   * the iterable with no synthetic error frame. Cancellation aborts only this
   * subscription.
   */
  async *watch(localSessionId: string, method: WorktreeUiRequest['method'], args: Readonly<Record<string, unknown>>, signal: AbortSignal): AsyncGenerator<unknown> {
    let target: { hostId: string; remoteSessionId: string }
    try {
      target = await this.#target(localSessionId, method)
    } catch (error) {
      // A draft whose materialization failed (host gone, agent outdated) has no
      // remote Session to follow: the stream ends with no frame instead of
      // surfacing a materialisation error as a broken worktree panel.
      if (method === 'follow' && error instanceof WorktreeUiUnavailableError && error.details.reason === 'materialize-failed') return
      throw error
    }
    if (target.remoteSessionId === '') return
    if (signal.aborted) return
    const client = this.#client(target.hostId)
    const request: WorktreeUiRequest = { method, args: args as WorktreeUiRequest['args'] }
    let emitted = false
    try {
      for await (const frame of client.watchWorktreeUi(target.remoteSessionId, request, signal)) {
        emitted = true
        yield frame
      }
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof WorktreeUiNativeFailure) {
        if (emitted) return
        throw nativeFailure({ code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) })
      }
      if (emitted) {
        this.#ctx.logger.warn('dsh-waypoint: worktreeUi/%s watch ended after frames on %s: %s', method, target.hostId, error instanceof Error ? error.message : String(error))
        return
      }
      throw this.#transportError(error, signal, method, target.hostId)
    }
  }
}

export { nativeFailure }
