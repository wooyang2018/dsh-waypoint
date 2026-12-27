/**
 * Click-to-forward in a mirrored Session.
 *
 * The interceptor reads the mirror target from a cache refreshed by a poll,
 * because `preventDefault()` is only meaningful while the event is dispatching
 * and the Host lookup is a network call. That design is what these cases pin:
 * a cached mirror target hijacks the click, anything else navigates natively.
 *
 * The window claim is the second invariant: no path may call `window.open`
 * after an `await`, because the click's activation is gone by then and the
 * browser refuses the tab silently. So every case below either proves the claim
 * happened before the publish, or proves the path needs no window at all.
 *
 * rc5 puts `target="_blank" rel="noopener noreferrer"` on every HTTP(S)
 * Markdown link and still delivers an unmodified click by its default: the
 * sidebar browser when that tab type exists and carries the Session, a window
 * otherwise. Only a held modifier is an own-tab request; `target` is not.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import {
  forwardNeedsWindow,
  sidebarCanOpen,
  type ForwardCarrier,
} from '../../src/client/open-browser.ts'
import { installLoopbackLinkRouting } from '../../src/client/link-forwarding.ts'

const SESSION = 'session-mirrored'

/**
 * A stand-in for `Element`.
 *
 * `link-forwarding.ts` guards with `target instanceof Element`, which is what
 * keeps a click on a text node from throwing, so the fixture has to produce a
 * real instance rather than an object literal.
 */
class StubElement {
  href = ''
  #attributes: Record<string, string>
  constructor(attributes: Record<string, string>) {
    this.#attributes = attributes
    this.href = attributes.href ?? ''
  }
  getAttribute(name: string): string | null {
    return this.#attributes[name] ?? null
  }
  closest(selector: string): unknown {
    return selector === 'a[href]' ? this : null
  }
  /**
   * `Element.matches`, which the interceptor uses to find the anchor in
   * `composedPath()`. The double needs it because that is how a real element
   * answers "are you the anchor"; a host element with no `href` answers false.
   */
  matches(selector: string): boolean {
    return selector === 'a[href]' && this.href !== ''
  }
}

/** One recorded `document` listener, so a test can dispatch a synthetic click. */
type Listener = (event: unknown) => void

/**
 * A stand-in for the `Window` that `window.open` hands back.
 *
 * Only the three things the fix touches: the opener it must sever while keeping
 * the handle, the location it steers, and `close` for a forward that failed.
 */
interface FakeWindow {
  opener: unknown
  readonly location: { replace(url: string): void }
  close(): void
}

interface Harness {
  readonly calls: string[]
  /** Every window `window.open` handed back, in order. */
  readonly windows: FakeWindow[]
  readonly fire: (event: unknown) => void
  /** Resolve the poll's promise chain the way a settled network call would. */
  readonly settle: () => Promise<void>
  /** Run one poll tick, which is what refreshes the mirror cache. */
  readonly tick: () => Promise<void>
  /** Change what `sessionMirror` answers, as a promotion would. */
  readonly setHostId: (hostId: string | null) => void
  /** Change the on-screen Session during a delayed publish. */
  readonly setSessionId: (sessionId: string) => void
}

const originalElement = (globalThis as { Element?: unknown }).Element
const originalDocument = (globalThis as { document?: unknown }).document
const originalLocation = (globalThis as { location?: unknown }).location
const originalWindow = (globalThis as { window?: unknown }).window
const originalSetTimeout = (globalThis as { setTimeout?: unknown }).setTimeout

beforeEach(() => {
  Object.defineProperty(globalThis, 'Element', { value: StubElement, configurable: true })
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'http://127.0.0.1:9127' },
    configurable: true,
  })
  Object.defineProperty(globalThis, 'window', {
    value: { open: () => null },
    configurable: true,
  })
  // The poll must not schedule itself again inside a test: one tick is enough
  // to fill the cache, and a real timer would keep the runner alive.
  Object.defineProperty(globalThis, 'setTimeout', {
    value: () => 0,
    configurable: true,
  })
})

afterEach(() => {
  Object.defineProperty(globalThis, 'Element', { value: originalElement, configurable: true })
  Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true })
  Object.defineProperty(globalThis, 'location', { value: originalLocation, configurable: true })
  Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true })
  Object.defineProperty(globalThis, 'setTimeout', { value: originalSetTimeout, configurable: true })
  // A leaked shell bridge would make every later case in this file take the
  // navigation fallback, so the desktop double is torn down with the rest.
  delete (globalThis as { dshDesktop?: unknown }).dshDesktop
})

/**
 * Install the interceptor against a stub DOM.
 *
 * `sessionMirror` answers from `options`, and every other call is recorded so a
 * test asserts on the sequence rather than on invisible side effects. The
 * sidebar options model the profiles that matter: one with the `browser` tab
 * type registered, one whose column exists without it, and one whose `openTab`
 * throws the way that column does.
 */
