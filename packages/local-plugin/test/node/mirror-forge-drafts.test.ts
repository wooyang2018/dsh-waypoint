/**
 * Forge opens a draft through the mirror's real single-flight materialization.
 * The fake remote host answers the protocol-shaped mock; no real remote Session,
 * DSH native Forge controller, or real user UI is involved here.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isForgeUnavailableError } from '../../src/errors.ts'
import type { RemoteAgentClient } from '@dsh-waypoint/protocol'
import { RemoteForgePanels } from '../../src/remote/forge.ts'
import { DEFAULT_CAPABILITIES, harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

interface MockCall {
  readonly sessionId: string
  readonly method: string
  readonly args: Record<string, unknown>
  readonly signal: AbortSignal | undefined
}

/** A protocol-client double for the mirror: selection/commands keep the real fixture. */
function forgeClientDouble() {
  const calls: MockCall[] = []
  return {
    calls,
    client: {
      callForgePanel: async (sessionId: string, request: { method: string; args: Record<string, unknown> }, signal?: AbortSignal) => {
        calls.push({ sessionId, method: request.method, args: request.args, signal })
        return request.method === 'worktreeCleanup' ? { ok: true, value: { scheduled: false } } : { ok: true }
      },
      watchForgePanel: async function* (sessionId: string, request: { method: string; args: Record<string, unknown> }, signal: AbortSignal) {
        calls.push({ sessionId, method: request.method, args: request.args, signal })
        yield { directory: '/srv/project', worktree: { editable: false } }
      },
      ensureManagedBundle: async () => { throw new Error('mirror adapter must not drive ensure') },
    } as unknown as RemoteAgentClient,
  }
}

/** Create a draft and the real adapter over real mirror and fake host seams. */
async function draft(options: {
  readonly autoProvision?: boolean
  readonly availability?: 'ready' | 'not-managed' | 'unavailable'
  readonly capability?: boolean
  readonly postCreatePermissionFailure?: boolean
} = {}) {
  const test = harness()
  await test.service.start()
  const localWorkspaceId = test.service.localWorkspaceIds()[0]
  assert.ok(localWorkspaceId)
  const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })
  if (options.postCreatePermissionFailure === true) {
    // A real draft choice is handed over after the remote Session is created
    // and mounted. Make its remote command fail to exercise the handover error.
    await test.service.setPermissionPresetOnHost(blank.localSessionId, 'workspace-write')
    test.setFailCommand(new Error('remote permission handover refused'))
  }
  const wire = forgeClientDouble()
  test.setForgeHost('host-test', options.availability === 'not-managed'
    ? { status: 'not-managed' }
    : options.availability === 'unavailable'
      ? { status: 'unavailable', problem: { kind: 'unavailable', result: { status: 'unavailable', changed: false, reason: 'native-failed', message: 'native ensure refused' } } }
      : { status: 'ready' }, ['health', 'session.create', 'session.rename', 'session.command', 'session.approval', 'session.archive', 'session.unarchive',
    'session.prompt-identity', 'session.snapshot', 'session.event-page', 'session.follow', 'session.pending', 'session.snapshot-pending',
    'session.queue', 'session.preset', 'llm.catalog', 'approval.follow', 'approval.answer',
    ...options.capability === false ? [] : ['forge.panel']])
  const ctx = {
    get: (name: string) => name === 'settings' ? { describe: () => [{ ns: 'locale', value: { preference: 'en' } }] } : test.ctx.get(name),
    logger: test.ctx.logger,
  }
  const panels = new RemoteForgePanels(ctx as never, {
    supportsAgent: (id, capability) => test.hosts.supportsAgent(id, capability),
    agentFor: () => wire.client,
    forgeAvailability: () => test.hosts.forgeAvailability('host-test'),
  }, test.service)
  return {
    ...test,
    blank,
    wire,
    panels,
    lazy: test.liveAgents.get(blank.localSessionId) as unknown as {
      send(message: unknown, target?: unknown, wakeup?: boolean): void
      status: string
      whenIdle(): Promise<void>
    },
    async close() { await test.service.dispose(); await test.ctx.fiber.dispose() },
  }
}

