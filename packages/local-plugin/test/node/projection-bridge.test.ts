/**
 * The mirror projection policy table and the remote-authority overlay bridge.
 *
 * These cases pin what the policy says about every rc5 projection key, and what
 * the overlay actually does to the three Host export faces the rc5 browser
 * reads: the `control` stream (baseline + projection frames), the unary
 * `projections` read, and the `follow` opening snapshot. Non-mirror Sessions
 * and non-overlay keys must pass through exactly as before.
 *
 * @module dsh-waypoint/test/node/projection-bridge
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { RemoteSessionProjectionsValue } from '@dsh-waypoint/protocol'
import {
  applyOverlay,
  installProjectionOverlay,
  isLocallyAuthoritativeMirrorKey,
  mirroredControlFrames,
  overlayDiff,
  overlayFromRemoteValues,
  readRemoteOverlay,
  stripOverlayKeys,
  type HostProjectionPort,
  type ProjectionMirrors,
  type ProjectionOverlayContext,
} from '../../src/remote/projection-bridge.ts'
import {
  MIRRORED_PROJECTION_POLICY,
  isOverlayKey,
  mirroredProjectionKind,
  overlayKeys,
} from '../../src/remote/surface-manifest.ts'

const HOST_ID = 'host-1'
const LOCAL_MIRROR = 'session-local-mirror'
const REMOTE_ID = 'session-remote'
const LOCAL_ONLY = 'session-local-only'
const DRAFT = 'session-local-draft'

/** Every projection key registered by the pinned rc.1 composition. */
const RC5_PROJECTION_KEYS: readonly string[] = [
  'actionCards',
  'agentPreset',
  'agentPresetSelectable',
  'agentTeam',
  'approvalState',
  'compactionAnsweredRoute',
  'contextBreakdown',
  'contextPressure',
  'conversationContinuation',
  'forgeChangeRequests',
  'forkLineage',
  'goal',
  'goalToolTurn',
  'imageLimits',
  'inbox',
  'llmRetry',
  'messageFeedback',
  'modelSelection',
  'permissions',
  'plan',
  'sandboxMode',
  'sessionAutoResumeTurn',
  'sessionListMetadata',
  'sessionStats',
  'sessionWorktree',
  'subagent',
  'subagentCatalog',
  'subagentTiming',
  'systemSections',
  'timeContext',
  'title',
  'titleInput',
  'titleSnapshot',
  'timeline',
  'tmuxContext',
  'todoReminder',
  'todos',
  'tokenMeasurement',
  'tokenUsage',
  'turnBoundary',
  'turnOutline',
  'userQuestions',
  'workingDirectory',
  'workingDirectoryHost',
  'worktree',
]

/** A mirror registry double. */
const mirrors: ProjectionMirrors = {
  mirrorFor(sessionId: string) {
    if (sessionId === LOCAL_MIRROR) return { hostId: HOST_ID, remoteSessionId: REMOTE_ID }
    if (sessionId === DRAFT) return { hostId: HOST_ID, remoteSessionId: '' }
    return undefined
  },
}

/** The overlay keys every remote answer below provides. */
function remoteOverlay(): { plan: { active: boolean; pending: boolean }; permissions: { currentValue: string }; timeline: { trees: unknown[] } } {
  return {
    plan: { active: true, pending: false },
    permissions: { currentValue: 'workspace-write' },
    timeline: { trees: [{ id: 'tree-1' }] },
  }
}

/** A host registry double whose remote answers are scripted and recorded. */
function makeHosts(script: {
  readonly capability?: boolean
  readonly answer?: RemoteSessionProjectionsValue | (() => Promise<RemoteSessionProjectionsValue>)
  readonly supportsAgent?: boolean
}) {
  const calls: Array<{ hostId: string; remoteSessionId: string }> = []
  const hosts: HostProjectionPort = {
    agentFor(hostId: string) {
      return {
        async sessionProjections(remoteSessionId: string, _signal?: AbortSignal): Promise<RemoteSessionProjectionsValue> {
          calls.push({ hostId, remoteSessionId })
          const answer = script.answer === undefined ? { kind: 'sequenced' as const, asOfSeq: 7, values: remoteOverlay() } : script.answer
          return typeof answer === 'function' ? await answer() : answer
        },
      }
    },
    ...script.supportsAgent === false ? {} : {
      supportsAgent(_hostId: string, capability: 'session.projections') {
        assert.equal(capability, 'session.projections')
        return script.capability ?? true
      },
    },
  }
  return { hosts, calls }
}

