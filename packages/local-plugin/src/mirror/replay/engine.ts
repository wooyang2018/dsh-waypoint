/**
 * Pure replay decisions that move a mirror's position and mapping tables.
 *
 * The engine owns no DSH Session, no network and no timer. It is the single
 * place that answers "is this next, duplicate or past a gap", how a projected
 * event maps to local sequence numbers, and how skipping/adopting a snapshot
 * moves the durable record. The service executes the effects around it.
 *
 * @module dsh-waypoint/mirror/replay/engine
 */

import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'
import {
  adoptSnapshotSequence,
  extendReplayWindow,
} from '../event-projector.ts'
import { CompactionLedger } from './compaction.ts'
import type { ReplayState } from './state.ts'

export type IncomingOutcome = 'next' | 'duplicate' | 'past-gap'

export class ReplayEngine {
  readonly state: ReplayState

  constructor(state: ReplayState) {
    this.state = state
  }

  incoming(remoteSeq: number): IncomingOutcome {
    const last = this.state.record.lastSeq
    if (remoteSeq < last) return 'duplicate'
    if (remoteSeq !== last) return 'past-gap'
    return 'next'
  }

  /** Record that a projected event was placed at `localSeq` (or grew the log by one). */
  recordProjected(
    event: RemoteSessionEvent,
    before: number,
    after: number,
    mappedSeq: number | undefined,
  ): number | undefined {
    const local = mappedSeq ?? (after > before ? after - 1 : undefined)
    if (event.type === 'workspace/changes') {
      const turn = (event.data as { turn?: unknown } | undefined)?.turn
      if (typeof turn === 'number' && local !== undefined) this.state.changesTurns.set(local, turn)
    }
    if (local === undefined) return undefined
    this.state.remoteToLocalSeq.set(event.seq, local)
    return event.seq
  }

  /** Advance the durable position past an event that was projected. */
  advance(remoteSeq: number, localSeq: number): void {
    extendReplayWindow(this.state, remoteSeq)
    this.state.record.lastSeq = remoteSeq + 1
    this.state.record.localSeqAtLastSeq = localSeq
  }

  /** Advance past an event deliberately omitted, remembering that its citations are unusable. */
  skip(remoteSeq: number, localSeq: number): void {
    this.state.skippedRemoteSeqs.add(remoteSeq)
    this.state.pendingAssistantEnds.delete(remoteSeq)
    extendReplayWindow(this.state, remoteSeq)
    this.state.record.lastSeq = remoteSeq + 1
    this.state.record.localSeqAtLastSeq = localSeq
  }

  /** Adopt snapshot coordinates after a gap or truncated window. */
  adoptSnapshot(nextRemoteSeq: number, localSeq: number): void {
    adoptSnapshotSequence(this.state, nextRemoteSeq)
    this.state.record.localSeqAtLastSeq = localSeq
    this.state.record.lastSeq = nextRemoteSeq
  }

  restoreCompaction(events: Iterable<{ readonly type?: unknown; readonly data?: unknown }>): void {
    this.state.compaction = CompactionLedger.fromLocalEvents(events)
  }
}
