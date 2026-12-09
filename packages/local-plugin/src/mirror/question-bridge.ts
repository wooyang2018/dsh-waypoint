/**
 * The question bridge: one remote question in, one local card, one outcome back.
 *
 * It lived inside the mirror's state machine, where the only things it used were
 * derived questions — is this remote Session mounted, is it a mirror, was its
 * workspace removed locally — and the wait table that pins a card to the frame
 * that will close it. Those arrive as closures and as `QuestionWaits`, so this
 * module owns the stream, the replay dedup and the dispatch, and nothing else.
 *
 * @module dsh-waypoint/mirror/question-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type {
  RemoteQuestionAnswerItem,
  RemoteQuestionOutcome,
  RemoteQuestionRequest,
} from '@dsh-waypoint/protocol'
import { answeringClientAttached } from './answering-client.ts'
import { isNoLocalAnswerer, key, noLocalAnswerer } from './events.ts'
import { QuestionWaits } from './question-waits.ts'
import type { MirrorRecord, MirrorRuntime, QuestionWait } from './types.ts'
import type { HostView } from '../hosts/types.ts'
import type { RemoteHostsService } from '../service.ts'

/** What the bridge reads from the mirror, as closures because it holds no state. */
export interface QuestionBridgeDeps {
  readonly ctx: Context
  readonly hosts: RemoteHostsService
  /** The mounted runtime of one remote Session, if it has one. */
  readonly runtimeFor: (hostId: string, remoteSessionId: string) => MirrorRuntime | undefined
  /** The persisted mirror record of one remote Session, if it has one. */
  readonly recordFor: (hostId: string, remoteSessionId: string) => MirrorRecord | undefined
  /** Whether this host has a locally removed workspace under this anchor. */
  readonly workspaceRemovedForAnchor: (hostId: string, anchor: string) => boolean
  readonly isSessionVisible: (localSessionId: string) => boolean
}

/** Bridge remote questions to the local question UI. */
export class QuestionBridge {
  readonly #ctx: Context
  readonly #hosts: RemoteHostsService
  readonly #runtimeFor: QuestionBridgeDeps['runtimeFor']
  readonly #recordFor: QuestionBridgeDeps['recordFor']
  readonly #workspaceRemovedForAnchor: QuestionBridgeDeps['workspaceRemovedForAnchor']
  readonly #isSessionVisible: QuestionBridgeDeps['isSessionVisible']
  /** The local wait each in-flight question holds, and its tombstone. */
  readonly #waits: QuestionWaits
  /**
   * Questions waiting for their mirror runtime to mount, keyed by host and remote
   * Session.
   *
   * The counterpart of the approval queue in `ApprovalBridge`: without a runtime
   * there is no local Session to publish a card against, so the request waits for
   * the mount (which flushes it) and for nothing else.
   */
  #pendingQuestions = new Map<string, RemoteQuestionRequest[]>()
  /** Question ids currently being dispatched, so a replayed id cannot double-dispatch. */
  #answeringQuestions = new Set<string>()
  #questionStreams = new Map<string, AbortController>()
  /**
   * The failure each host's question stream last reported.
   *
   * Only the message that was logged lives here, so a repeating failure stays at
   * debug level until the stream delivers a frame or reports something else.
   */
  readonly #questionStreamWarnings = new Map<string, string>()

  constructor(deps: QuestionBridgeDeps) {
    this.#ctx = deps.ctx
    this.#hosts = deps.hosts
    this.#runtimeFor = deps.runtimeFor
    this.#recordFor = deps.recordFor
    this.#workspaceRemovedForAnchor = deps.workspaceRemovedForAnchor
    this.#isSessionVisible = deps.isSessionVisible
    this.#waits = new QuestionWaits(deps.ctx)
  }