function harness(options: {
  readonly sessionId?: string | undefined
  readonly hostId?: string | null
  readonly localPort?: number | null
  readonly localHost?: string | null
  readonly publishThrows?: boolean
  readonly mirrorThrows?: boolean
  /** `true` supplies the `sidebarRight` face every non-Web profile has. */
  readonly sidebar?: boolean
  /** `true` makes the tab registry report the `browser` kind it is asked for. */
  readonly browserTab?: boolean
  /** `true` makes `openTab` throw, which is what a Web profile without the row does. */
  readonly openTabThrows?: boolean
  /** `true` makes `window.open` answer `null`, the way a blocked popup does. */
  readonly blockWindows?: boolean
  /** `true` makes the claimed window's `location.replace` throw. */
  readonly replaceThrows?: boolean
  /** `true` exposes the desktop shell's `dshDesktop.browser` product bridge. */
  readonly desktop?: boolean
  /** When present, answers the security capability snapshot used by the interceptor. */
  readonly allowPortForwarding?: boolean
  /** Holds the publish round trip open so a test can switch Sessions mid-flight. */
  readonly publishGate?: Promise<void>
} = {}): Harness {
  const calls: string[] = []
  const windows: FakeWindow[] = []
  const listeners: Listener[] = []
  let currentHostId: string | null = options.hostId === undefined ? 'host-1' : options.hostId
  let currentSession = options.sessionId ?? SESSION
  /** The scheduled poll callback, captured instead of ever firing. */
  let poll: (() => void) | undefined

  Object.defineProperty(globalThis, 'document', {
    value: {
      addEventListener: (_type: string, listener: Listener) => { listeners.push(listener) },
      removeEventListener: () => {},
    },
    configurable: true,
  })
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'http://127.0.0.1:9127', assign: (url: string) => { calls.push(`navigate:${url}`) } },
    configurable: true,
  })
  // The placeholder is claimed with `window.open('', '_blank')`, so the stub has
  // to hand back a mutable window or the opener cannot be severed the way the
  // real one is.
  Object.defineProperty(globalThis, 'window', {
    value: {
      open: (url: string): FakeWindow | null => {
        calls.push(`window.open:${url}`)
        if (options.blockWindows === true) return null
        const win: FakeWindow = {
          opener: { notClearedYet: true },
          location: {
            replace: (target: string) => {
              calls.push(`window.replace:${target}`)
              if (options.replaceThrows === true) throw new Error('window was closed')
            },
          },
          close: () => { calls.push('window.close') },
        }
        windows.push(win)
        return win
      },
    },
    configurable: true,
  })

  const api = {
    sessionMirror: async (sessionId: string) => {
      calls.push(`mirror:${sessionId}`)
      if (options.mirrorThrows === true) throw new Error('host unreachable')
      return currentHostId === null ? null : { hostId: currentHostId, hostLabel: 'h', remoteSessionId: 'remote' }
    },
    publishPort: async (host: string, remotePort: number) => {
      calls.push(`publish:${host}:${String(remotePort)}`)
      if (options.publishThrows === true) throw new Error('local port 5173 is already in use')
      if (options.publishGate !== undefined) await options.publishGate
      const localPort = options.localPort === undefined ? remotePort : options.localPort
      const localHost = options.localHost === undefined ? '127.0.0.1' : options.localHost
      return {
        forward: {
          remotePort,
          localHost: localPort === null ? null : localHost,
          localPort,
          url: localPort === null ? null : `http://${localHost ?? '127.0.0.1'}:${String(localPort)}/`,
          phase: localPort === null ? 'error' as const : 'listening' as const,
          error: localPort === null ? 'local port 5173 is already in use' : null,
          errorUi: localPort === null ? { key: 'error.portForwardFailed' as const } : null,
        },
      }
    },
    ...options.allowPortForwarding === undefined
      ? {}
      : {
          security: async () => ({
            settings: { allowPortForwarding: options.allowPortForwarding, allowRemoteTerminal: true, allowLocalModelCredentials: true },
            effective: { allowPortForwarding: options.allowPortForwarding, allowRemoteTerminal: true, allowLocalModelCredentials: true },
            locked: { allowPortForwarding: false },
          }),
        },
  }

  /** Services reachable through `ctx.get`, which does not require `inject`. */
  const services: Record<string, unknown> = {}
  const ctx: Record<string, unknown> = {
    effect: (callback: () => unknown) => callback(),
    get: (name: string) => services[name],
  }
  services.sidebarRight = {
    mounted: { getSnapshot: () => currentSession },
    ...options.sidebar === true
      ? {
          openTab: (_kind: string, tabOptions?: { readonly params?: Record<string, unknown> }) => {
            calls.push(`sidebar:openTab:${String(tabOptions?.params?.url)}`)
            if (options.openTabThrows === true) throw new Error('no browser tab type is registered')
          },
        }
      : {},
  }
  if (options.browserTab === true) {
    services.sidebarRightTabs = { get: (kind: string) => (kind === 'browser' ? { kind } : undefined) }
  }
  // Cordis throws when a service is read as a property without being in the
  // plugin's `inject` list — the shape that let these cases pass while every
  // real click failed inside `readCarrier`. Make the double enforce it.
  for (const name of ['sidebarRight', 'sidebarRightTabs']) {
    Object.defineProperty(ctx, name, {
      get: () => { throw new Error(`cannot get property "${name}" without inject`) },
      configurable: true,
    })
  }
  // The shell's bridge is a `globalThis` product API, not a context service: the
  // preload exposes it on the main frame only. `acquire` is what
  // `desktopShellPresent` tests for, so the double has to carry it.
  if (options.desktop === true) {
    Object.defineProperty(globalThis, 'dshDesktop', {
      value: { protocolVersion: 1, browser: { acquire: () => {}, release: () => {}, onOpenRequested: () => () => {} } },
      configurable: true,
    })
  }

  // The poll is a self-rescheduling timer; the test captures the callback so a
  // case can drive one tick on purpose instead of waiting a second.
  const originalSetTimeout = globalThis.setTimeout
  Object.defineProperty(globalThis, 'setTimeout', {
    value: (callback: () => void) => { poll = callback; return 0 },
    configurable: true,
  })
  try {
    installLoopbackLinkRouting(ctx as never, api as never, ((key: string) => key) as never)
  } finally {
    Object.defineProperty(globalThis, 'setTimeout', { value: originalSetTimeout, configurable: true })
  }

  const settle = async (): Promise<void> => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve()
  }

  return {
    calls,
    windows,
    fire: event => { listeners[0]!(event) },
    settle,
    tick: async () => {
      poll?.()
      await settle()
    },
    setHostId: hostId => { currentHostId = hostId },
    setSessionId: sessionId => { currentSession = sessionId },
  }
}

