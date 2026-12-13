/**
 * What a draft decides travels on the draft record, not in its own log.
 *
 * A draft is a blank local Session whose remote counterpart appears on the first
 * prompt, and materialization *reuses* that same local Session as the mirror
 * (`#ensureMirrorOnce` → `#reattachExisting`). So every event the draft appends
 * becomes a mirror event: a `model/selection`, a `permission/preset` or an
 * `approval/policy` written here reads afterwards as a fact the host recorded and
 * this side replayed — and `#transcriptBeyondRecord` takes such a node as remote
 * content the record has missed, raises the replay floor to the snapshot cursor,
 * and drops every remote event in between while recording a hole that does not
 * exist.
 *
 * These cases pin the three consequences a user can observe: the draft's log stays
 * clean, the choice reaches the host exactly once and *before* the first prompt,
 * and a refusal aborts the materialization instead of letting a turn run under a
 * mode nobody chose.
 *
 * @module test/mirror-draft-handoff
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { agentEvents, type Agent, type AgentEventDispatch } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import { createScope } from '@deepseek-ai/dsh-scope'

import { LocalError } from '../../src/errors.ts'
import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

/** One user turn, in the narrow shape these cases build and the Host widens once. */
type TurnMessage = {
  id: string
  role: string
  content: ReadonlyArray<{ type: string; text: string }>
  readonly [extra: string]: unknown
}

/** The route every step in these cases carries; none of them asserts on it. */
const STEP_MODEL = { provider: 'deepseek-official', model: 'deepseek-flash' }

/** One plain user message, as the native surface would hand it to pre-step. */
function turnMessage(text: string): TurnMessage {
  return { id: `message-${text}`, role: 'user', content: [{ type: 'text', text }] }
}

/**
 * Dispatch one `agent/pre-step`.
 *
 * That waterfall is the only place a native draft is promoted, so it is the one
 * event the native case has to drive; `next` enters the step with the same
 * messages, which the mirror's interposer is expected to replace.
 */
function preStep(dispatch: AgentEventDispatch, message: TurnMessage) {
  const widened = [message] as unknown as UserMessage[]
  return dispatch.waterfall(
    'agent/pre-step',
    {
      messages: widened,
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
      modelSelection: STEP_MODEL,
    },
    async () => ({ kind: 'enter', messages: widened }),
  )
}

/**
 * A draft's own log, as the fixture stores it.
 *
 * Materialization replaces the `#pendingBlanks` entry but keeps the Session, so
 * this is the object the mirror's transcript is built from.
 */
function draftSession(test: ReturnType<typeof harness>, localSessionId: string) {
  const session = test.sessions.get(localSessionId)
  assert.ok(session !== undefined, 'the fixture must hold the local draft Session')
  return session
}

/** The event types in one draft log that a permission or model choice would write. */
const CHOICE_TYPES = ['permission/preset', 'sandbox/mode', 'approval/policy', 'model/selection'] as const

/** The choice events one Session's log holds, in order. */
function choiceEvents(test: ReturnType<typeof harness>, localSessionId: string): string[] {
  const held = new Set<string>(CHOICE_TYPES)
  return draftSession(test, localSessionId).snapshotEvents()
    .map(event => event.type)
    .filter(type => held.has(type))
}

/** Resolve once `done` holds, or fail naming what was waited for. */
async function settle(done: () => boolean, reason: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    if (done()) return
    await new Promise(resolve => { setImmediate(resolve) })
  }
  assert.fail(`the draft path never settled: ${reason}`)
}

/**
 * Wait for a failed materialization to be reported.
 *
 * The wait watches the log rather than `takeNotices`, because that call *consumes*
 * what it reads: a poll on it would empty the queue the assertion then reads.
 */
async function settleFailure(test: ReturnType<typeof harness>): Promise<void> {
  await settle(
    () => test.warnings.some(line => line.includes('could not start remote Session')),
    'the materialization failure is reported',
  )
}

