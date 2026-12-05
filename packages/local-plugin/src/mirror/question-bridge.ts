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
import { isNoLocalAnswerer, noLocalAnswerer } from './events.ts'
import type { QuestionWaits } from './question-waits.ts'
import type { MirrorRecord, MirrorRuntime } from './types.ts'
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
  /** The waits this bridge opens its cards in, and reads a tombstone back from. */
  readonly waits: QuestionWaits
  /** Hold one question until its mirror runtime mounts. */
  readonly enqueue: (hostId: string, request: RemoteQuestionRequest) => void
  /** Close the local card whose remote window expired. */
  readonly expire: (hostId: string, questionId: string, reason: string) => void
  /** Close the local cards this host no longer holds. */
  readonly reconcile: (hostId: string, pending: readonly string[]) => void
}

/** Bridge remote questions to the local question UI. */
export class QuestionBridge {
  readonly #ctx: Context
  readonly #hosts: RemoteHostsService
  readonly #runtimeFor: QuestionBridgeDeps['runtimeFor']
  readonly #recordFor: QuestionBridgeDeps['recordFor']
  readonly #workspaceRemovedForAnchor: QuestionBridgeDeps['workspaceRemovedForAnchor']
  readonly #isSessionVisible: QuestionBridgeDeps['isSessionVisible']
  readonly #waits: QuestionWaits
  readonly #enqueue: QuestionBridgeDeps['enqueue']
  readonly #expire: QuestionBridgeDeps['expire']
  readonly #reconcile: QuestionBridgeDeps['reconcile']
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
    this.#waits = deps.waits
    this.#enqueue = deps.enqueue
    this.#expire = deps.expire
    this.#reconcile = deps.reconcile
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
          if (frame.type === 'request') void this.handle(host.id, frame.request)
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
      // mirror will never show, and `#reconcileQuestions` drops it on the next
      // stream replay rather than leaving a card nobody can answer.
      this.#enqueue(hostId, request)
      return
    }
    // A forwarded waterfall is answered by an attached owner Client and by
    // nothing else. With none attached, the local wait never settles — no card
    // appears anywhere and the remote turn is parked for as long as it lives,
    // which is exactly the state `delegated` exists to break.
    if (!this.#answeringClientAttached()) {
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
    this.#waits.open(hostId, request.id, { controller: local, runtime })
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
    await this.#answer(hostId, request.id, outcome)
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

  /**
   * Whether any attached Client could answer a forwarded question.
   *
   * `user-questions/request` reaches a Client as a forwarded waterfall, and the
   * Host delivers one to owner Clients only. With none attached the forward is
   * never settled by either side: no card opens anywhere, and the local wait
   * parks the remote turn for the rest of its life. That is not a rare state —
   * it is every headless run and every closed window — so the bridge asks before
   * claiming, and hands the question back when the answer is no.
   *
   * A Host without the probe (an older release, or a test double that provides
   * only the seams the mirror patches) answers `undefined`, and the bridge keeps
   * the behaviour it had before this check existed.
   * @returns whether a Client that can answer a forwarded waterfall is attached.
   */
  #answeringClientAttached(): boolean {
    const gateway = this.#ctx.get('typertGateway') as { hasLiveClient?: () => boolean } | undefined
    if (gateway === undefined || typeof gateway.hasLiveClient !== 'function') return true
    try {
      return gateway.hasLiveClient()
    } catch (error) {
      // A probe that fails must not turn a question into a refusal: assume the
      // Client is there and let the ordinary path decide.
      this.#ctx.logger.debug('dsh-waypoint: Client probe failed: %s', String(error))
      return true
    }
  }
}