type ModifierName = 'ctrl' | 'meta' | 'shift' | 'alt'

/** Each modifier rc5 `MarkdownAnchor` leaves to the browser's new-tab gesture. */
const MODIFIER_KEYS: Readonly<Record<ModifierName, 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>> = {
  ctrl: 'ctrlKey',
  meta: 'metaKey',
  shift: 'shiftKey',
  alt: 'altKey',
}

/** A synthetic click on one anchor, recording whether it was suppressed. */
function click(href: string, modifiers: {
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly shiftKey?: boolean
  readonly altKey?: boolean
  /** An anchor attribute such as `target="_blank"`, as rc5 Markdown anchors carry it. */
  readonly target?: string
  /** The companion `rel="noopener noreferrer"` rc5 writes beside `target="_blank"`. */
  readonly rel?: string
} = {}) {
  const anchor = new StubElement({
    href,
    ...modifiers.target === undefined ? {} : { target: modifiers.target },
    ...modifiers.rel === undefined ? {} : { rel: modifiers.rel },
  })
  let prevented = false
  let stopped = false
  const event = {
    defaultPrevented: false,
    button: 0,
    ctrlKey: modifiers.ctrlKey === true,
    metaKey: modifiers.metaKey === true,
    shiftKey: modifiers.shiftKey === true,
    altKey: modifiers.altKey === true,
    target: anchor,
    preventDefault: () => { prevented = true },
    stopImmediatePropagation: () => { stopped = true },
  }
  return { event, prevented: () => prevented, stopped: () => stopped }
}

/** Everything a click did, minus the cache warm-up's own Host call. */
function steps(h: Harness): string[] {
  return h.calls.filter(call => !call.startsWith('mirror:'))
}

describe('the first click already forwards', () => {
  it('publishes and opens without waiting for the cache to warm up', async () => {
    // The cache starts empty. The click is held, the Host is asked, and the
    // forward happens on that same click — requiring a second click would have
    // reintroduced exactly the manual step this feature replaces. The window is
    // claimed before the lookup, because activation does not survive it.
    const h = harness()
    const { event, prevented } = click('http://localhost:5173/app')
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), true, 'the native navigation must not happen')
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'window.replace:http://127.0.0.1:5173/app',
    ])
  })

  it('replays the native navigation when the Session turns out to be local', async () => {
    // Held, then released: the click still lands where the user pointed, and the
    // window claimed for a forward that will not happen is closed.
    const h = harness({ hostId: null })
    const { event, prevented } = click('http://localhost:5173/docs')
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), true, 'the click was held while the answer was pending')
    assert.ok(h.calls.includes('navigate:http://localhost:5173/docs'), 'the browser navigation is replayed')
    assert.ok(!h.calls.some(call => call.startsWith('publish:')))
    assert.deepEqual(steps(h), [
      'window.open:',
      'window.close',
      'navigate:http://localhost:5173/docs',
    ])
  })
})

describe('a loopback click when port forwarding is disabled by security settings', () => {
  it('leaves the native click alone and never publishes a port', async () => {
    const h = harness({ allowPortForwarding: false })
    await h.tick()
    const { event, prevented, stopped } = click('http://localhost:5173/app')
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), false, 'the click must not be hijacked when forwarding is off')
    assert.equal(stopped(), false)
    assert.equal(h.calls.some(call => call.startsWith('publish:')), false)
    assert.equal(h.calls.some(call => call.startsWith('window.open:')), false)
  })
})

describe('a Session promoted to a mirror', () => {
  it('starts forwarding once the mirror target appears', async () => {
    // A local Session can become a mirror (a draft promoted to the remote). A
    // cache that kept its first `null` would pin it as local for ever.
    const h = harness({ hostId: null })
    await h.settle()
    assert.equal(
      h.calls.some(call => call.startsWith('window.open:') || call.startsWith('sidebar:')),
      false,
      'nothing is opened before the promotion',
    )
    h.setHostId('host-1')
    await h.tick()
    await h.settle()
    h.fire(click('http://localhost:5173/').event)
    await h.settle()
    assert.ok(h.calls.includes('window.replace:http://127.0.0.1:5173/'), 'the promoted Session now forwards')
  })
})

