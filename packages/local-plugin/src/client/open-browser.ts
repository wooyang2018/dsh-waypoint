/**
 * Open a published loopback port in the right-sidebar Browser tab.
 *
 * The forwarded port is an ordinary HTTP(S) address on local loopback, so the
 * native Browser tab renders it with no change to the browser itself: this
 * module only chooses *where* it opens.
 *
 * The sidebar call is duck-typed rather than imported. `@deepseek-ai/
 * dsh-client-ui-sidebar-right` is not a dependency of this plugin, and adding
 * one would pin another DSH package for a single call. The shape below is the
 * part of `ctx.sidebarRight` this plugin uses, and it is treated the same way
 * `client/routing.ts` treats `ctx.uiWorkspace`.
 *
 * There is a second reason for the window fallback: the stock
 * `ui-sidebar-browser` row is disabled in Web profiles
 * (`dsh-web-app/cordis.patch.yml`), so a sidebar may legitimately have no
 * `browser` tab type. Throwing out of the panel in that case would hide a
 * working port forward behind an error, so the address opens in a normal tab
 * instead.
 *
 * ## Two phases, because a window can only be claimed while the click is live
 *
 * `window.open` is allowed only while a click's transient activation survives.
 * A forwarded address is not known until `publishPort` answers, and that is a
 * network round trip, so a window opened after it is refused — silently, with
 * nothing the page can observe, which the user meets as a link that did nothing.
 *
 * The carrier is therefore split in two:
 *
 * - {@link forwardNeedsWindow} answers, synchronously when the click is
 *   dispatched, whether this click must claim a blank window
 *   ({@link claimForwardWindow}) before asking for the port.
 * - {@link deliverForwardedUrl} runs once the port is known and performs one of
 *   exactly three synchronous actions — `openTab`, `location.replace`,
 *   {@link discardClaimedWindow} — because none of them needs activation.
 *   `window.open` is never called there.
 *
 * `ctx.sidebarRightTabs` is what makes the first phase cheap: its `get` is a
 * synchronous lookup of the tab type `openTab` would need, so a profile that
 * has one proves it can take the address without any placeholder at all.
 *
 * @module dsh-waypoint/client/open-browser
 */

/** The slice of `ctx.sidebarRight` this plugin calls. */
interface SidebarRightFace {
  openTab(kind: string, options?: { readonly params?: Record<string, unknown> }): void
  mounted?: { getSnapshot(): unknown }
}

/** The slice of `ctx.sidebarRightTabs` this plugin reads. */
interface SidebarRightTabsFace {
  get?(kind: string): unknown
}

/** Tab kind registered by `@deepseek-ai/dsh-client-ui-sidebar-browser`. */
const BROWSER_KIND = 'browser'

/** Where a forwarded address ended up once its port was known. */
export type ForwardDelivery = 'sidebar' | 'window' | 'external' | 'none'

/** What a click knows, synchronously, about where its address can go. */
export interface ForwardCarrier {
  /** `ctx.sidebarRight`, when the profile has one at all. */
  readonly sidebar: unknown
  /** `ctx.sidebarRightTabs`, the registry `openTab` looks a kind up in. */
  readonly tabs: unknown
  /** Whether this click asked for a tab of its own (a held modifier; `target=_blank` does not count). */
  readonly newTab: boolean
  /** The Session on screen when the click started. */
  readonly expectedSessionId: string
}

/**
 * Whether this sidebar can carry a forwarded address at all.
 *
 * Synchronous on purpose: the answer is needed before the first `await`, when
 * the click's activation is still usable.
 *
 * @param sidebar - the client context's `sidebarRight`, when the profile has one.
 */
export function sidebarCanOpen(sidebar: unknown): boolean {
  return typeof (sidebar as { openTab?: unknown } | undefined)?.openTab === 'function'
}

/**
 * Whether the `browser` tab type is registered in this profile.
 *
 * A Web profile is the standing example of a sidebar without one: the column
 * exists, `openTab` exists, and calling it throws because no type claims the
 * kind. `get` is the registry's own synchronous lookup, so the question can be
 * answered at click time instead of by way of that throw.
 *
 * @param tabs - the client context's `sidebarRightTabs`, when this build exposes it.
 * @returns false when nothing is known, which is a reason to keep a fallback.
 */
