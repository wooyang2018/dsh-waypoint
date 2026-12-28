import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { installRemoteSessionRename } from '../../src/remote/rename.ts'
import {
  DEFAULT_CAPABILITIES,
  harness,
  parent,
  parentSnapshot,
  provideSessionController,
  REMOTE_EVENT_TIME,
} from '../support/mirror-fixture.ts'

/**
 * Renaming a mirrored Session has to rename its remote Session.
 *
 * These cases drive the Host's own `sessionController.rename` — the method the
 * sidebar's rename action resolves through — with the shipped interposer
 * installed over the fixture's controller. A suite that called
 * `RemoteMirrorService` directly would pass the sidebar's call by and prove
 * nothing about the reported bug, which is that the local projection changed and
 * the remote Session did not.
 *
 * DSH does not offer Rename on a blank draft. The draft cases below prove that
 * neither the public controller path nor the mirror service creates a remote or
 * writes a title just because someone calls rename with a draft id.
 */

/** Every `session/title` event a local Session's log holds, in order. */
function titleEvents(session: { snapshotEvents(): Array<{ type: string; data: unknown }> }): string[] {
  return session.snapshotEvents()
    .filter(event => event.type === 'session/title')
    .map(event => (event.data as { title?: unknown }).title)
    .filter((title): title is string => typeof title === 'string')
}

/** Poll a condition without a fixed sleep, so the case is fast on any machine. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise<void>(done => setTimeout(done, 5))
  }
}

/**
 * One started mirror with the rename interposer installed.
 *
 * The controller is provided before the interposer reads it, and after the
 * mirror service exists, which is the same order `apply()` establishes.
 */
async function mounted() {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  const sessionController = provideSessionController(test.ctx)
  const restore = installRemoteSessionRename(test.ctx, test.service)
  const record = await test.state().then(state => Object.values(state.sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId))
  assert.ok(record !== undefined)
  const localId = record.localSessionId
  const local = test.sessions.get(localId)
  assert.ok(local !== undefined)
  return { ...test, controller: sessionController.controller, calls: sessionController.calls, localId, local, restore }
}

