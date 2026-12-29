/**
 * Staged uploads for browser-authored subagent continuations.
 *
 * DSH refuses two things a mirrored child's continuation needs, and both are
 * upstream facts this plugin does not change: its browser `fileUploads` service
 * refuses to stage under a Session whose origin is `subagent`, and its client
 * `Session.prompt` refuses a `file` part for a subagent address. The browser
 * bridge therefore stages bytes through this plugin's own table and sends only
 * the stripped content; the host puts each staged attachment back at the
 * position it originally held before the shared planner runs.
 *
 * Receipts live under `(localChildId, receiptId)` and positions under
 * `(localChildId, requestId)`. Both tables are bounded and evict their oldest
 * entry, so a browser that stages a file and never sends it cannot grow this
 * process without limit; a request that is sent or discarded clears its own
 * entries.
 *
 * @module dsh-waypoint/mirror/subagent-staging
 */

import type { PlannedStagedAttachment } from './content-plan.ts'

/** One staged upload's original index in a continuation's content array. */
export interface StagedPromptPosition {
  readonly index: number
  readonly receiptId: string
}

/** Most staged receipts kept across every mirrored child. */
const MAX_STAGED_RECEIPTS = 256

/** Most registered request associations kept across every mirrored child. */
const MAX_STAGED_ASSOCIATIONS = 128

/** Bounded in-memory staging tables for mirrored subagent uploads. */
export class SubagentAttachmentStaging {
  readonly #receipts = new Map<string, PlannedStagedAttachment>()
  readonly #associations = new Map<string, readonly StagedPromptPosition[]>()

  /**
   * Record one staged attachment under its receipt id.
   *
   * @param localChildId - mirrored child Session the upload targets.
   * @param receiptId - opaque id the browser will cite in its prompt.
   * @param attachment - local attachment reference plus display name.
   */
  stageReceipt(
    localChildId: string,
    receiptId: string,
    attachment: PlannedStagedAttachment,
  ): void {
    this.#receipts.set(stagingKey(localChildId, receiptId), attachment)
    evictOldest(this.#receipts, MAX_STAGED_RECEIPTS)
  }

  /**
   * Look up one staged attachment.
   *
   * @param localChildId - mirrored child Session that owns the upload.
   * @param receiptId - receipt id the prompt cites.
   * @returns the staged attachment, or undefined when it never existed or was cleared.
   */
  receipt(localChildId: string, receiptId: string): PlannedStagedAttachment | undefined {
    return this.#receipts.get(stagingKey(localChildId, receiptId))
  }

  /**
   * Record where a browser continuation's staged files belong in its content.
   *
   * @param localChildId - mirrored child Session the prompt targets.
   * @param requestId - prompt identity the continuation carries.
   * @param parts - original positions with their receipts.
   */
  associate(
    localChildId: string,
    requestId: string,
    parts: readonly StagedPromptPosition[],
  ): void {
    this.#associations.set(stagingKey(localChildId, requestId), [...parts])
    evictOldest(this.#associations, MAX_STAGED_ASSOCIATIONS)
  }

  /**
   * Read the positions registered for one continuation without consuming them.
   *
   * @param localChildId - mirrored child Session the prompt targets.
   * @param requestId - prompt identity the continuation carries.
   * @returns the positions in registration order, or undefined when none were registered.
   */
  association(localChildId: string, requestId: string): readonly StagedPromptPosition[] | undefined {
    return this.#associations.get(stagingKey(localChildId, requestId))
  }

  /**
   * Clear one request's association and the receipts it cited.
   *
   * @param localChildId - mirrored child Session the prompt targeted.
   * @param requestId - prompt identity to clear.
   */
  discard(localChildId: string, requestId: string): void {
    const key = stagingKey(localChildId, requestId)
    const positions = this.#associations.get(key)
    this.#associations.delete(key)
    if (positions === undefined) return
    for (const position of positions) {
      this.#receipts.delete(stagingKey(localChildId, position.receiptId))
    }
  }

  /**
   * Drop every staged entry belonging to one child Session.
   *
   * @param localChildId - mirrored child Session being removed.
   */
  forget(localChildId: string): void {
    const prefix = `${localChildId}\u0000`
    for (const key of [...this.#receipts.keys()]) {
      if (key.startsWith(prefix)) this.#receipts.delete(key)
    }
    for (const key of [...this.#associations.keys()]) {
      if (key.startsWith(prefix)) this.#associations.delete(key)
    }
  }
}

/** One table key scoped by child Session. */
function stagingKey(localChildId: string, id: string): string {
  return `${localChildId}\u0000${id}`
}

/** Keep a Map at or below a cap by dropping its oldest inserted entries. */
function evictOldest(map: Map<string, unknown>, limit: number): void {
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) return
    map.delete(oldest)
  }
}
