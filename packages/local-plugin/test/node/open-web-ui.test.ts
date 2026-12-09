import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { loadClientBundle } from '../support/client-bundle-fixture.ts'
import { requireClientBundle } from '../support/client-bundle-guard.ts'

// Before any case runs: a stale bundle is an environment problem, and `fail N` made it
// indistinguishable from N broken cases.
await requireClientBundle()

async function panel(surfaces: Record<string, unknown>) {
  const loaded = await loadClientBundle({ ...baseSurfaces(), ...surfaces })
  const exports = loaded.factory(specifier => {
    if (specifier === 'react') return React
    if (specifier === 'react/jsx-runtime') return jsxRuntime
    throw new Error(`unexpected external: ${specifier}`)
  })
  let component!: React.ComponentType<{ api: object; t(key: string): string }>
  const ctx = {
    effect: (callback: () => unknown) => callback(),
    on: () => () => {},
    locale: { register: () => () => {}, bind: () => (key: string) => key },
    inject: (_keys: string[], callback: (ctx: unknown) => void) => callback(ctx),
    slots: {
      inject: (_key: string, callback: () => unknown) => callback(),
      // The plugin contributes more than one slot; this fixture wants the
      // Settings panel component alone.
      register: (options: { name?: string }, entry: typeof component) => {
        if (options.name === 'settings.section') component = entry
        return () => {}
      },
    },
  }
  ;(exports.apply as (ctx: unknown) => void)(ctx)
  return component
}

function baseSurfaces() {
  return {
    HTMLStyleElement: Object,
    document: {
      getElementById: () => ({}),
      addEventListener() {},
      removeEventListener() {},
      createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
      head: { appendChild() {} },
      dispatchEvent() {},
    },
  }
}

const host = {
  id: 'host-1',
  label: 'Native1',
  sshTarget: 'native1',
  phase: 'connected',
  dshUpdate: null,
  retry: null,
  detail: null,
  error: null,
  errorUi: null,
  agentOutdated: false,
  hasToken: true,
  modelProxy: false,
  modelDirect: true,
  remoteAgentPort: 1,
  localPort: 2,
  workspaceCount: 1,
  hostInfo: null,
}

/** One tab the panel claims: the handle, where it was steered, and its close. */
interface FakeTab {
  opener: unknown
  readonly location: { replace(url: string): void }
  close(): void
}

/** The tab-opening behavior the component sees from a real browser. */
function browserWindow(open: (url: string) => FakeTab | null) {
  return {
    setInterval: () => 1, clearInterval() {}, addEventListener() {}, removeEventListener() {},
    setTimeout: () => 1,
    open,
  }
}

async function clickWebUi(component: React.ComponentType<{ api: object; t(key: string): string }>, api: object) {
  let renderer!: ReactTestRenderer
  await act(async () => { renderer = create(React.createElement(component, { api, t: (key: string) => key })) })
  // The Web UI action is an icon on the summary row, so it is reachable without
  // expanding the host. Find it by its accessible label.
  const button = renderer.root.findAllByType('button')
    .find(entry => entry.props['aria-label'] === 'settings.openWebUi')
  assert.ok(button, 'the host row must offer the Web UI action')
  await act(async () => { await button!.props.onClick({ stopPropagation() {} }) })
  return renderer
}

const state = async () => ({ hosts: [host], mirroredWorkspaceIds: [], mirroredWorkspaces: [] })

