/**
 * The Settings page's workspace actions, end to end below the browser.
 *
 * Three facts are worth more than the endpoints themselves:
 *
 * - a manual sync reports *why* it added nothing, because "0 added" is the honest
 *   answer for a host whose workspaces the user removed and is indistinguishable
 *   from a pass that never ran;
 * - removing a registration on the host retires the local mirror without touching
 *   the remote directory or session logs, and the removal is sticky until an
 *   explicit add;
 * - a Session the host archived is still mirrored — its history is the user's —
 *   but using it says so instead of failing at the first prompt.
 *
 * @module test/workspace-actions
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import type { RemoteSessionSummary, RemoteWorkspace } from '@dsh-waypoint/protocol'
import { HostStore } from '../../src/hosts/store.ts'
import { resolveConfig } from '../../src/config.ts'
import { registerHostApi } from '../../src/host-api/handler.ts'
import { RemoteHostsService } from '../../src/service.ts'
import { LocalError } from '../../src/errors.ts'
import { removalFixture } from '../support/workspace-removal-fixture.ts'

/** One user message in the shape the façade's `send` receives. */
function summary(sessionId: string, workspaceId: string, cwd: string): RemoteSessionSummary {
  return {
    sessionId,
    workspaceId,
    cwd,
    createdAt: '2026-01-02T00:00:00.000Z',
    live: true,
    eventCount: 1,
  }
}

function snapshotFor(hostId: string, sessionId: string, workspaceId: string, cwd: string) {
  return {
    hostId,
    sessionId,
    workspaceId,
    cwd,
    cursor: 1,
    live: true,
    truncated: false,
    events: [{ seq: 0, type: 'turn/start', time: 0, data: { turn: 1 } }],
  }
}

/** Let the queued prompt rejection settle its notice. */
describe('manual reconciliation', () => {
  it('rebuilds every kept workspace and reports rebuilt counts instead of net additions', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const other: RemoteWorkspace = {
      workspaceId: 'remote-other',
      path: '/srv/other',
      title: 'other',
      sessionIds: ['remote-session-2'],
      archivedSessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    try {
      await f.service.start()
      const beforeFirst = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(beforeFirst !== undefined)
      const first = await f.service.syncHostNow(f.host.id)
      const afterFirst = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(afterFirst !== undefined)
      assert.notEqual(afterFirst, beforeFirst, 'a kept workspace is rebuilt, not left untouched')
      assert.equal(first.workspaces, 1)
      assert.equal(first.sessions, 1)
      assert.equal(first.rebuiltWorkspaces, 1)
      assert.equal(first.rebuiltSessions, 1)
      assert.deepEqual(first.skipped, { removedWorkspaces: 0, hiddenWorkspaces: 0 })
      assert.equal('addedWorkspaces' in first, false)
      assert.equal('addedSessions' in first, false)

      f.setWorkspaces([f.workspace, other])
      f.setCatalog([summary('remote-session', f.workspace.workspaceId, f.workspace.path), summary('remote-session-2', other.workspaceId, other.path)])
      f.snapshots.set('remote-session-2', snapshotFor(f.host.id, 'remote-session-2', other.workspaceId, other.path))
      const second = await f.service.syncHostNow(f.host.id)
      assert.equal(second.workspaces, 2)
      assert.equal(second.sessions, 2)
      assert.equal(second.rebuiltWorkspaces, 2)
      assert.equal(second.rebuiltSessions, 2)
      assert.notEqual(f.service.localSessionId(f.host.id, 'remote-session'), afterFirst)
    } finally { await f.close() }
  })

  it('refuses a disconnected host and a profile with mirroring switched off', async () => {
    const f = await removalFixture()
    await f.service.start()
    f.host.phase = 'disconnected'
    try {
      await assert.rejects(f.service.syncHostNow(f.host.id), (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'host/not-connected')
        return true
      })
    } finally { await f.close() }

    const off = await removalFixture(undefined, { mirrorRemote: false })
    off.hostB.phase = 'disconnected'
    try {
      await off.service.start()
      await assert.rejects(off.service.syncHostNow(off.host.id), (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'request/invalid')
        assert.equal(error.ui?.key, 'error.mirrorDisabled')
        return true
      })
    } finally { await off.close() }
  })
})

