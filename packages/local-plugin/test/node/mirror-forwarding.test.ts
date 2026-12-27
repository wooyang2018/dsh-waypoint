/**
 * The mirrored continuation prompt, its interrupt, and the feedback writes.
 *
 * A mirrored child's queue and live turn belong to the process that owns the
 * parent, so a local prompt or interrupt would act on nothing. These cases drive
 * the mirror's forwarding methods and the service-instance adapters over the
 * shared fixture: a materialized mirror forwards with the address the host
 * validates, a draft and a local Session keep the stock implementation, and the
 * host's business results come back unchanged.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { LocalError } from '../../src/errors.ts'
import { HOST_API_PATH } from '../../src/host-api/contract.ts'
import { registerHostApi } from '../../src/host-api/handler.ts'
import { mirroredNamespaceFixture } from '../support/mirrored-namespace-fixture.ts'

/** Assert the non-forwarding refusal shape: `mirror/unsupported` with the given ui key. */
function refusesWith(error: unknown, key: string): true {
  assert.ok(error instanceof LocalError, `expected LocalError, got ${String(error)}`)
  assert.equal(error.code, 'mirror/unsupported')
  assert.deepEqual(error.ui, { key })
  return true
}

/** The child address a mirror fixture's fake host expects. */
function promptRequest() {
  return {
    requestId: 'request-1',
    delivery: 'steer' as const,
    content: [{ type: 'text' as const, text: 'keep going' }],
    clientTimeZone: 'Asia/Shanghai',
  }
}

describe('mirrored subagent prompt forwarding', () => {
  it('forwards the whole request to the parent route on the owning host', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const receipt = await f.mirrors.forwardSubagentPrompt(f.childSessionId, promptRequest())
      assert.deepEqual(receipt, { messageId: 'child-message-1' })
      assert.equal(f.calls.subagentPrompts.length, 1)
      const sent = f.calls.subagentPrompts[0]
      assert.equal(sent?.hostId, 'host-test')
      assert.equal(sent?.sessionId, 'session-parent', 'the route names the parent Session')
      assert.equal(sent?.childId, 'child-1', 'and the child the prompt targets')
      assert.deepEqual(sent?.request, {
        requestId: 'request-1',
        delivery: 'steer',
        content: [{ type: 'text', text: 'keep going' }],
        clientTimeZone: 'Asia/Shanghai',
      })
      assert.deepEqual(f.services.subagents.calls, [], 'the local child never sees the message')
    } finally {
      await f.teardown()
    }
  })

  it('carries a staged image as encoded bytes read from the local store', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
      const ref = { attachmentId: 'sha256:image' }
      f.setLocalAttachment(ref, { data: image, mediaType: 'image/png', name: 'shot.png' })
      await f.mirrors.forwardSubagentPrompt(f.childSessionId, {
        ...promptRequest(),
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', attachment: ref, name: 'shot.png' },
        ],
      })
      assert.deepEqual(f.calls.subagentPrompts[0]?.request.content, [
        { type: 'text', text: 'look' },
        { type: 'image', data: image.toString('base64'), mediaType: 'image/png', name: 'shot.png' },
      ])
    } finally {
      await f.teardown()
    }
  })

  it('refuses a file part before sending anything', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      await assert.rejects(
        f.mirrors.forwardSubagentPrompt(f.childSessionId, {
          ...promptRequest(),
          content: [{ type: 'file', attachment: { attachmentId: 'sha256:file' }, name: 'notes.txt' }],
        }),
        (error: unknown) => refusesWith(error, 'error.mirrorUnsupported'),
      )
      assert.deepEqual(f.calls.subagentPrompts, [])
    } finally {
      await f.teardown()
    }
  })

  it('refuses when the owning agent predates the prompt route', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      f.setForwardingEnabled(false)
      await assert.rejects(
        f.mirrors.forwardSubagentPrompt(f.childSessionId, promptRequest()),
        (error: unknown) => refusesWith(error, 'error.agentOutdated'),
      )
      assert.deepEqual(f.calls.subagentPrompts, [])
    } finally {
      await f.teardown()
    }
  })

  it('refuses when the owning host is disconnected', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      f.setHostPhase('disconnected')
      await assert.rejects(
        f.mirrors.forwardSubagentPrompt(f.childSessionId, promptRequest()),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'host/not-connected')
          return true
        },
      )
      assert.deepEqual(f.calls.subagentPrompts, [])
    } finally {
      await f.teardown()
    }
  })

  it('carries a host refusal and its wire code back', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      f.setSubagentPromptFailure(new LocalError('agent/error', 'remote agent: the child cannot take a continuation', {
        details: { remoteCode: 'subagent/not-resumable' },
      }))
      await assert.rejects(
        f.mirrors.forwardSubagentPrompt(f.childSessionId, promptRequest()),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.details?.remoteCode, 'subagent/not-resumable')
          return true
        },
      )
    } finally {
      await f.teardown()
    }
  })

  it('delegates a Session that is not a mirror', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      assert.equal(await f.mirrors.forwardSubagentPrompt('session-native', promptRequest()), undefined)
      assert.deepEqual(f.calls.subagentPrompts, [])
    } finally {
      await f.teardown()
    }
  })
})

