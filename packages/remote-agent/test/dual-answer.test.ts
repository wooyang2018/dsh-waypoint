/**
 * Both bridges show a claimed request in the remote Web UI as well.
 *
 * A mirrored Session is a view of a conversation running on the host, so the
 * pending decision belongs in both UIs and whichever is answered first wins. The
 * waterfall cannot express that alone: the first listener to settle a request
 * vetoes every later one, so a `prepend`ed bridge that claims the request takes it
 * away from `dsh-api-remotes` — the listener that forwards it to a browser. That
 * exclusivity was the reported defect: opening the remote Web UI showed no card at
 * all, because this side had already claimed it.
 *
 * There is no longer a mode or a probe that decides whether to fan out. A claimed
 * request always starts `next()` as well; the Gateway keeps a pending forwarded
 * event and replays it to an owner Client that connects later, and a child-signal
 * abort withdraws it when the local card answers first. These cases pin the
 * arrangements that matter, using a `next()` that behaves the way the Gateway
 * does:
 *
 * - the local card answers first — the remote card must be withdrawn, so the
 *   pending event is not replayed to every browser that connects later;
 * - a browser answers first — its decision is the one that counts;
 * - no browser is attached yet — the pending event waits for an owner Client,
 *   which receives it on connect; the local answer is still accepted meanwhile;
 * - the chain refuses or delegates — that is not a human decision, so the local
 *   card keeps waiting and decides;
 * - the Host cannot be probed — there is nothing to probe any more.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { raceLocalAndRemote } from '../src/fanout.ts'
import { QuestionBridge } from '../src/questions.ts'

/** One browser answer, as `$events/result` would deliver it. */
type Outcome = string

/**
 * A `next()` that behaves the way the real chain does.
 *
 * With a browser attached it stays pending until {@link answer}; withdrawing the
 * projected signal rejects it, exactly like a Gateway cancel frame. With none it
 * stays pending too: the pending event is kept and replayed by {@link connect},
 * which is what the Gateway's `openRemoteEvents` does for owner Clients. A
 * fail-closed chain (a Host with no remote carrier listening) answers
 * `unavailable` immediately instead, and a delegating question answers with an
 * empty batch.
 */
class RemoteHalf {
  /** How many browsers the request reached, for the "both cards" assertion. */
  delivered = 0
  /** How many withdrawals reached the browser. */
  cancelled = 0
  /** Whether the projected event is still waiting for an owner Client. */
  pending: boolean
  /** Whether a local withdrawal removed the pending event. */
  withdrawn = false
  readonly #browsers: number
  readonly #refusal: Outcome | undefined
  readonly #delegated: boolean | undefined
  #resolve: ((outcome: Outcome) => void) | undefined
  #reject: ((error: Error) => void) | undefined
  #answered = false

  /**
   * @param options.browsers - owner Clients attached when the request is projected.
   * @param options.refusal - a fail-closed answer, when the Host has no remote carrier.
   * @param options.delegated - answer with an empty batch, as a delegating carrier does.
   */
  constructor(options: { readonly browsers: number; readonly refusal?: Outcome; readonly delegated?: boolean }) {
    this.#browsers = options.browsers
    this.#refusal = options.refusal
    this.#delegated = options.delegated
    this.pending = this.#refusal === undefined && !this.#delegated
  }

