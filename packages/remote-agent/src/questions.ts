/**
 * The question bridge: one Host's pending `ask_user_question` calls and the
 * tombstones of the ones that expired.
 *
 * It was a set of fields and six methods threaded through `RemoteAgentService`,
 * interspersed with approvals, prompts and terminals, so the rules that matter — a
 * question is claimed only when a stream is attached, an expiry deletes the record
 * but leaves a tombstone, an answer must name each question once — were three
 * hundred lines apart from each other.
 *
 * The class owns its own state; the service owns the Host binding that registers it
 * and re-exports `pruneQuestionExpiries` / `assertCompleteBatch` for the tests that
 * pin those rules without a Cordis host.
 *
 * @module dsh-waypoint-agent/questions
 */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type {
  AskUserQuestionAnswer,
  AskUserQuestionAnswerItem,
  AskUserQuestionRequest,
} from '@deepseek-ai/dsh-user-questions'
import type {
  AcceptedResult,
  RemoteQuestionAnswerItem,
  RemoteQuestionItem,
  RemoteQuestionOutcome,
  RemoteQuestionRequest,
} from '@dsh-waypoint/protocol'
import { RemoteProtocolError } from '@dsh-waypoint/protocol'

/**
 * One `ask_user_question` wait this agent is bridging.
 *
 * `resolve` is called with the local side's decision. `settled` guards the
 * paths that would otherwise double-settle: a local answer racing the timeout,
 * or a turn cancellation racing an in-flight answer.
 */
export interface PendingQuestion {
  readonly request: RemoteQuestionRequest
  resolve(outcome: RemoteQuestionOutcome): void
  readonly settled: () => boolean
}

/**
 * One expired question, kept so a stream that reconnects can still close its card.
 *
 * The expiry itself is a one-shot event and the pending record is deleted with it,
 * so without a tombstone a bridge that was disconnected at that moment would learn
 * about it neither from the replay of `questionRequests()` (the question is gone)
 * nor from `onQuestionExpired` (nobody was listening).
 */
export interface QuestionExpiry {
  readonly id: string
  readonly reason: string
  /** When the expiry was recorded, for the age bound in {@link pruneQuestionExpiries}. */
  readonly at: number
}

/**
 * How long an expiry stays replayable.
 *
 * A bound is required — a tombstone that outlives its Session is a leak, and an
 * unbounded one grows with every timed question a long-lived agent answers. Fifteen
 * minutes is far longer than any reconnect this bridge performs.
 */
const QUESTION_EXPIRY_TTL_MS = 15 * 60_000

/** Upper bound on tombstones; beyond it the oldest is dropped first. */
const MAX_QUESTION_EXPIRIES = 64

/**
 * Drop the tombstones a reconnecting stream can no longer need.
 *
 * Split out of the service so the bound itself is testable: a map that only ever
 * grows is a leak, and a TTL shorter than a reconnect is the same as no tombstone.
 * @param entries - expiry tombstones, oldest first in insertion order.
 * @param now - clock override for tests.
 */
export function pruneQuestionExpiries(entries: Map<string, QuestionExpiry>, now = Date.now()): void {
  for (const [id, entry] of entries) {
    if (now - entry.at > QUESTION_EXPIRY_TTL_MS) entries.delete(id)
  }
  while (entries.size > MAX_QUESTION_EXPIRIES) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) return
    entries.delete(oldest)
  }
}

/** One host's question bridge. */
export class QuestionBridge {
  readonly #pending = new Map<string, PendingQuestion>()
  readonly #events = new EventEmitter()
  /** Recently expired questions, oldest first, replayed when a stream opens. */
  readonly #expired = new Map<string, QuestionExpiry>()
  /**
   * Opaque tokens, one per attached question stream.
   *
   * The count, not the identity, is what matters: with no stream attached the local
   * plugin is not listening at all, and claiming the question would leave the remote
   * turn waiting for an answer nobody can give.
   */
  readonly #streams = new Set<object>()
  readonly #timeoutMs: number
  /**
   * Whether a claimed question is also shown in the remote Web UI.
   *
   * Off for `dualAnswer: 'local'` and for a Host whose Gateway cannot be probed,
   * because in both cases the bridge keeps the exclusive claim it had before
   * fan-out existed. See `fanout.ts`.
   */
  readonly #fanOut: boolean
  /** Diagnostic sink, so this module never reaches for a host logger itself. */
  readonly #log: (message: string, ...args: unknown[]) => void

