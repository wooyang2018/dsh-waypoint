/**
 * A browser answering a card the mirror is also showing must close that card.
 *
 * `dualAnswer: both` gives one pending decision two cards: the mirror's and the
 * remote Web UI's. When the browser's wins, the Host records the outcome in the
 * Remote Session log and the replay brings it here — there is no downward frame
 * for it — so `noteAnswered` is the only thing that closes the local card.
 *
 * The first version correlated that replay with the tool call id, and that was
 * wrong for the two shapes that matter most: `plan review` (`dsh-plan-mode`'s
 * `EXIT_PLAN_MODE`) and the legacy blocking `ask_user_question` both call
 * `userQuestions.ask` **without** `wait`, so their wire request carries no
 * `callId` at all. Their cards stayed open while the Host already held an answer,
 * and the composer went on offering one that would be refused as `not pending`.
 *
 * These cases drive the bridge directly rather than through a host fixture,
 * because what is under test is one correlation rule and the shapes it must accept;
 * a fixture would add a stream, a snapshot and a projection to answer the same
 * question.
 *
 * @module test/question-answered-elsewhere
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { RemoteQuestionRequest } from '@dsh-waypoint/protocol'

import { QuestionBridge } from '../../src/mirror/question-bridge.ts'
import type { MirrorRuntime } from '../../src/mirror/types.ts'

/** A bridge whose waterfall refuses, so a card stays open until something closes it. */
function bridge(): QuestionBridge {
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    // `#dispatch` rebuilds the local waterfall; one that never settles leaves the
    // card waiting, which is the state an unanswered question is in on a live
    // mirror. A waterfall that *rejects* would instead take the wait down in the
    // dispatch's `finally`, and there would be no card left to close.
    waterfall: () => new Promise(() => {}),
    get: (name: string) => name === 'typertGateway' ? { hasLiveClient: () => true } : undefined,
  }
  return new QuestionBridge({
    ctx: ctx as never,
    hosts: {
      supportsAgent: () => true,
      followQuestions: async function* () {},
      answerQuestion: async () => ({ accepted: true }),
    } as never,
    runtimeFor: () => runtime,
    recordFor: () => runtime.record,
    workspaceRemovedForAnchor: () => false,
    isSessionVisible: () => true,
  })
}

/** One mounted mirror, as far as these cases read it. */
const runtime = {
  record: { hostId: 'host-a', remoteSessionId: 'remote-session', localSessionId: 'local' },
  agent: {},
  stopped: false,
  expiredQuestions: new Set<string>(),
  remoteAnswered: new Set<string>(),
} as unknown as MirrorRuntime

/** Let the bridge's dispatch reach the point where a card is held. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise(done => setImmediate(done))
}

/**
 * Open one card by handing the bridge a request frame.
 *
 * `handle` is not awaited: its dispatch blocks on the local waterfall, which is
 * exactly the "a card is waiting for a human" state these cases need. Awaiting it
 * would block the test instead of the bridge.
 */
async function openCard(b: QuestionBridge, request: RemoteQuestionRequest): Promise<void> {
  void (b as unknown as {
    handle: (hostId: string, request: RemoteQuestionRequest) => Promise<void>
  }).handle('host-a', request)
  await settle()
}

describe('a question answered in the remote UI', () => {
  it('closes a card whose request carried no call id (plan review, legacy ask)', async () => {
    const b = bridge()
    try {
      await openCard(b, {
        id: 'plan-review',
        sessionId: 'remote-session',
        questions: [{ id: 'q1', question: 'Approve this plan?', detail: '# Do the thing' }],
      })
      assert.equal(runtime.remoteAnswered.size, 0, 'nothing is marked before the browser answers')

      // The browser answers; the Host writes `tool/result`, whose message names a
      // call id this side never received.
      b.noteAnswered(runtime, 'call-from-the-browser')

      // The marker must be keyed by something the dispatch tail can delete, or it
      // accumulates forever on a long-lived mirror.
      assert.equal(runtime.remoteAnswered.size, 1, 'exactly one marker was left for the dispatch tail')
    } finally { b.dispose() }
  })

  it('closes a card whose request did carry one', async () => {
    const b = bridge()
    try {
      runtime.remoteAnswered.clear()
      await openCard(b, {
        id: 'timed-question',
        sessionId: 'remote-session',
        callId: 'call-7',
        questions: [{ id: 'q1', question: 'Which one?' }],
      })
      b.noteAnswered(runtime, 'call-7')
      assert.equal(runtime.remoteAnswered.size, 1, 'the marker names the card the replay pointed at')
    } finally { b.dispose() }
  })

  it('does not guess when two cards are open on one runtime', async () => {
    // A blocking question holds its turn, so this cannot happen on a healthy mirror;
    // closing the wrong card is worse than leaving both to their own expiry, which
    // is what the reconcile frame is for.
    const b = bridge()
    try {
      runtime.remoteAnswered.clear()
      await openCard(b, {
        id: 'first',
        sessionId: 'remote-session',
        questions: [{ id: 'q1', question: 'First?' }],
      })
      await openCard(b, {
        id: 'second',
        sessionId: 'remote-session',
        questions: [{ id: 'q1', question: 'Second?' }],
      })
      b.noteAnswered(runtime, 'unrelated-call')
      assert.equal(runtime.remoteAnswered.size, 0, 'an ambiguous correlation marks nothing')
    } finally { b.dispose() }
  })
})
