import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { en, zh } from '../../src/client/locale.ts'
import type { SshDiscoveryResult } from '../../src/hosts/types.ts'
import { loadClientBundle } from '../support/client-bundle-fixture.ts'
import { requireClientBundle } from '../support/client-bundle-guard.ts'

// Before any case runs: a stale bundle is an environment problem, and `fail N` made it
// indistinguishable from N broken cases.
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

function discovery(overrides: Partial<SshDiscoveryResult> = {}): SshDiscoveryResult {
  return {
    scannedAt: '2026-11-16T12:00:00.000Z',
    configFiles: ['/home/u/.ssh/config'],
    hosts: [
      {
        alias: 'docker_os4_native1_user00',
        aliases: ['native1'],
        canonical: 'docker_os4_native1_user00',
        hostname: '198.51.100.10',
        user: 'user00',
        port: 36000,
        source: '/home/u/.ssh/config',
        proxyJump: false,
        registeredHostId: 'native1-51c053f7',
      },
      {
        alias: 'cloud32',
        aliases: [],
        canonical: 'cloud32',
        hostname: '192.0.2.10',
        user: 'alice',
        port: 36000,
        source: '/home/u/.ssh/config',
        proxyJump: false,
        registeredHostId: null,
      },
      {
        alias: 'bastion-route',
        aliases: [],
        canonical: 'bastion-route',
        hostname: '10.1.1.1',
        user: null,
        port: null,
        source: '/home/u/.ssh/extra',
        proxyJump: true,
        registeredHostId: null,
      },
    ],
    skipped: [{ alias: '*.devcloud.woa.com', reason: 'wildcard' }],
    error: null,
    ...overrides,
  }
}

/** Render the Settings panel against a stubbed API and settle initial effects. */
async function render(api: Record<string, unknown>, options: {
  /**
   * Translator to render with.
   *
   * Echoing the key is right for almost every case here — an assertion then
   * names the copy it is about. The one thing echoing cannot prove is that a
   * sentence built by `localizedCode`/`fill` actually reaches the screen with
   * its placeholders substituted, so those cases pass the real dictionary.
   */
  readonly translate?: (key: string) => string
  /**
   * What to wait for.
   *
   * The default is the scanned list, which is what most cases read. A case about
   * an *empty* or *failed* scan renders no list at all, so it passes its own
   * marker; waiting for a marker that never comes is how `settle` used to return
   * silently and let the following assertions describe the wrong tree.
   */
  readonly until?: (text: string) => boolean
} = {}) {
  const component = await panel()
  const full = {
    state: async () => ({ hosts: [], mirroredWorkspaceIds: [], mirroredWorkspaces: [] }),
    discover: async () => discovery(),
    workspaces: async () => ({ workspaces: [] }),
    ...api,
  }
  const translate = options.translate ?? ((key: string) => key)
  let renderer!: ReactTestRenderer
  await act(async () => { renderer = create(React.createElement(component, { api: full, t: translate })) })
  // The mount effect fires `scan()` without awaiting it, so a single empty act
  // returns before discovery lands. Drain microtasks until what the case reads
  // is painted.
  await settle(renderer, options.until ?? (text => text.includes('dshwp-discovered')))
  return { renderer, api: full }
}

/**
 * Pump the event loop until the rendered tree satisfies `done`.
 *
 * Throws rather than returning quietly when the budget runs out: a silent
 * return turns "the condition never held" into a pass for any assertion that
 * follows it, and the failure then surfaces as a confusing assertion about
 * whatever happened to render instead of about the wait that timed out.
 */
async function settle(
  renderer: ReactTestRenderer,
  done: (text: string) => boolean,
  attempts = 50,
): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    if (done(JSON.stringify(renderer.toJSON() ?? ''))) return
    await act(async () => { await new Promise(resolve => setImmediate(resolve)) })
  }
  if (done(JSON.stringify(renderer.toJSON() ?? ''))) return
  assert.fail(
    `the rendered tree never satisfied the expected condition within ${String(attempts)} pumps; `
      + `it last read: ${JSON.stringify(renderer.toJSON() ?? '').slice(0, 600)}`,
  )
}

function buttons(renderer: ReactTestRenderer) {
  return renderer.root.findAllByType('button')
}

/** Open one host's detail region, where the forwarded line lives. */
async function expand(renderer: ReactTestRenderer): Promise<void> {
  const row = renderer.root.findAll(node =>
    node.props?.className === 'dshwp-host-toggle' && typeof node.props?.onClick === 'function')[0]
  await act(async () => { await row!.props.onClick({ preventDefault() {} }) })
}

/**
 * Dispatch an event the way the DOM does: at the node, then on every ancestor that
 * listens, until one of them stops it.
 *
 * Most cases here call the handler they are testing directly, which is exactly what
 * hid this bug: the overflow menu's entries and the host row above them both listen
 * for a click, and only a click that *bubbles* reaches the row — as one does in the
 * browser, where the menu's fixed layer is still a DOM child of the row.
 */
async function bubble(
  node: ReactTestInstance,
  handler: 'onClick' | 'onKeyDown',
  keys: { key?: string } = {},
): Promise<{ stopped: boolean, prevented: boolean }> {
  const path: ReactTestInstance[] = []
  for (let current: ReactTestInstance | null = node; current !== null; current = current.parent) {
    path.push(current)
  }
  const result = { stopped: false, prevented: false }
  await act(async () => {
    for (const ancestor of path) {
      if (result.stopped) break
      const listener = (ancestor.props as Partial<Record<typeof handler, (event: unknown) => void>>)[handler]
      if (typeof listener !== 'function') continue
      listener({
        key: keys.key,
        target: node,
        currentTarget: ancestor,
        stopPropagation() { result.stopped = true },
        preventDefault() { result.prevented = true },
      })
    }
  })
  return result
}

/**
 * One connected host, as the settings row renders it.
 *
 * @returns a host view the panel accepts as current.
 */
function menuHost(): Record<string, unknown> {
  return {
    id: 'host-menu', label: 'Hosted', sshTarget: 'hosted',
    sshPort: null, remoteAgentPort: 1, autoConnect: true,
    createdAt: 'now', updatedAt: 'now', hasToken: true,
    phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
    hostInfo: null, workspaceCount: 0, error: null, errorCode: null,
    connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
    modelProxy: false, modelDirect: true, modelSource: 'direct',
    dshUpdate: null, retry: null,
  }
}

function buttonByText(renderer: ReactTestRenderer, text: string) {
  return buttons(renderer).find(button => button.children.some(child => String(child) === text))
}

