import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { registerHostApi } from '../../src/host-api/handler.ts'
import type { RemoteHostsService } from '../../src/service.ts'
import { deferred, removalFixture } from '../support/workspace-removal-fixture.ts'

function timeout<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error('fixture operation timed out')), 5000)
    timer.unref()
  })])
}

describe('local remote-workspace removal', () => {
  it('leaves approvals for a removed mirror pending instead of denying remote work', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      await f.registry.delete(f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!)
      await f.requestApproval(f.host.id, { id: 'removed-approval', sessionId: 'remote-session', toolName: 'shell' })
      assert.deepEqual(f.answers, [])
      await f.requestApproval(f.host.id, { id: 'unknown-approval', sessionId: 'unknown-session', toolName: 'shell' })
      // Unknown Sessions wait for their mirror instead of being denied.
      assert.deepEqual(f.answers, [])
    } finally { await f.close() }
  })

  it('does not forward a pending local approval result after its workspace is removed', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const entered = deferred<void>()
    const outcome = deferred<string>()
    const off = f.ctx.on('approval/request' as never, (() => {
      entered.resolve()
      return outcome.promise
    }) as never, { global: true } as never)
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(localId)
      f.service.reportVisibleSession(localId)
      await f.requestApproval(f.host.id, { id: 'pending-approval', sessionId: 'remote-session', toolName: 'shell' })
      await timeout(entered.promise)
      await f.registry.delete(f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!)
      outcome.resolve('unavailable')
      await new Promise(done => setImmediate(done))
      assert.deepEqual(f.answers, [])
    } finally { outcome.resolve('unavailable'); off(); await f.close() }
  })

  it('does not require the workspace registry while forwarding an existing approval', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(localId)
      f.service.reportVisibleSession(localId)
      f.ctx.reflect.set('workspaceRegistry', undefined as never)
      await f.requestApproval(f.host.id, { id: 'active-approval', sessionId: 'remote-session', toolName: 'shell' })
      assert.deepEqual(f.answers, [{ hostId: f.host.id, requestId: 'active-approval', outcome: 'unavailable' }])
    } finally { f.ctx.reflect.set('workspaceRegistry', f.registry as never); await f.close() }
  })

  it('restores a removed workspace when explicit re-add returns a new remote id at the same path', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const oldId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const anchor = f.rows.get(oldId)!.path
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.registry.delete(oldId)
      const replacement = { ...f.workspace, workspaceId: 'replacement-project' }
      f.setWorkspaces([replacement])
      f.setCatalog([{ sessionId: 'remote-session', workspaceId: replacement.workspaceId, cwd: replacement.path,
        createdAt: '2026-01-01T00:00:00.000Z', live: true, eventCount: 1 }])
      await f.service.sync()
      assert.equal(f.rows.size, 0)
      await f.add(f.host.id, replacement)
      assert.equal(f.rows.size, 1)
      assert.equal([...f.rows.values()][0]!.path, anchor)
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), localId)
      const state = await f.state()
      assert.equal(state.workspaces[`${f.host.id}:${f.workspace.workspaceId}`], undefined)
      assert.equal(state.workspaces[`${f.host.id}:${replacement.workspaceId}`].removed, false)
    } finally { await f.close() }
  })

  it('stops subscriptions without cancelling remote work and does not recreate on discovery', async () => {
    const f = await removalFixture()
    try {
      await f.service.start()
      const id = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      const staleAgent = f.agents.get(localId)!
      const native = await f.registry.create('/srv/native-local', 'local')
      const otherId = f.service.localWorkspaceId(f.hostB.id, f.workspace.workspaceId)!
      await f.registry.delete(id)
      const archiveDeadline = Date.now() + 2_000
      while (f.effects.archives === 0 && Date.now() < archiveDeadline) {
        await new Promise<void>(done => setTimeout(done, 5))
      }
      assert.equal(f.effects.aborts, 2)
      assert.equal(f.agents.has(localId), false)
      await f.service.sync()
      await f.service.sync()
      assert.equal(f.rows.has(id), false)
      assert.equal(f.rows.has(otherId), true)
      assert.equal(f.rows.has(native.id), true)
      assert.equal(f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId), undefined)
      assert.equal(await f.service.ensureRemoteSession(f.host.id, 'remote-session'), undefined)
      staleAgent.cancel()
      staleAgent.send({ role: 'user', content: [{ type: 'text', text: 'must stay detached' }] })
      await Promise.resolve()
      assert.equal(f.effects.cancellations, 0)
      assert.equal(f.effects.prompts, 0)
      assert.equal(f.effects.archives > 0, true)
      assert.equal(f.sessions.has(localId), true)
      await f.service.dispose()
      const state = await f.state()
      assert.equal(state.workspaces[`${f.host.id}:${f.workspace.workspaceId}`].removed, true)
    } finally { await f.close() }
  })

  it('persists removal across restart and explicit re-add reuses history and replays the completed suffix', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const id = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      const session = f.sessions.get(localId)!
      const staleAgent = f.agents.get(localId)!
      await f.registry.delete(id)
      const snapshot = f.snapshots.get('remote-session')!
      snapshot.events.push({ seq: 1, type: 'turn/end', time: 0, data: { turn: 1, reason: { kind: 'completed' } } })
      snapshot.cursor = 2
      snapshot.live = false
      f.setCatalog([{ sessionId: 'remote-session', workspaceId: f.workspace.workspaceId, cwd: f.workspace.path,
        createdAt: '2026-01-01T00:00:00.000Z', live: false, eventCount: 2 }])
      await f.restart()
      assert.equal(f.rows.size, 0)
      const reads = f.effects.snapshots
      await f.service.sync()
      assert.equal(f.effects.snapshots, reads)
      await f.add()
      assert.equal(f.rows.size, 1)
      assert.equal(f.effects.unarchives > 0, true)
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), localId)
      assert.equal(f.sessions.size, 1)
      assert.deepEqual(session.snapshotEvents().map(event => event.type), ['turn/start', 'turn/end'])
      assert.equal(f.agents.has(localId), true)
      staleAgent.cancel()
      staleAgent.send({ content: [{ type: 'text', text: 'stale' }] })
      await Promise.resolve()
      assert.equal(f.effects.cancellations, 0)
      assert.equal(f.effects.prompts, 0)
      await f.service.sync()
      assert.equal(session.seq, 2, 'catalog reconciliation must not replay the suffix twice')
    } finally { await f.close() }
  })

  it('recognizes a deletion made while the plugin was stopped', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const id = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      await f.service.dispose()
      await f.registry.delete(id)
      await f.restart()
      assert.equal(f.rows.size, 0)
      assert.equal(f.agents.size, 0)
      assert.equal(f.service.isWorkspaceRemoved(f.host.id, f.workspace.workspaceId), true)
      await f.add()
      assert.equal(f.rows.size, 1)
    } finally { await f.close() }
  })

  it('archives sessions when the persisted removal predates archival', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const id = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.registry.delete(id)
      const archiveDeadline = Date.now() + 2_000
      while (f.effects.archives === 0 && Date.now() < archiveDeadline) {
        await new Promise<void>(done => setTimeout(done, 5))
      }
      assert.equal(f.effects.archives > 0, true)
      assert.equal(f.archivedSessionIds.includes(localId), true)
      // The state an install older than archival left behind: the removal is
      // persisted, but its Sessions were never archived. Startup has to repair
      // exactly this, which is what `#archiveRemovedSessions` exists for.
      f.archivedSessionIds.length = 0
      f.effects.archives = 0
      await f.restart()
      assert.equal(f.effects.archives > 0, true, 'startup must archive the orphaned mirrors')
      assert.equal(f.archivedSessionIds.includes(localId), true)
    } finally { await f.close() }
  })

  it('ignores unrelated changes and a native deletion that rolls back before durability', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const id = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const row = f.rows.get(id)!
      f.ctx.emit('domain/changed', { domain: 'workspace', table: '', key: '', operation: 'put',
        value: { pendingMutation: { operation: 'delete', workspaceId: id } } })
      f.rows.delete(id) // The native registry temporarily unpublishes before the backend resolves.
      await f.service.sync()
      assert.equal(f.service.isWorkspaceRemoved(f.host.id, f.workspace.workspaceId), false)
      f.rows.set(id, row)
      f.ctx.emit('domain/changed', { domain: 'workspace', table: '', key: '', operation: 'put', value: {} })
      f.ctx.emit('domain/changed', { domain: 'other', table: 'workspaces', key: id, operation: 'deleted' })
      await f.service.sync()
      assert.equal(f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId), id)
      assert.equal(f.agents.size, 1)
    } finally { await f.close() }
  })

  it('does not mount a mirror from a snapshot completing after local removal', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const gate = deferred<void>()
    const entered = deferred<void>()
    f.gateSnapshots(gate.promise, () => entered.resolve())
    try {
      const start = f.service.start()
      await timeout(entered.promise)
      const id = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      await f.registry.delete(id)
      gate.resolve()
      await timeout(start)
      assert.equal(f.agents.size, 0)
      assert.equal(f.sessions.size, 0)
      assert.equal(f.rows.size, 0)
    } finally { gate.resolve(); await f.close() }
  })

  it('keeps a newly seeded local history mapped when removal races its first flush', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const gate = deferred<void>()
    const entered = deferred<void>()
    f.gateFlush(gate.promise, () => entered.resolve())
    try {
      const start = f.service.start()
      await timeout(entered.promise)
      const [localId] = f.sessions.keys()
      await f.registry.delete(f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!)
      gate.resolve()
      await timeout(start)
      assert.equal(f.agents.size, 0)
      await f.restart()
      await f.add()
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), localId)
      assert.equal(f.sessions.size, 1)
    } finally { gate.resolve(); await f.close() }
  })

  it('drops an in-flight poll result and late stream frames after removal', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const streamGate = deferred<void>()
    f.gateEvents(streamGate.promise)
    const pollGate = deferred<void>()
    const entered = deferred<void>()
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      const session = f.sessions.get(localId)!
      f.gateSnapshots(pollGate.promise, () => entered.resolve())
      await timeout(entered.promise)
      const snapshot = f.snapshots.get('remote-session')!
      snapshot.events.push({ seq: 1, type: 'turn/end', time: 0, data: { turn: 1 } })
      snapshot.cursor = 2
      await f.registry.delete(f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!)
      streamGate.resolve()
      pollGate.resolve()
      await new Promise(done => setImmediate(done))
      assert.equal(session.seq, 1)
      assert.equal(f.agents.size, 0)
      assert.equal(f.effects.cancellations, 0)
    } finally { pollGate.resolve(); streamGate.resolve(); await f.close() }
  })

  it('mirrors an unattributed Session under Ungrouped and moves it when the host attributes it', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    f.setWorkspaces([])
    const parent = { sessionId: 'remote-session', workspaceId: null, cwd: f.workspace.path,
      createdAt: '2026-01-01T00:00:00.000Z', live: true, eventCount: 1 }
    const child = { ...parent, sessionId: 'child-session', workspaceId: f.workspace.workspaceId,
      origin: 'subagent' as const, parentSession: parent.sessionId }
    f.setCatalog([parent, child])
    f.snapshots.set(child.sessionId, { ...f.snapshots.get(parent.sessionId)!, sessionId: child.sessionId,
      events: [{ seq: 0, type: 'subagent/descriptor', time: 0, data: { version: 3 } }], cursor: 1 })
    try {
      await f.service.start()
      // No local workspace row is invented for the unattributed Session: it
      // appears in the sidebar's Ungrouped bucket and owns only an ungrouped home.
      assert.equal(f.rows.size, 0)
      const localId = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(localId !== undefined)
      assert.ok(Object.values((await f.state()).workspaces).some(record => (record as { kind?: string }).kind === 'ungrouped'))
      // The host now attributes it and registers the workspace: the same local
      // projection moves under the host's own row rather than being duplicated.
      f.setWorkspaces([f.workspace])
      f.setCatalog([{ ...parent, workspaceId: f.workspace.workspaceId }, child])
      await f.service.sync()
      assert.equal(f.rows.size, 1)
      const localIds = [...f.sessions.keys()]
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), localId)
      assert.equal(f.agents.size, 2)
      assert.equal(f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId), [...f.rows.keys()][0])
      await f.service.sync()
      assert.deepEqual([...f.sessions.keys()], localIds, 'a second pass does not duplicate history')
    } finally { await f.close() }
  })

  it('does not mirror a removed workspace session whose cwd is a subdirectory', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const id = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      await f.registry.delete(id)
      const cwd = `${f.workspace.path}/sub`
      f.setCatalog([{ sessionId: 'sub-session', workspaceId: f.workspace.workspaceId, cwd,
        createdAt: '2026-01-01T00:00:00.000Z', live: true, eventCount: 1 }])
      f.snapshots.set('sub-session', { hostId: f.host.id, sessionId: 'sub-session', workspaceId: f.workspace.workspaceId,
        cwd, cursor: 1, live: true, truncated: false, events: [] })
      await f.service.sync()
      assert.equal(f.rows.size, 0)
      assert.equal(f.service.localSessionId(f.host.id, 'sub-session'), undefined)
    } finally { await f.close() }
  })

  it('still mirrors an active workspace whose directory sits below a removed ancestor workspace', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const parent = {
      workspaceId: 'remote-home', path: '/srv/home', title: 'home',
      sessionIds: [], archivedSessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const child = {
      workspaceId: 'remote-project', path: '/srv/home/project', title: 'project',
      sessionIds: ['child-session'], archivedSessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    f.setWorkspaces([parent])
    f.setCatalog([])
    try {
      await f.service.start()
      const parentLocalId = f.service.localWorkspaceId(f.host.id, parent.workspaceId)!
      f.setWorkspaces([child])
      f.setCatalog([{
        sessionId: 'child-session', workspaceId: child.workspaceId, cwd: child.path,
        createdAt: '2026-01-01T00:00:00.000Z', live: true, eventCount: 1,
      }])
      f.snapshots.set('child-session', {
        hostId: f.host.id, sessionId: 'child-session', workspaceId: child.workspaceId, cwd: child.path,
        cursor: 1, live: true, truncated: false,
        events: [{ seq: 0, type: 'turn/start', time: 0, data: { turn: 1 } }],
      })
      // The parent row disappears locally while the child remains an active
      // remote workspace; the child's session must not be caught by the
      // removed parent's directory prefix.
      await f.registry.delete(parentLocalId)
      await f.service.sync()
      assert.equal(f.service.isWorkspaceRemoved(f.host.id, parent.workspaceId), true)
      const localId = f.service.localSessionId(f.host.id, 'child-session')
      assert.ok(localId !== undefined, 'the active child workspace session is mirrored')
      assert.equal(f.sessions.has(localId), true)
      assert.equal(f.agents.has(localId), true)
    } finally { await f.close() }
  })

  it('keeps plugin-owned test hiding reversible without recording a user removal', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const manifest = join(f.stateDir, 'test-visibility.json')
      await writeFile(manifest, JSON.stringify({ hiddenPaths: [f.workspace.path] }))
      await f.service.sync()
      assert.equal(f.rows.size, 0)
      assert.equal(f.service.isWorkspaceRemoved(f.host.id, f.workspace.workspaceId), false)
      await writeFile(manifest, JSON.stringify({ hiddenPaths: [] }))
      await f.service.sync()
      assert.equal(f.rows.size, 1)
    } finally { await f.close() }
  })

  it('rejects session creation for a removed workspace before writing to the remote', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    let fetch!: (request: Request) => Promise<Response>
    let creates = 0
    f.ctx.provide('connection', { fetch: { register: (route: { fetch: typeof fetch }) => {
      fetch = route.fetch
      return async () => {}
    } } } as never)
    const dispose = registerHostApi(f.ctx, { createSession: async () => { creates++; return { sessionId: 'created' } } } as unknown as RemoteHostsService, f.service)
    try {
      await f.service.start()
      await f.registry.delete(f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!)
      const response = await fetch(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST', body: JSON.stringify({ endpoint: 'host/session/create',
          payload: { hostId: f.host.id, workspaceId: f.workspace.workspaceId } }),
      }))
      const result = await response.json() as { ok: false; error: { code: string; message: string } }
      assert.equal(result.ok, false)
      assert.equal(result.error.code, 'request/invalid')
      assert.match(result.error.message, /Add it again/)
      const subResponse = await fetch(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST', body: JSON.stringify({ endpoint: 'host/session/create',
          payload: { hostId: f.host.id, cwd: `${f.workspace.path}/sub` } }),
      }))
      const subResult = await subResponse.json() as { ok: false; error: { code: string; message: string } }
      assert.equal(subResult.ok, false)
      assert.equal(subResult.error.code, 'request/invalid')
      assert.match(subResult.error.message, /Add it again/)
      assert.equal(creates, 0)
    } finally { await dispose(); await f.close() }
  })

})