  /**
   * @param timeoutMs - how long to wait for an answer; `0` waits indefinitely.
   * @param options - fan-out switch and diagnostics.
   */
  constructor(
    timeoutMs: number,
    options: {
      readonly fanOut?: boolean
      readonly log?: (message: string, ...args: unknown[]) => void
    } = {},
  ) {
    this.#timeoutMs = timeoutMs
    this.#fanOut = options.fanOut === true
    this.#log = options.log ?? (() => {})
  }

  /** Pending questions, replayed when a follower connects. */
  requests(): RemoteQuestionRequest[] {
    return [...this.#pending.values()].map(entry => entry.request)
  }

  /**
   * Recently expired questions, replayed after the pending ones.
   *
   * A bridge that was disconnected when the window closed has no other way to find
   * out: the pending record is gone, and the live event had no listener.
   * @returns the tombstones whose window closed within the replay bound.
   */
  expiries(): Array<{ id: string; reason: string }> {
    pruneQuestionExpiries(this.#expired)
    return [...this.#expired.values()].map(({ id, reason }) => ({ id, reason }))
  }

  /** Subscribe to new questions. */
  onRequest(listener: (request: RemoteQuestionRequest) => void): () => void {
    this.#events.on('request', listener)
    return () => { this.#events.off('request', listener) }
  }

  /** Subscribe to question expiries, so a local card can close itself. */
  onExpired(listener: (id: string, reason: string) => void): () => void {
    this.#events.on('expired', listener)
    return () => { this.#events.off('expired', listener) }
  }

  /**
   * Register one attached question stream.
   *
   * Registering is what makes {@link hasQuestionSubscriber} true, which in turn
   * decides whether this agent claims a question at all. The disposer is
   * idempotent so a stream whose socket closed twice cannot double-decrement.
   * @returns a disposer that removes this stream from the count.
   */
  attachStream(): () => void {
    const token: object = {}
    this.#streams.add(token)
    return () => { this.#streams.delete(token) }
  }

  /** Whether any local bridge is attached and able to answer a question. */
  hasSubscriber(): boolean {
    return this.#streams.size > 0
  }

  /**
   * Start the remote-UI half of one claimed question.
   *
   * The request's `signal` is replaced *before* `next()`, because
   * `dsh-api-gateway` projects the signal off the object the chain hands it —
   * that substitution is what lets this side withdraw the browser's card without
   * cancelling the tool call. See `fanout.ts`.
   *
   * The returned handle never rejects: a withdrawn delivery is the expected path
   * when the local card answers first, and an unhandled rejection would end this
   * process. `answer` has already been made safe.
   * @param next - the waterfall continuation, called exactly once.
   * @param request - the question whose signal is handed to the remote card.
   * @returns the remote answer and a way to withdraw it.
   */
  #startRemote(
    next: () => Promise<AskUserQuestionAnswer>,
    request: AskUserQuestionRequest,
  ): { readonly answer: Promise<AskUserQuestionAnswer | undefined>; readonly withdraw: () => void } {
    const fanout = new AbortController()
    const parent = request.signal
    if (parent !== undefined) {
      if (parent.aborted) fanout.abort(parent.reason)
      else parent.addEventListener('abort', () => { fanout.abort(parent.reason) }, { once: true })
    }
    request.signal = fanout.signal
    const answer = next().catch(error => {
      // Withdrawing the card, or a carrier going away, lands here.
      this.#log('the remote half of a bridged question ended: %s', String(error))
      return undefined
    })
    return {
      answer,
      withdraw: () => {
        if (fanout.signal.aborted) return
        fanout.abort(new Error('answered in the local UI'))
      },
    }
  }

  /**
   * Let the local card and the remote card race, and turn the winner into the
   * outcome the rest of {@link ask} already handles.
   *
   * Only two local outcomes race: a real answer batch, and `cancelled` (the card
   * was closed). `delegated` is decided by the caller, because it is not a
   * decision at all — it means no mirror could show the question.
   *
   * A remote `undefined` is not an answer either: it is the forwarded event
   * having ended (withdrawn, or no browser to show it), so the local card stays
   * the only one and its verdict is what this returns.
   * @param remote - the running remote half.
   * @param local - the pending local card verdict.
   * @returns which side decided, as a {@link RemoteQuestionOutcome}.
   */
  async #resolveBoth(
    remote: { readonly answer: Promise<AskUserQuestionAnswer | undefined>; readonly withdraw: () => void },
    local: Promise<RemoteQuestionOutcome>,
    retire: (outcome: RemoteQuestionOutcome) => void,
  ): Promise<RemoteQuestionOutcome> {
    type Settled =
      | { readonly side: 'local'; readonly value: RemoteQuestionOutcome }
      | { readonly side: 'remote'; readonly value: AskUserQuestionAnswer | undefined }
    const first = await Promise.race<Settled>([
      local.then(value => ({ side: 'local', value })),
      remote.answer.then(value => ({ side: 'remote', value })),
    ])
    if (first.side === 'local') {
      remote.withdraw()
      return first.value
    }
    if (first.value === undefined) {
      // The remote half ended without an answer. The mirror's card is all that is
      // left, so its verdict decides.
      this.#log('the remote half of a bridged question could not answer; using the local card')
      return await local
    }
    // A browser answered. Retire the local card before returning, or its timer and
    // pending record outlive the decision they were watching for — and its
    // composer keeps offering an answer the remote has already taken.
    retire({ kind: 'cancelled' })
    return {
      kind: 'answer',
      answers: first.value.answers.map(item => ({
        id: item.id,
        selected: [...item.selected],
        ...item.custom === undefined ? {} : { custom: item.custom },
      })),
    }
  }

  /**
   * Answer, delegate or cancel one pending question.
   *
   * `delegated` is accepted rather than rejected: it is the local side saying it
   * has no mirror for this Session, which is a normal state, not a protocol
   * error.
   *
   * A question whose window closed is not pending, and says so. DSH's late-reply
   * path would be the natural channel for it, but `userQuestions.answer()`
   * requires the exact live Agent that asked, and that instance is unregistered
   * once the turn continues — so accepting the answer here would promise a
   * delivery the host cannot make. The expiry frame closes the card instead.
   */
  answer(id: string, outcome: RemoteQuestionOutcome): AcceptedResult {
    const pending = this.#pending.get(id)
    if (pending === undefined || pending.settled()) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `question ${id} is not pending` })
    }
    pending.resolve(outcome)
    return { accepted: true }
  }

  /**
   * Retire one question whose window closed.
   *
   * Drops the pending record — nothing can deliver an answer to it any more — keeps
   * a bounded tombstone, and tells the attached stream. Both expiries (DSH's own
   * timed wait and this deployment's `questionTimeoutMs`) go through here, so a
   * reconnecting bridge sees them the same way.
   * @param id - the wire id the local card was opened with.
   * @param reason - operator-facing sentence for why it closed.
   */
  #recordExpiry(id: string, reason: string): void {
    this.#pending.delete(id)
    this.#expired.set(id, { id, reason, at: Date.now() })
    pruneQuestionExpiries(this.#expired)
    this.#events.emit('expired', id, reason)
  }

  /**
   * Bridge one question to the local mirror, or hand it back to the remote UI.
   *
   * Three decisions, in order:
   *
   * 1. **No subscriber** → `next()`. Claiming a question with nobody listening
   *    would park the remote turn until the timeout for no benefit.
   * 2. **Local side delegates** → `next()`. The mirror is gone or unmounted, so
   *    the remote browser is the only place a human can answer.
   * 3. **Local side answers** → resolve, after checking the batch names every
   *    question exactly once.
   *
   * A timeout never fabricates an answer. Returning an empty batch would tell
   * the model the user skipped the question, which is a different fact; the
   * rejection instead surfaces as a tool error the model can read and react to.
   */
  async ask(
    request: AskUserQuestionRequest,
    next: () => Promise<AskUserQuestionAnswer>,
  ): Promise<AskUserQuestionAnswer> {
    if (!this.hasSubscriber()) return await next()
    const id = randomUUID()
    const projected: RemoteQuestionRequest = {
      id,
      sessionId: String(request.agent?.id ?? ''),
      ...request.wait?.callId === undefined ? {} : { callId: String(request.wait.callId) },
      questions: request.questions.map(toRemoteQuestionItem),
    }
    let timedOut = false
    let expiredCallId: string | undefined
    // Captured out of the executor so a browser that answers first can retire this
    // card: without it the pending record, its timer and its abort listener would
    // outlive the decision, and the mirrored composer would keep offering an
    // answer the remote had already taken.
    let settleLocal: (value: RemoteQuestionOutcome) => void = () => {}
    const localOutcome = new Promise<RemoteQuestionOutcome>(resolve => {
      let settled = false
      const finish = (value: RemoteQuestionOutcome, keep = false): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        request.signal?.removeEventListener('abort', onAbort)
        // `keep` is only ever set on the expiry paths. It leaves the record for
        // `#recordQuestionExpiry` below, which deletes it and publishes the
        // tombstone in one step, so a reader never sees neither a pending
        // question nor a reason.
        if (!keep) this.#pending.delete(id)
        resolve(value)
      }
      settleLocal = value => { finish(value) }
      const onAbort = (): void => {
        // Two very different events abort this signal. DSH's own timed wait closes
        // with an `ASK_TIMED_OUT` reason and keeps the call answerable as a late
        // reply, so it is marked as an expiry; a cancelled turn carries any other
        // reason and withdraws the question.
        const reason = request.signal?.reason as { code?: unknown } | undefined
        if (reason?.code === 'ASK_TIMED_OUT') {
          timedOut = true
          expiredCallId = projected.callId
          finish({ kind: 'cancelled' }, true)
          return
        }
        finish({ kind: 'cancelled' })
      }
      // No clock by default, for the same reason `dsh-user-questions` has none:
      // the blocking tool is an `await`, and a bridge should not be the only
      // party that decides a person has taken too long. A deployment may opt
      // into a bound; `timedOut` then keeps that expiry distinguishable from a
      // user withdrawing the question, which is what `cancelled` reports.
      const timeout = this.#timeoutMs
      const timer = timeout > 0
        ? setTimeout(() => {
            timedOut = true
            expiredCallId = projected.callId
            finish({ kind: 'cancelled' }, true)
          }, timeout)
        : undefined
      timer?.unref?.()
      // A request can arrive on a signal that already aborted — a turn cancelled
      // between the handler being chosen and the bridge seeing it. Run the same
      // classification the listener would instead of assuming a withdrawal: an
      // `ASK_TIMED_OUT` reason still owes DSH its late-reply code.
      if (request.signal?.aborted === true) {
        onAbort()
        return
      }
      request.signal?.addEventListener('abort', onAbort, { once: true })
      this.#pending.set(id, {
        request: projected,
        resolve: finish,
        settled: () => settled,
      })
      this.#events.emit('request', projected)
    })
    // Fan-out: the mirrored card and the remote browser's card both describe this
    // pending question, so both may show it and the first answer wins. See
    // `fanout.ts` for why the waterfall cannot do this by itself.
    //
    // The remote half starts here, before any `await`, because a Cordis `next()`
    // may be called exactly once and the local answer below consumes several
    // turns of the microtask queue.
    const remoteHalf = this.#fanOut ? this.#startRemote(next, request) : undefined
    const outcome = remoteHalf === undefined
      ? await localOutcome
      : await this.#resolveBoth(remoteHalf, localOutcome, value => { settleLocal(value) })
    // An expiry is not a decision, and the record cannot stay: a submission would
    // land on a waterfall nobody awaits, because DSH's late-reply path needs the
    // live Agent that asked. What survives is a tombstone, so a bridge that
    // reconnects after this moment closes its card instead of offering an answer
    // that can never be delivered.
    //
    // This check sits AFTER the wait on purpose: the expiry happens *during* it,
    // and reading the flag before the window closes would miss every timeout.
    if (timedOut) {
      remoteHalf?.withdraw()
      const reason = 'the question window closed before it was answered'
      this.#recordExpiry(id, reason)
      // A timed wait keeps DSH's own code: `ASK_TIMED_OUT` is what tells DSH the
      // call may still be answered as a late reply. A blocking ask that this
      // deployment bounded has no such path, so it stays `ASK_CANCELLED`.
      throw questionError(reason, expiredCallId === undefined ? 'ASK_CANCELLED' : 'ASK_TIMED_OUT')
    }
    if (outcome.kind === 'delegated') {
      // A delegated local card means no mirror can show this question. With
      // fan-out the remote half is already running, so handing it `next()` again
      // would be the second call to a continuation that permits one — the remote
      // answer we already started *is* that delegation's destination.
      //
      // `undefined` here means the forwarded event ended without an answer (no
      // browser to show it, or the card was withdrawn). Reporting that as an
      // answer would invent one, and reporting it as `cancelled` would tell the
      // model a human declined a question nobody saw, so it stays the delegation
      // it was.
      if (remoteHalf === undefined) return await next()
      const remote = await remoteHalf.answer
      if (remote !== undefined) return remote
      throw questionError('no UI could show the question', 'ASK_ABORTED')
    }
    if (outcome.kind === 'cancelled') {
      // Two facts share the wire's `cancelled` kind but must not share a code:
      // a withdrawal says the user decided against the question, while an
      // expiry says the question was never seen. Reporting the second as
      // `ASK_CANCELLED` would have the model believe a human considered it.
      throw questionError('the user did not answer the question', 'ASK_CANCELLED')
    }
    assertCompleteBatch(projected.questions, outcome.answers)
    return { answers: outcome.answers.map(toAnswerItem) }
  }
}