/** Collect an async iterable into a plain array. */
async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of iterable) out.push(item)
  return out
}

describe('MIRRORED_PROJECTION_POLICY', () => {
  it('classifies every rc5 projection key, with one owner per kind', () => {
    for (const key of new Set(RC5_PROJECTION_KEYS)) {
      assert.ok(key in MIRRORED_PROJECTION_POLICY, `rc5 key ${key} is missing from MIRRORED_PROJECTION_POLICY`)
      const row = MIRRORED_PROJECTION_POLICY[key]
      assert.ok(row, key)
      assert.ok(row.reason.trim().length > 0, `${key} has a reason`)
      if (row.kind === 'durable-replay') assert.equal(row.owner, 'local-host', `${key}: durable replay is folded locally`)
      if (row.kind === 'host-process-only') assert.equal(row.owner, 'remote-host', `${key}: host-process-only is read from the remote`)
    }
  })

  it('puts plan, permissions and timeline in the remote overlay and not the durable keys', () => {
    assert.deepEqual([...overlayKeys()].sort(), ['permissions', 'plan', 'timeline'])
    for (const key of ['goal', 'todos', 'agentPreset', 'modelSelection']) {
      assert.equal(mirroredProjectionKind(key), 'durable-replay', key)
      assert.equal(isOverlayKey(key), false, `${key} stays local`)
    }
    for (const key of ['plan', 'permissions', 'timeline']) {
      assert.equal(mirroredProjectionKind(key), 'host-process-only', key)
      assert.equal(isOverlayKey(key), true, `${key} is overlaid`)
    }
  })

  it('folds workingDirectoryHost from the replayed workspace-root/change and drops the removed rc.5 toolExecHost', () => {
    // rc.1's WorkingDirectoryService applies workspace-root/change{host} to this
    // projection (and clears it when host is absent), so it is a durable replay,
    // not a local-view value a mirror could write.
    assert.equal(mirroredProjectionKind('workingDirectoryHost'), 'durable-replay')
    assert.equal(isOverlayKey('workingDirectoryHost'), false, 'the fold stays local, no remote read is added')
    assert.equal(isLocallyAuthoritativeMirrorKey('workingDirectoryHost'), true)
    // rc.5's dsh-tool-exec-host is gone in rc.1; the key is not registered there.
    assert.equal('toolExecHost' in MIRRORED_PROJECTION_POLICY, false)
    assert.ok(RC5_PROJECTION_KEYS.every(key => key !== 'toolExecHost'), 'the rc.1 key list does not carry toolExecHost')
  })
})