/**
 * A read-only question must not retire anything.
 *
 * `#workspaceRemoved` is read from `mirrorState` (the Settings page, once per poll),
 * `localWorkspaceId`, `mirroredWorkspaces` and the routing predicates — all
 * synchronous, all expecting an answer. It used to schedule `#retireWorkspace` from
 * inside itself, so a Settings poll could fire the archive RPCs and a `#save()`
 * inside a GET request's microtask. Reads answer the question; the reconciliation
 * passes (`#syncHost`, `#pruneDetachedSessions`) are what act on it.
 */
describe('a host removed from the registry', () => {
  it('retires its mirrors instead of leaving rows nothing can open', async () => {
    // `HostsService.remove()` drops the record, the runtime and the tunnel; it never
    // reaches into `mirrors.json`. So the workspace and Session rows this host owned
    // stayed behind, drawn by the sidebar, and opening one did nothing at all: the
    // mount looks the host up, finds nothing, and returns false without an error.
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localWorkspaceId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const localSessionId = f.service.localSessionId(f.host.id, 'remote-session')!
      assert.equal(
        f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path),
        'active',
        'the mirror starts out usable',
      )

      f.setRoster([f.hostB])
      await f.service.sync()

      assert.equal(
        f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path),
        'removed',
        'the mirror of a removed host is retired, not left active',
      )
      assert.equal(
        f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId),
        undefined,
        'and its local row is gone, so the sidebar stops drawing it',
      )
      assert.equal(
        f.archivedSessionIds.includes(localSessionId),
        true,
        'the Session is archived rather than deleted: the transcript is still the user\'s',
      )
      assert.equal(
        f.registry.get(localWorkspaceId as never),
        undefined,
        'the registry no longer holds the row either',
      )
    } finally { await f.close() }
  })

  it('keeps the record, so re-adding the same destination finds its history', async () => {
    // `hostIdFor` hashes the canonical destination, so re-adding a host returns the
    // same id. Deleting the records would make that return a mirror with no history,
    // which is why a removal retires rather than erases.
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      f.setRoster([f.hostB])
      await f.service.sync()
      assert.equal(f.service.isWorkspaceRemoved(f.host.id, f.workspace.workspaceId), true)

      // The record survived, and that is what the explicit re-add matches on. The
      // event is the production entry point — `HostsService.createWorkspace` fires
      // it — so driving it is what proves the restore path still finds the row.
      f.setRoster([f.host, f.hostB])
      await f.ctx.parallel('dsh-waypoint/workspace-added' as never, f.host.id, f.workspace as never)
      assert.equal(
        f.service.isWorkspaceRemoved(f.host.id, f.workspace.workspaceId),
        false,
        'the restored host reuses the retirement it left behind',
      )
    } finally { await f.close() }
  })
})

