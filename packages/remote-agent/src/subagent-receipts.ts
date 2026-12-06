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
 * none, which `observe`/`close` report as `undefined` so the route can answer
 * `subagent/unknown-child` instead of inventing a state.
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

/** One receipt: who owns the child, the activation itself, and how it ended. */
interface Receipt {
  readonly parentSessionId: string
  readonly activation: ForwardedSubagentActivation
  /** Set once the activation's own result settled. */
  outcome?: SubagentResultValue
  /** Set when DSH lost the capture, or reported a reason this release cannot carry. */
  captureFailure?: string
}

/**
 * How many receipts one process keeps.
 *
 * Receipts are tiny, but a long-lived host starts many children, so the map is
 * bounded. Eviction is oldest-first and can only lose an activation's *handle*:
 * the child Session itself lives on, and the mirror still reads its log.
 */
export const SUBAGENT_RECEIPT_LIMIT = 256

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

  /**
   * Keep the activation a start created.
   *
   * The result is captured here, where DSH computes it: attaching in the request
   * would make `observe` wait for teardown, and a request that waits is a request
   * that times out.
   * @param parentSessionId - Session that owns the child.
   * @param activation - what the runtime answered the start with.
   */
  record(parentSessionId: string, activation: ForwardedSubagentActivation): void {
    const childId = String(activation.childId)
    const receipt: Receipt = { parentSessionId, activation }
    // Re-inserting moves the entry to the newest position, so eviction below
    // keeps discarding the least recently started handle.
    this.#receipts.delete(childId)
    this.#receipts.set(childId, receipt)
    while (this.#receipts.size > SUBAGENT_RECEIPT_LIMIT) {
      const oldest = this.#receipts.keys().next()
      if (oldest.done === true) break
      this.#receipts.delete(oldest.value)
    }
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
    const receipt = this.#owned(parentSessionId, childId)
    if (receipt === undefined) return false
    // Rejections travel: DSH's contract says a teardown failure is the caller's to
    // see, and swallowing one here would hide a child that is still running.
    await receipt.activation.dispose()
    return true
  }

  /** The receipt for one child, only when that parent owns it. */
  #owned(parentSessionId: string, childId: string): Receipt | undefined {
    const receipt = this.#receipts.get(childId)
    // Addressed under the parent because the parent owns the activation; a child
    // named through another Session is not this caller's to read or close.
    return receipt !== undefined && receipt.parentSessionId === parentSessionId ? receipt : undefined
  }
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