describe('overlay value maps', () => {
  it('replaces overlay keys from the remote and leaves every other local value untouched', () => {
    const local = {
      goal: { current: 'local-goal' },
      todos: [{ id: 't1' }],
      plan: { active: false, pending: false },
      permissions: { currentValue: 'read-only' },
      timeline: { trees: [] },
      inbox: { 'next-turn': [], 'next-step': [] },
    }
    const merged = applyOverlay(local, remoteOverlay())
    assert.deepEqual(merged, {
      goal: { current: 'local-goal' },
      todos: [{ id: 't1' }],
      inbox: { 'next-turn': [], 'next-step': [] },
      plan: { active: true, pending: false },
      permissions: { currentValue: 'workspace-write' },
      timeline: { trees: [{ id: 'tree-1' }] },
    })
  })

  it('removes a local overlay key that the remote snapshot does not provide', () => {
    const merged = applyOverlay(
      { goal: 1, plan: { active: false, pending: false }, permissions: { currentValue: 'read-only' }, timeline: { trees: [] } },
      { permissions: { currentValue: 'danger-full-access' } },
    )
    assert.deepEqual(merged, { goal: 1, permissions: { currentValue: 'danger-full-access' } })
  })

  it('returns the local map by reference when the remote is unavailable (fallback)', () => {
    const local = { plan: { active: false, pending: false }, goal: 'x' }
    assert.equal(applyOverlay(local, undefined), local)
    assert.equal(stripOverlayKeys({ a: 1, plan: 2, timeline: 3 }).plan, undefined)
  })

  it('diffs overlay snapshots into changes, including removals, and freezes on unavailable next', () => {
    const first = overlayDiff(undefined, remoteOverlay())
    assert.deepEqual(first.map(change => change.key), ['plan', 'permissions', 'timeline'])
    const next = { plan: { active: false, pending: false }, permissions: { currentValue: 'danger-full-access' } }
    const diff = overlayDiff(remoteOverlay() as unknown as Record<string, unknown>, next)
    assert.deepEqual(diff, [
      { key: 'plan', val: { active: false, pending: false } },
      { key: 'permissions', val: { currentValue: 'danger-full-access' } },
      { key: 'timeline', val: undefined },
    ])
    assert.deepEqual(overlayDiff(remoteOverlay() as unknown as Record<string, unknown>, remoteOverlay()), [])
    assert.deepEqual(overlayDiff(remoteOverlay() as unknown as Record<string, unknown>, undefined), [])
  })

  it('keeps only overlay keys from the remote values map', () => {
    assert.deepEqual(overlayFromRemoteValues({ plan: 1, goal: 2, permissions: 3, timeline: 4, title: 'x' }), {
      plan: 1,
      permissions: 3,
      timeline: 4,
    })
  })
})

describe('readRemoteOverlay', () => {
  it('reads only the remote id of a materialised mirror and filters to overlay keys', async () => {
    const { hosts, calls } = makeHosts({
      answer: { kind: 'sequenced', asOfSeq: 3, values: { plan: { active: true, pending: false }, goal: { id: 'g' }, timeline: { trees: [] } } },
    })
    const overlay = await readRemoteOverlay(mirrors, hosts, LOCAL_MIRROR)
    assert.deepEqual(overlay, { plan: { active: true, pending: false }, timeline: { trees: [] } })
    assert.deepEqual(calls, [{ hostId: HOST_ID, remoteSessionId: REMOTE_ID }])
  })

  it('returns undefined for a non-mirror, a draft, an old agent, null, and a failed read', async () => {
    const normal = makeHosts({})
    assert.equal(await readRemoteOverlay(mirrors, normal.hosts, LOCAL_ONLY), undefined)
    assert.equal(await readRemoteOverlay(mirrors, normal.hosts, DRAFT), undefined, 'a draft has no remote Session yet')
    assert.deepEqual(normal.calls, [], 'neither a local id nor a draft reaches the remote agent')

    const oldAgent = makeHosts({ capability: false })
    assert.equal(await readRemoteOverlay(mirrors, oldAgent.hosts, LOCAL_MIRROR), undefined)
    assert.deepEqual(oldAgent.calls, [], 'an agent without the capability is not called')

    const nullAnswer = makeHosts({ answer: null })
    assert.equal(await readRemoteOverlay(mirrors, nullAnswer.hosts, LOCAL_MIRROR), undefined)

    const failing = makeHosts({ answer: () => Promise.reject(Object.assign(new Error('session/projections-unavailable'), { code: 'session/projections-unavailable' })) })
    assert.equal(await readRemoteOverlay(mirrors, failing.hosts, LOCAL_MIRROR), undefined, 'a protocol failure falls back to local values')

    const noProbe = makeHosts({ supportsAgent: false, answer: null })
    assert.equal(await readRemoteOverlay(mirrors, noProbe.hosts, LOCAL_MIRROR), undefined, 'without a capability probe a null answer still falls back')

    const timedOut = makeHosts({ answer: () => new Promise<RemoteSessionProjectionsValue>(() => {}) })
    assert.equal(await readRemoteOverlay(mirrors, timedOut.hosts, LOCAL_MIRROR, undefined, { readTimeoutMs: 10 }), undefined, 'a stalled read times out to fallback')
  })
})

