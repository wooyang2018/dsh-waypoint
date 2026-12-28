import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { agentEvents, type Agent, type AgentEventDispatch } from '@deepseek-ai/dsh-agent'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'
import { createScope } from '@deepseek-ai/dsh-scope'
import { installRemoteSessionRename } from '../../src/remote/rename.ts'
import { DEFAULT_CAPABILITIES, harness, parent, parentSnapshot, provideSessionController } from '../support/mirror-fixture.ts'

type Native = { id: string; append(type: string, data: unknown): number; snapshotEvents(): Array<{ type: string; data: unknown }> }

function preStep(dispatch: AgentEventDispatch, text: string) {
  const messages = [{ id: `message-${text}`, role: 'user', content: [{ type: 'text', text }] }] as unknown as UserMessage[]
  return dispatch.waterfall('agent/pre-step', {
    messages, turn: 1, step: 1, signal: new AbortController().signal,
    modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
  }, async () => ({ kind: 'enter', messages }))
}

async function nativeHarness() {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  const controller = provideSessionController(test.ctx).controller
  const restore = installRemoteSessionRename(test.ctx, test.service)
  const state = await test.state() as unknown as { workspaces: Record<string, { anchor: string; localWorkspaceId: string }> }
  const localWorkspaceId = test.service.localWorkspaceIds()[0]
  assert.ok(localWorkspaceId !== undefined)
  const workspace = Object.values(state.workspaces).find(item => item.localWorkspaceId === localWorkspaceId)
  assert.ok(workspace !== undefined)
  const sessions = test.ctx.get('sessions') as unknown as { prepare(data: { id: string; meta: { cwd: string } }): Native }
  const native = sessions.prepare({ id: 'session-native-draft', meta: { cwd: workspace.anchor } })
  const agent: { id: string; session: Native; ctx: unknown } = { id: native.id, session: native, ctx: test.ctx }
  const scope = createScope(test.ctx, agent as unknown as Agent)
  agent.ctx = scope.ctx
  return { test, controller, restore, native, agent, scope }
}

