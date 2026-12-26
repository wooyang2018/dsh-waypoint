/**
 * Archive state is owned by the remote host.
 *
 * Archiving a shadow asks the remote first and then deletes the local shadow;
 * it never writes the shadow into DSH's local archive set. A shadow observed as
 * archived or absent on the remote is deleted by sync, and a remote unarchive
 * brings back a fresh shadow from the remote snapshot.
 */
import assert from 'node:assert/strict'
import { access, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { removalFixture } from '../support/workspace-removal-fixture.ts'

const settle = () => new Promise(resolve => setImmediate(resolve))

async function fixture() {
  const f = await removalFixture()
  f.hostB.phase = 'disconnected'
  await f.service.start()
  return f
}

describe('archiving a mirrored Session', () => {
  it('archives the remote first and then deletes the shadow instead of locally archiving it', async () => {
    const f = await fixture()
    try {
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      const artifact = join(f.dshHome, 'sessions', 'bucket', localId)
      await mkdir(artifact, { recursive: true })
      await f.registry.archiveSession(localId as never, { stopActivity: true })
      assert.deepEqual(f.remoteArchived, [{ hostId: f.host.id, sessionId: 'remote-session' }])
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      assert.equal(f.sessions.has(localId), false, 'the shadow is detached from the Session store')
      assert.equal(f.agents.has(localId), false)
      assert.equal(f.archivedSessionIds.includes(localId), false, 'a shadow never enters DSH local archive state')
      assert.equal(f.service.mirrorRecords().length, 0)
      await assert.rejects(access(artifact), 'the plugin-owned persisted shadow artifact is removed')
      const state = await f.state()
      assert.equal(Object.keys(state.sessions).length, 0)
    } finally { await f.close() }
  })

  it('keeps the mounted shadow and refuses when the remote archive fails', async () => {
    const f = await fixture()
    try {
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setFailArchive(new Error('remote refused the archive'))
      await assert.rejects(
        f.registry.archiveSession(localId as never, { stopActivity: true }),
        /could not be archived/,
      )
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), localId)
      assert.equal(f.sessions.has(localId), true)
      assert.equal(f.agents.has(localId), true)
      assert.equal(f.archivedSessionIds.includes(localId), false)
      assert.ok(f.service.takeNotices().some(notice => notice.kind === 'remoteArchiveFailed'))
    } finally { await f.close() }
  })

  it('refuses both sides without writing when the agent lacks the paired restore capability', async () => {
    const f = await fixture()
    try {
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setCapabilities(['session.archive'])
      await assert.rejects(
        f.registry.archiveSession(localId as never, { stopActivity: true }),
        (error: unknown) => (error as { code?: string }).code === 'mirror/unsupported',
      )
      assert.deepEqual(f.remoteArchived, [])
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), localId)
      assert.equal(f.archivedSessionIds.includes(localId), false)
    } finally { await f.close() }
  })

  it('deletes a pending blank draft locally with no remote call', async () => {
    const f = await fixture()
    try {
      const localWorkspaceId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const blank = await f.service.startBlankSession(f.host.id, { localWorkspaceId })
      await f.registry.archiveSession(blank.localSessionId as never, { stopActivity: true })
      assert.equal(f.sessions.has(blank.localSessionId), false)
      assert.equal(f.archivedSessionIds.includes(blank.localSessionId), false)
      assert.deepEqual(f.remoteArchived, [])
      assert.deepEqual(f.remoteUnarchived, [])
    } finally { await f.close() }
  })

  it('leaves an ordinary local Session on the stock archive path', async () => {
    const f = await fixture()
    try {
      const row = await f.registry.create('/srv/native-local', 'native')
      const localSessionId = 'ordinary-local'
      f.sessions.set(localSessionId, {
        id: localSessionId, seq: 0, header: { cwd: '/srv/native-local' },
        snapshotEvents: () => [], append() {}, appendRecord() {}, cancel() {}, send() {},
      } as never)
      f.agents.set(localSessionId, { id: localSessionId, cancel() {}, send() {} })
      await f.registry.archiveSession(localSessionId as never)
      assert.ok(f.archivedSessionIds.includes(localSessionId))
      assert.deepEqual(f.remoteArchived, [])
      assert.equal(f.rows.has(String(row.id)), true)
    } finally { await f.close() }
  })
})

describe('remote archive is authoritative in sync', () => {
  it('deletes a shadow when the host reports it archived, and seeds fresh after unarchive', async () => {
    const f = await fixture()
    try {
      const oldId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setRemoteArchivedSessionIds(['remote-session'])
      await f.service.syncHostNow(f.host.id)
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      assert.equal(f.sessions.has(oldId), false)
      assert.equal(f.archivedSessionIds.includes(oldId), false)

      f.setRemoteArchivedSessionIds([])
      await f.service.syncHostNow(f.host.id)
      const fresh = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(fresh !== undefined)
      assert.notEqual(fresh, oldId)
      assert.equal(f.sessions.has(fresh), true)
      assert.equal(f.agents.has(fresh), true)
    } finally { await f.close() }
  })
})

describe('restore mirror', () => {
  it('rebuilds an active workspace locally without archiving, cancelling or writing to the host', async () => {
    const f = await fixture()
    try {
      const oldId = f.service.localSessionId(f.host.id, 'remote-session')!
      const localWorkspaceId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      f.remoteArchived.length = 0
      f.remoteUnarchived.length = 0
      f.effects.cancellations = 0
      f.effects.prompts = 0
      await f.service.restoreWorkspaceMirror(f.host.id, f.workspace.workspaceId)
      const fresh = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(fresh !== undefined)
      assert.notEqual(fresh, oldId)
      assert.equal(f.sessions.has(oldId), false)
      assert.equal(f.sessions.has(fresh), true)
      assert.equal(f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId), localWorkspaceId)
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'active')
      assert.deepEqual(f.remoteArchived, [])
      assert.deepEqual(f.remoteUnarchived, [])
      assert.equal(f.effects.cancellations, 0)
      assert.equal(f.effects.prompts, 0)
      assert.deepEqual(f.archivedSessionIds, [])
      assert.equal(f.registry.get(localWorkspaceId as never) !== undefined, true)
    } finally { await f.close() }
  })

  it('clears a local tombstone for a removed workspace, reuses its anchor and rebuilds shadows', async () => {
    const f = await fixture()
    try {
      const localWorkspaceId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const anchor = f.rows.get(localWorkspaceId)!.path
      const oldId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.registry.delete(localWorkspaceId as never)
      await settle()
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'removed')
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)

      await f.service.restoreWorkspaceMirror(f.host.id, f.workspace.workspaceId)
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'active')
      const fresh = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(fresh !== undefined)
      assert.notEqual(fresh, oldId)
      const newLocalWorkspaceId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      assert.equal(f.rows.get(newLocalWorkspaceId)!.path, anchor, 'the original anchor is reused')
      assert.deepEqual(f.remoteArchived, [])
      assert.deepEqual(f.remoteUnarchived, [])
      assert.deepEqual(f.archivedSessionIds, [])
      assert.equal(f.sessions.has(fresh), true)
    } finally { await f.close() }
  })

  it('keeps remote-archived Sessions absent during a restore', async () => {
    const f = await fixture()
    try {
      const oldId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setRemoteArchivedSessionIds(['remote-session'])
      await f.service.restoreWorkspaceMirror(f.host.id, f.workspace.workspaceId)
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      assert.equal(f.sessions.has(oldId), false)
      assert.deepEqual(f.remoteArchived, [])
      assert.deepEqual(f.remoteUnarchived, [])
    } finally { await f.close() }
  })
})
