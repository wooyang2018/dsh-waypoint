/**
 * Turn a click on a loopback address in a mirrored Session into a port forward.
 *
 * The right-sidebar browser renders pages on **this** machine, so
 * `http://localhost:5173` in a transcript resolves here rather than on the host
 * the Session runs on. Publishing the port on local loopback is the one hop
 * that makes the link work, and asking the user to publish it by hand first is
 * the maintenance the whole feature exists to remove.
 *
 * ## Why the mirror lookup is cached
 *
 * `event.preventDefault()` only takes effect while the event is being
 * dispatched, so the decision must be synchronous. Asking the Host whether this
 * Session is mirrored is a network call, so it cannot be made in the handler.
 * Instead a small cache is refreshed whenever the visible Session changes, and
 * the handler reads it synchronously. An unknown Session is treated as *not*
 * mirrored: the click navigates normally, and the next click — after the cache
 * has caught up — forwards.
 *
 * Three boundaries are deliberate:
 *
 * - **Mirrored Sessions only.** An ordinary local Session's `localhost:5173` is
 *   a server on this machine, and forwarding it would replace a working page
 *   with a dead one. `sessionMirror` answers `null` for those.
 * - **Fail open.** Every path that cannot prove the Session is mirrored — no
 *   Session id, an unknown id, a failed lookup — lets the native navigation
 *   happen. The alternative is swallowing a click the user expected to work.
 * - **No error surface of its own.** A refused bind ends up on that host's
 *   `forwards` row in Settings, which is where the same failure was reported
 *   before this feature existed. A toast here would fire from a click handler
 *   the user has already moved on from.
 *
 * The capture-phase listener and the `closest()` lookup follow
 * `workspace-add.ts`, which intercepts the sidebar's own buttons the same way.
 *
 * ## Plain clicks follow the DSH default
 *
 * rc5 `MarkdownAnchor` writes `target="_blank" rel="noopener noreferrer"` on
 * every HTTP(S) link, but an unmodified click is still delivered through the
 * default link-opening mode: the right-sidebar browser when the profile
 * registers that tab type and the sidebar carries the current Session, a
 * window otherwise. Treating `target="_blank"` as a request for the click's
 * own tab sent every transcript link around the sidebar. So only a held
 * modifier counts as an own-tab request here; the anchor's `target` does not.
 *
 * ## Why the click claims its own window
 *
 * `window.open` is allowed only while a click's transient activation is alive,
 * and `publishPort` is a network round trip. Opening the forwarded address once
 * it answers is refused, and the refusal is silent: the tab never appears and
 * the user reports "the link did nothing". So every decision that can end in a
 * window is made here, while the event is dispatching: `open-browser.ts` says
 * whether this click needs one (a sidebar that has proved it can take the
 * address needs none), the window is claimed in the handler, and afterwards the
 * address is only steered into it, the window is closed, or the sidebar takes
 * the URL. Nothing that runs after the publish calls `window.open`.
 *
 * @module dsh-waypoint/client/link-forwarding
 */

import type { Context } from '@deepseek-ai/cordis'
import type { HostsApi } from './api.ts'
import { formatUiText, localizedError } from './errors.ts'
import type { Translate } from './locale.ts'
import { isSameOrigin, parseLoopbackUrl, rewriteToLocal } from './loopback-url.ts'
import {
  claimForwardWindow,
  deliverForwardedUrl,
  deliverNewTab,
  discardClaimedWindow,
  forwardNeedsWindow,
  type ForwardCarrier,
} from './open-browser.ts'
import { showToast } from './toast.ts'

/** How often the visible Session's mirror target is re-read. */
const REFRESH_MS = 1_000

/** The mirror target for one Session: a host id, or `null` when not mirrored. */
type MirrorTarget = string | null

/**
 * Install the interceptor once per client mount.
 *
 * @returns the disposer Cordis runs on unload.
 */
