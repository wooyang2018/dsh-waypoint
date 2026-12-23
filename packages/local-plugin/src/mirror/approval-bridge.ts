/**
 * The approval bridge: one remote approval in, one local card, one answer out.
 *
 * It lived inside the mirror's state machine, where the only thing it actually
 * used from it was three derived questions — is this remote Session mounted, is
 * it a mirror at all, and was its workspace removed locally. Those arrive here as
 * closures, so this module owns the streams, the replay dedup and the queue that
 * waits for a mount, and nothing else.
 *
 * @module dsh-waypoint/mirror/approval-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { ApprovalOutcome, RemoteApprovalRequest } from '@dsh-waypoint/protocol'
import { answeringClientAttached } from './answering-client.ts'
import { key } from './events.ts'
import { outdatedAgent } from '../remote/namespace-policy.ts'
import type { MirrorRecord, MirrorRuntime } from './types.ts'
import type { HostView } from '../hosts/types.ts'
import type { RemoteHostsService } from '../service.ts'

/**
 * How many approvals one Session may hold before its Session mounts.
 *
 * A pending approval blocks the remote turn that raised it, so more than a handful
 * waiting at once already means this side is not draining them — and the ones at
 * the front are the least likely to still matter. Matches the shape
 * `MAX_PENDING_NOTICES` gives the notice queue rather than a limit derived from
 * anything: it exists so the queue cannot grow without bound, not to be hit.
 */
export const MAX_PENDING_APPROVALS = 8

/** What the bridge reads from the mirror, as closures because it holds no state. */
export interface ApprovalBridgeDeps {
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

/** Bridge remote approvals to the local approval UI. */
export class ApprovalBridge {
  readonly #ctx: Context
  readonly #hosts: RemoteHostsService
  readonly #runtimeFor: ApprovalBridgeDeps['runtimeFor']
  readonly #recordFor: ApprovalBridgeDeps['recordFor']
  readonly #workspaceRemovedForAnchor: ApprovalBridgeDeps['workspaceRemovedForAnchor']
  readonly #isSessionVisible: ApprovalBridgeDeps['isSessionVisible']
  #pendingApprovals = new Map<string, RemoteApprovalRequest[]>()
  #approvingApprovals = new Set<string>()
  #approvalStreams = new Map<string, AbortController>()
  /**
   * The local wait of every approval card currently on screen, keyed by host and
   * tool call id.
   *
   * The remote Web UI may answer while this card is still up, and the only thing
   * that closes a local card is aborting the controller its waterfall was given.
   * The tool call is the key because that is what `approval/decided` is
   * correlated to on replay (see `#noteRemoteAnswer` in `service.ts`). The wire
   * id and the runtime are kept beside it so a `snapshot` on a reconnected stream
   * can find the card the host no longer holds, the same way `QuestionWaits`
   * does for questions.
   */
  readonly #openCards = new Map<string, {
    readonly controller: AbortController
    readonly mark: string
    readonly approvalId: string
    readonly runtime: MirrorRuntime
  }>()

  constructor(deps: ApprovalBridgeDeps) {
    this.#ctx = deps.ctx
    this.#hosts = deps.hosts
    this.#runtimeFor = deps.runtimeFor
    this.#recordFor = deps.recordFor
    this.#workspaceRemovedForAnchor = deps.workspaceRemovedForAnchor
    this.#isSessionVisible = deps.isSessionVisible
  }

