/**
 * Fan one forwarded waterfall out to the remote Web UI, and race it against the
 * local mirror's own answer.
 *
 * A mirrored Session is a *view* of a conversation running on this Host, so both
 * the mirror's card and the remote browser's card describe the same pending
 * decision — and exactly one of them belongs to the user reading it. Nothing on
 * this side can know which, so the only honest arrangement is to show both and
 * let the first answer win.
 *
 * DSH's waterfall cannot express that on its own: the first listener to settle a
 * request vetoes every later one, so a `prepend`ed bridge that claims the request
 * takes it away from `dsh-api-remotes` — the listener that forwards it to a
 * browser. Every bridged approval before this module therefore reached exactly
 * one UI, and a user looking at the remote Web UI saw nothing at all.
 *
 * Three details make the double dispatch work, and each is load-bearing:
 *
 * 1. **The signal is replaced before `next()`.** `dsh-api-gateway` projects the
 *    request from the object the chain hands it (`value.signal` is read inside
 *    `startRemoteEvent`), so a child controller assigned onto the request is what
 *    reaches the browser's copy. Aborting that child withdraws the remote card;
 *    aborting the parent would cancel the tool call.
 * 2. **`next()` may reject, and the rejection is handled here.** Withdrawing the
 *    card rejects the forwarded event, and an unhandled rejection is a process
 *    exit for Node. Nothing else awaits this call.
 * 3. **A refusing `next()` is not a decision.** With no browser attached the
 *    chain answers `unavailable` immediately — "no answerer was reachable", not
 *    "a human declined". Reporting that would turn a waiting mirror into a
 *    refusal, so the local half keeps waiting instead.
 *
 * @module dsh-waypoint-agent/fanout
 */

import type { Context } from '@deepseek-ai/cordis'

/** The slice of the Typert gateway the fan-out probe reads. */
interface LiveClientProbe {
  hasLiveClient?: () => boolean
}

/**
 * Whether this Host can show a forwarded request in a remote browser.
 *
 * A Host that does not offer the probe answers `false`, deliberately: the caller
 * then keeps the exclusive claim, whose failure mode — one card, in the mirror,
 * nothing in the browser — is the known one. Guessing "yes" against an absent
 * probe would project the request anyway and leave a card in a browser that this
 * side may never be able to withdraw.
 *
 * The rule is inverted from `answeringClientAttached` on the local plugin side on
 * purpose. There, an absent probe must not read as "nobody is there", because the
 * cost of the wrong answer is refusing a question nobody declined. Here the cost
 * is a stranded duplicate card, so the conservative answer is the other one.
 *
 * @param ctx - the host context that owns the gateway.
 * @returns whether a browser is attached that could answer a forwarded request.
 */
export function remoteUiAttached(ctx: Context): boolean {
  const gateway = ctx.get('typertGateway') as LiveClientProbe | undefined
  if (gateway === undefined || typeof gateway.hasLiveClient !== 'function') return false
  try {
    return gateway.hasLiveClient()
  } catch (error) {
    ctx.logger.debug('dsh-waypoint-agent: gateway probe failed: %s', String(error))
    return false
  }
}

/** One side's answer, tagged so a race can tell which produced it. */
type Settled<L, R> =
  | { readonly side: 'local'; readonly value: L }
  | { readonly side: 'remote'; readonly value: R }
  | { readonly side: 'remote-ended'; readonly error: unknown }

/** What {@link raceLocalAndRemote} needs from its caller. */
export interface FanoutOptions<L, R = L> {
  /**
   * The forwarded request whose `signal` is replaced.
   *
   * Mutable by contract: this is DSH's own request object, not a frozen value.
   */
  readonly request: { signal?: AbortSignal }
  /** The waterfall's continuation — what reaches `dsh-api-remotes`. */
  readonly next: () => Promise<R>
  /** The local mirror's answer. The caller starts this before it asks to race. */
  readonly local: Promise<L>
  /**
   * Whether an outcome means "nobody answered", so the other side keeps waiting.
   *
   * Defaults to `undefined`, which treats every remote outcome as a decision —
   * correct only for callers whose remote half cannot fail closed. Both bridges
   * pass one.
   */
  readonly isRefusal?: (outcome: R) => boolean
  /**
   * Whether a local outcome means "this side cannot decide". A delegating
   * question is one: its continuation was already started, so the race waits for
   * that remote answer rather than withdrawing it and handing the caller a
   * refusal nobody made.
   */
  readonly isLocalDelegation?: (outcome: L) => boolean
  /** Diagnostic sink; the caller supplies the agent's logger. */
  readonly log?: (message: string, ...args: unknown[]) => void
  /**
   * Run after whichever side wins, before this helper returns, so a caller can
   * retire the losing half's record, timer or listener. A browser answer to a
   * question means the local card is cancelled; a browser answer to an approval
   * means its pending request is settled without an answer.
   */
  readonly onRemoteDecision?: (outcome: R) => void
}

