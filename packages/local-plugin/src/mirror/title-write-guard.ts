/**
 * The Session-level boundary for titles on a mirrored Session.
 *
 * A title fact belongs to the Host that holds the conversation's log. A real
 * DSH Session accepts any known event from whoever holds the object, so the
 * higher-level title-service exclusion is not enough: a direct `append`, a
 * batch, or a future service can still write a local title that no replay will
 * ever acknowledge. Protect the Session itself, and only admit the mirror's
 * own replay through a private, one-shot grant carried by the runtime.
 *
 * @module dsh-waypoint/mirror/title-write-guard
 */

/**
 * The event types whose local write would invent a title fact.
 *
 * `session/title-llm-request` is included because its presence records an
 * auxiliary title-model request; the mirror must neither start that work nor
 * leave its disclosure in the projected log.
 */
export const LOCAL_TITLE_WRITE_TYPES: ReadonlySet<string> = new Set([
  'session/title',
  'session/title-llm-request',
])

/** Per-Session one-shot grants used only by the mirror's remote replay. */
const granted = new WeakMap<object, Set<string>>()

/**
 * Run one callback with a grant to append the named remote title types.
 *
 * The token is the private Session object itself, not an event-data field: a
 * remote payload containing `{ trusted: true }` cannot manufacture the grant.
 * The grant is removed in `finally` even when the append throws.
 *
 * @param session - the exact Session being replayed into.
 * @param types - title event types this one operation may append.
 * @param write - performs the append.
 * @returns the callback's return value.
 */
export function withRemoteTitleReplay<T>(
  session: object,
  types: readonly string[],
  write: () => T,
): T {
  let typesInGrant = granted.get(session)
  if (typesInGrant === undefined) {
    typesInGrant = new Set<string>()
    granted.set(session, typesInGrant)
  }
  const allowed = types.filter(type => LOCAL_TITLE_WRITE_TYPES.has(type))
  for (const type of allowed) typesInGrant.add(type)
  try {
    return write()
  } finally {
    for (const type of allowed) typesInGrant.delete(type)
    if (typesInGrant.size === 0) granted.delete(session)
  }
}

/** The Session side of the boundary, narrowed to what the guard patches. */
export interface TitleGuardableSession {
  append(...args: never[]): unknown
}

const installed = new WeakSet<object>()

/**
 * Install the title guard on one mirror-owned Session.
 *
 * Wraps both append forms a DSH Session exposes: `append(type, data, opts)` and
 * the batch `append(entries)`. Non-title events and all ordinary return values
 * and synchronous throws are forwarded unchanged. A refused title throws
 * before the underlying append, so no log, projection or notice changes.
 *
 * @param session - the Session about to enter the store.
 * The guard is installed once per Session before it enters the public store.
 * The install is revoked when the Session detaches; a later wrapping of an
 * already protected Session is refused rather than silently stacking guards.
 *
 * @returns a disposer for a late teardown, or a throw when the Session cannot
 *   be protected. Callers must fail closed and not announce an unprotected one.
 */
export function installTitleWriteGuard(session: TitleGuardableSession): () => void {
  const target = session as unknown as Record<string, unknown>
  if (typeof target.append !== 'function') throw new Error('mirrored Session does not expose append for title protection')
  if (installed.has(session)) throw new Error('mirrored Session is already protected')
  const original = session.append.bind(session) as (...args: unknown[]) => unknown
  const guarded = (...args: unknown[]): unknown => {
    const first = args[0]
    if (typeof first === 'string') {
      if (LOCAL_TITLE_WRITE_TYPES.has(first) && !granted.get(session)?.has(first)) {
        throw new Error(`dsh-waypoint: mirrored Session refuses a local title write (${first}); titles come only from remote replay`)
      }
    } else if (Array.isArray(first)) {
      for (const input of first) {
        const type = Array.isArray(input) ? input[0] : undefined
        if (typeof type === 'string' && LOCAL_TITLE_WRITE_TYPES.has(type)
          && !granted.get(session)?.has(type)) {
          throw new Error(`dsh-waypoint: mirrored Session refuses a local title write (${type}); titles come only from remote replay`)
        }
      }
    }
    return original(...args)
  }
  try {
    target.append = guarded
  } catch (error) {
    throw new Error('mirrored Session append is not writable for title protection', { cause: error })
  }
  if (target.append !== guarded) {
    throw new Error('mirrored Session append did not accept title protection')
  }
  installed.add(session)
  let active = true
  return () => {
    if (!active) return
    active = false
    if (target.append === guarded) target.append = original
    installed.delete(session)
  }
}