describe('what manual sync resets and what it skips', () => {
  it('rebuilds kept workspaces while skipping removed and hidden ones, and ignores the local archive set', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const hidden: RemoteWorkspace = {
      workspaceId: 'remote-hidden', path: '/srv/hidden', title: 'hidden', sessionIds: ['hidden-session'], archivedSessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const removed: RemoteWorkspace = {
      workspaceId: 'remote-removed', path: '/srv/removed', title: 'removed', sessionIds: ['removed-session'], archivedSessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    f.setWorkspaces([f.workspace, hidden, removed])
    f.setCatalog([
      summary('remote-session', f.workspace.workspaceId, f.workspace.path),
      summary('hidden-session', hidden.workspaceId, hidden.path),
      summary('removed-session', removed.workspaceId, removed.path),
    ])
    f.snapshots.set('hidden-session', snapshotFor(f.host.id, 'hidden-session', hidden.workspaceId, hidden.path))
    f.snapshots.set('removed-session', snapshotFor(f.host.id, 'removed-session', removed.workspaceId, removed.path))
    try {
      await f.service.start()
      const oldKeptSession = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(oldKeptSession !== undefined)
      const removedLocalWorkspace = f.service.localWorkspaceId(f.host.id, removed.workspaceId)
      assert.ok(removedLocalWorkspace !== undefined)
      await f.registry.delete(removedLocalWorkspace)
      await writeFile(join(f.stateDir, 'test-visibility.json'), JSON.stringify({
        hiddenPaths: [],
        hiddenWorkspaceIds: [hidden.workspaceId],
      }))
      // A legacy local archive entry must not keep a remote-active Session out.
      f.archivedSessionIds.push(oldKeptSession)

      const result = await f.service.syncHostNow(f.host.id)
      const fresh = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(fresh !== undefined)
      assert.notEqual(fresh, oldKeptSession)
      assert.equal(f.archivedSessionIds.includes(fresh), false)
      assert.equal(result.rebuiltWorkspaces, 1)
      assert.equal(result.rebuiltSessions, 1)
      assert.equal(result.workspaces, 1)
      assert.equal(result.sessions, 1)
      assert.deepEqual(result.skipped, { removedWorkspaces: 1, hiddenWorkspaces: 1 })
      assert.equal(f.service.localSessionId(f.host.id, 'hidden-session'), undefined)
      assert.equal(f.service.localSessionId(f.host.id, 'removed-session'), undefined)
      assert.equal(f.service.mirrorState(f.host.id, removed.workspaceId, removed.path), 'removed')
      assert.equal(f.service.localWorkspaceId(f.host.id, hidden.workspaceId), undefined)
      assert.equal(f.effects.archives, 0)
      assert.equal(f.effects.unarchives, 0)
    } finally { await f.close() }
  })

  it('leaves automatic reconciliation incremental', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(localId !== undefined)
      await f.service.sync()
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), localId,
        'the periodic pass must keep a healthy shadow instead of resetting it')
    } finally { await f.close() }
  })

  it('single-workspace restore leaves other healthy workspaces untouched', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const other: RemoteWorkspace = {
      workspaceId: 'remote-other', path: '/srv/other', title: 'other', sessionIds: ['remote-session-2'], archivedSessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    f.setWorkspaces([f.workspace, other])
    f.setCatalog([
      summary('remote-session', f.workspace.workspaceId, f.workspace.path),
      summary('remote-session-2', other.workspaceId, other.path),
    ])
    f.snapshots.set('remote-session-2', snapshotFor(f.host.id, 'remote-session-2', other.workspaceId, other.path))
    try {
      await f.service.start()
      const aBefore = f.service.localSessionId(f.host.id, 'remote-session')
      const bBefore = f.service.localSessionId(f.host.id, 'remote-session-2')
      assert.ok(aBefore !== undefined && bBefore !== undefined)
      const result = await f.service.restoreWorkspaceMirror(f.host.id, f.workspace.workspaceId)
      const aAfter = f.service.localSessionId(f.host.id, 'remote-session')
      const bAfter = f.service.localSessionId(f.host.id, 'remote-session-2')
      assert.ok(aAfter !== undefined && bAfter !== undefined)
      assert.notEqual(aAfter, aBefore)
      assert.equal(bAfter, bBefore, 'the other workspace keeps its healthy shadow')
      assert.equal(result.rebuiltWorkspaces, 1)
      assert.equal(result.rebuiltSessions, 1)
      assert.equal(f.effects.archives, 0)
      assert.equal(f.effects.unarchives, 0)
    } finally { await f.close() }
  })

  it('keeps rebuilding other kept workspaces when one workspace cannot be created', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const a: RemoteWorkspace = {
      workspaceId: 'remote-a', path: '/srv/a', title: 'a', sessionIds: ['session-a'], archivedSessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const b: RemoteWorkspace = {
      workspaceId: 'remote-b', path: '/srv/b', title: 'b', sessionIds: ['session-b'], archivedSessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    f.setWorkspaces([])
    f.setCatalog([summary('session-a', a.workspaceId, a.path), summary('session-b', b.workspaceId, b.path)])
    f.snapshots.set('session-a', snapshotFor(f.host.id, 'session-a', a.workspaceId, a.path))
    f.snapshots.set('session-b', snapshotFor(f.host.id, 'session-b', b.workspaceId, b.path))
    try {
      await f.service.start()
      f.setWorkspaces([a, b])
      const original = f.registry.create.bind(f.registry)
      let created = 0
      f.registry.create = async (path: string, title: string) => {
        created += 1
        if (created === 1) throw new Error('registry write failed')
        return await original(path, title)
      }
      const result = await f.service.syncHostNow(f.host.id)
      assert.equal(result.rebuiltWorkspaces, 1, 'only the workspace whose mirror exists counts')
      assert.equal(result.rebuiltSessions, 1)
      assert.ok(f.service.localSessionId(f.host.id, 'session-b') !== undefined)
      assert.equal(f.service.localSessionId(f.host.id, 'session-a'), undefined)
      assert.deepEqual(result.skipped, { removedWorkspaces: 0, hiddenWorkspaces: 0 })
    } finally { await f.close() }
  })
})

