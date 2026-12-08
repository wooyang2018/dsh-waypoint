/**
 * The Agent tools Settings card, rendered from the built client bundle.
 *
 * The group names, chip count and the hostId warning are the parts that can
 * silently drift from `agent-tools.ts`; rendering them is the only check that
 * the card and the registration table speak about the same thirteen tools.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'

import { zh } from '../../src/client/locale.ts'
import { loadClientBundle } from '../support/client-bundle-fixture.ts'
import { requireClientBundle } from '../support/client-bundle-guard.ts'

// Before any case runs: a stale bundle is an environment problem, and `fail 19` made it
// indistinguishable from nineteen broken cases.
await requireClientBundle()

/** Minimal browser surface the panel touches while rendering. */
function surfaces(): Record<string, unknown> {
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
    window: {
      setInterval: () => 1,
      clearInterval() {},
      setTimeout: () => 1,
      addEventListener() {},
      removeEventListener() {},
    },
  }
}

async function panel() {
  const loaded = await loadClientBundle(surfaces())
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
      register: (options: { name?: string }, entry: typeof component) => {
        if (options.name === 'settings.section') component = entry
        return () => {}
      },
    },
  }
  ;(exports.apply as (ctx: unknown) => void)(ctx)
  return component
}

/** Pump the event loop until the rendered tree satisfies `done`. */
async function settle(
  renderer: ReactTestRenderer,
  done: (text: string) => boolean,
  attempts = 50,
): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    await act(async () => { await new Promise(resolve => setImmediate(resolve)) })
    if (done(JSON.stringify(renderer.toJSON() ?? ''))) return
  }
}

async function render() {
  const component = await panel()
  const settings = { hosts: true, workspaces: true, sessions: true }
  const calls: unknown[] = []
  const api = {
    state: async () => ({
      hosts: [],
      mirroredWorkspaceIds: [],
      mirroredWorkspaces: [],
      agentTools: { ...settings },
    }),
    discover: async () => ({ scannedAt: '2026-11-16T12:00:00.000Z', configFiles: [], hosts: [], skipped: [], error: null }),
    workspaces: async () => ({ workspaces: [] }),
    setAgentTools: async (patch: Record<string, boolean>) => {
      calls.push({ ...patch })
      Object.assign(settings, patch)
      return { ...settings }
    },
  }
  const t = (key: string): string => (zh as Record<string, string>)[key] ?? key
  let renderer!: ReactTestRenderer
  await act(async () => { renderer = create(React.createElement(component, { api, t })) })
  await settle(renderer, text => text.includes(zh['settings.agentTools.title']))
  return { renderer, calls }
}

describe('Agent tools settings card', () => {
  it('names every group and tool, and states the context cost', async () => {
    const { renderer } = await render()
    const text = JSON.stringify(renderer.toJSON())
    for (const copy of [
      zh['settings.agentTools.title'],
      zh['settings.agentTools.hosts'],
      zh['settings.agentTools.workspaces'],
      zh['settings.agentTools.sessions'],
      zh['settings.agentTools.intro'],
    ]) assert.ok(text.includes(copy), `card is missing ${copy}`)
    for (const name of [
      'remote_hosts_list', 'remote_host_add', 'remote_host_connect',
      'remote_host_provision', 'remote_host_auto_provision', 'remote_host_restart',
      'remote_workspaces_list', 'remote_workspace_add',
      'remote_sessions_list', 'remote_session_snapshot', 'remote_session_create',
      'remote_session_prompt', 'remote_session_cancel',
    ]) assert.ok(text.includes(name), `card is missing ${name}`)
    // `fill` replaced the placeholder with the real group total.
    assert.ok(text.includes('13 个工具'), 'the cost line must not render the raw key')
    // All groups default on, so the hostId consequence is not shown yet.
    assert.equal(text.includes(zh['settings.agentTools.note']), false)
  })

  it('shows the hostId warning when the host group is switched off', async () => {
    const { renderer, calls } = await render()
    const hostSwitch = renderer.root.findAll(node =>
      node.type === 'input'
      && node.props.role === 'switch'
      && node.props['aria-label'] === zh['settings.agentTools.hosts'])[0]
    assert.ok(hostSwitch, 'the host group must have a switch')
    await act(async () => { hostSwitch.props.onChange({ target: { checked: false } }) })
    await settle(renderer, text => text.includes('hostId'))
    assert.deepEqual(calls, [{ hosts: false }])
    const text = JSON.stringify(renderer.toJSON())
    assert.ok(text.includes(zh['settings.agentTools.note']), 'the hostId warning must appear')
    assert.ok(text.includes(zh['settings.agentTools.off']), 'the switch must read as off')
  })
})
