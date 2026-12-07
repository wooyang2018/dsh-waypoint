/**
 * The tables that describe where a mirror has got to, and the rules for moving them.
 *
 * A mirrored Session has two logs: the remote one that is authoritative, and the
 * local projection the sidebar renders. Everything that keeps them paired lives
 * here — the remote→local sequence table, the verified range that table covers,
 * the seqs deliberately not projected, and the per-turn record of where a changed-
 * files announcement landed.
 *
 * **Why this is a class at all.** These tables were previously four fields on
 * `RemoteMirrorService`, moved by five private methods scattered across 6 700
 * lines, and driven from two independent async loops (`#replaySnapshot` under the
 * poll timer, `#followStream` under the SSE stream). Nothing in that arrangement
 * could express "these two must not run at once", which is why they did run at
 * once: the poll path awaits a change-summary fetch and an attachment fetch
 * *between* deciding an event was unprojected and writing `lastSeq`, and the
 * stream path could project the same event during that window. The result was a
 * duplicate projected message and a `lastSeq` written back to a smaller value.
 * The fix is not a flag on the service; it is that the tables have one owner and
 * that owner is the only thing that can move them.
 *
 * **What stays in the service, deliberately.** `appendRemoteEvent` mutates a
 * `Session`, `#prefetchChanges` reaches a host, and `#appendEvent` additionally
 * drives the running/turn state machine (`#setRunning`, `#drainInbox`). Those are
 * effects and control flow, not projection bookkeeping. This class answers
 * questions about the tables; the service decides what to do with the answers.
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
  return span.startSeq >= window.first && span.endSeq <= window.last
}

/**
 * Whether this event is a remote `turn/end` for a turn already closed here.
 *
 * Replaying the remote's own `turn/end` after the mirror closed the turn itself
 * would close it twice, so the caller records the seq as skipped instead.
 *
 * @param runtime - the mirror considering the event.
 * @param event - a remote event.
 * @returns true when the event must not be projected.
 */
export function isClosedTurnEnd(runtime: MirrorRuntime, event: RemoteSessionEvent): boolean {
  if (event.type !== 'turn/end' || runtime.closedTurns.size === 0) return false
  const turn = typeof event.data === 'object' && event.data !== null
    ? (event.data as { turn?: unknown }).turn
    : undefined
  return typeof turn === 'number' && runtime.closedTurns.has(turn)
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

/**
 * The three tables, owned by one object so they move together.
 *
 * Every mutating method here is called inside the projection lock (see
 * {@link ProjectionLock}); none of them awaits. That is the invariant the race in
 * P0-1 was missing: a reader may assume the tables are consistent between two
 * consecutive `await`s only because no other writer exists.
 */
export class ProjectionTables {
  /**
   * Move the position forward by exactly one event.
   *
   * The single place `lastSeq` advances for a projected event, and the reason the
   * two arrival paths cannot disagree: each one calls this, and only after it has
   * finished awaiting the fetches the projection needs.
   *
   * @param runtime - mirror that consumed the event.
   * @param remoteSeq - the event's remote seq.
   * @param localSeq - the local seq it landed on, when it produced a node.
   * @param mapped - whether a mapping entry should be recorded for it.
   */
  advance(
    runtime: MirrorRuntime,
    remoteSeq: number,
    localSeq: number | undefined,
    mapped: boolean,
  ): void {
    if (mapped && localSeq !== undefined) {
      runtime.remoteToLocalSeq.set(remoteSeq, localSeq)
    }
    extendReplayWindow(runtime, remoteSeq)
    markPlaced(runtime.record, runtime.session)
    runtime.record.lastSeq = remoteSeq + 1
  }

  /**
   * Record a seq the mirror deliberately did not project.
   *
   * Two things land here: an event whose local append threw (a poison event must
   * not freeze every later one), and a remote `turn/end` for a turn this mirror
   * already closed itself. Both are consumed when remapping `sourceEventSeqs`, so
   * an event citing a skipped seq degrades instead of pointing at a node that never
   * existed.
   *
   * @param runtime - mirror that skipped it.
   * @param remoteSeq - the event's remote seq.
   * @param advance - whether the position should move past it.
   */
  skip(runtime: MirrorRuntime, remoteSeq: number, advance: boolean): void {
    runtime.skippedRemoteSeqs.add(remoteSeq)
    if (!advance) return
    extendReplayWindow(runtime, remoteSeq)
    markPlaced(runtime.record, runtime.session)
    runtime.record.lastSeq = remoteSeq + 1
  }

  /**
   * Adopt the snapshot's position after a gap.
   *
   * @param runtime - mirror being realigned.
   * @param nextSeq - the snapshot's cursor.
   */
  adopt(runtime: MirrorRuntime, nextSeq: number): void {
    adoptSnapshotSequence(runtime, nextSeq)
    markPlaced(runtime.record, runtime.session)
    runtime.record.lastSeq = nextSeq
  }
}
