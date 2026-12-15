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
 * valid, the creation succeeded, and what is missing is the list carrying it.
 *
 * The wait is bounded and degrades quietly. Without a `sessions` service — a
 * composition that mounts this plugin's client without the Session controller —
 * there is nothing to wait for and nothing to read, so the answer is "unknown" and
 * the caller keeps the behaviour it had.
 *
 * @module dsh-waypoint/client/blank-visibility
 */

/**
 * The read side of the browser's Session list, and its refresh call.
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
 * Wait one interval for the target id to be published, or for the interval to end.
 *
 * A fresh wait per attempt: a subscription created once would keep its `wake`
 * resolved after the first list change of any kind, so every later
 * `Promise.race` would return immediately and the remaining attempts would fire
 * back-to-back instead of pacing the wait. Only the target id ends the wait
 * early; an unrelated Session appearing is not a reason to skip the interval.
 * The timer is cleared on early wake-up, so a resolved wait leaves nothing behind.
 *
 * @param source - the Session list.
 * @param sessionId - the id this wait is for.
 * @param intervalMs - the longest this wait may last.
 * @returns nothing; re-check `published` afterwards.
 */
function waitForChange(source: SessionListSource, sessionId: string, intervalMs: number): Promise<void> {
  return new Promise<void>(resolve => {
    let settled = false
    let unsubscribe: () => void = () => {}
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe()
      resolve()
    }
    const timer = setTimeout(done, intervalMs)
    unsubscribe = source.list.subscribe(() => {
      if (published(source, sessionId)) done()
    })
  })
}

/**
 * Wait, briefly, for one Session id to appear in the browser's Session list.
 *
 * The first check is synchronous and free, because the common case — a host answer
 * that arrived after its own notification — needs no wait at all. Only an absent id
 * pays for a `refresh()` and then waits for the subscription to resolve early when
 * the list publishes the target, which keeps a fast delivery from costing the full
 * budget. Each attempt re-checks and re-subscribes; a list change for any other
 * Session does not shorten the interval.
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

  for (let attempt = 0; attempt < budget.attempts; attempt += 1) {
    // A refresh on every attempt, because the missing notice may be the one the
    // list never received: `refresh()` is the pull that fills a lost push.
    await source.refresh().catch(() => {})
    if (published(source, sessionId)) return true
    if (attempt + 1 >= budget.attempts) return false
    // Either the target id or the interval ends this attempt; whichever comes first.
    // A fresh wait each iteration keeps one list change from shortening later ones.
    await waitForChange(source, sessionId, budget.intervalMs)
  }
  return published(source, sessionId)
}