describe('mirrored subagent interrupt forwarding', () => {
  it('forwards the interrupt to the parent route on the owning host', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const receipt = await f.mirrors.forwardSubagentInterrupt(f.childSessionId)
      assert.deepEqual(receipt, { accepted: true })
      assert.deepEqual(f.calls.subagentInterrupts, [
        { hostId: 'host-test', sessionId: 'session-parent', childId: 'child-1' },
      ])
      assert.deepEqual(f.services.subagents.calls, [], 'the local child never sees the interrupt')
    } finally {
      await f.teardown()
    }
  })

  it('refuses an outdated agent and a disconnected host', async () => {
    const outdated = await mirroredNamespaceFixture()
    try {
      outdated.setForwardingEnabled(false)
      await assert.rejects(
        outdated.mirrors.forwardSubagentInterrupt(outdated.childSessionId),
        (error: unknown) => refusesWith(error, 'error.agentOutdated'),
      )
      assert.deepEqual(outdated.calls.subagentInterrupts, [])
    } finally {
      await outdated.teardown()
    }
    const offline = await mirroredNamespaceFixture()
    try {
      offline.setHostPhase('disconnected')
      await assert.rejects(
        offline.mirrors.forwardSubagentInterrupt(offline.childSessionId),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'host/not-connected')
          return true
        },
      )
      assert.deepEqual(offline.calls.subagentInterrupts, [])
    } finally {
      await offline.teardown()
    }
  })

  it('delegates a Session that is not a mirror', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      assert.equal(await f.mirrors.forwardSubagentInterrupt('session-native'), undefined)
      assert.deepEqual(f.calls.subagentInterrupts, [])
    } finally {
      await f.teardown()
    }
  })

  it('routes the child Agent façade through dedicated subagent control, never generic Session routes', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const { childAgent, genericCancelCalls, genericPromptCalls } = f.façade()
      const childLocal = f.hostCalls.sessions.get(f.childSessionId)
      const before = childLocal?.snapshotEvents().length
      const runtime = f.mirrors.runtimeForLocalSession(f.childSessionId)
      childAgent.send({ role: 'user', content: [{ type: 'text', text: 'keep going' }] })
      await new Promise(resolve => { setImmediate(resolve) })
      assert.deepEqual(f.calls.subagentPrompts.map(sent => ({
        parent: sent.sessionId,
        child: sent.childId,
        delivery: sent.request.delivery,
        text: sent.request.content,
      })), [{
        parent: 'session-parent',
        child: 'child-1',
        delivery: 'queue',
        text: [{ type: 'text', text: 'keep going' }],
      }])
      assert.deepEqual(genericPromptCalls, [], 'the ordinary Session prompt route is never asked')
      assert.deepEqual(f.services.subagents.calls, [], 'nor the local subagent inbox')
      assert.equal(childLocal?.snapshotEvents().length, before, 'the accepted prompt appends no local event')
      assert.equal(runtime?.running, true, 'an accepted prompt follows the remote turn')

      childAgent.steer({ role: 'user', content: [{ type: 'text', text: 'go there' }] })
      childAgent.cancel()
      await new Promise(resolve => { setImmediate(resolve) })
      assert.deepEqual(f.calls.subagentInterrupts, [
        { hostId: 'host-test', sessionId: 'session-parent', childId: 'child-1' },
      ])
      assert.deepEqual(genericCancelCalls, [], 'the ordinary Session cancel route is never asked')
      assert.equal(f.services.subagents.calls.some(call => call === 'interrupt'), false)
      assert.equal(f.calls.subagentPrompts.at(-1)?.request.delivery, 'steer')
    } finally {
      await f.teardown()
    }
  })

  it('preserves the caller message identity and staged image bytes through the child façade', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const { childAgent } = f.façade()
      childAgent.send({
        role: 'user',
        source: { kind: 'user', rpcId: 'rpc-child-1' },
        content: [{ type: 'text', text: 'with an id' }],
      })
      await new Promise(resolve => { setImmediate(resolve) })
      assert.equal(f.calls.subagentPrompts.length, 1)
      assert.equal(f.calls.subagentPrompts[0]?.request.requestId, 'rpc-child-1')
      assert.deepEqual(f.calls.subagentPrompts[0]?.request.content, [{ type: 'text', text: 'with an id' }])

      childAgent.send({ role: 'user', content: [{ type: 'text', text: 'no id' }] })
      await new Promise(resolve => { setImmediate(resolve) })
      assert.equal(f.calls.subagentPrompts.length, 2)
      const generated = f.calls.subagentPrompts[1]?.request.requestId
      assert.equal(typeof generated, 'string')
      assert.notEqual(generated, '')
      assert.notEqual(generated, 'rpc-child-1')

      const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
      const ref = { attachmentId: 'sha256:child-image' }
      f.setLocalAttachment(ref, { data: image, mediaType: 'image/png', name: 'shot.png' })
      childAgent.send({
        role: 'user',
        source: { kind: 'user', rpcId: 'rpc-child-2' },
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', attachment: ref, name: 'shot.png' },
        ],
      })
      await new Promise(resolve => { setImmediate(resolve) })
      assert.equal(f.calls.subagentPrompts.length, 3)
      assert.equal(f.calls.subagentPrompts[2]?.request.requestId, 'rpc-child-2')
      assert.deepEqual(f.calls.subagentPrompts[2]?.request.content, [
        { type: 'text', text: 'look' },
        { type: 'image', data: image.toString('base64'), mediaType: 'image/png', name: 'shot.png' },
      ])
    } finally {
      await f.teardown()
    }
  })

  it('leaves the child idle and appends nothing when the host refuses a prompt', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const { childAgent, genericPromptCalls } = f.façade()
      const childLocal = f.hostCalls.sessions.get(f.childSessionId)
      const before = childLocal?.snapshotEvents().length
      const runtime = f.mirrors.runtimeForLocalSession(f.childSessionId)
      assert.equal(runtime?.running, false, 'the mirrored child starts idle after seeding')
      f.setSubagentPromptFailure(new LocalError('agent/error', 'remote agent: the child inbox refused the message', {
        details: { remoteCode: 'subagent/not-resumable' },
      }))
      childAgent.send({
        role: 'user',
        source: { kind: 'user', rpcId: 'rpc-refused' },
        content: [{ type: 'text', text: 'will be refused' }],
      })
      await new Promise(resolve => { setImmediate(resolve) })
      assert.equal(f.calls.subagentPrompts.length, 1, 'the message reached the dedicated route')
      assert.equal(runtime?.running, false, 'a refused prompt never marks the child running')
      assert.equal(runtime?.awaitingTurn, null, 'or arms a turn that does not exist')
      assert.match(String(runtime?.lastError), /child inbox refused/u)
      const notice = f.mirrors.takeNotices(f.childSessionId).find(entry => entry.kind === 'mirrorPromptFailed')
      assert.ok(notice !== undefined, 'the refusal is reported to the user, not swallowed')
      assert.equal(childLocal?.snapshotEvents().length, before, 'no local event is appended')
      assert.deepEqual(genericPromptCalls, [])

      f.setSubagentPromptFailure(undefined)
      childAgent.send({
        role: 'user',
        source: { kind: 'user', rpcId: 'rpc-accepted' },
        content: [{ type: 'text', text: 'accepted' }],
      })
      await new Promise(resolve => { setImmediate(resolve) })
      assert.equal(f.calls.subagentPrompts.length, 2)
      assert.equal(f.calls.subagentPrompts[1]?.request.requestId, 'rpc-accepted')
      assert.equal(runtime?.running, true, 'only the accepted prompt follows a remote turn')
      assert.equal(childLocal?.snapshotEvents().length, before)
    } finally {
      await f.teardown()
    }
  })

  it('refuses an empty continuation on a mirrored child and reports a failed interrupt as a notice', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const { childAgent, genericPromptCalls } = f.façade()
      const childLocal = f.hostCalls.sessions.get(f.childSessionId)
      const before = childLocal?.snapshotEvents().length
      const runtime = f.mirrors.runtimeForLocalSession(f.childSessionId)
      childAgent.send({ role: 'user', content: [] })
      await new Promise(resolve => { setImmediate(resolve) })
      assert.equal(f.calls.subagentPrompts.length, 0, 'empty content has no subagent continuation to forward')
      assert.equal(runtime?.running, false, 'the refused continuation changes no running state')
      const emptyNotice = f.mirrors.takeNotices(f.childSessionId).find(notice => notice.kind === 'mirrorPromptFailed')
      assert.equal(emptyNotice?.ui?.key, 'error.mirrorSubagentContinuationEmpty')
      assert.equal(genericPromptCalls.length, 0)

      childAgent.send({ role: 'user', content: [{ type: 'text', text: 'run' }] })
      await new Promise(resolve => { setImmediate(resolve) })
      assert.equal(f.calls.subagentPrompts.length, 1)
      assert.equal(childLocal?.snapshotEvents().length, before, 'no local transcript node was added')
      assert.equal(runtime?.running, true)
      f.setSubagentInterruptFailure(new Error('interrupt tunnel dropped'))
      childAgent.cancel()
      await new Promise(resolve => { setImmediate(resolve) })
      const interruptNotice = f.mirrors.takeNotices(f.childSessionId).find(notice => notice.kind === 'mirrorPromptFailed')
      assert.equal(interruptNotice?.ui?.key, 'error.mirrorSubagentInterruptFailed')
      assert.match(String(runtime?.lastError), /interrupt tunnel dropped/u)
      assert.equal(runtime?.running, true, 'only the host replay ends a running turn')
      assert.equal(childLocal?.snapshotEvents().length, before, 'a failed interrupt writes nothing locally')
    } finally {
      await f.teardown()
    }
  })
})

