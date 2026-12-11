/**
 * The claim poll that reveals a promoted draft Session.
 *
 * It does three jobs in one timer, and each of them has a history:
 *
 * - It opens the Session the host has just promoted out of a draft, unless the
 *   user has since navigated to a different conversation.
 * - It doubles as the visibility heartbeat the host needs before it dispatches
 *   a pending approval, and it drains the notices the host queued for the
 *   Session on screen.
 * - It backs off on failure. A disconnected host would otherwise be polled twice a
 *   second forever with the failure swallowed, which is one request per half
 *   second per open page against a machine that cannot answer.
 *
 * Extracted from `apply`'s effect body so those three can be asserted. An
 * effect that reads `globalThis` cannot be driven from a test at all, and the
 * backoff and the notice filter had no assertion anywhere: deleting either left
 * every suite green while the comment above it still described the bug it was
 * written for. The dependencies a test needs to control are parameters here —
 * the scheduler, the document, the clock reading — and nothing else changed.
 *
 * @module dsh-waypoint/client/promotion-poll
 */

import type { HostsApi } from './api.ts'
import { formatUiText } from './errors.ts'
import type { Translate } from './locale.ts'
import { showToast } from './toast.ts'

/** Steady-state interval: the host's visibility window is 5s, so this is 10x margin. */
export const STEADY_MS = 500

/** Interval while the page is hidden; the window tolerates it. */
export const HIDDEN_MS = 5_000

/** Ceiling for the failure backoff, so a long outage is not a request storm. */
export const MAX_BACKOFF_MS = 8_000

/** What the poll needs from the client's surroundings. */
export interface PromotionPollDeps {
  /** Schedule one callback; the same shape as `globalThis.setTimeout`. */
  readonly schedule: (callback: () => void, ms: number) => unknown
  /** Cancel a callback scheduled above. */
  readonly cancel: (handle: unknown) => void
  /**
   * The page's `document`, read for `visibilityState` and its
   * `visibilitychange` listener. Absent outside a browser.
   */
  readonly document?: {
    readonly visibilityState?: string
    addEventListener(type: 'visibilitychange', listener: () => void): void
    removeEventListener(type: 'visibilitychange', listener: () => void): void
  }
  /** The Session id currently on screen, as DSH reports it. */
  readonly currentSessionId: () => string | undefined
  /** Open a Session by its local id. */
  readonly openSession: (sessionId: string) => void
}

/** One installed poll. Call `dispose` to stop it. */
export type PromotionPollDispose = () => void

/**
 * Start the claim poll and return its teardown.
 *
 * @param api - the browser API wrapper; only `claimOpenSession` is used.
 * @param t - translator bound to this plugin's namespace.
 * @param deps - scheduler, document, and the Session accessors.
 * @returns the teardown, which stops the timer and the visibility listener.
 */
export function installPromotionPoll(
  api: Pick<HostsApi, 'claimOpenSession'>,
  t: Translate,
  deps: PromotionPollDeps,
): PromotionPollDispose {
  const { schedule, cancel, document, currentSessionId, openSession } = deps
  let active = true
  let timer: unknown
  let backoff = STEADY_MS

  /** Whether this page is visible; a hidden tab must not poll at full rate. */
  const visible = (): boolean => {
    const state = document?.visibilityState
    return state === undefined || state === 'visible'
  }
  const delay = (): number => (visible() ? backoff : Math.max(backoff, HIDDEN_MS))

  const poll = async (): Promise<void> => {
    if (!active) return
    try {
      // The claim poll doubles as the visibility heartbeat: the host only
      // dispatches approvals while a client shows the mirrored Session.
      const claimed = await api.claimOpenSession(currentSessionId())
      backoff = STEADY_MS
      // Every notice names the Session it belongs to and is shown only while that
      // Session is still the one on screen. A failure the user has already
      // navigated away from is not worth interrupting them for, and reporting it
      // against the transcript they are reading now would point at the wrong
      // conversation.
      //
      // Each carries a localizable reference, never prose, so the wording and its
      // `{param}` placeholders are rendered here. A failed remote archive needs no
      // branch of its own: there is no "archived here, live there" state to describe,
      // because the archive refuses instead and its notice says nothing was archived
      // anywhere.
      const open = currentSessionId()
      for (const notice of claimed.notices ?? []) {
        // The host now scopes what it hands out to the Session the claim named, so a
        // mismatch here can only mean the user navigated between the request and its
        // answer. Skipping it is still right — showing it would point at the wrong
        // transcript — but nothing is lost any more: the host kept that notice for
        // the Session it belongs to, and it will be delivered when that one is
        // claimed.
        if (open === undefined || notice.localSessionId !== open) continue
        showToast(formatUiText(t, notice.ui))
      }
      if (active && claimed.localSessionId !== undefined) {
        // Do not steal focus if the user moved on to another Session while the
        // remote Session was being created. uiSession is the public binding;
        // unlike uiWorkspace.mainReference it is not private UI state.
        const current = currentSessionId()
        if (claimed.sourceSessionId === undefined || current === undefined || current === claimed.sourceSessionId) {
          openSession(claimed.localSessionId)
        }
      }
    } catch {
      // Back off instead of retrying at full rate: a disconnected host would
      // be polled twice a second forever, with the failure swallowed.
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
    }
    if (active) timer = schedule(() => { void poll() }, delay())
  }

  // A page that becomes visible again should catch up at once rather than wait
  // out the hidden interval.
  const onVisibility = (): void => {
    if (!active || !visible()) return
    backoff = STEADY_MS
    if (timer !== undefined) cancel(timer)
    timer = schedule(() => { void poll() }, 0)
  }

  document?.addEventListener('visibilitychange', onVisibility)
  void poll()
  return () => {
    active = false
    if (timer !== undefined) cancel(timer)
    document?.removeEventListener('visibilitychange', onVisibility)
  }
}