describe('mirror state and restore', () => {
  it('reports active, then removed, and comes back only through an explicit add', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'active')
      const localId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      await f.registry.delete(localId)
      // A removed mirror is matched by id *and* by path: a registration re-created
      // on the host at the same directory is still not mirrored.
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'removed')
      assert.equal(f.service.mirrorState(f.host.id, 'a-new-id-at-the-same-path', f.workspace.path), 'removed')
      await f.add()
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'active')
      assert.ok(f.service.localSessionId(f.host.id, 'remote-session') !== undefined)
    } finally { await f.close() }
  })
})

describe('remote removal of a workspace registration', () => {
  it('deletes its local row and shadows, and re-seeds fresh when the workspace returns', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localWorkspaceId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const localSessionId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.service.remoteWorkspaceGone(f.host.id, f.workspace.workspaceId)
      assert.equal(f.registry.get(localWorkspaceId), undefined, 'the local row is removed')
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      assert.equal(f.archivedSessionIds.includes(localSessionId), false)
      assert.equal(f.sessions.has(localSessionId), false)
      const state = await f.state()
      assert.equal(state.workspaces[`${f.host.id}:${f.workspace.workspaceId}`], undefined)
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'unmirrored')
      assert.equal(f.rows.size, 0)

      // The host registers the directory again: the mirror is rebuilt fresh.
      await f.service.syncHostNow(f.host.id)
      const fresh = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(fresh !== undefined)
      assert.notEqual(fresh, localSessionId)
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'active')
    } finally { await f.close() }
  })
})

