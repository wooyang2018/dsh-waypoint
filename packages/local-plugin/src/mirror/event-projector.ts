/**
 * The rules for moving a mirror's position and the range that position is proved over.
 *
 * A mirrored Session has two logs: the remote one that is authoritative, and the
 * local projection the sidebar renders. Everything that keeps them paired lives on
 * the runtime — the remote→local sequence table, the verified range that table
 * covers, the seqs deliberately not projected, and the per-turn record of where a
 * changed-files announcement landed.
 *
 * **Where the moving happens.** Two independent async loops drive these tables
 * (`#replaySnapshot` under the poll timer, `#followStream` under the SSE stream).
 * The poll path awaits a change-summary fetch and an attachment fetch *between*
 * deciding an event was unprojected and writing `lastSeq`, and the stream path
 * could project the same event during that window — a duplicate projected message
 * and a `lastSeq` written back to a smaller value. The guard is mutual exclusion,
 * not ownership: `ProjectionLock` (see {@link ProjectionLock}) makes one projection
 * step run at a time, and `#projectEvent` re-reads the position inside it.
 *
 * **What stays in the service, deliberately.** `appendRemoteEvent` mutates a
 * `Session`, `#prefetchChanges` reaches a host, and `#appendEvent` additionally
 * drives the running state machine (`#setRunning`). Those are effects and control
 * flow, not projection bookkeeping, so the position advances in the service
 * (`#advancePosition`, `#skipEvent`, `#adoptSnapshotSequence`) after those effects
 * land. This module supplies the pure predicates and the two table moves that have
 * no such dependency.
 *
 * @module dsh-waypoint/mirror/event-projector
 */

import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import type { MirrorRuntime } from './types.ts'

/**
 * Extend the verified replay range over one remote event this mount consumed.
 *
 * `replayWindow` bounds what a fork boundary and a replacement span are proved
 * against, and the table a re-attach restores ends at the newest event the restore
 * could verify. Everything this mount consumes afterwards has been proved by
 * construction, so the range has to grow with it: with the upper end frozen, a
 * fork asked for at a message that arrived after the re-attach fell outside the
 * range and was answered by the "last remote event shown" rule — a cut one turn
 * earlier than the user pointed at, silently — and a remote `/compact` spanning
 * those events was dropped as unprovable.
 *
 * Only a contiguous step extends the range. A gap means the events in between were
 * never seen here (the snapshot skipped ahead, or the log moved), and the range
 * must not start claiming them.
 *
 * @param runtime - mirror that consumed the event.
 * @param remoteSeq - the event's remote seq.
 * @returns true when the range grew.
 */
export function extendReplayWindow(runtime: MirrorRuntime, remoteSeq: number): boolean {
  const window = runtime.replayWindow
  if (window === undefined || remoteSeq !== window.last + 1) return false
  runtime.replayWindow = { first: window.first, last: remoteSeq }
  return true
}

/**
 * Drop every mapping entry at or beyond a gap, keeping the range honest.
 *
 * Every mapping entry at or beyond the gap describes a node the mirror cannot
 * prove is still on the local surface, so it is dropped; the snapshot above the
 * gap rebuilds it. Dropping is what makes this converge instead of oscillating
 * between the same two positions.
 *
 * `changesTurns` is deliberately left alone. It is keyed by LOCAL seq while
 * `nextSeq` is a REMOTE seq, so the two cannot be compared at all, and translating
 * through `remoteToLocalSeq` cannot name an entry to drop either: the entries
 * dropped above are remote events past the gap, and a remote event past the gap was
 * never appended, so no announcement was ever keyed for it. An announcement that
 * did land still has its node in the local log, and a local seq is never reused —
 * so the changed-files card for a turn the transcript already shows survives a
 * realignment.
 *
 * `replayWindow` is reset rather than shifted: the range describes what this mount
 * proved, and after a gap nothing above the gap was proved here. The caller adopts
 * the snapshot's cursor as the new position.
 *
 * @param runtime - mirror being realigned.
 * @param nextSeq - the remote seq the snapshot says comes next.
 */
export function adoptSnapshotSequence(runtime: MirrorRuntime, nextSeq: number): void {
  for (const seq of [...runtime.remoteToLocalSeq.keys()]) {
    if (seq >= nextSeq) runtime.remoteToLocalSeq.delete(seq)
  }
  for (const seq of [...runtime.skippedRemoteSeqs]) {
    if (seq >= nextSeq) runtime.skippedRemoteSeqs.delete(seq)
  }
  // A waiting end frame is keyed by the same remote seq the table above was just
  // cleared of, so it describes a node this mirror can no longer prove it placed.
  // Keeping it would let a re-adopted number emit a stale `end` for a turn that
  // already finished; dropping it is the same decision the two loops above make.
  for (const seq of [...runtime.pendingAssistantEnds.keys()]) {
    if (seq >= nextSeq) runtime.pendingAssistantEnds.delete(seq)
  }
  // A proven historical range is the same kind of claim as the table above: the
  // range says every remote event in it was seen by this mount, and a snapshot
  // jump to a later position leaves the numbering that range described behind.
  // A range that reaches the new position is no longer proved in full, so it is
  // dropped whole rather than trimmed — a partial range would claim events the
  // jump skipped.
  if (runtime.backfilledSpans !== undefined) {
    runtime.backfilledSpans = runtime.backfilledSpans.filter(range => range.last < nextSeq)
  }
  runtime.replayWindow = undefined
}

/**
 * Whether a replacement's remote span lies inside the restored table.
 *
 * `localSpan` takes the intersection with what the table maps, which is the right
 * reading for a table covering the whole log and a wrong one for a restored tail:
 * a span reaching past its start would be replaced only in part, leaving the
 * compacted messages visible beside their summary. Inside the window the table is
 * complete, so the intersection is the span itself.
 *
 * @param runtime - the mirror that would place the event.
 * @param event - the remote event about to be replayed.
 * @returns false when the event must be dropped instead of placed.
 */
export function spanInsideWindow(runtime: MirrorRuntime, event: RemoteSessionEvent): boolean {
  const window = runtime.replayWindow
  if (window === undefined) return true
  const span = event.surfaceOp
  if (typeof span !== 'object') return true
  if (span.startSeq >= window.first && span.endSeq <= window.last) return true
  // A span whose missing events were fetched and appended by a complete
  // backfill is proved over that range even though `replayWindow` still starts
  // at the restored tail. The range is recorded whole, so extending the window
  // is unnecessary — and wrong, because it would claim everything between the
  // restored tail and the backfilled span on one compaction's word.
  return (runtime.backfilledSpans ?? []).some(
    range => span.startSeq >= range.first && span.endSeq <= range.last,
  )
}

/**
 * Record where the local log stood once an event was accounted for.
 *
 * `lastSeq` is the remote position; this is the local one that corresponds to it,
 * persisted so a re-attach can tell how far the transcript had got without
 * re-deriving it from a log that may have been compacted.
 *
 * @param record - the persisted mirror record.
 * @param session - its live local Session.
 */
export function markPlaced(record: { localSeqAtLastSeq?: number }, session: { readonly seq: number }): void {
  record.localSeqAtLastSeq = session.seq
}
