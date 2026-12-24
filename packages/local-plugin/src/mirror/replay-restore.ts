/**
 * Prove a stored replay table against both logs before a re-attach trusts it.
 *
 * A saved table claims which local event each recent remote event became. The
 * log it described may be gone or changed, so this module accepts a pair only
 * when the remote event type at the saved remote seq matches the local event
 * type at the saved local seq. It has no file or Session dependency: the service
 * collects the two event-type maps and the owner supplies the saved pairs.
 *
 * @module dsh-waypoint/mirror/replay-restore
 */

import type { ReplayWindow } from './replay/state.ts'
import type { ReplayTable } from './windows-store.ts'

/** The verified suffix of a replay table, and the remote range it covers. */
export interface RestoredReplayMapping {
  readonly mapping: Map<number, number>
  readonly window: ReplayWindow
}

/**
 * Check every saved pair against the remote and local event types and keep only
 * the provable ones.
 *
 * A pair whose remote seq the snapshot no longer reaches cannot be checked, so
 * it is skipped and the range shrinks to the remaining pairs. A pair present
 * on both sides but with different event types invalidates the entire table:
 * one wrong pair means the record describes another log, and a partially
 * trusted table would turn a guess into evidence. Pairs present in neither map
 * never enter the returned mapping.
 *
 * @param pairs - the stored remote→local pairs, as the sidecar loaded them.
 * @param remoteTypes - remote event type by remote seq in the current snapshot.
 * @param localTypes - local event type by local seq in the live Session.
 * @returns the verified mapping and the smallest/largest verified remote seq,
 *   or undefined when there is no pair left to trust.
 */
export function restoreReplayMapping(
  pairs: ReplayTable | undefined,
  remoteTypes: ReadonlyMap<number, string>,
  localTypes: ReadonlyMap<number, string>,
): RestoredReplayMapping | undefined {
  if (pairs === undefined || pairs.length === 0) return undefined
  const mapping = new Map<number, number>()
  let first = Number.POSITIVE_INFINITY
  let last = -1
  for (const [remote, local] of pairs) {
    const expected = remoteTypes.get(remote)
    if (expected === undefined) continue
    if (localTypes.get(local) !== expected) return undefined
    mapping.set(remote, local)
    first = Math.min(first, remote)
    last = Math.max(last, remote)
  }
  if (mapping.size === 0) return undefined
  return { mapping, window: { first, last } }
}