export function browserTabRegistered(tabs: unknown): boolean {
  const face = tabs as SidebarRightTabsFace | undefined
  if (face === undefined) return false
  const { get } = face
  if (typeof get !== 'function') return false
  try {
    return get.call(face, BROWSER_KIND) !== undefined
  } catch {
    return false
  }
}

/**
 * Whether a click must claim its own window before it asks for the port.
 *
 * Claiming costs a blank tab, so it is reserved for carriers that have not
 * proved they can take the address without one:
 *
 * - a click that asked for its own tab always claims — that tab *is* the
 *   delivery, and `window.open` after the publish would be refused;
 * - a sidebar whose registry reports the `browser` kind claims nothing, because
 *   the call that would throw is the one the registry just proved exists;
 * - everything else claims: no sidebar, or one whose registry cannot say.
 *
 * @param carrier - what the click read about the sidebar and its own intent.
 */
export function forwardNeedsWindow(carrier: ForwardCarrier): boolean {
  if (carrier.newTab) return true
  if (!sidebarCanOpen(carrier.sidebar)) return true
  return !browserTabRegistered(carrier.tabs)
}

/**
 * Claim the window this click will be forwarded in.
 *
 * `noopener` is deliberately not requested: it makes `window.open` answer
 * `null`, and the handle is the whole point. The opener is severed immediately
 * instead, which is the isolation `noopener` would have given the new page.
 *
 * @returns the window, or `null` when the browser refused to open one.
 */
export function claimForwardWindow(): Window | null {
  const win = window.open('', '_blank')
  if (win === null) return null
  win.opener = null
  return win
}

/**
 * Steer a claimed window to an address.
 *
 * The window may be one the user already closed, which makes `location` throw.
 * Whether that happened is not worth a failure path of its own, so the answer
 * is only "did it land".
 *
 * @param held - the claimed window, when this click claimed one.
 * @param url - the address to navigate that window to.
 * @returns true when the window took the address.
 */
export function steerClaimedWindow(held: Window | null | undefined, url: string): boolean {
  if (held === undefined || held === null) return false
  try {
    held.location.replace(url)
    return true
  } catch {
    return false
  }
}

/**
 * Close a claimed window nothing needs any more.
 *
 * Closing an already-closed window is the desired state, so an error here has
 * nowhere useful to go and must not escape a click handler the user has left.
 *
 * @param held - the claimed window, when this click claimed one.
 */
export function discardClaimedWindow(held: Window | null | undefined): void {
  if (held === undefined || held === null) return
  try {
    held.close()
  } catch {
    // A window the browser already closed is the state we wanted.
  }
}

/**
 * Whether this page runs inside the DSH desktop shell.
 *
 * The shell's preload exposes its product API on the main frame only
 * (`lib/preload-app.cjs`), and `browser` is the part of it no Web profile has:
 * there is no preload there at all, so `dshDesktop` is absent rather than
 * merely smaller. The test is therefore "a real product bridge exists", not
 * "the global exists" — a Web profile that ever gained a stub must not be
 * mistaken for the shell.
 *
 * The distinction is load-bearing because the shell denies every `window.open`:
 * its main window installs `setWindowOpenHandler` that answers
 * `{ action: 'deny' }` for any URL and routes http(s) to `shell.openExternal`
 * instead. A claim there therefore always answers `null`, so callers must
 * decide delivery from the carrier available, not from the returned handle.
 */
export function desktopShellPresent(): boolean {
  const desktop = (globalThis as { dshDesktop?: { browser?: { acquire?: unknown } } }).dshDesktop
  return typeof desktop?.browser?.acquire === 'function'
}

/**
 * Hand an address to the desktop shell by navigating to it.
 *
 * This is the one carrier the shell offers besides a claimed window, and it
 * needs no transient activation: `location.assign` is an ordinary navigation.
 * In the shell it does not move the app — the window's `will-navigate` handler
 * cancels any http(s) address that is not the app's own origin and passes it to
 * `shell.openExternal`, so the forwarded URL lands in a real browser.
 *
 * Deliberately not offered to a browser profile. The same call there replaces
 * the DSH page with the forwarded address and loses the application, which is
 * why the caller asks {@link desktopShellPresent} first rather than treating a
 * missing handle as permission to navigate.
 *
 * @param url - the same-host handoff address from `host/web-url`.
 * @returns true when the navigation was requested; false when this page has no
 *   location to navigate, or the assignment threw.
 */
