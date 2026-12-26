/**
 * The Security capabilities Settings card, rendered from the built client bundle.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'

import { zh } from '../../src/client/locale.ts'
import { resolveSecurityState, SECURITY_SETTINGS_DEFAULT, type SecuritySettings } from '../../src/security-settings.ts'
import { idleRuntime, toHostView, type HostRecord, type HostView } from '../../src/hosts/types.ts'
import { loadClientBundle } from '../support/client-bundle-fixture.ts'
import { requireClientBundle } from '../support/client-bundle-guard.ts'

await requireClientBundle()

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

async function settle(renderer: ReactTestRenderer, done: (text: string) => boolean): Promise<void> {
  for (let index = 0; index < 50; index += 1) {
    await act(async () => { await new Promise(resolve => setImmediate(resolve)) })
    if (done(JSON.stringify(renderer.toJSON() ?? ''))) return
  }
}

async function render(
  security: SecuritySettings = SECURITY_SETTINGS_DEFAULT,
  config = { portForwarding: true, copyModelKey: true },
  hosts: readonly HostView[] = [],
) {
  const component = await panel()
  const state = { value: resolveSecurityState(security, config) }
  const calls: unknown[] = []
  const api = {
    state: async () => ({
      hosts,
      mirroredWorkspaceIds: [],
      mirroredWorkspaces: [],
      security: state.value,
      agentTools: { hosts: true, workspaces: true, sessions: true },
    }),
    discover: async () => ({ scannedAt: '2026-11-16T12:00:00.000Z', configFiles: [], hosts: [], skipped: [], error: null }),
    security: async () => state.value,
    setSecuritySettings: async (patch: Partial<SecuritySettings>) => {
      calls.push({ ...patch })
      state.value = resolveSecurityState({ ...state.value.settings, ...patch }, config)
      return state.value
    },
  }
  const t = (key: string): string => (zh as Record<string, string>)[key] ?? key
  let renderer!: ReactTestRenderer
  await act(async () => { renderer = create(React.createElement(component, { api, t })) })
  await settle(renderer, text => text.includes(zh['settings.security.title']))
  return { renderer, calls }
}

/** Text that actually renders, as opposed to attributes such as `title`. */
function visibleText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(visibleText).join('')
  if (value !== null && typeof value === 'object' && 'children' in value) {
    return visibleText((value as { children?: unknown }).children)
  }
  return ''
}

