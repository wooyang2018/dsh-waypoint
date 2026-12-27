import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { agentEvents, type Agent, type AgentEventDispatch } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import { createScope } from '@deepseek-ai/dsh-scope'
import { harness } from '../support/mirror-fixture.ts'

/**
 * The user message these cases start a turn from.
 *
 * A real `UserMessage` carries branded ids and the wire's full content union; the
 * mirror only reads the text and the identity, so the cases build this narrow shape
 * and {@link preStep} widens it once. Extra fields the Host's own message carries
 * (a `source`, for instance) are allowed and ignored here.
 */
type TurnMessage = {
  id: string
  role: string
  content: ReadonlyArray<{ type: string; text: string }>
  readonly [extra: string]: unknown
}

/** The route every step in these cases carries; none of them asserts on it. */
const STEP_MODEL = { provider: 'deepseek-official', model: 'deepseek-flash' }

/**
 * Dispatch one `agent/pre-step`, which is the only waterfall these cases drive.
 *
 * The payload is the Host's own event shape, and it also carries `modelSelection`.
 * `next` is the default the listener chain wraps: enter the step with the same
 * message, which the mirror's interposer is expected to replace or refuse.
 * @param dispatch - the fused dispatcher for the Session's Agent.
 * @param messages - the messages the turn starts from.
 * @param turn - turn number the case asserts against.
 * @returns the composed decision.
 */
function preStep(dispatch: AgentEventDispatch, messages: TurnMessage[], turn: number) {
  const widened = messages as unknown as UserMessage[]
  return dispatch.waterfall(
    'agent/pre-step',
    { messages: widened, turn, step: 1, signal: new AbortController().signal, modelSelection: STEP_MODEL },
    async () => ({ kind: 'enter', messages: widened }),
  )
}

/**
 * Pump timers until `done` holds.
 *
 * The bound exists so a case cannot hang, and reaching it must FAIL: returning
 * quietly let the assertions that followed run against a state the mirror had
 * never reached, so a wait that timed out read as a passing case. `assert.fail`
 * carries this call site in its stack, which is what names the wait that hung.
 * @param done - condition the case is waiting for.
 * @param attempts - how many 5ms ticks to give it before failing.
 */
