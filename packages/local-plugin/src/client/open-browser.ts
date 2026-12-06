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
}

/** The slice of `ctx.sidebarRightTabs` this plugin reads. */
interface SidebarRightTabsFace {
  get?(kind: string): unknown
}

/** Tab kind registered by `@deepseek-ai/dsh-client-ui-sidebar-browser`. */
const BROWSER_KIND = 'browser'

/** Where an attempt ended, so callers can say what actually happened. */
export type OpenForwardedResult = 'sidebar' | 'external'

/** Where a forwarded address ended up once its port was known. */
export type ForwardDelivery = 'sidebar' | 'window' | 'none'

/** What a click knows, synchronously, about where its address can go. */
export interface ForwardCarrier {
  /** `ctx.sidebarRight`, when the profile has one at all. */
  readonly sidebar: unknown
  /** `ctx.sidebarRightTabs`, the registry `openTab` looks a kind up in. */
  readonly tabs: unknown
  /** Whether this click asked for a tab of its own (a modifier, `target=_blank`). */
  readonly newTab: boolean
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
 * - a sidebar that already watched an `openTab` land claims nothing;
 * - a sidebar whose registry reports the `browser` kind claims nothing, because
 *   the call that would throw is the one the registry just proved exists;
 * - everything else claims: no sidebar, or one whose registry cannot say.
 *
 * @param carrier - what the click read about the sidebar and its own intent.
 * @param sidebarProven - whether an earlier click in this install saw `openTab` land.
 */
export function forwardNeedsWindow(carrier: ForwardCarrier, sidebarProven: boolean): boolean {
  if (carrier.newTab) return true
  if (sidebarProven) return false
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
 * Put a forwarded address where the click promised, after the port is known.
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
  if (!carrier.newTab && sidebarCanOpen(carrier.sidebar)) {
    try {
      (carrier.sidebar as SidebarRightFace).openTab(BROWSER_KIND, { params: { url } })
      discardClaimedWindow(held)
      return 'sidebar'
    } catch {
      // A Web profile with the browser row disabled lands here, as does a
      // Session whose store the column has not adopted yet.
    }
  }
  return steerClaimedWindow(held, url) ? 'window' : 'none'
}

/**
 * Open one forwarded URL beside the conversation, from a live click.
 *
 * For callers whose click is still dispatching and can therefore use
 * `window.open`; the transcript's click path cannot, and uses the two-phase
 * helpers above instead.
 *
 * @param url - an `http://127.0.0.1:<port>/` address from `host/ports`.
 * @param sidebar - the client context's `sidebarRight`, when the profile has one.
 * @param open - window opener, injected for tests.
 * @returns which carrier took the URL.
 */
export function openForwardedPort(
  url: string,
  sidebar: unknown,
  open: (url: string) => unknown = candidate => window.open(candidate, '_blank', 'noopener,noreferrer'),
): OpenForwardedResult {
  if (sidebarCanOpen(sidebar)) {
    const face = sidebar as SidebarRightFace
    try {
      face.openTab(BROWSER_KIND, { params: { url } })
      return 'sidebar'
    } catch {
      // No `browser` type is registered in this profile, or this session has no
      // sidebar surface yet. Open the address directly rather than report a
      // failure the port forward did not cause.
    }
  }
  open(url)
  return 'external'
}
