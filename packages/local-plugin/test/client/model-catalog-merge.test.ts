import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  decodeRemoteProvider,
  installModelCatalogMerge,
  isRemoteProvider,
  remoteGroups,
  remoteProviderId,
  withRemoteGroups,
  type DirectoryState,
} from '../../src/client/model-catalog-merge.ts'
import { RemoteUiError } from '../../src/client/api.ts'
import type { ModelCatalogResult } from '@dsh-waypoint/protocol'

/**
 * Bound on one pending wait, in milliseconds.
 *
 * Only a case that can never settle reaches it; the pump itself returns as soon as
 * the state it names is visible.
 */
const SETTLE_TIMEOUT_MS = 2_000

/**
 * Translator for this plugin's namespace, as the client installs it.
 *
 * A refused pick is rendered here rather than by the host, so the cases need one:
 * it answers with the key it was asked for, which makes the assertion name the copy
 * that reached the toast instead of matching prose.
 * @param key - the copy key the merge asked for.
 * @returns the key itself.
 */
const t = ((key: string): string => key) as unknown as Parameters<typeof installModelCatalogMerge>[2]

/** A catalog shaped like the one native1 reports. */
function catalog(): ModelCatalogResult {
  return {
    default: { provider: 'deepseek-official', model: 'deepseek-flash' },
    routableProviders: ['deepseek-official'],
    groups: [{
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek-V4.1-Flash',
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low', description: 'routine tasks' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'high',
          },
        },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', description: 'stronger' },
      ],
    }],
    failures: [],
  }
}

describe('remote model catalog merge', () => {
  it('round-trips the provider id through its local namespace', () => {
    // The local id keeps remote providers out of the Host's namespace, and the
    // decode step is what the remote receives, so both directions must agree.
    const local = remoteProviderId('deepseek-official')
    assert.equal(local, 'remote:deepseek-official')
    assert.equal(isRemoteProvider(local), true)
    assert.equal(decodeRemoteProvider(local), 'deepseek-official')
  })

  it('treats local provider ids as local', () => {
    assert.equal(isRemoteProvider('deepseek-official'), false)
    assert.equal(isRemoteProvider('remoteish'), false)
    assert.equal(isRemoteProvider(''), false)
  })

  it('keeps one group per remote provider, carrying every model', () => {
    const groups = remoteGroups(catalog())
    assert.equal(groups.length, 1)
    const group = groups[0]!
    assert.equal(group.id, 'remote:deepseek-official')
    assert.deepEqual(group.models.map(model => model.id), ['deepseek-flash', 'deepseek-v4-pro'])
  })

  it('qualifies the group name with a remote marker', () => {
    // A local provider and a remote one are commonly named after the same
    // vendor, and the selector renders `name` verbatim, so the marker is what
    // keeps the two sections distinguishable.
    const group = remoteGroups(catalog())[0]!
    assert.equal(group.name, 'Remote · DeepSeek', 'the name must mark the section remote')
    assert.ok(!group.name.includes('('), 'the host suffix is deliberately omitted')
  })

  it('preserves reasoning metadata for the selector', () => {
    const group = remoteGroups(catalog())[0]!
    const flash = group.models.find(model => model.id === 'deepseek-flash')!
    assert.equal(flash.reasoning?.defaultEffort, 'high')
    assert.deepEqual(flash.reasoning?.efforts.map(effort => effort.id), ['low', 'high'])
    assert.equal(flash.reasoning?.efforts[0]?.description, 'routine tasks')
  })

  it('contributes nothing when the remote reports no models', () => {
    // An empty catalog must leave the local list exactly as the Host built it,
    // otherwise a disconnected host would appear as an empty provider group.
    assert.deepEqual(remoteGroups({
      default: { provider: 'p', model: 'm' },
      routableProviders: [],
      groups: [],
      failures: [],
    }), [])
  })

  it('skips a remote group that advertises no models', () => {
    const groups = remoteGroups({
      default: { provider: 'p', model: 'm' },
      routableProviders: [],
      groups: [{ id: 'empty-provider', name: 'Empty', models: [] }],
      failures: [],
    })
    assert.deepEqual(groups, [], 'an empty provider group would render as a blank section')
  })
})