describe('mirrored Session rename', () => {
  it('forwards to the remote Session and writes nothing locally', async () => {
    const f = await mounted()
    try {
      const before = f.local.seq
      const accepted = await f.controller.rename({ sessionId: f.localId, title: '  Quarterly plan  ' })

      // The text travels exactly as typed; normalization belongs to the Session
      // that stores it.
      assert.deepEqual(f.renames, [{
        hostId: 'host-test',
        sessionId: parent.sessionId,
        title: '  Quarterly plan  ',
      }])
      // What the caller shows is the *remote's* accepted title, so the sidebar
      // never displays text the remote did not store.
      assert.equal(accepted.title, 'Quarterly plan')
      // Remote-first: the stock method is what writes a local `session/title`,
      // and it must not have run. A local copy would be the only record of this
      // rename and would be overwritten by the next replayed remote event.
      assert.equal(f.calls.length, 0)
      assert.deepEqual(titleEvents(f.local), [])
      // The reported seq is this log's head, because the event has not landed.
      assert.equal(f.local.seq, before)
      assert.equal(accepted.seq, before)
    } finally {
      f.restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    }
  })

  it('converges on the replayed remote title instead of writing its own', async () => {
    const f = await mounted()
    try {
      const seeded = parentSnapshot([])
      f.setSnapshot(parent.sessionId, {
        cursor: seeded.cursor + 1,
        live: true,
        truncated: false,
        events: [
          ...seeded.events,
          {
            seq: seeded.cursor,
            time: REMOTE_EVENT_TIME,
            type: 'session/title',
            data: { title: 'Renamed on the remote', messageSeqs: [], source: { kind: 'user' } },
          },
        ],
      })

      await f.poll(parent.sessionId)

      // The projection follows the remote log, which is what makes the rename
      // survive a rebuilt mirror. `session/title` must stay out of
      // `isInjectedContext`; `mirror-lifecycle` covers that guard directly.
      assert.deepEqual(titleEvents(f.local), ['Renamed on the remote'])
      assert.equal(f.renames.length, 0, 'a replayed title is not a local rename')
    } finally {
      f.restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    }
  })

  it('leaves the local title alone when the remote refuses and reports why', async () => {
    const f = await mounted()
    try {
      f.setFailRename(new Error('remote refused the title'))
      await assert.rejects(
        f.controller.rename({ sessionId: f.localId, title: 'Doomed' }),
        /remote refused the title/u,
      )
      // Nothing was written on either side: the sidebar keeps the old name and
      // the failure is the caller's to show.
      assert.deepEqual(titleEvents(f.local), [])
      assert.equal(f.calls.length, 0)
    } finally {
      f.restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    }
  })

  it('does not rename a plugin blank draft through DSH or the mirror service, and leaves no local title', async () => {
    const f = await mounted()
    try {
      const localWorkspaceId = f.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId !== undefined)
      const blank = await f.service.startBlankSession('host-test', { localWorkspaceId })
      const blankSession = f.sessions.get(blank.localSessionId)
      assert.ok(blankSession !== undefined)
      await assert.rejects(f.controller.rename({ sessionId: blank.localSessionId, title: 'Draft name' }), /not a remote mirror/u)
      await assert.rejects(f.service.renameRemoteFor(blank.localSessionId, 'Remote draft'), /not a remote mirror/u)
      await assert.rejects(f.controller.rename({ sessionId: blank.localSessionId, title: ' \n\t ' }), (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, 'session/title-invalid')
        return true
      })
      assert.equal(f.calls.length, 0, 'no local title writer runs for a pending mirror draft')
      assert.deepEqual(titleEvents(blankSession), [], 'the pending draft never takes a title')
      assert.deepEqual(f.remoteCreates, [], 'no remote Session was created for any route')
      assert.deepEqual(f.renames, [], 'no remote title was sent')
      assert.equal(f.service.mirrorFor(blank.localSessionId)?.remoteSessionId, '', 'draft remains unmaterialized')
    } finally {
      f.restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    }
  })

  it('refuses to rename a pending draft even once createSession has an in-flight remote id', async () => {
    const f = await mounted()
    try {
      const localWorkspaceId = f.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId !== undefined)
      const blank = await f.service.startBlankSession('host-test', { localWorkspaceId })
      const blankSession = f.sessions.get(blank.localSessionId)
      assert.ok(blankSession !== undefined)
      const lazy = f.liveAgents.get(blank.localSessionId) as unknown as { send(message: unknown): void }
      let release = (): void => {}
      let entered = (): void => {}
      const gate = new Promise<void>(resolve => { release = resolve })
      const inCreate = new Promise<void>(resolve => { entered = resolve })
      f.gateCreateSession(gate, entered)
      lazy.send({ id: 'first-message', role: 'user', content: [{ type: 'text', text: 'first prompt' }] })
      await inCreate
      assert.equal(f.remoteCreates.length, 1)
      await assert.rejects(f.controller.rename({ sessionId: blank.localSessionId, title: 'Racing name' }), /not a remote mirror/u)
      await assert.rejects(f.service.renameRemoteFor(blank.localSessionId, 'Racing name'), /not a remote mirror/u)
      assert.deepEqual(f.renames, [], 'no title forwarded during draft materialization')
      assert.equal(f.calls.length, 0, 'stock local rename is intercepted for a pending mirror draft')
      release()
      await until(() => f.prompts.length === 1, 'the first prompt materializes and sends normally')
      assert.equal(f.remoteCreates.length, 1)
      assert.equal(f.prompts[0]?.sessionId, f.service.mirrorFor(blank.localSessionId)?.remoteSessionId)
      assert.deepEqual(f.renames, [])
      assert.deepEqual(titleEvents(blankSession), [], 'the draft remains without a local title')
    } finally {
      f.releaseCreateSession()
      f.restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    }
  })

  it('refuses a blank or control-only title before any remote call', async () => {
    const f = await mounted()
    try {
      for (const title of ['  \n\t ', '\u001B[31m\u001B[0m', '\u200B\uFEFF']) {
        await assert.rejects(f.controller.rename({ sessionId: f.localId, title }), (error: unknown) => {
          // DSH's own rename raises `session/title-invalid` for this input, and the
          // browser shows the same message whether the refusal came from here or
          // from the host.
          assert.equal((error as { code?: unknown }).code, 'session/title-invalid')
          return true
        })
        // R7: the unusable title never entered the tunnel, and it did not become a
        // local write either — that would be the very bug being fixed.
        assert.deepEqual(f.renames, [])
        assert.equal(f.calls.length, 0)
        assert.deepEqual(titleEvents(f.local), [])
      }
    } finally {
      f.restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    }
  })

  it('forwards accepted titles raw without normalizing or truncating them locally', async () => {
    const inputs: readonly string[] = [
      '  Quarterly\tplan  ',
      '  \u001B[31mQuarterly\u001B[0m  ',
      'A\u200B\u0000\u009B',
      '\u001B(B',
      '😀',
      '长'.repeat(4_800),
    ]
    for (const input of inputs) {
      const f = await mounted()
      try {
        await f.controller.rename({ sessionId: f.localId, title: input })
        assert.deepEqual(f.renames, [{
          hostId: 'host-test',
          sessionId: parent.sessionId,
          title: input,
        }], 'an accepted title travels byte-for-byte; normalization belongs to the host')
      } finally {
        f.restore()
        await f.service.dispose()
        await f.ctx.fiber.dispose()
      }
    }
  })

  it('renames an ordinary local Session through the original method', async () => {
    const f = await mounted()
    try {
      const store = f.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: object }): { snapshotEvents(): Array<{ type: string; data: unknown }> }
      }
      const native = store.prepare({ id: 'session-native', meta: {} })

      const accepted = await f.controller.rename({ sessionId: 'session-native', title: 'Local name' })

      assert.equal(f.renames.length, 0, 'a local Session has no remote to rename')
      assert.equal(f.calls.length, 1)
      assert.equal(accepted.title, 'Local name')
      assert.deepEqual(titleEvents(native), ['Local name'])
    } finally {
      f.restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    }
  })

  it('refuses the rename when the agent cannot rename a remote Session', async () => {
    const f = await mounted()
    try {
      // An agent one feature behind. The name the user typed belongs to the
      // Session that owns the conversation, and an agent that cannot store it
      // there cannot be given it any other way: the local copy is the write this
      // interposer exists to stop, and the next replayed title would overwrite it
      // anyway, so the only honest answer is that nothing happened.
      f.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'session.rename'))

      await assert.rejects(
        f.controller.rename({ sessionId: f.localId, title: 'Remote only' }),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, 'mirror/unsupported')
          assert.equal((error as { ui?: { key?: unknown } }).ui?.key, 'error.agentOutdated')
          return true
        },
      )

      assert.deepEqual(f.renames, [], 'nothing was asked of the host')
      assert.equal(f.calls.length, 0, 'the stock method, which writes locally, did not run')
      assert.deepEqual(titleEvents(f.local), [], 'no title was written on this machine')
    } finally {
      f.restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    }
  })

  it('refuses the rename while the host is disconnected', async () => {
    const f = await mounted()
    try {
      // A capability lookup answers "no" when there is no host info, so a
      // disconnected host used to take the same local fallback as an old agent
      // and report neither. The two are different answers: one is retryable and
      // the other needs a reinstall.
      f.setHostPhase('disconnected')

      await assert.rejects(
        f.controller.rename({ sessionId: f.localId, title: 'Offline name' }),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, 'host/not-connected')
          return true
        },
      )

      assert.deepEqual(f.renames, [])
      assert.equal(f.calls.length, 0)
      assert.deepEqual(titleEvents(f.local), [])
    } finally {
      f.restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    }
  })

  it('shows the remote title a rebuilt mirror seeds from', async () => {
    // Removal and re-add rebuild the projection from a snapshot, which is the
    // path the reported bug travelled: the local rename was not in the remote
    // log, so the rebuilt mirror showed the remote's older title instead.
    const test = harness()
    try {
      const seeded = parentSnapshot([])
      test.setRemote([parent])
      test.setSnapshot(parent.sessionId, {
        cursor: seeded.cursor + 1,
        live: true,
        truncated: false,
        events: [
          ...seeded.events,
          {
            seq: seeded.cursor,
            time: REMOTE_EVENT_TIME,
            type: 'session/title',
            data: { title: 'Renamed before the rebuild', messageSeqs: [], source: { kind: 'user' } },
          },
        ],
      })

      await test.service.start()

      const record = Object.values((await test.state()).sessions)
        .find(candidate => candidate.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined)
      const local = test.sessions.get(record.localSessionId)
      assert.ok(local !== undefined)
      assert.deepEqual(titleEvents(local), ['Renamed before the rebuild'])
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