describe('open remote Web UI', () => {
  it('claims the tab before it asks the host for the URL', async () => {
    // `window.open` is legal only while the click is being dispatched, so the
    // tab has to exist before the first `await`; the URL steers it afterwards.
    const log: string[] = []
    const tabs: FakeTab[] = []
    const component = await panel({
      window: browserWindow(url => {
        log.push(`open:${url}`)
        const tab: FakeTab = {
          opener: {},
          location: { replace: target => { log.push(`replace:${target}`) } },
          close: () => { log.push('close') },
        }
        tabs.push(tab)
        return tab
      }),
    })
    let answer!: (value: { url: string }) => void
    const api = {
      state,
      webUrl: () => {
        log.push('webUrl')
        return new Promise<{ url: string }>(resolve => { answer = resolve })
      },
    }

    await clickWebUi(component, api)
    assert.deepEqual(log, ['open:', 'webUrl'],
      'the claim must happen synchronously, before the URL lookup is awaited')
    assert.equal(tabs.length, 1)
    assert.equal(tabs[0]!.opener, null, 'the opener is severed before the address is known')

    await act(async () => {
      answer({ url: 'http://127.0.0.1:9999/?token=abc' })
      for (let index = 0; index < 5; index += 1) await Promise.resolve()
    })
    assert.deepEqual(log, ['open:', 'webUrl', 'replace:http://127.0.0.1:9999/?token=abc'],
      'the claimed tab is steered to the tunnel URL')
  })

  it('opens nothing when the browser refuses the claimed tab, and says nothing', async () => {
    // A blocked popup leaves no handle to steer, and `window.open` after the
    // await would be refused as well. The panel has no banner area, so the
    // click stays silent rather than inventing a warning.
    //
    // The navigation below is asserted to be absent as well: outside the
    // desktop shell there is no second carrier, and `location.assign` here
    // would replace the DSH page with the forwarded address — losing the
    // application to report a failed popup.
    const opened: string[] = []
    const navigated: string[] = []
    const component = await panel({
      window: browserWindow(url => { opened.push(url); return null }),
      location: { origin: 'http://127.0.0.1:9127', assign: (url: string) => { navigated.push(url) } },
    })
    const api = {
      state,
      webUrl: async () => ({ url: 'http://127.0.0.1:9999/?token=abc' }),
    }
    const renderer = await clickWebUi(component, api)
    assert.deepEqual(opened, [''], 'the claim was refused, so the address was never handed over')
    assert.deepEqual(navigated, [],
      'a browser profile has no second carrier: navigating would replace the app with the address')
    const text = JSON.stringify(renderer.toJSON())
    assert.equal(text.includes('settings.openWebUiBlocked'), false,
      'a refused claim is not reported as an error')
  })

  it('reaches the shell through a navigation when the shell denies the claim', async () => {
    // The desktop shell denies every `window.open` from its main window and
    // routes http(s) navigations to `shell.openExternal`. Before this case the
    // action only ever steered a handle, so in the shell it did nothing at all:
    // the button spun, stopped, and no tab appeared.
    const opened: string[] = []
    const navigated: string[] = []
    const component = await panel({
      window: browserWindow(url => { opened.push(url); return null }),
      location: { origin: 'http://127.0.0.1:9127', assign: (url: string) => { navigated.push(url) } },
      // Only the real shell exposes the product bridge's `browser` face; the
      // `acquire` method is what `desktopShellPresent` tests for.
      dshDesktop: { protocolVersion: 1, browser: { acquire: () => {}, release: () => {}, onOpenRequested: () => () => {} } },
    })
    const api = {
      state,
      webUrl: async () => ({ url: 'http://127.0.0.1:9999/?token=abc' }),
    }
    await clickWebUi(component, api)
    assert.deepEqual(opened, [''], 'the claim is still attempted first')
    assert.deepEqual(navigated, ['http://127.0.0.1:9999/?token=abc'],
      'the shell turns this navigation into the external tab the claim would have produced')
  })

  it('steers the claimed tab and never navigates, even in the shell', async () => {
    // The navigation is a fallback, not a second delivery: when the claim
    // answers, steering it is the whole result and the page must stay put.
    const navigated: string[] = []
    const component = await panel({
      window: browserWindow(() => ({
        opener: {},
        location: { replace() {} },
        close() {},
      })),
      location: { origin: 'http://127.0.0.1:9127', assign: (url: string) => { navigated.push(url) } },
      dshDesktop: { protocolVersion: 1, browser: { acquire: () => {}, release: () => {}, onOpenRequested: () => () => {} } },
    })
    const api = {
      state,
      webUrl: async () => ({ url: 'http://127.0.0.1:9999/?token=abc' }),
    }
    await clickWebUi(component, api)
    assert.deepEqual(navigated, [],
      'a delivered claim needs no navigation, and one here would open the address twice')
  })

  it('closes the claimed tab when the URL lookup fails, and says nothing', async () => {
    const opened: string[] = []
    const closed: string[] = []
    const component = await panel({
      window: browserWindow(url => {
        opened.push(url)
        return { opener: {}, location: { replace() {} }, close: () => { closed.push('close') } }
      }),
    })
    const api = {
      state,
      webUrl: async () => { throw new Error('host host-1 is not connected') },
    }
    const renderer = await clickWebUi(component, api)
    assert.deepEqual(opened, [''], 'nothing may be opened with a URL the host never gave')
    assert.deepEqual(closed, ['close'], 'the claimed tab is closed, not left blank')
    // The panel has no banner area: a host that cannot serve the URL is already
    // visible in its own row, so the click stays silent instead of duplicating
    // that state above the list.
    const text = JSON.stringify(renderer.toJSON())
    assert.equal(text.includes('is not connected'), false,
      `a failed lookup must not surface as page text, got: ${text.slice(0, 400)}`)
  })
})