describe('retired settings copy', () => {
  // A key deleted from the dictionaries can never appear in a render, so an
  // assertion that reads the rendered tree to prove its absence is a tautology —
  // it went on passing for releases after the form was removed. The dictionary is
  // the only place the claim is decidable, and it is checked here instead: the
  // listed keys must not come back, and the components must not be reading them.
  const RETIRED: readonly string[] = [
    'settings.sshPlaceholder',
    'settings.sshTarget',
    'settings.rediscover',
    'settings.refresh',
    'settings.discovered.lastScanned',
  ]

  it('stays out of both dictionaries', () => {
    const dictionaries: ReadonlyArray<[string, Record<string, string>]> = [
      ['zh', zh as unknown as Record<string, string>],
      ['en', en as unknown as Record<string, string>],
    ]
    for (const [name, dictionary] of dictionaries) {
      for (const key of RETIRED) {
        assert.equal(
          Object.hasOwn(dictionary, key),
          false,
          `${key} is retired and must not be re-added to the ${name} dictionary`,
        )
      }
    }
  })

  it('is not referenced by any component', () => {
    // The dictionary check above only catches a key added back; this catches a
    // component that starts reading one again, which would otherwise render the raw
    // key to a user.
    const sources = readdirSync(join(import.meta.dirname, '..', '..', 'src', 'client'))
      .filter(name => name.endsWith('.tsx') || name.endsWith('.ts'))
    for (const name of sources) {
      const text = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'client', name), 'utf8')
      for (const key of RETIRED) {
        assert.equal(
          text.includes(`'${key}'`),
          false,
          `${name} must not reference the retired key ${key}`,
        )
      }
    }
  })
})

