/**
 * Per-connection reconciliation of the managed official DSH bundles.
 *
 * `RemoteHostsService.#doConnect` calls the coordinator after native health
 * and the existing agent/model reconciliation, before publishing the host as
 * connected. A host whose effective `autoProvision` is true is checked on
 * each explicit connection attempt; false never calls the ensure route.
 *
 * Restart authorization is a single host-level budget for one explicit
 * connection cycle, shared by Forge and Timeline. The automatic retry timers
 * and the reconnect that follows the coordinator's own restart stay in that
 * cycle and cannot spend another restart. A health tick never enters here.
 * Disconnect/removal deletes the cycle; explicit connect begins a fresh one.
 *
 * Timeline can also be reconciled on demand from the mirror's forwarded
 * timeline edit when the remote service is not ready yet. That path is
 * single-flight, happens at most once per cycle, and never restarts the host.
 * A result of `manually-disabled` from the remote ledger is preserved for the
 * cycle and is never turned into another native enable call.
 *
 * This module has no timers, files or profile access. All writes are the
 * remote native plugin manager's operations reached through the protocol
 * client's `ensureManagedBundle`.
 *
 * @module dsh-waypoint/remote/bundle-enable
 */

import type {
  AgentCapability,
  HostInfo,
  ManagedBundleEnsureResult,
  ManagedBundleId,
} from '@dsh-waypoint/protocol'

/** Per-connection inputs and logging for managed bundle checks. */
export interface BundleEnableContext {
  readonly remoteStart: 'systemd' | 'nohup' | 'none'
  readonly log: { warn(...args: unknown[]): void }
}

/** Why a managed bundle is not ready on this connection. */
export type ManagedBundleProblem =
  | { readonly kind: 'unavailable'; readonly result: Extract<ManagedBundleEnsureResult, { readonly status: 'unavailable' }> }
  | { readonly kind: 'manually-disabled'; readonly result: Extract<ManagedBundleEnsureResult, { readonly status: 'manually-disabled' }> }
  | {
    readonly kind: 'restart-required'
    readonly result: Extract<ManagedBundleEnsureResult, { readonly status: 'restart-required' }>
    readonly blockedBy: 'none' | 'used' | 'failed' | 'on-demand'
    readonly failure?: string
  }
  | { readonly kind: 'transport'; readonly message: string }

/** Current cycle state of one managed bundle. */
export type ManagedBundleAvailability =
  | { readonly status: 'ready' }
  | { readonly status: 'not-managed' }
  | { readonly status: 'unavailable'; readonly problem: ManagedBundleProblem }

/** Availability viewed from one host connection. */
export type HostBundleAvailability = ManagedBundleAvailability | { readonly status: 'not-connected' }

/** Forge's public availability shape. */
export type ForgeAvailability = HostBundleAvailability

/** Forge's problem shape. */
export type ForgeEnsureProblem = ManagedBundleProblem

/** Distinguishes a completed connection-time check from a reconnect request. */
export type BundleEnterResult =
  | { readonly kind: 'ready' }
  | { readonly kind: 'restarted' }
  | { readonly kind: 'restart-failed' }
  | { readonly kind: 'continue' }

/** Legacy alias used by the Forge connection coordinator. */
export type ForgeEnterResult = BundleEnterResult

/** What a forwarded Timeline edit learns about its on-demand reconcile. */
export type OnDemandEnsureOutcome =
  | { readonly status: 'ready' }
  | { readonly status: 'not-managed' }
  | { readonly status: 'manually-disabled'; readonly site: 'bundle' | 'row'; readonly message: string }
  | {
    readonly status: 'unavailable'
    readonly reason: 'restart-required' | 'native-unavailable' | 'transport'
    readonly message: string
  }

/** Only the protocol call this coordinator needs from a connected agent. */
export type BundleEnsureClient = {
  ensureManagedBundle(bundle: ManagedBundleId, signal?: AbortSignal): Promise<ManagedBundleEnsureResult>
}

interface BundleState {
  state: ManagedBundleAvailability
  /** Whether the at-most-once on-demand path already ran in this cycle. */
  onDemandTried: boolean
  inFlight: Promise<void> | undefined
}

interface Cycle {
  autoProvision: boolean
  /** The single automatic restart already authorized in this explicit cycle. */
  restartUsed: boolean
  bundles: Map<ManagedBundleId, BundleState>
}

const MANAGED_IDS: readonly ManagedBundleId[] = ['forge', 'timeline']

function freshBundleState(): BundleState {
  return { state: { status: 'not-managed' }, onDemandTried: false, inFlight: undefined }
}

