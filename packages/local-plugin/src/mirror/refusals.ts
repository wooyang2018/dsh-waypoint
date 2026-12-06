/**
 * The refusals one forwarded call re-raises on this side.
 *
 * A forwarded failure crosses two wrappers before it reaches a browser: the host
 * client turns a protocol error into a `LocalError`, and the mirror rebuilds the
 * typed refusal from whatever survived that. Both readings ask the same question
 * twice — which code was it, wherever it was preserved — and the sidebar
 * branches on the answer, so they belong together.
 *
 * Moved out of `service.ts` unchanged; every function here reads only its
 * arguments.
 *
 * @module dsh-waypoint/mirror/refusals
 */

/**
 * The fork refusals whose code the browser branches on.
 *
 * `dsh-client-ui-workspace` reads them off `SessionForkError.rpcError.code`:
 * `migration-required` raises "open the source Session to finish migrating" with
 * that Session as an action, and `fork-unavailable` only reports the missing
 * completed turn. A third code, `session/not-found`, is carried too so a stale
 * mirror reports a stale Session rather than a generic failure.
 */
export const FORK_REFUSAL_CODES = [
  'session/fork-unavailable',
  'session/migration-required',
  'session/not-found',
] as const

/** One code from {@link FORK_REFUSAL_CODES}. */
export type ForkRefusalCode = (typeof FORK_REFUSAL_CODES)[number]

/** Whether one value is a fork code the browser knows how to present. */
export function isForkRefusalCode(value: unknown): value is ForkRefusalCode {
  return typeof value === 'string' && (FORK_REFUSAL_CODES as readonly string[]).includes(value)
}

/**
 * The fork code a forwarded failure carries, wherever it was preserved.
 *
 * The host client turns a `RemoteProtocolError` into a `LocalError` whose
 * `details.remoteCode` names the wire code (`#remoteFailure`), while a caller that
 * bypasses that wrapper still holds the protocol error itself. Both shapes are read
 * here so the refusal cannot be lost to which layer answered.
 * @param error - whatever the forwarded call rejected with.
 * @returns the fork code, or undefined for a failure the browser has no branch for.
 */
export function forkRefusalCodeOf(error: unknown): ForkRefusalCode | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const direct = (error as { code?: unknown }).code
  if (isForkRefusalCode(direct)) return direct
  const details = (error as { details?: unknown }).details
  if (typeof details !== 'object' || details === null) return undefined
  const remote = (details as { remoteCode?: unknown }).remoteCode
  return isForkRefusalCode(remote) ? remote : undefined
}

/**
 * The wire code a forwarded mirror failure carries, wherever it was preserved.
 *
 * `RemoteHostsService` wraps a remote refusal in a `LocalError` whose own `code`
 * names the local taxonomy (`agent/error`) and whose `details.remoteCode` names
 * what the host actually said; a caller that bypassed that wrapper still holds
 * the protocol error itself, whose `code` is the wire code. Both shapes are read
 * here, the same way {@link forkRefusalCodeOf} reads a fork refusal.
 * @param error - whatever the poll rejected with.
 * @returns the wire code, or undefined when the failure names none.
 */
export function remoteFailureCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  // The forwarded code first: on a `LocalError` the top-level `code` names this
  // plugin's taxonomy (`agent/error`), and the host's own code — the one that
  // says whether the Session still exists — is the one in `details`.
  const details = (error as { details?: unknown }).details
  if (typeof details === 'object' && details !== null) {
    const remote = (details as { remoteCode?: unknown }).remoteCode
    if (typeof remote === 'string') return remote
  }
  const direct = (error as { code?: unknown }).code
  return typeof direct === 'string' ? direct : undefined
}

/**
 * Rebuild one forwarded fork refusal in the shape the Gateway preserves a code in.
 *
 * Discrimination is structural — `isDSHRemoteError` plus a string `code` — never
 * `instanceof`: `dsh-typert-protocol`'s own contract (`remoteErrorOf`) exists so a
 * bundle that does not share the Gateway's class copy can still answer a typed
 * failure, and this package deliberately carries no value dependency on it. The
 * host's own sentence travels as the message, because the browser renders the
 * local copy for these codes and the message is what reaches the log.
 *
 * @param error - the forwarded failure.
 * @param remoteSessionId - remote Session the fork addressed, for `details`.
 * @returns the error to throw, or undefined when the failure is not a fork refusal.
 */
export function forkRefusalFor(error: unknown, remoteSessionId: string): Error | undefined {
  const code = forkRefusalCodeOf(error)
  if (code === undefined) return undefined
  const cause = (error as { cause?: unknown }).cause
  const message = cause instanceof Error && cause.message !== ''
    ? cause.message
    : error instanceof Error && error.message !== ''
      ? error.message
      : `session "${remoteSessionId}" could not be forked on its host`
  return Object.assign(new Error(message), {
    name: 'RemoteError',
    code,
    details: { sessionId: remoteSessionId },
    isDSHRemoteError: true as const,
  })
}
