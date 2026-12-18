/**
 * Mutable replay state owned by one mounted mirror.
 *
 * The persisted record holds the durable position (`lastSeq`, `localSeqAtLastSeq`
 * and the replay table); this object holds the tables derived from it for the
 * lifetime of one mount. Keeping them together is what lets replay decisions be
 * tested without constructing a Cordis service or a DSH Session.
 *
 * @module dsh-waypoint/mirror/replay/state
 */

import type { RemoteAssistantFrame } from '@dsh-waypoint/protocol'
import type { MirrorRecord } from '../types.ts'
import { CompactionLedger } from './compaction.ts'

export interface ReplayWindow {
  readonly first: number
  readonly last: number
}

export interface ReplayState {
  /** Durable position record; `lastSeq`/`localSeqAtLastSeq` are updated here. */
  readonly record: MirrorRecord
  remoteToLocalSeq: Map<number, number>
  replayWindow?: ReplayWindow
  backfilledSpans: { first: number; last: number }[]
  skippedRemoteSeqs: Set<number>
  changesTurns: Map<number, number>
  pendingAssistantEnds: Map<number, RemoteAssistantFrame>
  compaction: CompactionLedger
}

export function createReplayState(
  record: MirrorRecord,
  init: {
    remoteToLocalSeq?: Map<number, number>
    replayWindow?: ReplayWindow
    backfilledSpans?: { first: number; last: number }[]
    changesTurns?: Map<number, number>
    compaction?: CompactionLedger
  } = {},
): ReplayState {
  return {
    record,
    remoteToLocalSeq: init.remoteToLocalSeq ?? new Map(),
    ...init.replayWindow === undefined ? {} : { replayWindow: init.replayWindow },
    backfilledSpans: init.backfilledSpans ?? [],
    skippedRemoteSeqs: new Set(),
    changesTurns: init.changesTurns ?? new Map(),
    pendingAssistantEnds: new Map(),
    compaction: init.compaction ?? new CompactionLedger(),
  }
}
