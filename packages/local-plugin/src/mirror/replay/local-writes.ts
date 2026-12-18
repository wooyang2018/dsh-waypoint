/**
 * Event types the mirror itself may append to a local Session.
 *
 * Every local write has to be listed here so `#transcriptBeyondRecord` never
 * mistakes it for remote content after a crash between the local append and the
 * mirror-record save. Types marked `overlapRemote` may also be written by the
 * remote; membership is therefore deliberately optimistic in one direction
 * (a lost remote node is replayed again) and never hides a real local write.
 *
 * @module dsh-waypoint/mirror/replay/local-writes
 */

export type LocalWriteRecovery = 'plugin-record' | 'log-marker' | 'type-tolerant'

export interface LocalWriteDescriptor {
  readonly type: string
  readonly writer: string
  readonly recovery: LocalWriteRecovery
  /** Whether the remote can also produce this same event type. */
  readonly overlapRemote: boolean
  readonly reason: string
}

export const LOCAL_WRITE_REGISTRY: readonly LocalWriteDescriptor[] = [
  {
    type: 'request/header',
    writer: 'mirror local question anchor',
    recovery: 'type-tolerant',
    overlapRemote: true,
    reason: 'the mirror writes its own anchor while remote headers are dropped on replay',
  },
  {
    type: 'session/title',
    writer: 'title pin via titleService.rename',
    recovery: 'type-tolerant',
    overlapRemote: true,
    reason: 'a user-sourced pin stops the local title service for a mirror-owned conversation',
  },
  {
    type: 'session/title-llm-request',
    writer: 'local title service when a pin could not be written',
    recovery: 'type-tolerant',
    overlapRemote: true,
    reason: 'the local provider records its auxiliary request in the same log shape as the remote',
  },
  {
    type: 'compaction/end',
    writer: 'synthetic error end for an unrepresentable summary',
    recovery: 'log-marker',
    overlapRemote: true,
    reason: 'carries the fixed error marker CompactionLedger.fromLocalEvents restores the suppressed id from',
  },
  {
    type: 'plugin:dsh-waypoint/log-gap',
    writer: 'log-gap placeholder',
    recovery: 'plugin-record',
    overlapRemote: false,
    reason: 'local-only record in the plugin namespace',
  },
  {
    type: 'plugin:dsh-waypoint/routing-miss',
    writer: 'routing-miss placeholder',
    recovery: 'plugin-record',
    overlapRemote: false,
    reason: 'local-only record in the plugin namespace',
  },
]

/** Types that overlap the remote vocabulary, so type membership alone cannot prove who wrote one. */
export const MIRROR_WRITES_TOO: ReadonlySet<string> = new Set(
  LOCAL_WRITE_REGISTRY.filter(descriptor => descriptor.overlapRemote).map(descriptor => descriptor.type),
)

/** All types this side is allowed to append, plugin records included. */
export const LOCAL_WRITE_TYPES: ReadonlySet<string> = new Set(
  LOCAL_WRITE_REGISTRY.map(descriptor => descriptor.type),
)
