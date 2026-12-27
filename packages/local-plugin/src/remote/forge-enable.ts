/**
 * Per-connection reconciliation of the remote official Forge bundle.
 *
 * `RemoteHostsService.#doConnect` asks this coordinator only after native
 * health and the existing agent/model reconciliation, and before publishing the
 * host as connected. A host whose effective autoProvision is true is checked on
 * each connection attempt; false never calls the ensure route.
 *
 * Restart authorization lasts for one explicit connection cycle. The automatic
 * retry timers and the reconnect that follows the coordinator's own restart
 * stay in that cycle and cannot spend another restart. A health tick never
 * enters here. Disconnect/removal deletes the cycle; explicit connect and the
 * explicit maintenance actions begin fresh ones.
 *
 * This module has no timers, files or profile access. All writes are the native
 * plugin manager's list/set operations on the remote, reached through ensureForgeBundle.
 *
 * @module dsh-waypoint/remote/forge-enable
 */

import type { ForgeEnsureResult } from '@dsh-waypoint/protocol'
import type { ForgeAvailability } from './forge.ts'

/** Per-connection inputs and logging for the native Forge check. */
export interface ForgeEnableContext {
  readonly remoteStart: 'systemd' | 'nohup' | 'none'
  readonly log: { warn(...args: unknown[]): void }
}

/** Distinguishes a completed ready check from a reconnect request. */
export type ForgeEnterResult =
  | { readonly kind: 'ready' }
  | { readonly kind: 'restarted' }
  | { readonly kind: 'restart-failed' }
  | { readonly kind: 'continue' }

interface Cycle {
  autoProvision: boolean
  /** The single automatic restart already authorized in this explicit cycle. */
  restartUsed: boolean
  outcome: Exclude<ForgeAvailability, { readonly status: 'not-connected' }>
}

/** Only the one protocol call this coordinator needs from a connected agent. */
export interface ForgeEnsureClient {
  ensureForgeBundle(): Promise<ForgeEnsureResult>
}

/** Owns per-host current-cycle observations for the lifetime of RemoteHostsService. */
export class ForgeEnableCoordinator {
  readonly #ctx: ForgeEnableContext
  readonly #cycles = new Map<string, Cycle>()

  constructor(ctx: ForgeEnableContext) {
    this.#ctx = ctx
  }

  /**
   * Current connection-time Forge state. A missing cycle is not managed: the
   * service separately checks whether the host is connected before reading it.
   */
  availability(hostId: string): Exclude<ForgeAvailability, { readonly status: 'not-connected' }> | { readonly status: 'not-managed' } {
    const cycle = this.#cycles.get(hostId)
    if (cycle === undefined || !cycle.autoProvision) return { status: 'not-managed' }
    return cycle.outcome
  }

  /** Disconnect/removal drops both the result and the restart budget. */
  forget(hostId: string): void {
    this.#cycles.delete(hostId)
  }

  /** Whether this explicit connection cycle already spent its one restart. */
  restartSpent(hostId: string): boolean {
    return this.#cycles.get(hostId)?.restartUsed === true
  }

  /** Process teardown drops every host's ephemeral Forge state. */
  dispose(): void {
    this.#cycles.clear()
  }

  /**
   * Check one connected agent. `fresh` is true only for an explicit connection
   * cycle; automatic reconnects omit it and reuse the existing cycle.
   */
  async enter(
    hostId: string,
    autoProvision: boolean,
    fresh: boolean,
    client: ForgeEnsureClient,
    restart: () => Promise<void>,
  ): Promise<ForgeEnterResult> {
    const existing = fresh ? undefined : this.#cycles.get(hostId)
    const cycle: Cycle = existing ?? {
      autoProvision: false,
      restartUsed: false,
      outcome: { status: 'not-managed' },
    }
    if (existing === undefined) this.#cycles.set(hostId, cycle)
    cycle.autoProvision = autoProvision
    if (!autoProvision) {
      cycle.outcome = { status: 'not-managed' }
      return { kind: 'continue' }
    }
    let result: ForgeEnsureResult
    try {
      result = await client.ensureForgeBundle()
    } catch (error) {
      this.#ctx.log.warn('dsh-waypoint: Forge ensure on %s failed: %s', hostId, error instanceof Error ? error.message : String(error))
      cycle.outcome = {
        status: 'unavailable',
        problem: { kind: 'transport', message: error instanceof Error ? error.message : String(error) },
      }
      return { kind: 'continue' }
    }
    if (result.status === 'ready') {
      cycle.outcome = { status: 'ready' }
      return { kind: 'ready' }
    }
    // A reported script failure is not replaced by the next native read: a
    // transient unavailable/restart-required answer after it must not erase
    // the actionable failure or turn it into a fresh authorization. Only a
    // genuinely ready answer above recovers this spent cycle.
    if (cycle.restartUsed
      && cycle.outcome.status === 'unavailable'
      && cycle.outcome.problem.kind === 'restart-required'
      && cycle.outcome.problem.blockedBy === 'failed') {
      return { kind: 'continue' }
    }
    if (result.status === 'unavailable') {
      cycle.outcome = { status: 'unavailable', problem: { kind: 'unavailable', result } }
      return { kind: 'continue' }
    }
    // The native manager saved the selection but cannot serve it until restart.
    if (cycle.restartUsed) {
      cycle.outcome = {
        status: 'unavailable',
        problem: { kind: 'restart-required', result, blockedBy: 'used' },
      }
      return { kind: 'continue' }
    }
    if (this.#ctx.remoteStart === 'none') {
      cycle.outcome = {
        status: 'unavailable',
        problem: { kind: 'restart-required', result, blockedBy: 'none' },
      }
      return { kind: 'continue' }
    }
    // Spend the one authorization before attempting the restart. A failed
    // script or a lost tunnel and its automatic retry cannot authorize another.
    cycle.restartUsed = true
    this.#ctx.log.warn(
      'dsh-waypoint: Forge on %s requires a restart after the native manager saved it (%s); authorized one restart for this connection cycle',
      hostId,
      result.restartReason,
    )
    try {
      await restart()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      cycle.outcome = {
        status: 'unavailable',
        problem: { kind: 'restart-required', result, blockedBy: 'failed', failure: message },
      }
      return { kind: 'restart-failed' }
    }
    cycle.outcome = {
      status: 'unavailable',
      problem: { kind: 'restart-required', result, blockedBy: 'used' },
    }
    return { kind: 'restarted' }
  }
}
