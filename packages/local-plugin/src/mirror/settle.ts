/**
 * Settle teardown work without letting one stuck step hold the rest.
 *
 * Unmounting this plugin stops every mirrored Session, and each stop is a
 * separate `dispose` that may talk to a remote host. Those were awaited one at a
 * time, so the cost of unmounting was the *sum* of its parts: every RPC that had
 * to time out added its full timeout to a foreground action the user is waiting
 * on, and a host that accepted the connection but stopped answering made
 * "disable the plugin" look hung.
 *
 * Two changes, and the second is the one that bounds it:
 *
 * - The work runs concurrently, so the cost is the slowest step rather than the
 *   total. With a per-call timeout already in place, sequential teardown of ten
 *   mirrors could take ten timeouts; concurrent takes one.
 * - Each step gets its own deadline. A timeout bounds one RPC, not one `dispose`
 *   that awaits several, and it does not bound work that never reaches the
 *   network at all. Unmounting is not allowed to wait indefinitely for a cleanup
 *   it cannot observe.
 *
 * A timed-out step is **abandoned, not cancelled** — there is no way to stop a
 * `dispose` already in flight — so its promise is kept and ignored. Rejections
 * are swallowed for the same reason: teardown has no caller that could act on
 * one, and an unhandled rejection during unmount would replace "the plugin
 * stopped" with "the process reported an error".
 *
 * @module dsh-waypoint/mirror/settle
 */

/** How long one teardown step may hold up the unmount. */
export const TEARDOWN_STEP_MS = 2_000

/**
 * Run teardown steps concurrently, each bounded by a deadline.
 *
 * @param steps - one promise-returning step per thing being torn down.
 * @param timeoutMs - per-step deadline, defaulting to {@link TEARDOWN_STEP_MS}.
 * @returns when every step has settled, timed out, or thrown.
 */
export async function settleAll(
  steps: Iterable<() => Promise<unknown>>,
  timeoutMs: number = TEARDOWN_STEP_MS,
): Promise<void> {
  // Start every step before awaiting any of them. Building the array first is not
  // enough on its own: an async IIFE begins executing when it is called, so this
  // loop launches them all, and only the `Promise.all` below waits.
  const running: Promise<void>[] = []
  for (const step of steps) {
    running.push((async () => {
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          step(),
          new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs) }),
        ])
      } catch {
        // Nothing to report to: the plugin is going away, and a failure here is
        // one cleanup that did not finish rather than a state anyone can inspect.
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    })())
  }
  await Promise.all(running)
}
