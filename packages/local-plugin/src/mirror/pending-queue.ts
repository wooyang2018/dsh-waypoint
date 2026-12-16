/**
 * The mirrored Session's pending queue, as the owning host reports and edits it.
 *
 * A queue belongs to the Agent that will run it: that host mints the item ids,
 * decides whether a steer is still legal, and splices an item out when it starts
 * sending. The mirror therefore *reads* the queue and *forwards* every mutation,
 * and this module is the one place both halves live — the read that makes the dock
 * current, and the forward that makes an edit land where the item actually is.
 *
 * It is a collaborator rather than two methods on the service for the reason the
 * approval and question bridges are: the service is the largest module in the
 * package, and a queue that reads a host and translates its refusals is a
 * self-contained job with nothing of the state machine in it. That — "it has its
 * own state machine and can be tested on its own" — is the test for whether a
 * split is worth making; no check counts coupling, because the four that tried
 * were deleted (see `docs/contributing/pitfalls.md`, "计量类预算全部拆除").
 *
 * @module dsh-waypoint/mirror/pending-queue
 */

import type { RemoteQueueMutationRequest, RemoteSessionPending } from '@dsh-waypoint/protocol'
import type { RemoteHostsService } from '../service.ts'
import { outdatedAgent } from '../remote/namespace-policy.ts'

/** What the bridge needs from the mirror, as closures: it owns no state. */
export interface PendingQueueDeps {
  readonly hosts: RemoteHostsService
  /**
   * The remote Session behind one local mirror, or `undefined` when this Session is
   * not one.
   *
   * An empty `remoteSessionId` is a draft: it has no remote Session until its first
   * prompt creates one, so there is nothing to ask and no queue to report.
   */
  readonly mirrorFor: (localSessionId: string) => { hostId: string; remoteSessionId: string } | undefined
}

/** Read and edit the pending input of mirrored Sessions on their owning hosts. */
export class PendingQueueBridge {
  readonly #hosts: RemoteHostsService
  readonly #mirrorFor: PendingQueueDeps['mirrorFor']

  constructor(deps: PendingQueueDeps) {
    this.#hosts = deps.hosts
    this.#mirrorFor = deps.mirrorFor
  }

  /**
   * Read one mirrored Session's pending input from the host that owns it.
   *
   * `undefined` is the ordinary answer for "read the replayed projection instead",
   * and it covers a Session that is not a mirror, a draft with no remote Session
   * yet, and a disconnected host. A connected agent that does not advertise the
   * route is refused explicitly rather than mistaken for a disconnected one.
   * A failure to reach the host is not caught here — the caller reports it at debug
   * and keeps following, because freshness is what a failed read costs.
   *
   * @param localSessionId - the mirrored Session whose pending input is wanted.
   * @returns the owner's queue and plan state, or undefined when it cannot be read.
   */
  async read(localSessionId: string): Promise<RemoteSessionPending | undefined> {
    const mirror = this.#mirrorFor(localSessionId)
    if (mirror === undefined || mirror.remoteSessionId === '') return undefined
    const host = this.#hosts.list().find(item => item.id === mirror.hostId)
    if (host?.phase !== 'connected') return undefined
    if (!this.#hosts.supportsAgent(mirror.hostId, 'session.pending')) {
      throw outdatedAgent('pending queue read', mirror.hostId, localSessionId)
    }
    return this.#hosts.pendingState(mirror.hostId, mirror.remoteSessionId)
  }

  /**
   * Apply one queue mutation on the host that owns the queue.
   *
   * Nothing is written here, which is the whole point: an item this side edited
   * locally would be one the remote had never heard of, and the id it was addressed
   * by would be this side's invention. A refusal from the host travels back as the
   * host phrased it — `session/queue-item-not-found`, `session/steer-unavailable` —
   * because the dock already branches on those codes.
   *
   * @param hostId - host that owns the Session.
   * @param remoteSessionId - the remote Session whose queue changes.
   * @param request - the pending item and the action to apply.
   * @throws a `LocalError` when the host cannot be reached or does not serve the route.
   */
  async mutate(
    hostId: string,
    remoteSessionId: string,
    request: RemoteQueueMutationRequest,
  ): Promise<void> {
    await this.#hosts.updateQueue(hostId, remoteSessionId, request)
  }

  /**
   * Whether a host can accept a queue mutation at all.
   *
   * Asked before the forward so the refusal names the cause — an agent older than
   * this route — instead of arriving as a `route/not-found` the caller cannot act
   * on. The caller decides what that means; this is only the question.
   * @param hostId - host that owns the Session.
   * @returns whether its agent serves `POST /sessions/:id/queue`.
   */
  serves(hostId: string): boolean {
    return this.#hosts.supportsAgent(hostId, 'session.queue')
  }
}
