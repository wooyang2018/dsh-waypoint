/**
 * The activations this agent started, kept so the parent's owner can observe them.
 *
 * A `SubagentActivation` has two verbs besides its identity, and neither survives
 * a stateless request: `result` is DSH's computed contract value that settles after
 * teardown, and `dispose` closes *that* activation rather than a Session's current
 * turn. A route that started a child and dropped the handle therefore left the
 * caller with nothing but Session-level approximations — a result re-derived from
 * the mirrored log, and a cancel that DSH refuses once the child has finished.
 *
 * Keeping the handle is the whole fix. The registry is deliberately small and
 * in-process: a receipt names a live activation, and a process that restarted has
 * none, which `observe`/`close` report as `unknown` so the route can answer
 * `subagent/unknown-child` instead of inventing a state.
 *
 * Only terminal receipts may be evicted. A running activation is a live DSH
 * object whose `dispose()` is the only way to release it; discarding its handle
 * while it runs makes that release impossible. Capacity is therefore a hard
 * bound checked before a start instead of a silent eviction. Terminal handles
 * leave a small tombstone so repeating `dispose` after natural settlement stays
 * an accepted no-op rather than being mistaken for a lost running activation.
 *
 * @module dsh-waypoint-agent/subagent-receipts
 */
import type {
  SubagentObservation,
  SubagentResultValue,
  SubagentStopReason,
} from '@dsh-waypoint/protocol'

/** The activation a start created, as far as this registry needs it. */
export interface ForwardedSubagentActivation {
  readonly childId: unknown
  readonly name: unknown
  readonly messageId?: unknown
  readonly result: Promise<unknown>
  dispose(): Promise<void>
}

/** One reservation for an activation about to be started. */
export interface SubagentReceiptReservation {
  readonly parentSessionId: string
}

/** Raised when the bounded receipt table has no room for another activation. */
export class SubagentReceiptCapacityError extends Error {
  constructor(limit: number) {
    super(`this process holds ${String(limit)} unreleased subagent activations; wait for one to finish or close it, then retry`)
    this.name = 'SubagentReceiptCapacityError'
  }
}

/** One receipt: who owns the child, the activation itself, and how it ended. */
interface Receipt {
  readonly parentSessionId: string
  readonly activation: ForwardedSubagentActivation
  /** Set once the activation's own result settled. */
  outcome?: SubagentResultValue
  /** Set when DSH lost the capture, or reported a reason this release cannot carry. */
  captureFailure?: string
  /** True once a caller's `dispose()` completed for this handle. */
  closedByCaller?: boolean
}

/**
 * How many receipts and reservations one process keeps.
 *
 * A long-lived host starts many children, so the table is bounded. Eviction is
 * oldest-first among terminal receipts only: an active activation is a DSH
 * object this process must keep until its `result` settles or `dispose()`
 * completes. A full table refuses a new start before the runtime is called.
 */
export const SUBAGENT_RECEIPT_LIMIT = 256

/**
 * Terminal handles remembered after their receipt is evicted.
 *
 * `dispose` on an already-finished activation is an accepted no-op. This table
 * keeps that promise for recently settled children once their full receipt had to
 * be evicted; a missing receipt is still unknown, never synthesized as released.
 */
export const SUBAGENT_CLOSED_TOMBSTONE_LIMIT = 1024

/** Stop reasons this release can carry over the wire. */
const STOP_REASONS: ReadonlySet<SubagentStopReason> = new Set([
  'completed',
  'aborted',
  'error',
  'max-tokens',
  'refusal',
])

/** The activation handles this process has started, oldest first. */
export class SubagentReceipts {
  readonly #receipts = new Map<string, Receipt>()
  readonly #reservations = new Set<SubagentReceiptReservation>()
  readonly #tombstones = new Map<string, true>()