describe('an unattributed remote Session', () => {
  it('is not mirrored at all', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    f.setWorkspaces([])
    f.setCatalog([{
      sessionId: 'ungrouped-session',
      workspaceId: null,
      cwd: '/tmp/scratch',
      createdAt: '2026-01-01T00:00:00.000Z',
      live: true,
      eventCount: 1,
    }])
    f.snapshots.set('ungrouped-session', snapshotFor(f.host.id, 'ungrouped-session', '', '/tmp/scratch'))
    try {
      await f.service.start()
      const localId = await f.service.ensureRemoteSession(f.host.id, 'ungrouped-session')
      assert.equal(localId, undefined)
      assert.equal(f.rows.size, 0, 'an ungrouped home creates no local workspace')
      const state = await f.state()
      assert.deepEqual(Object.keys(state.workspaces), [])
      assert.equal(f.service.mirrorRecords().length, 0)
    } finally { await f.close() }
  })
})

describe('a title the host accepted', () => {
  it('renames the local row to <host label> · <remote title>', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      await f.service.applyRemoteTitle(f.host.id, f.workspace.workspaceId, 'renamed')
      assert.equal(f.rows.get(localId)?.title, `${f.host.label} · renamed`)
      const state = await f.state()
      const record = state.workspaces[`${f.host.id}:${f.workspace.workspaceId}`]
      assert.ok(record !== undefined)
      assert.equal(record.title, `${f.host.label} · renamed`)
      assert.equal(record.remoteTitle, 'renamed')
    } finally { await f.close() }
  })
})

describe('a Session the host archived', () => {
  it('is deleted locally, and a remote unarchive re-seeds a fresh shadow', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localSessionId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setRemoteArchivedSessionIds(['remote-session'])
      await f.service.syncHostNow(f.host.id)
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      assert.equal(f.sessions.has(localSessionId), false)
      assert.equal(f.archivedSessionIds.includes(localSessionId), false)
      assert.deepEqual(f.service.takeNotices(), [])

      // Unarchiving on the host brings the Session back as a fresh projection.
      f.setRemoteArchivedSessionIds([])
      await f.service.syncHostNow(f.host.id)
      const fresh = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(fresh !== undefined)
      assert.notEqual(fresh, localSessionId)
      assert.equal(f.sessions.has(fresh), true)
    } finally { await f.close() }
  })
})

