import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { RemoteSessionSummary } from '@dsh-waypoint/protocol'
import { removalFixture, type MutableSnapshot } from '../support/workspace-removal-fixture.ts'

/**
 * Archiving a mirrored Session has to reach the remote Session, and restoring
 * it has to come back the same way.
 *
 * These cases drive the Host registry's own `archiveSession` /
 * `unarchiveSession`, which is exactly what the sidebar's Archive and Unarchive
 * actions call, with the shipped interposer installed over the fixture's
 * registry. Anything that only touched `RemoteMirrorService` would pass those
 * calls by and prove nothing about the reported bug.
 */
describe('mirrored Session archive round trip', () => {
  it('archives the remote Session when a mirror is archived', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      assert.ok(localId !== undefined)

      await f.registry.archiveSession(localId as never, { stopActivity: true })

      assert.deepEqual(f.remoteArchived, [{ hostId: f.host.id, sessionId: 'remote-session' }])
      assert.equal(f.archivedSessionIds.includes(localId), true, 'the local archive must still be written')
    } finally { await f.close() }
  })

  it('leaves the remote alone when the plugin archives for its own cleanup', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      const row = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!

      // Deleting the workspace archives its mirrors through the plugin's own
      // helper, which must stay local: the user asked to hide the workspace,
      // not to archive the remote conversation behind it.
      await f.registry.delete(row)
      const deadline = Date.now() + 2_000
      while (f.effects.archives === 0 && Date.now() < deadline) {
        await new Promise<void>(done => setTimeout(done, 5))
      }

      assert.equal(f.effects.archives > 0, true, 'the local archive must happen')
      assert.deepEqual(f.remoteArchived, [], 'internal cleanup must not archive the remote')
      assert.equal(f.archivedSessionIds.includes(localId), true)
    } finally { await f.close() }
  })

  it('archives a pending blank locally instead of reporting a remote failure', async () => {
    // A blank has no remote Session until its first prompt, so there is nothing to
    // forward — and nothing failed. `archiveRemoteFor` used to answer `undefined`
    // for both "there was no remote Session" and "the remote archive failed", so the
    // interposer refused, the local archive never ran, and the draft stayed in the
    // Session list while every attempt to remove it produced a "check the remote
    // connection" notice. Eleven such drafts survived in one real profile.
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localWorkspaceId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const blank = await f.service.startBlankSession(f.host.id, { localWorkspaceId })

      await f.registry.archiveSession(blank.localSessionId as never, { stopActivity: true })

      assert.deepEqual(f.remoteArchived, [], 'a draft never had a remote Session to archive')
      assert.equal(f.archivedSessionIds.includes(blank.localSessionId), true,
        'the local archive is the whole job, and it has to happen')
      assert.deepEqual(f.service.takeNotices(), [], 'nothing failed, so nothing may be reported')
    } finally { await f.close() }
  })

  it('never touches the remote for an ordinary local Session', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      await f.registry.create('/srv/native-local-ws', 'native')

      await f.registry.archiveSession('session-native' as never, { stopActivity: true })

      // The interposer writes the local archive first, then asks the mirror
      // service. An id with no mirror record must fall straight through: this
      // is every non-mirrored Session in the sidebar.
      assert.deepEqual(f.remoteArchived, [], 'a local Session has no remote to archive')
      assert.equal(f.effects.archives, 1)
      assert.deepEqual(f.archivedSessionIds, ['session-native'])
    } finally { await f.close() }
  })

  it('refuses, and keeps the row, when the agent cannot unarchive', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    // A remote archived by an agent that cannot restore it would leave a mirror
    // that runs no model step, so half a round trip is worse than none. The refusal
    // itself is covered by session-archive-remote-first; what this case pins is that
    // the plugin's own cleanup is not swept up in it.
    try {
      await f.service.start()
      f.setCapabilities(['session.archive'])
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!

      await assert.rejects(() => f.registry.archiveSession(localId as never, { stopActivity: true }))

      assert.deepEqual(f.remoteArchived, [], 'archiving remotely requires the matching unarchive')
      assert.equal(f.archivedSessionIds.includes(localId), false, 'so the row stays visible')
    } finally { await f.close() }
  })

  it('restores the remote Session before restoring the local one', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.registry.archiveSession(localId as never, { stopActivity: true })
      f.remoteArchived.length = 0

      await f.registry.unarchiveSession(localId as never)

      assert.deepEqual(f.remoteUnarchived, [{ hostId: f.host.id, sessionId: 'remote-session' }])
      assert.equal(f.archivedSessionIds.includes(localId), false, 'the local Session must be restored too')
    } finally { await f.close() }
  })

  it('refuses to restore locally when the remote cannot be restored', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.registry.archiveSession(localId as never, { stopActivity: true })

      f.setFailUnarchive(new Error('remote unreachable'))
      await assert.rejects(
        () => f.registry.unarchiveSession(localId as never),
        /could not be restored/i,
      )

      // Fail closed: a restored local Session whose remote is still archived
      // would look usable and reject every prompt.
      assert.equal(f.archivedSessionIds.includes(localId), true, 'the local Session must stay archived')
    } finally { await f.close() }
  })

  it('refuses to restore locally when the agent lacks the paired unarchive capability', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.registry.archiveSession(localId as never, { stopActivity: true })
      f.remoteUnarchived.length = 0
      f.setCapabilities(['session.archive'])

      await assert.rejects(
        () => f.registry.unarchiveSession(localId as never),
        (error: unknown) => {
          assert.equal((error as { ui?: { key?: unknown } }).ui?.key, 'error.remoteArchiveUnsupported')
          return true
        },
      )
      assert.deepEqual(f.remoteUnarchived, [], 'no remote call is made when the pair is incomplete')
      assert.equal(f.archivedSessionIds.includes(localId), true, 'the local Session stays archived')
    } finally { await f.close() }
  })

  it('does not forward the unarchive sweep a workspace re-add performs', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const row = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      await f.registry.delete(row)
      const deadline = Date.now() + 2_000
      while (f.archivedSessionIds.length === 0 && Date.now() < deadline) {
        await new Promise<void>(done => setTimeout(done, 5))
      }
      f.remoteUnarchived.length = 0

      // Re-adding a workspace unarchives its mirrors locally. That is local
      // reconciliation, not a user restoring one conversation, so it must not
      // wake the remote host either.
      await f.add()

      assert.deepEqual(f.remoteUnarchived, [], 'workspace re-add must not unarchive remotely')
    } finally { await f.close() }
  })

  it('does not forward the unarchive sweep that un-hides a test workspace', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      // The manifest that hid this workspace is gone, but the record still names
      // the ref as hidden — the state the next start reconciles by unarchiving the
      // mirrors in it.
      await f.restart(async () => {
        const state = await f.state() as { testHidden?: string[] }
        state.testHidden = [`${f.host.id}:${f.workspace.workspaceId}`]
        await writeFile(join(f.stateDir, 'mirrors.json'), `${JSON.stringify(state, null, 2)}\n`)
      })

      assert.equal(f.effects.unarchives > 0, true, 'the local unarchive must still happen')
      assert.deepEqual(f.remoteUnarchived, [], 'un-hiding a test workspace must not unarchive remotely')
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), localId)
    } finally { await f.close() }
  })

  it('reports a remote archive failure instead of failing silently', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setFailArchive(new Error('remote unreachable'))

      await assert.rejects(() => f.registry.archiveSession(localId as never, { stopActivity: true }))

      // Nothing is archived anywhere, so the row has to stay. The sidebar renders
      // a refusal only for running work, which is why the notice matters: it is
      // the one channel that explains why the row did not go away.
      assert.equal(f.archivedSessionIds.includes(localId), false, 'the row must stay visible')
      const notices = f.service.takeNotices()
      assert.equal(notices.length, 1)
      assert.equal(notices[0]?.kind, 'remoteArchiveFailed')
      assert.equal(notices[0]?.remoteSessionId, 'remote-session')
      assert.equal(notices[0]?.localSessionId, localId)
      // Delivery is once: a second poll must not repeat an old failure.
      assert.deepEqual(f.service.takeNotices(), [])
    } finally { await f.close() }
  })

  it('queues no notice when the remote archive succeeds', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.registry.archiveSession(localId as never, { stopActivity: true })
      assert.deepEqual(f.service.takeNotices(), [])
    } finally { await f.close() }
  })

  it('leaves the mirror mounted when the remote archive failed, so the retry can work', async () => {
    // The refusal tells the user to check the connection and try again, so the row
    // it leaves behind has to be the conversation it was. Detaching the mirror
    // before the host was asked did the opposite: a mirrored Session carries no
    // persisted log, so the façade Agent this plugin registers is the only thing
    // `agents.resume()` can find — and the row that stayed in the list answered
    // `resume failed … SessionPersistenceNotFoundError` when clicked.
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      // A client reported it visible, which is the only trigger that mounts a mirror
      // outside a sync pass.
      f.service.reportVisibleSession(localId)
      const deadline = Date.now() + 2_000
      while (f.agents.size === 0 && Date.now() < deadline) {
        await new Promise<void>(done => setTimeout(done, 5))
      }
      assert.equal(f.agents.has(localId), true, 'the fixture must have a mounted mirror first')

      f.setCapabilities(['session.archive', 'session.unarchive'])
      f.host.phase = 'disconnected'
      await assert.rejects(() => f.registry.archiveSession(localId as never, { stopActivity: true }))

      assert.equal(f.agents.has(localId), true, 'a failed archive must not take the façade away')
      assert.notEqual(f.service.runtimeForLocalSession(localId), undefined)
      assert.equal(f.archivedSessionIds.includes(localId), false)
    } finally { await f.close() }
  })

  it('does not recreate an archived mirror on restart', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.registry.archiveSession(localId as never, { stopActivity: true })
      const snapshotsBefore = f.effects.snapshots
      const agentsBefore = f.agents.size

      await f.restart()
      assert.equal(f.agents.size, agentsBefore, 'restart must not remount the archived mirror')

      await f.service.sync()
      assert.equal(f.effects.snapshots, snapshotsBefore, 'sync must not re-fetch an archived mirror')
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), localId)
      assert.equal(f.archivedSessionIds.includes(localId), true)
    } finally { await f.close() }
  })

  it('does not migrate or re-archive records archived before this fix', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      // The shape a pre-fix install leaves behind: archived locally, remote
      // still live and still listed. History is not migrated, so the plugin
      // must simply leave it alone rather than converge the remote.
      f.archivedSessionIds.push(localId)
      f.remoteArchived.length = 0

      await f.restart()
      await f.service.sync()

      assert.deepEqual(f.remoteArchived, [], 'no retroactive remote archiving')
      assert.equal(f.agents.size, 0, 'the archived mirror must not remount')
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), localId)
    } finally { await f.close() }
  })

  it('remounts the mirror when the Session is restored', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.registry.archiveSession(localId as never, { stopActivity: true })
      assert.equal(f.agents.size, 0, 'archiving must detach the mirror façade')

      // No `sync()` in between: the restore itself has to put the Agent back.
      // A mirrored Session carries no persisted log, so DSH's own resume cannot
      // rebuild it — the row would come back visible and permanently dead.
      await f.registry.unarchiveSession(localId as never)

      assert.equal(f.agents.has(localId), true, 'the restore must reattach the façade')
      assert.notEqual(f.service.runtimeForLocalSession(localId), undefined)
      assert.equal(f.archivedSessionIds.includes(localId), false)
    } finally { await f.close() }
  })

  it('keeps mirroring the rest of a catalog when one Session cannot be read', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      const summary = (sessionId: string): RemoteSessionSummary => ({
        sessionId,
        workspaceId: f.workspace.workspaceId,
        cwd: f.workspace.path,
        createdAt: '2026-01-01T00:00:00.000Z',
        live: false,
        eventCount: 1,
      })
      const snapshotFor = (sessionId: string): MutableSnapshot => ({
        hostId: f.host.id,
        sessionId,
        workspaceId: f.workspace.workspaceId,
        cwd: f.workspace.path,
        cursor: 1,
        live: false,
        truncated: false,
        events: [{ seq: 0, type: 'turn/start', time: 0, data: { turn: 1 } }],
      })
      f.setCatalog([summary('remote-broken'), summary('remote-healthy')])
      f.snapshots.set('remote-broken', snapshotFor('remote-broken'))
      f.snapshots.set('remote-healthy', snapshotFor('remote-healthy'))
      f.failSnapshot('remote-broken', new Error('remote Session is archived'))

      await f.service.start()

      // One unreadable Session must not cost the catalog its other mirrors. The
      // pass used to reject inside the loop, so every Session listed after it
      // stopped reconciling — including the mirrors a user was about to open.
      assert.notEqual(
        f.service.localSessionId(f.host.id, 'remote-healthy'),
        undefined,
        'the rest of the catalog must still be mirrored',
      )
      assert.equal(f.service.localSessionId(f.host.id, 'remote-broken'), undefined)
      assert.equal(
        f.warnings.some(args => JSON.stringify(args).includes('remote-broken')),
        true,
        'the skipped Session must be named in a warning',
      )
    } finally { await f.close() }
  })

  it('leaves an archived mirror unmounted when the heartbeat reports it visible', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.registry.archiveSession(localId as never, { stopActivity: true })
      assert.equal(f.agents.size, 0)

      // A client can still report a Session it opened before archiving it. An
      // archived row must stay dark: mounting it would hand the UI an Agent whose
      // every model step the ArchivedSessionGate rejects.
      f.service.reportVisibleSession(localId)
      await new Promise<void>(done => setImmediate(done))
      assert.equal(f.agents.size, 0)

      // Restoring it attaches the façade exactly once; the heartbeat that follows
      // must not try to enter the same Agent id again.
      await f.registry.unarchiveSession(localId as never)
      assert.equal(f.agents.has(localId), true)
      f.service.reportVisibleSession(localId)
      await new Promise<void>(done => setImmediate(done))
      assert.equal(f.agents.size, 1)
    } finally { await f.close() }
  })
})