  /**
   * Reserve one place for an activation that is about to start.
   *
   * Only terminal receipts are evicted to make room. When every retained handle
   * is still active the reservation fails before the runtime creates a child, so
   * capacity refusal never leaves an unowned running activation behind.
   * @param parentSessionId - Session that will own the child.
   * @returns a reservation to pass to {@link record}, or to {@link release} when the start fails.
   * @throws SubagentReceiptCapacityError when no room can be made.
   */
  reserve(parentSessionId: string): SubagentReceiptReservation {
    this.#evictTerminalForRoom(1)
    if (this.#receipts.size + this.#reservations.size >= SUBAGENT_RECEIPT_LIMIT) {
      throw new SubagentReceiptCapacityError(SUBAGENT_RECEIPT_LIMIT)
    }
    const reservation: SubagentReceiptReservation = { parentSessionId }
    this.#reservations.add(reservation)
    return reservation
  }

  /**
   * Drop one in-flight reservation whose start did not create an activation.
   * @param reservation - the ticket returned by {@link reserve}.
   */
  release(reservation: SubagentReceiptReservation): void {
    this.#reservations.delete(reservation)
  }

  /**
   * Keep the activation a start created, consuming its reservation when given.
   * A direct caller without a prior reservation still gets the capacity check.
   *
   * The result is captured here, where DSH computes it: attaching in the request
   * would make `observe` wait for teardown, and a request that waits is a request
   * that times out.
   * @param parentSessionId - Session that owns the child.
   * @param activation - what the runtime answered the start with.
   * @param reservation - the place reserved before the runtime call, if any.
   */
  record(
    parentSessionId: string,
    activation: ForwardedSubagentActivation,
    reservation?: SubagentReceiptReservation,
  ): void {
    if (reservation === undefined) reservation = this.reserve(parentSessionId)
    if (reservation.parentSessionId !== parentSessionId || !this.#reservations.delete(reservation)) {
      throw new Error('subagent receipt reservation is no longer valid; the activation was not recorded')
    }
    const childId = String(activation.childId)
    const receipt: Receipt = { parentSessionId, activation }
    // Re-inserting moves the entry to the newest position, so eviction below
    // keeps discarding the least recently started handle.
    this.#receipts.delete(childId)
    this.#receipts.set(childId, receipt)
    void activation.result.then(
      (result: unknown) => { receipt.outcome = subagentResultValue(result, receipt) },
      (error: unknown) => { receipt.captureFailure = messageOf(error) },
    )
  }

  /**
   * Report one activation, when this process still holds it for that parent.
   * @param parentSessionId - Session the caller addresses the child through.
   * @param childId - the child Session id the start answered with.
   * @returns the observation, or undefined when no receipt is addressable.
   */
  observe(parentSessionId: string, childId: string): SubagentObservation | undefined {
    const receipt = this.#owned(parentSessionId, childId)
    if (receipt === undefined) return undefined
    if (receipt.outcome !== undefined) return { state: 'settled', result: receipt.outcome }
    if (receipt.captureFailure !== undefined) return { state: 'failed', message: receipt.captureFailure }
    return { state: 'running' }
  }

  /**
   * Close one activation — `activation.dispose()`, memoized by DSH itself.
   * @param parentSessionId - Session the caller addresses the child through.
   * @param childId - the child Session id the start answered with.
   * @returns whether a receipt was addressable; false means nothing to close.
   */
  async close(parentSessionId: string, childId: string): Promise<boolean> {
    const outcome = await this.closeActivation(parentSessionId, childId)
    return outcome !== 'unknown'
  }