async function waitFor(done: () => boolean, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (done()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(`waitFor: the condition did not hold within ${attempts} ticks`)
}

describe('lazy remote Session creation', () => {
  it('keeps the native blank Session and creates the remote Session with its selected preset', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const projection = (session: { snapshotEvents(): Array<{ type: string; data: unknown }> }): unknown => {
        for (const event of [...session.snapshotEvents()].reverse()) {
          if (event.type !== 'agent-preset/selected') continue
          const preset = (event.data as { agentPreset?: unknown }).agentPreset
          if (typeof preset === 'string') return preset
        }
        return undefined
      }
      const modelProjection = (session: { snapshotEvents(): Array<{ type: string; data: unknown }> }): unknown => {
        for (const event of [...session.snapshotEvents()].reverse()) {
          if (event.type !== 'model/selection') continue
          const data = event.data as { provider?: unknown; model?: unknown }
          if (typeof data.provider === 'string' && typeof data.model === 'string') {
            return { lastUsed: { provider: data.provider, model: data.model } }
          }
        }
        return undefined
      }
      test.ctx.provide('sessionProjections', {
        stateOf: (session: never, key: string) => key === 'agentPreset'
          ? projection(session)
          : key === 'modelSelection' ? modelProjection(session) : undefined,
      } as never)
      test.ctx.provide('agentPresets', {
        defaultId: 'standard',
        select: (agent: { session: { append(type: string, data: unknown): void } }, id: string) => {
          agent.session.append('agent-preset/selected', { agentPreset: id })
          return id
        },
      } as never)
      const blank = await test.service.startBlankSession('host-test', {
        localWorkspaceId,
        agentPreset: 'standard',
      })
      const lazy = test.liveAgents.get(blank.localSessionId) as unknown as {
        send(message: unknown, target?: unknown, wakeup?: boolean): void
      } & { session: { append(type: string, data: unknown): void } }
      await (test.ctx.get('agentPresets') as unknown as {
        select(agent: unknown, id: string): Promise<string>
      }).select(lazy, 'ptc')
      ;(lazy as unknown as {
        model: { select(selection: { provider: string; model: string }): void }
      }).model.select({ provider: 'deepseek-official', model: 'deepseek-reasoner' })
      lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] }, undefined, true)
      for (let attempt = 0; attempt < 100 && test.prompts.length === 0; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.equal(test.remoteCreates.length, 1)
      assert.equal(test.remoteCreates[0]?.agentPreset, 'ptc')
      assert.equal(test.prompts.length, 1)
      assert.equal(test.prompts[0]?.text, 'hello')
      // The pick is forwarded as its own call once the remote Session exists, not
      // as a field on the prompt that follows it.
      assert.deepEqual(test.selections, [{ provider: 'deepseek-official', model: 'deepseek-reasoner' }])
      const state = await test.state()
      const mapped = Object.values(state.sessions).find(session => session.localSessionId === blank.localSessionId)
      assert.ok(mapped)
      assert.ok(test.liveAgents.has(blank.localSessionId))
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not forward the first prompt of a draft archived while it was materializing', async () => {
    // The first prompt is what creates the remote Session, so an archive landing
    // while that call is in flight used to finish materializing anyway: the row
    // was archived and hidden while the prompt ran on a Session nobody could see.
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })

      const hosts = test.hosts as unknown as {
        createSession: (...args: unknown[]) => Promise<{ sessionId: string }>
      }
      const relay = hosts.createSession.bind(hosts)
      let reached = false
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      hosts.createSession = async (...args) => {
        reached = true
        await gate
        return relay(...args)
      }

      const lazy = test.liveAgents.get(blank.localSessionId) as unknown as {
        send(message: unknown): void
      }
      lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] })
      await waitFor(() => reached)

      // The archive interposer writes the local archive first, then calls this.
      await test.service.archiveRemoteFor(blank.localSessionId)
      release()
      await waitFor(() => test.remoteArchived.length > 0)

      assert.equal(test.remoteCreates.length, 1, 'the create call was already in flight')
      assert.equal(test.prompts.length, 0, 'the archived draft must not forward its prompt')
      assert.equal(test.service.runtimeForLocalSession(blank.localSessionId), undefined,
        'and no mirror may be running behind an archived row')
      assert.deepEqual(test.service.takeNotices(), [], 'archiving is not a failure to report')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('stops a draft archived while its mirror was mounting', async () => {
    // The second window: `createSession` has answered, so the record no longer
    // looks like a draft and the archive takes the ordinary path — while the mount
    // is still in flight. It used to finish, mount a runtime and start forwarding.
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })

      const hosts = test.hosts as unknown as {
        snapshot: (...args: unknown[]) => Promise<unknown>
      }
      const relay = hosts.snapshot.bind(hosts)
      let reached = false
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      hosts.snapshot = async (...args) => {
        reached = true
        await gate
        return relay(...args)
      }

      const lazy = test.liveAgents.get(blank.localSessionId) as unknown as {
        send(message: unknown): void
      }
      lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] })
      await waitFor(() => reached)
      assert.equal(test.remoteCreates.length, 1, 'the remote Session exists by now')

      await test.service.archiveRemoteFor(blank.localSessionId)
      release()
      // Either the mount finished and forwarded the prompt (the defect), or the
      // teardown archived the Session a second time (the fix).
      await waitFor(() => test.prompts.length > 0 || test.remoteArchived.length >= 2)

      assert.equal(test.prompts.length, 0, 'an archive during the mount must still stop the prompt')
      assert.equal(test.service.runtimeForLocalSession(blank.localSessionId), undefined,
        'the mounted runtime is torn down rather than left projecting')
      assert.deepEqual(test.service.takeNotices(), [])
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('has no local queue to migrate: a draft asks the host that will own its queue', async () => {
    // A draft is a local Session with no remote counterpart, so it holds no queue:
    // anything the user types is the remote's from the moment the first prompt
    // creates it. This used to be a migration between two local inboxes, and the
    // window it protected — a delete landing on an inbox the runtime does not read
    // — cannot exist once there is only one queue, on the host.
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })
      const lazy = test.liveAgents.get(blank.localSessionId) as unknown as {
        send(message: unknown): void
        inbox: { readonly nextTurn: readonly unknown[]; readonly hasPending: boolean }
      }
      assert.equal(lazy.inbox.hasPending, false, 'a draft holds nothing locally')

      lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'first' }] })
      for (let attempt = 0; attempt < 100 && test.prompts.length === 0; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.equal(test.prompts.length, 1, 'the first prompt materialized the Session')

      const record = Object.values((await test.state()).sessions)
        .find(candidate => candidate.localSessionId === blank.localSessionId)
      assert.ok(record !== undefined)
      // Once materialized the queue is a read of the host's own inbox, so an item
      // the host holds is what the dock shows — and nothing was migrated to get it.
      test.setPending(record.remoteSessionId, {
        queue: {
          'next-turn': [{ id: 'host-1', role: 'user', content: [{ type: 'text', text: 'queued there' }] }],
          'next-step': [],
        },
        plan: { active: false },
      })
      await test.poll(record.remoteSessionId)
      const materialized = test.liveAgents.get(blank.localSessionId) as unknown as {
        inbox: { nextTurn: readonly unknown[] }
      }
      assert.deepEqual(
        materialized.inbox.nextTurn.map(message => (message as { id?: string }).id),
        ['host-1'],
        'the queue is the host\u2019s, read rather than migrated',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('retries a failed promotion against the same remote Session', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-retry', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'retry-message', role: 'user', content: [{ type: 'text', text: 'retry me' }] }
        test.setFailPrompt(true)
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.remoteCreates.length, 1)
        assert.equal(test.prompts.length, 0)

        test.setFailPrompt(false)
        const decision = await preStep(dispatch, [message], 2)
        assert.equal(decision.kind, 'reject')
        assert.equal(test.remoteCreates.length, 1)
        assert.deepEqual(test.prompts.map(prompt => prompt.text), ['retry me'])
        assert.ok(test.service.takeOpenSessionId())
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('archives the remote Session when the draft closes while createSession is in flight', async () => {
    // The promotion had created a remote Session; the draft was disposed before
    // that answer arrived, which drops the map entry carrying the promotion. With
    // no marker on the promotion itself the work carried on and mounted a mirror
    // — and left a live remote Session — for a draft nobody can open again.
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-closed', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'closed-message', role: 'user', content: [{ type: 'text', text: 'close me' }] }
        let release = (): void => {}
        const gate = new Promise<void>(resolve => { release = resolve })
        let entered = false
        test.gateCreateSession(gate, () => { entered = true })
        const promotion = preStep(dispatch, [message], 1)
        await waitFor(() => entered)

        // The user closes the draft while its remote Session is still being created.
        test.ctx.emit('agent/disposed' as never, agent as never)
        release()

        await assert.rejects(promotion)
        assert.equal(test.remoteCreates.length, 1)
        assert.deepEqual(test.prompts.map(prompt => prompt.text), [], 'nothing is forwarded for a closed draft')
        assert.deepEqual(
          test.remoteArchived,
          ['session-local-blank-1'],
          'the Session it created is archived instead of left live and invisible',
        )
        assert.equal(
          Object.values((await test.state()).sessions).length,
          0,
          'no mirror may be mounted for the closed draft',
        )
      } finally {
        test.releaseCreateSession()
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('retries after an early host-disconnected promotion failure', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-host-retry', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'host-retry-message', role: 'user', content: [{ type: 'text', text: 'host retry' }] }
        test.setHostPhase('disconnected')
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.remoteCreates.length, 0)
        test.setHostPhase('connected')
        const decision = await preStep(dispatch, [message], 2)
        assert.equal(decision.kind, 'reject')
        assert.equal(test.remoteCreates.length, 1)
        assert.deepEqual(test.prompts.map(prompt => prompt.text), ['host retry'])
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not fall back to local when a promotion retry loses its workspace', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-lost-target', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'lost-target', role: 'user', content: [{ type: 'text', text: 'stay remote' }] }
        test.setFailPrompt(true)
        await assert.rejects(preStep(dispatch, [message], 1))
        native.header.cwd = '/tmp/not-a-mirror'
        await assert.rejects(preStep(dispatch, [message], 2))
        assert.equal(test.prompts.length, 0)
        assert.equal(test.service.takeOpenSessionId(), undefined)
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not reuse a remote Session after a preset mismatch and can recover after the preset is correct', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string; agentPreset: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-preset', meta: { cwd: anchor, agentPreset: 'ptc' } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'preset-message', role: 'user', content: [{ type: 'text', text: 'use ptc' }] }
        test.setCreatedPreset('standard')
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.remoteCreates.length, 1)
        assert.equal(test.prompts.length, 0)

        test.setCreatedPreset('ptc')
        const decision = await preStep(dispatch, [message], 2)
        assert.equal(decision.kind, 'reject')
        assert.equal(test.remoteCreates.length, 2)
        assert.deepEqual(test.prompts.map(prompt => prompt.text), ['use ptc'])
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('archives the remote Session when promotion cannot create its mirror', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-remote-cleanup', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'cleanup-message', role: 'user', content: [{ type: 'text', text: 'clean me' }] }
        test.setFailEnter(true)
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.remoteCreates.length, 1)
        await test.service.dispose()
        assert.deepEqual(test.remoteArchived, ['session-local-blank-1'])
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.ctx.fiber.dispose()
    }
  })

  it('archives an unfinished promoted native draft when the plugin releases it', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-release', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'release-message', role: 'user', content: [{ type: 'text', text: 'release me' }] }
        test.setFailPrompt(true)
        await assert.rejects(preStep(dispatch, [message], 1))
        await test.service.dispose()
        assert.ok(test.archived.includes(native.id))
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.ctx.fiber.dispose()
    }
  })

  it('forwards every claimed user prompt and ignores injected user-role context', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-multi', meta: { cwd: anchor } })
      const nativeAgent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, nativeAgent)
      nativeAgent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, nativeAgent as unknown as Agent)
        const messages = [
          { id: 'context', role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'clock' }] },
          { id: 'first', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
          { id: 'second', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
        ]
        const decision = await preStep(dispatch, messages, 1)
        assert.equal(decision.kind, 'reject')
        assert.deepEqual(test.prompts.map(prompt => prompt.text), ['first', 'second'])
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not promote a subagent first prompt', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string; parentSession: string } }): { id: string; header: { cwd: string } }
      }
      const child = sessions.prepare({ id: 'native-child', meta: { cwd: anchor, parentSession: 'parent' } })
      const agent = { id: child.id, session: child, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'child-message', role: 'user', content: [{ type: 'text', text: 'child work' }] }
        const decision = await preStep(dispatch, [message], 1)
        assert.equal(decision.kind, 'enter')
        assert.equal(test.remoteCreates.length, 0)
        assert.equal(test.prompts.length, 0)
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('cleans up a blank Session when its Agent cannot be registered', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const before = new Set(test.sessions.keys())
      test.setFailEnter(true)
      await assert.rejects(test.service.startBlankSession('host-test', { localWorkspaceId }))
      assert.equal([...test.sessions.keys()].some(id => !before.has(id)), false, 'the failed blank is deleted, not left behind')
      for (const id of test.archived) assert.equal(before.has(id), false, 'a deleted blank is never locally archived')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps the native prompt when the remote prompt is rejected', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-failure', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        test.setFailPrompt(true)
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'failure-message', role: 'user', content: [{ type: 'text', text: 'do not lose me' }] }
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.archived.includes(native.id), false)
        assert.equal(test.prompts.length, 0)
        assert.equal(test.service.takeOpenSessionId(), undefined)
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('blank remote Session deduplication', () => {
  it('coalesces concurrent blank-session creation for one workspace', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const [first, second] = await Promise.all([
        test.service.startBlankSession('host-test', { localWorkspaceId }),
        test.service.startBlankSession('host-test', { localWorkspaceId }),
      ])
      assert.equal(first.localSessionId, second.localSessionId)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('retries a failed promotion against the same remote Session', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-retry', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'retry-message', role: 'user', content: [{ type: 'text', text: 'retry me' }] }
        test.setFailPrompt(true)
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.remoteCreates.length, 1)
        assert.equal(test.prompts.length, 0)

        test.setFailPrompt(false)
        const decision = await preStep(dispatch, [message], 2)
        assert.equal(decision.kind, 'reject')
        assert.equal(test.remoteCreates.length, 1)
        assert.deepEqual(test.prompts.map(prompt => prompt.text), ['retry me'])
        assert.ok(test.service.takeOpenSessionId())
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('retries after an early host-disconnected promotion failure', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-host-retry', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'host-retry-message', role: 'user', content: [{ type: 'text', text: 'host retry' }] }
        test.setHostPhase('disconnected')
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.remoteCreates.length, 0)
        test.setHostPhase('connected')
        const decision = await preStep(dispatch, [message], 2)
        assert.equal(decision.kind, 'reject')
        assert.equal(test.remoteCreates.length, 1)
        assert.deepEqual(test.prompts.map(prompt => prompt.text), ['host retry'])
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not fall back to local when a promotion retry loses its workspace', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-lost-target', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'lost-target', role: 'user', content: [{ type: 'text', text: 'stay remote' }] }
        test.setFailPrompt(true)
        await assert.rejects(preStep(dispatch, [message], 1))
        native.header.cwd = '/tmp/not-a-mirror'
        await assert.rejects(preStep(dispatch, [message], 2))
        assert.equal(test.prompts.length, 0)
        assert.equal(test.service.takeOpenSessionId(), undefined)
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not reuse a remote Session after a preset mismatch and can recover after the preset is correct', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string; agentPreset: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-preset', meta: { cwd: anchor, agentPreset: 'ptc' } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'preset-message', role: 'user', content: [{ type: 'text', text: 'use ptc' }] }
        test.setCreatedPreset('standard')
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.remoteCreates.length, 1)
        assert.equal(test.prompts.length, 0)

        test.setCreatedPreset('ptc')
        const decision = await preStep(dispatch, [message], 2)
        assert.equal(decision.kind, 'reject')
        assert.equal(test.remoteCreates.length, 2)
        assert.deepEqual(test.prompts.map(prompt => prompt.text), ['use ptc'])
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('archives an unfinished promoted native draft when the plugin releases it', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-release', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'release-message', role: 'user', content: [{ type: 'text', text: 'release me' }] }
        test.setFailPrompt(true)
        await assert.rejects(preStep(dispatch, [message], 1))
        await test.service.dispose()
        assert.ok(test.archived.includes(native.id))
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.ctx.fiber.dispose()
    }
  })

  it('forwards every claimed user prompt and ignores injected user-role context', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-multi', meta: { cwd: anchor } })
      const nativeAgent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, nativeAgent)
      nativeAgent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, nativeAgent as unknown as Agent)
        const messages = [
          { id: 'context', role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'clock' }] },
          { id: 'first', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
          { id: 'second', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
        ]
        const decision = await preStep(dispatch, messages, 1)
        assert.equal(decision.kind, 'reject')
        assert.deepEqual(test.prompts.map(prompt => prompt.text), ['first', 'second'])
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not promote a subagent first prompt', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string; parentSession: string } }): { id: string; header: { cwd: string } }
      }
      const child = sessions.prepare({ id: 'native-child', meta: { cwd: anchor, parentSession: 'parent' } })
      const agent = { id: child.id, session: child, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'child-message', role: 'user', content: [{ type: 'text', text: 'child work' }] }
        const decision = await preStep(dispatch, [message], 1)
        assert.equal(decision.kind, 'enter')
        assert.equal(test.remoteCreates.length, 0)
        assert.equal(test.prompts.length, 0)
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('cleans up a blank Session when its Agent cannot be registered', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const before = new Set(test.sessions.keys())
      test.setFailEnter(true)
      await assert.rejects(test.service.startBlankSession('host-test', { localWorkspaceId }))
      assert.equal([...test.sessions.keys()].some(id => !before.has(id)), false, 'the failed blank is deleted, not left behind')
      for (const id of test.archived) assert.equal(before.has(id), false, 'a deleted blank is never locally archived')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps the native prompt when the remote prompt is rejected', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-failure', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        test.setFailPrompt(true)
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'failure-message', role: 'user', content: [{ type: 'text', text: 'do not lose me' }] }
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.archived.includes(native.id), false)
        assert.equal(test.prompts.length, 0)
        assert.equal(test.service.takeOpenSessionId(), undefined)
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('ephemeral remote drafts', () => {
  it('fails closed before announce when a new Session cannot carry the title guard', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId !== undefined)
      test.setFailSessionGuard(true)
      await assert.rejects(
        test.service.startBlankSession('host-test', { localWorkspaceId }),
        /not writable for title protection/u,
      )
      assert.equal(test.liveAgents.size, 0, 'an unprotected Session never registers an Agent')
      assert.deepEqual(await test.state().then(state => Object.keys(state.sessions)), [], 'no mirror row is registered for the refused Session')
      assert.deepEqual(test.remoteCreates, [], 'no remote Session is created for a local draft whose guard failed')
      test.setFailSessionGuard(false)
      const healthy = await test.service.startBlankSession('host-test', { localWorkspaceId })
      assert.ok(test.sessions.has(healthy.localSessionId), 'a protectable Session still creates and announces normally')
      assert.equal(test.liveAgents.has(healthy.localSessionId), true)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('deletes an unsent draft when the plugin is disposed', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })
      await test.service.dispose()
      assert.equal(test.sessions.has(blank.localSessionId), false)
      assert.equal(test.archived.includes(blank.localSessionId), false)
    } finally {
      await test.ctx.fiber.dispose()
    }
  })
})

