/**
 * The refusals a mirrored Session's queue answers with.
 *
 * The dock's three actions on an item still waiting to be sent — edit, remove, and
 * steer while a turn runs — are forwarded to the host that owns the queue, so the
 * only thing left here is the shape of a refusal. It has to be the Gateway's own:
 * structural, never `instanceof`, because a bundle that does not share the
 * Gateway's copy of the class still has to answer a typed failure.
 *
 * What is deliberately *not* here any more is the queue itself. `locateQueuedItem`
 * and `queueRecordError` existed because this side edited the queue and had to find
 * the item and report a splice the log refused; both questions belong to the host.
 * The model-selection memory that once shared this file is gone for the same
 * reason: a pick the remote refused is reported, not remembered as an unserved
 * preference in a set only this machine can see.
 *
 * @module dsh-waypoint/mirror/queue-mutations
 */

/**
 * Build one queue refusal in the shape the Gateway's `RemoteError` has.
 *
 * Discrimination is structural — the marker plus a string `code` — never
 * `instanceof`; that is `dsh-typert-protocol`'s own contract (`remoteErrorOf`),
 * written so a bundle that does not share the Gateway's copy of the class can
 * still answer a typed failure. It cannot be imported here: the package is not a
 * dependency of this plugin, and pulling one in for a handful of refusals would be
 * a heavier coupling than the four fields it carries.
 *
 * @param code - the Gateway's error code.
 * @param message - operator-facing sentence; the client localizes its own copy.
 * @param details - machine-readable context for the client.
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