describe('mirrored message feedback forwarding', () => {
  const putRequest = {
    messageId: 'message-1',
    rating: 'positive' as const,
    note: 'clear answer',
    category: 'task-result' as const,
    ifVersion: null,
  }

  it('forwards put and delete with the remote Session id and returns the host result', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const put = await f.mirrors.forwardMessageFeedbackPut(f.localSessionId, putRequest)
      assert.deepEqual(put, {
        ok: true,
        value: {
          messageId: 'message-1',
          rating: 'positive',
          version: 'forwarded-version',
          createdAt: 1,
          updatedAt: 2,
        },
      })
      assert.deepEqual(f.calls.messageFeedbackPuts, [{
        hostId: 'host-test',
        sessionId: 'session-parent',
        request: putRequest,
      }])

      const removed = await f.mirrors.forwardMessageFeedbackDelete(f.localSessionId, {
        messageId: 'message-1',
        ifVersion: 'forwarded-version',
      })
      assert.deepEqual(removed, { ok: true, value: { absent: true } })
      assert.deepEqual(f.calls.messageFeedbackDeletes, [{
        hostId: 'host-test',
        sessionId: 'session-parent',
        request: { messageId: 'message-1', ifVersion: 'forwarded-version' },
      }])
    } finally {
      await f.teardown()
    }
  })

  it('passes a version conflict through verbatim with the authoritative item', async () => {
    const conflict = {
      ok: false,
      error: {
        code: 'version-conflict',
        current: { messageId: 'message-1', rating: 'positive', version: 'v2', createdAt: 1, updatedAt: 2 },
      },
    }
    const f = await mirroredNamespaceFixture()
    try {
      f.setMessageFeedbackAnswer(conflict)
      assert.deepEqual(await f.mirrors.forwardMessageFeedbackPut(f.localSessionId, putRequest), conflict)
    } finally {
      await f.teardown()
    }
  })

  it('refuses an outdated agent and a disconnected host', async () => {
    const outdated = await mirroredNamespaceFixture()
    try {
      outdated.setForwardingEnabled(false)
      await assert.rejects(
        outdated.mirrors.forwardMessageFeedbackPut(outdated.localSessionId, putRequest),
        (error: unknown) => refusesWith(error, 'error.agentOutdated'),
      )
      assert.deepEqual(outdated.calls.messageFeedbackPuts, [])
    } finally {
      await outdated.teardown()
    }
    const offline = await mirroredNamespaceFixture()
    try {
      offline.setHostPhase('disconnected')
      await assert.rejects(
        offline.mirrors.forwardMessageFeedbackPut(offline.localSessionId, putRequest),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'host/not-connected')
          return true
        },
      )
      assert.deepEqual(offline.calls.messageFeedbackPuts, [])
    } finally {
      await offline.teardown()
    }
  })

  it('delegates a Session that is not a mirror', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      assert.equal(await f.mirrors.forwardMessageFeedbackPut('session-native', putRequest), undefined)
      assert.equal(
        await f.mirrors.forwardMessageFeedbackDelete('session-native', { messageId: 'm', ifVersion: 'v' }),
        undefined,
      )
      assert.deepEqual(f.calls.messageFeedbackPuts, [])
    } finally {
      await f.teardown()
    }
  })
})

