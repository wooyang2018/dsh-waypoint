/**
 * Route one mirrored Session's Forge panel calls to the host that owns it.
 *
 * This is a pass-through, not a second Forge controller. It never computes a
 * checkout, worktree state, or editable flag and never stores a panel frame:
 * a call is one agent request carrying the remote Session id, and a watch is
 * one SSE response forwarded as it arrives. The local native controller serves
 * non-mirrored and native local-draft Sessions unchanged.
 *
 * A native refusal keeps its code, message and details and is rebuilt with the
 * structural RemoteError marker so DSH's gateway can encode it unchanged.
 * Failures produced here use a different code, `waypoint/forge-unavailable`,
 * and carry a reason plus whether reconnecting is useful.
 *
 * @module dsh-waypoint/remote/forge
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  ForgePanelNativeFailure,
  RemoteProtocolError,
  type ForgeEnsureResult,
  type ForgePanelFailure,
  type ForgePanelOutcome,
  type ForgePanelRequest,
  type ForgePanelMethod,
  type ForgeWaypointUnavailableReason,
  type RemoteAgentClient,
} from '@dsh-waypoint/protocol'
import { ForgeUnavailableError } from '../errors.ts'
import type { ForgeCopyLanguage } from './forge-copy.ts'
import { forgeCopy, forgeCopyLanguage, type ForgeCopyTemplate } from './forge-copy.ts'

/** The host coordinates needed by this adapter, all supplied by the real service or doubles. */
export interface ForgeHostsLike {
  /** Live health-based Forge capability on this connection. */
  supportsAgent(hostId: string, capability: 'forge.panel'): boolean
  /** The connected agent client; throws the host's not-connected error. */
  agentFor(hostId: string): RemoteAgentClient
  /** Per-connection outcome of the official bundle reconciliation. */
  forgeAvailability(hostId: string): ForgeAvailability
}

/** The mirror's routing surface for Forge: active Sessions, drafts and archive receipts. */
export interface ForgeMirrorsLike {
  mirrorFor(localSessionId: string): { hostId: string; remoteSessionId: string } | undefined
  remoteSessionForForgePanel(localSessionId: string): Promise<string>
  forgeArchiveReceipt(localSessionId: string): { hostId: string; remoteSessionId: string } | undefined
}

/** How the current connection's coordinator classified native Forge availability. */
export type ForgeEnsureProblem =
  | { readonly kind: 'unavailable'; readonly result: Extract<ForgeEnsureResult, { readonly status: 'unavailable' }> }
  | {
    readonly kind: 'restart-required'
    readonly result: Extract<ForgeEnsureResult, { readonly status: 'restart-required' }>
    readonly blockedBy: 'none' | 'used' | 'failed'
    readonly failure?: string
  }
  | { readonly kind: 'transport'; readonly message: string }

export type ForgeAvailability =
  | { readonly status: 'ready' }
  | { readonly status: 'not-connected' }
  | { readonly status: 'not-managed' }
  | { readonly status: 'unavailable'; readonly problem: ForgeEnsureProblem }

/** Rebuild a native failure in the only shape the DSH gateway treats as Remote. */
function nativeFailure(error: ForgePanelFailure): Error {
  return Object.assign(new Error(error.message), {
    name: 'RemoteError',
    isDSHRemoteError: true as const,
    code: error.code,
    ...(error.details === undefined ? {} : { details: error.details }),
  })
}

/** One request routed through the mirror's ownership and the host's connection. */
export class RemoteForgePanels {
  readonly #ctx: Context
  readonly #hosts: ForgeHostsLike
  readonly #mirrors: ForgeMirrorsLike
  readonly #copy: () => ForgeCopyLanguage

  constructor(ctx: Context, hosts: ForgeHostsLike, mirrors: ForgeMirrorsLike) {
    this.#ctx = ctx
    this.#hosts = hosts
    this.#mirrors = mirrors
    this.#copy = () => forgeCopyLanguage(ctx)
  }