/** Open a blank Session on the fixture's one mirrored workspace. */
async function blank(test: ReturnType<typeof harness>): Promise<{ localSessionId: string }> {
  await test.service.start()
  const localWorkspaceId = test.service.localWorkspaceIds()[0]
  assert.ok(localWorkspaceId !== undefined, 'the fixture must mirror one workspace')
  return await test.service.startBlankSession('host-test', { localWorkspaceId })
}

/** The lazy Agent the service registered for a draft. */
function lazyAgent(test: ReturnType<typeof harness>, localSessionId: string) {
  const agent = test.liveAgents.get(localSessionId) as unknown as {
    send(message: unknown, target?: unknown, wakeup?: boolean): void
  } | undefined
  assert.ok(agent !== undefined, 'a draft must be registered as a live Agent')
  return agent
}

/** The first prompt's remote Session id, once the host has answered it. */
function promptedRemoteSession(test: ReturnType<typeof harness>): string {
  const first = test.prompts[0]
  assert.ok(first !== undefined, 'the host must receive the first prompt')
  return first.sessionId
}

describe('what a draft decides before its first prompt', () => {
  it('writes neither a permission switch nor a model pick into the draft log', async () => {
    // The reason the record exists: this log becomes the mirror's transcript, and
    // each of these four types is one the mirror reads as a *remote* fact.
    const test = harness()
    try {
      const draft = await blank(test)
      const lazy = lazyAgent(test, draft.localSessionId)

      assert.equal(
        await test.service.setPermissionPresetOnHost(draft.localSessionId, 'workspace-write'),
        'draft',
        'a draft records the switch rather than refusing it or forwarding it',
      )
      assert.equal(
        await test.service.forwardApprovalPolicy(draft.localSessionId, 'never'),
        'draft',
        'and the policy takes the same third answer',
      )
      ;(lazy as unknown as { model: { select(selection: { provider: string; model: string }): void } })
        .model.select({ provider: 'deepseek-official', model: 'deepseek-reasoner' })

      assert.deepEqual(choiceEvents(test, draft.localSessionId), [],
        'no choice event may be written into a log that will be replayed as the mirror')
      assert.deepEqual(test.commands, [], 'and nothing is forwarded before a remote Session exists')
      assert.deepEqual(test.approvalPolicies, [])
      assert.deepEqual(test.selections, [])
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('forwards the preset exactly once at materialization, and lands it before the prompt', async () => {
    const test = harness()
    try {
      const draft = await blank(test)
      await test.service.setPermissionPresetOnHost(draft.localSessionId, 'workspace-write')

      lazyAgent(test, draft.localSessionId)
        .send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] }, undefined, true)
      await settle(() => test.prompts.length === 1, 'the first prompt is forwarded')

      const remoteSessionId = promptedRemoteSession(test)
      assert.deepEqual(test.commands, [{
        hostId: 'host-test',
        sessionId: remoteSessionId,
        line: '/permission workspace-write',
      }], 'the host is asked to switch, once, on the Session it just created')
      // Order is the point: a switch applied after the prompt has no effect on the
      // turn that prompt starts, which is the whole reason a draft keeps it.
      // Filtered the same way as the policy case above: the draft's own route is
      // forwarded here too, and enumerating every entry tested which forwards
      // happen to exist rather than whether the switch lands first.
      assert.deepEqual(
        test.order.filter(entry => entry.includes(remoteSessionId))
          .filter(entry => entry.startsWith('command:') || entry.startsWith('prompt:')),
        [`command:${remoteSessionId}:/permission workspace-write`, `prompt:${remoteSessionId}`],
      )
      // The log the mirror now reuses still holds nothing this side wrote.
      assert.deepEqual(choiceEvents(test, draft.localSessionId), [],
        'no locally appended permission event may survive into the mirror log')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('forwards the approval policy at materialization, before the prompt', async () => {
    const test = harness()
    try {
      const draft = await blank(test)
      await test.service.forwardApprovalPolicy(draft.localSessionId, 'never')

      lazyAgent(test, draft.localSessionId)
        .send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] }, undefined, true)
      await settle(() => test.prompts.length === 1, 'the first prompt is forwarded')

      const remoteSessionId = promptedRemoteSession(test)
      assert.deepEqual(test.approvalPolicies, [{
        hostId: 'host-test',
        sessionId: remoteSessionId,
        policy: 'never',
      }], 'the host records the policy on the Session it created')
      // Only the relative order of these two is the contract. A draft also carries
      // the route it was created under, and that is forwarded here as well — the
      // assertion used to enumerate every entry and broke the moment a second
      // legitimate forward appeared, which said nothing about the policy landing
      // first. Filtering to the two entries the claim is about keeps it a claim.
      const order = test.order.filter(entry => entry.endsWith(`:${remoteSessionId}`))
      assert.deepEqual(
        order.filter(entry => entry.startsWith('approval:') || entry.startsWith('prompt:')),
        [`approval:${remoteSessionId}`, `prompt:${remoteSessionId}`],
        'the policy lands before the turn that would run under it',
      )
      assert.deepEqual(choiceEvents(test, draft.localSessionId), [],
        'the mirror log carries no `approval/policy` this side appended')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('forwards the model pick at materialization, before the prompt', async () => {
    const test = harness()
    try {
      const draft = await blank(test)
      const lazy = lazyAgent(test, draft.localSessionId)
      ;(lazy as unknown as { model: { select(selection: { provider: string; model: string }): void } })
        .model.select({ provider: 'deepseek-official', model: 'deepseek-reasoner' })

      lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] }, undefined, true)
      await settle(() => test.prompts.length === 1, 'the first prompt is forwarded')

      const remoteSessionId = promptedRemoteSession(test)
      assert.deepEqual(test.selections, [{ provider: 'deepseek-official', model: 'deepseek-reasoner' }],
        'the pick reaches the host exactly once')
      assert.deepEqual(test.order.filter(entry => entry.endsWith(`:${remoteSessionId}`)), [
        `selection:${remoteSessionId}`,
        `prompt:${remoteSessionId}`,
      ], 'the choice lands before the turn that first uses it')
      assert.deepEqual(choiceEvents(test, draft.localSessionId), [],
        'and nothing is appended to the draft log the mirror reuses')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('refuses materialization when the host will not take the preset, and sends no prompt', async () => {
    // A turn started under the wrong sandbox mode is a silently different
    // conversation, so the refusal has to reach the sender rather than be logged.
    const test = harness()
    try {
      const draft = await blank(test)
      await test.service.setPermissionPresetOnHost(draft.localSessionId, 'danger-full-access')
      test.setFailCommand(new LocalError('agent/error', 'command bridge unavailable', {
        details: { remoteCode: 'route/not-found' },
      }))

      lazyAgent(test, draft.localSessionId)
        .send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] }, undefined, true)
      await settleFailure(test)

      assert.equal(test.prompts.length, 0, 'no prompt may be sent under a preset the host refused')
      const notices = test.service.takeNotices()
      const failure = notices.find(notice => notice.kind === 'mirrorPromptFailed')
      assert.ok(failure !== undefined, 'the refusal reaches the page')
      assert.equal(
        failure.ui.key,
        'error.mirrorPermissionPresetFailed',
        'and it names the switch that failed rather than a generic prompt error',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('refuses a draft preset before creating the remote Session when the agent predates the route', async () => {
    // Creating first and refusing afterwards leaves a live remote Session the
    // sidebar can never show: the protocol has no delete route.
    const test = harness()
    try {
      const draft = await blank(test)
      await test.service.setPermissionPresetOnHost(draft.localSessionId, 'workspace-write')
      test.setCapabilities(['health', 'host.info', 'session.list', 'session.snapshot',
        'session.follow', 'session.prompt', 'session.cancel', 'session.rename'])

      lazyAgent(test, draft.localSessionId)
        .send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] }, undefined, true)
      await settleFailure(test)

      assert.deepEqual(test.remoteCreates, [], 'nothing may be created on a host that cannot apply it')
      assert.deepEqual(test.prompts, [], 'and no first prompt is forwarded either')
      const failure = test.service.takeNotices().find(notice => notice.kind === 'mirrorPromptFailed')
      assert.ok(failure !== undefined)
      assert.equal(failure.ui.key, 'error.agentOutdated')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('refuses a draft policy before creating the remote Session when the agent predates the route', async () => {
    const test = harness()
    try {
      const draft = await blank(test)
      await test.service.forwardApprovalPolicy(draft.localSessionId, 'never')
      test.setCapabilities(['health', 'host.info', 'session.list', 'session.snapshot',
        'session.follow', 'session.prompt', 'session.cancel', 'session.rename'])

      lazyAgent(test, draft.localSessionId)
        .send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] }, undefined, true)
      await settleFailure(test)

      assert.deepEqual(test.remoteCreates, [], 'nothing may be created on a host that cannot apply it')
      assert.deepEqual(test.prompts, [])
      const failure = test.service.takeNotices().find(notice => notice.kind === 'mirrorPromptFailed')
      assert.ok(failure !== undefined)
      assert.equal(failure.ui.key, 'error.agentOutdated')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('a native draft promoted by its first prompt', () => {
  it('hands over the preset and policy its own log already holds', async () => {
    // The other materialization path. A native draft is an ordinary local Session
    // until `agent/pre-step` promotes it, so the stock picker *did* write its three
    // keys here — and the approval adapter answered `not-mirror` for it, so nothing
    // ever handed them over. The Session is archived rather than reused, so these
    // nodes cannot become mirror facts; they are read out and forwarded instead.
    const test = harness()
    try {
      await test.service.start()
      const state = await test.state() as { workspaces: Record<string, { anchor: string }> }
      const anchor = Object.values(state.workspaces)[0]?.anchor
      assert.ok(anchor, 'the fixture must mirror one workspace')
      const sessions = test.ctx.get('sessions') as unknown as {
        create(
          id: string,
          options: { meta: { cwd: string } },
        ): { id: string; append(type: string, data: unknown): number }
      }
      const native = sessions.create('native-handoff', { meta: { cwd: anchor } })
      native.append('permission/preset', { preset: 'workspace-write' })
      native.append('approval/policy', { policy: 'never' })

      const agent = { id: native.id, session: native, ctx: test.ctx }
      const scope = createScope(test.ctx, agent)
      agent.ctx = scope.ctx
      try {
        await preStep(agentEvents(test.ctx, agent as unknown as Agent), turnMessage('hand me over'))

        const remoteSessionId = promptedRemoteSession(test)
        assert.deepEqual(test.commands, [{
          hostId: 'host-test',
          sessionId: remoteSessionId,
          line: '/permission workspace-write',
        }], 'the preset the native picker wrote reaches the host')
        assert.deepEqual(test.approvalPolicies, [{
          hostId: 'host-test',
          sessionId: remoteSessionId,
          policy: 'never',
        }], 'and so does the policy, which this path dropped entirely before')
        assert.deepEqual(test.order.filter(entry => entry.includes(remoteSessionId)), [
          `command:${remoteSessionId}:/permission workspace-write`,
          `approval:${remoteSessionId}`,
          `prompt:${remoteSessionId}`,
        ], 'preset first, then the policy, both before the prompt')
      } finally {
        await scope.dispose()
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('a draft whose log already carries a model pick', () => {
  it('resolves the selection from the replayed log instead of the record', async () => {
    // The reuse path: a Session that was materialized before holds the host's own
    // `model/selection` nodes, and materialization may attach to it again with no
    // draft record at all. Removing the log write must not remove this read.
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    try {
      await test.service.start()
      const record = Object.values((await test.state()).sessions)
        .find(entry => entry.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined, 'the fixture must mirror the parent Session')

      const session = draftSession(test, record.localSessionId)
      ;(session as unknown as { append(type: string, data: unknown): number })
        .append('model/selection', { provider: 'deepseek-official', model: 'deepseek-reasoner' })

      assert.equal(
        test.service.selectionForBlank(session as never)?.model,
        'deepseek-reasoner',
        'a replayed pick still answers for a Session with no draft record',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