describe('mirrored session feedback forwarding', () => {
  it('forwards the remark with the remote Session id and returns the host result', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const result = await f.mirrors.forwardSessionFeedback(f.localSessionId, {
        text: 'the remote is slow',
        category: 'service-stability',
      })
      assert.deepEqual(result, { ok: true, value: { recorded: true } })
      assert.deepEqual(f.calls.sessionFeedbackRecords, [{
        hostId: 'host-test',
        sessionId: 'session-parent',
        request: { text: 'the remote is slow', category: 'service-stability' },
      }])
      assert.deepEqual(f.services.sessionFeedback.calls, [], 'nothing is recorded locally')
    } finally {
      await f.teardown()
    }
  })

  it('passes a host business failure through instead of refusing locally', async () => {
    const result = { ok: false, error: { code: 'session-not-found', sessionId: 'session-parent' } }
    const f = await mirroredNamespaceFixture()
    try {
      f.setSessionFeedbackAnswer(result)
      assert.deepEqual(
        await f.mirrors.forwardSessionFeedback(f.localSessionId, { text: 'slow' }),
        result,
      )
    } finally {
      await f.teardown()
    }
  })

  it('refuses an outdated agent and a disconnected host', async () => {
    const outdated = await mirroredNamespaceFixture()
    try {
      outdated.setForwardingEnabled(false)
      await assert.rejects(
        outdated.mirrors.forwardSessionFeedback(outdated.localSessionId, { text: 'slow' }),
        (error: unknown) => refusesWith(error, 'error.agentOutdated'),
      )
      assert.deepEqual(outdated.calls.sessionFeedbackRecords, [])
    } finally {
      await outdated.teardown()
    }
    const offline = await mirroredNamespaceFixture()
    try {
      offline.setHostPhase('disconnected')
      await assert.rejects(
        offline.mirrors.forwardSessionFeedback(offline.localSessionId, { text: 'slow' }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'host/not-connected')
          return true
        },
      )
      assert.deepEqual(offline.calls.sessionFeedbackRecords, [])
    } finally {
      await offline.teardown()
    }
  })
})