describe('directory snapshot merge', () => {
  /** A snapshot shaped like the one ModelDirectory publishes. */
  function state(overrides: Partial<DirectoryState> = {}): DirectoryState {
    return {
      current: null,
      groups: [{ id: 'local-provider', name: 'Local', models: [{ id: 'local-model', name: 'Local' }] }],
      failures: [],
      error: null,
      status: 'ready',
      ...overrides,
    }
  }

  it('appends remote groups after the local ones', () => {
    const merged = withRemoteGroups(state(), [
      { id: 'remote:deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }] },
    ])
    assert.deepEqual(merged.groups.map(group => group.id), [
      'local-provider',
      'remote:deepseek-official',
    ])
    assert.equal(merged.status, 'ready', 'unrelated fields must survive')
  })

  it('withholds the local groups when only the remote list is usable', () => {
    // A mirrored Session sends its prompt to the remote Host, so a local provider
    // in the list is a choice that cannot run.
    const merged = withRemoteGroups(state(), [
      { id: 'remote:deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }] },
    ], true)
    assert.deepEqual(merged.groups.map(group => group.id), ['remote:deepseek-official'])
  })

  it('keeps the local groups when nothing is withheld', () => {
    const merged = withRemoteGroups(state(), [
      { id: 'remote:deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }] },
    ], false)
    assert.deepEqual(merged.groups.map(group => group.id), [
      'local-provider',
      'remote:deepseek-official',
    ])
  })

  it('replaces the previous remote contribution instead of duplicating it', () => {
    const first = withRemoteGroups(state(), [
      { id: 'remote:deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }] },
    ])
    const second = withRemoteGroups(first, [
      { id: 'remote:deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-v4-pro', name: 'Pro' }] },
    ])
    const remote = second.groups.filter(group => group.id.startsWith('remote:'))
    assert.equal(remote.length, 1, 'a refresh must not stack duplicate remote providers')
    assert.deepEqual(remote[0]?.models.map(model => model.id), ['deepseek-v4-pro'])
  })

  it('drops the remote contribution when the catalog reports nothing', () => {
    const withRemote = withRemoteGroups(state(), [
      { id: 'remote:deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }] },
    ])
    const cleared = withRemoteGroups(withRemote, [])
    assert.deepEqual(cleared.groups.map(group => group.id), ['local-provider'])
  })

  it('keeps a recorded remote pick while the rows are re-applied', () => {
    // The selector matches `current` against the offered rows to build its label,
    // and a Host refresh rebuilds that snapshot, so the recorded pick has to
    // survive re-application or the trigger falls back to "select a model".
    const picked = state({
      current: { provider: 'remote:deepseek-official', model: 'deepseek-v4-pro' },
    })
    const reapplied = withRemoteGroups(picked, [
      { id: 'remote:deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-v4-pro', name: 'Pro' }] },
    ])
    assert.deepEqual(reapplied.current, {
      provider: 'remote:deepseek-official',
      model: 'deepseek-v4-pro',
    })
  })
})

describe('installed merge commit path', () => {
  /**
   * Minimal fake of `ctx.modelDirectories`, enough to exercise the wrapper: a
   * resolver whose directory exposes the store and select the wrapper needs.
   * Returns the *wrapped* resolver so the commit path is what gets called.
   * @param options - `catalogFails` simulates an unreachable remote catalog.
   */
  function harness(options: { catalogFails?: boolean; catalog?: ModelCatalogResult; refusePick?: boolean } = {}) {
    let listener: (() => void) | undefined
    const state = {
      current: null as { provider: string; model: string } | null,
      groups: [] as readonly { id: string; name: string; models: { id: string; name: string }[] }[],
      failures: [] as unknown[],
      error: null as string | null,
      status: 'ready',
      // The Host projection publishes this beside `current`; the merge must
      // replace them together.
      routable: null as boolean | null,
    }
    const store = {
      state,
      getSnapshot() { return this.state },
      set(next: typeof state) { this.state = next; listener?.() },
      subscribe(fn: () => void) { listener = fn; return () => { listener = undefined } },
    }
    const committed: { provider: string; model: string }[] = []
    /** Local providers the Host would publish on its own. */
    const localGroups = [{ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }] }]
    const directory = {
      store,
      async select(selection: { provider: string; model: string }) {
        committed.push(selection)
        // The Host rebuilds the snapshot from its own catalog on a local pick,
        // which is exactly what drops the contributed remote groups.
        store.set({
          ...store.getSnapshot(),
          current: selection,
          groups: localGroups,
        })
        return { ok: true }
      },
    }
    /** Seed the snapshot as the Host would after its first catalog load. */
    store.set({ ...store.getSnapshot(), groups: localGroups })
    const resolver = { directoryFor: () => directory as never }
    const ctx = {
      inject(_keys: string[], callback: (scope: unknown) => void) {
        callback({ modelDirectories: resolver })
      },
    }
    const sent: { provider: string; model: string }[] = []
    let receipt: { selected: { provider: string; model: string; reasoningEffort?: string } } | undefined
    const api = {
      sessionMirror: async () => ({ hostId: 'h1', hostLabel: 'native1', remoteSessionId: 'r1' }),
      modelCatalog: async () => {
        if (options.catalogFails === true) throw new Error('host unreachable')
        return options.catalog ?? catalog()
      },
      setSessionModel: async (input: { provider: string; model: string }) => {
        if (options.refusePick === true) {
          // What the route throws when the host will not adopt the model: the
          // `ui` key is the host's, and the merge is what renders it.
          throw new RemoteUiError('agent/error', 'remote agent: model not available', {}, {
            key: 'error.modelSelectionFailed',
          })
        }
        sent.push({ provider: input.provider, model: input.model })
        return receipt ?? { selected: { provider: input.provider, model: input.model } }
      },
    }
    return { ctx, api, store, committed, sent, resolver, setReceipt(value: typeof receipt) { receipt = value } }
  }

  /**
   * Wait for the merge to publish what the case needs, one event-loop turn at a
   * time.
   *
   * `merge()` awaits `sessionMirror` and then `modelCatalog` before it writes, so
   * the state the cases assert on appears some turns later — how many depends on
   * the doubles and on the machine. The `setTimeout(…, 50)` this replaces was a
   * guess at that: a loaded machine ran the assertion first, and every run paid
   * ~50ms per case whether the work had finished or not. Checking the observable
   * state each turn stops as soon as it holds and fails by name when it never
   * does, so neither a fast machine nor a slow one changes the outcome.
   *
   * The deadline is a bound on a case that will never settle, not a guess at how
   * long the merge takes: the pump returns the moment `done` holds, so a fast run
   * costs one turn and a slow one still finishes.
   *
   * @param done - state to wait for; the pump stops as soon as it holds.
   * @param reason - what the case waited for, named when it never arrives.
   */
  async function settle(done: () => boolean, reason: string): Promise<void> {
    const deadline = Date.now() + SETTLE_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (done()) return
      await new Promise(resolve => { setImmediate(resolve) })
    }
    assert.fail(`the merge never settled: ${reason}`)
  }

  /**
   * Let already-scheduled work finish.
   *
   * For the case that asserts a *stale* answer is not published: there is no state
   * to wait for, only work to let run, and a stale merge that reached the store
   * would have done so within these turns.
   * @param turns - event-loop turns to give that work.
   */
  async function drain(turns = 20): Promise<void> {
    for (let turn = 0; turn < turns; turn += 1) await new Promise(resolve => { setImmediate(resolve) })
  }

  /** Whether the directory currently offers a remote provider group. */
  function offersRemote(h: ReturnType<typeof harness>): boolean {
    return h.store.getSnapshot().groups.some(group => isRemoteProvider(group.id))
  }

  it('forwards a remote pick to the mirror bridge and records it locally', async () => {
    const h = harness()
    installModelCatalogMerge(h.ctx as never, h.api as never, t)

    // `directoryFor` installs the wrapper and starts the merge; the merge itself
    // resolves the mirror asynchronously before it publishes.
    const wrapped = h.resolver.directoryFor() as unknown as {
      select: (selection: { provider: string; model: string }) => Promise<{ ok: boolean }>
    }
    await settle(() => offersRemote(h), 'the remote group is published')

    const groups = h.store.getSnapshot().groups
    assert.ok(groups.some(group => group.id === 'remote:deepseek-official'),
      'the merge must publish the remote group before a pick can be addressed')

    const result = await wrapped.select({ provider: 'remote:deepseek-official', model: 'deepseek-v4-pro' })

    assert.equal(result.ok, true, 'picking a remote row must be accepted')
    assert.deepEqual(h.sent, [{ provider: 'deepseek-official', model: 'deepseek-v4-pro' }],
      'the remote must receive the provider id its own catalog reported')
    assert.deepEqual(h.store.getSnapshot().current, {
      provider: 'remote:deepseek-official',
      model: 'deepseek-v4-pro',
    }, 'the directory must record the pick so the trigger can render it')
    assert.equal(h.committed.length, 0,
      'a remote pick must not reach the Host selectModel, which cannot resolve it')
  })

  it('displays the host-normalized choice instead of echoing the requested effort', async () => {
    const h = harness()
    h.setReceipt({ selected: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'low' } })
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    const wrapped = h.resolver.directoryFor() as unknown as {
      select: (selection: { provider: string; model: string; reasoningEffort?: string }) => Promise<{ ok: boolean }>
    }
    await settle(() => offersRemote(h), 'the remote group is published')
    const result = await wrapped.select({ provider: 'remote:deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' })
    assert.equal(result.ok, true)
    assert.deepEqual(h.store.getSnapshot().current, {
      provider: 'remote:deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'low',
    }, 'the selector shows the host normalized receipt, not its own request')
  })

  it('clears the old model on an unconfirmed child pick and reports its dedicated sentence', async () => {
    const h = harness()
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    const wrapped = h.resolver.directoryFor() as unknown as {
      select: (selection: { provider: string; model: string }) => Promise<{ ok: boolean; error?: { message: string } }>
    }
    await settle(() => offersRemote(h), 'the remote group is published')
    await wrapped.select({ provider: 'remote:deepseek-official', model: 'deepseek-v4-pro' })
    assert.equal(h.store.getSnapshot().current?.model, 'deepseek-v4-pro')
    h.setReceipt(undefined)
    // Refusal switch is the Host API's dedicated error shape.
    h.api.setSessionModel = async () => {
      throw new RemoteUiError('subagent/model-unconfirmed', 'may have landed', {}, { key: 'error.subagentModelUnconfirmed' })
    }
    const refused = await wrapped.select({ provider: 'remote:deepseek-official', model: 'deepseek-flash' })
    assert.equal(refused.ok, false)
    assert.equal(refused.error?.message, 'error.subagentModelUnconfirmed',
      'the picker does not claim the choice failed cleanly or use the generic refusal sentence')
    assert.equal(h.store.getSnapshot().current, null,
      'a choice that may have landed must not leave the old model shown as current')
  })

  it('keeps offering the remote group after a local pick replaces the snapshot', async () => {
    // Reproduction: pick a remote model, then pick a local one. The Host rebuilds
    // the snapshot from its own catalog on the local pick, so the contributed
    // remote group disappears — and a merge that trusts a cached "already
    // applied" flag never puts it back, leaving the user unable to switch back.
    const h = harness()
    installModelCatalogMerge(h.ctx as never, h.api as never, t)

    const wrapped = h.resolver.directoryFor() as unknown as {
      select: (selection: { provider: string; model: string }) => Promise<{ ok: boolean }>
    }
    await settle(() => offersRemote(h), 'the remote group is published')
    assert.equal(offersRemote(h), true, 'step 1: the remote group is offered')

    await wrapped.select({ provider: 'remote:deepseek-official', model: 'deepseek-v4-pro' })
    assert.equal(offersRemote(h), true, 'step 1: picking a remote model keeps the group')

    await wrapped.select({ provider: 'deepseek-official', model: 'deepseek-flash' })
    // The subscription re-runs the merge asynchronously.
    await settle(() => offersRemote(h), 'the merge re-applies the remote group after a local pick')
    assert.equal(offersRemote(h), true,
      'step 2: after a local pick the remote group must still be offered')
  })

  it('publishes only the newest merge when an older catalog read answers last', async () => {
    // Refreshes are fired without awaiting, so two catalog reads can be in flight
    // at once. The slow one used to write its older groups over the newer answer,
    // and nothing was guaranteed to correct the menu afterwards.
    const h = harness()
    const pending: Array<(value: ModelCatalogResult) => void> = []
    h.api.modelCatalog = () => new Promise<ModelCatalogResult>(resolve => { pending.push(resolve) })
    installModelCatalogMerge(h.ctx as never, h.api as never, t)

    const readWithModel = (model: string): ModelCatalogResult => ({
      ...catalog(),
      default: { provider: 'deepseek-official', model },
      groups: [{ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: model, name: model }] }],
    })

    // Two refreshes start before either catalog read answers.
    h.resolver.directoryFor()
    await settle(() => pending.length === 1, 'the first refresh starts its catalog read')
    h.resolver.directoryFor()
    await settle(() => pending.length === 2, 'the second refresh starts its catalog read')
    assert.equal(pending.length, 2, 'each refresh starts its own catalog read')

    // The newer merge answers first, then the older one — which must not publish.
    pending[1]!(readWithModel('new-model'))
    await settle(() => h.store.getSnapshot().current?.model === 'new-model', 'the newer answer publishes')
    pending[0]!(readWithModel('old-model'))
    await drain()

    const models = h.store.getSnapshot().groups
      .filter(group => group.id.startsWith('remote:'))
      .flatMap(group => group.models.map(model => model.id))
    assert.deepEqual(models, ['new-model'], 'the merge that started last owns the snapshot')
    assert.equal(h.store.getSnapshot().current?.model, 'new-model', 'and so does the trigger')
  })

  it('lists only the remote groups for a mirrored Session', async () => {
    const h = harness()
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    h.resolver.directoryFor()
    await settle(() => offersRemote(h), 'the remote groups are published')

    const ids = h.store.getSnapshot().groups.map(group => group.id)
    assert.deepEqual(ids, ['remote:deepseek-official'],
      'a mirrored Session must not offer providers the remote cannot route')
  })

  it('defaults a mirrored Session to the remote catalog default', async () => {
    // The Host's own default is a local provider, so a mirrored Session would
    // advertise a model it cannot run until the user picks one.
    const h = harness()
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    h.resolver.directoryFor()
    await settle(() => offersRemote(h), 'the remote groups are published')

    assert.deepEqual(h.store.getSnapshot().current, {
      provider: 'remote:deepseek-official',
      model: 'deepseek-flash',
    }, 'the trigger must start on a model the remote catalog offers')
  })

  it('replaces an unroutable stored selection with the remote default', async () => {
    const h = harness()
    // The Host projects its own default: a local provider the remote cannot run.
    h.store.set({
      ...h.store.getSnapshot(),
      current: { provider: 'tt-switch-local', model: 'deepseek-v4.1-flash' },
      groups: [{ id: 'tt-switch-local', name: 'TT', models: [{ id: 'deepseek-v4.1-flash', name: 'F' }] }],
    })
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    h.resolver.directoryFor()
    await settle(() => offersRemote(h), 'the remote groups are published')

    assert.deepEqual(h.store.getSnapshot().current, {
      provider: 'remote:deepseek-official',
      model: 'deepseek-flash',
    }, 'a selection the remote cannot route must not survive the merge')
  })

  it('stays empty instead of falling back to the Host list', async () => {
    // Falling back would hide the failure behind models the remote cannot run:
    // the menu would look healthy and every pick would silently degrade.
    const h = harness({ catalogFails: true })
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    h.resolver.directoryFor()
    await settle(() => h.store.getSnapshot().groups.length === 0, 'the failed catalog empties the list')

    assert.deepEqual(h.store.getSnapshot().groups, [],
      'an unreachable remote must leave the list empty, not borrow the Host providers')
    assert.equal(h.store.getSnapshot().current, null,
      'no routable selection can be advertised while the remote is unreachable')
  })

  it('drops a local selection the remote cannot list', async () => {
    // The snapshot must not say "the Host's provider is selected" beside an empty
    // list: nothing it offers is routable there, and every consumer compares the
    // advertised default against the groups. The fixture that already had
    // `current: null` could not catch this.
    const h = harness({ catalogFails: true })
    h.store.set({
      ...h.store.getSnapshot(),
      current: { provider: 'tt-switch-local', model: 'deepseek-v4.1-flash' },
      groups: [{ id: 'tt-switch-local', name: 'TT', models: [{ id: 'deepseek-v4.1-flash', name: 'F' }] }],
      routable: true,
    })
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    h.resolver.directoryFor()
    await settle(() => h.store.getSnapshot().groups.length === 0, 'the failed catalog empties the list')

    assert.deepEqual(h.store.getSnapshot().groups, [], 'nothing is listable')
    assert.equal(h.store.getSnapshot().current, null, 'so nothing may stay selected')
    // The pair travels together: `routable` describes `current`, and no selection
    // is the Host's own "nothing to route" value.
    assert.equal(h.store.getSnapshot().routable, null)
  })

  it('reports a refused pick in the user’s language and leaves the trigger alone', async () => {
    // The pick is the one thing this side asks the remote to change, and the remote
    // is where it can fail. The selector renders whatever `error` carries, so the
    // host's own sentence must not reach it: that sentence is written in whatever
    // language the remote host runs in. What travels instead is the localized copy.
    const h = harness({ refusePick: true })
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    const wrapped = h.resolver.directoryFor() as unknown as {
      select: (selection: { provider: string; model: string }) => Promise<{
        ok: boolean
        error?: { code: string; message: string }
      }>
    }
    await settle(() => offersRemote(h), 'the remote group is published')
    const before = h.store.getSnapshot().current

    const result = await wrapped.select({ provider: 'remote:deepseek-official', model: 'deepseek-v4-pro' })

    assert.equal(result.ok, false, 'a refused pick must not be reported as accepted')
    assert.equal(result.error?.message, 'error.modelSelectionFailed',
      'the caller receives the localized sentence, not the host’s prose')
    assert.deepEqual(h.sent, [], 'nothing was accepted, so nothing was forwarded')
    assert.deepEqual(h.store.getSnapshot().current, before,
      'the trigger keeps the model it was showing')
  })

  it('keeps a remembered remote pick when the catalog has no opinion', async () => {
    // The mirror of the case above: a pick the user made here survives a catalog
    // that cannot answer, because the memory is then the only honest answer.
    const h = harness()
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    const wrapped = h.resolver.directoryFor() as unknown as {
      select: (selection: { provider: string; model: string }) => Promise<{ ok: boolean }>
    }
    await settle(() => offersRemote(h), 'the remote group is published')
    await wrapped.select({ provider: 'remote:deepseek-official', model: 'deepseek-v4-pro' })

    // The host drops out; the next merge has no catalog to answer with.
    h.api.modelCatalog = async () => { throw new Error('host unreachable') }
    h.resolver.directoryFor()
    await settle(() => h.store.getSnapshot().groups.length === 0, 'the failed catalog empties the list')

    assert.deepEqual(h.store.getSnapshot().current, {
      provider: 'remote:deepseek-official',
      model: 'deepseek-v4-pro',
    }, 'a remembered remote pick is not a local model and stays')
  })

  it('refuses a local pick in a mirrored Session', async () => {
    // The prompt runs on the remote Host, so a local provider is not a real
    // option; accepting it would only move the failure to send time.
    const h = harness()
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    const wrapped = h.resolver.directoryFor() as unknown as {
      select: (selection: { provider: string; model: string }) => Promise<{ ok: boolean }>
    }
    await settle(() => offersRemote(h), 'the remote group is published')

    const result = await wrapped.select({ provider: 'tt-switch-local', model: 'deepseek-v4.1-flash' })

    assert.equal(result.ok, false, 'a local pick must not be accepted for a mirror')
    assert.equal(h.committed.length, 0, 'it must not reach the Host selectModel either')
    assert.equal(h.sent.length, 0, 'and it must not be forwarded to the remote')
  })

  it('falls back to the first listed model when the catalog default is unroutable', async () => {
    // An agent that predates the default-routability check reports its deployment
    // default verbatim, which can name a provider its own catalog no longer
    // lists: a provider overlay that mints a different UUID per machine leaves
    // the default pointing at the other machine's route. Keeping `next.current`
    // would leave the seat on a provider no offered group owns, and the Host's
    // directory re-asserts that on every refresh, so the seat never settles.
    const h = harness({
      catalog: {
        ...catalog(),
        default: { provider: 'tt-switch-gone', model: 'deepseek-v4.1-flash' },
      },
    })
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    h.resolver.directoryFor()
    await settle(() => offersRemote(h), 'the remote groups are published')

    assert.deepEqual(h.store.getSnapshot().current, {
      provider: 'remote:deepseek-official',
      model: 'deepseek-flash',
    }, 'the seat must name a model one of the offered groups owns')
    assert.deepEqual(h.store.getSnapshot().groups.map(group => group.id), ['remote:deepseek-official'])
    assert.equal(h.store.getSnapshot().routable, true,
      'the flag must follow `current`; a stale one contradicts the snapshot')
  })

  it('keeps the default model when only its provider id is gone', async () => {
    // native2's shape: the profile names a provider this machine does not
    // define, but the model it wants is served by another listed route. The
    // model is what the caller chose, so it must outrank the first row.
    const h = harness({
      catalog: {
        ...catalog(),
        default: { provider: 'tt-switch-gone', model: 'deepseek-v4-pro' },
      },
    })
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    h.resolver.directoryFor()
    await settle(() => offersRemote(h), 'the remote groups are published')

    assert.deepEqual(h.store.getSnapshot().current, {
      provider: 'remote:deepseek-official',
      model: 'deepseek-v4-pro',
    }, 'a lost provider id must not discard the model the caller asked for')
  })

  it('falls back to the first listed model when the default model is not under its provider', async () => {
    // The provider is listed but the model it names is gone, which is what a
    // catalog looks like after the host drops one model from the same route.
    const h = harness({
      catalog: {
        ...catalog(),
        default: { provider: 'deepseek-official', model: 'deepseek-removed' },
      },
    })
    installModelCatalogMerge(h.ctx as never, h.api as never, t)
    h.resolver.directoryFor()
    await settle(() => offersRemote(h), 'the remote groups are published')

    assert.deepEqual(h.store.getSnapshot().current, {
      provider: 'remote:deepseek-official',
      model: 'deepseek-flash',
    }, 'an unlisted model on a listed provider must not be advertised')
  })
})