describe('unarchiving an archived Session for the Settings browser', () => {
  it('calls remote unarchive first, then recreates a fresh shadow without touching local archives', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const before = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(before !== undefined)
      f.setRemoteArchivedSessionIds(['remote-session'])
      await f.service.syncHostNow(f.host.id)
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)

      const result = await f.service.unarchiveArchivedSession(f.host.id, 'remote-session')
      assert.equal(result.unarchived, true)
      assert.equal(result.rebuild, 'rebuilt')
      assert.ok(result.localSessionId !== undefined)
      assert.notEqual(result.localSessionId, before)
      assert.equal(f.sessions.has(result.localSessionId), true)
      assert.deepEqual(f.remoteUnarchived, [{ hostId: f.host.id, sessionId: 'remote-session' }])
      assert.equal(f.effects.unarchives, 0, 'the local archive registry is not called')
      assert.equal(f.archivedSessionIds.includes(result.localSessionId), false)
    } finally { await f.close() }
  })

  it('keeps the remote success when the workspace mirror was removed', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      f.setRemoteArchivedSessionIds(['remote-session'])
      await f.service.syncHostNow(f.host.id)
      const localWorkspace = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)
      assert.ok(localWorkspace !== undefined)
      await f.registry.delete(localWorkspace)

      const result = await f.service.unarchiveArchivedSession(f.host.id, 'remote-session')
      assert.deepEqual(result, { unarchived: true, rebuild: 'unavailable' })
      assert.deepEqual(f.remoteUnarchived, [{ hostId: f.host.id, sessionId: 'remote-session' }])
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'removed')
      assert.equal(f.effects.unarchives, 0)
    } finally { await f.close() }
  })

  it('reports a shadow rebuild failure without misreporting the remote unarchive as failed', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      f.setRemoteArchivedSessionIds(['remote-session'])
      await f.service.syncHostNow(f.host.id)
      f.failSnapshot('remote-session', new Error('snapshot unavailable'))

      const result = await f.service.unarchiveArchivedSession(f.host.id, 'remote-session')
      assert.deepEqual(result, { unarchived: true, rebuild: 'failed' })
      assert.deepEqual(f.remoteUnarchived, [{ hostId: f.host.id, sessionId: 'remote-session' }])
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      assert.equal(f.effects.unarchives, 0)
    } finally { await f.close() }
  })

  it('leaves no shadow and reports the localized refusal when the remote unarchive fails or the agent is unsupported', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      f.setRemoteArchivedSessionIds(['remote-session'])
      await f.service.syncHostNow(f.host.id)
      const failure = new Error('host refused unarchive')
      f.setFailUnarchive(failure)
      await assert.rejects(f.service.unarchiveArchivedSession(f.host.id, 'remote-session'), failure)
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      assert.deepEqual(f.remoteUnarchived, [])
      assert.equal(f.effects.unarchives, 0)

      f.setFailUnarchive(undefined)
      f.setCapabilities(['session.unarchive', 'session.archive-list'])
      await assert.rejects(f.service.unarchiveArchivedSession(f.host.id, 'remote-session'), (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'mirror/unsupported')
        assert.equal(error.ui?.key, 'error.remoteArchiveUnsupported')
        return true
      })
      assert.deepEqual(f.remoteUnarchived, [], 'an unsupported agent is never asked to unarchive')
    } finally { await f.close() }
  })
})

describe('archiving an active Session for the Settings browser', () => {
  it('calls remote archive first, deletes the shadow, and leaves local archives untouched', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localSessionId = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(localSessionId !== undefined)
      const result = await f.service.archiveWorkspaceSession(f.host.id, 'remote-session')
      assert.deepEqual(result, { archived: true, shadow: 'deleted' })
      assert.deepEqual(f.remoteArchived, [{ hostId: f.host.id, sessionId: 'remote-session' }])
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      assert.equal(f.sessions.has(localSessionId), false)
      assert.equal(f.effects.archives, 0, 'the local archive registry is not called')
      assert.equal(f.archivedSessionIds.includes(localSessionId), false)
    } finally { await f.close() }
  })

  it('leaves the shadow intact when remote archive fails, and reports no shadow when the workspace mirror is removed', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localSessionId = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(localSessionId !== undefined)
      const failure = new Error('remote refused archive')
      f.setFailArchive(failure)
      await assert.rejects(f.service.archiveWorkspaceSession(f.host.id, 'remote-session'), failure)
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), localSessionId)
      assert.equal(f.sessions.has(localSessionId), true)
      assert.deepEqual(f.remoteArchived, [])
      assert.equal(f.effects.archives, 0)

      f.setFailArchive(undefined)
      // The remote reports the Session archived long enough for sync to delete
      // its shadow, then reports it active again before any sync: the remote is
      // active while this machine holds no shadow, which the archive action
      // must still handle without inventing local cleanup.
      f.setRemoteArchivedSessionIds(['remote-session'])
      await f.service.syncHostNow(f.host.id)
      f.setRemoteArchivedSessionIds([])
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      const result = await f.service.archiveWorkspaceSession(f.host.id, 'remote-session')
      assert.deepEqual(result, { archived: true, shadow: 'none' })
      assert.deepEqual(f.remoteArchived, [{ hostId: f.host.id, sessionId: 'remote-session' }])
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      assert.equal(f.effects.archives, 0)
    } finally { await f.close() }
  })
})