describe('installed overlay on sessionController', () => {
  /** One fake rc5 SessionController with the three read faces. */
  function makeController() {
    const baselineSeen: Array<Record<string, unknown>> = []
    const control = async function* control(_signal: AbortSignal): AsyncGenerator<Record<string, unknown>> {
      yield {
        type: 'baseline',
        value: {
          projections: {
            [LOCAL_MIRROR]: { asOfSeq: 5, values: { plan: { active: false, pending: true }, permissions: { currentValue: 'read-only' }, timeline: { trees: [] }, goal: { current: 'local' }, inbox: {} } },
            [LOCAL_ONLY]: { asOfSeq: 2, values: { plan: { active: false, pending: false } } },
          },
        },
      }
      baselineSeen.push({ seen: true })
      yield { type: 'projection', sessionId: LOCAL_MIRROR, seq: 6, changes: [{ key: 'plan', val: { active: false, pending: true } }, { key: 'goal', val: { current: 'changed-locally' } }] }
      yield { type: 'projection', sessionId: LOCAL_ONLY, seq: 3, changes: [{ key: 'plan', val: { active: true, pending: false } }] }
    }
    const controller = {
      async *control(signal: AbortSignal) { yield* control(signal) },
      async projections(request: { readonly sessionId: string }, _signal: AbortSignal) {
        if (request.sessionId === LOCAL_MIRROR) {
          return { kind: 'sequenced', asOfSeq: 9, values: { plan: { active: false, pending: true }, permissions: { currentValue: 'read-only' }, timeline: { trees: [] }, goal: { current: 'local' }, inbox: {} } }
        }
        return { kind: 'sequenced', asOfSeq: 4, values: { plan: { active: false, pending: false }, title: 'local' } }
      },
      async *follow(_request: { readonly address?: unknown }, _signal: AbortSignal) {
        yield { type: 'snapshot', header: { id: LOCAL_MIRROR }, cursor: 4, projections: { asOfSeq: 4, values: { plan: { active: false, pending: true }, goal: { current: 'local' }, permissions: { currentValue: 'read-only' } } }, records: [], hasMore: false }
        yield { type: 'snapshot', header: { id: LOCAL_ONLY }, cursor: 2, projections: { asOfSeq: 2, values: { plan: { active: false, pending: false } } }, records: [], hasMore: false }
      },
      async list(_request: { readonly cursor?: string }, _signal: AbortSignal) {
        return {
          items: [
            { sessionId: LOCAL_MIRROR, running: false, blank: false, agentAvailable: true, updatedAt: 1, projections: { kind: 'sequenced', asOfSeq: 4, values: { plan: { active: false, pending: true }, goal: { current: 'local' }, permissions: { currentValue: 'read-only' }, timeline: { trees: [] }, title: 'mirror title' } } },
            { sessionId: LOCAL_ONLY, running: false, blank: false, agentAvailable: true, updatedAt: 2, projections: { kind: 'sequenced', asOfSeq: 2, values: { plan: { active: false, pending: false } } } },
            { sessionId: LOCAL_MIRROR, running: false, blank: false, agentAvailable: true, updatedAt: 3 },
          ],
        }
      },
      async search(_request: { readonly query: string }, _signal: AbortSignal) {
        return {
          items: [{ sessionId: LOCAL_MIRROR, snippet: 'hit', projections: { kind: 'cached', asOfSeq: 1, values: { plan: { active: true, pending: false }, goal: { current: 'local' } } } }],
          hasMore: false,
        }
      },
    }
    return controller
  }

  function makeCtx(controller: object, sessions?: { get(id: string): { seq: number } | undefined }): ProjectionOverlayContext {
    return {
      get(name: string) {
        if (name === 'sessionController') return controller
        if (name === 'sessions') return sessions
        return undefined
      },
    }
  }

  it('wraps control, projections and follow as own methods and restores them on uninstall', async () => {
    const controller = makeController()
    const { hosts } = makeHosts({})
    const originalControl = controller.control
    const originalProjections = controller.projections
    const originalFollow = controller.follow
    const originalList = controller.list
    const originalSearch = controller.search
    const restore = installProjectionOverlay(makeCtx(controller), mirrors, hosts)

    assert.notEqual(controller.control, originalControl, 'own replacement installed')
    assert.notEqual(controller.projections, originalProjections)
    assert.notEqual(controller.follow, originalFollow)
    assert.notEqual(controller.list, originalList)
    assert.notEqual(controller.search, originalSearch)

    const signal = new AbortController().signal
    const frames = await collect(controller.control(signal))
    const baseline = frames[0] as { type: string; value: { projections: Record<string, { asOfSeq: number; values: Record<string, unknown> }> } }
    assert.equal(baseline.type, 'baseline')
    assert.deepEqual(baseline.value.projections[LOCAL_MIRROR], {
      asOfSeq: 5,
      values: {
        goal: { current: 'local' },
        inbox: {},
        plan: { active: true, pending: false },
        permissions: { currentValue: 'workspace-write' },
        timeline: { trees: [{ id: 'tree-1' }] },
      },
    })
    assert.deepEqual(baseline.value.projections[LOCAL_ONLY], { asOfSeq: 2, values: { plan: { active: false, pending: false } } }, 'a non-mirror block passes through untouched')
    const mirrorFrame = frames.find(frame => frame['type'] === 'projection' && frame['sessionId'] === LOCAL_MIRROR) as { 'changes': Array<{ key: string; val: unknown }> }
    assert.deepEqual(mirrorFrame.changes, [{ key: 'goal', val: { current: 'changed-locally' } }], 'a mirror projection frame drops overlay keys from the local fold and keeps the rest')
    const localFrame = frames.find(frame => frame['type'] === 'projection' && frame['sessionId'] === LOCAL_ONLY) as { 'changes': Array<{ key: string; val: unknown }> }
    assert.deepEqual(localFrame.changes, [{ key: 'plan', val: { active: true, pending: false } }])

    const read = await controller.projections({ sessionId: LOCAL_MIRROR }, signal)
    assert.deepEqual(read, {
      kind: 'sequenced',
      asOfSeq: 9,
      values: {
        goal: { current: 'local' },
        inbox: {},
        plan: { active: true, pending: false },
        permissions: { currentValue: 'workspace-write' },
        timeline: { trees: [{ id: 'tree-1' }] },
      },
    })
    const localRead = await controller.projections({ sessionId: LOCAL_ONLY }, signal)
    assert.deepEqual(localRead, { kind: 'sequenced', asOfSeq: 4, values: { plan: { active: false, pending: false }, title: 'local' } })

    const listed = await controller.list({}, signal) as { items: Array<Record<string, unknown>> }
    const listedMirror = listed.items[0] as { projections: { kind: string; asOfSeq: number; values: Record<string, unknown> } }
    assert.deepEqual(listedMirror.projections, {
      kind: 'sequenced',
      asOfSeq: 4,
      values: { goal: { current: 'local' }, title: 'mirror title' },
      // plan, permissions and timeline are overlay keys and are stripped from the list summary.
    }, 'a mirrored summary hint drops overlay keys and keeps durable ones')
    assert.deepEqual((listed.items[1] as { projections: unknown }).projections, { kind: 'sequenced', asOfSeq: 2, values: { plan: { active: false, pending: false } } }, 'a non-mirror summary hint is untouched')
    assert.equal(listed.items[2] && Object.hasOwn(listed.items[2], 'projections'), false, 'an item without hints is returned unchanged')
    const searched = await controller.search({ query: 'hit' }, signal) as { items: Array<{ projections: { kind: string; values: Record<string, unknown> } }>; hasMore: boolean }
    assert.deepEqual(searched.items[0]?.projections.values, { goal: { current: 'local' } }, 'search summary hints strip overlay keys too')
    assert.equal(searched.hasMore, false)

    const followed = await collect(controller.follow({ address: { kind: 'session', sessionId: LOCAL_MIRROR } }, signal))
    assert.deepEqual((followed[0] as { projections: unknown }).projections, {
      asOfSeq: 4,
      values: {
        goal: { current: 'local' },
        plan: { active: true, pending: false },
        permissions: { currentValue: 'workspace-write' },
        timeline: { trees: [{ id: 'tree-1' }] },
      },
    })
    assert.deepEqual((followed[1] as { projections: unknown }).projections, { asOfSeq: 2, values: { plan: { active: false, pending: false } } })

    restore()
    assert.equal(controller.control, originalControl)
    assert.equal(controller.projections, originalProjections)
    assert.equal(controller.follow, originalFollow)
    assert.equal(controller.list, originalList)
    assert.equal(controller.search, originalSearch)
  })

    it('never presents a local fold of host-process-only keys as authoritative when the remote is unavailable', async () => {
      const controller = makeController()
      const { hosts } = makeHosts({ answer: null })
      const restore = installProjectionOverlay(makeCtx(controller), mirrors, hosts)
      const signal = new AbortController().signal
      const frames = await collect(controller.control(signal))
      const baseline = frames[0] as { value: { projections: Record<string, { values: Record<string, unknown> }> } }
      const mirrorBaseline = baseline.value.projections[LOCAL_MIRROR]?.values
      assert.equal(Object.hasOwn(mirrorBaseline ?? {}, 'plan'), false, 'plan is host-process-only and cannot come from local fold')
      assert.equal(Object.hasOwn(mirrorBaseline ?? {}, 'permissions'), false)
      assert.equal(Object.hasOwn(mirrorBaseline ?? {}, 'timeline'), false)
      assert.deepEqual(mirrorBaseline?.['goal'], { current: 'local' }, 'durable-replay values stay locally authoritative')
      assert.deepEqual(mirrorBaseline?.['inbox'], {})
      assert.deepEqual(await controller.projections({ sessionId: LOCAL_MIRROR }, signal), {
        kind: 'sequenced',
        asOfSeq: 9,
        values: { goal: { current: 'local' }, inbox: {} },
      })
      // The local session keeps its local projection values untouched.
      assert.deepEqual(baseline.value.projections[LOCAL_ONLY]?.values['plan'], { active: false, pending: false })
      restore()
    })

    it('strips unclassified projection keys from a mirror instead of treating them as local authority', async () => {
      const controller = makeController()
      const { hosts } = makeHosts({ answer: null })
      const mutable = controller as unknown as {
        projections: (request: { readonly sessionId: string }, signal: AbortSignal) => Promise<unknown>
      }
      const original = mutable.projections.bind(controller)
      mutable.projections = async (request: { readonly sessionId: string }, signal: AbortSignal) => {
        const value = await original(request, signal) as { readonly values: Record<string, unknown>; readonly kind: string }
        if (request.sessionId !== LOCAL_MIRROR) return value
        return { ...value, values: { ...value.values, futureKey: { stale: true }, goal: { current: 'replayed' } } }
      }
      const restore = installProjectionOverlay(makeCtx(controller), mirrors, hosts)
      const signal = new AbortController().signal
      try {
        const value = await controller.projections({ sessionId: LOCAL_MIRROR }, signal) as { readonly values: Record<string, unknown> }
        assert.equal(Object.hasOwn(value.values, 'futureKey'), false, 'a key absent from the policy is not local authority')
        assert.deepEqual(value.values['goal'], { current: 'replayed' })
      } finally {
        restore()
      }
    })

  it('returns a no-op when no sessionController is mounted', () => {
    const restore = installProjectionOverlay({ get: () => undefined }, mirrors, makeHosts({}).hosts)
    restore()
  })
})