describe('the directory object handed back to the picker', () => {
  it('answers members this module does not override, because the Host reads them', async () => {
    // A published build wrapped the Host's `ModelDirectory` in a two-key literal
    // (`store`, `select`). Everything else vanished, and the picker calls exactly one
    // of the vanished members to populate itself: the browser reported
    // `TypeError: directory.load is not a function` and the menu never opened.
    //
    // The double below is a class, not an object literal, because that is what the bug
    // was invisible to: an own-property double has no prototype to lose.
    class HostDirectory {
      loads = 0
      readonly inner = {
        state: { current: null, groups: [], failures: [], error: null, status: 'ready', routable: null },
        getSnapshot() { return this.state },
        set(next: never) { this.state = next },
        subscribe() { return () => {} },
      }
      get store() { return this.inner }
      /** The method the picker needs and the wrapper used to drop. */
      async load() {
        this.loads += 1
        return this.inner.getSnapshot()
      }
      async select() { return { ok: true as const } }
    }

    const directory = new HostDirectory()
    // Declared with its real return type, unlike the shared fixture: this case exists to
    // inspect what the installer wrapped, and `never` would erase it.
    const resolver: { directoryFor: (sessionId: string) => HostDirectory } = {
      directoryFor: () => directory,
    }
    const ctx = {
      inject(_keys: string[], callback: (scope: unknown) => void) {
        callback({ modelDirectories: resolver })
      },
    }
    const api = {
      sessionMirror: async () => ({ hostId: 'h1', hostLabel: 'native1', remoteSessionId: 'r1' }),
      modelCatalog: async () => catalog(),
      setSessionModel: async (input: { provider: string; model: string }) => ({
        selected: { provider: input.provider, model: input.model },
      }),
    }
    installModelCatalogMerge(ctx as never, api as never, t)

    const wrapped = resolver.directoryFor('session-1') as unknown as {
      load?: () => Promise<unknown>
      select?: unknown
    }
    assert.equal(typeof wrapped.load, 'function', 'the loader survived the wrap')
    assert.equal(typeof wrapped.select, 'function', 'and so did the pick, which is overridden')
    await wrapped.load?.()
    assert.equal(directory.loads, 1, 'calling it reaches the Host object, not a detached copy')
  })
})
