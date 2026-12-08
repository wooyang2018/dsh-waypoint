import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { loadClientBundle } from '../support/client-bundle-fixture.ts'
import { requireClientBundle } from '../support/client-bundle-guard.ts'

// Before any case runs: a stale bundle is an environment problem, and `fail 2` for two
// cases reading the same artifact made it read like two broken cases.
await requireClientBundle()

interface Registration {
  name: string
  id?: string
  label?: () => string
  order?: number
  locale?: string
  inject: () => unknown
}

describe('client bundle artifact', () => {
  it('registers the package and a Settings section', async () => {
    const loaded = await loadClientBundle()
    assert.equal(loaded.id, 'dsh-waypoint')
    const exports = loaded.factory((specifier) => {
      if (specifier === 'react') return React
      if (specifier === 'react/jsx-runtime') return jsxRuntime
      throw new Error(`unexpected external: ${specifier}`)
    })
    assert.deepEqual(Array.from(exports.inject as string[]), ['slots', 'uiWorkspace', 'uiSession', 'locale'])
    assert.equal(typeof exports.apply, 'function')

    const registrations: Registration[] = []
    const components = new Map<string, unknown>()
    const ctx = {
      effect: (callback: () => unknown) => callback(),
      on: () => () => undefined,
      locale: {
        register: () => () => undefined,
        bind: () => (key: string) => key,
      },
      uiSession: {
        adapter: { current: { getSnapshot: () => ({ key: undefined }) } },
      },
      inject: (_keys: string[], callback: (ctx: unknown) => void) => callback(ctx),
      slots: {
        inject: (_key: string, callback: () => () => void) => callback(),
        register: (options: Registration, entry: unknown) => {
          registrations.push(options)
          components.set(options.name, entry)
          return () => undefined
        },
      },
    }
    ;(exports.apply as (context: unknown) => void)(ctx)

    const section = registrations.find(entry => entry.name === 'settings.section')
    assert.ok(section, 'the Settings section must be registered')
    assert.equal(section.id, 'remote-development')
    assert.equal(section.label?.(), 'settings.title')
    assert.equal(section.locale, 'dshWaypoint')
    assert.equal(section.order, 76)
    assert.equal(typeof components.get('settings.section'), 'function')

    const injected = section.inject() as { api: { state: () => Promise<unknown> } }
    assert.equal(typeof injected.api.state, 'function')
  })
})

describe('loading the built bundle', () => {
  it('does not depend on the directory the runner was started in', async () => {
    // The fixture used `process.cwd()`, so `node --test packages/local-plugin/test/…`
    // from the repository root looked for `<root>/lib/client.js` and every suite that
    // loads the bundle died on a bare ENOENT. Anchoring on the fixture's own location
    // is what makes the run independent of the caller's directory.
    const loaded = await loadClientBundle()
    assert.ok(loaded.id.length > 0, 'the bundle registered itself')
  })
})