describe('a loopback click in a mirrored Session', () => {
  it('publishes the port and opens the rewritten address', async () => {
    const h = harness()
    await h.settle()
    const { event, prevented, stopped } = click('http://localhost:5173/app')
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), true, 'the native navigation must not happen')
    assert.equal(stopped(), true, 'no other click handler may act on it either')
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'window.replace:http://127.0.0.1:5173/app',
    ], 'the path survives, and the address names 127.0.0.1')
  })

  it('opens the bound port when it had to move', async () => {
    const h = harness({ localPort: 40_123 })
    await h.settle()
    h.fire(click('http://localhost:5173/').event)
    await h.settle()
    assert.ok(h.calls.includes('window.replace:http://127.0.0.1:40123/'), 'the bound port is what gets opened')
  })

  it('opens in a new tab when a modifier is held', async () => {
    // No sidebar in this profile, so the claimed window *is* the new tab the
    // modifier asked for; a second `window.open` would be refused anyway.
    const h = harness()
    await h.settle()
    h.fire(click('http://localhost:5173/', { ctrlKey: true }).event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'window.replace:http://127.0.0.1:5173/',
    ])
    assert.ok(
      !h.calls.some(call => call.startsWith('sidebar:')),
      'no sidebar tab for a new-tab click',
    )
  })

  it('gives the modifier its own tab even when the sidebar could take the address', async () => {
    // The sidebar cannot honour a "new tab" request, and `window.open` after
    // the publish is refused, so the claimed window is the only carrier.
    const h = harness({ sidebar: true, browserTab: true })
    await h.settle()
    h.fire(click('http://localhost:5173/', { ctrlKey: true }).event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'window.replace:http://127.0.0.1:5173/',
    ])
    assert.ok(!h.calls.some(call => call.startsWith('sidebar:')), 'the sidebar is not asked for it')
  })

  it('treats alt-click as a request for its own tab, as rc5 MarkdownAnchor does', async () => {
    // rc5 `dsh-client-ui-primitives/src/client/markdown/render.tsx`
    // `MarkdownAnchor` returns early for metaKey, ctrlKey, shiftKey and
    // altKey, leaving native `_blank`. The plugin mirrors that list, so
    // alt-click claims its own window like the other three modifiers instead
    // of falling through to the sidebar.
    const h = harness({ sidebar: true, browserTab: true })
    await h.settle()
    h.fire(click('http://localhost:5173/', { altKey: true }).event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'window.replace:http://127.0.0.1:5173/',
    ])
    assert.ok(!h.calls.some(call => call.startsWith('sidebar:')), 'the sidebar is not asked for it')
  })

  it('delivers a plain click on an rc5 target=_blank anchor to the sidebar browser tab', async () => {
    // rc5 HTTP(S) Markdown anchors always carry target="_blank"
    // rel="noopener noreferrer", but an unmodified click still follows the
    // default link-opening mode. The plugin mirrors that default: a registered
    // browser type on a sidebar carrying this Session gets the rewritten URL
    // and no placeholder window is claimed.
    const h = harness({ sidebar: true, browserTab: true })
    await h.settle()
    const { event, prevented, stopped } = click('http://localhost:5173/app', {
      target: '_blank',
      rel: 'noopener noreferrer',
    })
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), true)
    assert.equal(stopped(), true)
    assert.deepEqual(steps(h), [
      'publish:host-1:5173',
      'sidebar:openTab:http://127.0.0.1:5173/app',
    ])
    assert.ok(!h.calls.some(call => call.startsWith('window.open:')), 'no placeholder window is claimed')
    assert.equal(h.windows.length, 0, 'the default delivery opens no new window')
  })

  it('falls back to the claimed window for a target=_blank plain click when no browser type exists', async () => {
    // A Web profile keeps the sidebar column but has no `browser` tab type, so
    // `openTab` throws. The placeholder claimed before the publish is the
    // carrier that still delivers the rewritten address.
    const h = harness({ sidebar: true, openTabThrows: true })
    await h.settle()
    const { event, prevented } = click('http://localhost:5173/app', { target: '_blank', rel: 'noopener noreferrer' })
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), true)
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'sidebar:openTab:http://127.0.0.1:5173/app',
      'window.replace:http://127.0.0.1:5173/app',
    ], 'the placeholder window takes the address the sidebar refused')
    assert.equal(h.windows.length, 1)
    assert.equal(h.windows[0]!.opener, null)
  })

  it('claims the window for a target=_blank plain click when there is no sidebar at all', async () => {
    const h = harness()
    await h.settle()
    h.fire(click('http://localhost:5173/app', { target: '_blank', rel: 'noopener noreferrer' }).event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'window.replace:http://127.0.0.1:5173/app',
    ])
  })

  for (const modifier of Object.keys(MODIFIER_KEYS) as ModifierName[]) {
    for (const target of [undefined, '_blank'] as const) {
      it(`${modifier}-click ${target === '_blank' ? 'on a target=_blank anchor' : 'without a target'} gets its own tab, not the sidebar`, async () => {
        // The modifier is what rc5 leaves to the native new-window gesture; the
        // sidebar cannot honour "not this page", so the claimed window carries
        // the rewritten address even though a browser tab type is registered.
        const h = harness({ sidebar: true, browserTab: true })
        await h.settle()
        const { event, prevented } = click('http://localhost:5173/app', {
          [MODIFIER_KEYS[modifier]]: true,
          ...target === undefined ? {} : { target, rel: 'noopener noreferrer' },
        })
        h.fire(event)
        await h.settle()
        assert.equal(prevented(), true)
        assert.deepEqual(steps(h), [
          'window.open:',
          'publish:host-1:5173',
          'window.replace:http://127.0.0.1:5173/app',
        ])
        assert.ok(!h.calls.some(call => call.startsWith('sidebar:')), 'the sidebar is not asked for it')
      })
    }
  }

  for (const modifier of Object.keys(MODIFIER_KEYS) as ModifierName[]) {
    it(`${modifier}-click on a target=_blank anchor reaches the external browser in the desktop shell`, async () => {
      // In the shell every window claim is refused. A modifier still asks for
      // its own tab, so the sidebar is skipped and the shell's navigation
      // fallback hands the rewritten address to the external browser.
      const h = harness({ sidebar: true, browserTab: true, desktop: true, blockWindows: true })
      await h.settle()
      h.fire(click('http://localhost:5173/app', {
        [MODIFIER_KEYS[modifier]]: true,
        target: '_blank',
        rel: 'noopener noreferrer',
      }).event)
      await h.settle()
      assert.deepEqual(steps(h), [
        'window.open:',
        'publish:host-1:5173',
        'navigate:http://127.0.0.1:5173/app',
      ])
      assert.ok(!h.calls.some(call => call.startsWith('sidebar:')), 'no sidebar tab for a modifier')
    })
  }

  it('falls back to the claimed window for a target=_blank plain click when the Session left the sidebar', async () => {
    // No registered browser type means the click claimed a placeholder. When
    // the sidebar carries another Session by the time the port is bound,
    // `openTab` is not called and the placeholder takes the rewritten URL.
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const h = harness({ sidebar: true, publishGate: gate })
    try {
      const { event } = click('http://localhost:5173/app', { target: '_blank', rel: 'noopener noreferrer' })
      h.fire(event)
      await h.settle()
      assert.ok(h.calls.some(call => call.startsWith('publish:host-1:5173')))
      h.setSessionId('another-session')
      release?.()
      await h.settle()
      assert.deepEqual(steps(h), [
        'window.open:',
        'publish:host-1:5173',
        'window.replace:http://127.0.0.1:5173/app',
      ], 'the stale click never opens in the new Session sidebar')
    } finally {
      release?.()
    }
  })

  it('reaches the external browser for a target=_blank plain click when the Session left the desktop sidebar', async () => {
    // Inside the desktop shell a registered type means no placeholder was
    // claimed; a changed mounted Session leaves the shell handoff as the only
    // carrier, never the sidebar of the Session now on screen.
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const h = harness({ sidebar: true, browserTab: true, desktop: true, publishGate: gate })
    try {
      h.fire(click('http://localhost:5173/app', { target: '_blank', rel: 'noopener noreferrer' }).event)
      await h.settle()
      assert.ok(h.calls.some(call => call.startsWith('publish:host-1:5173')))
      h.setSessionId('another-session')
      release?.()
      await h.settle()
      assert.deepEqual(steps(h), [
        'publish:host-1:5173',
        'navigate:http://127.0.0.1:5173/app',
      ], 'no placeholder was claimed and no stale sidebar tab was opened')
    } finally {
      release?.()
    }
  })
})

