/**
 * Bridge a remote host's live `goal/activation-changed` edges to the local
 * Host event stream the browser's GoalBar subscribes to.
 *
 * Goal activation is a process-local fact: the durable goal projection is
 * replayed locally and deliberately folds to `disarmed`, while the armed state
 * exists only in the DSH Host driving the conversation. The browser's
 * `activation-source` reads the current value through `goals.get` and also
 * listens to `goal/activation-changed`; forwarding a remote edge to the same
 * local Host event keeps the banner current without waiting for a projection
 * or running-status refresh.
 *
 * The bridge owns one SSE subscription per host and translates remote Session
 * ids back to local mirror ids. It holds no durable state; when the stream
 * ends or the host disconnects, the next `ensureStream` pass opens it again.
 *
 * @module dsh-waypoint/mirror/goal-activation-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RemoteGoalActivationChanged } from '@dsh-waypoint/protocol'
import type { RemoteHostsService } from '../service.ts'
import type { HostView } from '../hosts/types.ts'
import type { MirrorRecord } from './types.ts'

/** What the bridge reads from the mirror service. */
export interface GoalActivationBridgeDeps {
  readonly ctx: Context
  readonly hosts: RemoteHostsService
  /** The persisted mirror record of one host's remote Session, if any. */
  readonly recordFor: (hostId: string, remoteSessionId: string) => MirrorRecord | undefined
}

/** Forward one host's remote goal activation changes into local Host events. */
export class GoalActivationBridge {
  readonly #ctx: Context
  readonly #hosts: RemoteHostsService
  readonly #recordFor: GoalActivationBridgeDeps['recordFor']
  readonly #streams = new Map<string, AbortController>()

  constructor(deps: GoalActivationBridgeDeps) {
    this.#ctx = deps.ctx
    this.#hosts = deps.hosts
    this.#recordFor = deps.recordFor
  }

  /** Stop every host's stream, so dispose leaves nothing running. */
  dispose(): void {
    for (const controller of this.#streams.values()) controller.abort()
    this.#streams.clear()
  }

  /**
   * Open the goal activation stream for a host when it advertises the route.
   *
   * A host without `session.goal-events` is an older agent, not a failure: the
   * banner's `goals.get` read still answers activation, only live edges are
   * unavailable, so this method simply skips it without logging.
   */
  ensureStream(host: HostView): void {
    if (this.#streams.has(host.id)) return
    if (!this.#hosts.supportsAgent(host.id, 'session.goal-events')) return
    const controller = new AbortController()
    this.#streams.set(host.id, controller)
    void (async () => {
      try {
        for await (const frame of this.#hosts.followGoalActivationEvents(host.id, controller.signal)) {
          if (frame.type === 'activation') this.handle(host.id, frame.change)
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          this.#ctx.logger.debug('dsh-waypoint: goal activation stream for %s ended: %s', host.id, String(error))
        }
      } finally {
        if (this.#streams.get(host.id) === controller) this.#streams.delete(host.id)
      }
    })()
  }

  /**
   * Translate one remote change to the local mirror id and announce it.
   *
   * The browser only listens for local Session ids. A change naming a remote
   * Session this Host does not mirror is ignored; a mirror's own runtime need
   * not be mounted, because GoalBar can be visible during a Session remount.
   */
  handle(hostId: string, change: RemoteGoalActivationChanged): void {
    const record = this.#recordFor(hostId, change.sessionId)
    if (record === undefined) return
    const localId = record.localSessionId
    const payload: RemoteGoalActivationChanged = change.goal === undefined
      ? { sessionId: localId }
      : {
        sessionId: localId,
        goal: {
          id: change.goal.id,
          revision: change.goal.revision,
          activation: change.goal.activation,
        },
      }
    try {
      const emit = this.#ctx.emit as unknown as (name: string, payload: RemoteGoalActivationChanged) => void
      emit.call(this.#ctx, 'goal/activation-changed', payload)
    } catch (error) {
      this.#ctx.logger.debug('dsh-waypoint: goal/activation-changed announcement failed: %s', String(error))
    }
  }
}