function outcomeOf(state: ManagedBundleAvailability): OnDemandEnsureOutcome {
  if (state.status === 'ready') return { status: 'ready' }
  if (state.status === 'not-managed') return { status: 'not-managed' }
  const problem = state.problem
  if (problem.kind === 'manually-disabled') {
    return { status: 'manually-disabled', site: problem.result.site, message: problem.result.message }
  }
  if (problem.kind === 'restart-required') {
    return {
      status: 'unavailable',
      reason: 'restart-required',
      message: problem.failure ?? `the remote DSH must be restarted before the bundle serves (${problem.result.restartReason})`,
    }
  }
  if (problem.kind === 'transport') return { status: 'unavailable', reason: 'transport', message: problem.message }
  return { status: 'unavailable', reason: 'native-unavailable', message: problem.result.message }
}

/** Owns per-host current-cycle observations for the lifetime of RemoteHostsService. */
export class ManagedBundleEnableCoordinator {
  readonly #ctx: BundleEnableContext
  readonly #cycles = new Map<string, Cycle>()

  constructor(ctx: BundleEnableContext) {
    this.#ctx = ctx
  }

  /** Current connection-time state of one managed bundle. */
  bundleAvailability(hostId: string, bundle: ManagedBundleId): ManagedBundleAvailability {
    const cycle = this.#cycles.get(hostId)
    if (cycle === undefined || !cycle.autoProvision) return { status: 'not-managed' }
    return cycle.bundles.get(bundle)?.state ?? { status: 'not-managed' }
  }

  /** Current connection-time Forge state, kept as the Forge adapter's port. */
  availability(hostId: string): ManagedBundleAvailability {
    return this.bundleAvailability(hostId, 'forge')
  }

  /** Disconnect/removal drops both observations and the restart budget. */
  forget(hostId: string): void {
    this.#cycles.delete(hostId)
  }

  /** Whether this explicit connection cycle already spent its one restart. */
  restartSpent(hostId: string): boolean {
    return this.#cycles.get(hostId)?.restartUsed === true
  }

  /**
   * Publish an on-demand ready observation into the connection's health so
   * capability gates that still hold an older host info snapshot see the
   * freshly enabled service before the bridge sends its one retry.
   */
  applyOnDemandHealth(health: HostInfo | null | undefined, bundle: ManagedBundleId, capability: AgentCapability, onDemand: OnDemandEnsureOutcome): HostInfo | null | undefined {
    if (onDemand.status !== 'ready' || health === undefined || health === null) return health
    if (bundle === 'timeline' && capability === 'session.timeline' && !health.capabilities.includes(capability)) {
      return { ...health, capabilities: [...health.capabilities, capability] }
    }
    if (bundle === 'forge' && !health.capabilities.includes(capability)) {
      return { ...health, capabilities: [...health.capabilities, capability] }
    }
    return health
  }

  /** Drop a live capability when a native call proves its service disappeared. */
  withdrawCapability(hostId: string, health: HostInfo | undefined, capability: AgentCapability): HostInfo | undefined {
    if (health === undefined || !health.capabilities.includes(capability)) return health
    void hostId
    return { ...health, capabilities: health.capabilities.filter(item => item !== capability) }
  }

  /** Process teardown drops every host's ephemeral state. */
  dispose(): void {
    this.#cycles.clear()
  }