describe('Security capabilities settings card', () => {
  it('renders the three switches and keeps their consequences behind help hints', async () => {
    const { renderer } = await render()
    const text = JSON.stringify(renderer.toJSON())
    const visible = visibleText(renderer.toJSON())
    for (const key of [
      'settings.security.title',
      'settings.security.intro',
      'settings.security.portForwarding',
      'settings.security.remoteTerminal',
      'settings.security.localModelCredentials',
    ] as const) {
      assert.ok(text.includes(zh[key]), `card is missing ${key}`)
    }
    // The profile-wide warning was removed outright; neither language may leak back.
    assert.equal('settings.security.warning' in zh, false)
    assert.equal(visible.includes('已泄露的 token'), false, 'the removed warning must not render')
    assert.equal(visible.includes('leaked token'), false, 'the removed English warning must not render')
    assert.equal(text.includes('settings.security.warning'), false)
    // Consequences stay available on demand, not as three permanent paragraphs.
    for (const key of [
      'settings.security.portForwardingHelp',
      'settings.security.remoteTerminalHelp',
      'settings.security.localModelCredentialsHelp',
    ] as const) {
      assert.equal(visible.includes(zh[key]), false, `${key} must not be laid out inline`)
    }
    const help = renderer.root.findAll(node => node.type === 'span' && node.props.className === 'dshwp-help')
    assert.deepEqual(
      help.map(node => ({ text: node.children.join(''), title: node.props.title, label: node.props['aria-label'] })),
      [
        'settings.security.portForwardingHelp',
        'settings.security.remoteTerminalHelp',
        'settings.security.localModelCredentialsHelp',
      ].map(key => ({ text: '?', title: zh[key as keyof typeof zh], label: zh[key as keyof typeof zh] })),
    )
  })

  it('places the Security capabilities card last, after Agent tools', async () => {
    const { renderer } = await render()
    const headings = renderer.root.findAllByType('h3').map(node =>
      node.children.map(child => String(child)).join(''))
    assert.deepEqual(headings, [
      zh['settings.hosts'],
      zh['settings.workspaces'],
      zh['settings.discovered.title'],
      zh['settings.agentTools.title'],
      zh['settings.security.title'],
    ])
    const tree = renderer.toJSON() as { props?: { className?: string }; children?: readonly unknown[] }
    assert.equal(tree.props?.className, 'dshwp-root')
    const cards = (tree.children ?? []).filter(
      (child): child is { props: { className: string }; children: readonly unknown[] } =>
        typeof child === 'object' && child !== null && 'props' in child && (child as { props?: { className?: string } }).props?.className === 'dshwp-card',
    )
    assert.equal(cards.length, 4, 'the page renders four card sections')
    const titleOf = (children: readonly unknown[]): string => {
      const heading = children.find(
        (child): child is { children: readonly unknown[] } => typeof child === 'object' && child !== null && Array.isArray((child as { children?: unknown }).children),
      )
      const headingChildren = (heading?.children ?? []).find(
        (child): child is { children: readonly unknown[] } => typeof child === 'object' && child !== null && Array.isArray((child as { children?: unknown }).children),
      )
      return visibleText(headingChildren?.children ?? [])
    }
    assert.deepEqual(
      cards.map(card => titleOf(card.children)),
      [zh['settings.hosts'], zh['settings.discovered.title'], zh['settings.agentTools.title'], zh['settings.security.title']],
      'Security capabilities must be the last card on the page',
    )
  })

  it('asks for confirmation before disabling a capability, then saves and refreshes', async () => {
    const { renderer, calls } = await render()
    const toggle = renderer.root.findAll(node =>
      node.type === 'input'
      && node.props.role === 'switch'
      && node.props['aria-label'] === zh['settings.security.portForwarding'])[0]
    assert.ok(toggle, 'port forwarding must have a switch')
    await act(async () => { toggle.props.onChange({ target: { checked: false } }) })
    assert.deepEqual(calls, [], 'turning a capability off must wait for confirmation')
    assert.ok(JSON.stringify(renderer.toJSON()).includes(zh['settings.security.confirmDisable']))
    const confirm = renderer.root.findAll(node =>
      node.type === 'button' && JSON.stringify(node.props.children).includes(zh['settings.security.confirmAction']))[0]
    assert.ok(confirm, 'the confirmation must carry an explicit action')
    await act(async () => { confirm.props.onClick() })
    await settle(renderer, () => calls.length === 1)
    assert.deepEqual(calls, [{ allowPortForwarding: false }])
    const text = JSON.stringify(renderer.toJSON())
    assert.ok(text.includes(zh['settings.security.off']), 'the switch must read as off after saving')
  })

  it('shows a switch locked by profile configuration as disabled', async () => {
    const { renderer } = await render(SECURITY_SETTINGS_DEFAULT, { portForwarding: false, copyModelKey: true })
    const toggle = renderer.root.findAll(node =>
      node.type === 'input'
      && node.props.role === 'switch'
      && node.props['aria-label'] === zh['settings.security.portForwarding'])[0]
    assert.ok(toggle)
    assert.equal(toggle.props.disabled, true)
    assert.ok(JSON.stringify(renderer.toJSON()).includes(zh['settings.security.lockedByConfig']))
  })

  it('disables remote Web UI and local-proxy controls on a host card when policy forbids them', async () => {
    const record: HostRecord = {
      id: 'host-1',
      label: 'dev',
      sshTarget: 'alice@example-host',
      sshPort: null,
      remoteAgentPort: 40_001,
      token: null,
      autoConnect: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const host = toHostView(record, { ...idleRuntime(), phase: 'connected', localPort: 51_000 }, 'direct', false)
    const { renderer } = await render({
      allowPortForwarding: false,
      allowRemoteTerminal: true,
      allowLocalModelCredentials: false,
    }, { portForwarding: true, copyModelKey: true }, [host])
    const expand = renderer.root.findAll(node =>
      node.type === 'button' && node.props['aria-expanded'] === false)[0]
    assert.ok(expand, 'host row must be expandable')
    await act(async () => { expand.props.onClick() })
    const openWeb = renderer.root.findAll(node =>
      node.type === 'button' && node.props['aria-label'] === zh['settings.security.openWebUiDisabled'])[0]
    assert.ok(openWeb, 'the remote Web UI control must name the security refusal')
    assert.equal(openWeb.props.disabled, true)
    const proxy = renderer.root.findAll(node =>
      node.type === 'button' && node.props.children === zh['settings.modelSourceProxy'])[0]
    assert.ok(proxy, 'the model-source control must render')
    assert.equal(proxy.props.disabled, true)
  })
})