describe('mirroredControlFrames push polling', () => {
  // A controllable upstream: the test yields frames by hand, and completes it
  // after the polling loop has emitted its delta.
  function makePushSource() {
    const queue: Array<Record<string, unknown>> = []
    let wake: (() => void) | undefined
    let done = false
    const upstream: AsyncIterable<Record<string, unknown>> = {
      async *[Symbol.asyncIterator]() {
        while (true) {
          if (queue.length > 0) { yield queue.shift() as Record<string, unknown>; continue }
          if (done) return
          await new Promise<void>(resolve => { wake = resolve })
        }
      },
    }
    return {
      upstream,
      push(frame: Record<string, unknown>) { queue.push(frame); wake?.(); wake = undefined },
      end() { done = true; wake?.(); wake = undefined },
    }
  }

  it('re-reads the remote overlay and emits a projection frame at the next local seq only when it changes', async () => {
    const source = makePushSource()
    let answer: Record<string, unknown> | undefined = { plan: { active: false, pending: false }, permissions: { currentValue: 'read-only' } }
    let reads = 0
    const controller = new AbortController()
    const framesPromise = collect(mirroredControlFrames(source.upstream, {
      signal: controller.signal,
      pollIntervalMs: 10,
      isMirrored: id => id === LOCAL_MIRROR,
      localSeq: id => id === LOCAL_MIRROR ? 8 : undefined,
      async readOverlay() { reads += 1; return answer },
    }))
    source.push({ type: 'baseline', value: { projections: { [LOCAL_MIRROR]: { asOfSeq: 5, values: { plan: { active: false, pending: true }, goal: 1 } } } } })
    const waitFor = async (): Promise<void> => { await new Promise(resolve => setTimeout(resolve, 30)) }
    await waitFor()
    assert.ok(reads >= 1, 'the open stream polled the remote')
    answer = { plan: { active: true, pending: false }, permissions: { currentValue: 'workspace-write' } }
    await waitFor()
    source.end()
    const frames = await framesPromise
    const updates = frames.filter(frame => frame['type'] === 'projection')
    assert.ok(updates.length >= 1, 'at least one remote delta frame was emitted')
    const first = updates[0] as { type: string; sessionId: string; seq: number; changes: Array<{ key: string; val: unknown }> }
    assert.equal(first.sessionId, LOCAL_MIRROR)
    assert.equal(first.seq, 9, 'seq is above both the last watermark and the local cursor (8)')
    assert.deepEqual(first.changes, [
      { key: 'plan', val: { active: true, pending: false } },
      { key: 'permissions', val: { currentValue: 'workspace-write' } },
    ])
    assert.equal(frames[0]?.['type'], 'baseline')
    assert.equal(controller.signal.aborted, false, 'the caller did not need to abort; upstream end finished the stream')
  })

  it('passes non-mirror control frames through without polling', async () => {
    const source = makePushSource()
    let reads = 0
    const controller = new AbortController()
    const framesPromise = collect(mirroredControlFrames(source.upstream, {
      signal: controller.signal,
      pollIntervalMs: 10,
      isMirrored: () => false,
      async readOverlay() { reads += 1; return { plan: { active: true, pending: false } } },
    }))
    source.push({ type: 'baseline', value: { projections: { [LOCAL_ONLY]: { asOfSeq: 0, values: { plan: { active: false, pending: false } } } } } })
    source.push({ type: 'projection', sessionId: LOCAL_ONLY, seq: 1, changes: [{ key: 'plan', val: { active: true, pending: false } }] })
    await new Promise(resolve => setTimeout(resolve, 30))
    source.end()
    const frames = await framesPromise
    assert.equal(reads, 0)
    assert.equal(frames.length, 2)
    assert.deepEqual(frames[1], { type: 'projection', sessionId: LOCAL_ONLY, seq: 1, changes: [{ key: 'plan', val: { active: true, pending: false } }] })
  })
})