  /**
   * Reconcile the managed bundles in fixed order for one connected agent.
   * `fresh` is true only for an explicit connection cycle; automatic reconnects
   * reuse the existing cycle and its spent restart authorization.
   */
  async reconcile(
    hostId: string,
    autoProvision: boolean,
    fresh: boolean,
    client: BundleEnsureClient,
    bundles: readonly ManagedBundleId[],
    restart: () => Promise<void>,
  ): Promise<BundleEnterResult> {
    const existing = fresh ? undefined : this.#cycles.get(hostId)
    const cycle: Cycle = existing ?? { autoProvision: false, restartUsed: false, bundles: new Map() }
    if (existing === undefined) this.#cycles.set(hostId, cycle)
    cycle.autoProvision = autoProvision
    if (!autoProvision) {
      for (const id of MANAGED_IDS) {
        const bundle = cycle.bundles.get(id) ?? freshBundleState()
        bundle.state = { status: 'not-managed' }
        cycle.bundles.set(id, bundle)
      }
      return { kind: 'continue' }
    }
    let allReady = true
    for (const id of bundles) {
      const bundle = cycle.bundles.get(id) ?? freshBundleState()
      cycle.bundles.set(id, bundle)
      const previous = bundle.state
      let result: ManagedBundleEnsureResult
      try {
        result = await client.ensureManagedBundle(id)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.#ctx.log.warn('dsh-waypoint: %s ensure on %s failed: %s', id, hostId, message)
        bundle.state = { status: 'unavailable', problem: { kind: 'transport', message } }
        allReady = false
        continue
      }
      if (result.status === 'ready') {
        bundle.state = { status: 'ready' }
        continue
      }
      // A reported restart-script failure is not replaced by the next native
      // read: a transient answer after it must not erase the actionable failure
      // or turn it into a fresh authorization. Only a ready answer recovers.
      if (cycle.restartUsed
        && previous.status === 'unavailable'
        && previous.problem.kind === 'restart-required'
        && previous.problem.blockedBy === 'failed') {
        allReady = false
        continue
      }
      if (result.status === 'unavailable') {
        bundle.state = { status: 'unavailable', problem: { kind: 'unavailable', result } }
        allReady = false
        continue
      }
      if (result.status === 'manually-disabled') {
        bundle.state = { status: 'unavailable', problem: { kind: 'manually-disabled', result } }
        allReady = false
        continue
      }
      // The native manager saved the selection but cannot serve it until restart.
      if (cycle.restartUsed) {
        bundle.state = { status: 'unavailable', problem: { kind: 'restart-required', result, blockedBy: 'used' } }
        allReady = false
        continue
      }
      if (this.#ctx.remoteStart === 'none') {
        bundle.state = { status: 'unavailable', problem: { kind: 'restart-required', result, blockedBy: 'none' } }
        allReady = false
        continue
      }
      // Spend the one host-level authorization before attempting the restart.
      // A failed script or a lost tunnel cannot authorize another.
      cycle.restartUsed = true
      this.#ctx.log.warn(
        'dsh-waypoint: %s on %s requires a restart after the native manager saved it (%s); authorized one restart for this connection cycle',
        id,
        hostId,
        result.restartReason,
      )
      try {
        await restart()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        bundle.state = { status: 'unavailable', problem: { kind: 'restart-required', result, blockedBy: 'failed', failure: message } }
        return { kind: 'restart-failed' }
      }
      bundle.state = { status: 'unavailable', problem: { kind: 'restart-required', result, blockedBy: 'used' } }
      return { kind: 'restarted' }
    }
    return allReady ? { kind: 'ready' } : { kind: 'continue' }
  }

  /**
   * Compatibility entry for the Forge-only connection call site and its tests.
   * New code uses {@link reconcile}.
   */
  async enter(
    hostId: string,
    autoProvision: boolean,
    fresh: boolean,
    client: BundleEnsureClient,
    restart: () => Promise<void>,
  ): Promise<BundleEnterResult> {
    return await this.reconcile(hostId, autoProvision, fresh, client, ['forge'], restart)
  }

  /**
   * Reconcile one managed bundle from a forwarded feature request. No restart
   * is authorized here: the result is cached for the cycle and the caller
   * receives a named outcome. Concurrent callers join the same native attempt.
   */
  async ensureOnDemand(hostId: string, bundle: ManagedBundleId, client: BundleEnsureClient): Promise<OnDemandEnsureOutcome> {
    const cycle = this.#cycles.get(hostId)
    if (cycle === undefined || !cycle.autoProvision) return { status: 'not-managed' }
    const state = cycle.bundles.get(bundle) ?? freshBundleState()
    cycle.bundles.set(bundle, state)
    if (state.state.status === 'ready') return { status: 'ready' }
    if (state.inFlight !== undefined) {
      await state.inFlight
      return outcomeOf(state.state)
    }
    if (state.onDemandTried) return outcomeOf(state.state)
    state.onDemandTried = true
    const pending = (async () => {
      let result: ManagedBundleEnsureResult
      try {
        result = await client.ensureManagedBundle(bundle, undefined)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        state.state = { status: 'unavailable', problem: { kind: 'transport', message } }
        return
      }
      if (result.status === 'ready') {
        state.state = { status: 'ready' }
      } else if (result.status === 'unavailable') {
        state.state = { status: 'unavailable', problem: { kind: 'unavailable', result } }
      } else if (result.status === 'manually-disabled') {
        state.state = { status: 'unavailable', problem: { kind: 'manually-disabled', result } }
      } else {
        // Never authorized to restart the host from inside a user request.
        state.state = { status: 'unavailable', problem: { kind: 'restart-required', result, blockedBy: 'on-demand' } }
      }
    })()
    state.inFlight = pending
    try {
      await pending
    } finally {
      if (state.inFlight === pending) state.inFlight = undefined
    }
    return outcomeOf(state.state)
  }
}
