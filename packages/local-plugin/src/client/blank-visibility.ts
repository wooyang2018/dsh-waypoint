/**
 * Wait until a freshly created blank Session is addressable in the browser.
 *
 * Creating a blank on the host and opening it are two different systems. The host
 * answers `host/session/blank` as soon as the Session is announced —
 * `session/created` → `api-session/added` → the browser's Session list — but the
 * answer and that list are two deliveries of two events, and the plugin's caller
 * used to navigate on the strength of the answer alone. `openSession` resolves the
 * target through `sessions.retain`, which **throws** `sessions.retain: unknown
 * session <id>` for an id the list has not published yet, so a perfectly healthy
 * creation raced its own notification and the whole action was reported as a
 * failure to create a Session.
 *
 * That is why this is a wait rather than a retry around `openSession`: the id is
 * valid, the creation succeeded, and what is missing is one list refresh.
 *
 * The wait is bounded and degrades quietly. Without a `sessions` service — a
 * composition that mounts this plugin's client without the Session controller —
 * there is nothing to wait for and nothing to read, so the answer is "unknown" and
 * the caller keeps the behaviour it had.
 *
 * @module dsh-waypoint/client/blank-visibility
 */

/**
 * The read side of the browser's Session list, and its one refresh call.
 *
 * Structurally narrowed to what the wait uses rather than to `ISessions`: the real
 * object is a `ClientSessions`, but a test needs to publish a snapshot without
 * building one, and a shape this small is the difference between a case that reads
 * the real rule and a case that restates it.
 */
export interface SessionListSource {
  readonly list: {
    getSnapshot(): { readonly byId: Readonly<Record<string, unknown>> }
    subscribe(listener: () => void): () => void
  }
  refresh(): Promise<void>
}

/** How long the wait may take, and how often it re-reads the list. */
export interface BlankVisibilityBudget {
  readonly attempts: number
  readonly intervalMs: number
}

/**
 * The default budget: about two seconds across nine reads.
 *
 * Sized from what the two deliveries actually cost — one host-to-browser event each
 * — rather than from a person's patience. A blank that takes longer than this to
 * appear is not slow, it is missing, and reporting that is more useful than waiting
 * longer: the caller keeps the draft and says it could not be opened.
 */
export const BLANK_VISIBILITY_BUDGET: BlankVisibilityBudget = { attempts: 9, intervalMs: 250 }

/** Whether the list currently publishes this id. */
function published(source: SessionListSource, sessionId: string): boolean {
  return source.list.getSnapshot().byId[sessionId] !== undefined
}

/**
 * Wait, briefly, for one Session id to appear in the browser's Session list.
 *
 * The first check is synchronous and free, because the common case — a host answer
 * that arrived after its own notification — needs no wait at all. Only an absent id
 * pays for a `refresh()` and for the subscription that resolves the wait as soon as
 * the list publishes, which is what keeps a fast delivery from costing the full
 * budget.
 *
 * @param source - the Session list, or `undefined` when this composition has none.
 * @param sessionId - the local Session the host just created.
 * @param budget - attempts and interval; a test passes a fast one.
 * @returns true when the id is published; false when the budget ran out, or when
 *   there is no list to ask.
 */
export async function awaitBlankVisible(
  source: SessionListSource | undefined,
  sessionId: string,
  budget: BlankVisibilityBudget = BLANK_VISIBILITY_BUDGET,
): Promise<boolean> {
  if (source === undefined) return false
  if (published(source, sessionId)) return true

  // One subscription for the whole wait rather than one per attempt: the notice
  // that matters is "the list changed", and it can only change this answer once.
  let wake: (() => void) | undefined
  const changed = new Promise<void>(resolve => { wake = resolve })
  const unsubscribe = source.list.subscribe(() => { wake?.() })
  try {
    for (let attempt = 0; attempt < budget.attempts; attempt += 1) {
      // A refresh on every attempt, because the missing notice may be the one the
      // list never received: `refresh()` is the pull that fills a lost push.
      await source.refresh().catch(() => {})
      if (published(source, sessionId)) return true
      if (attempt + 1 >= budget.attempts) return false
      // Either a publish or the interval ends this attempt; whichever comes first.
      await Promise.race([
        changed,
        new Promise<void>(resolve => { setTimeout(resolve, budget.intervalMs) }),
      ])
      if (published(source, sessionId)) return true
    }
    return published(source, sessionId)
  } finally {
    unsubscribe()
  }
}