describe('the window a click is forwarded in', () => {
  it('claims it before the publish, so the browser keeps it', async () => {
    // The invariant this fix exists for: a window opened after `publishPort`
    // resolves is refused without an error, and the click looks ignored.
    const h = harness()
    await h.settle()
    h.fire(click('http://localhost:5173/app').event)
    await h.settle()
    const claimed = h.calls.indexOf('window.open:')
    assert.ok(claimed >= 0, 'a blank window is claimed')
    assert.ok(
      claimed < h.calls.indexOf('publish:host-1:5173'),
      'the claim comes before the await, which is what keeps the click usable',
    )
    assert.equal(h.windows.length, 1, 'exactly one window carries the address')
    assert.equal(h.windows[0]!.opener, null, 'the opener is severed while the handle is kept')
  })

  it('claims nothing when the tab registry already reports the browser type', async () => {
    // The registry's `get` is the synchronous proof `openTab` will not throw,
    // so a Desktop-shaped profile never flashes a placeholder.
    const h = harness({ sidebar: true, browserTab: true })
    await h.settle()
    h.fire(click('http://localhost:5173/app').event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'publish:host-1:5173',
      'sidebar:openTab:http://127.0.0.1:5173/app',
    ])
    assert.ok(!h.calls.some(call => call.startsWith('window.open:')), 'no placeholder is created')
  })

  it('claims a placeholder until the tab registry reports the browser type', async () => {
    // A sidebar whose registry cannot answer needs a placeholder on every click;
    // an earlier successful delivery is not proof that the type still exists.
    const h = harness({ sidebar: true })
    await h.settle()
    h.fire(click('http://localhost:5173/app').event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'sidebar:openTab:http://127.0.0.1:5173/app',
      'window.close',
    ], 'the placeholder is closed once the sidebar carries the address')

    h.fire(click('http://localhost:5173/app').event)
    await h.settle()
    const second = steps(h).slice(4)
    assert.deepEqual(second, [
      'window.open:',
      'publish:host-1:5173',
      'sidebar:openTab:http://127.0.0.1:5173/app',
      'window.close',
    ], 'without a registered browser type every click keeps a fallback window')
  })

  it('steers the claimed window when the sidebar refuses the tab', async () => {
    // A Web profile keeps the column but disables the browser row, so `openTab`
    // throws. The claimed window is the carrier that still works, and the throw
    // must not escape the click.
    const h = harness({ sidebar: true, openTabThrows: true })
    await h.settle()
    const { event, prevented } = click('http://localhost:5173/app')
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), true)
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'sidebar:openTab:http://127.0.0.1:5173/app',
      'window.replace:http://127.0.0.1:5173/app',
    ], 'the page still opens, in the window the click claimed')
    assert.equal(h.windows.length, 1)
    assert.equal(h.windows[0]!.opener, null)
  })

  it('leaves nothing behind when the browser refuses the placeholder', async () => {
    // A blocked popup has no handle to steer, and a second `window.open` after
    // the publish would be refused the same way. The forward itself still lands
    // on the host's `forwards` row in Settings.
    //
    // Outside the desktop shell there is no third carrier, and that is asserted
    // rather than assumed: `location.assign` here would replace the DSH page
    // with the forwarded address, losing the application to report a refused
    // popup. The shell's own case is in the `desktop shell` block below.
    const h = harness({ blockWindows: true })
    await h.settle()
    h.fire(click('http://localhost:5173/app').event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
    ])
    assert.equal(h.windows.length, 0, 'nothing was handed back to steer or close')
    assert.ok(
      !h.calls.some(call => call.startsWith('window.replace:') || call.startsWith('window.close')),
    )
  })
})

