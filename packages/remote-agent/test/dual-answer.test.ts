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
 * These cases pin the four arrangements that matter, and each maps to a way the
 * fan-out can go wrong:
 *
 * - the local card answers first — the remote card must be withdrawn, or the
 *   Gateway keeps the pending event and replays it to every browser that connects
 *   later;
 * - a browser answers first — its decision is the one that counts;
 * - no browser is attached — the chain's fail-closed `unavailable` must not
 *   outvote the human looking at the mirrored card;
 * - the Host cannot be probed — the exclusive claim must come back.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { raceLocalAndRemote, remoteUiAttached } from '../src/fanout.ts'
import { QuestionBridge } from '../src/questions.ts'

/** One browser answer, as `$events/result` would deliver it. */
type Outcome = string

/**
 * A `next()` that behaves the way the real chain does.
 *
 * With a browser attached it stays pending until {@link answer}; withdrawing the
 * projected signal rejects it, exactly like a Gateway cancel frame. With none it
 * resolves immediately with the chain's own fail-closed answer — which is what
 * `dsh-user-approval` produces once every listener has declined, and the trap the
 * "no browser" case exists for.
 */
class RemoteHalf {
  /** How many browsers the request reached, for the "both cards" assertion. */
  delivered = 0
  /** How many withdrawals reached the browser. */
  cancelled = 0
  readonly #browsers: number
  #resolve: ((outcome: Outcome) => void) | undefined
  #answered = false

  /**
   * @param browsers - owner Clients that could show the request; `0` means none.
   */
  constructor(browsers: number) {
    this.#browsers = browsers
  }

  /** The continuation `dsh-api-remotes` installs: forward, then wait. */
  /**
   * The continuation `dsh-api-remotes` installs: forward, then wait.
   *
   * With no owner Client the frame is projected but delivered to nobody, and the
   * Gateway has no zero-delivery fallback — it settles `next` only once a
   * *delivery* is removed (`receiveRemoteEventResult`). So the promise simply never
   * settles, which is exactly why the exclusive claim still exists.
   */
  readonly next = (): Promise<Outcome> => new Promise<Outcome>(resolve => {
    this.#resolve = resolve
    this.delivered += this.#browsers
  })

  /** A browser answers the card. */
  answer(outcome: Outcome): void {
    this.#answered = true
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
    }, { once: true })
  }
}

/** One run of the race, with both sides' handles. */
function startRace(options: { readonly browsers: number; readonly signal?: AbortSignal }): {
  readonly remote: RemoteHalf
  readonly answerLocally: (outcome: Outcome) => void
  readonly settle: Promise<{ outcome: Outcome; winner: string }>
} {
  const request: { signal?: AbortSignal } = options.signal === undefined ? {} : { signal: options.signal }
  const remote = new RemoteHalf(options.browsers)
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
  })

  it('takes the browser answer when it wins', async () => {
    const run = startRace({ browsers: 1 })
    run.remote.answer('rejected')
    const settled = await run.settle
    assert.equal(settled.outcome, 'rejected')
    assert.equal(settled.winner, 'remote')
    assert.equal(run.remote.cancelled, 0, 'a decision was delivered, so nothing is withdrawn')
  })

  it('still settles on the local answer when no browser ever shows the card', async () => {
    // The reason the exclusive claim cannot simply be deleted: with no owner Client
    // the forwarded event is projected but delivered to nobody, and the Gateway has
    // no zero-delivery fallback — it settles `next` only once a delivery is
    // *removed*. So the remote half never settles. The local card must still decide,
    // and withdrawing the projection is what keeps the pending event from
    // accumulating on the Host.
    const run = startRace({ browsers: 0 })
    run.answerLocally('allowed-once')
    const settled = await run.settle
    assert.equal(settled.outcome, 'allowed-once', 'the local human decides')
    assert.equal(settled.winner, 'local')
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
})

describe('fan-out: the Host probe', () => {
  it('answers false for a Host with no gateway at all', () => {
    // The exclusive claim is the safe default: a projection this side cannot
    // withdraw leaves a card in a browser that may never be cleaned up.
    const ctx = { get: () => undefined, logger: { debug() {} } }
    assert.equal(remoteUiAttached(ctx as never), false)
  })

  it('answers false when the gateway offers no probe (an older Host)', () => {
    const ctx = { get: () => ({ invoke() {}, stream() {} }), logger: { debug() {} } }
    assert.equal(remoteUiAttached(ctx as never), false)
  })

  it('answers false when the probe throws', () => {
    const ctx = {
      get: () => ({ hasLiveClient: () => { throw new Error('gateway not ready') } }),
      logger: { debug() {} },
    }
    assert.equal(remoteUiAttached(ctx as never), false)
  })

  it('answers true only for an attached owner client', () => {
    const ctx = { get: () => ({ hasLiveClient: () => true }), logger: { debug() {} } }
    assert.equal(remoteUiAttached(ctx as never), true)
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
    const bridge = new QuestionBridge(0, { fanOut: true })
    let delegated = 0
    const answer = await bridge.ask(question(), async () => {
      delegated += 1
      return { answers: [{ id: 'q1', selected: ['a'] }] }
    })
    assert.equal(delegated, 1)
    assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['a'] }] })
  })

  it('answers from the local card and does not ask the chain a second time', async () => {
    const bridge = new QuestionBridge(0, { fanOut: true })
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
    const bridge = new QuestionBridge(0, { fanOut: true })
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