describe('a removal an offline delete left behind', () => {
  it('is answered by a read, and retired by a sync pass', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const id = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.service.dispose()
      await f.registry.delete(id)
      f.archivedSessionIds.length = 0
      f.effects.archives = 0
      // A restart with the host offline: `start()`'s own sync pass skips a
      // disconnected host, so the deletion is exactly the state a read may discover
      // and must not act on.
      f.host.phase = 'disconnected'
      await f.restart()
      assert.equal(f.effects.archives, 0, 'an offline host reconciles nothing at startup')

      assert.equal(
        f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path),
        'removed',
        'the Settings page still learns that the workspace is gone',
      )
      // The side effect this replaces was `void this.#retireWorkspace(...)`, so the
      // archive lands on a later microtask: waiting is what makes the assertion
      // mean "the read did not start one" rather than "it had not got there yet".
      await new Promise<void>(done => setTimeout(done, 150))
      assert.equal(f.effects.archives, 0, 'answering the question archives nothing')

      // The next pass over the host is what persists the removal.
      f.host.phase = 'connected'
      await f.service.sync()
      const deadline = Date.now() + 2_000
      while (f.effects.archives === 0 && Date.now() < deadline) {
        await new Promise<void>(done => setTimeout(done, 5))
      }
      assert.equal(f.effects.archives > 0, true, 'the reconciliation pass retires the workspace')
      assert.equal(f.archivedSessionIds.includes(localId), true, 'and archives its mirror')
    } finally { await f.close() }
  })
})