export function navigateToShell(url: string): boolean {
  const location = (globalThis as { location?: { assign?: (target: string) => void } }).location
  if (typeof location?.assign !== 'function') return false
  try {
    location.assign(url)
    return true
  } catch {
    return false
  }
}

/**
 * Put a forwarded address where the click promised, after the port is known.
 *
 * A plain click (`newTab` false, even on rc5's `target="_blank"` anchors)
 * follows the DSH default: when the `browser` tab type is registered and the
 * sidebar is mounted on the Session the click started in, `openTab` takes the
 * rewritten loopback URL. A missing sidebar, unconfirmed type, a changed
 * mounted Session or a refused `openTab` falls back to the claimed window, the
 * desktop shell's external navigation, or nothing in that order.
 *
 * Only the three actions that ignore activation are allowed here. The sidebar
 * is still *tried* whenever its face exists, even if the registry could not
 * confirm the kind: the registry decides whether to claim a window, not whether
 * the column deserves its turn, and a registry one registration behind must not
 * cost the sidebar the open. A throw from `openTab` stops here — the claimed
 * window is the fallback, and a second failure has nowhere to go. When this
 * click claimed no window (a proven sidebar) that fallback is absent, and the
 * delivery ends: opening one now would be refused without a trace.
 *
 * That "nowhere to go" is not the end of the road inside the desktop shell,
 * which accepts one more carrier for free: a plain navigation, which its
 * `will-navigate` handler turns into `shell.openExternal`. It is tried last,
 * only when a sidebar could not take the address and no window was claimed, and
 * only when {@link desktopShellPresent} says the shell is the host — in a
 * browser profile the same call would navigate the DSH page away.
 *
 * @param options - the rewritten URL, the carrier read at click time, and the
 *   window the click claimed (`undefined` when it claimed none).
 * @returns where the address landed; `none` means nothing could take it.
 */
export function deliverForwardedUrl(options: {
  readonly url: string
  readonly carrier: ForwardCarrier
  readonly held: Window | null | undefined
}): ForwardDelivery {
  const { url, carrier, held } = options
  if (carrier.newTab) return deliverNewTab({ url, held })
  if (sidebarCanOpen(carrier.sidebar)) {
    const sidebar = carrier.sidebar as SidebarRightFace
    const mounted = sidebar.mounted?.getSnapshot()
    if (mounted === carrier.expectedSessionId) {
      try {
        sidebar.openTab(BROWSER_KIND, { params: { url } })
        discardClaimedWindow(held)
        return 'sidebar'
      } catch {
        // A Web profile with the browser row disabled lands here, as does a
        // Session whose store the column has not adopted yet.
      }
    }
  }
  return deliverNewTab({ url, held })
}

/**
 * Put a forwarded address in a tab of its own, from a click that asked for one.
 *
 * A held modifier (`ctrl`/`meta`/`shift`/`alt`) means "not this page", so the
 * sidebar — which can only take over the pane beside the conversation — is not
 * a candidate at all. `target="_blank"` is not such a request: rc5 marks every
 * HTTP(S) anchor with it while still routing plain clicks to the sidebar by
 * default. A modifier leaves the claimed window as the carrier that honours
 * the request, and it is `null` in exactly the environment where every claim is
 * refused (the desktop shell). Leaving the address undelivered there makes the
 * command do nothing at all.
 *
 * The shell's navigation is a whole-page one, so it cannot honour "new tab"
 * either — but it hands the address to `shell.openExternal`, and an external
 * browser opening a URL is a new tab from the user's point of view. It is the
 * last resort, not the first choice: a delivered claim is still preferred
 * because it keeps the address inside the application. A claim that cannot be
 * steered is closed before the fallback is attempted, and a browser without a
 * popup gets no navigation because that would replace the DSH page.
 *
 * This also carries the Settings page's **Open remote Web UI** action, which
 * has no sidebar candidate and must use the same host rules.
 *
 * @param options - the address, and the window the click claimed.
 * @returns where the address landed.
 */
export function deliverNewTab(options: {
  readonly url: string
  readonly held: Window | null | undefined
}): ForwardDelivery {
  const { url, held } = options
  if (steerClaimedWindow(held, url)) return 'window'
  discardClaimedWindow(held)
  if (desktopShellPresent() && navigateToShell(url)) return 'external'
  return 'none'
}