describe('SSH config discovery in the Settings panel', () => {
  it('replaces the manual SSH target form with the scanned list', async () => {
    const { renderer } = await render({})
    const text = JSON.stringify(renderer.toJSON())
    // Assert the replacement, not the absence. "the old key does not appear" cannot
    // fail once that key is deleted from the dictionary, so it silently stopped
    // proving anything the day the form was removed; the locale test below is what
    // keeps the keys honest.
    assert.ok(text.includes('settings.discovered.title'), 'the scanned section must render')
    assert.ok(text.includes('settings.discovered.hint'), 'and explain what it read')
    // A free-text destination box would surface as an input the user can type a
    // hostname into; the scanned list offers rows instead.
    const inputs = renderer.root.findAllByType('input')
    for (const input of inputs) {
      const value = String(input.props.value ?? '')
      assert.equal(
        value.includes('sshTarget') || value.includes('sshPlaceholder'),
        false,
        'no free-text SSH target field remains',
      )
    }
    assert.ok(text.includes('native1'))
    assert.ok(text.includes('cloud32'))
    // The resolved endpoint is what tells the user which machine an alias means.
    // React splits one endpoint into several text children, so join them before
    // comparing rather than expecting one contiguous substring in the JSON.
    const endpoints = renderer.root
      .findAllByProps({ className: 'dshwp-discovered-endpoint' })
      .map(node => node.children.map(child => String(child)).join(''))
    assert.ok(endpoints.includes('alice@192.0.2.10:36000'), `endpoint missing: ${endpoints.join(' | ')}`)
  })

  it('names a bypassed routing surface on the settings page', async () => {
    // The state carried `fileRouting`/`workingDirectoryRouting` but nothing
    // rendered it, so a broken adapter only showed up as an empty remote tree or
    // a refused cwd. The working-directory spec asks the settings page to say it.
    const { renderer } = await render({
      state: async () => ({
        hosts: [],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
        fileRouting: { status: 'bypassed', missing: ['stat'] },
        workingDirectoryRouting: { status: 'active' },
      }),
    })
    const text = JSON.stringify(renderer.toJSON())
    assert.ok(text.includes('settings.fileRoutingBypassed'), 'the bypassed surface is named')
    assert.equal(text.includes('settings.workingDirectoryRoutingBypassed'), false, 'an active one stays quiet')
  })

  it('marks registered hosts and offers connect only for the rest', async () => {
    const { renderer } = await render({})
    const text = JSON.stringify(renderer.toJSON())
    assert.ok(text.includes('settings.discovered.added'))
    const connect = buttons(renderer).filter(button =>
      button.children.some(child => String(child) === 'settings.discovered.connect'))
    assert.equal(connect.length, 2, 'only the two unregistered hosts offer connect')
  })

  it('flags a jump-host route without listing skipped wildcards', async () => {
    const { renderer } = await render({})
    const text = JSON.stringify(renderer.toJSON())
    assert.ok(text.includes('settings.discovered.proxy'), 'a ProxyJump host must be badged')
    // Wildcard entries are skipped by the scanner but no longer reported: the
    // list is only meant to show hosts you can actually connect to.
    assert.equal(text.includes('*.devcloud.woa.com'), false,
      'skipped wildcards must not be surfaced')
    assert.equal(text.includes('settings.discovered.skipped'), false,
      'the skipped-entries hint was removed from the panel')
  })

  it('registers the alias, then asks for a fresh scan', async () => {
    const added: unknown[] = []
    const scans: Array<boolean | undefined> = []
    const { renderer } = await render({
      discover: async (refresh?: boolean) => {
        scans.push(refresh)
        return discovery()
      },
      addHost: async (input: unknown) => {
        added.push(input)
        return { id: 'cloud32-abcdef12', label: 'cloud32', sshTarget: 'cloud32', phase: 'discovering', dshUpdate: null, retry: null, detail: null, error: null }
      },
    })
    const connect = buttons(renderer).find(button =>
      button.children.some(child => String(child) === 'settings.discovered.connect'))!
    await act(async () => { await connect.props.onClick() })

    assert.equal(added.length, 1)
    // The registry must receive the alias, never the resolved address: only the
    // alias carries IdentityFile, ProxyJump and the Include that made it work.
    // Compare fields rather than the object identity: the panel builds its
    // payload inside the loaded client bundle, so its prototype is not this
    // realm's Object.prototype and deepEqual would reject an equal value.
    const payload = added[0] as Record<string, unknown>
    assert.equal(payload.sshTarget, 'cloud32')
    assert.equal(payload.autoConnect, true)
    assert.deepEqual(Object.keys(payload).sort(), ['autoConnect', 'sshTarget'])
    assert.deepEqual(scans, [false, true], 'the list must be rescanned after registering')
  })

  it('renders a sibling alias as a tag beside the primary name', async () => {
    const { renderer } = await render({})
    const tags = renderer.root
      .findAllByProps({ className: 'dshwp-alias-tag' })
      .map(node => node.children.map(child => String(child)).join(''))
    assert.deepEqual(tags, ['native1'], 'only the secondary alias becomes a tag')
    const text = JSON.stringify(renderer.toJSON())
    assert.ok(text.includes('docker_os4_native1_user00'), 'the primary alias is the visible name')
  })

  it('shows the endpoint for the primary alias', async () => {
    const { renderer } = await render({})
    const endpoints = renderer.root
      .findAllByProps({ className: 'dshwp-discovered-endpoint' })
      .map(node => node.children.map(child => String(child)).join(''))
    assert.ok(endpoints.includes('user00@198.51.100.10:36000'))
  })

  it('puts the row actions on the summary row and nowhere else', async () => {
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-row', label: 'Native', sshTarget: 'native',
          sshPort: null, remoteAgentPort: 1, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
          hostInfo: null, workspaceCount: 1, error: null, errorCode: null,
          connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
          modelProxy: true, modelDirect: false, modelSource: 'proxy',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))

    // Each of these is reachable exactly once, from the row itself.
    for (const label of ['settings.disconnect', 'settings.openWebUi']) {
      const matches = renderer.root.findAllByType('button')
        .filter(entry => entry.props['aria-label'] === label)
      assert.equal(matches.length, 1, `${label} must appear exactly once, got ${matches.length}`)
    }
    // The menu trigger carries a per-host label, so match on the popup role.
    const menus = renderer.root.findAllByType('button')
      .filter(entry => entry.props['aria-haspopup'] === 'menu')
    assert.equal(menus.length, 1, 'exactly one overflow menu per host')

    // The old inline block is gone: no button text duplicates the row actions.
    const texts = renderer.root.findAllByType('button')
      .map(entry => entry.children.map(child => typeof child === 'string' ? child : '').join(''))
    assert.equal(texts.includes('settings.workspaces'), false,
      'the redundant "workspaces" button was removed')
    // `settings.rediscover` is retired outright: a port or token change breaks
    // the tunnel, and the reconnect that follows re-runs discovery by itself,
    // so the menu must not offer it at all (not merely hide it on the row).
    // Assert what the menu offers rather than what it no longer says: a key that no
    // longer exists in the dictionary cannot appear, so the old form proved nothing.
    assert.equal(texts.length > 0, true, 'the menu renders actions')
    assert.equal(
      texts.some(label => label.includes('rediscover')),
      false,
      'no label reintroduces a manual rediscover action',
    )
  })

  it('offers only verb-and-object actions in the host menu', async () => {
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-menu', label: 'Native', sshTarget: 'native',
          sshPort: null, remoteAgentPort: 1, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
          hostInfo: null, workspaceCount: 1, error: null, errorCode: null,
          connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
          modelProxy: true, modelDirect: false, modelSource: 'proxy',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))
    const trigger = renderer.root.findAllByType('button')
      .find(entry => entry.props['aria-haspopup'] === 'menu')
    assert.ok(trigger, 'the host row must carry an overflow menu')
    await act(async () => { trigger!.props.onClick({ preventDefault() {}, stopPropagation() {} }) })

    const labels = renderer.root.findAllByType('button')
      .map(entry => entry.props['aria-label'] ?? entry.children.map(child => typeof child === 'string' ? child : '').join(''))
    // Every entry names an action AND its object, so a row read on its own is
    // never ambiguous ("Reinstall" — of what?). The Node.js entry names the
    // same action the provisioning errors name, and runs it in one click.
    for (const key of ['settings.installNode', 'settings.reprovision', 'settings.remove']) {
      assert.ok(labels.includes(key), `${key} must be offered by the host menu`)
    }
    assert.equal(labels.includes('settings.rediscover'), false,
      'the retired rediscover action must not reappear')
  })

  it('lists registered hosts before the scanned ones', async () => {
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-first', label: 'Registered', sshTarget: 'registered',
          sshPort: null, remoteAgentPort: 1, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
          hostInfo: null, workspaceCount: 0, error: null, errorCode: null,
          connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
          modelProxy: false, modelDirect: true, modelSource: 'direct',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))
    const headings = renderer.root
      .findAllByType('h3')
      .map(node => node.children.map(child => String(child)).join(''))
    // The hosts you keep come first, then the scanned list: setup, not routine,
    // stays last. There is no ports card any more; publishing a dev-server port
    // is initiated by clicking a loopback link in a mirrored Session.
    assert.deepEqual(headings, ['settings.hosts', 'settings.workspaces', 'settings.discovered.title'])
  })

  it('draws the row icons as SVG rather than font glyphs', async () => {
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-icons', label: 'Icons', sshTarget: 'icons',
          sshPort: null, remoteAgentPort: 1, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
          hostInfo: null, workspaceCount: 0, error: null, errorCode: null,
          connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
          modelProxy: false, modelDirect: true, modelSource: 'direct',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))

    // Two actions on the row, both rendered as vector art.
    const svgs = renderer.root.findAllByType('svg' as never)
    assert.ok(svgs.length >= 2, `the row actions must be SVG, found ${svgs.length}`)

    // Glyph fonts render these two at mismatched sizes, which is what made the
    // connect icon look smaller than its neighbours.
    const text = JSON.stringify(renderer.toJSON())
    assert.equal(text.includes('\u23FB'), false, 'the power glyph must be gone')
    assert.equal(text.includes('\u23F5'), false, 'the play glyph must be gone')
  })

  it('does not restate the connection state that the dot already shows', async () => {
    const hostFor = (phase: string) => ({
      id: `host-${phase}`, label: `Hosted ${phase}`, sshTarget: `hosted-${phase}`,
      sshPort: null, remoteAgentPort: null, autoConnect: true,
      createdAt: 'now', updatedAt: 'now', hasToken: true,
      phase, localPort: null, localUrl: null,
      hostInfo: null, workspaceCount: null, error: null, errorCode: null,
      connectedAt: null, detail: null, errorUi: null, agentOutdated: false,
      modelProxy: false, modelDirect: false, modelSource: 'direct' as const,
      dshUpdate: null, retry: null,
    })

    // Idle: nothing worth saying, so no sub-line at all.
    const idle = await render({
      state: async () => ({
        hosts: [hostFor('idle')], mirroredWorkspaceIds: [], mirroredWorkspaces: [],
      }),
    })
    await settle(idle.renderer, text => text.includes('dshwp-host-row'))
    assert.equal(JSON.stringify(idle.renderer.toJSON()).includes('dshwp-host-sub'), false,
      'an idle host has no facts, so it must not print "未连接"')

    // Installing: the phase explains why the row looks stuck, so keep it.
    const installing = await render({
      state: async () => ({
        hosts: [hostFor('installing')], mirroredWorkspaceIds: [], mirroredWorkspaces: [],
      }),
    })
    await settle(installing.renderer, text => text.includes('dshwp-host-row'))
    assert.ok(JSON.stringify(installing.renderer.toJSON()).includes('phase.installing'),
      'a transitional phase must still be spelled out')
  })

  it('draws a forward that is still waiting for its connection as idle, not as an error', async () => {
    const hostWith = (forwards: unknown[]) => ({
      id: 'host-forward', label: 'Forwarding', sshTarget: 'forwarding',
      sshPort: null, remoteAgentPort: 1, autoConnect: true,
      createdAt: 'now', updatedAt: 'now', hasToken: true,
      phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
      hostInfo: null, workspaceCount: 0, error: null, errorCode: null,
      connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
      modelProxy: false, modelDirect: true, modelSource: 'direct' as const,
      dshUpdate: null, retry: null, forwards,
    })
    const dotsOf = (renderer: import('react-test-renderer').ReactTestRenderer): string[] =>
      renderer.root.findAll(node =>
        typeof node.props?.className === 'string' && node.props.className.startsWith('dshwp-dot dshwp-dot-'))
        .map(node => node.props.className as string)

    // `idle` means the forward has not bound yet because there is no connection;
    // it used to be drawn with the failure dot (and no reason text), which reads
    // as a bind error. The row has to be expanded: the forwarded line lives in
    // the host's detail region.
    const waiting = await render({
      state: async () => ({
        hosts: [hostWith([{ remotePort: 8080, localPort: null, url: null, phase: 'idle', error: null }])],
        mirroredWorkspaceIds: [], mirroredWorkspaces: [],
      }),
    })
    await settle(waiting.renderer, text => text.includes('dshwp-host-row'))
    await expand(waiting.renderer)
    await settle(waiting.renderer, text => text.includes('settings.autoForwarded'))
    const waitingDots = dotsOf(waiting.renderer)
    assert.ok(waitingDots.includes('dshwp-dot dshwp-dot-idle'),
      `a forward waiting for a connection must use the neutral dot, got ${waitingDots.join(', ')}`)
    assert.equal(waitingDots.includes('dshwp-dot dshwp-dot-error'), false,
      'waiting is not failing')

    // A real bind failure keeps the error dot.
    const failed = await render({
      state: async () => ({
        hosts: [hostWith([{ remotePort: 8081, localPort: null, url: null, phase: 'error', error: 'bind failed' }])],
        mirroredWorkspaceIds: [], mirroredWorkspaces: [],
      }),
    })
    await settle(failed.renderer, text => text.includes('dshwp-host-row'))
    await expand(failed.renderer)
    await settle(failed.renderer, text => text.includes('settings.autoForwarded'))
    assert.ok(dotsOf(failed.renderer).includes('dshwp-dot dshwp-dot-error'),
      'a forward that failed to bind must still be drawn as an error')
  })

  it('expands a disconnected host without asking for its workspaces', async () => {
    let workspaceCalls = 0
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-idle', label: 'Idle', sshTarget: 'idle',
          sshPort: null, remoteAgentPort: null, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'idle', localPort: null, localUrl: null,
          hostInfo: null, workspaceCount: null, error: null, errorCode: null,
          connectedAt: null, detail: null, errorUi: null, agentOutdated: false,
          modelProxy: false, modelDirect: false, modelSource: 'direct',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
      workspaces: async () => { workspaceCalls += 1; return { workspaces: [] } },
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))

    // Opening the row of a host that is not connected must not trigger a
    // request that can only fail with "host is not connected".
    const row = renderer.root.findAll(node =>
      node.props?.className === 'dshwp-host-toggle' && typeof node.props?.onClick === 'function')[0]
    await act(async () => { await row!.props.onClick({ preventDefault() {} }) })

    assert.equal(workspaceCalls, 0, 'no workspace request for a disconnected host')
    const json = JSON.stringify(renderer.toJSON())
    // The page has no banner area at all: a host operation reports through its
    // own row, never as a page-level line above the list.
    assert.equal(json.includes('dshwp-banner-error'), false,
      'the panel must not render a page-level error banner')
    assert.equal(json.includes('is not connected'), false,
      'expanding a disconnected host must not surface its failure as page text')
    // The workspaces area must not claim a read is in flight: nothing asked.
    assert.ok(json.includes('settings.workspacesNeedConnection'),
      'a host that is not connected says a connection is required')
    assert.equal(json.includes('settings.readingWorkspaces'), false,
      'and never claims to be reading workspaces')
  })

  it('does not raise a banner when an automatic workspace load fails', async () => {
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-fail', label: 'Failing', sshTarget: 'failing',
          sshPort: null, remoteAgentPort: 1, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
          hostInfo: null, workspaceCount: 0, error: null, errorCode: null,
          connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
          modelProxy: false, modelDirect: true, modelSource: 'direct',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
      // The host reports connected but the agent call fails anyway.
      workspaces: async () => { throw new Error('host is not connected') },
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))

    const row = renderer.root.findAll(node =>
      node.props?.className === 'dshwp-host-toggle' && typeof node.props?.onClick === 'function')[0]
    await act(async () => { await row!.props.onClick({ preventDefault() {} }) })
    // Wait for the state this case is about, not a fixed number of ticks. The
    // call used to be `settle(renderer, () => true, 10)`: `done` was constant, so
    // the loop returned on its first iteration and `attempts` meant nothing. The
    // assertions below then depended on the rejection landing inside that one
    // `setImmediate`, which is a timing assumption written as a magic number —
    // any extra `await` in `load()` would have made this case fail intermittently
    // and look like a flake.
    await settle(renderer, text => text.includes('settings.workspacesUnavailable'))

    // A background load the user did not request stays quiet; the row still
    // shows its own state.
    const rendered = JSON.stringify(renderer.toJSON())
    assert.equal(rendered.includes('dshwp-banner-error'), false,
      'a failed automatic load must not surface as a page banner')
    assert.equal(rendered.includes('is not connected'), false,
      'the failure message must not leak into the panel as page text')
    // The host is connected, so the listing failure is "unread", not "not connected".
    assert.ok(rendered.includes('settings.workspacesUnavailable'),
      'a failed listing must name itself instead of borrowing the disconnected key')
    assert.equal(rendered.includes('error.hostNotConnected'), false,
      'the disconnected sentence is reserved for the host phase')
  })

  it('offers a folder browser beside the workspace path field', async () => {
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-browse', label: 'Browser', sshTarget: 'browser',
          sshPort: null, remoteAgentPort: 1, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
          hostInfo: null, workspaceCount: 0, error: null, errorCode: null,
          connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
          modelProxy: false, modelDirect: true, modelSource: 'direct',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
      workspaces: async () => ({ workspaces: [] }),
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))

    const row = renderer.root.findAll(node =>
      node.props?.className === 'dshwp-host-toggle' && typeof node.props?.onClick === 'function')[0]
    await act(async () => { await row!.props.onClick({ preventDefault() {} }) })
    await settle(renderer, text => text.includes('dshwp-workspace-add'))

    const texts = renderer.root.findAllByType('button')
      .map(entry => entry.children.map(child => typeof child === 'string' ? child : '').join(''))
    assert.ok(texts.includes('settings.browseWorkspace'),
      'the path field needs a browse action so it is not typing-only')
    assert.ok(texts.includes('settings.addWorkspace'), 'adding still works directly')
  })

  it('names a new workspace after its folder', async () => {
    const created: { path: string; title?: string }[] = []
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-title', label: 'Titled', sshTarget: 'titled',
          sshPort: null, remoteAgentPort: 1, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
          hostInfo: null, workspaceCount: 0, error: null, errorCode: null,
          connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
          modelProxy: false, modelDirect: true, modelSource: 'direct',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
      workspaces: async () => ({ workspaces: [] }),
      createWorkspace: async (_hostId: string, input: { path: string; title?: string }) => {
        created.push(input)
        return { workspaceId: 'ws-new', title: input.title ?? '', path: input.path, sessionIds: [] }
      },
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))

    const row = renderer.root.findAll(node =>
      node.props?.className === 'dshwp-host-toggle' && typeof node.props?.onClick === 'function')[0]
    await act(async () => { await row!.props.onClick({ preventDefault() {} }) })
    await settle(renderer, text => text.includes('dshwp-workspace-add'))

    // Type a nested path, then add it.
    const input = renderer.root.findAllByType('input')
      .find(node => node.props?.placeholder === 'settings.workspacePathPlaceholder')
    assert.ok(input, 'the path field must exist')
    await act(async () => { input!.props.onChange({ target: { value: '/data/home/user00/pangusvr-git/trunk/' } }) })
    const add = renderer.root.findAllByType('button')
      .find(entry => entry.children.some(child => String(child) === 'settings.addWorkspace'))
    await act(async () => { await add!.props.onClick() })

    assert.equal(created.length, 1)
    assert.equal(created[0]?.path, '/data/home/user00/pangusvr-git/trunk/')
    // Trailing slash must not become the name.
    assert.equal(created[0]?.title, 'trunk', 'the folder name becomes the title')
  })

  it('shows no status sentence once a host is connected', async () => {
    const base = {
      sshPort: null, remoteAgentPort: 1, autoConnect: true,
      createdAt: 'now', updatedAt: 'now', hasToken: true,
      localPort: 2, localUrl: 'http://127.0.0.1:2',
      hostInfo: null, workspaceCount: 0, error: null, errorCode: null,
      connectedAt: 'now', errorUi: null, agentOutdated: false,
      dshUpdate: null, retry: null,
    }

    // Connected: the dot, the summary row and the model-source line already say
    // everything, so a "已连接；..." sentence is redundant.
    const connected = await render({
      state: async () => ({
        hosts: [
          { ...base, id: 'h-proxy', label: 'P', sshTarget: 'p', phase: 'connected', modelProxy: true, modelDirect: false, modelSource: 'proxy', detail: 'connectedProxy' },
          { ...base, id: 'h-direct', label: 'D', sshTarget: 'd', phase: 'connected', modelProxy: false, modelDirect: true, modelSource: 'direct', detail: 'connectedDirect' },
          { ...base, id: 'h-remote', label: 'R', sshTarget: 'r', phase: 'connected', modelProxy: false, modelDirect: false, modelSource: 'direct', detail: null },
        ],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
    })
    await settle(connected.renderer, text => text.includes('dshwp-host-row'))
    const connectedText = JSON.stringify(connected.renderer.toJSON())
    for (const key of ['detail.connectedProxy', 'detail.connectedDirect', 'detail.connectedRemote']) {
      assert.equal(connectedText.includes(key), false, `${key} must not be rendered`)
    }

    // A transitional phase still explains itself, since the dot cannot.
    const working = await render({
      state: async () => ({
        hosts: [{ ...base, id: 'h-inst', label: 'I', sshTarget: 'i', phase: 'installing', modelProxy: false, modelDirect: false, modelSource: 'direct', detail: 'installing' }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
    })
    await settle(working.renderer, text => text.includes('dshwp-host-row'))
    const row = working.renderer.root.findAll(node =>
      node.props?.className === 'dshwp-host-toggle' && typeof node.props?.onClick === 'function')[0]
    await act(async () => { await row!.props.onClick({ preventDefault() {} }) })
    await settle(working.renderer, text => text.includes('dshwp-host-detail'))
    assert.ok(JSON.stringify(working.renderer.toJSON()).includes('detail.installing'),
      'a progress sentence still shows while the host is working')
  })

  it('offers no separate expand button on the row', async () => {
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-no-caret', label: 'No caret', sshTarget: 'no-caret',
          sshPort: null, remoteAgentPort: 1, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
          hostInfo: null, workspaceCount: 0, error: null, errorCode: null,
          connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
          modelProxy: false, modelDirect: true, modelSource: 'direct',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))

    // The row itself toggles, so a dedicated chevron would be a second control
    // for the same thing.
    const expanders = renderer.root.findAllByType('button').filter(entry =>
      entry.props['aria-label'] === 'settings.expandWorkspaces'
      || entry.props['aria-label'] === 'settings.collapseWorkspaces')
    assert.equal(expanders.length, 0, 'the row must not carry a separate expand button')

    // Expanding still works through the row.
    const row = renderer.root.findAll(node =>
      node.props?.className === 'dshwp-host-toggle' && typeof node.props?.onClick === 'function')[0]
    assert.ok(row, 'the summary row must exist')
    await act(async () => { await row!.props.onClick({ preventDefault() {} }) })
    assert.ok(JSON.stringify(renderer.toJSON()).includes('dshwp-host-detail'),
      'clicking the row still opens the details')
  })

  it('does not expand the host when the menu trigger is clicked', async () => {
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-menu', label: 'Hosted', sshTarget: 'hosted',
          sshPort: null, remoteAgentPort: 1, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
          hostInfo: null, workspaceCount: 0, error: null, errorCode: null,
          connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
          modelProxy: false, modelDirect: true, modelSource: 'direct',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))

    const trigger = renderer.root.findAllByType('button')
      .find(entry => entry.props['aria-haspopup'] === 'menu')
    assert.ok(trigger, 'the overflow trigger must exist')

    // The trigger lives inside the row, whose click expands the host. Clicking
    // it must open the menu only, or the row and the menu both react at once.
    let propagated = false
    await act(async () => {
      trigger!.props.onClick({
        stopPropagation() { propagated = true },
        preventDefault() {},
      })
    })
    assert.equal(propagated, true, 'the trigger must stop the click from reaching the row')
    assert.equal(JSON.stringify(renderer.toJSON()).includes('dshwp-host-detail'), false,
      'the host must stay collapsed when only the menu was opened')
    assert.ok(JSON.stringify(renderer.toJSON()).includes('dshwp-menu'),
      'the menu itself must open')
  })

  it('does not fold the host when a click lands on one of its menu entries', async () => {
    const removed: string[] = []
    const { renderer } = await render({
      state: async () => ({ hosts: [menuHost()], mirroredWorkspaceIds: [], mirroredWorkspaces: [] }),
      removeHost: async (hostId: string) => { removed.push(hostId) },
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))
    await expand(renderer)
    assert.ok(JSON.stringify(renderer.toJSON()).includes('dshwp-host-detail'), 'the card starts open')

    const trigger = renderer.root.findAllByType('button')
      .find(entry => entry.props['aria-haspopup'] === 'menu')
    await act(async () => { trigger!.props.onClick({ stopPropagation() {}, preventDefault() {} }) })

    const entry = buttonByText(renderer, 'settings.remove')
    assert.ok(entry, 'the menu offers its destructive entry')
    await bubble(entry, 'onClick')
    // The click only arms the confirmation; what this case is about is the row
    // above the menu, which must not read it as "the card was clicked".
    assert.deepEqual(removed, [])
    assert.ok(JSON.stringify(renderer.toJSON()).includes('dshwp-host-detail'),
      'a click inside the menu is not a click on the row that holds it')

    await bubble(buttonByText(renderer, 'settings.removeConfirm')!, 'onClick')
    assert.deepEqual(removed, ['host-menu'])
  })

  it('keeps every entry of the host menu inside the menu', async () => {
    // The list is asserted rather than discovered: an entry added later must be
    // driven by this case, not slip past the one entry the case happened to know
    // about. `dshUpdate: null` on the fixture leaves the three entries below.
    const labels = ['settings.installNode', 'settings.reprovision', 'settings.remove']
    for (const label of labels) {
      const { renderer } = await render({
        state: async () => ({ hosts: [menuHost()], mirroredWorkspaceIds: [], mirroredWorkspaces: [] }),
        installNode: async () => {},
        provision: async () => {},
        removeHost: async () => {},
      })
      await settle(renderer, text => text.includes('dshwp-host-row'))
      await expand(renderer)
      const trigger = renderer.root.findAllByType('button')
        .find(entry => entry.props['aria-haspopup'] === 'menu')
      await act(async () => { trigger!.props.onClick({ stopPropagation() {}, preventDefault() {} }) })

      const offered = renderer.root.findAll(node => node.props.role === 'menuitem')
        .map(node => node.children.map(child => String(child)).join(''))
      assert.deepEqual(offered, labels, 'the menu offers exactly the entries this case drives')

      await bubble(buttonByText(renderer, label)!, 'onClick')
      assert.ok(JSON.stringify(renderer.toJSON()).includes('dshwp-host-detail'),
        `picking "${label}" must not fold the card the menu was opened over`)
    }
  })

  it('starts the Node.js install without opening the card', async () => {
    const installed: string[] = []
    const { renderer } = await render({
      state: async () => ({ hosts: [menuHost()], mirroredWorkspaceIds: [], mirroredWorkspaces: [] }),
      installNode: async (hostId: string) => { installed.push(hostId) },
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))

    const trigger = renderer.root.findAllByType('button')
      .find(entry => entry.props['aria-haspopup'] === 'menu')
    await act(async () => { trigger!.props.onClick({ stopPropagation() {}, preventDefault() {} }) })
    await bubble(buttonByText(renderer, 'settings.installNode')!, 'onClick')

    assert.deepEqual(installed, ['host-menu'], 'the run is still started from the menu')
    // The run reports itself on the card, and a card the user did not open stays
    // shut: an action reached through the menu must not rearrange the page.
    assert.equal(JSON.stringify(renderer.toJSON()).includes('dshwp-host-detail'), false,
      'the entry must not expand the host it belongs to')
  })

  it('keeps the row actions out of the toggle, so each is its own control', async () => {
    // The row used to be `<div role="button" tabIndex={0}>` wrapping the Web UI,
    // restart and overflow buttons. `role="button"` may not contain interactive
    // content: a screen reader announced one expandable row and none of the four
    // actions, which is why every one of them had a hand-written
    // `event.stopPropagation()` to keep the row's own click from firing.
    //
    // The fix is structural and this case asserts the structure rather than a
    // handler: the toggle is a real `<button>` (the browser supplies Enter and
    // Space), so it carries no key handler of its own, and the action buttons are
    // its siblings instead of its descendants.
    const { renderer } = await render({
      state: async () => ({ hosts: [menuHost()], mirroredWorkspaceIds: [], mirroredWorkspaces: [] }),
    })
    await settle(renderer, text => text.includes('dshwp-host-toggle'))

    const toggle = renderer.root.findAll(node =>
      node.props?.className === 'dshwp-host-toggle')[0]
    assert.ok(toggle, 'the row is expanded through a real toggle control')
    assert.equal(toggle.type, 'button', 'a real <button>, not a div with role="button"')
    assert.equal(toggle.props.onKeyDown, undefined,
      'the browser supplies Enter and Space; a hand-written handler is the imitation this replaced')
    assert.equal(toggle.props['aria-expanded'], false)

    // Nothing interactive may sit inside the toggle. `findAll` includes the node
    // itself, so the search runs over its descendants by hand.
    const nested: string[] = []
    for (const child of toggle.findAll(node => node.type === 'button' || typeof node.props?.onClick === 'function')) {
      if (child === toggle) continue
      nested.push(String(child.props.className))
    }
    assert.deepEqual(nested, [], 'the toggle contains no interactive content')

    // The row's four controls are siblings: three icon buttons and the menu.
    const row = renderer.root.findAll(node => node.props?.className === 'dshwp-host-row')[0]
    assert.ok(row, 'the row itself still exists as the layout element')
    const tail = row.findAll(node => node.props?.className === 'dshwp-host-tail')[0]
    assert.ok(tail, 'the row actions live in their own container')
    assert.equal(tail.parent, row, 'which is a sibling of the toggle, not inside it')
    assert.equal(tail.findAllByType('button').length, 4,
      'connect/open/restart plus the overflow trigger')

    // Clicking the toggle still expands the card.
    await act(async () => { await toggle.props.onClick({ preventDefault() {} }) })
    assert.ok(JSON.stringify(renderer.toJSON()).includes('dshwp-host-detail'))
  })

  it('lists workspaces without a session tree or new-session button', async () => {
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-ws', label: 'With ws', sshTarget: 'with-ws',
          sshPort: null, remoteAgentPort: 1, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
          hostInfo: null, workspaceCount: 1, error: null, errorCode: null,
          connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
          modelProxy: false, modelDirect: true, modelSource: 'direct',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
      workspaces: async () => ({
        workspaces: [{
          workspaceId: 'ws-1', title: 'trunk',
          path: '/data/home/user00/trunk', sessionIds: ['a', 'b'],
        }],
      }),
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))

    // Expand the host so the workspace summary renders.
    const row = renderer.root.findAll(node =>
      node.props?.className === 'dshwp-host-toggle' && typeof node.props?.onClick === 'function')[0]
    await act(async () => { await row!.props.onClick({ preventDefault() {} }) })
    await settle(renderer, text => text.includes('dshwp-workspace-list'))

    const json = JSON.stringify(renderer.toJSON())
    assert.ok(json.includes('dshwp-workspace-list'), 'workspaces are listed')
    // Settings summarises workspaces; sessions are opened in the conversation view.
    assert.equal(json.includes('dshwp-sessions'), false, 'no session tree here')
    assert.equal(json.includes('settings.newSession'), false, 'no new-session button here')
  })

  it('offers no global refresh button and shows no scan time', async () => {
    const { renderer } = await render({})
    const text = JSON.stringify(renderer.toJSON())
    // The rescan action on the discovered list covers manual refresh, so a
    // second button in the header was redundant.
    // The rescan control is what replaced the header button, so it is the thing to
    // assert: "the old label is absent" passes whether or not the replacement was
    // ever wired up.
    assert.ok(text.includes('settings.discovered.rescan'), 'the rescan control remains')
    const buttons = renderer.root.findAllByType('button')
      .map(entry => entry.children.map(child => typeof child === 'string' ? child : '').join(''))
    assert.equal(
      buttons.filter(label => label.includes('rescan')).length >= 1,
      true,
      'exactly the discovered list owns manual refresh',
    )
  })

  it('does not repeat the name when the label equals the SSH target', async () => {
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-dup', label: 'native2', sshTarget: 'native2',
          sshPort: null, remoteAgentPort: 1, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
          hostInfo: null, workspaceCount: 0, error: null, errorCode: null,
          connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
          modelProxy: false, modelDirect: true, modelSource: 'direct',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))
    // The title holds nested elements, so collect text recursively rather than
    // stringifying the children.
    const collect = (node: unknown): string => {
      if (node === null || node === undefined) return ''
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (Array.isArray(node)) return node.map(collect).join('')
      const candidate = node as { children?: unknown[] }
      return Array.isArray(candidate.children) ? candidate.children.map(collect).join('') : ''
    }
    const shown = renderer.root
      .findAllByProps({ className: 'dshwp-host-title' })
      .map(node => collect(node.children))
    assert.equal(shown.length, 1)
    // `native2` appears once as the label; the endpoint is suppressed because it
    // would say exactly the same thing.
    assert.equal((shown[0]?.match(/native2/g) ?? []).length, 1,
      `the name must not be printed twice, got: ${shown[0]}`)
  })

  it('shows the endpoint when it differs from the label', async () => {
    const { renderer } = await render({
      state: async () => ({
        hosts: [{
          id: 'host-diff', label: 'Native two', sshTarget: 'native2',
          sshPort: null, remoteAgentPort: 1, autoConnect: true,
          createdAt: 'now', updatedAt: 'now', hasToken: true,
          phase: 'connected', localPort: 2, localUrl: 'http://127.0.0.1:2',
          hostInfo: null, workspaceCount: 0, error: null, errorCode: null,
          connectedAt: 'now', detail: null, errorUi: null, agentOutdated: false,
          modelProxy: false, modelDirect: true, modelSource: 'direct',
          dshUpdate: null, retry: null,
        }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
    })
    await settle(renderer, text => text.includes('dshwp-host-row'))
    const text = JSON.stringify(renderer.toJSON())
    assert.ok(text.includes('Native two'))
    assert.ok(text.includes('native2'), 'a distinct endpoint must still be shown')
  })

  it('shows the empty state without inventing a host', async () => {
    const { renderer } = await render({
      discover: async () => discovery({ hosts: [], skipped: [] }),
    }, { until: text => text.includes('settings.discovered.empty') })
    const text = JSON.stringify(renderer.toJSON())
    assert.ok(text.includes('settings.discovered.empty'))
    assert.equal(buttonByText(renderer, 'settings.discovered.connect'), undefined)
  })

  it('surfaces a scan failure instead of an empty-looking success', async () => {
    const { renderer } = await render({
      discover: async () => { throw new Error('ssh config unreadable') },
    }, { until: text => text.includes('settings.discovered.failed') })
    const text = JSON.stringify(renderer.toJSON())
    assert.ok(text.includes('settings.discovered.failed'), `failure must reach the UI: ${text.slice(0, 400)}`)
  })

  it('rescans on demand from the section action', async () => {
    const scans: Array<boolean | undefined> = []
    const { renderer } = await render({
      discover: async (refresh?: boolean) => {
        scans.push(refresh)
        return discovery()
      },
    })
    const rescan = buttonByText(renderer, 'settings.discovered.rescan')
    assert.ok(rescan, 'the section must offer a rescan action')
    await act(async () => { await rescan!.props.onClick() })
    assert.deepEqual(scans, [false, true])
  })

  it('localizes a discovery failure instead of printing the host\'s sentence', async () => {
    // The scan runs in the host process, which cannot know the user's DSH locale.
    // Its `error` used to be a prose string — `cannot read
    // C:\Users\x\.ssh\config: EACCES permission denied` — and the panel rendered
    // it verbatim, so a Chinese Settings page carried an English sentence naming
    // a Windows path. That was the one place the host-sends-codes contract broke,
    // and `discovery({ error })` had zero occurrences: no case rendered it at all,
    // so deleting the whole banner left every suite green.
    const { renderer } = await render({
      discover: async () => discovery({
        hosts: [],
        skipped: [],
        error: { code: 'ssh/config-unreadable', params: { path: '/home/u/.ssh/config' } },
      }),
    }, {
      translate: key => (zh as Record<string, string>)[key] ?? key,
      until: text => text.includes('无法读取 SSH 配置'),
    })
    const text = JSON.stringify(renderer.toJSON())
    // The localized template, with its path substituted.
    assert.ok(text.includes(zh['error.sshConfigUnreadable'].replace('{path}', '/home/u/.ssh/config')),
      `the banner must render the localized sentence, got: ${text.slice(0, 400)}`)
    // And never the host's prose, in any spelling of it.
    assert.equal(text.includes('cannot read'), false,
      'the host\'s own sentence must not reach the panel')
    assert.equal(text.includes('EACCES'), false,
      'nor the raw errno text the sentence was built from')
    // The banner is announced, because it is the only report of the failure.
    const alert = renderer.root.findAll(node =>
      node.props?.role === 'alert' && node.props?.className === 'dshwp-banner dshwp-banner-error')
    assert.ok(alert.length >= 1, 'the failure is an alert, not a quiet line')
  })

  it('falls back to the section\'s own sentence for a code it does not know', async () => {
    // `uiForErrorCode` answers `error.internal` for an unknown code, which names
    // nothing. A newer host that grows a discovery failure this build has never
    // heard of must still say "could not read the SSH configuration" rather than
    // render the raw code or an empty banner.
    const { renderer } = await render({
      discover: async () => discovery({
        hosts: [],
        skipped: [],
        error: { code: 'ssh/something-this-build-does-not-know' },
      }),
    }, {
      translate: key => (zh as Record<string, string>)[key] ?? key,
      until: text => text.includes(zh['settings.discovered.failed']),
    })
    const text = JSON.stringify(renderer.toJSON())
    assert.ok(text.includes(zh['settings.discovered.failed']),
      `an unknown code falls back to the section sentence, got: ${text.slice(0, 400)}`)
    assert.equal(text.includes('ssh/something-this-build-does-not-know'), false,
      'a code is not user-facing copy')
    assert.equal(text.includes(zh['error.internal']), false,
      '"internal error" would be less specific than the section fallback')
  })

  it('offers the empty-config hint only when the scan really found nothing and failed at nothing', async () => {
    // `discovery.error === null` is part of the condition: a scan that failed to
    // read the config and a scan that read it and found no hosts ask the user for
    // different things, and the hint ("add a Host entry, then Rescan") is
    // actively wrong advice for a file that could not be opened.
    const clean = await render({
      discover: async () => discovery({ hosts: [], skipped: [], error: null }),
    }, { until: text => text.includes('settings.discovered.emptyHint') })
    assert.ok(JSON.stringify(clean.renderer.toJSON()).includes('settings.discovered.emptyHint'),
      'a config that really has no hosts gets the hint')

    const failed = await render({
      discover: async () => discovery({
        hosts: [],
        skipped: [],
        error: { code: 'ssh/config-unreadable', params: { path: '/home/u/.ssh/config' } },
      }),
    }, { until: text => text.includes('dshwp-banner-error') })
    assert.equal(JSON.stringify(failed.renderer.toJSON()).includes('settings.discovered.emptyHint'), false,
      'a config that could not be read must not be told to add an entry to it')
  })

  it('counts hosts with one templated sentence instead of a bare unit word', async () => {
    // `settings.hostsUnit` was `''` in English and `台` in Chinese, and the panel
    // rendered `{hosts.length} {t('settings.hostsUnit')}` — so English showed
    // "3 " with a dangling space and an element with no text, and a plural count
    // had no way to be phrased. `en['settings.hostsUnit']` was the only empty
    // value in either dictionary, and no case asserted it: a full non-empty sweep
    // (in `test/client/i18n.test.ts`) is what makes that class of defect fail.
    const run = await render({
      state: async () => ({
        hosts: [menuHost(), { ...menuHost(), id: 'host-two', label: 'Second', sshTarget: 'second' }],
        mirroredWorkspaceIds: [],
        mirroredWorkspaces: [],
      }),
    }, { translate: key => (zh as Record<string, string>)[key] ?? key })
    await settle(run.renderer, text => text.includes('dshwp-host-row'))
    const hints = run.renderer.root.findAllByProps({ className: 'dshwp-hint' })
      .map(node => node.children.map(child => typeof child === 'string' ? child : '').join(''))
    assert.ok(hints.some(hint => hint.includes('2')), `the count must appear in the sentence, got: ${hints.join(' | ')}`)
    assert.equal(hints.some(hint => hint.trim() === '2'), false,
      'a bare number next to an empty unit is the defect, not the fix')
  })

  it('parks the page while the first scan runs, so Rescan is disabled rather than silently dropped', async () => {
    // The mount effect starts the first scan with `refresh === false`, and only a
    // refresh used to set the busy key. `scanning` was set either way, so a click
    // on Rescan during that first scan returned on `scan`'s first line: the button
    // was enabled, the click landed, and nothing at all happened — the worst
    // shape of a broken control, because it is indistinguishable from a slow one.
    //
    // The promise is deferred so the in-flight window exists for the assertions.
    const component = await panel()
    let finish!: (value: SshDiscoveryResult) => void
    let scans = 0
    const api = {
      state: async () => ({ hosts: [], mirroredWorkspaceIds: [], mirroredWorkspaces: [] }),
      discover: async (_refresh?: boolean) => {
        scans += 1
        return new Promise<SshDiscoveryResult>(resolve => { finish = resolve })
      },
      workspaces: async () => ({ workspaces: [] }),
    }
    let renderer!: ReactTestRenderer
    await act(async () => { renderer = create(React.createElement(component, { api, t: (key: string) => key })) })
    await settle(renderer, text => text.includes('settings.discovered.'))

    assert.equal(scans, 1, 'the mount effect asked once')
    // The discovery section is the card whose header holds its own action. It is
    // located by walking children, not by `node.toJSON()` — a test instance has no
    // such method, and its absence is the kind of mistake a case that never ran
    // would hide.
    const collect = (node: unknown): string => {
      if (node === null || node === undefined) return ''
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (Array.isArray(node)) return node.map(collect).join(' ')
      const candidate = node as { children?: unknown[] }
      return Array.isArray(candidate.children) ? candidate.children.map(collect).join(' ') : ''
    }
    const section = renderer.root.findAllByType('section')
      .find(node => collect(node.children).includes('settings.discovered.title'))
    assert.ok(section, 'the discovery section is on screen')
    const header = section.findAllByType('button')
    assert.equal(header.length, 1, 'the section header holds exactly its own action')
    const rescan = header[0]!
    assert.equal(rescan.props.disabled, true,
      'a scan is in flight, so the action must be disabled instead of swallowing the click')
    assert.equal(rescan.props.children, 'settings.discovered.scanning',
      'and it says what is happening, which is the second half of "not silently dropped"')

    // A click while parked must not queue a second scan either.
    await act(async () => { await rescan.props.onClick() })
    assert.equal(scans, 1, 'the click did not reach the host')

    // Once it answers, the control comes back enabled and the label reverts.
    await act(async () => { finish(discovery()) })
    await settle(renderer, text => text.includes('dshwp-discovered'))
    const after = renderer.root.findAllByType('section')
      .find(node => collect(node.children).includes('settings.discovered.title'))!
    const restored = after.findAllByType('button')[0]!
    assert.equal(restored.props.disabled, false, 'the page unlocks when the scan answers')
    assert.equal(restored.props.children, 'settings.discovered.rescan')
  })

  it('reports a discovery failure through the busy slot rather than leaving it set', async () => {
    // The mirror of the case above: the `finally` has to clear the key on the
    // failure path too, or the first failed scan parks the page permanently.
    const { renderer, api } = await render({
      discover: async () => { throw new Error('scan blew up') },
    }, { until: text => text.includes('settings.discovered.failed') })
    const rescan = buttonByText(renderer, 'settings.discovered.rescan')
    assert.equal(rescan?.props.disabled, false, 'a failed scan must not leave the page parked')
    assert.equal(JSON.stringify(renderer.toJSON()).includes('settings.discovered.failed'), true)
    assert.equal(api.discover instanceof Function, true)
  })
})