async function until(done: () => boolean, why: string): Promise<void> {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    if (done()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.fail(`not reached: ${why}`)
}

describe('mirror materialization triggered by Forge draft opens', () => {
  it('Forge follow alone materializes once, preserves the local id, and allows the first prompt exactly once', async () => {
    const t = await draft()
    try {
      let release!: () => void
      let entered!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const inCreate = new Promise<void>(resolve => { entered = resolve })
      t.gateCreateSession(gate, entered)
      const opened = t.panels.watch(t.blank.localSessionId, 'follow', {}, new AbortController().signal)
      const firstFrame = opened.next()
      await inCreate
      assert.equal(t.remoteCreates.length, 1)
      assert.equal(t.prompts.length, 0, 'opening Forge never sends a prompt')
      assert.equal(t.service.mirrorFor(t.blank.localSessionId)?.remoteSessionId, '', 'no remote id before create finishes')
      release()
      t.releaseCreateSession()
      assert.deepEqual((await firstFrame).value, { directory: '/srv/project', worktree: { editable: false } })
      const mapping = t.service.mirrorFor(t.blank.localSessionId)
      assert.equal(mapping?.hostId, 'host-test')
      assert.equal(mapping?.remoteSessionId, 'session-local-blank-1')
      const department = Object.values((await t.state()).sessions)
        .filter(record => record.localSessionId === t.blank.localSessionId)
      assert.equal(department.length, 1)
      assert.equal(department[0]?.remoteSessionId, mapping?.remoteSessionId)
      assert.ok(t.liveAgents.has(t.blank.localSessionId), 'local id still names the live Agent')
      assert.equal(t.archived.length, 0)
      assert.equal(t.archivedSessionIds.length, 0)
      // Now the normal first prompt uses the adopted remote delegate instead of
      // repeating the materialization and handover after the pending map drops it.
      t.lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'after opening forge' }] })
      await until(() => t.prompts.length === 1, 'first prompt after Forge materialization')
      assert.equal(t.prompts[0]?.sessionId, 'session-local-blank-1')
      assert.equal(t.prompts[0]?.text, 'after opening forge')
      assert.equal(t.remoteCreates.length, 1)
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(t.prompts.length, 1, 'the prompt is delivered once, not replayed by a second handover')
      assert.deepEqual(t.wire.calls.map(call => [call.method, call.sessionId]), [['follow', 'session-local-blank-1']])
      assert.deepEqual(t.service.takeNotices(), [], 'a successful open queues no fake cleanup notice or error')
    } finally {
      t.releaseCreateSession()
      await t.close()
    }
  })

  it('overlaps Forge follow, an immediate prompt and a second Forge call into one remote create and one prompt', async () => {
    const t = await draft()
    try {
      let release!: () => void
      let entered!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const inCreate = new Promise<void>(resolve => { entered = resolve })
      t.gateCreateSession(gate, entered)
      t.service.setPermissionPresetOnHost(t.blank.localSessionId, 'workspace-write').then(() => {})
      await t.service.forwardApprovalPolicy(t.blank.localSessionId, 'never')
      ;(t.liveAgents.get(t.blank.localSessionId) as unknown as { model: { select(s: { provider: string; model: string }): void } }).model
        .select({ provider: 'deepseek-official', model: 'deepseek-reasoner' })
      const watching = t.panels.watch(t.blank.localSessionId, 'follow', {}, new AbortController().signal).next()
      const refreshing = t.panels.call(t.blank.localSessionId, 'refresh', {})
      t.lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'immediate prompt' }] }, undefined, true)
      await inCreate
      await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal(t.remoteCreates.length, 1, 'all three callers joined the same remote Session create')
      assert.equal(t.prompts.length, 0, 'the prompt waits for materialization and handover')
      assert.equal(t.wire.calls.length, 0, 'no Forge request was issued to a remote Session before materialization')
      release()
      t.releaseCreateSession()
      assert.deepEqual((await watching).value, { directory: '/srv/project', worktree: { editable: false } })
      assert.equal(await refreshing, undefined)
      await until(() => t.prompts.length === 1, 'the one prompt after the joined materialization')
      assert.equal(t.prompts[0]?.sessionId, 'session-local-blank-1')
      assert.equal(t.prompts[0]?.text, 'immediate prompt')
      assert.deepEqual(t.commands.filter(command => command.line === '/permission workspace-write'), [{ hostId: 'host-test', sessionId: 'session-local-blank-1', line: '/permission workspace-write' }])
      assert.deepEqual(t.approvalPolicies, [{ hostId: 'host-test', sessionId: 'session-local-blank-1', policy: 'never' }])
      assert.deepEqual(t.selections, [{ provider: 'deepseek-official', model: 'deepseek-reasoner' }])
      assert.equal(t.remoteCreates.length, 1)
      assert.deepEqual(t.wire.calls.map(call => [call.method, call.sessionId]), [
        ['follow', 'session-local-blank-1'],
        ['refresh', 'session-local-blank-1'],
      ])
      assert.equal(t.lazy.status, 'running', 'the lazy facade delegates status to the adopted remote Agent')
      assert.equal(typeof t.lazy.whenIdle().then, 'function', 'the lazy Agent delegates whileIdle to its adopted remote Agent')
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(t.prompts.length, 1, 'no duplicate prompt from the lazy facade after adoption')
      assert.equal(t.remoteCreates.length, 1)
    } finally {
      t.releaseCreateSession()
      await t.close()
    }
  })

  it('does not create a remote Session or fall into local stock when Forge is unavailable', async () => {
    for (const mode of ['capability', 'ensure'] as const) {
      const t = await draft({
        availability: mode === 'ensure' ? 'unavailable' : 'not-managed',
        capability: mode !== 'capability',
      })
      try {
        let caught: unknown
        try { await t.panels.call(t.blank.localSessionId, 'refresh', {}) } catch (error) { caught = error }
        assert.equal(isForgeUnavailableError(caught), true)
        assert.equal(isForgeUnavailableError(caught) ? caught.details.reason : '', mode === 'capability' ? 'capability-missing' : 'ensure-not-ready')
        assert.equal(t.remoteCreates.length, 0)
        assert.equal(t.wire.calls.length, 0)
        // The draft is untouched and remains materializable when available.
        assert.equal(t.service.mirrorFor(t.blank.localSessionId)?.remoteSessionId, '')
        assert.equal(t.prompts.length, 0)
      } finally { await t.close() }
    }
  })

  it('a failed draft mount leaves the created remote Session adoptable, does not send the first prompt, and doesn’t create another on retry', async () => {
    const t = await draft()
    try {
      t.setFailEnter(true)
      let failure: unknown
      try { await t.panels.call(t.blank.localSessionId, 'refresh', {}) } catch (error) { failure = error }
      assert.equal(isForgeUnavailableError(failure), true)
      assert.equal(isForgeUnavailableError(failure) ? failure.details.reason : '', 'materialize-failed')
      assert.match(isForgeUnavailableError(failure) ? failure.message : '', /agent registration failed/)
      assert.equal(t.remoteCreates.length, 1)
      assert.equal(t.remoteArchived.length, 0, 'a created remote Session is not deleted through an invented route')
      assert.equal(t.prompts.length, 0)
      t.setFailEnter(false)
      // A retry uses the already-created remote Session and the same local id.
      await t.panels.call(t.blank.localSessionId, 'refresh', {})
      assert.equal(t.remoteCreates.length, 1)
      assert.equal(t.service.mirrorFor(t.blank.localSessionId)?.remoteSessionId, 'session-local-blank-1')
      assert.deepEqual(t.wire.calls.map(call => [call.method, call.sessionId]), [['refresh', 'session-local-blank-1']])
      assert.equal(t.archived.length, 0)
    } finally { await t.close() }
  })

  it('a post-create permission handover failure reports materialize-failed and the retry uses one existing remote Session and prompt', async () => {
    const t = await draft({ postCreatePermissionFailure: true })
    try {
      let failure: unknown
      try { await t.panels.call(t.blank.localSessionId, 'refresh', {}) } catch (error) { failure = error }
      assert.equal(isForgeUnavailableError(failure), true)
      assert.equal(isForgeUnavailableError(failure) ? failure.details.reason : '', 'materialize-failed')
      assert.match(isForgeUnavailableError(failure) ? failure.message : '', /remote permission handover refused|permission/)
      assert.equal(t.remoteCreates.length, 1)
      const mapping = t.service.mirrorFor(t.blank.localSessionId)
      assert.equal(mapping?.remoteSessionId, 'session-local-blank-1')
      assert.equal(t.wire.calls.length, 0, 'a failed handover never forwards the Forge method')
      assert.equal(t.prompts.length, 0)
      t.setFailCommand(undefined)
      t.lazy.send({ id: 'after-retry', role: 'user', content: [{ type: 'text', text: 'deliver once' }] })
      await until(() => t.prompts.length === 1, 'prompt after title handover recovery')
      assert.equal(t.prompts[0]?.sessionId, 'session-local-blank-1')
      assert.deepEqual(await t.panels.call(t.blank.localSessionId, 'refresh', {}), undefined)
      // The failed attempt reached the host and was refused (the fixture records
      // each attempt before throwing). The retry uses the adopted delegate,
      // forwards the prompt, and makes no second permission attempt.
      assert.equal(t.commands.filter(command => command.line === '/permission workspace-write').length, 1)
      assert.equal(t.order.filter(entry => entry.startsWith('command:')).length, 0)
      assert.equal(t.remoteCreates.length, 1)
      assert.deepEqual(t.wire.calls.map(call => call.sessionId), ['session-local-blank-1'])
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.equal(t.prompts.length, 1, 'a retry never duplicates the first prompt')
    } finally { await t.close() }
  })

  it('archiving a draft in flight does not forward a Forge call or prompt, creates no receipt, and removes the shadow', async () => {
    const t = await draft()
    try {
      let release!: () => void
      let entered!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const inCreate = new Promise<void>(resolve => { entered = resolve })
      t.gateCreateSession(gate, entered)
      const pending = t.panels.call(t.blank.localSessionId, 'refresh', {})
      pending.catch(() => {})
      t.lazy.send({ id: 'archived-message', role: 'user', content: [{ type: 'text', text: 'must not forward' }] })
      await inCreate
      const outcome = await t.service.archiveRemoteFor(t.blank.localSessionId)
      // A draft still has no effective remote id: the local archive drops the
      // pending entry. The already-running create then follows abandonment.
      assert.equal(outcome.kind, 'no-remote-session')
      release()
      t.releaseCreateSession()
      let failure: unknown
      try { await pending } catch (error) { failure = error }
      assert.equal(isForgeUnavailableError(failure), true)
      assert.equal(isForgeUnavailableError(failure) ? failure.details.reason : '', 'materialize-failed')
      await until(() => t.remoteArchived.length === 1, 'abandoned create is archived with the existing rule')
      assert.deepEqual(t.remoteArchived, ['session-local-blank-1'])
      assert.equal(t.service.forgeArchiveReceipt(t.blank.localSessionId), undefined, 'an abandoned pending draft has no cleanup receipt')
      assert.equal(t.prompts.length, 0)
      assert.equal(t.wire.calls.length, 0, 'Forge did not forward to an abandoned draft')
      assert.equal(t.service.forgeArchiveReceipt(t.blank.localSessionId), undefined, 'blank abandonment has no cleanup receipt')
      assert.equal(t.service.runtimeForLocalSession(t.blank.localSessionId), undefined)
      assert.equal(Object.values((await t.state()).sessions).length, 0)
      assert.deepEqual(t.service.takeNotices(), [])
    } finally { t.releaseCreateSession(); await t.close() }
  })

  it('a draft archived while its mirror is mounting does not forward a Forge call or prompt and creates no receipt', async () => {
    const t = await draft()
    try {
      let release!: () => void
      let entered!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const inMount = new Promise<void>(resolve => { entered = resolve })
      const originalSnapshot = t.hosts.snapshot.bind(t.hosts)
      let first = true
      t.hosts.snapshot = async (...args) => {
        if (first) { first = false; entered(); await gate }
        return await originalSnapshot(...args)
      }
      const pending = t.panels.call(t.blank.localSessionId, 'refresh', {})
      pending.catch(() => {})
      t.lazy.send({ id: 'mounting-message', role: 'user', content: [{ type: 'text', text: 'must not forward after mount abort' }] })
      await inMount
      assert.equal(t.remoteCreates.length, 1)
      await until(() => t.service.mirrorFor(t.blank.localSessionId)?.remoteSessionId === 'session-local-blank-1', 'mapping is active while mounting')
      const archived = await t.service.archiveRemoteFor(t.blank.localSessionId)
      assert.equal(archived.kind, 'archived')
      // With createSession answered, the mirror now has a real remote id and
      // archiveRemoteFor follows the remote-first path. The mount still checks
      // pending.abandoned before adopting it.
      release()
      await assert.rejects(pending, (error: unknown) => isForgeUnavailableError(error) && error.details.reason === 'materialize-failed')
      assert.equal(t.prompts.length, 0)
      assert.equal(t.wire.calls.length, 0, 'the abandoned mount never forwards Forge')
      assert.ok(t.wire.calls.every(call => call.sessionId === 'session-local-blank-1'))
      assert.deepEqual(t.remoteArchived, ['session-local-blank-1', 'session-local-blank-1'])
      assert.equal(t.service.forgeArchiveReceipt(t.blank.localSessionId), undefined, 'abandonment while mounting never leaves a cleanup receipt')
      assert.equal(t.service.runtimeForLocalSession(t.blank.localSessionId), undefined)
      assert.equal(t.archivedSessionIds.length, 0)
    } finally { t.releaseCreateSession(); await t.close() }
  })

  it('clears the receipt map on adapter disposal and routes cleanup only after the shadow is deleted', async () => {
    const test = harness()
    try {
      test.setRemote([parent])
      test.setSnapshot(parent.sessionId, parentSnapshot([]))
      await test.service.start()
      const record = Object.values((await test.state()).sessions)[0]
      assert.ok(record)
      let cleared = 0
      const off = test.service.setForgeArchiveReceipts(() => { cleared += 1 })
      assert.equal((await test.service.archiveRemoteFor(record.localSessionId)).kind, 'archived')
      assert.deepEqual(test.remoteArchived, [parent.sessionId])
      assert.deepEqual(test.service.forgeArchiveReceipt(record.localSessionId), { hostId: 'host-test', remoteSessionId: parent.sessionId })
      assert.equal(test.service.mirrorFor(record.localSessionId), undefined)
      assert.equal(test.service.localSessionId('host-test', parent.sessionId), undefined)
      assert.equal(test.archivedSessionIds.length, 0)
      await assert.rejects(() => test.service.remoteSessionForForgePanel(record.localSessionId), /not a remote mirror/)
      // The real adapter, after the shadow disappeared, reaches only the remote cleanup.
      const cleanups: Array<{ sessionId: string; request: { method: string; args: { revision?: null | number } } }> = []
      const panels = new RemoteForgePanels({ get: () => undefined, logger: test.ctx.logger } as never, {
        supportsAgent: () => true,
        agentFor: () => ({
          async callForgePanel(sessionId: string, request: { method: string; args: { revision?: null | number } }) {
            cleanups.push({ sessionId, request })
            return { ok: true, value: request.args.revision === null ? { scheduled: true, revision: 4 } : null }
          },
        }) as never,
        forgeAvailability: () => ({ status: 'not-managed' }),
      }, test.service)
      assert.equal(panels.owns(record.localSessionId, 'worktreeCleanup'), true)
      assert.equal(panels.owns(record.localSessionId, 'follow'), false)
      assert.deepEqual(await panels.call(record.localSessionId, 'worktreeCleanup', { revision: null }), { scheduled: true, revision: 4 })
      assert.deepEqual(await panels.call(record.localSessionId, 'worktreeCleanup', { revision: 4 }), null)
      assert.deepEqual(cleanups, [
        { sessionId: parent.sessionId, request: { method: 'worktreeCleanup', args: { revision: null } } },
        { sessionId: parent.sessionId, request: { method: 'worktreeCleanup', args: { revision: 4 } } },
      ])
      off()
      assert.equal(test.service.forgeArchiveReceipt(record.localSessionId), undefined)
      assert.equal(panels.owns(record.localSessionId, 'worktreeCleanup'), false)
      await assert.rejects(() => panels.call(record.localSessionId, 'worktreeCleanup', { revision: 5 }), (error: unknown) => isForgeUnavailableError(error) && error.details.reason === 'not-connected')
      assert.equal(cleared, 1)
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('does not issue a receipt when the remote archive refuses and keeps host-scoped receipts isolated', async () => {
    const test = harness()
    try {
      test.setRemote([parent])
      test.setSnapshot(parent.sessionId, parentSnapshot([]))
      await test.service.start()
      test.setForgeHost('host-test', { status: 'ready' }, [...DEFAULT_CAPABILITIES, 'session.unarchive', 'forge.panel'])
      const record = Object.values((await test.state()).sessions)[0]!
      // Sync has settled: wrap only the remote archive call with a refusal,
      // leaving the real local registry and detach behavior intact.
      const realArchive = test.hosts.archiveSession.bind(test.hosts)
      let refuseArchive = true
      test.hosts.archiveSession = async (hostId: string, remoteSessionId: string) => {
        if (refuseArchive) throw new Error('remote archive rejected')
        return await realArchive(hostId, remoteSessionId)
      }
      const failed = await test.service.archiveRemoteFor(record.localSessionId)
      assert.equal(failed.kind, 'failed')
      assert.equal(test.service.forgeArchiveReceipt(record.localSessionId), undefined)
      assert.ok(test.service.mirrorFor(record.localSessionId), 'failed remote archive keeps the local mirror')
      assert.equal(test.sessions.has(record.localSessionId), true)
      assert.equal(test.service.takeNotices()[0]?.kind, 'remoteArchiveFailed')
      refuseArchive = false
      const result = await test.service.archiveRemoteFor(record.localSessionId)
      assert.equal(result.kind, 'archived')
      assert.deepEqual(test.remoteArchived, [parent.sessionId])
      assert.deepEqual(test.service.forgeArchiveReceipt(record.localSessionId), { hostId: 'host-test', remoteSessionId: parent.sessionId })
      // Receipts for another host remain; this host's are forgotten.
      test.service.forgetForgeArchiveReceipts('other-host')
      assert.ok(test.service.forgeArchiveReceipt(record.localSessionId))
      test.service.forgetForgeArchiveReceipts('host-test')
      assert.equal(test.service.forgeArchiveReceipt(record.localSessionId), undefined)
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('Settings workspace archive also makes cleanup routable', async () => {
    const t = harness()
    try {
      t.setRemote([parent])
      t.setSnapshot(parent.sessionId, parentSnapshot([]))
      await t.service.start()
      t.setForgeHost('host-test', { status: 'ready' }, [...DEFAULT_CAPABILITIES, 'session.unarchive', 'forge.panel'])
      const record = Object.values((await t.state()).sessions)[0]!
      const result = await t.service.archiveWorkspaceSession('host-test', parent.sessionId)
      assert.equal(result.archived, true)
      assert.deepEqual(t.remoteArchived, [parent.sessionId])
      assert.deepEqual(t.service.forgeArchiveReceipt(record.localSessionId), { hostId: 'host-test', remoteSessionId: parent.sessionId })
      assert.equal(t.service.mirrorFor(record.localSessionId), undefined)
    } finally { await t.service.dispose(); await t.ctx.fiber.dispose() }
  })
})