describe('blank Session reuse', () => {
  it('reuses an existing unsent blank for the same workspace', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const first = await test.service.startBlankSession('host-test', { localWorkspaceId })
      const second = await test.service.startBlankSession('host-test', { localWorkspaceId })
      assert.equal(second.localSessionId, first.localSessionId)
      assert.equal(test.remoteCreates.length, 0)
      const differentPreset = await test.service.startBlankSession('host-test', {
        localWorkspaceId,
        agentPreset: 'ptc',
      })
      assert.notEqual(differentPreset.localSessionId, first.localSessionId)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('native draft promotion', () => {
  it('promotes the first native prompt into a remote mirror without running a local step', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-draft', meta: { cwd: anchor } })
      const nativeAgent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, nativeAgent)
      nativeAgent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, nativeAgent as unknown as Agent)
        const message = { id: 'native-message', role: 'user', content: [{ type: 'text', text: 'promote me' }] }
        const decision = await preStep(dispatch, [message], 1)
        assert.equal(decision.kind, 'reject')
        assert.equal(test.remoteCreates.length, 1)
        assert.equal(test.prompts.length, 1)
        assert.equal(test.prompts[0]?.text, 'promote me')
        assert.ok(test.service.takeOpenSessionId())
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('retries a failed promotion against the same remote Session', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-retry', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'retry-message', role: 'user', content: [{ type: 'text', text: 'retry me' }] }
        test.setFailPrompt(true)
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.remoteCreates.length, 1)
        assert.equal(test.prompts.length, 0)

        test.setFailPrompt(false)
        const decision = await preStep(dispatch, [message], 2)
        assert.equal(decision.kind, 'reject')
        assert.equal(test.remoteCreates.length, 1)
        assert.deepEqual(test.prompts.map(prompt => prompt.text), ['retry me'])
        assert.ok(test.service.takeOpenSessionId())
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('retries after an early host-disconnected promotion failure', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-host-retry', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'host-retry-message', role: 'user', content: [{ type: 'text', text: 'host retry' }] }
        test.setHostPhase('disconnected')
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.remoteCreates.length, 0)
        test.setHostPhase('connected')
        const decision = await preStep(dispatch, [message], 2)
        assert.equal(decision.kind, 'reject')
        assert.equal(test.remoteCreates.length, 1)
        assert.deepEqual(test.prompts.map(prompt => prompt.text), ['host retry'])
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not fall back to local when a promotion retry loses its workspace', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-lost-target', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'lost-target', role: 'user', content: [{ type: 'text', text: 'stay remote' }] }
        test.setFailPrompt(true)
        await assert.rejects(preStep(dispatch, [message], 1))
        native.header.cwd = '/tmp/not-a-mirror'
        await assert.rejects(preStep(dispatch, [message], 2))
        assert.equal(test.prompts.length, 0)
        assert.equal(test.service.takeOpenSessionId(), undefined)
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not reuse a remote Session after a preset mismatch and can recover after the preset is correct', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string; agentPreset: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-preset', meta: { cwd: anchor, agentPreset: 'ptc' } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'preset-message', role: 'user', content: [{ type: 'text', text: 'use ptc' }] }
        test.setCreatedPreset('standard')
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.remoteCreates.length, 1)
        assert.equal(test.prompts.length, 0)

        test.setCreatedPreset('ptc')
        const decision = await preStep(dispatch, [message], 2)
        assert.equal(decision.kind, 'reject')
        assert.equal(test.remoteCreates.length, 2)
        assert.deepEqual(test.prompts.map(prompt => prompt.text), ['use ptc'])
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('archives an unfinished promoted native draft when the plugin releases it', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-release', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'release-message', role: 'user', content: [{ type: 'text', text: 'release me' }] }
        test.setFailPrompt(true)
        await assert.rejects(preStep(dispatch, [message], 1))
        await test.service.dispose()
        assert.ok(test.archived.includes(native.id))
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.ctx.fiber.dispose()
    }
  })

  it('forwards every claimed user prompt and ignores injected user-role context', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-multi', meta: { cwd: anchor } })
      const nativeAgent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, nativeAgent)
      nativeAgent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, nativeAgent as unknown as Agent)
        const messages = [
          { id: 'context', role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'clock' }] },
          { id: 'first', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
          { id: 'second', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
        ]
        const decision = await preStep(dispatch, messages, 1)
        assert.equal(decision.kind, 'reject')
        assert.deepEqual(test.prompts.map(prompt => prompt.text), ['first', 'second'])
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not promote a subagent first prompt', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string; parentSession: string } }): { id: string; header: { cwd: string } }
      }
      const child = sessions.prepare({ id: 'native-child', meta: { cwd: anchor, parentSession: 'parent' } })
      const agent = { id: child.id, session: child, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'child-message', role: 'user', content: [{ type: 'text', text: 'child work' }] }
        const decision = await preStep(dispatch, [message], 1)
        assert.equal(decision.kind, 'enter')
        assert.equal(test.remoteCreates.length, 0)
        assert.equal(test.prompts.length, 0)
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('cleans up a blank Session when its Agent cannot be registered', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const before = new Set(test.sessions.keys())
      test.setFailEnter(true)
      await assert.rejects(test.service.startBlankSession('host-test', { localWorkspaceId }))
      assert.equal([...test.sessions.keys()].some(id => !before.has(id)), false, 'the failed blank is deleted, not left behind')
      for (const id of test.archived) assert.equal(before.has(id), false, 'a deleted blank is never locally archived')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps the native prompt when the remote prompt is rejected', async () => {
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor)
      const sessions = test.ctx.get('sessions') as unknown as {
        prepare(data: { id: string; meta: { cwd: string } }): { id: string; header: { cwd: string } }
      }
      const native = sessions.prepare({ id: 'native-failure', meta: { cwd: anchor } })
      const agent = { id: native.id, session: native, ctx: test.ctx }
      const agentScope = createScope(test.ctx, agent)
      agent.ctx = agentScope.ctx
      try {
        test.setFailPrompt(true)
        const dispatch = agentEvents(test.ctx, agent as unknown as Agent)
        const message = { id: 'failure-message', role: 'user', content: [{ type: 'text', text: 'do not lose me' }] }
        await assert.rejects(preStep(dispatch, [message], 1))
        assert.equal(test.archived.includes(native.id), false)
        assert.equal(test.prompts.length, 0)
        assert.equal(test.service.takeOpenSessionId(), undefined)
      } finally {
        await agentScope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('blank mirror catalog access', () => {
  /** Project a blank Session's recorded model choice the way the Host does. */
  function projection(test: ReturnType<typeof harness>): void {
    test.ctx.provide('sessionProjections', {
      stateOf: (session: { snapshotEvents(): Array<{ type: string; data: unknown }> }, key: string) => {
        if (key !== 'modelSelection') return undefined
        for (const event of [...session.snapshotEvents()].reverse()) {
          if (event.type !== 'model/selection') continue
          const data = event.data as { provider?: unknown; model?: unknown }
          if (typeof data.provider === 'string' && typeof data.model === 'string') {
            return { lastUsed: { provider: data.provider, model: data.model } }
          }
        }
        return undefined
      },
    } as never)
    test.ctx.provide('agentPresets', {
      defaultId: 'standard',
      select: (agent: { session: { append(type: string, data: unknown): void } }, id: string) => {
        agent.session.append('agent-preset/selected', { agentPreset: id })
        return id
      },
    } as never)
  }

  it('resolves the host for a blank Session before anything was sent', async () => {
    const test = harness()
    try {
      await test.service.start()
      projection(test)
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId, agentPreset: 'standard' })

      // The composer asks for the host to build its model list. A blank Session
      // has no remote id yet, but its host is already known, so the catalog must
      // be reachable before the first prompt materializes the remote Session.
      const target = test.service.mirrorFor(blank.localSessionId)
      assert.ok(target !== undefined, 'a blank mirror must resolve its host')
      assert.equal(target.hostId, 'host-test')
      assert.equal(test.service.mirrorFor('session-not-a-mirror'), undefined)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('records a selection made on a blank Session and keeps it through promotion', async () => {
    const test = harness()
    try {
      await test.service.start()
      projection(test)
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId, agentPreset: 'standard' })

      // Picking from the remote catalog on the empty composer must not be lost.
      test.service.setSelection(blank.localSessionId, { provider: 'deepseek-official', model: 'deepseek-reasoner' })
      const lazy = test.liveAgents.get(blank.localSessionId) as unknown as {
        session: unknown
      }
      assert.ok(lazy !== undefined)
      const recorded = test.service.selectionForBlank(lazy.session as never)
      assert.equal(recorded?.model, 'deepseek-reasoner', 'the pick must be readable before sending')
      assert.equal(recorded?.provider, 'deepseek-official')

      // Promotion is what creates the remote Session; the pick is forwarded then,
      // as its own operation, and before the prompt that first uses it.
      const sendable = lazy as unknown as {
        send(message: unknown, target?: unknown, wakeup?: boolean): void
      }
      sendable.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hi' }] }, undefined, true)
      for (let attempt = 0; attempt < 100 && test.prompts.length === 0; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.equal(test.prompts.length, 1)
      assert.deepEqual(test.selections, [{ provider: 'deepseek-official', model: 'deepseek-reasoner' }],
        'the pick was forwarded as a pick, exactly once')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('the selection a draft was opened under', () => {
  it('is the one materialization hands over, not this machine\'s default', async () => {
    // The first prompt of a draft used to die on hosts whose only route is not the
    // local default: `#blankSelection` correctly asks the host what *it* would use,
    // but that answer only reached the Agent, never the draft record. The record was
    // therefore empty, `selectionForBlank` fell through to `#defaultSelection()`, and
    // that local default is a route only this machine can serve — so forwarding it
    // produced "model ... is not available on this remote host" and no prompt was
    // sent, while the page showed a message that had never left.
    const test = harness()
    try {
      await test.service.start()
      // A catalog whose default belongs to the host; nothing on this machine owes it.
      test.setCatalog({
        default: { provider: 'host-only', model: 'host-native-1' },
        routableProviders: ['host-only'],
        groups: [{ id: 'host-only', name: 'Host only', models: [{ id: 'host-native-1', name: 'Host native' }] }],
        failures: [],
      })
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })
      const lazy = test.liveAgents.get(blank.localSessionId) as unknown as {
        session: unknown
        send(message: unknown, target?: unknown, wakeup?: boolean): void
      }
      assert.ok(lazy !== undefined)

      // No pick was ever made on this draft: whatever is recorded came from the host.
      const recorded = test.service.selectionForBlank(lazy.session as never)
      assert.equal(recorded?.provider, 'host-only', 'the draft carries the route the host reported')
      assert.equal(recorded?.model, 'host-native-1')

      lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hi' }] }, undefined, true)
      for (let attempt = 0; attempt < 100 && test.prompts.length === 0; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.equal(test.prompts.length, 1, 'the first prompt was forwarded')
      assert.deepEqual(
        test.selections,
        [{ provider: 'host-only', model: 'host-native-1' }],
        'the handover forwarded the host\'s own route rather than a local guess',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
