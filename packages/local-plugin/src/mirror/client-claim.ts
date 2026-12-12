/**
 * The three tables a client claim reads, and nothing that decides anything.
 *
 * These tables share one property that made them the first slice of
 * `RemoteMirrorService` worth taking out: they are written by one heartbeat
 * (`host/session/open/claim`) and read by nobody else, and every operation on
 * them is arithmetic over a timestamp. Taking them out is not a change of
 * behaviour — `RemoteMirrorService` keeps the same public methods and delegates
 * — it is a change of owner, so the service stops holding state it never
 * reasons about.
 *
 * What deliberately did **not** move with them:
 *
 * - The *effects* of a visible-Session report. Publishing the approvals a newly
 *   visible Session holds, `#remountOnVisible`, and the archived-notice warning
 *   all act on other subsystems, so they stay in the service. This class answers
 *   "is it visible", not "what happens because it is".
 * - `#lastVisibleReported`, the switch marker. It only gates those effects, so it
 *   belongs beside the code that performs them.
 *
 * The clock is injected for the same reason `RemoteMirrorService` injects one:
 * every TTL here is real seconds, and a test must be able to move the clock
 * without sleeping.
 *
 * @module dsh-waypoint/mirror/client-claim
 */

import type { HostNotice } from '../host-api/contract.ts'
import type { MirrorClock } from './types.ts'

/** How long a client's last visible-Session report keeps a Session dispatchable. */
export const VISIBLE_SESSION_TTL_MS = 5_000
/** How long a queued notice waits for a client to collect it. */
export const NOTICE_TTL_MS = 60_000
/** Cap on queued notices, so a failing host cannot flood the next poll. */
export const MAX_PENDING_NOTICES = 5
/** A queued notice plus the moment it stops being worth showing. */
type QueuedNotice = HostNotice & { readonly expiresAt: number }

/** One mirror a client should reveal after a promotion, and when that lapses. */
interface OpenClaim {
  readonly localSessionId: string
  readonly sourceSessionId?: string
  readonly expiresAt: number
}

/**
 * Visibility, notices and open-claim bookkeeping for one mirror service.
 *
 * Every method here is synchronous and touches only its own tables. That is the
 * contract the caller may rely on: no method blocks, and no method reaches into
 * a host, a Session or an Agent.
 */
export class ClientClaimState {
  readonly #clock: MirrorClock
  /** Local Session id → when the client last reported showing it. */
  readonly #visibleSessions = new Map<string, number>()
  #notices: QueuedNotice[] = []
  #openSessions: OpenClaim[] = []

  /**
   * @param options - `clock` is injected so the TTLs are testable without waiting.
   */
  constructor(options: { readonly clock: MirrorClock }) {
    this.#clock = options.clock
  }

  /**
   * Record that a client currently shows one Session.
   *
   * `undefined` means the client closed what it had, and only clears the marker —
   * the caller clears its own switch state for that case.
   * @param sessionId - the local Session now on screen, or `undefined`.
   */
  report(sessionId: string | undefined): void {
    const now = this.#clock.now()
    for (const [id, at] of this.#visibleSessions) {
      if (now - at > VISIBLE_SESSION_TTL_MS) this.#visibleSessions.delete(id)
    }
    if (sessionId === undefined) return
    this.#visibleSessions.set(sessionId, now)
  }

  /**
   * Whether a client reported showing this Session within the TTL.
   *
   * A stale report counts as "not visible": the point of the TTL is that a
   * client which stopped heartbeating must stop being asked to answer cards.
   * @param sessionId - local Session to test.
   * @returns true while the most recent report is still fresh.
   */
  isVisible(sessionId: string): boolean {
    const at = this.#visibleSessions.get(sessionId)
    return at !== undefined && this.#clock.now() - at <= VISIBLE_SESSION_TTL_MS
  }

  /**
   * Queue one notice for the next claim.
   *
   * Expired entries are dropped first, then the cap is applied, so a burst of
   * failures becomes at most {@link MAX_PENDING_NOTICES} rows rather than a wall
   * of toasts.
   * @param notice - the notice to show; its expiry is assigned here.
   */
  queueNotice(notice: HostNotice): void {
    const now = this.#clock.now()
    this.#notices = this.#notices.filter(entry => entry.expiresAt > now)
    this.#notices.push({ ...notice, expiresAt: now + NOTICE_TTL_MS })
    if (this.#notices.length > MAX_PENDING_NOTICES) {
      this.#notices.splice(0, this.#notices.length - MAX_PENDING_NOTICES)
    }
  }

  /**
   * Consume every notice the client has not seen yet.
   *
   * Destroying the queue is the delivery guarantee: a claim that succeeds must
   * not be able to show the same notice twice.
   * @returns the unexpired notices, oldest first.
   */
  /**
   * Consume the notices for one Session, leaving the rest queued.
   *
   * The queue used to be drained whole, and the client then showed only the entries
   * whose `localSessionId` matched what was on screen. Together that destroyed every
   * notice belonging to another Session at the moment it was taken: the user reading
   * conversation A lost the "remote archived" or "rename failed" line for
   * conversation B, and neither the 60s TTL nor the five-entry cap ever got a chance
   * to apply. Delivery is still once — the returned entries are removed — but only
   * for the Session that asked.
   *
   * `undefined` asks for everything, which only tests and a client that shows no
   * Session at all should do; the panel never does, because a notice it cannot place
   * on screen is a notice it should not consume.
   *
   * @param localSessionId the Session whose notices are being delivered.
   * @returns the unexpired notices for that Session, oldest first.
   */
  takeNotices(localSessionId?: string): HostNotice[] {
    const now = this.#clock.now()
    const ready = this.#notices.filter(entry => entry.expiresAt > now
      && (localSessionId === undefined || entry.localSessionId === localSessionId))
    const taken = new Set(ready)
    this.#notices = this.#notices.filter(entry => !taken.has(entry))
    return ready
  }

  /**
   * Queue a mirror that a client should reveal once its promotion settles.
   *
   * Bounded and expiring: a client that never comes back must not accumulate
   * claims, and a claim older than a minute would open a Session the user has
   * long stopped expecting.
   * @param localSessionId - the mirror to reveal.
   * @param sourceSessionId - the remote Session it was promoted from.
   */
  queueOpen(localSessionId: string, sourceSessionId: string): void {
    const now = this.#clock.now()
    this.#openSessions = this.#openSessions.filter(claim => claim.expiresAt > now)
    this.#openSessions.push({ localSessionId, sourceSessionId, expiresAt: now + 60_000 })
    if (this.#openSessions.length > 8) this.#openSessions.splice(0, this.#openSessions.length - 8)
  }

  /**
   * Consume one open claim.
   *
   * Expired claims are discarded on the way out rather than on a timer, because
   * nothing polls this table between claims.
   * @returns the claim to reveal, or an empty object.
   */
  takeOpen(): { localSessionId?: string; sourceSessionId?: string } {
    const now = this.#clock.now()
    while (this.#openSessions.length > 0 && (this.#openSessions[0]?.expiresAt ?? 0) <= now) {
      this.#openSessions.shift()
    }
    const claim = this.#openSessions.shift()
    return claim === undefined
      ? {}
      : {
          localSessionId: claim.localSessionId,
          ...claim.sourceSessionId === undefined ? {} : { sourceSessionId: claim.sourceSessionId },
        }
  }

  /** Drop every table. The service calls this from `dispose`. */
  dispose(): void {
    this.#visibleSessions.clear()
    this.#notices = []
    this.#openSessions = []
  }
}
