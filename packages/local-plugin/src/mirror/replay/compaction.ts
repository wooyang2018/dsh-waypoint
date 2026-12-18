/**
 * Explicit state machine for one compaction transaction crossing the mirror.
 *
 * DSH requires a successful compaction to have a start, a summary and an end,
 * while a mirror may have to drop a summary whose shadow history never reached
 * this log. That decision spans several events, so it lives in a ledger that
 * both live replay and mount-time recovery drive through the same reducer.
 *
 * @module dsh-waypoint/mirror/replay/compaction
 */

import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

/** Fixed marker that makes a synthetic error end recognizable on a later mount. */
export const SYNTHETIC_COMPACTION_END_ERROR = 'dsh-waypoint: compaction history unavailable'

export interface OpenCompaction {
  readonly compactionId: string
  readonly sourceCommandId?: string
  readonly turn: number | null
}

interface CompactionEventShape {
  readonly type?: unknown
  readonly data?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCheckpoint(event: CompactionEventShape): boolean {
  if (event.type !== 'user/message' || !isRecord(event.data) || !isRecord(event.data.source)) return false
  return event.data.source.kind === 'compact-checkpoint'
}

/** The compaction transaction id an event belongs to, when it names one. */
export function compactionIdOf(event: Pick<RemoteSessionEvent, 'type' | 'data'> | CompactionEventShape): string | undefined {
  const data = event.data
  if (!isRecord(data)) return undefined
  if (typeof event.type === 'string' && event.type.startsWith('compaction/')) {
    return typeof data.compactionId === 'string' && data.compactionId !== '' ? data.compactionId : undefined
  }
  if (!isCheckpoint(event)) return undefined
  const source = data.source
  if (!isRecord(source)) return undefined
  return typeof source.compactionId === 'string' && source.compactionId !== '' ? source.compactionId : undefined
}

/**
 * The remote range a compaction event refers to: a checkpoint's replacement
 * bounds, or a summary/prune's shadowedRange.
 */
export function compactionSpanOf(
  event: Pick<RemoteSessionEvent, 'type' | 'data'> & { readonly surfaceOp?: RemoteSessionEvent['surfaceOp'] },
): { startSeq: number; endSeq: number } | undefined {
  if (isCheckpoint(event)) {
    const op = event.surfaceOp
    if (typeof op !== 'object' || op === null || op.op !== 'replace') return undefined
    if (!Number.isSafeInteger(op.startSeq) || !Number.isSafeInteger(op.endSeq) || op.startSeq > op.endSeq) return undefined
    return { startSeq: op.startSeq, endSeq: op.endSeq }
  }
  if (event.type !== 'compaction/summary' && event.type !== 'compaction/prune') return undefined
  const data = event.data
  if (!isRecord(data) || !isRecord(data.shadowedRange)) return undefined
  const startSeq = data.shadowedRange.start
  const endSeq = data.shadowedRange.end
  if (typeof startSeq !== 'number' || typeof endSeq !== 'number') return undefined
  if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq) || startSeq > endSeq) return undefined
  return { startSeq, endSeq }
}

/** Whether a summary or prune names remote surface nodes not mapped yet. */
export function compactionShadowMissing(
  event: Pick<RemoteSessionEvent, 'type' | 'data'>,
  remoteToLocal: ReadonlyMap<number, number>,
): boolean {
  if (event.type !== 'compaction/summary' && event.type !== 'compaction/prune') return false
  const data = event.data
  if (!isRecord(data) || !Array.isArray(data.shadowedSeqs)) return false
  return data.shadowedSeqs.some(seq => typeof seq === 'number' && Number.isSafeInteger(seq) && !remoteToLocal.has(seq))
}

/**
 * Per-Session compaction state. `active` is the currently open start; ids in
 * `suppressed` were closed synthetically and their remaining events are skipped.
 */
export class CompactionLedger {
  active: OpenCompaction | undefined
  readonly suppressed = new Set<string>()

  /** Rebuild the ledger by replaying the local log through the same transitions. */
  static fromLocalEvents(events: Iterable<CompactionEventShape>): CompactionLedger {
    const ledger = new CompactionLedger()
    for (const event of events) ledger.observe(event)
    return ledger
  }

  /** Apply one event that is now present in the local log. */
  observe(event: CompactionEventShape): void {
    if (!isRecord(event.data) || typeof event.type !== 'string') return
    const data = event.data
    const compactionId = compactionIdOf(event)
    if (compactionId === undefined) return
    if (event.type === 'compaction/start') {
      this.active = {
        compactionId,
        ...typeof data.sourceCommandId === 'string' ? { sourceCommandId: data.sourceCommandId } : {},
        turn: typeof data.turn === 'number' ? data.turn : null,
      }
    } else if (event.type === 'compaction/end') {
      if (data.error === SYNTHETIC_COMPACTION_END_ERROR) this.suppressed.add(compactionId)
      if (this.active?.compactionId === compactionId) this.active = undefined
    }
  }

  isSuppressed(compactionId: string): boolean {
    return this.suppressed.has(compactionId)
  }

  /** Mark a transaction suppressed; returns the open start to close, if any. */
  suppress(compactionId: string): OpenCompaction | undefined {
    this.suppressed.add(compactionId)
    const active = this.active
    return active?.compactionId === compactionId ? active : undefined
  }

  /** Forget the open transaction after its synthetic end was appended. */
  closedSynthetically(): void {
    this.active = undefined
  }
}