/**
 * The desktop shell denies every `window.open` its main window makes.
 *
 * `lib/main.js` installs `setWindowOpenHandler` on the app window that answers
 * `{ action: 'deny' }` unconditionally and sends http(s) to
 * `shell.openExternal`. A claim there therefore always answers `null`, which is
 * why the Settings action that only steered a handle did nothing at all inside
 * the desktop app while working in a browser profile.
 *
 * What the shell does accept is a plain navigation: its `will-navigate` handler
 * cancels any http(s) address that is not the app's origin and forwards it to
 * `shell.openExternal`. These cases pin that as the fallback, and pin that it
 * stays a fallback — never a second delivery, and never in a plain browser.
 */
describe('a refused claim inside the desktop shell', () => {
  it('navigates to the address when the shell refuses the placeholder', async () => {
    const h = harness({ blockWindows: true, desktop: true })
    await h.settle()
    h.fire(click('http://localhost:5173/app').event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'navigate:http://127.0.0.1:5173/app',
    ], 'the shell turns this navigation into the external tab the claim could not provide')
  })

  it('keeps the navigation as a fallback, not a second delivery', async () => {
    // A delivered claim already opened the address. Navigating after it would
    // open the same page twice, which is how a fallback silently becomes the
    // primary path.
    const h = harness({ desktop: true })
    await h.settle()
    h.fire(click('http://localhost:5173/app').event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'window.replace:http://127.0.0.1:5173/app',
    ])
  })

  it('still prefers the sidebar when the shell has a browser tab type', async () => {
    const h = harness({ sidebar: true, browserTab: true, desktop: true })
    await h.settle()
    h.fire(click('http://localhost:5173/app').event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'publish:host-1:5173',
      'sidebar:openTab:http://127.0.0.1:5173/app',
    ], 'a sidebar that can take the address is better than leaving the app')
  })

  it('opens a plain click on a target=_blank Markdown link in the sidebar browser, not externally', async () => {
    // rc5 MarkdownAnchor puts target="_blank" on every HTTP(S) anchor while
    // treating an unmodified click as default delivery. With a browser tab
    // type registered and the sidebar carrying this Session, that default is
    // the sidebar: no claim, no external handoff, just the rewritten URL.
    const h = harness({ sidebar: true, browserTab: true, desktop: true, blockWindows: true })
    await h.settle()
    const { event, prevented } = click('http://localhost:5173/app', { target: '_blank', rel: 'noopener noreferrer' })
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), true)
    assert.deepEqual(steps(h), [
      'publish:host-1:5173',
      'sidebar:openTab:http://127.0.0.1:5173/app',
    ], 'a plain click on a _blank anchor is default delivery, not an own-tab request')
    assert.ok(!h.calls.some(call => call.startsWith('window.open:')), 'no window is claimed')
    assert.ok(!h.calls.some(call => call.startsWith('navigate:')), 'the shell handoff is not used')
  })

  it('honours a modifier by reaching the shell when the claim is refused', async () => {
    // A modifier asks for a tab of its own, so the sidebar is not a candidate
    // and the claimed window is the only carrier that honours the request — and
    // in the shell that claim is always refused. Steering alone drops the click
    // there, which is the same silent no-op the Settings button had; the
    // navigation is the one carrier left.
    const h = harness({ blockWindows: true, desktop: true })
    await h.settle()
    h.fire(click('http://localhost:5173/app', { ctrlKey: true }).event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'navigate:http://127.0.0.1:5173/app',
    ], 'the modifier still gets a tab, via the shell, instead of nothing')
  })

  it('leaves a modifier undelivered outside the shell, where there is no carrier', async () => {
    // The control for the case above: a browser profile whose popup the user
    // blocked has nothing left, and navigating would replace the DSH page.
    const h = harness({ blockWindows: true })
    await h.settle()
    h.fire(click('http://localhost:5173/app', { ctrlKey: true }).event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
    ], 'no navigation in a browser profile: it would lose the application')
  })
})

/**
 * The cases below assert that a click was left alone.
 *
 * "Nothing happened" is the one shape of assertion that cannot tell a working
 * guard from a listener that was never installed: both produce an empty call log.
 * So each case names what *would* have happened, and the first case of the group
 * runs the positive control against a second harness — one field different — so a
 * harness that silently stopped firing fails there instead of passing five times
 * as "correctly left alone". The reason this is worth the extra lines: the review
 * found a whole class of assertions that could not fail (denials of i18n keys
 * already deleted from both dictionaries), and they read exactly like these.
 */
