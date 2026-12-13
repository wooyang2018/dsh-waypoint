/**
 * Wait for a re-read to catch up with an action that already landed.
 *
 * The panel's actions are two-step by nature: the host is asked to change
 * something, and the *row* that describes it flips only after the mirror side
 * reconciles. A restore reuses an idempotent registration and answers before the
 * local projection moves, so the first listing still describes the state the button
 * just left.
 *
 * This used to be four attempts at 400 ms — about 1.6 s — inside the panel, and the
 * window was shorter than the pass it was waiting for. The consequence was not a
 * slow row: the caller had already shown a success toast, so the user saw
 * "restored" above a row that still read "removed", with nothing in flight and no
 * error anywhere. A real host does flip the row — `workspace.state` reports
 * `active` — just later than that window allowed.
 *
 * Extracted rather than left inline because the timing rule is the part worth
 * testing, and a closure inside a component can only be tested through a DOM this
 * package's client suite does not have.
 *
 * @module dsh-waypoint/client/reload-until
 */

/** How long a caller may keep asking for the row to catch up. */
export const RELOAD_DEADLINE_MS = 30_000

/** How often it asks while waiting out that window. */
export const RELOAD_INTERVAL_MS = 500

/** What one attempt may report. */
export type ReloadOutcome<T> =
  /** A read succeeded and its value satisfies the caller. */
  | { readonly kind: 'settled'; readonly value: T }
  /** A read succeeded and its value does not satisfy the caller yet. */
  | { readonly kind: 'pending' }
  /** The read failed. Not a verdict: the action already landed on the host. */
  | { readonly kind: 'unreadable' }

/**
 * Ask repeatedly until the value settles, the deadline passes, or time runs out.
 *
 * A failed read is *not* treated as "caught up" and not as a verdict. The action it
 * follows has already been accepted by the host, so the only useful response is to
 * wait for the next answer — the alternative, returning on failure, is exactly the
 * "success message above a stale row" this exists to prevent.
 *
 * @param read - one attempt; may throw, which is reported as `unreadable`.
 * @param settled - whether a value is the one being waited for.
 * @param options - deadline and interval, with the shipped defaults.
 * @returns whether the value settled before the deadline.
 */
export async function reloadUntil<T>(
  read: () => Promise<T>,
  settled: (value: T) => boolean,
  options: { readonly deadlineMs?: number, readonly intervalMs?: number, readonly now?: () => number } = {},
): Promise<boolean> {
  const deadlineMs = options.deadlineMs ?? RELOAD_DEADLINE_MS
  const intervalMs = options.intervalMs ?? RELOAD_INTERVAL_MS
  const now = options.now ?? (() => Date.now())
  const deadline = now() + deadlineMs
  for (;;) {
    let outcome: ReloadOutcome<T>
    try {
      const value = await read()
      outcome = settled(value) ? { kind: 'settled', value } : { kind: 'pending' }
    } catch {
      outcome = { kind: 'unreadable' }
    }
    if (outcome.kind === 'settled') return true
    // Checked after the attempt, so a zero-length window still performs one read:
    // the caller learns the current value rather than nothing.
    if (now() >= deadline) return false
    await new Promise<void>(resolve => { setTimeout(resolve, intervalMs) })
  }
}