export function installLoopbackLinkRouting(ctx: Context, api: HostsApi, t: Translate): void {
  if (typeof document === 'undefined') return

  /** Session id → host id (mirrored) or null (local). Absent means unknown. */
  const targets = new Map<string, MirrorTarget>()
  const inFlight = new Map<string, Promise<MirrorTarget>>()
  // Fail open until the Host answers: existing tests and older hosts that do
  // not expose the capability snapshot keep the pre-existing forwarding path.
  let forwardingAllowed = true

  const refreshSecurity = async (): Promise<void> => {
    try {
      const snapshot = await api.security?.()
      if (snapshot !== undefined) forwardingAllowed = snapshot.effective.allowPortForwarding
    } catch {
      // An unreachable Host leaves the previous answer; publishPort enforces
      // the same policy again on the click path.
    }
  }

  /**
   * Ask the Host once, sharing the answer with every concurrent caller.
   *
   * The result is cached because the click handler needs a synchronous answer,
   * but the cache is refreshed on every poll: a Session that started local and
   * was later promoted to a mirror must start forwarding, and a one-shot cache
   * would pin the `null` it saw first.
   */
  const lookup = (sessionId: string): Promise<MirrorTarget> => {
    const pending = inFlight.get(sessionId)
    if (pending !== undefined) return pending
    const request = api.sessionMirror(sessionId)
      .then(target => {
        const hostId = target === null ? null : target.hostId
        targets.set(sessionId, hostId)
        return hostId
      })
      .catch(() => {
        // An unreachable Host says nothing about whether this Session is
        // mirrored. Keep whatever was known rather than overwrite it with a
        // wrong `null`, which would stop forwarding for the rest of the session.
        return targets.get(sessionId) ?? null
      })
      .finally(() => { inFlight.delete(sessionId) })
    inFlight.set(sessionId, request)
    return request
  }

  ctx.effect(() => {
    const schedule = globalThis.setTimeout
    let timer: ReturnType<typeof setTimeout> | undefined
    let active = true

    const tick = (): void => {
      if (!active) return
      const sessionId = currentSessionId(ctx)
      if (sessionId !== undefined) {
        // A Session that disappeared is not worth caching for ever; the map is
        // tiny, but a long-lived client can visit many Sessions.
        if (targets.size > 32 && !targets.has(sessionId)) targets.clear()
        void lookup(sessionId)
      }
      void refreshSecurity()
      timer = schedule(tick, REFRESH_MS)
    }

    const onClick = (event: MouseEvent): void => {
      // A middle click and a keyboard-activated link never reach here as a plain
      // click, and the browser's own behaviour for them is preferable.
      if (event.defaultPrevented || event.button !== 0) return
      if (!forwardingAllowed) return
      const anchor = anchorFrom(event)
      if (anchor === null) return

      // `anchorFrom` answers an `Element` but does not narrow it to an anchor,
      // so the attribute is read through the DOM rather than off `Element`.
      const href = anchor.getAttribute('href')
      if (href === null) return
      const parsed = parseLoopbackUrl(href)
      if (parsed === undefined) return
      const origin = globalThis.location?.origin
      if (origin !== undefined && isSameOrigin(parsed.url, origin)) return

      const sessionId = currentSessionId(ctx)
      if (sessionId === undefined) return

      const known = targets.get(sessionId)
      if (known === null) return

      // Everything down to the first `await` is synchronous on purpose: this is
      // the only moment `window.open` is allowed, so both the carrier decision
      // and the claim have to happen here. `open()` only steers, closes, or
      // hands the address to the sidebar afterwards.
      const carrier = readCarrier(ctx, opensOwnTab(event), sessionId)
      const claim = forwardNeedsWindow(carrier)
      const held = claim ? claimForwardWindow() : undefined

      // `preventDefault()` only counts while the event is dispatching, so the
      // click is held before the answer is known and replayed afterwards when
      // this turns out to be an ordinary local Session. Letting the first click
      // through instead would make the feature appear not to work until a
      // second click, which is exactly the manual step this replaced.
      const navigate = nativeNavigation(event, href, held)
      if (known === undefined) {
        event.preventDefault()
        event.stopImmediatePropagation()
        void lookup(sessionId).then(hostId => {
          if (hostId === null) { navigate(); return }
          return open(api, hostId, parsed.remotePort, parsed.url, carrier, held, t)
        })
        return
      }

      event.preventDefault()
      event.stopImmediatePropagation()
      void open(api, known, parsed.remotePort, parsed.url, carrier, held, t)
    }

    document.addEventListener('click', onClick, true)
    // A surface without a scheduler (the client-bundle fixture installs a bare
    // one) still gets the click handling; only the cache warm-up is skipped, so
    // the first click there navigates natively and nothing breaks.
    if (typeof schedule === 'function') tick()
    return () => {
      active = false
      if (timer !== undefined) clearTimeout(timer)
      document.removeEventListener('click', onClick, true)
    }
  }, 'dsh-waypoint: loopback link forwarding')
}

/**
 * Whether this click asked for a tab of its own, by a held modifier.
 *
 * The modifiers are rc5 `MarkdownAnchor`'s own list: `metaKey`, `ctrlKey`,
 * `shiftKey` and `altKey` all make its React handler return early and leave
 * the native new-window gesture in place, so all four are a request for a
 * tab of the click's own here too.
 *
 * `target` is deliberately ignored. rc5 puts `target="_blank"` on every
 * HTTP(S) anchor while still handling an unmodified click itself through the
 * default delivery — the sidebar browser in Desktop when that tab type is
 * registered, a window otherwise. Reading `_blank` as an own-tab request
 * made every plain transcript click claim a window instead of using the
 * sidebar, which is the default rc5 behaviour this handler follows.
 */
function opensOwnTab(event: MouseEvent): boolean {
  return event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
}