  /**
   * Whether this call belongs to waypoint's routing. Every active mirror is
   * owned; an archived receipt is owned only for `worktreeCleanup`. A disposed
   * or unknown id keeps the stock controller, never a guessed host or checkout.
   */
  owns(localSessionId: string, method: ForgePanelMethod): boolean {
    return this.#mirrors.mirrorFor(localSessionId) !== undefined
      || (method === 'worktreeCleanup' && this.#mirrors.forgeArchiveReceipt(localSessionId) !== undefined)
  }

  /** Prepare the target without touching the remote Session yet. */
  #target(localSessionId: string, method: ForgePanelMethod): { hostId: string; remoteSessionId: string } | undefined {
    const active = this.#mirrors.mirrorFor(localSessionId)
    if (active !== undefined && active.remoteSessionId !== '') return active
    if (method === 'worktreeCleanup') return this.#mirrors.forgeArchiveReceipt(localSessionId)
    return active
  }

  /** Refuse a mirror operation before it can touch an empty local anchor. */
  #unavailable(reason: ForgeWaypointUnavailableReason, template: ForgeCopyTemplate, params: Readonly<Record<string, string>>, cause?: unknown): ForgeUnavailableError {
    return new ForgeUnavailableError(reason, forgeCopy(this.#copy(), template, params), {
      ...(cause === undefined ? {} : { cause }),
      ...(reason === 'ensure-not-ready' ? { details: { hostId: params.hostId } } : {}),
    })
  }

  /**
   * Resolve the remote Session behind a call, checking the host's Forge
   * availability before a draft is materialized. A later failure in that
   * materialization is waypoint's, keeping the original cause as the message.
   */
  async #remote(localSessionId: string, method: ForgePanelMethod): Promise<{ hostId: string; remoteSessionId: string }> {
    const target = this.#target(localSessionId, method)
    if (target === undefined) {
      throw this.#unavailable('not-connected', 'not-connected', { hostId: '' })
    }
    if (this.#mirrors.mirrorFor(localSessionId) !== undefined && target.remoteSessionId !== '') {
      this.#assertCallable(target.hostId)
      return target
    }
    if (method === 'worktreeCleanup' && this.#mirrors.mirrorFor(localSessionId) === undefined) {
      // Archived Session: use only the ephemeral receipt from its live archive.
      // Check the real connection; the receipt itself is never a worktree state.
      this.#client(target.hostId)
      return target
    }
    // An active draft has no remote id. Check before the first call that can
    // materialize it, so an unavailable Forge never creates an empty Session.
    this.#assertCallable(target.hostId)
    let remoteSessionId: string
    try {
      remoteSessionId = await this.#mirrors.remoteSessionForForgePanel(localSessionId)
    } catch (error) {
      throw this.#unavailable('materialize-failed', 'materialize-failed', {
        message: error instanceof Error ? error.message : String(error),
      }, error)
    }
    const current = this.#mirrors.mirrorFor(localSessionId)
    if (current === undefined || current.remoteSessionId === '') {
      throw this.#unavailable('materialize-failed', 'materialize-failed', { message: 'the remote Session is no longer mapped to this mirror' })
    }
    if (remoteSessionId === '' || remoteSessionId === localSessionId || current.remoteSessionId === localSessionId) {
      throw this.#unavailable('materialize-failed', 'materialize-failed', { message: 'the remote Session has no id' })
    }
    if (current.hostId !== target.hostId || current.remoteSessionId !== remoteSessionId) {
      throw this.#unavailable('materialize-failed', 'materialize-failed', { message: 'the remote Session mapping changed during materialization' })
    }
    // The materialization settles the active mirror mapping. A second call that
    // joined the same promise re-reads it here rather than caching its id.
    return current
  }

  /**
   * Decide whether this connection can serve Forge. With automatic
   * provisioning the coordinator's current result is authoritative; without
   * it the health capability is the only gate.
   */
  #assertCallable(hostId: string): void {
    const state = this.#hosts.forgeAvailability(hostId)
    if (state.status === 'not-connected') {
      throw this.#unavailable('not-connected', 'not-connected', { hostId })
    }
    if (state.status === 'not-managed') {
      if (!this.#hosts.supportsAgent(hostId, 'forge.panel')) {
        throw this.#unavailable('capability-missing', 'capability-missing', { hostId })
      }
      return
    }
    if (state.status === 'unavailable') {
      const problem = state.problem
      const language = this.#copy()
      let detail: string
      if (problem.kind === 'transport') {
        detail = forgeCopy(language, 'native-unavailable', { message: problem.message })
      } else if (problem.kind === 'unavailable') {
        detail = forgeCopy(language, `ensure.${problem.result.reason}` as ForgeCopyTemplate, { message: problem.result.message })
      } else {
        const reason = problem.result.restartReason
        detail = problem.blockedBy === 'none'
          ? forgeCopy(language, 'ensure.restart-required-none', { reason })
          : problem.blockedBy === 'used'
            ? forgeCopy(language, 'ensure.restart-required-used', { reason })
            : forgeCopy(language, 'ensure.restart-failed', { reason, message: problem.failure ?? '' })
      }
      throw this.#unavailable('ensure-not-ready', 'ensure-not-ready', { message: detail, hostId })
    }
    // A coordinator ready result is still the native process answering; if
    // the capability vanished meanwhile, the native call fails as itself.
  }

  /**
   * Invoke one native unary method for a mirror.
   *
   * Native refusals in the outcome become the native RemoteError shape.
   * Protocol transport failures are waypoint's and are never rewritten to a
   * native code. Cancellation remains the gateway's `gateway/cancelled`.
   */
  async call(localSessionId: string, method: ForgePanelMethod, args: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
    const target = await this.#remote(localSessionId, method)
    const client = this.#client(target.hostId)
    const request: ForgePanelRequest = { method, args: args as ForgePanelRequest['args'] }
    let result: ForgePanelOutcome
    try {
      result = await client.callForgePanel(target.remoteSessionId, request, signal)
    } catch (error) {
      throw this.#transportError(error, signal, method, target.hostId)
    }
    if (result.ok === false) throw nativeFailure(result.error)
    return result.value
  }

  /** The client for a live host, or a waypoint not-connected error rather than a native code. */
  #client(hostId: string): RemoteAgentClient {
    try {
      return this.#hosts.agentFor(hostId)
    } catch (error) {
      throw this.#unavailable('not-connected', 'not-connected', { hostId }, error)
    }
  }

  /**
   * Classify transport failures. A native first-pull refusal comes through
   * `callForgePanel` as an outcome, but a malformed response or a dead socket
   * is ours. A caller abort is left as gateway cancellation.
   */
  #transportError(error: unknown, signal: AbortSignal | undefined, method: ForgePanelMethod, hostId: string): unknown {
    if (signal?.aborted === true) return error
    if (error instanceof ForgePanelNativeFailure) return nativeFailure({ code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) })
    if (error instanceof RemoteProtocolError) {
      // A native refusal already came through as an outcome. Internal protocol
      // failures here are the waypoint agent failing to relay a native result;
      // they become our transport failure. Every other protocol failure keeps
      // its existing code: it is neither a native business error nor a drop.
      if (error.code === 'internal') {
        return this.#unavailable('transport-failed', 'transport-failed', { message: error.message }, error)
      }
      return error
    }
    this.#ctx.logger.warn('dsh-waypoint: forgePanel/%s transport failed on %s: %s', method, hostId, error instanceof Error ? error.message : String(error))
    return this.#unavailable('transport-failed', 'transport-failed', { message: error instanceof Error ? error.message : String(error) }, error)
  }

  /**
   * Open one native watch for a mirror as an async iterable.
   *
   * The first native refusal (HTTP JSON 200) is thrown before any frame and
   * becomes the native RemoteError. A failure after any frame has reached the
   * browser ends the iterable with no synthetic error frame; the native source
   * marks its panel disconnected and its own client may reopen the stream.
   * Cancellation aborts only this subscription.
   */
  async *watch(localSessionId: string, method: ForgePanelMethod, args: Readonly<Record<string, unknown>>, signal: AbortSignal): AsyncGenerator<unknown> {
    const target = await this.#remote(localSessionId, method)
    if (signal.aborted) return
    const client = this.#client(target.hostId)
    const request: ForgePanelRequest = { method, args: args as ForgePanelRequest['args'] }
    const iterable = client.watchForgePanel(target.remoteSessionId, request, signal)
    let emitted = false
    try {
      for await (const frame of iterable) {
        emitted = true
        yield frame
      }
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof ForgePanelNativeFailure) {
        if (emitted) return
        throw nativeFailure({ code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) })
      }
      if (emitted) {
        this.#ctx.logger.warn('dsh-waypoint: forgePanel/%s watch ended after frames on %s: %s', method, target.hostId, error instanceof Error ? error.message : String(error))
        return
      }
      const mapped = this.#transportError(error, signal, method, target.hostId)
      throw mapped
    }
  }
}

export { nativeFailure }