  /**
   * Close one activation with an outcome a caller can act on.
   *
   * `disposed` is a handle this process actually closed. `terminal` is a handle
   * already finished (or already closed) whose receipt has been compacted to a
   * tombstone: no live object remains, so `dispose` is the accepted no-op DSH
   * promises. `unknown` means this process holds no handle and no terminal proof
   * — the release outcome cannot be confirmed.
   * @param parentSessionId - Session that owns the child.
   * @param childId - child Session id the start answered with.
   * @returns which kind of close this was.
   */
  async closeActivation(
    parentSessionId: string,
    childId: string,
  ): Promise<'disposed' | 'terminal' | 'unknown'> {
    const receipt = this.#owned(parentSessionId, childId)
    if (receipt === undefined) {
      return this.#tombstones.has(tombstoneKey(parentSessionId, childId)) ? 'terminal' : 'unknown'
    }
    if (receipt.closedByCaller === true) return 'terminal'
    // Rejections travel: DSH's contract says a teardown failure is the caller's to
    // see, and swallowing one here would hide a child that is still running.
    await receipt.activation.dispose()
    receipt.closedByCaller = true
    return 'disposed'
  }

  /** The receipt for one child, only when that parent owns it. */
  #owned(parentSessionId: string, childId: string): Receipt | undefined {
    const receipt = this.#receipts.get(childId)
    // Addressed under the parent because the parent owns the activation; a child
    // named through another Session is not this caller's to read or close.
    return receipt !== undefined && receipt.parentSessionId === parentSessionId ? receipt : undefined
  }

  /** Whether a receipt's activation has ended or already been closed by a caller. */
  #terminal(receipt: Receipt): boolean {
    return receipt.outcome !== undefined || receipt.captureFailure !== undefined || receipt.closedByCaller === true
  }

  /**
   * Evict oldest terminal receipts until `needed` more places exist, or nothing
   * eligible is left. Active receipts and pending reservations are never
   * candidates; a pending reservation is counted exactly like a held handle.
   */
  #evictTerminalForRoom(needed: number): void {
    for (const [childId, receipt] of this.#receipts) {
      if (this.#receipts.size + this.#reservations.size + needed <= SUBAGENT_RECEIPT_LIMIT) return
      if (!this.#terminal(receipt)) continue
      this.#receipts.delete(childId)
      this.#rememberTerminal(receipt.parentSessionId, childId)
    }
  }

  /** Remember a recently evicted terminal handle, bounded oldest-first. */
  #rememberTerminal(parentSessionId: string, childId: string): void {
    const key = tombstoneKey(parentSessionId, childId)
    this.#tombstones.delete(key)
    this.#tombstones.set(key, true)
    while (this.#tombstones.size > SUBAGENT_CLOSED_TOMBSTONE_LIMIT) {
      const oldest = this.#tombstones.keys().next()
      if (oldest.done === true) break
      this.#tombstones.delete(oldest.value)
    }
  }
}

function tombstoneKey(parentSessionId: string, childId: string): string {
  return `${parentSessionId}\u0000${childId}`
}

/**
 * Translate DSH's result into the wire shape, or record why it cannot be carried.
 *
 * The result object is `{ output, structured?, stopReason }`; `output` passes
 * through as data because the content-block union grows with DSH, but the stop
 * reason is checked against this release's set. A reason outside it becomes a
 * capture failure rather than a guess: reporting an unreadable stop as `error`
 * would tell a caller its child failed when it may have completed.
 *
 * @param result - whatever the activation's result resolved with.
 * @param receipt - receipt to record an unreadable value on.
 * @returns the value to publish, when it is readable.
 */
function subagentResultValue(result: unknown, receipt: Receipt): SubagentResultValue | undefined {
  const record = typeof result === 'object' && result !== null ? result as Record<string, unknown> : undefined
  const stopReason = record?.stopReason
  if (!STOP_REASONS.has(stopReason as SubagentStopReason)) {
    receipt.captureFailure = `the host reported a stop reason this plugin cannot carry: ${String(stopReason)}`
    return undefined
  }
  const output = Array.isArray(record?.output) ? record.output : []
  return {
    output,
    stopReason: stopReason as SubagentStopReason,
    ...record?.structured === undefined ? {} : { structured: record.structured },
  }
}

/** One error's message, for a note that must survive a non-Error rejection. */
function messageOf(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message
  return String(error)
}
