/**
 * Timeline plugin records, session-reference recall and plan-mode notices on
 * replay, plus the session-reference candidate adapter for mirrors.
 *
 * Three rc5 semantics meet in this file because each depends on the same
 * ownership boundary — the remote Host owns of the conversation's facts:
 *
 * 1. `plugin:timeline/*` records name the *remote* Session in `data.sessionId`
 *    while the local mirror has its own `session-<uuid>` id. The host's
 *    Timeline projection folds a record only when that id equals the Session
 *    being read, so replay and seed must rewrite that one field to the local
 *    id (like `feedback/message-put`) without touching every other field or
 *    any other plugin's record.
 * 2. rc5's session-reference context (`form: 'recall'`) is what lets the chat's
 *    ReferenceLabelProjector show labels under a bubble; rc5's plan-mode
 *    narration (`form: 'notice'`) is the user-visible confirmation of a
 *    committed mode switch. Both are legitimate remote conversation history,
 *    not local-view state to regenerate, so replay keeps them (they are NOT in
 *    INJECTED_CONTEXT_SOURCES).
 * 3. `sessionReferenceResolver.candidates` resolves against *this* Host's
 *    session index. On a mirror that would list local shadow Sessions and
 *    encode local `session-<uuid>` ids into `@[label](dsh-session:…)`
 *    mentions sent to the remote. The instance adapter must never let a local
 *    shadow id become a remote mention: non-mirrors keep the stock result, and
 *    mirrors forward to the owning host's `session.references` route using the
 *    remote Session id. A draft mirror, a host without the capability, a missing
 *    host port, or a failed remote read all answer an empty candidate list —
 *    never this Host's shadows.
 *
 * @module test/mirror-timeline-and-reference
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import {
  INJECTED_CONTEXT_SOURCES,
  isInjectedContext,
  remapRemoteEvent,
  timelineEventData,
  toSeedEvent,
} from '../../src/mirror/events.ts'
import { installMirroredSessionReferences } from '../../src/remote/namespaces.ts'
import { mirroredNamespaceFixture } from '../support/mirrored-namespace-fixture.ts'
import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'
import { localPathReferences } from '../../src/mirror/events.ts'

const LOCAL = 'session-local-mirror'

function rawEvent(seq: number, type: string, data: unknown, extra: Partial<RemoteSessionEvent> = {}): RemoteSessionEvent {
  return { seq, time: 1, type, data: data as RemoteSessionEvent['data'], ...extra } as RemoteSessionEvent
}

const EMPTY_MAP: ReadonlyMap<number, number> = new Map()
const IDENTITY_MAP: ReadonlyMap<number, number> = new Map([[7, 7], [8, 8], [9, 9]])

describe('plugin:timeline/* sessionId remap', () => {
  it('rewrites data.sessionId to the local id on both live and seed paths and preserves every other field', () => {
    const tree = { id: 'tree-1', title: 'Ship it', tasks: [{ id: 't1', title: 'first' }] }
    const cases: Array<{ type: string; data: Record<string, unknown> }> = [
      { type: 'plugin:timeline/tree', data: { version: 1, callId: 'call-1', sessionId: 'session-remote', tree, receipt: { at: 5 } } },
      { type: 'plugin:timeline/select', data: { version: 1, callId: 'call-2', sessionId: 'session-remote', treeId: 'tree-1' } },
      { type: 'plugin:timeline/priority', data: { version: 1, sessionId: 'session-remote', treeId: 'tree-1', taskId: 't1', priority: 'P0' } },
      { type: 'plugin:timeline/annotation', data: { version: 1, sessionId: 'session-remote', annotation: { id: 'a1', text: 'pause' } } },
      { type: 'plugin:timeline/delivery', data: { version: 1, sessionId: 'session-remote', id: 'd1', delivery: 'accepted' } },
      { type: 'plugin:timeline/report', data: { version: 1, sessionId: 'session-remote', report: { start: 1, end: 2 } } },
      { type: 'plugin:timeline/reply', data: { version: 1, sessionId: 'session-remote', id: 'r1', text: 'done', createdAt: 3 } },
    ]
    for (const item of cases) {
      const event = rawEvent(7, item.type, item.data, { ignorable: true })
      const live = remapRemoteEvent(event, IDENTITY_MAP, new Set(), LOCAL)
      assert.deepEqual(live.data, { ...item.data, sessionId: LOCAL }, `live ${item.type} rewrites only sessionId`)
      assert.equal((live.data as Record<string, unknown>).treeId ?? (live.data as Record<string, unknown>).tree, item.data.treeId ?? item.data.tree, 'other fields untouched')
      const seed = toSeedEvent(event, 0, IDENTITY_MAP, LOCAL)
      assert.deepEqual(seed.data, { ...item.data, sessionId: LOCAL }, `seed ${item.type} rewrites only sessionId`)
      assert.equal((seed as { ignorable?: unknown }).ignorable, true, 'seed keeps the record envelope marker')
      // Replaying the already-local event is a no-op (idempotent).
      const again = remapRemoteEvent(live, IDENTITY_MAP, new Set(), LOCAL)
      assert.equal(again.data, live.data, 'an already-local id leaves the payload object identity in place')
    }
  })

  it('does not touch other plugin records, timeline events without sessionId, or arrays/primitives', () => {
    // Same field name, different plugin namespace: must pass through untouched.
    const other = rawEvent(8, 'plugin:worktree/created', { sessionId: 'session-remote', worktreeId: 'w1' }, { ignorable: true })
    assert.deepEqual(timelineEventData(other, LOCAL), {})
    assert.equal(remapRemoteEvent(other, EMPTY_MAP, new Set(), LOCAL).data, other.data)
    assert.equal(toSeedEvent(other, 0, EMPTY_MAP, LOCAL).data, other.data)
    // A timeline record with no string sessionId is not rewritten.
    const noId = rawEvent(8, 'plugin:timeline/import-ready', { version: 1, callId: 'c1' }, { ignorable: true })
    assert.deepEqual(timelineEventData(noId, LOCAL), {})
    assert.equal(remapRemoteEvent(noId, EMPTY_MAP, new Set(), LOCAL).data, noId.data)
    // Non-objects and arrays are never wrapped into a record.
    const arrayData = rawEvent(9, 'plugin:timeline/tree', ['session-remote'], { ignorable: true })
    assert.deepEqual(timelineEventData(arrayData, LOCAL), {})
    // Unknown local id means the caller did not know this log's id; leave it.
    assert.deepEqual(timelineEventData(rawEvent(9, 'plugin:timeline/priority', { sessionId: 'session-remote' }), undefined), {})
  })

  it('rewrites the live and backfilled replay path through the real mirror service', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const local = f.localSession()
      const before = local.snapshotEvents().length
      f.pushEvent({
        seq: 5,
        type: 'plugin:timeline/priority',
        data: { version: 1, sessionId: 'session-parent', treeId: 'tree-1', taskId: 't1', priority: 'P0' },
        ignorable: true,
      } as never)
      f.pushEvent({
        seq: 6,
        type: 'plugin:worktree/created',
        data: { sessionId: 'session-parent', worktreeId: 'w1' },
        ignorable: true,
      } as never)
      await f.poll()
      const events = f.localSession().snapshotEvents().slice(before)
      const priority = events.find(event => event.type === 'plugin:timeline/priority')
      assert.ok(priority !== undefined, 'the timeline record lands in the local log')
      assert.deepEqual(priority.data, {
        version: 1,
        sessionId: f.localSessionId,
        treeId: 'tree-1',
        taskId: 't1',
        priority: 'P0',
      }, 'the remote id is rewritten to the local mirror id, other fields preserved')
      assert.notEqual((priority.data as { sessionId: string }).sessionId, 'session-parent')
      const worktree = events.find(event => event.type === 'plugin:worktree/created')
      assert.ok(worktree !== undefined)
      assert.equal((worktree.data as { sessionId: string }).sessionId, 'session-parent', 'another plugin record is not rewritten')
    } finally {
      await f.teardown()
    }
  })
})

describe('injected context sources keep rc5 recall and plan-mode notices', () => {
  it('keeps session-reference recall and plan-mode narration visible', () => {
    assert.equal(INJECTED_CONTEXT_SOURCES.has('session-reference'), false, 'session-reference recall must be replayed for reference labels')
    assert.equal(INJECTED_CONTEXT_SOURCES.has('plan-mode'), false, 'plan-mode notice must be replayed as user-visible confirmation')
    const reference = rawEvent(1, 'user/message', {
      id: 'm2',
      role: 'user',
      content: [{ type: 'text', text: '[Snapshot of "Design notes"]' }],
      source: {
        kind: 'session-reference',
        form: 'recall',
        version: 1,
        references: [{ sessionId: 'session-source', label: 'Design notes', compacted: false, originalMessages: 1, retainedMessages: 1, omittedMessages: 0, omittedBytes: 0, truncated: false, inputIndex: 0 }],
      },
    })
    assert.equal(isInjectedContext(reference), false)
    const narration = rawEvent(2, 'user/message', {
      id: 'm3',
      role: 'user',
      content: [{ type: 'text', text: 'The user switched this session to plan mode.' }],
      source: { kind: 'plan-mode', form: 'notice', summary: 'The user switched this session to plan mode.' },
    })
    assert.equal(isInjectedContext(narration), false)
    // Standing context and the local-view sources still filter as before.
    for (const kind of ['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context', 'tmux-context', 'repeat-tool-reminder', 'skill-invocation', 'working-directory', 'model-selection', 'user-approval']) {
      assert.equal(isInjectedContext(rawEvent(3, 'user/message', { source: { kind } })), true, `${kind} remains injected context`)
    }
  })

  it('replays both messages through the real mirror fixture', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const local = f.localSession()
      const before = local.snapshotEvents().length
      f.pushEvent({
        seq: 5,
        type: 'user/message',
        data: {
          id: 'narration-1',
          role: 'user',
          content: [{ type: 'text', text: 'The user switched this session to plan mode.' }],
          source: { kind: 'plan-mode', form: 'notice', summary: 'The user switched this session to plan mode.' },
        },
      })
      f.pushEvent({
        seq: 6,
        type: 'user/message',
        data: {
          id: 'recall-1',
          role: 'user',
          content: [{ type: 'text', text: 'snapshot' }],
          source: { kind: 'session-reference', form: 'recall', version: 1, references: [{ sessionId: 'session-source', label: 'Design notes', capturedThroughSeq: 4, compacted: false, originalMessages: 2, retainedMessages: 2, omittedMessages: 0, omittedBytes: 0, truncated: false, inputIndex: 0 }] },
        },
      })
      await f.poll()
      const events = f.localSession().snapshotEvents().slice(before)
      const narration = events.find(event => event.type === 'user/message' && (event.data as { id?: string }).id === 'narration-1')
      assert.ok(narration !== undefined, 'plan-mode narration is replayed, not dropped')
      assert.deepEqual((narration.data as { source: unknown }).source, { kind: 'plan-mode', form: 'notice', summary: 'The user switched this session to plan mode.' })
      const recall = events.find(event => event.type === 'user/message' && (event.data as { id?: string }).id === 'recall-1')
      assert.ok(recall !== undefined, 'session-reference recall follows the bubble so labels can be projected')
      const source = (recall.data as { source: { references: Array<{ label: string }>; sessionId?: string } }).source
      assert.equal(source.references[0]?.label, 'Design notes', 'the cited label survives for ReferenceLabelProjector')
    } finally {
      await f.teardown()
    }
  })
})

describe('sessionReferenceResolver candidates for a mirrored Session', () => {
  it('never returns local shadow candidates for a mirror; delegates unchanged for a local Session', async () => {
    const calls: Array<{ agent: unknown; query: string; signal: AbortSignal }> = []
    const resolver = {
      async remoteExportCandidates(agent: unknown, query: string, signal: AbortSignal) {
        calls.push({ agent, query, signal })
        // What the stock local Host answers: its own Session index, which on a
        // mirror includes the local shadow `session-<uuid>`.
        return [{
          sessionId: 'session-0c2c-local-shadow',
          label: 'Mirrored title seen locally',
          displayTitle: 'Mirrored title seen locally',
          sameWorkspace: true,
          createdAt: 1,
          mention: '@[Mirrored title seen locally](dsh-session:eyJzZXNzaW9uSWQiOiJzZXNzaW9uLTBjMmMtbG9jYWwtc2hhZG93In0)',
        }]
      },
    }
    const ctx = new Context()
    ctx.provide('sessionReferenceResolver' as never, resolver as never)
    const restore = installMirroredSessionReferences(ctx as never, {
      mirrorFor: (id: string) => (id === 'session-mirror' || id === 'session-draft'
        ? { hostId: 'host-test', remoteSessionId: id === 'session-draft' ? '' : 'session-remote' }
        : undefined),
    })
    try {
      const signal = new AbortController().signal
      // Materialized mirror: no candidates at all, so no local id can enter a mention.
      assert.deepEqual(await resolver.remoteExportCandidates({ id: 'session-mirror' }, 'des', signal), [])
      // Draft mirror: same — its local shadow list is just as wrong.
      assert.deepEqual(await resolver.remoteExportCandidates({ id: 'session-draft' }, '', signal), [])

      // Ordinary local Session: the stock method is called with the same arguments.
      const local = await resolver.remoteExportCandidates({ id: 'session-native' }, 'des', signal)
      assert.equal(local.length, 1)
      assert.equal(local[0]?.sessionId, 'session-0c2c-local-shadow')
      assert.deepEqual(calls.map(call => [call.agent, call.query]), [
        [{ id: 'session-native' }, 'des'],
      ], 'mirror calls never reach the local resolver; the local call does')
      // Without an Agent id nothing is known to be mirrored: delegate as before.
      await resolver.remoteExportCandidates(undefined, '', signal)
      assert.equal(calls.length, 2)
    } finally {
      restore()
    }
  })

  it('is a no-op when the composition has no resolver, and restores the decorated method', async () => {
    const absent = new Context()
    assert.equal(typeof installMirroredSessionReferences(absent as never, { mirrorFor: () => undefined }), 'function')
    const ctx = new Context()
    const original = async (_agent: unknown, _query: string, _signal: AbortSignal) => ['stock' as unknown]
    const resolver = { remoteExportCandidates: original }
    ctx.provide('sessionReferenceResolver' as never, resolver as never)
    const restore = installMirroredSessionReferences(ctx as never, {
      mirrorFor: (id: string) => (id === 'm' ? { hostId: 'h', remoteSessionId: 'r' } : undefined),
    })
    assert.notEqual(resolver.remoteExportCandidates, original)
    // The Gateway invokes the implementation as the instance property; the
    // replacement must be on the instance, not on the prototype or `listCandidates`.
    assert.equal(Object.getOwnPropertyDescriptor(resolver, 'remoteExportCandidates')?.value, resolver.remoteExportCandidates)
    const disposeCheck = await resolver.remoteExportCandidates({ id: 'm' }, '', new AbortController().signal)
    assert.deepEqual(disposeCheck, [])
    restore()
    assert.equal(resolver.remoteExportCandidates, original, 'restore puts back the decorated method itself')
    assert.deepEqual(await resolver.remoteExportCandidates({ id: 'm' }, '', new AbortController().signal), ['stock'])
  })

  it('keeps the namespace policy as delegate (the mirrored branch is the instance adapter)', async () => {
    const { policyFor } = await import('../../src/remote/surface-manifest.ts')
    assert.equal(policyFor('sessionReferenceResolver'), 'delegate')
    assert.equal(policyFor('sessionReferenceResolver', 'candidates'), 'delegate')
  })
})

describe('sessionReferenceResolver candidates forwarding to the owning host', () => {
  const REMOTE_CANDIDATE = {
    sessionId: 'session-remote-source',
    label: 'Design notes',
    displayTitle: 'Design notes',
    cwd: '/srv/project',
    sameWorkspace: true,
    createdAt: 1_700_000_000_000,
    mention: '@[Design notes](dsh-session:eyJzZXNzaW9uSWQiOiJzZXNzaW9uLXJlbW90ZS1zb3VyY2UifQ)',
  }
  const LOCAL_SHADOW = {
    sessionId: 'session-0c2c-local-shadow',
    label: 'Mirrored title seen locally',
    displayTitle: 'Mirrored title seen locally',
    sameWorkspace: true,
    createdAt: 1,
    mention: '@[Mirrored title seen locally](dsh-session:eyJzZXNzaW9uSWQiOiJzZXNzaW9uLTBjMmMtbG9jYWwtc2hhZG93In0)',
  }

  function resolverTouches(calls: Array<{ agent: unknown; query: string; signal: AbortSignal }>) {
    return {
      async remoteExportCandidates(agent: unknown, query: string, signal: AbortSignal) {
        calls.push({ agent, query, signal })
        return [LOCAL_SHADOW]
      },
    }
  }

  it('forwards a materialized mirror query to the owning host and passes remote candidates through verbatim', async () => {
    const calls: Array<{ agent: unknown; query: string; signal: AbortSignal }> = []
    const resolver = resolverTouches(calls)
    const ctx = new Context()
    ctx.provide('sessionReferenceResolver' as never, resolver as never)
    const forwarded: Array<{ hostId: string; remoteSessionId: string; query: string; signal: AbortSignal }> = []
    const supports: Array<{ hostId: string; capability: string }> = []
    const restore = installMirroredSessionReferences(ctx as never, {
      mirrorFor: (id: string) => (id === 'session-mirror' || id === 'session-draft'
        ? { hostId: 'host-test', remoteSessionId: id === 'session-draft' ? '' : 'session-remote-mirror' }
        : undefined),
    }, {
      agentFor: (hostId: string) => ({
        async sessionReferenceCandidates(remoteSessionId: string, query = '', signal?: AbortSignal) {
          forwarded.push({ hostId, remoteSessionId, query, signal: signal as AbortSignal })
          return { candidates: [REMOTE_CANDIDATE] }
        },
      }),
      supportsAgent: (hostId: string, capability: string) => {
        supports.push({ hostId, capability })
        return capability === 'session.references'
      },
    })
    try {
      const signal = new AbortController().signal
      const answer = await resolver.remoteExportCandidates({ id: 'session-mirror' }, 'des', signal)
      // Remote candidates flow through unchanged — remote ids and canonical mention included.
      assert.deepEqual(answer, [REMOTE_CANDIDATE])
      assert.equal(JSON.stringify(answer).includes('session-0c2c-local-shadow'), false)
      assert.equal((answer[0] as { mention?: string }).mention, REMOTE_CANDIDATE.mention)
      assert.deepEqual(forwarded, [{
        hostId: 'host-test',
        remoteSessionId: 'session-remote-mirror',
        query: 'des',
        signal,
      }], 'the remote Session id, raw query and caller signal reach the owning host')
      assert.deepEqual(supports, [{ hostId: 'host-test', capability: 'session.references' }])
      assert.equal(calls.length, 0, 'the local resolver is never consulted for a mirror')

      // Ordinary local Session: the stock method is delegated, host untouched.
      const local = await resolver.remoteExportCandidates({ id: 'session-native' }, 'des', signal)
      assert.deepEqual(local, [LOCAL_SHADOW])
      assert.deepEqual(calls.map(call => [call.agent, call.query]), [[{ id: 'session-native' }, 'des']])
      assert.equal(forwarded.length, 1)
      // Without an Agent id nothing is known to be mirrored: delegate as before.
      await resolver.remoteExportCandidates(undefined, '', signal)
      assert.equal(calls.length, 2)
      assert.equal(forwarded.length, 1)
    } finally {
      restore()
    }
  })

  it('answers empty for a draft mirror, an unadvertised host, or a missing host port', async () => {
    const calls: Array<{ agent: unknown; query: string; signal: AbortSignal }> = []
    const resolver = resolverTouches(calls)
    const ctx = new Context()
    ctx.provide('sessionReferenceResolver' as never, resolver as never)
    let agentForCalls = 0
    const hosts = {
      agentFor: (_hostId: string) => {
        agentForCalls += 1
        return {
          async sessionReferenceCandidates() {
            return { candidates: [REMOTE_CANDIDATE] }
          },
        }
      },
      supportsAgent: () => false,
    }
    const mirrors = {
      mirrorFor: (id: string) => (id === 'session-draft'
        ? { hostId: 'host-test', remoteSessionId: '' }
        : id === 'session-mirror'
          ? { hostId: 'host-test', remoteSessionId: 'session-remote-mirror' }
          : undefined),
    }
    const restore = installMirroredSessionReferences(ctx as never, mirrors, hosts)
    try {
      const signal = new AbortController().signal
      // Unadvertised host: a mirror answers empty and never even connects.
      assert.deepEqual(await resolver.remoteExportCandidates({ id: 'session-mirror' }, 'des', signal), [])
      assert.equal(agentForCalls, 0, 'an unadvertised host is not asked')
      // Draft mirror: never forwarded even though it names a host.
      const draftSupports: string[] = []
      restore()
      const draftHosts = {
        agentFor: (_hostId: string) => {
          agentForCalls += 1
          return { async sessionReferenceCandidates() { return { candidates: [REMOTE_CANDIDATE] } } }
        },
        supportsAgent: (_hostId: string, capability: string) => {
          draftSupports.push(capability)
          return true
        },
      }
      const restoreDraft = installMirroredSessionReferences(ctx as never, mirrors, draftHosts)
      try {
        assert.deepEqual(await resolver.remoteExportCandidates({ id: 'session-draft' }, '', signal), [])
        assert.equal(agentForCalls, 0, 'a draft mirror has no remote Session to query')
        assert.deepEqual(draftSupports, [], 'a draft mirror is answered before any capability check')
      } finally {
        restoreDraft()
      }
      // Hosts port absent (older caller double): mirrors still never leak local shadows.
      const restoreNoHosts = installMirroredSessionReferences(ctx as never, mirrors)
      try {
        assert.deepEqual(await resolver.remoteExportCandidates({ id: 'session-mirror' }, 'des', signal), [])
        assert.deepEqual(await resolver.remoteExportCandidates({ id: 'session-draft' }, 'des', signal), [])
        assert.equal(agentForCalls, 0)
        assert.equal(calls.length, 0, 'the local resolver is never consulted for any mirror')
      } finally {
        restoreNoHosts()
      }
    } finally {
      restore()
    }
  })

  it('forwards when the optional supportsAgent is omitted', async () => {
    const calls: Array<{ agent: unknown; query: string; signal: AbortSignal }> = []
    const resolver = resolverTouches(calls)
    const ctx = new Context()
    ctx.provide('sessionReferenceResolver' as never, resolver as never)
    const forwarded: string[] = []
    const restore = installMirroredSessionReferences(ctx as never, {
      mirrorFor: (id: string) => (id === 'session-mirror' ? { hostId: 'h1', remoteSessionId: 'remote-1' } : undefined),
    }, {
      // Structural double with only `agentFor`: absent supportsAgent skips the capability gate.
      agentFor: (_hostId: string) => ({
        async sessionReferenceCandidates(remoteSessionId: string) {
          forwarded.push(remoteSessionId)
          return { candidates: [] }
        },
      }),
    })
    try {
      assert.deepEqual(await resolver.remoteExportCandidates({ id: 'session-mirror' }, '', new AbortController().signal), [])
      assert.deepEqual(forwarded, ['remote-1'])
      assert.equal(calls.length, 0)
    } finally {
      restore()
    }
  })

  it('folds a failed remote read into an empty list without falling back to local shadows or throwing', async () => {
    const calls: Array<{ agent: unknown; query: string; signal: AbortSignal }> = []
    const resolver = resolverTouches(calls)
    const ctx = new Context()
    ctx.provide('sessionReferenceResolver' as never, resolver as never)
    const restore = installMirroredSessionReferences(ctx as never, {
      mirrorFor: (id: string) => (id === 'session-mirror' ? { hostId: 'host-test', remoteSessionId: 'session-remote-mirror' } : undefined),
    }, {
      agentFor: () => ({
        async sessionReferenceCandidates() {
          throw new Error('the host is connected but the resolver failed')
        },
      }),
      supportsAgent: () => true,
    })
    try {
      const signal = new AbortController().signal
      const answer = await resolver.remoteExportCandidates({ id: 'session-mirror' }, 'des', signal)
      assert.deepEqual(answer, [], 'a remote failure is an empty menu for the mirror, not a local-shadow fallback')
      assert.equal(JSON.stringify(answer).includes('dsh-session:'), false)
      assert.equal(calls.length, 0, 'the local resolver is never consulted for the mirror')

      // agentFor itself throwing (host disconnected) is the same fail-safe.
      restore()
      const restoreDisconnected = installMirroredSessionReferences(ctx as never, {
        mirrorFor: (id: string) => (id === 'session-mirror' ? { hostId: 'host-test', remoteSessionId: 'session-remote-mirror' } : undefined),
      }, {
        agentFor: () => { throw new Error('host/not-connected') },
        supportsAgent: () => true,
      })
      try {
        assert.deepEqual(
          await resolver.remoteExportCandidates({ id: 'session-mirror' }, '', new AbortController().signal),
          [],
        )
        assert.equal(calls.length, 0)
        // A local Session still delegates even when the host port throws.
        assert.deepEqual(
          await resolver.remoteExportCandidates({ id: 'session-local-only' }, '', new AbortController().signal),
          [LOCAL_SHADOW],
        )
        assert.equal(calls.length, 1)
      } finally {
        restoreDisconnected()
      }
    } finally {
      restore()
    }
  })

  it('restores the decorated method after forwarding was installed with a host port', async () => {
    const ctx = new Context()
    const original = async (_agent: unknown, _query: string, _signal: AbortSignal) => ['stock' as unknown]
    const resolver = { remoteExportCandidates: original }
    ctx.provide('sessionReferenceResolver' as never, resolver as never)
    const restore = installMirroredSessionReferences(ctx as never, {
      mirrorFor: (id: string) => (id === 'm' ? { hostId: 'h', remoteSessionId: 'r' } : undefined),
    }, {
      agentFor: () => ({
        async sessionReferenceCandidates() {
          return { candidates: [REMOTE_CANDIDATE] }
        },
      }),
      supportsAgent: () => true,
    })
    assert.notEqual(resolver.remoteExportCandidates, original)
    assert.deepEqual(
      await resolver.remoteExportCandidates({ id: 'm' }, '', new AbortController().signal),
      [REMOTE_CANDIDATE],
    )
    restore()
    assert.equal(resolver.remoteExportCandidates, original, 'restore puts back the decorated method itself')
    assert.deepEqual(await resolver.remoteExportCandidates({ id: 'm' }, '', new AbortController().signal), ['stock'])
  })
})

describe('real mirror fixture exposes no local shadow id from the candidate adapter', () => {
  it('answers empty for the mirrored parent and its local id', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      // A resolver that would leak the local shadow Sessions if it were ever
      // consulted for a mirror: the adapter must not call it at all.
      let consulted = 0
      const resolver = {
        async remoteExportCandidates(_agent: unknown, _query: string, _signal: AbortSignal) {
          consulted += 1
          return [
            { sessionId: f.childSessionId, mention: `@[child](dsh-session:${Buffer.from(JSON.stringify(f.childSessionId)).toString('base64url')})` },
            { sessionId: f.localSessionId, mention: `@[parent](dsh-session:${Buffer.from(JSON.stringify(f.localSessionId)).toString('base64url')})` },
          ]
        },
      }
      const ctx = new Context()
      ctx.provide('sessionReferenceResolver' as never, resolver as never)
      const restore = installMirroredSessionReferences(ctx as never, f.mirrors)
      try {
        for (const id of [f.localSessionId, f.childSessionId]) {
          const answer = await resolver.remoteExportCandidates({ id }, 'child', new AbortController().signal)
          assert.deepEqual(answer, [], `a mirrored Session ${id} gets no local shadow candidates`)
          const raw = JSON.stringify(answer)
          assert.equal(raw.includes(f.localSessionId), false)
          assert.equal(raw.includes(f.childSessionId), false)
          assert.equal(raw.includes('dsh-session:'), false)
        }
        assert.equal(consulted, 0, 'the local resolver is never consulted for a mirror')
        // The same registry still delegates an id it does not mirror.
        assert.equal((await resolver.remoteExportCandidates({ id: 'session-local-only' }, '', new AbortController().signal)).length, 2)
        assert.equal(consulted, 1)
      } finally {
        restore()
      }
    } finally {
      await f.teardown()
    }
  })
})

describe('UNC and directory @ references on a mirrored Session', () => {
  it('recognizes an unquoted UNC path as a local absolute path, and keeps it intact on every platform', () => {
    const unc = String.raw`\\server\share\notes.md`
    assert.deepEqual(
      localPathReferences(`@${unc} summarise`, 'win32').map(reference => reference.path),
      [unc],
      'the Desktop composer emits a UNC path without spaces unquoted; it must still be recognized',
    )
    assert.deepEqual(
      localPathReferences(`@"${unc}"`, 'win32').map(reference => reference.path),
      [unc],
      'the quoted spelling still works and is not returned twice',
    )
    // A bare double-backslash token is not a path to forward.
    assert.deepEqual(localPathReferences('@\\\\ alone', 'win32').map(reference => reference.path), [], 'a bare UNC prefix is not a file request')
    // A POSIX-looking or drive-letter token is unchanged by the new arm. The
    // parser returns groups in pattern order (quoted, drive, UNC, POSIX), so a
    // drive letter precedes a POSIX absolute path in one text.
    assert.deepEqual(localPathReferences('@/srv/a @C:\\b', 'linux').map(reference => reference.path), ['C:\\b', '/srv/a'])
  })

  async function mountedUnc(localFiles: import('../../src/mirror/service.ts').MirrorLocalFiles) {
    const test = harness(undefined, localFiles)
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    await test.service.start()
    const record = Object.values((await test.state()).sessions)
      .find(entry => entry.remoteSessionId === parent.sessionId)
    assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
    const agent = test.liveAgents.get(record.localSessionId)
    assert.ok(agent !== undefined, 'the fixture must mount an Agent for it')
    return { ...test, record, agent }
  }

  it('forwards an unquoted desktop-style UNC reference as bytes instead of leaking its path to the remote', async () => {
    const unc = String.raw`\\fileserver\drop\spec.txt`
    const bytes = Buffer.from('UNC payload\n')
    const asked: string[] = []
    const test = await mountedUnc({
      stat: async path => { asked.push(path); return { isFile: () => true, isDirectory: () => false, size: bytes.byteLength } },
      readFile: async () => bytes,
    })
    const settle = () => new Promise(resolve => setTimeout(resolve, 100))
    try {
      test.agent.send({ role: 'user', content: [{ type: 'text', text: `@${unc} read this` }] })
      await settle()
      assert.deepEqual(asked, [unc], 'the UNC spelling reaches the local read unchanged')
      assert.equal(test.prompts.length, 1, 'the prompt is forwarded')
      assert.equal(test.prompts[0]?.text, '[spec.txt] read this', 'the raw UNC path is replaced by the display name')
      const file = test.prompts[0]?.content?.find(part => part.type === 'file') as { data?: string; name?: string } | undefined
      assert.equal(file?.data, bytes.toString('base64'), 'the bytes travel as a file part')
      assert.equal(file?.name, 'spec.txt')
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })

  it('refuses a local directory reference with a named, locally localized error and sends nothing', async () => {
    // rc5's Desktop composer turns a picked/dropped folder into `@"C:\path\dir/"`;
    // the mirror cannot forward a directory and must say so locally (and the
    // localized copy now says mirrors forward file references only), instead of
    // letting a generic `local path is a directory` reach the remote.
    // Trailing separator, as `formatFileMention` emits for a folder; spelled via
    // concatenation because a raw template cannot end in a backslash.
    const folder = String.raw`C:\Users\alice\docs` + '\\'
    const test = await mountedUnc({
      stat: async () => ({ isFile: () => false, isDirectory: () => true, size: 0 }),
      readFile: async () => { throw new Error('a directory is never read') },
    })
    const settle = () => new Promise(resolve => setTimeout(resolve, 100))
    try {
      test.agent.send({ role: 'user', content: [{ type: 'text', text: `@"${folder}" summarise this folder` }] })
      await settle()
      assert.equal(test.prompts.length, 0, 'a local directory reference must not be forwarded')
      const notice = (test.service.takeNotices() as readonly {
        kind: string
        ui?: { key: string; params?: Record<string, unknown> }
      }[]).find(item => item.kind === 'mirrorPromptFailed')
      assert.ok(notice !== undefined, 'the refusal reaches the client notice channel')
      assert.equal(notice.ui?.key, 'error.mirrorLocalPathIsDirectory')
      assert.equal(notice.ui?.params?.path, folder)
      assert.equal(String(notice.ui?.key).includes('TooLarge'), false)
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })
})

describe('replayed preset switch announces the Host-level agent-preset/selected', () => {
  it('emits the local mirror id and replayed preset once, and ignores malformed data', async () => {
    const f = await mirroredNamespaceFixture()
    const heard: Array<{ sessionId: string; preset: string }> = []
    f.ctx.on('agent-preset/selected' as never, ((sessionId: string, preset: string) => {
      heard.push({ sessionId, preset })
    }) as never)
    try {
      f.pushEvent({
        seq: 5,
        type: 'agent-preset/selected',
        data: { agentPreset: 'plan' },
      })
      await f.poll()
      // The replay is keyed by the *local* mirror Session id, not the remote
      // one, because rc5 client caches are keyed by the displayed Session id.
      assert.deepEqual(heard, [{ sessionId: f.localSessionId, preset: 'plan' }])
      // A malformed payload does not announce a nonsense switch.
      f.pushEvent({ seq: 6, type: 'agent-preset/selected', data: { agentPreset: '' } })
      f.pushEvent({ seq: 7, type: 'agent-preset/selected', data: {} })
      await f.poll()
      assert.equal(heard.length, 1, 'empty or missing presets are ignored')
    } finally {
      await f.teardown()
    }
  })
})