describe('mirrored feedback adapters', () => {
  it('forwards put, delete and record through the service-instance methods', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const put = await f.services.feedback.put({ sessionId: f.localSessionId }) as { ok: boolean }
      assert.equal(put.ok, true)
      const removed = await f.services.feedback.delete({ sessionId: f.localSessionId }) as { ok: boolean }
      assert.equal(removed.ok, true)
      const record = await f.services.sessionFeedback.record({
        sessionId: f.localSessionId,
        text: 'slow',
      }) as { ok: boolean }
      assert.equal(record.ok, true)
      assert.equal(f.calls.messageFeedbackPuts.length, 1)
      assert.equal(f.calls.messageFeedbackDeletes.length, 1)
      assert.equal(f.calls.sessionFeedbackRecords.length, 1)
      assert.deepEqual(f.services.feedback.calls, [], 'no feedback event reaches the local log')
      assert.deepEqual(f.services.sessionFeedback.calls, [], 'no session feedback reaches the local log')
    } finally {
      await f.teardown()
    }
  })

  it('forwards prompt and interrupt through the service-instance methods', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const receipt = await f.services.subagents.prompt({
        childSessionId: f.childSessionId,
        requestId: 'r1',
        delivery: 'queue',
        content: [{ type: 'text', text: 'go' }],
      }) as { messageId: string }
      assert.equal(receipt.messageId, 'child-message-1')
      const interrupted = await f.services.subagents.interruptByUser(f.childSessionId) as { accepted: boolean }
      assert.equal(interrupted.accepted, true)
      assert.equal(f.calls.subagentPrompts.length, 1)
      assert.deepEqual(f.calls.subagentInterrupts, [
        { hostId: 'host-test', sessionId: 'session-parent', childId: 'child-1' },
      ])
      assert.deepEqual(f.services.subagents.calls, [], 'the local child never sees either call')
    } finally {
      await f.teardown()
    }
  })
})

