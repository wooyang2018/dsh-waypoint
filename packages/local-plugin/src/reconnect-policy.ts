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
 * The test is `retry`, not a phase or a detail string. `retry` is exactly "an
 * automatic reconnect is scheduled" — set by `#scheduleReconnect`, cleared when one
 * runs or when the window is spent — so it answers the only question a waiting
 * caller has. Earlier attempts keyed off `detail === 'reconnecting'`, which is the
 * tunnel-exit marker alone: a *failed health check* also lands in `error` with a
 * reconnect scheduled, and it keeps whatever progress detail it had
 * (`checkingAgent`, say), so the read answered "not connected" for a host that was
 * about to be retried within a second.
 *
 * What must not wait is anything a person decided or nothing will change:
 *
 * - `disconnected` — the user asked for it; waiting would answer their decision
 *   slowly instead of honestly;
 * - `idle` — nothing was ever started;
 * - `error` with no `retry` — the window is spent or the failure is permanent, so
 *   there is no attempt coming.
 *
 * @param phase - the host's lifecycle phase.
 * @param retry - the scheduled reconnect, when there is one.
 * @returns whether a caller may wait for a client to appear.
 */
export function isAwaitingReconnect(phase: string, retry: unknown): boolean {
  if (phase === 'connected') return true
  if (phase === 'disconnected' || phase === 'idle') return false
  // `connecting` and `installing` are attempts in progress even before `retry` is
  // set, and any other phase is worth waiting on only when one is scheduled.
  if (phase === 'connecting' || phase === 'installing') return true
  return retry !== null && retry !== undefined
}
