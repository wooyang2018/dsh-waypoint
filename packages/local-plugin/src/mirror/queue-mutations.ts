/**
 * The queue a mirrored Session's dock edits, and the refusals when it cannot.
 *
 * The dock's three actions on an item still waiting to be sent — edit, remove,
 * and steer while a turn runs — are answered from here. The item waits in the
 * façade's own inbox, not in remote state, so a mutation either lands in the
 * list the flush reads or is refused with a code the client already branches
 * on; the half-answer this module exists to prevent is one the dock cannot see.
 *
 * Moved out of `service.ts` unchanged; the inbox is passed in, never reached
 * for.
 *
 * @module dsh-waypoint/mirror/queue-mutations
 */

import { messageIdentity, selectionKey } from './events.ts'
import type { MirrorInbox, MirrorModelSelection, MirrorRuntime } from './types.ts'

/** Whether the picker should stop offering a selection the remote refused. */
export function selectionRejected(runtime: MirrorRuntime, selection: MirrorModelSelection): boolean {
  return runtime.rejectedSelections.has(selectionKey(selection))
}

/** Hide a refused selection from the picker; it does not gate sending. */
export function rejectSelection(runtime: MirrorRuntime, selection: MirrorModelSelection): void {
  runtime.rejectedSelections.add(selectionKey(selection))
}

/**
 * Find one queued item the way the native command does: next-turn first, then
 * next-step.
 *
 * The target is returned with the message because `steer` is only legal on a
 * next-turn item, and the caller must name the list it is about to touch rather
 * than search a second time.
 *
 * @param inbox the mirror's queue.
 * @param itemId identity the caller named.
 * @returns the list it is in and the message itself, or undefined.
 */
export function locateQueuedItem(
  inbox: MirrorInbox,
  itemId: unknown,
): { readonly target: 'next-turn' | 'next-step'; readonly message: unknown } | undefined {
  for (const target of ['next-turn', 'next-step'] as const) {
    const list = target === 'next-turn' ? inbox.nextTurn : inbox.nextStep
    const message = list.find(candidate => messageIdentity(candidate) === itemId)
    if (message !== undefined) return { target, message }
  }
  return undefined
}

/**
 * Build one queue refusal in the shape the Gateway's `RemoteError` has.
 *
 * Discrimination is structural — the marker plus a string `code` — never
 * `instanceof`; that is `dsh-typert-protocol`'s own contract (`remoteErrorOf`),
 * written so a bundle that does not share the Gateway's copy of the class can
 * still answer a typed failure. It cannot be imported here: the package is not a
 * dependency of this plugin, and pulling one in for four refusals would be a
 * runtime dependency the released bundle does not need.
 *
 * @param code stable failure code the client already branches on.
 * @param message human diagnostic carried across the wire.
 * @param details structured payload typed by the code.
 * @returns the error to throw.
 */
export function queueMutationError(code: string, message: string, details: Record<string, unknown>): Error {
  return Object.assign(new Error(message), {
    name: 'RemoteError',
    code,
    details,
    isDSHRemoteError: true as const,
  })
}

/**
 * The refusal for a queue change the Session log would not accept.
 *
 * The queue is durable only through the splice events, so a mutation whose event
 * was refused has not happened. Answering success anyway would leave the dock
 * showing a row the mirror no longer tracks, which is the failure this seam
 * exists to prevent; a LocalError-shaped refusal lets the client say so.
 *
 * @param itemId - the queued item the caller named.
 * @returns the error to throw.
 */
export function queueRecordError(itemId: unknown): Error {
  return queueMutationError(
    'gateway/internal',
    `queued item ${String(itemId)} could not be updated because the Session log refused the change`,
    {},
  )
}
