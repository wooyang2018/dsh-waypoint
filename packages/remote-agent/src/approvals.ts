/**
 * One Host's approval bridge: pending calls, attached streams, and the one
 * decision that settles each call.
 *
 * Approval state used to live in `RemoteAgentService` next to prompts and
 * sessions. It has its own lifecycle — a wire id, a pending record that a
 * reconnecting bridge replays, a subscriber gate, an optional timer, an abort
 * listener, and a cleanup path — so it lives here and the service only binds
 * the waterfall to it.
 *
 * @module dsh-waypoint-agent/approvals
 */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import {
  RemoteProtocolError,
  type AcceptedResult,
  type RemoteApprovalRequest,
} from '@dsh-waypoint/protocol'
import { raceLocalAndRemote } from './fanout.ts'

interface PendingApproval {
  readonly request: RemoteApprovalRequest
  resolve(outcome: ApprovalOutcome): void
}

/** One host's approval bridge. */
export class ApprovalBridge {
  readonly #pending = new Map<string, PendingApproval>()
  readonly #events = new EventEmitter()
  /** Opaque tokens, one per attached local stream. */
  readonly #streams = new Set<object>()
  readonly #timeoutMs: number
  readonly #fanOut: boolean | (() => boolean)
  readonly #log: (message: string, ...args: unknown[]) => void

  /**
   * @param timeoutMs - how long a bridged approval waits before answering
   *   `unavailable`; `0` waits indefinitely, matching DSH.
   * @param options - fan-out switch and diagnostics. The caller decides
   *   {@link fanOut} per request when the Gateway probe can change; a stable
   *   value is enough for a bridge whose host cannot gain a browser mid-run.
   */
  constructor(
    timeoutMs: number,
    options: {
      readonly fanOut?: boolean | (() => boolean)
      readonly log?: (message: string, ...args: unknown[]) => void
    } = {},
  ) {
    this.#timeoutMs = timeoutMs
    this.#fanOut = options.fanOut ?? false
    this.#log = options.log ?? (() => {})
  }

  /** Pending approval requests, replayed when a follower connects. */
  requests(): RemoteApprovalRequest[] {
    return [...this.#pending.values()].map(entry => entry.request)
  }

  /** Subscribe to new approval requests. */
  onRequest(listener: (request: RemoteApprovalRequest) => void): () => void {
    this.#events.on('request', listener)
    return () => { this.#events.off('request', listener) }
  }

  /** Register one attached approval stream. */
  attachStream(): () => void {
    const token: object = {}
    this.#streams.add(token)
    return () => { this.#streams.delete(token) }
  }

  /** Whether any local bridge is attached and able to answer an approval. */
  hasSubscriber(): boolean {
    return this.#streams.size > 0
  }

  /** Answer one pending approval. */
  answer(id: string, outcome: ApprovalOutcome): AcceptedResult {
    const pending = this.#pending.get(id)
    if (pending === undefined) {
      throw new RemoteProtocolError({ code: 'request/invalid', message: `approval ${id} is not pending` })
    }
    pending.resolve(outcome)
    return { accepted: true }
  }

  /**
   * Bridge one approval to the local mirror, or hand it back to the remote UI.
   *
   * No attached stream means `next()`: the prepended waterfall would otherwise
   * hide the request from the chain's own remote-browser answerer while nobody
   * can see the local card. Everything after the gate follows the same
   * signal-before-next and first-decision-wins rules as the question bridge.
   */
  async ask(
    request: ApprovalRequestEvent,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    if (!this.hasSubscriber()) return await next()
    const id = randomUUID()
    const projected: RemoteApprovalRequest = {
      id,
      sessionId: String(request.agent.id),
      toolName: request.toolName,
      ...request.callId === undefined ? {} : { callId: String(request.callId) },
      ...request.reason === undefined ? {} : { reason: request.reason },
      ...request.displayReason === undefined ? {} : { displayReason: request.displayReason },
    }
    let settle: (outcome: ApprovalOutcome) => void = () => {}
    const local = new Promise<ApprovalOutcome>(resolve => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const finish = (outcome: ApprovalOutcome): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        request.signal?.removeEventListener('abort', onAbort)
        this.#pending.delete(id)
        resolve(outcome)
      }
      settle = finish
      const onAbort = (): void => { finish('cancelled') }
      this.#pending.set(id, { request: projected, resolve: finish })
      // Install the clock and abort listener before the subscription
      // notification can synchronously answer the request; otherwise that answer
      // would leave a live timer or listener behind.
      timer = this.#timeoutMs > 0
        ? setTimeout(() => { finish('unavailable') }, this.#timeoutMs)
        : undefined
      timer?.unref?.()
      if (request.signal?.aborted === true) {
        finish('cancelled')
        return
      }
      request.signal?.addEventListener('abort', onAbort, { once: true })
      this.#events.emit('request', projected)
    })
    if (!this.#dualUiEnabled()) return local
    const race = await raceLocalAndRemote({
      request,
      next,
      local,
      isRefusal: outcome => outcome === 'unavailable',
      log: (message, ...args) => { this.#log(message, ...args) },
    }).catch(error => {
      this.#log('approval %s could not be answered locally: %s', id, String(error))
      return { outcome: 'unavailable' as const, winner: 'local' as const }
    })
    if (race.winner === 'remote') settle(race.outcome)
    return race.outcome
  }

  #dualUiEnabled(): boolean {
    return typeof this.#fanOut === 'function' ? this.#fanOut() : this.#fanOut
  }
}