  /** Stop every host's approval stream, so `dispose` leaves nothing running. */
  dispose(): void {
    for (const controller of this.#approvalStreams.values()) controller.abort()
    this.#approvalStreams.clear()
  }

  ensureStream(host: HostView): void {
    if (this.#approvalStreams.has(host.id)) return
    if (!this.#hosts.supportsAgent(host.id, 'approval.follow')) {
      throw outdatedAgent('approval stream', host.id)
    }
    const controller = new AbortController()
    this.#approvalStreams.set(host.id, controller)
    void (async () => {
      try {
        for await (const frame of this.#hosts.followApprovals(host.id, controller.signal)) {
          // Fire-and-forget, so the rejection has to be caught here: nothing else
          // awaits this call, and an unhandled one is a process exit for Node.
          if (frame.type === 'request') {
            void this.handle(host.id, frame.request).catch(error => {
              this.#ctx.logger.warn(
                'dsh-waypoint: approval dispatch failed for %s/%s: %s',
                host.id,
                frame.request.id,
                String(error),
              )
            })
          }
          // The replay is over. Anything queued that this host no longer holds is an
          // approval nothing on that machine can receive an answer for — the remote
          // UI answered it, or the host restarted and lost its pending table. Left
          // in place it would reopen a card on the next flush whose answer the host
          // rejects as `not pending`, and because the queue was append-only it would
          // do that forever.
          else if (frame.type === 'snapshot') this.#reconcile(host.id, frame.pending)
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          this.#ctx.logger.warn('dsh-waypoint: approval stream %s failed: %s', host.id, String(error))
        }
      } finally {
        this.#approvalStreams.delete(host.id)
      }
    })()
  }

  async handle(hostId: string, request: RemoteApprovalRequest): Promise<void> {
    // A reconnecting approval stream replays pending requests. The same remote
    // approval must become one local pending event, not one per replay/client.
    const approvalKey = `${hostId}\u0000${request.sessionId}\u0000${request.id}`
    if (this.#approvingApprovals.has(approvalKey)) return
    this.#approvingApprovals.add(approvalKey)
    try {
      await this.#dispatch(hostId, request)
    } finally {
      this.#approvingApprovals.delete(approvalKey)
    }
  }

  async #dispatch(hostId: string, request: RemoteApprovalRequest): Promise<void> {
    const runtime = this.#runtimeFor(hostId, request.sessionId)
    if (runtime === undefined) {
      const mirror = this.#recordFor(hostId, request.sessionId)
      // Detaching the local mirror must not reject later remote tool calls.
      // Leave this decision to another client or the remote approval policy.
      if (mirror !== undefined && this.#workspaceRemovedForAnchor(hostId, mirror.anchor)) return
      // The mirror Session may not be mounted yet (the approval stream starts
      // before the first session sync). Hold the request and dispatch it when
      // the local runtime exists instead of denying it here.
      this.#enqueue(hostId, request)
      return
    }
    // The same question the question bridge asks, for the same reason: a forwarded
    // `approval/request` waterfall is delivered to owner Clients only, so with none
    // attached it is never settled by either side. The local wait then parks the
    // remote tool call for as long as it lives, and the user sees nothing anywhere.
    // Holding it in the queue instead lets a Client that opens later still answer it
    // — `#dispatch` runs again on the next mount — which is the difference between
    // "blocked until you open the app" and "blocked forever".
    if (!answeringClientAttached(this.#ctx)) {
      this.#ctx.logger.warn(
        'dsh-waypoint: no Client is attached to answer approval %s from %s; holding it until one is',
        request.id,
        hostId,
      )
      this.#enqueue(hostId, request)
      return
    }
    // The Session's visibility is not a gate, for the reason `mirror/question-queue.ts`
    // spells out: a pending approval belongs to its Session, so it is published
    // against that Session and the Session list reports it as `等待审批`. Holding
    // it back until the user happened to open the Session left the remote tool
    // call blocked with no sign anywhere. Never answer it on the user's behalf.
    if (!this.#isSessionVisible(runtime.record.localSessionId)) {
      this.#ctx.logger.debug(
        'dsh-waypoint: approval %s belongs to %s, which is not on screen; publishing it anyway so the Session list reports it',
        request.id,
        runtime.record.localSessionId,
      )
    }
    const local = new AbortController()
    // The key the dispatch tail deletes from `remoteAnswered`, derived once here so
    // `noteAnswered` cannot disagree with it: the marker is keyed by what this card
    // was opened with, and an asker with no call id gives `request.id`.
    const mark = request.callId ?? request.id
    const cardKey = `${hostId}\u0000${mark}`
    // Registered before the waterfall runs, so an `approval/decided` that the
    // replay delivers while the card is up still finds a handle to abort.
    this.#openCards.set(cardKey, { controller: local, mark, approvalId: request.id, runtime })
    let outcome: ApprovalOutcome = 'unavailable'
    try {
      const waterfall = this.#ctx.waterfall as unknown as (
        thisArg: unknown,
        name: string,
        request: unknown,
        next: () => Promise<unknown>,
      ) => Promise<unknown>
      outcome = await waterfall(
        scopeTarget(runtime.agent as never, runtime.agent as never),
        'approval/request',
        {
          agent: runtime.agent as never,
          toolName: request.toolName,
          ...request.callId === undefined ? {} : { callId: request.callId as never },
          ...request.reason === undefined ? {} : { reason: request.reason },
          ...request.displayReason === undefined ? {} : { displayReason: request.displayReason },
          signal: local.signal,
        },
        async () => 'unavailable',
      ) as ApprovalOutcome
    } catch (error) {
      this.#ctx.logger.warn('dsh-waypoint: local approval bridge failed: %s', String(error))
      outcome = 'unavailable'
    } finally {
      this.#openCards.delete(cardKey)
    }
    if (runtime.stopped) return
    // A card closed by `#reconcile` belongs to an approval the host no longer
    // holds (it restarted and lost its pending table, or another UI answered it
    // while this stream was away). Posting the abort outcome would earn a
    // `not pending` rejection, and reporting it as a user decision would make
    // the model believe someone declined. Leave the record silent.
    if (runtime.expiredApprovals?.delete(request.id) === true) {
      this.#ctx.logger.debug(
        'dsh-waypoint: approval %s is no longer pending on %s; closing the local card without an answer',
        request.id,
        hostId,
      )
      return
    }
    // A card closed by `noteAnswered` was answered in the remote UI, so the Host
    // already holds a decision: posting this one would be refused as `not pending`
    // and would leave a second audit event behind if it were not.
    if (runtime.remoteAnswered?.delete(mark) === true) {
      this.#ctx.logger.debug(
        'dsh-waypoint: approval %s was answered in the remote UI; the local card closes without an answer',
        request.id,
      )
      return
    }
    await this.#hosts.answerApproval(hostId, request.id, outcome).catch(error => {
      this.#ctx.logger.warn('dsh-waypoint: approval answer failed: %s', String(error))
    })
  }

  /**
   * Close the local card for an approval a browser already answered.
   *
   * Called from the replay path with the tool call id (the id the card is keyed
   * by). The marker is recorded before the abort because the abort path reaches
   * `#dispatch`'s tail, which must skip the POST; `cancelled` would otherwise be
   * sent to a Host that has no pending record left.
   * @param runtime - the mirror whose card is open.
   * @param callId - tool call the answered approval belongs to.
   */
  noteAnswered(runtime: MirrorRuntime, callId: string): void {
    const cardKey = `${runtime.record.hostId}\u0000${callId}`
    const card = this.#openCards.get(cardKey) ?? this.#onlyOpenCard(runtime.record.hostId)
    if (card === undefined) {
      // No local card: either this side never showed it (no attached Client, or a
      // Session nobody opened) or it already closed. Both are finished states.
      return
    }
    // Marked with the card's own key, which is what the dispatch tail deletes.
    runtime.remoteAnswered?.add(card.mark)
    this.#ctx.logger.debug(
      'dsh-waypoint: approval %s was answered in the remote UI; closing the local card',
      card.mark,
    )
    card.controller.abort(new Error('answered in the remote UI'))
  }

  /**
   * The single approval card open on one host, when exactly one is.
   *
   * `approval/decided` is correlated through `approval/asked`, and that pair only
   * carries a call id when the asker had one — `dsh-sandbox`'s escalation does, but
   * an approval raised for a tool call without one has nothing to correlate. A tool
   * call that needs approval blocks its turn, so at most one card is open per host;
   * when it is not exactly one this answers `undefined` rather than closing the
   * wrong card.
   */
  #onlyOpenCard(hostId: string): { readonly controller: AbortController; readonly mark: string } | undefined {
    const prefix = `${hostId}\u0000`
    const open = [...this.#openCards.entries()].filter(([key]) => key.startsWith(prefix))
    return open.length === 1 ? open[0]?.[1] : undefined
  }

  /**
   * Hold one approval until its mirror runtime exists and a client shows it.
   *
   * Bounded per session. The queue used to be append-only, which is the same
   * failure `#reconcile` below repairs, arriving from the other side: a host that
   * answers or restarts more often than this side drains would accumulate entries
   * no one can act on, and each one reopens a card on the next flush. The cap is
   * the same shape `MAX_PENDING_NOTICES` gives the notice queue — the newest win,
   * because an old approval is the one whose remote turn has most likely already
   * been abandoned.
   */
  #enqueue(hostId: string, request: RemoteApprovalRequest): void {
    const pendingKey = key(hostId, request.sessionId)
    const queued = this.#pendingApprovals.get(pendingKey)
    if (queued === undefined) {
      this.#pendingApprovals.set(pendingKey, [request])
      return
    }
    if (queued.some(item => item.id === request.id)) return
    queued.push(request)
    if (queued.length > MAX_PENDING_APPROVALS) {
      const dropped = queued.splice(0, queued.length - MAX_PENDING_APPROVALS)
      this.#ctx.logger.warn(
        'dsh-waypoint: dropping queued approvals on %s: %s arrived before their Session mounted, more than the %s this queue keeps',
        hostId,
        String(dropped.length),
        String(MAX_PENDING_APPROVALS),
      )
    }
  }

  /**
   * Drop queued and open approvals this host no longer holds, after a stream replay.
   *
   * The local counterpart of the remote's `snapshot` frame, and the answer to a
   * state nothing else on this path can express. Two causes produce it and neither
   * is an error: the remote Web UI answered the approval while this side was
   * disconnected, or the host restarted and lost its in-memory pending table. In
   * both cases the host would reject a later answer as `not pending`, so the entry
   * must go rather than wait for a flush that can only produce a rejected card.
   *
   * A queued entry is simply dropped: no card exists yet, so nothing is aborted.
   * A card already on screen is aborted and its runtime is marked through
   * `expiredApprovals`, so the dispatch tail closes it without reporting
   * `cancelled` or `unavailable` as a human decision and without posting an answer
   * the host would reject as `not pending`. A card the snapshot still names is
   * left alone; an answered approval is closed by `noteAnswered` from the
   * replayed `approval/decided` instead.
   *
   * @param hostId host whose stream just finished its replay.
   * @param pending approval ids the host still holds.
   */
  #reconcile(hostId: string, pending: readonly string[]): void {
    const held = new Set(pending)
    let dropped = 0
    for (const [pendingKey, queued] of [...this.#pendingApprovals]) {
      const remaining = queued.filter(request => {
        if (pendingKey !== key(hostId, request.sessionId)) return true
        if (held.has(request.id)) return true
        dropped += 1
        return false
      })
      if (remaining.length === queued.length) continue
      if (remaining.length === 0) this.#pendingApprovals.delete(pendingKey)
      else this.#pendingApprovals.set(pendingKey, remaining)
    }
    // Cards already on screen: the snapshot is the only frame that tells a
    // reconnecting bridge the host forgot an approval. A restart empties the
    // pending table without writing `approval/decided`, so `noteAnswered` never
    // fires for these and the card would otherwise wait forever.
    let closed = 0
    for (const [cardKey, card] of [...this.#openCards]) {
      if (!cardKey.startsWith(`${hostId}\u0000`)) continue
      if (held.has(card.approvalId)) continue
      this.#openCards.delete(cardKey)
      card.runtime.expiredApprovals?.add(card.approvalId)
      card.controller.abort(new Error('the approval is no longer pending on the remote'))
      closed++
    }
    if (dropped === 0 && closed === 0) return
    this.#ctx.logger.debug(
      'dsh-waypoint: %d queued and %d open approval(s) on %s were no longer pending after its replay',
      dropped,
      closed,
      hostId,
    )
  }

  /** Hand queued approvals to the local UI once the mirror runtime exists. */
  flush(record: MirrorRecord): void {
    if (this.#runtimeFor(record.hostId, record.remoteSessionId) === undefined) return
    const pendingKey = key(record.hostId, record.remoteSessionId)
    const queued = this.#pendingApprovals.get(pendingKey)
    if (queued === undefined) return
    this.#pendingApprovals.delete(pendingKey)
    for (const request of queued) {
      // Same reason as the stream's dispatch: a flush is fire-and-forget too, and
      // a rejection nobody awaits would reach the process rather than this log.
      void this.handle(record.hostId, request).catch(error => {
        this.#ctx.logger.warn(
          'dsh-waypoint: approval dispatch failed for %s/%s: %s',
          record.hostId,
          request.id,
          String(error),
        )
      })
    }
  }
}