  /** The continuation `dsh-api-remotes` installs: forward, then wait. */
  readonly next = (): Promise<Outcome> => {
    if (this.#refusal !== undefined) return Promise.resolve(this.#refusal)
    if (this.#delegated) return Promise.resolve('')
    if (this.#browsers > 0) this.delivered += this.#browsers
    return new Promise<Outcome>((resolve, reject) => {
      this.#resolve = resolve
      this.#reject = reject
    })
  }

  /** An owner Client connects: the Gateway replays every pending event to it. */
  connect(): void {
    if (!this.pending || this.#answered) return
    this.delivered += 1
  }

  /** A browser answers the card. */
  answer(outcome: Outcome): void {
    this.#answered = true
    this.pending = false
    this.#resolve?.(outcome)
  }

  /**
   * Register the withdrawal listener the Gateway installs.
   *
   * Called after the bridge replaces `request.signal`, which is the whole point:
   * the test can only observe the child controller if the replacement happened
   * before `next()`.
   */
  watch(signal: AbortSignal | undefined): void {
    signal?.addEventListener('abort', () => {
      if (this.#answered) return
      this.cancelled += 1
      if (this.pending) {
        this.pending = false
        this.withdrawn = true
        // `cancelRemoteEvent` rejects the forwarded promise. Nothing awaits `next`
        // besides the race, which handles it.
        this.#reject?.(new Error('typert gateway: Remote event was cancelled'))
      }
    }, { once: true })
  }
}

/** One run of the race, with both sides' handles. */
function startRace(options: {
  readonly browsers: number
  readonly refusal?: Outcome
  readonly delegated?: boolean
  readonly signal?: AbortSignal
}): {
  readonly remote: RemoteHalf
  readonly answerLocally: (outcome: Outcome) => void
  readonly settle: Promise<{ outcome: Outcome; winner: string }>
} {
  const request: { signal?: AbortSignal } = options.signal === undefined ? {} : { signal: options.signal }
  const remote = new RemoteHalf(options)
  let resolveLocal: ((outcome: Outcome) => void) | undefined
  const local = new Promise<Outcome>(resolve => { resolveLocal = resolve })
  const next = async (): Promise<Outcome> => {
    const pending = remote.next()
    // Registered here rather than in the harness so it sees the signal the bridge
    // assigned, which is the child controller.
    remote.watch(request.signal)
    return await pending
  }
  return {
    remote,
    answerLocally: outcome => { resolveLocal?.(outcome) },
    settle: raceLocalAndRemote({
      request,
      next,
      local,
      isRefusal: outcome => outcome === 'unavailable',
      isLocalDelegation: outcome => outcome === 'delegated',
    }),
  }
}

describe('fan-out: both UIs show one pending request', () => {
  it('forwards the request to the browser as well as a local card', () => {
    const run = startRace({ browsers: 1 })
    void run.settle
    assert.equal(run.remote.delivered, 1, 'the browser must receive the request too')
  })

  it('takes the local answer when the local card wins, and withdraws the remote card', async () => {
    const run = startRace({ browsers: 1 })
    run.answerLocally('allowed-once')
    const settled = await run.settle
    assert.equal(settled.outcome, 'allowed-once')
    assert.equal(settled.winner, 'local')
    assert.equal(run.remote.cancelled, 1, 'the remote card must be withdrawn')
    assert.equal(run.remote.pending, false, 'the pending event is removed, not left for a later browser')
  })

  it('takes the browser answer when it wins', async () => {
    const run = startRace({ browsers: 1 })
    run.remote.answer('rejected')
    const settled = await run.settle
    assert.equal(settled.outcome, 'rejected')
    assert.equal(settled.winner, 'remote')
    assert.equal(run.remote.cancelled, 0, 'a decision was delivered, so nothing is withdrawn')
  })

  it('starts pending with no browser, replays to an owner that connects later, and lets it answer', async () => {
    // The old exclusive claim existed because a zero-delivery projection never
    // settles. The Gateway keeps it pending and replays it when an owner Client
    // connects; so it is safe to project without probing.
    const run = startRace({ browsers: 0 })
    assert.equal(run.remote.delivered, 0)
    assert.equal(run.remote.pending, true, 'the event waits for an owner Client')
    run.remote.connect()
    assert.equal(run.remote.delivered, 1, 'the owner receives the replayed pending event')
    run.remote.answer('rejected')
    const settled = await run.settle
    assert.equal(settled.outcome, 'rejected')
    assert.equal(settled.winner, 'remote')
  })

  it('still settles on the local answer when no browser ever shows the card, and clears the pending event', async () => {
    const run = startRace({ browsers: 0 })
    run.answerLocally('allowed-once')
    const settled = await run.settle
    assert.equal(settled.outcome, 'allowed-once', 'the local human decides')
    assert.equal(settled.winner, 'local')
    assert.equal(run.remote.withdrawn, true, 'the pending projection is cancelled so no later browser replays it')
  })

  it('does not treat an aborted turn as a remote decision', async () => {
    const controller = new AbortController()
    controller.abort(new Error('the turn was cancelled'))
    const run = startRace({ browsers: 1, signal: controller.signal })
    run.answerLocally('cancelled')
    const settled = await run.settle
    assert.equal(settled.outcome, 'cancelled')
    assert.equal(settled.winner, 'local', 'a cancelled turn is never a browser decision')
  })

  it('does not treat a fail-closed remote chain as a decision and keeps waiting for the local card', async () => {
    const run = startRace({ browsers: 0, refusal: 'unavailable' })
    run.answerLocally('allowed-once')
    const settled = await run.settle
    assert.equal(settled.outcome, 'allowed-once')
    assert.equal(settled.winner, 'local')
  })

  it('a local delegation waits on the already-started remote half instead of calling next twice', async () => {
    const run = startRace({ browsers: 1, delegated: true })
    run.answerLocally('delegated')
    const settled = await run.settle
    assert.equal(settled.outcome, '')
    assert.equal(settled.winner, 'remote')
  })
})

describe('fan-out: question bridge', () => {
  const question = (): { questions: Array<{ id: string; question: string; header: string; options: Array<{ label: string }> }> } => ({
    questions: [{ id: 'q1', question: 'Which?', header: 'H', options: [{ label: 'a' }] }],
  })

  it('does not claim the remote half without a subscriber', async () => {
    // No stream: the pre-existing gate still wins and the browser keeps the
    // question. Double-dispatching here would show a card in a mirror nobody has
    // attached to.
    const bridge = new QuestionBridge(0)
    let delegated = 0
    const answer = await bridge.ask(question(), async () => {
      delegated += 1
      return { answers: [{ id: 'q1', selected: ['a'] }] }
    })
    assert.equal(delegated, 1)
    assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['a'] }] })
  })

  it('answers from the local card and does not ask the chain a second time', async () => {
    const bridge = new QuestionBridge(0)
    const detach = bridge.attachStream()
    let asked = 0
    const pending = bridge.ask(question(), async () => {
      asked += 1
      return { answers: [] }
    })
    const [request] = bridge.requests()
    assert.ok(request !== undefined, 'an attached bridge must park the question')
    // Fan-out means the continuation is entered once up front — that call *is* the
    // remote card. The local answer then wins the race, and its verdict is what
    // the model sees.
    assert.equal(asked, 1, 'the remote half is started before the local answer exists')
    bridge.answer(request.id, { kind: 'answer', answers: [{ id: 'q1', selected: ['a'] }] })
    const result = await pending
    assert.deepEqual(result.answers, [{ id: 'q1', selected: ['a'] }])
    assert.equal(asked, 1, 'winning locally must not ask the chain again')
    detach()
  })

  it('resolves through the chain when the local card delegates', async () => {
    // `delegated` is not a decision: no mirror can show the question, so the
    // browser answers it. With fan-out that half is already running, so the
    // delegation must not call `next()` a second time.
    const bridge = new QuestionBridge(0)
    const detach = bridge.attachStream()
    let delegated = 0
    const pending = bridge.ask(question(), async () => {
      delegated += 1
      return { answers: [{ id: 'q1', selected: ['b'] }] }
    })
    const [request] = bridge.requests()
    assert.ok(request !== undefined)
    bridge.answer(request.id, { kind: 'delegated' })
    const result = await pending
    assert.deepEqual(result.answers, [{ id: 'q1', selected: ['b'] }])
    assert.ok(delegated <= 1, 'a continuation that permits one call must not be called twice')
    detach()
  })
})