/**
 * Project one DSH question onto its wire shape.
 *
 * `intent` is copied verbatim. It names a presentation the *asking* host chose,
 * and the local renderer decides by tag whether it recognises one; interpreting
 * it here would make the bridge reject a tag added by a newer DSH.
 */
function toRemoteQuestionItem(item: AskUserQuestionRequest['questions'][number]): RemoteQuestionItem {
  return {
    id: item.id,
    question: item.question,
    ...item.detail === undefined ? {} : { detail: item.detail },
    ...item.header === undefined ? {} : { header: item.header },
    ...item.options === undefined ? {} : {
      options: item.options.map(option => ({
        label: option.label,
        ...option.description === undefined ? {} : { description: option.description },
      })),
    },
    ...item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect },
    ...item.intent === undefined ? {} : { intent: item.intent as unknown as RemoteQuestionItem['intent'] },
  }
}

/** Project one wire answer back onto the DSH answer item. */
function toAnswerItem(answer: RemoteQuestionAnswerItem): AskUserQuestionAnswerItem {
  return {
    id: answer.id,
    selected: [...answer.selected],
    ...answer.custom === undefined ? {} : { custom: answer.custom },
  }
}

/**
 * Build a failure the user-questions seam recognises without importing it.
 *
 * `UserQuestionError` is a plain `HarnessError` subclass whose meaning is its
 * `name` and `code`: `ask()` restores an error that carries both, which is how a
 * bridge rejection reaches the model as a typed tool failure rather than an
 * anonymous crash. Constructing the shape directly keeps this package free of a
 * *value* dependency on a peer the host profile owns — a value import would fail
 * at load time on a host that has the tool installed under a different path,
 * which is exactly the case the `question.follow` capability check exists for.
 */
function questionError(message: string, code: string): Error {
  const error = new Error(message)
  error.name = 'UserQuestionError'
  return Object.assign(error, { code })
}

/**
 * Reject an answer batch that does not name each question exactly once.
 *
 * The owner of the asked questions is the only side that can check this: the
 * gateway validated the shape from the type, not the batch's correspondence to
 * this call. Delivering a partial batch would have the model treat an unanswered
 * question as answered-by-omission.
 */
function assertCompleteBatch(
  questions: readonly RemoteQuestionItem[],
  answers: readonly RemoteQuestionAnswerItem[],
): void {
  const answered = new Set(answers.map(answer => answer.id))
  if (answered.size !== answers.length
    || questions.length !== answers.length
    || !questions.every(question => answered.has(question.id))) {
    throw questionError(
      `the answer batch must name each of its ${String(questions.length)} questions exactly once`,
      'BAD_ANSWER',
    )
  }
}

export { assertCompleteBatch, toRemoteQuestionItem }
