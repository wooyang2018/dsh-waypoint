/**
 * Durable archive-set bookkeeping, shared by the registry doubles.
 *
 * Real DSH keeps this set durably, and the mirror reads it on every sync pass to
 * leave archived mirrors alone — so a double that maintained it differently
 * would make every "archived means untouched" assertion describe behaviour that
 * does not exist. It lives here rather than in a fixture because more than one
 * fixture needs it, and `test/support/` holds shared behaviour without test
 * cases.
 */

/**
 * Record one archived Session.
 *
 * Idempotent: the real registry holds a set, and a second archive of the same id
 * must not grow the list a fixture later asserts on.
 *
 * @param ids - the registry-global archive set, mutated in place.
 * @param id - Session that is now archived.
 */
export function recordArchived(ids: string[], id: string): void {
  if (!ids.includes(id)) ids.push(id)
}

/**
 * Record that one Session is no longer archived.
 *
 * @param ids - the registry-global archive set, mutated in place.
 * @param id - Session that is no longer archived.
 */
export function recordUnarchived(ids: string[], id: string): void {
  const at = ids.indexOf(id)
  if (at >= 0) ids.splice(at, 1)
}
