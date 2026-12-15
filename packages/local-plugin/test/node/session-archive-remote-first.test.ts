/**
 * Archiving a mirrored Session succeeds on the remote first, or not at all.
 *
 * The archive used to be written locally first and forwarded afterwards, with the
 * remote failure swallowed into a notice. That is the wrong order for this one
 * operation, because the two halves are not independent: hiding the local row is
 * exactly what makes the mirror unable to retry, so a failed remote archive left a
 * conversation that looked archived here and stayed live and running there, with no
 * path back. The user was told about it and could do nothing with the information.
 *
 * What replaces it: the remote call decides, and the local row follows. A failure
 * leaves the row visible — which is the truth, the conversation is not archived —
 * and *refuses*, because a sidebar action that silently did nothing is the failure
 * mode this whole rule exists to remove. The sidebar only renders a refusal for
 * running work (`workspace/session-active`) and otherwise logs it, so the sentence
 * the user could act on travels through the same notice channel as before.
 *
 * @module test/session-archive-remote-first
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { removalFixture } from '../support/workspace-removal-fixture.ts'

describe('archiving a mirror reaches the remote first', () => {
  it('does not hide the local row when the remote archive fails', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setFailArchive(new Error('remote unreachable'))

      // `throws`, not `rejects`: the stock `WorkspaceRegistry.archiveSession` is
      // synchronous with one parameter, and `checkArchiveContract` compares the live
      // method against exactly that before installing the interposer. A double
      // declared `async` would silently skip the interposer, so the double and the
      // call both keep the stock shape.
      await assert.rejects(
        () => f.registry.archiveSession(localId as never, { stopActivity: true }),
        (error: unknown) => {
          assert.ok(error instanceof Error, 'the caller must see a failure, not a silent no-op')
          // The refusal is what the sidebar logs and what the notice explains; the
          // host's own sentence travels as the cause, never as prose a browser
          // would have to render.
          assert.match(error.message, /could not be archived/u)
          return true
        },
        'a failed remote archive must refuse rather than pretend',
      )

      // The conversation is not archived anywhere, so the row has to stay where
      // the user can see it and try again.
      assert.equal(f.archivedSessionIds.includes(localId), false, 'the local row must stay visible')
      assert.deepEqual(f.remoteArchived, [], 'and the remote was never archived')
    } finally { await f.close() }
  })

  it('tells the user why the archive did not happen', async () => {
    // The sidebar renders a refusal only for running work and logs every other
    // one, so the notice is the channel that actually reaches a person. Without
    // it the row simply refuses to disappear with no explanation.
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setFailArchive(new Error('remote unreachable'))

      await assert.rejects(() => f.registry.archiveSession(localId as never, { stopActivity: true }))

      const notices = f.service.takeNotices()
      assert.equal(notices.length, 1, 'one notice, not none and not a repeat')
      assert.equal(notices[0]?.kind, 'remoteArchiveFailed')
      assert.equal(notices[0]?.localSessionId, localId)
      assert.equal(notices[0]?.remoteSessionId, 'remote-session')
    } finally { await f.close() }
  })

  it('hides the row only after the remote accepted it', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!

      await f.registry.archiveSession(localId as never, { stopActivity: true })

      assert.deepEqual(f.remoteArchived, [{ hostId: f.host.id, sessionId: 'remote-session' }])
      assert.equal(f.archivedSessionIds.includes(localId), true, 'the local row follows the remote')
    } finally { await f.close() }
  })

  it('keeps the row and refuses when the agent cannot unarchive either', async () => {
    // A remote archived by an agent that cannot restore it would leave a mirror
    // that runs no model step, so half a round trip is worse than none. That rule
    // was already here; what changes is where the row ends up. Archiving locally
    // instead of refusing hid the conversation from this machine while leaving it
    // live on the host — the same divergence, just spelled as "supported".
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      f.setCapabilities(['session.archive'])
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!

      await assert.rejects(
        () => f.registry.archiveSession(localId as never, { stopActivity: true }),
        /cannot archive|not supported|unarchive/u,
      )

      assert.deepEqual(f.remoteArchived, [], 'nothing was archived remotely')
      assert.equal(f.archivedSessionIds.includes(localId), false, 'and the row is still visible')
    } finally { await f.close() }
  })

  it('keeps the local archive for the plugin’s own cleanup', async () => {
    // Internal cleanup is the one archive that must never reach the remote: the
    // user asked to hide a workspace, not to archive the conversations behind it.
    // It also has no user to refuse, so it stays local and silent.
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      const row = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!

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

  it('archives an ordinary local Session without asking any host', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      await f.registry.create('/srv/native-local-ws', 'native')

      await f.registry.archiveSession('session-native' as never, { stopActivity: true })

      assert.deepEqual(f.remoteArchived, [], 'a local Session has no remote to archive')
      assert.equal(f.effects.archives, 1)
      assert.deepEqual(f.archivedSessionIds, ['session-native'])
    } finally { await f.close() }
  })

  /**
   * A disconnected host is not an old agent, and it used to be answered as one.
   *
   * `canArchiveRemote` read the runtime's cached health document, which a disconnect
   * clears, so "I cannot reach this host" and "this agent cannot archive" were the
   * same `false`. The refusal below is the shape that produced: the row did not move,
   * the sentence told the user to update an agent that was fine, and no notice was
   * queued — so the sidebar, which renders a refusal only for running work, said
   * nothing at all. `archiveSupport` keeps the two apart.
   */
  it('refuses on a disconnected host with the retryable reason, not the reinstall one', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      // The capability pair is advertised: the host can archive, it is simply down.
      // This is what separates the two refusals.
      f.setCapabilities(['session.archive', 'session.unarchive'])
      f.host.phase = 'disconnected'

      await assert.rejects(
        () => f.registry.archiveSession(localId as never, { stopActivity: true }),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          // `error.remoteArchiveFailed` is the sentence that says "check the remote
          // connection and retry"; `error.remoteArchiveUnsupported` says "reinstall
          // the agent", which is the wrong job for a host that is merely down.
          assert.match(error.message, /could not be archived/u)
          return true
        },
      )

      assert.equal(f.archivedSessionIds.includes(localId), false, 'the row stays where it can be retried')
      assert.deepEqual(f.remoteArchived, [], 'and nothing reached a host that is not connected')
    } finally { await f.close() }
  })

  it('queues the notice a disconnected archive produces, so a person can read why', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setCapabilities(['session.archive', 'session.unarchive'])
      f.host.phase = 'disconnected'

      await assert.rejects(() => f.registry.archiveSession(localId as never, { stopActivity: true }))

      const notices = f.service.takeNotices()
      assert.equal(notices.length, 1, 'a refusal the sidebar does not render has to reach the toast channel')
      assert.equal(notices[0]?.kind, 'remoteArchiveFailed')
      assert.equal(notices[0]?.localSessionId, localId)
    } finally { await f.close() }
  })

  /**
   * The other direction, where the old boolean was worse than cosmetic.
   *
   * A disconnected host answered `canArchiveRemote: false`, and the unarchive path
   * read that as "this agent cannot restore" and unarchived the local Session alone.
   * The remote was still archived and still refuses every model step, so the row came
   * back visible and dead — the divergence the whole module exists to remove. It has
   * to fail closed instead.
   */
  it('keeps a disconnected host’s Session archived rather than restoring it locally', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.registry.archiveSession(localId as never, { stopActivity: true })
      f.remoteUnarchived.length = 0
      f.setCapabilities(['session.archive', 'session.unarchive'])
      f.host.phase = 'disconnected'

      await assert.rejects(
        () => f.registry.unarchiveSession(localId as never),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.match(error.message, /not connected|could not be restored/u)
          return true
        },
      )

      assert.equal(f.archivedSessionIds.includes(localId), true, 'the local Session stays archived')
      assert.deepEqual(f.remoteUnarchived, [], 'and the unreachable remote was not asked to restore it')
    } finally { await f.close() }
  })
})
