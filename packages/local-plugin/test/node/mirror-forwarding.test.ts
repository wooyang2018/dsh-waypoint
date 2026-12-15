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
