import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { installRemoteSessionRename } from '../../src/remote/rename.ts'
import { normalizeSessionTitle } from '@deepseek-ai/dsh-session-title'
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
 * The draft case goes through `startBlankSession`, because a draft has no remote
 * Session to rename until the first prompt materializes one.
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

  it('tells the user when a draft title never reached the remote', async () => {
    // A draft's rename is local until the first prompt creates the remote
    // Session; the hand-off is best effort so a refused title cannot cost the
    // message. That makes the failure invisible unless it is reported: the title
    // is not *pinned* on the remote, so the remote's own titler will overwrite it
    // once the first turn ends.
    const f = await mounted()
    try {
      const localWorkspaceId = f.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId !== undefined)
      const blank = await f.service.startBlankSession('host-test', { localWorkspaceId })
      const lazy = f.liveAgents.get(blank.localSessionId) as unknown as {
        send(message: unknown, target?: unknown, wakeup?: boolean): void
      }
      await f.controller.rename({ sessionId: blank.localSessionId, title: 'Draft name' })
      f.service.takeNotices()

      f.setFailRename(new Error('remote refused the title'))
      lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] }, undefined, true)
      await until(() => f.prompts.length > 0, 'the first prompt to be forwarded')

      const notices = f.service.takeNotices()
      const failure = notices.find(notice => notice.kind === 'mirrorRenameFailed')
      assert.ok(failure !== undefined, 'the failed title hand-off is reported, not just logged')
      assert.equal(failure.localSessionId, blank.localSessionId)
      assert.equal(failure.ui.key, 'error.mirrorDraftTitleFailed')
      // The prompt still went out: a refused title must not cost the message.
      assert.equal(f.prompts.length, 1)
    } finally {
      f.restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    }
  })

  it('refuses a blank title before any remote call', async () => {
    const f = await mounted()
    try {
      await assert.rejects(f.controller.rename({ sessionId: f.localId, title: '  \n\t ' }), (error: unknown) => {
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
    } finally {
      f.restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    }
  })

  it('matches the pinned DSH title normalizer on every empty-title class', async () => {
    // The local emptiness check copies DSH's cleaning rules because the title
    // service has no validate-only entry point. Use that service's own exported
    // normalizer as the oracle: a title is accepted here exactly when DSH's
    // normalization leaves visible text. The large byte budget only avoids
    // truncation deciding emptiness for these probe strings.
    const TITLE_BUDGET = 1_000_000
    const inputs: readonly string[] = [
      '',
      '   ',
      '\n\t\r',
      '\u00A0\u2000\u3000',
      '\u0000\u0001\u0007\u0008\u001F',
      '\u007F\u0080\u009B',
      '\u001B[31m\u001B[0m',
      '\u001B]0;title\u0007',
      '\u001B]0;unterminated',
      '\u009D0;title\u0007',
      '\u001B(B',
      '\u200B\u200E\u200F\u202A\u202E\u2060\u2066\u2069\uFEFF',
      '  \u001B[38;5;1m\u202E\u200B\u0001  ',
      'Quarterly plan',
      '  Quarterly\tplan  ',
      '  \u001B[31mQuarterly\u001B[0m  ',
      'A\u200B\u0000\u009B',
      '😀',
    ]
    for (const input of inputs) {
      const f = await mounted()
      try {
        const oracleAccepts = normalizeSessionTitle(input, TITLE_BUDGET) !== ''
        const result = await f.controller.rename({ sessionId: f.localId, title: input }).then(
          accepted => ({ ok: true as const, accepted }),
          (error: unknown) => ({ ok: false as const, error }),
        )
        if (!result.ok) {
          assert.equal(
            oracleAccepts,
            false,
            `the interposer rejected ${JSON.stringify(input)}, but DSH's normalizer accepts it`,
          )
          assert.equal((result.error as { code?: unknown }).code, 'session/title-invalid')
          assert.deepEqual(f.renames, [], 'a title DSH rejects must not reach the tunnel')
          assert.equal(f.calls.length, 0)
        } else {
          assert.equal(
            oracleAccepts,
            true,
            `the interposer forwarded ${JSON.stringify(input)}, but DSH's normalizer rejects it`,
          )
          assert.deepEqual(f.renames, [{
            hostId: 'host-test',
            sessionId: parent.sessionId,
            title: input,
          }], 'an accepted title travels unchanged; normalization belongs to the host')
        }
      } finally {
        f.restore()
        await f.service.dispose()
        await f.ctx.fiber.dispose()
      }
    }
  })

  it('uses the same pinned DSH release as the title normalizer oracle', () => {
    const readVersion = (relative: string): string => {
      const text = readFileSync(new URL(relative, import.meta.url), 'utf8')
      return (JSON.parse(text) as { version: string }).version
    }
    assert.equal(
      readVersion('../../node_modules/@deepseek-ai/dsh-session-title/package.json'),
      readVersion('../../node_modules/@deepseek-ai/dsh-session/package.json'),
      'the normalizer oracle must come from the same DSH build as the session runtime',
    )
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

  it('refuses to start a renamed draft when the agent cannot take its title', async () => {
    const f = await mounted()
    try {
      const localWorkspaceId = f.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId !== undefined)
      const blank = await f.service.startBlankSession('host-test', { localWorkspaceId })
      const lazy = f.liveAgents.get(blank.localSessionId) as unknown as {
        send(message: unknown, target?: unknown, wakeup?: boolean): void
      }

      // A draft has no remote Session, so the rename is local — and it is a
      // promise that the first prompt keeps by handing the name to the Session it
      // creates.
      await f.controller.rename({ sessionId: blank.localSessionId, title: 'Draft name' })
      f.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'session.rename'))
      f.service.takeNotices()

      lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] }, undefined, true)
      let notices: ReturnType<typeof f.service.takeNotices> = []
      await until(() => (notices = f.service.takeNotices()).length > 0, 'the refusal to be reported')

      // Nothing was created. Materializing would have produced a conversation
      // whose name the host's own titler replaces, which is the loss the
      // hand-off exists to prevent; refusing first leaves the draft intact.
      assert.deepEqual(f.remoteCreates, [], 'no remote Session was created')
      assert.deepEqual(f.prompts, [], 'the prompt was not forwarded')
      assert.deepEqual(f.renames, [])
      const blankSession = f.sessions.get(blank.localSessionId)
      assert.ok(blankSession !== undefined)
      assert.deepEqual(titleEvents(blankSession), ['Draft name'], 'the draft keeps the name the user typed')
      const failure = notices.find(notice => notice.kind === 'mirrorPromptFailed')
      assert.ok(failure !== undefined, 'the refusal reaches the page, not only the log')
      assert.equal(failure.ui.key, 'error.agentOutdated')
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

  it('applies a renamed draft title to the Session the first prompt creates', async () => {
    const f = await mounted()
    try {
      const localWorkspaceId = f.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId !== undefined)
      const blank = await f.service.startBlankSession('host-test', { localWorkspaceId })
      const lazy = f.liveAgents.get(blank.localSessionId) as unknown as {
        send(message: unknown, target?: unknown, wakeup?: boolean): void
      }

      // No remote Session exists yet, so the rename is a local write: the same
      // thing the pre-fix code did, and correct here.
      await f.controller.rename({ sessionId: blank.localSessionId, title: 'Draft name' })
      assert.deepEqual(f.renames, [])
      const blankSession = f.sessions.get(blank.localSessionId)
      assert.ok(blankSession !== undefined)
      assert.deepEqual(titleEvents(blankSession), ['Draft name'])

      lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] }, undefined, true)
      await until(() => f.prompts.length > 0, 'the first prompt to be forwarded')

      // The created remote Session carries the name the user typed before
      // sending, and it does so before the prompt is forwarded — the title is
      // applied at materialization, not after the turn.
      const created = f.remoteCreates[0]?.workspaceId === undefined ? undefined : f.remoteCreates[0]
      assert.ok(created !== undefined)
      assert.deepEqual(f.renames, [{
        hostId: 'host-test',
        sessionId: f.prompts[0]?.sessionId,
        title: 'Draft name',
      }])
      // Title first, then the model selection, then the prompt: materialization
      // applies both facts the draft recorded before it hands the message over, or
      // the turn runs under whatever the host had. The selection is here because a
      // draft now carries the route it was created under — creation resolves it
      // against the host's catalog, so forwarding it is what keeps the first turn
      // off a provider that host may not serve.
      assert.deepEqual(f.order, [
        `rename:${f.prompts[0]?.sessionId}`,
        `selection:${f.prompts[0]?.sessionId}`,
        `prompt:${f.prompts[0]?.sessionId}`,
      ])
      assert.equal(blankSession.seq > 0, true, 'the local draft log is unchanged by the forward')
      // The draft's title is this machine's own write, and the record
      // materialization creates starts with nothing accounted for. Reading that
      // title as remote content the record lags behind recorded a hole in a
      // conversation that has none.
      assert.equal(
        blankSession.snapshotEvents().some(event => event.type === 'plugin:dsh-waypoint/log-gap'),
        false,
        'the title the draft already held is not remote content the new record has missed',
      )
    } finally {
      f.restore()
      await f.service.dispose()
      await f.ctx.fiber.dispose()
    }
  })
})