describe('navigation that must stay native', () => {
  it('leaves a local Session alone', async () => {
    const h = harness({ hostId: null })
    await h.settle()
    const { event, prevented } = click('http://localhost:5173/')
    h.fire(event)
    await h.settle()
    // The positive control for this group: the same click, the same harness, one
    // field different. If the listener were missing, this assertion fails here
    // rather than the negative one below passing for the wrong reason.
    assert.equal(prevented(), false, 'a local dev server is already on this machine')
    assert.ok(!h.calls.some(call => call.startsWith('publish:')))
    assert.ok(!h.calls.some(call => call.startsWith('window.open:')), 'no window is claimed for it')

    const remote = harness()
    await remote.settle()
    const forwarded = click('http://localhost:5173/')
    remote.fire(forwarded.event)
    await remote.settle()
    assert.equal(forwarded.prevented(), true,
      'the same click on a mirrored Session is held, which is what proves the listener above ran')
  })

  it('leaves a non-loopback address alone', async () => {
    const h = harness()
    await h.settle()
    const { event, prevented } = click('https://example.com/docs')
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), false)
    // Only loopback can be published: a tunnel cannot reach a public address, so
    // intercepting this would hold a navigation it could never replay usefully.
    assert.ok(!h.calls.some(call => call.startsWith('publish:')),
      'a public address must not be published as if it were a local server')
    // The failure this guards: treating any `http://` link as "a dev server".
    // `http://localhost:5173` is the discriminating control.
    const local = click('http://localhost:5173/docs')
    const loopback = harness()
    await loopback.settle()
    loopback.fire(local.event)
    await loopback.settle()
    assert.equal(local.prevented(), true, 'a loopback address on a mirrored Session is forwarded')
  })

  it('leaves a link back into this page alone', async () => {
    const h = harness()
    await h.settle()
    // `location.origin` in this harness is `http://127.0.0.1:9127`, and that is
    // the DSH page itself, not a dev server.
    const { event, prevented } = click('http://127.0.0.1:9127/sessions/abc')
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), false, 'the DSH page is not a dev server to publish')
    assert.ok(!h.calls.some(call => call.startsWith('publish:')),
      'publishing this page to itself would forward the sidebar into the sidebar')
  })

  it('leaves a click with no current Session alone', async () => {
    const h = harness({ sessionId: '' })
    await h.settle()
    const { event, prevented } = click('http://localhost:5173/')
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), false)
    // Without a Session there is no host to publish on, and asking would be a
    // request with no subject. The control is the same click with a Session,
    // which is held while the host answers.
    const withSession = harness()
    const same = click('http://localhost:5173/')
    withSession.fire(same.event)
    await withSession.settle()
    assert.equal(same.prevented(), true, 'with a Session the click is held, so the listener above ran')
  })

  it('leaves an already-handled click alone', async () => {
    const h = harness()
    await h.settle()
    const { event, prevented } = click('http://localhost:5173/')
    ;(event as { defaultPrevented: boolean }).defaultPrevented = true
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), false)
    // Another plugin (or DSH itself) already owns this click. Capturing it again
    // would run two navigations for one gesture; the control is the same click
    // without the flag.
    assert.ok(!h.calls.some(call => call.startsWith('window.open:')),
      'no window is claimed for a click someone else handled')
    const fresh = harness()
    await fresh.settle()
    const untouched = click('http://localhost:5173/')
    fresh.fire(untouched.event)
    await fresh.settle()
    assert.equal(untouched.prevented(), true)
  })

  it('leaves a non-primary click alone', async () => {
    const h = harness()
    await h.settle()
    const { event, prevented } = click('http://localhost:5173/')
    ;(event as { button: number }).button = 1
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), false, 'a middle click belongs to the browser')
    // Middle and right clicks are open-in-new-tab and the context menu. Holding
    // one would either open two tabs or swallow the menu; the control is the
    // same click with the primary button.
    assert.ok(!h.calls.some(call => call.startsWith('publish:')),
      'a middle click must not open a forward nobody can see')
    const primary = harness()
    await primary.settle()
    const left = click('http://localhost:5173/')
    primary.fire(left.event)
    await primary.settle()
    assert.equal(left.prevented(), true)
  })
})

describe('failures', () => {
  it('closes the claimed window when the bind is refused', async () => {
    // The reason lands on the host's forwards row in Settings. Navigating here
    // would send the user to whatever unrelated service holds that local port,
    // and leaving the placeholder open would show an empty tab instead.
    const h = harness({ publishThrows: true })
    await h.settle()
    const { event, prevented } = click('http://localhost:5173/')
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), true, 'the forward was attempted, so navigation stays suppressed')
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'window.close',
    ])
    assert.ok(
      !h.calls.some(call => call.startsWith('sidebar:') || call.startsWith('window.replace:')),
    )
  })

  it('closes the claimed window for a row that came back in error', async () => {
    const h = harness({ localPort: null })
    await h.settle()
    h.fire(click('http://localhost:5173/').event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'window.close',
    ])
    assert.ok(
      !h.calls.some(call => call.startsWith('sidebar:') || call.startsWith('window.replace:')),
    )
  })

  it('closes the claimed window when steering throws, then tries the shell', async () => {
    const h = harness({ desktop: true, replaceThrows: true })
    await h.settle()
    h.fire(click('http://localhost:5173/app').event)
    await h.settle()
    assert.deepEqual(steps(h), [
      'window.open:',
      'publish:host-1:5173',
      'window.replace:http://127.0.0.1:5173/app',
      'window.close',
      'navigate:http://127.0.0.1:5173/app',
    ])
  })

  it('replays the native navigation when the mirror lookup fails', async () => {
    // A failed lookup says nothing about whether this Session is mirrored, so
    // the click is held and then released: the user still reaches the address
    // they pointed at, and no forward is created on a guess.
    const h = harness({ mirrorThrows: true })
    const { event, prevented } = click('http://localhost:5173/docs')
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), true, 'the click was held while the answer was pending')
    assert.ok(h.calls.includes('navigate:http://localhost:5173/docs'))
    assert.ok(!h.calls.some(call => call.startsWith('publish:')))
    assert.ok(h.calls.includes('window.close'), 'the window claimed for it is closed')
  })
})