describe('subagent model selection refusal', () => {
  it('refuses every entry point for a mirrored child without touching local or generic host state', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const selection = { provider: 'fixture', model: 'model' }
      await assert.rejects(
        f.mirrors.installSelection(f.childSessionId, selection),
        (error: unknown) => refusesWith(error, 'error.mirrorSubagentControlUnsupported'),
      )
      const { childAgent, genericSelectCalls } = f.façade()
      const controller = f.services.sessionController as unknown as {
        selectModel(request: { sessionId: string; provider: string; model: string }): Promise<unknown>
      }
      await assert.rejects(
        Promise.resolve().then(() => controller.selectModel({ sessionId: f.childSessionId, ...selection })),
        (error: unknown) => refusesWith(error, 'error.mirrorSubagentControlUnsupported'),
      )
      childAgent.model.select(selection)
      await new Promise(resolve => { setImmediate(resolve) })
      const notice = f.mirrors.takeNotices(f.childSessionId).find(entry => entry.kind === 'mirrorPromptFailed')
      assert.equal(notice?.ui?.key, 'error.mirrorSubagentControlUnsupported')
      if (typeof f.services.subagents.selectModelByUser !== 'function') {
        assert.fail('the subagent runtime should expose user model selection to intercept it')
      }
      await assert.rejects(
        Promise.resolve().then(() => {
          const face = f.services.subagents as unknown as { selectModelByUser(request: unknown): unknown }
          return face.selectModelByUser({ childSessionId: f.childSessionId, ...selection })
        }),
        (error: unknown) => refusesWith(error, 'error.mirrorSubagentControlUnsupported'),
      )
      assert.deepEqual(genericSelectCalls, [], 'no generic sessionController.selectModel')
      assert.deepEqual(f.hostCalls.selections, [], 'no host model selection')
      const events = f.localSession().snapshotEvents()
      assert.equal(events.some(event => event.type === 'model/selection'), false)
      const childEvents = f.hostCalls.sessions.get(f.childSessionId)?.snapshotEvents() ?? []
      assert.equal(childEvents.some(event => event.type === 'model/selection'), false)
    } finally {
      await f.teardown()
    }
  })

  it('keeps top-level model selection forwarding unchanged through the controller and the host route', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const selection = { provider: 'fixture', model: 'model', reasoningEffort: 'high' }
      const controller = f.services.sessionController as unknown as {
        selectModel(request: { sessionId: string } & typeof selection): Promise<unknown>
      }
      assert.deepEqual(
        await controller.selectModel({ sessionId: f.localSessionId, ...selection }),
        { accepted: true },
        'the stock controller answer is kept for a forwarded top-level selection',
      )
      assert.deepEqual(f.hostCalls.selections, [selection], 'the top-level choice reaches its host exactly once')

      let routeFetch: ((request: Request) => Promise<Response>) | undefined
      const dispose = registerHostApi({
        connection: {
          fetch: {
            register: (route: { fetch(request: Request): Promise<Response> }) => {
              routeFetch = request => route.fetch(request)
              return async () => {}
            },
          },
        },
        get: (name: string) => f.ctx.get(name as never),
      } as never, f.hostCalls.hosts, f.mirrors)
      const ask = async (localSessionId: string): Promise<{ ok: boolean; code?: string; key?: string; value?: unknown }> => {
        assert.ok(routeFetch !== undefined)
        const response = await routeFetch(new Request(`http://localhost${HOST_API_PATH}`, {
          method: 'POST',
          body: JSON.stringify({
            endpoint: 'host/session/model',
            payload: { localSessionId, provider: 'route-provider', model: 'route-model' },
          }),
        }))
        const body = await response.json() as {
          ok: boolean
          error?: { code?: string; ui?: { key?: string } }
          value?: unknown
        }
        return { ok: body.ok, code: body.error?.code, key: body.error?.ui?.key, value: body.value }
      }
      const refused = await ask(f.childSessionId)
      assert.equal(refused.ok, false)
      assert.equal(refused.code, 'mirror/unsupported')
      assert.equal(refused.key, 'error.mirrorSubagentControlUnsupported')
      assert.equal((await ask(f.localSessionId)).ok, true)
      assert.deepEqual(f.hostCalls.selections, [
        selection,
        { provider: 'route-provider', model: 'route-model' },
      ], 'the host heard only the two top-level picks')
      assert.deepEqual(f.hostCalls.sessions.get(f.childSessionId)?.snapshotEvents().some(e => e.type === 'model/selection'), false)
      dispose()
    } finally {
      await f.teardown()
    }
  })
})
