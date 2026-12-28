/**
 * Managed optional bundle reconciliation against a real RemoteAgentService
 * and a real ledger file in a throwaway DSH home. The native manager and
 * context services are doubles: a real rc5 Host's behavior is proven by the
 * acceptance run, not by this file.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import {
  MANAGED_REMOTE_BUNDLES,
  type ManagedBundleEnsureResult,
  type ManagedBundleId,
} from '@dsh-waypoint/protocol'
import { ManagedBundleEnsurer } from '../src/bundles.ts'
import type { ResolvedConfig } from '../src/config.ts'

const tempDirs: string[] = []
after(async () => {
  await Promise.all(tempDirs.map(async dir => await rm(dir, { recursive: true, force: true })))
})

interface ManagerState {
  enabled: boolean
  availability: 'installation' | 'missing'
  error?: unknown
}

function managerDouble(initial: ManagerState, options: {
  readonly result?: () => Promise<unknown> | unknown
  readonly rows?: () => Array<{ rowId: string; entryId?: string }>
  readonly plugins?: () => Array<{ entryId: string; enabled: boolean }>
  readonly onSet?: (name: string, enabled: boolean) => void
} = {}) {
  const calls: string[] = []
  const state = { ...initial }
  const value = {
    listBundles: async (query?: { names?: readonly string[] }) => {
      calls.push(`list:${JSON.stringify(query)}`)
      return query?.names?.map(name => ({
        name, enabled: state.enabled, availability: state.availability,
        ...state.availability === 'installation' ? { official: true, rows: options.rows?.() ?? [] } : {},
        ...state.error === undefined ? {} : { error: state.error },
      })) ?? []
    },
    setBundleEnabled: async (name: string, enabled: boolean) => {
      calls.push(`set:${name}:${String(enabled)}`)
      if (enabled) state.enabled = true
      options.onSet?.(name, enabled)
      return await (options.result === undefined ? { changed: true, application: 'applied' } : options.result())
    },
    listPlugins: async () => options.plugins?.() ?? [],
  }
  return { value, calls, state }
}

async function ensurer(
  manager: ReturnType<typeof managerDouble> | undefined,
  ready: { readonly forge?: boolean; readonly timeline?: boolean } = { forge: true, timeline: true },
) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-bundles-'))
  tempDirs.push(dir)
  const services: Record<string, unknown> = manager === undefined ? {} : { pluginManager: manager.value }
  const listeners: Array<() => void> = []
  const warnings: string[] = []
  const ctx = {
    get: (name: string) => services[name],
    on: (name: string, listener: () => void) => {
      if (name === 'plugin-manager/changed') listeners.push(listener)
      return () => {}
    },
    logger: { warn(...args: unknown[]) { warnings.push(args.map(String).join(' ')) } },
  }
  const base = { stateFile: join(dir, 'agent.json') } as ResolvedConfig
  const ensurer = new ManagedBundleEnsurer(ctx as never, base, {
    forge: () => ready.forge === true,
    timeline: () => ready.timeline === true,
  }, ctx.logger)
  return {
    ensurer, dir, listeners, warnings, services, ready,
    emit() { for (const listener of listeners) listener() },
    async ledger() { return JSON.parse(await readFile(ensurer.ledgerFile, 'utf8')) as { bundles: Record<string, { optedOut?: boolean; enabled?: boolean; rowOptedOut?: boolean }> } },
  }
}

describe('ManagedBundleEnsurer native selection and readiness', () => {
  it('fast-paths an enabled bundle that already serves without calling the setter', async () => {
    const m = managerDouble({ enabled: true, availability: 'installation' })
    const t = await ensurer(m)
    assert.deepEqual(await t.ensurer.ensure('timeline'), { status: 'ready', changed: false })
    assert.deepEqual(m.calls, ['list:{"names":["@deepseek-ai/dsh-timeline"]}'])
    assert.equal(t.ensurer.nativeManagerAvailable, true)
  })

  it('enables a default-off bundle through the native setter and reports restart-required without restarting', async () => {
    const m = managerDouble({ enabled: false, availability: 'installation' }, {
      result: () => ({ changed: true, application: 'restart-required', restartReason: 'no-hmr' }),
    })
    const t = await ensurer(m)
    assert.deepEqual(await t.ensurer.ensure('timeline'), { status: 'restart-required', changed: true, restartReason: 'no-hmr' })
    assert.deepEqual(m.calls, ['list:{"names":["@deepseek-ai/dsh-timeline"]}', 'set:@deepseek-ai/dsh-timeline:true'])
  })

  it('does not trust enabled alone: selected but not serving goes through the native setter', async () => {
    const m = managerDouble({ enabled: true, availability: 'installation' }, {
      result: () => ({ changed: false, application: 'restart-required', restartReason: 'host-module' }),
    })
    const t = await ensurer(m, { timeline: false })
    const result: ManagedBundleEnsureResult = await t.ensurer.ensure('timeline')
    assert.deepEqual(result, { status: 'restart-required', changed: false, restartReason: 'host-module' })
    assert.equal(m.calls.length, 2)
  })

  it('reports runtime-missing when an applied answer left the service not serving', async () => {
    const m = managerDouble({ enabled: false, availability: 'installation' })
    const t = await ensurer(m, { timeline: false })
    const result = await t.ensurer.ensure('timeline')
    assert.equal(result.status, 'unavailable')
    if (result.status === 'unavailable') {
      assert.equal(result.reason, 'runtime-missing')
      assert.match(result.message, /not serving yet/i)
    }
  })

  it('classifies missing manager, missing files, incompatible and native refusals', async () => {
    const none = await ensurer(undefined)
    const noManager = await none.ensurer.ensure('forge')
    assert.equal(noManager.status === 'unavailable' && noManager.reason, 'manager-unavailable')
    const missing = await ensurer(managerDouble({ enabled: false, availability: 'missing' }))
    const gone = await missing.ensurer.ensure('forge')
    assert.equal(gone.status === 'unavailable' && gone.reason, 'bundle-missing')
    const incompatible = await ensurer(managerDouble({ enabled: false, availability: 'installation' }, {
      result: () => ({ changed: false, application: 'failed', error: { code: 'incompatible-version', diagnostic: 'requires rc5' } }),
    }))
    const nope = await incompatible.ensurer.ensure('forge')
    assert.equal(nope.status === 'unavailable' && nope.reason, 'bundle-incompatible')
    assert.equal(nope.status === 'unavailable' && nope.message, 'requires rc5')
    const platform = await ensurer(managerDouble({ enabled: false, availability: 'installation', error: { code: 'unsupported-platform' } }))
    const badPlatform = await platform.ensurer.ensure('timeline')
    assert.equal(badPlatform.status === 'unavailable' && badPlatform.reason, 'bundle-incompatible')
    const threw = await ensurer(managerDouble({ enabled: false, availability: 'installation' }, {
      result: () => { throw new Error('lock busy') },
    }))
    const nativeError = await threw.ensurer.ensure('timeline')
    assert.equal(nativeError.status === 'unavailable' && nativeError.reason, 'native-failed')
    assert.match(nativeError.status === 'unavailable' ? nativeError.message : '', /lock busy/)
  })
})

describe('ManagedBundleEnsurer respects a person turning a bundle off', () => {
  it('records a native off event as an opt-out and never calls the setter again in this process', async () => {
    const m = managerDouble({ enabled: false, availability: 'installation' })
    const t = await ensurer(m)
    assert.deepEqual(await t.ensurer.ensure('timeline'), { status: 'ready', changed: true })
    assert.deepEqual(m.calls, ['list:{"names":["@deepseek-ai/dsh-timeline"]}', 'set:@deepseek-ai/dsh-timeline:true'])
    // The person turns the official Timeline bundle off in the remote Plugins page.
    m.state.enabled = false
    t.emit()
    // Poll briefly: the observer runs on a microtask and writes the ledger file;
    // a fixed sleep raced it under full-suite load.
    let optedOut = false
    for (let attempt = 0; attempt < 100 && !optedOut; attempt += 1) {
      optedOut = (await t.ledger()).bundles.timeline?.optedOut === true
      if (!optedOut) await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(optedOut, true, JSON.stringify(t.warnings))
    const result = await t.ensurer.ensure('timeline')
    assert.equal(result.status, 'manually-disabled')
    assert.equal(result.status === 'manually-disabled' && result.site, 'bundle')
    assert.equal(m.calls.filter(call => call.startsWith('set:')).length, 1, 'no second setter after the user turned it off')
  })

  it('persists the opt-out across an agent restart and clears it only when the person turns it back on', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-bundles-restart-'))
    tempDirs.push(dir)
    const m = managerDouble({ enabled: true, availability: 'installation' })
    const services: Record<string, unknown> = { pluginManager: m.value }
    const ctx = { get: (name: string) => services[name], on: () => () => {}, logger: { warn() {} } }
    const config = { stateFile: join(dir, 'agent.json') } as ResolvedConfig
    const first = new ManagedBundleEnsurer(ctx as never, config, { forge: () => true, timeline: () => true }, ctx.logger)
    assert.equal((await first.ensure('timeline')).status, 'ready')
    // Person disables it while no agent observes the UI event; this is the
    // observed-on to observed-off difference a restarted agent sees.
    m.state.enabled = false
    const second = new ManagedBundleEnsurer(ctx as never, config, { forge: () => true, timeline: () => true }, ctx.logger)
    const disabled = await second.ensure('timeline')
    assert.equal(disabled.status, 'manually-disabled')
    assert.equal(m.calls.filter(call => call.startsWith('set:')).length, 0, 'a restarted ledger already knows the bundle was on before')
    // Person turns it back on in the native Plugins page; next ensure fast-paths.
    m.state.enabled = true
    assert.deepEqual(await second.ensure('timeline'), { status: 'ready', changed: false })
    const third = new ManagedBundleEnsurer(ctx as never, config, { forge: () => true, timeline: () => true }, ctx.logger)
    assert.deepEqual(await third.ensure('timeline'), { status: 'ready', changed: false })
  })

  it('reads an unreadable or unwritable ledger conservatively and never calls the setter', async () => {
    const m = managerDouble({ enabled: false, availability: 'installation' })
    const t = await ensurer(m)
    await writeFile(t.ensurer.ledgerFile, '{ not json', 'utf8')
    const fresh = new ManagedBundleEnsurer(
      { get: (name: string) => name === 'pluginManager' ? m.value : undefined, on: () => () => {}, logger: { warn() {} } } as never,
      { stateFile: join(t.dir, 'agent.json') } as ResolvedConfig,
      { forge: () => true, timeline: () => true },
      { warn(...args: unknown[]) { t.warnings.push(args.map(String).join(' ')) } },
    )
    const result = await fresh.ensure('timeline')
    assert.equal(result.status === 'unavailable' && result.reason, 'preferences-unreadable')
    assert.equal(m.calls.length, 0, 'no native read or setter when the ledger cannot be trusted')
  })

  it('lets one in-flight ensure serve concurrent callers and honors manual disable for either managed id', async () => {
    let release: (() => void) | undefined
    let entered: (() => void) | undefined
    const waiting = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const m = managerDouble({ enabled: false, availability: 'installation' }, {
      result: async () => { entered?.(); await gate; return { changed: true, application: 'applied' } },
    })
    const t = await ensurer(m)
    for (const id of ['forge', 'timeline'] as readonly ManagedBundleId[]) {
      assert.equal(MANAGED_REMOTE_BUNDLES[id].startsWith('@deepseek-ai/'), true)
    }
    const a = t.ensurer.ensure('timeline')
    await waiting
    const b = t.ensurer.ensure('timeline')
    release?.()
    assert.deepEqual(await Promise.all([a, b]), [
      { status: 'ready', changed: true },
      { status: 'ready', changed: true },
    ])
    assert.equal(m.calls.filter(call => call.startsWith('set:')).length, 1)
    m.state.enabled = false
    t.emit()
    let seen = false
    for (let attempt = 0; attempt < 100 && !seen; attempt += 1) {
      seen = (await t.ledger()).bundles.timeline?.optedOut === true
      if (!seen) await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(seen, true, JSON.stringify(t.warnings))
    const result = await t.ensurer.ensure('timeline')
    assert.equal(result.status, 'manually-disabled')
    assert.equal(m.calls.filter(call => call.startsWith('set:')).length, 1)
  })

  it('treats a required row turned off in the live loader as the person\'s choice while the bundle stays on', async () => {
    const enabledRows = new Set<string>(['timeline-experimental'])
    let rows = [{ rowId: 'timeline-experimental', entryId: 'e-row' }]
    const m = managerDouble({ enabled: true, availability: 'installation' }, {
      rows: () => rows,
      plugins: () => [{ entryId: 'e-row', enabled: enabledRows.has('timeline-experimental') }],
    })
    const t = await ensurer(m)
    assert.deepEqual(await t.ensurer.ensure('timeline'), { status: 'ready', changed: false })
    enabledRows.delete('timeline-experimental')
    t.emit()
    await new Promise(resolve => setTimeout(resolve, 15))
    const result = await t.ensurer.ensure('timeline')
    assert.equal(result.status, 'manually-disabled')
    assert.equal(result.status === 'manually-disabled' && result.site, 'row')
    assert.equal(m.calls.some(call => call.startsWith('set:')), false, 'row opt-out never calls the bundle setter')
    assert.equal(m.calls.filter(call => call.startsWith('set:')).length, 0, 'row opt-out never calls setter until the user turns it on')
    enabledRows.add('timeline-experimental')
    assert.deepEqual(await t.ensurer.ensure('timeline'), { status: 'ready', changed: false })
  })
})