/**
 * The anchor a click landed in, resolved across shadow boundaries.
 *
 * `event.target.closest('a[href]')` is the obvious answer and it is wrong for
 * exactly the transcripts this feature exists for: a click originating inside a
 * shadow root is retargeted before it reaches this `document`-level listener, so
 * `event.target` is the **host** element and `closest()` walks the host's own
 * ancestors — never the anchor. The handler then returned at its first guard and
 * the browser did what the anchor's `target="_blank"` said: opened the **raw**
 * remote address, which on this machine is nothing.
 *
 * Measured on a real host before this function existed: the plugin's capture
 * listener never called `preventDefault`, a window-level **bubble** listener
 * fired (it could not have, had `stopImmediatePropagation` run), and the popup
 * that appeared carried `http://127.0.0.1:<remotePort>/…` instead of a rewritten
 * local address.
 *
 * `composedPath()` is the event's own answer to "where did this happen", and it
 * crosses shadow boundaries by definition. The fallback keeps a listener driven
 * by a synthetic event — which has no path — working as it did: every unit test
 * in `test/client/link-forwarding.test.ts` constructs its event rather than
 * dispatching one, which is why none of them could see this.
 *
 * @param event - the click being handled.
 * @returns the anchor, or `null` when the click was not inside one.
 */
function anchorFrom(event: MouseEvent): Element | null {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : []
  for (const entry of path) {
    if (!(entry instanceof Element)) continue
    if (entry.matches('a[href]')) return entry
  }
  const target = event.target
  if (!(target instanceof Element)) return null
  return target.closest('a[href]')
}

/**
 * Read where this click may deliver, now that the event is still dispatching.
 *
 * The tab registry is read alongside the face because it is the cheap way to
 * know whether `openTab` will find a `browser` type in this profile.
 */
function readCarrier(ctx: Context, newTab: boolean, expectedSessionId: string): ForwardCarrier {
  // `sidebarRight` is not in this plugin's inject list, and Cordis throws on a
  // property read of an uninjected service ("cannot get property ... without
  // inject"). That throw was the whole click: it happened before
  // `preventDefault()`, so the browser opened the raw remote address and no
  // forward was ever published. `ctx.get` is the non-injecting lookup.
  return {
    sidebar: ctx.get('sidebarRight'),
    tabs: ctx.get('sidebarRightTabs'),
    newTab,
    expectedSessionId,
  }
}

/**
 * Perform the navigation the browser would have performed.
 *
 * Used only in the deferred branch, where the click was held before the Host
 * answered. A held modifier is honoured because the user asked for a tab of its
 * own; anything else is a same-tab navigation, whatever the anchor's `target`
 * says.
 *
 * A refused claim in the desktop shell is the ordinary case: steering alone
 * would drop the click there. `deliverNewTab` applies the same carrier choice
 * as the Settings action.
 *
 * @param held - the window the click claimed, when it claimed one.
 */
function nativeNavigation(
  event: MouseEvent,
  href: string,
  held: Window | null | undefined,
): () => void {
  return () => {
    if (!opensOwnTab(event)) {
      // Claimed for a forward this click turned out not to need; it must not
      // outlive the decision.
      discardClaimedWindow(held)
      globalThis.location?.assign?.(href)
      return
    }
    // The claimed window is the tab this click asked for: steering it is legal
    // after the await. Without one, the browser refused to open a window for
    // this click at all, so a `window.open` here would be refused too.
    deliverNewTab({ url: href, held })
  }
}

/**
 * Publish the port, then hand the address to whichever carrier can take it.
 *
 * The window was claimed by the click, before this function's first `await`;
 * everything here after that await is limited to the three actions that ignore
 * transient activation (`deliverForwardedUrl`).
 */
async function open(
  api: HostsApi,
  hostId: string,
  remotePort: number,
  url: URL,
  carrier: ForwardCarrier,
  held: Window | null | undefined,
  t: Translate,
): Promise<void> {
  try {
    const { forward } = await api.publishPort(hostId, remotePort)
    if (forward.phase !== 'listening' || forward.localPort === null || forward.localHost === null) {
      discardClaimedWindow(held)
      showToast(formatUiText(t, forward.errorUi ?? { key: 'error.portForwardFailed' }))
      return
    }
    const rewritten = rewriteToLocal(url, forward.localHost, forward.localPort)
    if (deliverForwardedUrl({ url: rewritten, carrier, held }) === 'none') {
      showToast(formatUiText(t, { key: 'toast.portForwardNotOpened' }))
    }
  } catch (error) {
    // The panel's host row carries the reason. Sending the user to
    // `127.0.0.1:<remotePort>` on this machine would land on an unrelated
    // service or a blank page with no explanation.
    discardClaimedWindow(held)
    showToast(localizedError(t, error, t('error.portForwardFailed')))
  }
}

/** The Session the conversation surface currently shows. */
function currentSessionId(ctx: Context): string | undefined {
  try {
    const sidebar = ctx.get('sidebarRight') as { mounted?: { getSnapshot?: () => unknown } } | undefined
    const id = sidebar?.mounted?.getSnapshot?.()
    return typeof id === 'string' && id !== '' ? id : undefined
  } catch {
    return undefined
  }
}