describe('one broken workspace does not stop the pass', () => {
  it('still mirrors the workspaces listed after the one that failed', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const a: RemoteWorkspace = {
      workspaceId: 'remote-a', path: '/srv/a', title: 'a', sessionIds: ['session-a'], archivedSessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const b: RemoteWorkspace = {
      workspaceId: 'remote-b', path: '/srv/b', title: 'b', sessionIds: ['session-b'], archivedSessionCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    f.setWorkspaces([])
    f.setCatalog([summary('session-a', a.workspaceId, a.path), summary('session-b', b.workspaceId, b.path)])
    f.snapshots.set('session-a', snapshotFor(f.host.id, 'session-a', a.workspaceId, a.path))
    f.snapshots.set('session-b', snapshotFor(f.host.id, 'session-b', b.workspaceId, b.path))
    try {
      await f.service.start()
      f.setWorkspaces([a, b])
      const original = f.registry.create.bind(f.registry)
      let created = 0
      f.registry.create = async (path: string, title: string) => {
        created += 1
        // The first row is the one that fails; the pass must keep going.
        if (created === 1) throw new Error('registry write failed')
        return await original(path, title)
      }
      await f.service.sync()
      assert.equal(f.rows.size, 1, 'the second workspace is mirrored')
      assert.ok(f.service.localSessionId(f.host.id, 'session-b') !== undefined)
      assert.equal(f.service.localSessionId(f.host.id, 'session-a'), undefined)
    } finally { await f.close() }
  })
})

describe('host API endpoints', () => {
  it('reports each workspace mirror state and renders a manual sync result', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    let fetchRoute!: (request: Request) => Promise<Response>
    f.ctx.provide('connection', {
      fetch: {
        register: (route: { fetch: (request: Request) => Promise<Response> }) => {
          fetchRoute = route.fetch
          return async () => {}
        },
      },
    } as never)
    const stub = {
      workspaces: async () => [f.workspace],
    } as unknown as RemoteHostsService
    const dispose = registerHostApi(f.ctx, stub, f.service)
    try {
      await f.service.start()
      const listed = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST',
        body: JSON.stringify({ endpoint: 'host/workspaces', payload: { hostId: f.host.id } }),
      }))
      const listBody = await listed.json() as { ok: boolean; value: { workspaces: Array<{ mirror: string }> } }
      assert.equal(listBody.value.workspaces[0]?.mirror, 'active')

      const synced = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST',
        body: JSON.stringify({ endpoint: 'host/mirror/sync', payload: { hostId: f.host.id } }),
      }))
      const syncBody = await synced.json() as { ok: boolean; value: { workspaces: number; skipped: { removedWorkspaces: number } } }
      assert.equal(syncBody.value.workspaces, 1)
      assert.equal(syncBody.value.skipped.removedWorkspaces, 0)
    } finally { dispose(); await f.close() }
  })

  it('renames through the host and then the local row', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    let fetchRoute!: (request: Request) => Promise<Response>
    f.ctx.provide('connection', {
      fetch: {
        register: (route: { fetch: (request: Request) => Promise<Response> }) => {
          fetchRoute = route.fetch
          return async () => {}
        },
      },
    } as never)
    const renamed: Array<{ workspaceId: string; title: string }> = []
    const stub = {
      async renameWorkspace(_hostId: string, workspaceId: string, title: string) {
        renamed.push({ workspaceId, title })
        return { workspaceId, title }
      },
    } as unknown as RemoteHostsService
    const dispose = registerHostApi(f.ctx, stub, f.service)
    try {
      await f.service.start()
      const localId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const response = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: 'host/workspace/rename',
          payload: { hostId: f.host.id, workspaceId: f.workspace.workspaceId, title: 'renamed' },
        }),
      }))
      const body = await response.json() as { ok: boolean }
      assert.equal(body.ok, true)
      assert.deepEqual(renamed, [{ workspaceId: f.workspace.workspaceId, title: 'renamed' }])
      assert.equal(f.rows.get(localId)?.title, `${f.host.label} · renamed`)
    } finally { dispose(); await f.close() }
  })

  it('removes the remote registration first and leaves the mirror alone when that fails', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    let fetchRoute!: (request: Request) => Promise<Response>
    f.ctx.provide('connection', {
      fetch: {
        register: (route: { fetch: (request: Request) => Promise<Response> }) => {
          fetchRoute = route.fetch
          return async () => {}
        },
      },
    } as never)
    const stub = {
      async deleteWorkspace() { throw new LocalError('agent/unavailable', 'host refused') },
    } as unknown as RemoteHostsService
    const dispose = registerHostApi(f.ctx, stub, f.service)
    try {
      await f.service.start()
      const localId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const response = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: 'host/workspace/delete',
          payload: { hostId: f.host.id, workspaceId: f.workspace.workspaceId },
        }),
      }))
      const body = await response.json() as { ok: boolean; error?: { code: string } }
      assert.equal(body.ok, false)
      // The local mirror is untouched: the host still holds the registration.
      assert.ok(f.registry.get(localId) !== undefined)
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'active')
    } finally { dispose(); await f.close() }
  })

  it('reads every session of one workspace, rejects a test-hidden workspace, and archives/unarchives a remote session', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    await writeFile(join(f.stateDir, 'test-visibility.json'), JSON.stringify({
      hiddenPaths: ['/srv/hidden'],
      hiddenWorkspaceIds: [],
    }))
    let fetchRoute!: (request: Request) => Promise<Response>
    f.ctx.provide('connection', {
      fetch: {
        register: (route: { fetch: (request: Request) => Promise<Response> }) => {
          fetchRoute = route.fetch
          return async () => {}
        },
      },
    } as never)
    const stub = {
      workspaceSessions: async (_hostId: string, workspaceId: string) => ({
        workspaceId,
        path: workspaceId === 'remote-hidden' ? '/srv/hidden' : '/srv/project',
        title: workspaceId === 'remote-hidden' ? 'hidden' : 'project',
        sessions: [{
          sessionId: 'remote-session', title: 'project title', cwd: '/srv/project', archived: workspaceId === 'remote-hidden',
        }],
      }),
    } as unknown as RemoteHostsService
    const dispose = registerHostApi(f.ctx, stub, f.service)
    try {
      await f.service.start()
      const listed = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: 'host/workspace/sessions',
          payload: { hostId: f.host.id, workspaceId: f.workspace.workspaceId },
        }),
      }))
      const listBody = await listed.json() as {
        ok: boolean
        value: { workspaceId: string; path: string; sessions: Array<{ sessionId: string; archived: boolean }> }
      }
      assert.equal(listBody.ok, true)
      assert.equal(listBody.value.workspaceId, f.workspace.workspaceId)
      assert.deepEqual(listBody.value.sessions.map(session => session.sessionId), ['remote-session'])

      const hidden = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: 'host/workspace/sessions',
          payload: { hostId: f.host.id, workspaceId: 'remote-hidden' },
        }),
      }))
      const hiddenBody = await hidden.json() as { ok: boolean; error?: { code: string } }
      assert.equal(hiddenBody.ok, false)
      assert.equal(hiddenBody.error?.code, 'request/invalid')

      const archived = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: 'host/session/archive',
          payload: { hostId: f.host.id, sessionId: 'remote-session' },
        }),
      }))
      const archiveBody = await archived.json() as {
        ok: boolean
        value: { archived: boolean; shadow: string }
      }
      assert.equal(archiveBody.ok, true)
      assert.equal(archiveBody.value.archived, true)
      assert.equal(archiveBody.value.shadow, 'deleted')
      assert.deepEqual(f.remoteArchived, [{ hostId: f.host.id, sessionId: 'remote-session' }])
      f.setRemoteArchivedSessionIds(['remote-session'])
      await f.service.syncHostNow(f.host.id)
      const unarchived = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: 'host/session/unarchive',
          payload: { hostId: f.host.id, sessionId: 'remote-session' },
        }),
      }))
      const unarchiveBody = await unarchived.json() as {
        ok: boolean
        value: { unarchived: boolean; rebuild: string; localSessionId?: string }
      }
      assert.equal(unarchiveBody.ok, true)
      assert.equal(unarchiveBody.value.unarchived, true)
      assert.equal(unarchiveBody.value.rebuild, 'rebuilt')
      assert.ok(unarchiveBody.value.localSessionId !== undefined)
      assert.deepEqual(f.remoteUnarchived, [{ hostId: f.host.id, sessionId: 'remote-session' }])
    } finally { dispose(); await f.close() }
  })
})

