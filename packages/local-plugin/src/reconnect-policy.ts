/**
 * When automatic reconnects stop, as a pure decision.
 *
 * Extracted from `RemoteHostsService#scheduleReconnect` so the rule can be
 * exercised without a real clock or a real host. It is the part of reconnection
 * that was wrong and the part that is easy to get wrong again, and it has no
 * business being reachable only through a private timer.
 *
 * The rule it encodes, in the words an operator would use: *"keep trying for as
 * long as this outage lasts, give up after a window that a reboot fits inside,
 * and never stop watching."* The old rule counted attempts instead, and three
 * tries at 1 s / 2 s / 4 s is about seven seconds — shorter than one cold
 * `dsh web` start on the hosts this plugin is pointed at.
 *
 * @module dsh-waypoint/reconnect-policy
 */

/** Inputs for one reconnect decision. */
export interface ReconnectPolicyInput {
  /** Wall clock, injected so a test can advance it. */
  readonly now: number
  /** When the current fault segment began: its first failure, not its latest. */
  readonly since: number
  /** Attempts already spent in this segment, not counting the one being decided. */
  readonly attempt: number
  /** Allowed duration for one fault segment; `0` means no limit. */
  readonly windowMs: number
  /** Ceiling for the exponential backoff. */
  readonly maxDelayMs: number
}

/** What to do next, either way. */
export type ReconnectDecision =
  | { readonly kind: 'retry', readonly attempt: number, readonly delayMs: number }
  | { readonly kind: 'waiting', readonly attempt: number, readonly spentMs: number }

/**
 * Decide whether another attempt is still inside the budget.
 *
 * The window is measured from {@link ReconnectPolicyInput.since}, which is the
 * *first* failure of the segment. That is deliberate: a host that flaps for an
 * afternoon without one successful connection is one outage, so several small
 * ones cannot add up to an abandonment.
 *
 * There is deliberately no attempt ceiling. One existed (`provisionRetryLimit`)
 * and it was wrong in a way that looked reasonable: an attempt count cannot
 * distinguish "gave up too early because each try was slow" from "tried often
 * enough", so a budget of three tries bought about seven seconds while a remote
 * `dsh web` needs ten to write its state file. A duration is the thing an
 * operator actually knows, so it is the only bound.
 *
 * @param input - clock, segment start, attempts spent, and the bounds.
 * @returns a retry with its delay, or the fact that the budget is spent.
 */
export function decideReconnect(input: ReconnectPolicyInput): ReconnectDecision {
  const attempt = input.attempt + 1
  const spentMs = input.now - input.since
  if (input.windowMs > 0 && spentMs >= input.windowMs) return { kind: 'waiting', attempt, spentMs }
  // The exponent is capped before the shift so a host that somehow reaches a
  // large attempt count cannot compute `2 ** 900`.
  const delayMs = Math.min(1_000 * 2 ** Math.min(attempt - 1, 10), input.maxDelayMs)
  return { kind: 'retry', attempt, delayMs }
}

/**
 * Whether a caller should wait for a reconnect instead of reporting the host gone.
 *
 * A read that lands while the tunnel is being replaced used to answer
 * `host/not-connected`, which is accurate about that millisecond and wrong about the
 * situation: the host had been serving for hours and a reconnect was, at that
 * instant, already scheduled. On a long acceptance scenario that surfaced as step N
 * failing with "connect it first" and step N+1 passing untouched.
 *
 * The answer is deliberately permissive about `error`, and that is the fix rather
 * than a looseness. A reconnect attempt that *fails* parks the phase in `error` for
 * the length of that attempt, and `#markError` leaves `retry` as whatever the
 * scheduler last wrote — measured on a real host as `error` / `retry: null` on all
 * 726 reads across a window in which the reconnect timer was running. Any predicate
 * that consults the phase therefore has a window in which it answers "nothing is
 * coming" about a host that is being retried right now.
 *
 * What must *not* wait is a decision or a dead end:
 *
 * - `disconnected` — the user asked for it; waiting would answer their decision slowly
 *   instead of honestly;
 * - `idle` — nothing was ever started, so there is no attempt to wait for.
 *
 * Everything else (an attempt in progress, a scheduled retry, or a phase that a
 * failing attempt has parked in `error`) is worth waiting on, because the caller is
 * reading a host the plugin has not given up on. The wait itself is bounded and
 * reports the error when it expires, so permissiveness here costs a bounded delay,
 * never a wrong answer.
 *
 * @param phase - the host's lifecycle phase.
 * @param retry - the scheduled reconnect, when there is one.
 * @param detail - why the phase is what it is; kept for callers that log it.
 * @returns whether a caller may wait for a client to appear.
 */
export function isAwaitingReconnect(phase: string, retry?: unknown, detail?: string | null): boolean {
  if (phase === 'disconnected' || phase === 'idle') return false
  if (phase === 'connected') return true
  // `connecting`/`installing` are attempts; a scheduled retry is an attempt; and an
  // `error` phase during retry is the same attempt wearing its failure. Only the two
  // phases above say nothing is coming.
  void retry
  void detail
  return true
}