describe('the carrier decisions', () => {
  it('claims a window exactly when the address cannot be delivered without one', () => {
    // The pure half of the two-phase split: what the click does synchronously,
    // and what it is allowed to do after the publish.
    const face = { openTab: () => {} }
    const registry = { get: (kind: string) => (kind === 'browser' ? { kind } : undefined) }
    const noBrowser = { get: () => undefined }
    const carrier = (sidebar: unknown, tabs: unknown, newTab = false): ForwardCarrier =>
      ({ sidebar, tabs, newTab, expectedSessionId: SESSION })

    // A face counts as a sidebar only when `openTab` is callable; the claim
    // decision is wrong in both directions if this is loosened.
    assert.equal(sidebarCanOpen(undefined), false)
    assert.equal(sidebarCanOpen({}), false)
    assert.equal(sidebarCanOpen({ openTab: 'not callable' }), false)
    assert.equal(sidebarCanOpen(face), true)

    assert.equal(forwardNeedsWindow(carrier(undefined, undefined)), true,
      'no sidebar at all: the click owns the tab')
    assert.equal(forwardNeedsWindow(carrier({ openTab: 'not callable' }, registry)), true,
      'a face without a callable openTab is no sidebar')
    assert.equal(forwardNeedsWindow(carrier(face, undefined)), true,
      'an unreadable registry has proved nothing yet')
    assert.equal(forwardNeedsWindow(carrier(face, registry)), false,
      'a registered browser type needs no placeholder')
    assert.equal(forwardNeedsWindow(carrier(face, noBrowser)), true,
      'a Web profile has the column but no browser type')
    assert.equal(forwardNeedsWindow(carrier(face, registry, true)), true,
      'a tab of the click\'s own is always claimed')
  })
})

describe('a Session switch during a delayed publish', () => {
  it('does not open the forwarded URL in the new Session\'s sidebar', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const h = harness({ sidebar: true, browserTab: true, publishGate: gate })
    try {
      h.fire(click('http://localhost:5173/app').event)
      await h.settle()
      assert.ok(h.calls.some(call => call.startsWith('publish:host-1:5173')))
      h.setSessionId('another-session')
      release?.()
      await h.settle()
      assert.ok(!h.calls.some(call => call.startsWith('sidebar:openTab:')),
        'the old click must not open a tab in the new on-screen Session')
    } finally {
      release?.()
    }
  })
})

describe('a click that crosses a shadow boundary', () => {
  /**
   * The transcript renders inside a shadow root, and an event crossing one is
   * retargeted: a `document`-level listener sees the **host** element as
   * `event.target`, not the anchor inside it. The first version of the handler
   * read `event.target.closest('a[href]')`, so for every real transcript link it
   * found nothing, returned at its first guard, and the browser followed the
   * anchor's `target="_blank"` to the **raw** remote address.
   *
   * Measured on a real host: the capture listener never called `preventDefault`,
   * a window-level bubble listener fired (impossible had `stopImmediatePropagation`
   * run), and the popup carried `http://127.0.0.1:<remotePort>/…`.
   *
   * `composedPath()` is the event's own answer to where it happened, and it
   * crosses the boundary. These two cases pin both directions: the retargeted
   * click forwards, and an event with no path still works the way the rest of
   * this file drives it.
   */
  it('finds the anchor through composedPath when the target is retargeted to the host', async () => {
    const h = harness()
    await h.settle()
    const anchor = new StubElement({ href: 'http://localhost:5173/shadow/app' })
    /** The host element the listener is handed instead of the anchor. */
    const host = new StubElement({})
    let prevented = false
    h.fire({
      defaultPrevented: false,
      button: 0,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      target: host,
      composedPath: () => [anchor, host],
      preventDefault: () => { prevented = true },
      stopImmediatePropagation: () => {},
    })
    await h.settle()
    assert.equal(prevented, true, 'the retargeted click must still be suppressed')
    assert.ok(
      steps(h).some(call => call.startsWith('publish:host-1:5173')),
      'the forward must be published rather than the raw address opened',
    )
  })

  it('falls back to closest() for an event that carries no path', async () => {
    // Every other case in this file builds its event rather than dispatching one,
    // so `composedPath()` is absent or empty. That path must keep working.
    const h = harness()
    await h.settle()
    const { event, prevented } = click('http://localhost:5173/no-path')
    assert.equal(typeof (event as { composedPath?: unknown }).composedPath, 'undefined')
    h.fire(event)
    await h.settle()
    assert.equal(prevented(), true)
    assert.ok(steps(h).some(call => call.startsWith('publish:host-1:5173')))
  })
})