describe('native mirrored-workspace draft titles', () => {
  it('shares one materialization between concurrent renames and first prompt, sending the prompt once', async () => {
    const h = await nativeHarness()
    const { test, native } = h
    try {
      let releaseCreate = (): void => {}
      const gate = new Promise<void>(resolve => { releaseCreate = resolve })
      let entered = false
      test.gateCreateSession(gate, () => { entered = true })
      const first = h.controller.rename({ sessionId: native.id, title: 'One title' } as never)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(entered, true, 'the rename reached remote creation')
      const second = h.controller.rename({ sessionId: native.id, title: 'Two title' } as never)
      const prompt = preStep(agentEvents(test.ctx, h.agent as unknown as Agent), 'queued while naming')
      releaseCreate()
      const [one, two] = await Promise.all([first, second, prompt])
      assert.equal((one as { title: string }).title, 'One title')
      assert.equal((two as { title: string }).title, 'One title')
      assert.equal(test.remoteCreates.length, 1, 'all three callers share one createSession')
      assert.equal(test.renames.length, 1, 'concurrent rename requests do not send two title writes')
      assert.equal(test.renames[0]?.title, 'One title')
      assert.equal(test.prompts.length, 1, 'the prompt is forwarded once, after materialization and title')
      assert.equal(test.prompts[0]?.sessionId, 'session-local-blank-1')
      assert.deepEqual(test.order, ['rename:session-local-blank-1', 'prompt:session-local-blank-1'])
      assert.deepEqual(native.snapshotEvents().filter(event => event.type === 'session/title'), [])
      assert.equal(test.pinnedTitles.length, 0)
    } finally {
      await h.scope.dispose()
      h.restore()
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('materializes remotely before renaming, keeps the original log without a title, and reuses that mirror on first prompt', async () => {
    const h = await nativeHarness()
    const { test, native } = h
    try {
      const accepted = await h.controller.rename({ sessionId: native.id, title: '  Native name  ' } as never)
      const first = (accepted as { title: string; seq: number })
      assert.equal(first.title, 'Native name')
      assert.equal(test.remoteCreates.length, 1)
      const remoteId = test.service.takeOpenSession().localSessionId
      assert.ok(remoteId !== undefined && remoteId !== native.id)
      assert.equal(test.service.mirrorFor(remoteId!)?.remoteSessionId, 'session-local-blank-1')
      assert.equal(test.service.titleOwnedNativeDraft(native as unknown as Session), false, 'the original draft is being released, not titled locally')
      // The new mirror owns the title replay; old native id is not a writable alias.
      assert.deepEqual(test.renames, [{ hostId: 'host-test', sessionId: 'session-local-blank-1', title: '  Native name  ' }])
      assert.deepEqual(native.snapshotEvents().filter(event => event.type === 'session/title'), [])
      assert.equal(test.pinnedTitles.length, 0)
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(test.archived.includes(native.id), true, 'original native draft is released')
      const mirror = test.sessions.get(remoteId!)
      assert.ok(mirror !== undefined)
      assert.equal(test.service.titleOwnedSession(mirror as unknown as Session), true)
      // A direct repeat on the now-moved original cannot create a second remote.
      await assert.rejects(h.controller.rename({ sessionId: native.id, title: 'Stale alias' } as never), /moved to its remote mirror/u)
      assert.equal(test.remoteCreates.length, 1)
    } finally {
      await h.scope.dispose()
      h.restore()
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('reuses a rename materialization for the first prompt and does not duplicate create or rename', async () => {
    const h = await nativeHarness()
    const { test, native } = h
    try {
      const accepted = await h.controller.rename({ sessionId: native.id, title: 'Name first' } as never)
      assert.equal(accepted.title, 'Name first')
      const remoteId = test.remoteCreates.length === 1 ? 'session-local-blank-1' : ''
      await preStep(agentEvents(test.ctx, h.agent as unknown as Agent), 'first message')
      assert.equal(test.remoteCreates.length, 1, 'rename owns the one createSession')
      assert.equal(test.prompts.length, 1)
      assert.equal(test.prompts[0]?.sessionId, remoteId)
      assert.deepEqual(test.renames, [{ hostId: 'host-test', sessionId: remoteId, title: 'Name first' }])
      assert.deepEqual(native.snapshotEvents().filter(event => event.type === 'session/title'), [])
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(test.archived.filter(id => id === native.id).length, 1)
    } finally {
      await h.scope.dispose()
      h.restore()
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('refuses a missing native rename capability before create and never writes a local title', async () => {
    const h = await nativeHarness()
    const { test, native } = h
    try {
      test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'session.rename'))
      await assert.rejects(h.controller.rename({ sessionId: native.id, title: 'Nope' } as never), (error: unknown) =>
        (error as { code?: unknown }).code === 'mirror/unsupported')
      assert.equal(test.remoteCreates.length, 0)
      assert.equal(test.renames.length, 0)
      assert.deepEqual(native.snapshotEvents().filter(event => event.type === 'session/title'), [])
      assert.equal(test.archived.includes(native.id), false)
    } finally {
      await h.scope.dispose()
      h.restore()
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('refuses while disconnected without touching local or remote title', async () => {
    const h = await nativeHarness()
    const { test, native } = h
    try {
      test.setHostPhase('disconnected')
      await assert.rejects(h.controller.rename({ sessionId: native.id, title: 'Offline' } as never), (error: unknown) =>
        (error as { code?: unknown }).code === 'host/not-connected')
      assert.equal(test.remoteCreates.length, 0)
      assert.equal(test.renames.length, 0)
      assert.deepEqual(native.snapshotEvents().filter(event => event.type === 'session/title'), [])
    } finally {
      await h.scope.dispose()
      h.restore()
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
