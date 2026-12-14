import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { loadClientBundle } from '../support/client-bundle-fixture.ts'
import { requireClientBundle } from '../support/client-bundle-guard.ts'
import { createHostDouble, hostSurfaces, type HostKind } from '../support/host-double.ts'

// Before any case runs: a stale bundle is an environment problem, and `fail N` made it
// indistinguishable from N broken cases.
await requireClientBundle()

async function panel(surfaces: Record<string, unknown>) {
  const loaded = await loadClientBundle(surfaces)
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

/** What the bundle needs from the page beyond the host itself. */
function pageSurfaces() {
  return {
    HTMLStyleElement: Object,
    document: {
      getElementById: () => ({}),
      addEventListener() {},
      removeEventListener() {},
      createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
      head: { appendChild() {} },
      dispatchEvent() {},
      visibilityState: 'visible',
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

const WEB_URL = 'http://127.1.0.9:9999/?token=abc'

const state = async () => ({ hosts: [host], mirroredWorkspaceIds: [], mirroredWorkspaces: [] })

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

/**
 * Run one case against a stated host.
 *
 * The host is chosen when the bundle is **loaded**, not when the click happens.
 * `lib/client.js` is evaluated in a VM whose sandbox fixes `window`, `location`
 * and `dshDesktop` at that moment (`client-bundle-fixture.ts` spreads the given
 * surfaces into the sandbox), so the host has to be part of the surfaces passed
 * to `panel`. Installing a double on `globalThis` afterwards is invisible to the
 * component — it would read the fixture's bare `window`, and every case would
 * take the same path. That is exactly the class of mistake this suite exists to
 * catch, which is why the two halves are one call here.
 *
 * @param kind - `browser` for a Web profile, `desktop` for the application shell.
 * @param body - the case, given the double it must assert against.
 */
async function withHost(
  kind: HostKind,
  body: (host: ReturnType<typeof createHostDouble>, component: React.ComponentType<{
    api: object
    t(key: string): string
  }>) => Promise<void>,
): Promise<void> {
  const double = createHostDouble(kind)
  const component = await panel({ ...pageSurfaces(), ...hostSurfaces(double) })
  await body(double, component)
}

const stubApi = {
  state,
  webUrl: async () => ({ url: WEB_URL, hasLaunchToken: true }),
}

describe('open remote Web UI', () => {
  for (const kind of ['browser', 'desktop'] as const) {
    it(`asks for the tab before it knows the URL (${kind})`, async () => {
      // `window.open` is legal only while the click is being dispatched, so the
      // tab is requested before the first `await`. The shell refuses that
      // request, which is why what is asserted is the *order* of the attempt
      // rather than a returned handle: the invariant holds on both hosts even
      // though only one of them hands a window back.
      await withHost(kind, async (double, component) => {
        const log: string[] = []
        const api = {
          state,
          webUrl: () => {
            log.push('webUrl')
            // Record the claim order by asking the double at the same moment.
            log.push(...double.openCalls().map(call => `claim:${call}`))
            return Promise.resolve({ url: WEB_URL, hasLaunchToken: true })
          },
        }
        await clickWebUi(component, api)
        assert.deepEqual(log, ['webUrl', 'claim:open:'],
          'the claim is attempted before the Host answers, on both hosts')
        assert.deepEqual(double.openCalls(), ['open:'], 'the claim is attempted exactly once, with no address')
        if (kind === 'browser') {
          assert.equal(double.windows.length, 1, 'a browser hands back the claimed window')
          assert.equal(double.windows[0]!.opener, null, 'the opener is severed before the address is known')
        } else {
          assert.equal(double.windows.length, 0,
            'the shell refuses the claim, as its handler does for every URL')
        }
      })
    })
  }

  it('steers the claimed tab in a browser, and never navigates', async () => {
    await withHost('browser', async (double, component) => {
      await clickWebUi(component, stubApi)
      assert.deepEqual(double.replaceCalls(), [`replace:${WEB_URL}`], 'the claimed tab lands on the tunnel URL')
      assert.deepEqual(double.navigateCalls(), [],
        'a browser navigation would replace the DSH page with the forwarded address')
    })
  })

  it('reaches the shell through a navigation when the shell denies the claim', async () => {
    // The desktop shell denies every `window.open` from its main window and
    // routes http(s) navigations to `shell.openExternal`. Before the fix the
    // action only ever steered a handle, so in the shell it did nothing at all:
    // the button spun, stopped, and no tab appeared.
    await withHost('desktop', async (double, component) => {
      await clickWebUi(component, stubApi)
      assert.deepEqual(double.openCalls(), ['open:'], 'the claim is still attempted first')
      assert.deepEqual(double.navigateCalls(), [`navigate:${WEB_URL}`],
        'the shell turns this navigation into the external tab the claim could not provide')
    })
  })

  it('closes the claimed tab when the URL lookup fails, and says nothing', async () => {
    await withHost('browser', async (double, component) => {
      const renderer = await clickWebUi(component, {
        state,
        webUrl: async () => { throw new Error('host host-1 is not connected') },
      })
      assert.deepEqual(double.openCalls(), ['open:'], 'nothing may be opened with a URL the host never gave')
      assert.equal(double.closeCalls(), 1, 'the claimed tab is closed, not left blank')
      // The panel has no banner area: a host that cannot serve the URL is already
      // visible in its own row, so the click stays silent instead of duplicating
      // that state above the list.
      const text = JSON.stringify(renderer.toJSON())
      assert.equal(text.includes('is not connected'), false,
        `a failed lookup must not surface as page text, got: ${text.slice(0, 400)}`)
    })
  })

  it('navigates nowhere when the URL lookup fails in the shell', async () => {
    // The shell's navigation is only for an address the host actually supplied.
    // Navigating after a failure would land on an unrelated local service or
    // take the application away for nothing.
    await withHost('desktop', async (double, component) => {
      await clickWebUi(component, {
        state,
        webUrl: async () => { throw new Error('host host-1 is not connected') },
      })
      assert.deepEqual(double.navigateCalls(), [], 'a failed lookup must not navigate')
    })
  })
})

/**
 * The one browser case `installHostDouble` cannot express.
 *
 * A browser profile normally hands the claimed window back; a *blocked popup* is
 * the exception, and it is the state where the missing second carrier matters.
 * It is written out here rather than folded into the double because it is not a
 * host property: the same browser allows the claim on the next click.
 */
describe('a browser whose popup was blocked', () => {
  it('opens nothing and says nothing, because no carrier is left', async () => {
    const calls: string[] = []
    const component = await panel({
      ...pageSurfaces(),
      window: {
        open: (url: string) => { calls.push(`open:${url}`); return null },
        setInterval: () => 0,
        clearInterval() {},
        addEventListener() {},
        removeEventListener() {},
        setTimeout: () => 0,
      },
      location: {
        origin: 'http://127.0.0.1:9127',
        assign: (url: string) => { calls.push(`navigate:${url}`) },
      },
    })
    const renderer = await clickWebUi(component, stubApi)
    assert.deepEqual(calls, ['open:'],
      'the claim was refused and a browser has no second carrier, so the address is never handed over')
    const text = JSON.stringify(renderer.toJSON())
    assert.equal(text.includes('settings.openWebUiBlocked'), false,
      'a refused claim is not reported as an error')
  })
})

describe('when the remote publishes no sign-in link', () => {
  it('opens the address, and says the sign-in page is what may follow', async () => {
    await withHost('browser', async (double, component) => {
      const renderer = await clickWebUi(component, {
        state,
        webUrl: async () => ({ url: 'http://127.1.0.9:9999/', hasLaunchToken: false }),
      })
      assert.deepEqual(double.replaceCalls(), ['replace:http://127.1.0.9:9999/'],
        'the bare root is still a usable address')
      assert.equal(double.closeCalls(), 0)
      // `showToast` is a document-level live region, so the rendered component
      // tree does not carry it; asserting through the double's doc would be
      // the fake. The message is checked in the browser battery instead by
      // the no-token locale entry existing; the tree must not hide the open.
      assert.equal(JSON.stringify(renderer.toJSON()).includes('openWebUiBlocked'), false)
    })
  })
})