describe('an agent that cannot serve the mutations', () => {
  it('refuses a rename and a delete instead of pretending they landed', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dshwp-ws-actions-'))
    try {
      const stateDir = join(home, 'waypoint')
      const store = new HostStore(`${stateDir}/hosts.json`)
      const now = '2026-01-01T00:00:00.000Z'
      await store.add({
        id: 'idle-host',
        label: 'idle',
        sshTarget: 'idle',
        sshPort: null,
        remoteAgentPort: null,
        token: null,
        autoConnect: false,
        createdAt: now,
        updatedAt: now,
      })
      const config = resolveConfig({ stateDir, sshConfigPath: join(home, 'ssh-config'), autoProvision: false }, { DSH_HOME: home })
      const service = new RemoteHostsService({
        logger: { info() {}, warn() {}, error() {}, debug() {} },
      } as never, config, { localDshVersion: '0.3.0-rc.2' })
      await service.start()
      try {
        // An unconnected host reports no capabilities, which is the same answer an
        // a host without the capability gives: both must refuse rather than write locally.
        await assert.rejects(service.renameWorkspace('idle-host', 'ws', 'renamed'), (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'agent/unavailable')
          assert.equal(error.ui?.key, 'error.workspaceRenameUnsupported')
          return true
        })
        await assert.rejects(service.deleteWorkspace('idle-host', 'ws'), (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.ui?.key, 'error.workspaceDeleteUnsupported')
          return true
        })
        // The rc.1 environment routes share one capability; an idle or older
        // agent is refused before any request, never answered from a local copy.
        for (const call of [
          () => service.workspaceEnvironment('idle-host', 'ws'),
          () => service.updateWorkspaceEnvironment('idle-host', 'ws', { resources: [{ kind: 'dir', path: '/srv/x' }] }),
          () => service.checkWorkspaceResources('idle-host', { resources: [{ kind: 'dir', path: '/srv/x' }] }),
        ]) {
          await assert.rejects(call(), (error: unknown) => {
            assert.ok(error instanceof LocalError)
            assert.equal(error.code, 'agent/unavailable')
            assert.equal(error.ui?.key, 'error.agentOutdated')
            return true
          })
        }
      } finally { await service.dispose() }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe('restoring a registration the host re-created at the same path', () => {
  /**
   * The shape `Restore mirror` produces on a real host.
   *
   * The button registers the directory again through `workspaceController`, and the
   * host mints a *new* workspace id for the same path — the directory was never
   * removed, only its registration. `mirrorState` matches a removed row by id **or**
   * by path, so the row must go back to active even though the id it is asked about
   * has never been seen here.
   *
   * This is the case a real `settings-workspaces` run failed on, and the existing
   * coverage missed it: `add()` above always re-sends the same id, which is the
   * easier half.
   */
  it('goes back to active when the explicit add carries a new id for the same path', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      await f.registry.delete(localId)
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'removed')

      // What the host answers after re-registering the same directory.
      const replacement = { ...f.workspace, workspaceId: 'replacement-at-the-same-path' }
      f.setWorkspaces([replacement])
      await f.add(f.host.id, replacement)

      assert.equal(
        f.service.mirrorState(f.host.id, replacement.workspaceId, replacement.path),
        'active',
        'a re-registered directory must not stay removed because its id changed',
      )
      // The old id is no longer the host's registration; only the current id
      // owns the mirror.
      assert.equal(
        f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path),
        'unmirrored',
      )
    } finally { await f.close() }
  })
})