/** The winning outcome and which side produced it. */
export type FanoutRace<T> =
  | { readonly outcome: T; readonly winner: 'local' }
  | { readonly outcome: T; readonly winner: 'remote' }

/**
 * Race one locally-answered request against the remote browser's copy of it.
 *
 * The caller has already decided to claim the request — its own subscriber gate
 * passed — and has started `local`. This withdraws the remote card the moment the
 * local side wins, and never reports the chain's fail-closed answer as a decision.
 *
 * When the remote side wins its answer is passed through unchanged: it is a real
 * human decision, and this side has no standing to reinterpret it.
 *
 * @param options - the request, the continuation, and the local answer.
 * @returns the winning outcome and which side produced it.
 * @throws whatever `local` rejected with, when the local side wins by failing.
 */
export async function raceLocalAndRemote<L, R = L>(options: FanoutOptions<L, R>): Promise<FanoutRace<L | R>> {
  const { request, next, local } = options
  const log = options.log ?? (() => {})

  // The child controller is what the Gateway projects. Aborting it withdraws the
  // browser's card; aborting the parent (the turn) would cancel the tool call.
  const fanout = new AbortController()
  const parent = request.signal
  if (parent !== undefined) {
    if (parent.aborted) fanout.abort(parent.reason)
    else parent.addEventListener('abort', () => { fanout.abort(parent.reason) }, { once: true })
  }

  const withdraw = (): void => {
    if (fanout.signal.aborted) return
    fanout.abort(new Error('answered in the local UI'))
  }

  const remote = async (): Promise<R> => {
    // Assigned before `next()` so the projection reads the child, not the turn.
    request.signal = fanout.signal
    return await next()
  }

  const remoteSettled: Promise<Settled<L, R>> = remote().then(
    (value): Settled<L, R> => ({ side: 'remote', value }),
      // A withdrawn event rejects here. That is the expected path when the local
      // side answers first, and an unhandled rejection would end this process.
    (error): Settled<L, R> => ({ side: 'remote-ended', error }),
  )
  const settled: Promise<Settled<L, R>> = Promise.race([
    remoteSettled,
    local.then((value): Settled<L, R> => ({ side: 'local', value })),
  ])

  const first = await settled

  if (first.side === 'local') {
    if (options.isLocalDelegation?.(first.value) === true) {
      const remoteResult = await remoteSettled
      if (remoteResult.side === 'remote' && options.isRefusal?.(remoteResult.value) !== true) {
        options.onRemoteDecision?.(remoteResult.value)
        return { outcome: remoteResult.value, winner: 'remote' }
      }
      // The remote half already started cannot answer either. Return the local
      // outcome so the caller can name that failure without calling next() again.
      return { outcome: first.value, winner: 'local' }
    }
    withdraw()
    return { outcome: first.value, winner: 'local' }
  }

  if (first.side === 'remote' && options.isRefusal?.(first.value) !== true) {
    options.onRemoteDecision?.(first.value)
    return { outcome: first.value, winner: 'remote' }
  }

  // Either the remote half failed closed or it ended without an answer. The local
  // card is the only one left, so wait for it and withdraw whatever remains.
  log(first.side === 'remote'
    ? 'the remote UI cannot answer this request; waiting for the local card only'
    : 'the remote UI could not answer this request: %s',
  ...first.side === 'remote' ? [] : [String(first.error)])
  const late = await local
  withdraw()
  return { outcome: late, winner: 'local' }
}