  /** Stop every host's question stream, so `dispose` leaves nothing running. */
  dispose(): void {
    for (const controller of this.#questionStreams.values()) controller.abort()
    this.#questionStreams.clear()
  }

  ensureStream(host: HostView): void {
    if (this.#questionStreams.has(host.id)) return
    // An agent that cannot answer has nothing to say; the remote browser keeps
    // the question and this host behaves exactly as it did before the bridge.
    // A hosts service that cannot answer the capability question at all (a test
    // double, or a host whose info has not arrived) is treated the same way:
    // the bridge is an addition, never a reason to fail a sync pass.
    let supported = false
    try {
      supported = this.#hosts.supportsAgent(host.id, 'question.follow')
    } catch {
      supported = false
    }
    if (!supported) return
    const controller = new AbortController()
    this.#questionStreams.set(host.id, controller)
    void (async () => {
      try {
        for await (const frame of this.#hosts.followQuestions(host.id, controller.signal)) {
          // Any frame proves the stream opened, so a failure that was being reported
          // is over and a later one of the same shape is news again.
          this.#questionStreamWarnings.delete(host.id)
          // Fire-and-forget, so the rejection has to be caught here: nothing else
          // awaits this call, and an unhandled one is a process exit for Node.
          if (frame.type === 'request') {
            void this.handle(host.id, frame.request).catch(error => {
              this.#ctx.logger.warn(
                'dsh-waypoint: question dispatch failed for %s/%s: %s',
                host.id,
                frame.request.id,
                String(error),
              )
            })
          }
          // A closed window arrives while the local card is still showing. Abort
          // that card's wait so it disappears with its own explanation instead of
          // accepting an answer the remote can no longer receive.
          else if (frame.type === 'expired') this.#expire(host.id, frame.id, frame.reason)
          // The replay is over. Every card absent from that list, and not closed by
          // a tombstone above, belongs to a question this host no longer holds.
          else if (frame.type === 'snapshot') this.#reconcile(host.id, frame.pending)
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          // A stream that keeps failing re-opens on every sync pass, so the same
          // failure would otherwise be logged at that cadence. One line per
          // distinct message per host is enough to make it visible; a stream that
          // opens again clears it (any frame below does), so a new failure type
          // reports itself.
          const message = String(error)
          if (this.#questionStreamWarnings.get(host.id) === message) {
            this.#ctx.logger.debug('dsh-waypoint: question stream %s still failing: %s', host.id, message)
          } else {
            this.#questionStreamWarnings.set(host.id, message)
            this.#ctx.logger.warn('dsh-waypoint: question stream %s failed: %s', host.id, message)
          }
        }
      } finally {
        this.#questionStreams.delete(host.id)
      }
    })()
  }

  /**
   * Dispatch one remote question at most once.
   *
   * A reconnecting stream replays every unanswered question, so the same id
   * arrives again while its card may still be on screen. Dispatching it twice
   * would stack a second card over the first and send two competing outcomes.
   */
  async handle(hostId: string, request: RemoteQuestionRequest): Promise<void> {
    const questionKey = `${hostId}\u0000${request.sessionId}\u0000${request.id}`
    if (this.#answeringQuestions.has(questionKey)) return
    this.#answeringQuestions.add(questionKey)
    try {
      await this.#dispatch(hostId, request)
    } finally {
      this.#answeringQuestions.delete(questionKey)
    }
  }

  /**
   * Drop one host's queued copy of a question the remote no longer holds.
   *
   * A queued question has no card yet, so nothing aborts; leaving it would make a
   * later flush dispatch a card whose answer the remote rejects as `not pending`.
   * The match is `(host, Session)` because a queue entry is keyed that way, and an
   * id alone would let one host's expiry clear another's queue.
   */
  #dropQueued(hostId: string, questionId: string): void {
    for (const [pendingKey, queued] of this.#pendingQuestions) {
      const remaining = queued.filter(request => !(
        request.id === questionId && pendingKey === key(hostId, request.sessionId)
      ))
      if (remaining.length === queued.length) continue
      if (remaining.length === 0) this.#pendingQuestions.delete(pendingKey)
      else this.#pendingQuestions.set(pendingKey, remaining)
    }
  }

  /**
   * Bridge one remote question to the local question UI.
   *
   * The local waterfall is rebuilt rather than forwarded: `dsh-api-remotes`
   * forwards `user-questions/request` to the browser for us, but only for a
   * request carrying its scoped Agent, which only this side can supply.
   *
   * Three outcomes reach the remote, and the difference matters:
   *
   * - `answer` — the batch the local card produced.
   * - `delegated` — no mirror can take it (removed workspace, unmounted
   *   Session, no attached Client that could answer, no local answerer at all).
   *   The remote then falls through to its own browser UI instead of parking the
   *   turn for a question this side will never show.
   * - `cancelled` — the card was closed, or the local wait aborted.
   *
   * The mirrored Session's visibility is deliberately **not** a gate. DSH
   * publishes a question card against the Session it belongs to, so a card for a
   * Session the Client is not currently showing is not wasted: it is the
   * Session list's "waiting answer" status, and it is still there when the user
   * opens that Session. Holding the request back until the Session happened to
   * be on screen hid the question from everywhere instead — the claim above has
   * already taken it away from the remote UI, so nothing rendered it and nothing
   * told the user it was waiting. A visibility heartbeat that stopped, or a user
   * reading the remote UI rather than the mirror, then parked the remote turn
   * indefinitely, which is the failure this whole bridge exists to prevent. The
   * queue is now only for the one case that resolves itself: a mirror whose
   * runtime has not mounted yet.
   */
  async #dispatch(hostId: string, request: RemoteQuestionRequest): Promise<void> {
    const runtime = this.#runtimeFor(hostId, request.sessionId)
    if (runtime === undefined) {
      const mirror = this.#recordFor(hostId, request.sessionId)
      // A removed workspace will never show this Session again, so hand the
      // question to the remote UI rather than queueing it forever.
      const removed = mirror !== undefined && this.#workspaceRemovedForAnchor(hostId, mirror.anchor)
      if (removed) {
        await this.#answer(hostId, request.id, { kind: 'delegated' })
        return
      }
      // The mirror has not mounted yet, so there is no card to publish against;
      // the mount flushes this queue. Anything longer-lived is a Session this
      // mirror will never show, and `#reconcile` drops it on the next stream
      // replay rather than leaving a card nobody can answer.
      this.#enqueue(hostId, request)
      return
    }
    // A forwarded waterfall is answered by an attached owner Client and by
    // nothing else. With none attached, the local wait never settles — no card
    // appears anywhere and the remote turn is parked for as long as it lives,
    // which is exactly the state `delegated` exists to break.
    if (!answeringClientAttached(this.#ctx)) {
      this.#ctx.logger.warn(
        'dsh-waypoint: no Client is attached to answer question %s from %s; handing it back to the remote UI',
        request.id,
        hostId,
      )
      await this.#answer(hostId, request.id, { kind: 'delegated' })
      return
    }
    if (!this.#isSessionVisible(runtime.record.localSessionId)) {
      this.#ctx.logger.debug(
        'dsh-waypoint: question %s belongs to %s, which is not on screen; publishing its card anyway so the Session list reports it',
        request.id,
        runtime.record.localSessionId,
      )
    }
    const local = new AbortController()
    this.#waits.open(hostId, request.id, {
      controller: local,
      runtime,
      questionId: request.id,
      ...request.callId === undefined ? {} : { callId: request.callId },
    })
    let outcome: RemoteQuestionOutcome = { kind: 'delegated' }
    try {
      const waterfall = this.#ctx.waterfall as unknown as (
        thisArg: unknown,
        name: string,
        request: unknown,
        next: () => Promise<unknown>,
      ) => Promise<unknown>
      const answer = await waterfall(
        scopeTarget(runtime.agent as never, runtime.agent as never),
        'user-questions/request',
        {
          questions: request.questions as never,
          agent: runtime.agent as never,
          signal: local.signal,
          // `wait` carries the call id only. A `timed: true` here would have the
          // local card attach to a foreground wait stream on *this* Host's
          // userQuestions service, which never heard of a remote call, so the
          // countdown stays on the remote and the card renders as blocking.
          ...request.callId === undefined ? {} : { wait: { callId: request.callId as never } },
        },
        async () => {
          throw noLocalAnswerer()
        },
      ) as { answers?: RemoteQuestionAnswerItem[] }
      const answers = Array.isArray(answer?.answers) ? answer.answers : []
      outcome = answers.length === 0
        ? { kind: 'cancelled' }
        : { kind: 'answer', answers }
    } catch (error) {
      // A closed card and a cancelled turn both surface here, and so does a
      // local rejection. Two of those are facts about a human, one is a fact
      // about this side:
      //
      // - `NO_PROVIDER` — the answerer chain ran out. No local card ever opened,
      //   so nobody declined anything; reporting `cancelled` would tell the model
      //   a human decided against a question they never saw, and would leave the
      //   remote UI that could have shown it permanently bypassed.
      // - anything else — a card that was closed, an aborted wait, a rejected
      //   batch. `cancelled` is what lets the remote tool call finish instead of
      //   waiting for an answer that is no longer coming.
      this.#ctx.logger.debug('dsh-waypoint: local question bridge ended: %s', String(error))
      outcome = isNoLocalAnswerer(error) ? { kind: 'delegated' } : { kind: 'cancelled' }
    } finally {
      this.#waits.take(hostId, request.id)
    }
    if (runtime.stopped) return
    if (runtime.expiredQuestions.delete(request.id)) {
      // The remote already reported this question closed and has dropped its
      // record, so answering would only earn a `not pending` rejection. The card
      // was aborted for the same reason; there is nothing left to tell anyone.
      return
    }
    if (runtime.remoteAnswered?.delete(request.id) === true) {
      // A browser answered this question while the local card was up. The Host
      // has already resolved the tool call, so posting here would be refused —
      // and reporting `cancelled` would tell the model a human declined a
      // question that has an answer.
      this.#ctx.logger.debug(
        'dsh-waypoint: question %s was answered in the remote UI; the local card closes without an answer',
        request.id,
      )
      return
    }
    await this.#answer(hostId, request.id, outcome)
  }

  /**
   * Close the local card whose remote window expired.
   *
   * The abort is what the card actually sees: its wait rejects, the composer
   * clears the draft, and the user is left with the explanation rather than an
   * input that would be rejected on submit.
   * @param hostId - host that reported the expiry.
   * @param questionId - remote question id, as sent on the stream.
   * @param reason - operator-facing sentence for why it closed.
   */
  #expire(hostId: string, questionId: string, reason: string): void {
    // A question that is still queued never got a card: the mirror was not mounted,
    // or no client was watching. Drop it so a later flush does not dispatch one the
    // remote can no longer receive an answer for.
    this.#dropQueued(hostId, questionId)
    const wait = this.#waits.take(hostId, questionId)
    if (wait === undefined) return
    // Mark it so the abort path does not report `cancelled`: the remote knows
    // already, and a second report would be rejected as `not pending`.
    this.#waits.gone(wait.runtime, questionId)
    this.#ctx.logger.info('dsh-waypoint: question %s closed on the remote: %s', questionId, reason)
    wait.controller.abort(new Error(reason))
  }

  /**
   * Close the local cards this host no longer holds.
   *
   * An expiry tombstone covers a window that shut while this bridge was away, but
   * the tombstone map is bounded and lives in memory: an agent restart clears it,
   * and a disconnect longer than its TTL outlives it. In both cases the next stream
   * replays neither a request nor an expiry for that question, so a card left over
   * from the previous stream would wait for an answer nobody will read. The
   * `snapshot` frame is what makes that state visible, and it arrives after the
   * replay — so anything a tombstone closed above was closed with the remote's own
   * reason, and only the silent losses reach here.
   *
   * A card closed here is marked gone first, for the same reason an expiry marks it:
   * the abort path reports `cancelled` otherwise, and `cancelled` claims a human
   * declined a question the remote never got an answer for.
   *
   * @param hostId - host that just finished its replay.
   * @param pending - the question ids that host still holds.
   */
  #reconcile(hostId: string, pending: readonly string[]): void {
    const held = new Set(pending)
    let closed = 0
    for (const questionId of [...this.#waits.ids(hostId)]) {
      if (held.has(questionId)) continue
      const wait = this.#waits.take(hostId, questionId)
      if (wait === undefined) continue
      this.#waits.gone(wait.runtime, questionId)
      wait.controller.abort(new Error('the question is no longer pending on the remote'))
      closed++
    }
    let dropped = 0
    // A queued question has no card, so nothing aborts: it is simply a card the
    // flush would have opened for a question the remote cannot receive an answer to.
    for (const [pendingKey, queued] of [...this.#pendingQuestions]) {
      for (const request of queued) {
        if (pendingKey !== key(hostId, request.sessionId)) continue
        if (held.has(request.id)) continue
        this.#dropQueued(hostId, request.id)
        dropped++
      }
    }
    if (closed === 0 && dropped === 0) return
    this.#ctx.logger.debug(
      'dsh-waypoint: %d question(s) on %s were no longer pending after its replay (%d closed, %d dropped)',
      closed + dropped,
      hostId,
      closed,
      dropped,
    )
  }

  /**
   * Close the local card for a question a browser already answered.
   *
   * The replay names the answered call by its tool call id, but the wire request
   * does not always carry one: `plan review` (`dsh-plan-mode`'s `EXIT_PLAN_MODE`)
   * and the legacy blocking `ask_user_question` both call `userQuestions.ask`
   * without `wait`, so their `callId` is absent. Correlating on the call id alone
   * therefore left those two cards open forever when a browser answered.
   *
   * The fallback is sound rather than a guess: a blocking question stops the turn
   * until it is answered, so a Session can hold exactly one open card. "The one
   * open card on that runtime" is that card, and when it is not exactly one the
   * correlation is refused rather than guessed.
   *
   * The wait is marked gone *before* the abort, for the reason `#expire` does it:
   * the abort path otherwise reports `cancelled`, and `cancelled` tells the model a
   * human declined a question the Host has already answered. The marker is keyed by
   * the question id, which every request carries, so the dispatch can always find
   * it again — a marker keyed by an absent call id would never be deleted.
   * @param runtime - the mirror whose card is open.
   * @param callId - tool call the answered question belongs to.
   */
  noteAnswered(runtime: MirrorRuntime, callId: string): void {
    const wait = this.#waits.byCallId(callId) ?? this.#onlyOpenWait(runtime)
    if (wait === undefined) {
      // No local card: either none was ever shown or it already closed.
      return
    }
    // A runtime built by a test double has no marker table; the wait handle is then
    // the whole story.
    runtime.remoteAnswered?.add(wait.questionId)
    this.#waits.gone(runtime, wait.questionId)
    this.#ctx.logger.debug(
      'dsh-waypoint: question %s was answered in the remote UI; closing the local card',
      wait.questionId,
    )
    wait.controller.abort(new Error('answered in the remote UI'))
  }

  /**
   * The single question card open on one runtime, when exactly one is.
   *
   * The correlation for a request that arrived without a `callId` — see
   * {@link noteAnswered}. Two open cards mean the id-less request cannot be told
   * apart, so this answers `undefined` and the card closes on its own expiry or
   * reconcile instead of closing the wrong one.
   */
  #onlyOpenWait(runtime: MirrorRuntime): QuestionWait | undefined {
    const open = this.#waits.all().filter(wait => wait.runtime === runtime)
    return open.length === 1 ? open[0] : undefined
  }

  /** Hold one question until its mirror runtime exists and a client shows it. */
  #enqueue(hostId: string, request: RemoteQuestionRequest): void {
    const pendingKey = key(hostId, request.sessionId)
    const queued = this.#pendingQuestions.get(pendingKey)
    if (queued === undefined) this.#pendingQuestions.set(pendingKey, [request])
    else if (!queued.some(item => item.id === request.id)) queued.push(request)
  }

  /**
   * Hand queued questions to the local UI once the mirror runtime exists.
   *
   * Mounting is the only gate that is still real: without a runtime there is no
   * Session to publish a card against. Whether the Client is showing that
   * Session is not — see `#dispatch` for why.
   */
  flush(record: MirrorRecord): void {
    if (this.#runtimeFor(record.hostId, record.remoteSessionId) === undefined) return
    const pendingKey = key(record.hostId, record.remoteSessionId)
    const queued = this.#pendingQuestions.get(pendingKey)
    if (queued === undefined) return
    this.#pendingQuestions.delete(pendingKey)
    for (const request of queued) {
      // Same reason as the stream's dispatch: a flush is fire-and-forget too, and
      // a rejection nobody awaits would reach the process rather than this log.
      void this.handle(record.hostId, request).catch(error => {
        this.#ctx.logger.warn(
          'dsh-waypoint: question dispatch failed for %s/%s: %s',
          record.hostId,
          request.id,
          String(error),
        )
      })
    }
  }

  /** Report one question outcome, logging rather than throwing on failure. */
  async #answer(
    hostId: string,
    questionId: string,
    outcome: RemoteQuestionOutcome,
  ): Promise<void> {
    await this.#hosts.answerQuestion(hostId, questionId, outcome).catch(error => {
      // The remote may have timed the wait out already; that is not retryable,
      // because a resent answer would land on whatever question now holds the id.
      this.#ctx.logger.warn('dsh-waypoint: question answer failed: %s', String(error))
    })
  }
}
