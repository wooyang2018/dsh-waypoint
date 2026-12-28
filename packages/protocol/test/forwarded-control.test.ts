/**
 * The wire additions for forwarded subagent control and feedback.
 *
 * Each route is built and matched from the same table, so a builder that stops
 * answering its own kind fails here rather than as a 404 under a real tunnel.
 * The result guards are the client's only defense against a host that answered
 * with a malformed envelope; the client cases prove each request travels whole.
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import {
  RemoteAgentClient,
  RemoteProtocolError,
  PROTOCOL_VERSION,
  isRemoteMessageFeedbackDeleteResult,
  isRemoteMessageFeedbackPutResult,
  isRemoteSessionFeedbackResult,
  isSubagentInterruptReceipt,
  isSubagentPromptReceipt,
  isSelectedModelResult,
  matchAgentRoute,
  sessionFeedbackPath,
  sessionMessageFeedbackDeletePath,
  sessionMessageFeedbackPath,
  sessionSubagentInterruptPath,
  sessionSubagentModelPath,
  sessionSubagentPromptPath,
  sessionModelPath,
} from '../src/index.ts'
import { httpStatusForCode, isRetryableCode } from '../src/errors.ts'

/** One per-message feedback item, as the host answers. */
const item = {
  messageId: 'm1',
  rating: 'positive',
  version: 'v1',
  createdAt: 1,
  updatedAt: 2,
}

describe('forwarded control routes', () => {
  it('matches the subagent prompt and interrupt routes under the parent', () => {
    assert.deepEqual(matchAgentRoute(sessionSubagentPromptPath('session-1', 'child-1')), {
      kind: 'session-subagent-prompt',
      sessionId: 'session-1',
      childId: 'child-1',
    })
    assert.deepEqual(matchAgentRoute(sessionSubagentInterruptPath('session-1', 'child-1')), {
      kind: 'session-subagent-interrupt',
      sessionId: 'session-1',
      childId: 'child-1',
    })
    assert.deepEqual(matchAgentRoute(sessionSubagentModelPath('session-1', 'child-1')), {
      kind: 'session-subagent-model',
      sessionId: 'session-1',
      childId: 'child-1',
    })
    assert.equal(matchAgentRoute(`${sessionSubagentPromptPath('session-1', 'child-1')}/extra`), undefined)
    assert.equal(matchAgentRoute(`${sessionSubagentModelPath('session-1', 'child-1')}/extra`), undefined)
  })

  it('matches the three feedback routes', () => {
    assert.deepEqual(matchAgentRoute(sessionMessageFeedbackPath('session-1')), {
      kind: 'session-message-feedback',
      sessionId: 'session-1',
    })
    assert.deepEqual(matchAgentRoute(sessionMessageFeedbackDeletePath('session-1')), {
      kind: 'session-message-feedback-delete',
      sessionId: 'session-1',
    })
    assert.deepEqual(matchAgentRoute(sessionFeedbackPath('session-1')), {
      kind: 'session-feedback',
      sessionId: 'session-1',
    })
  })

  it('keeps the session suffix kinds distinct from their base route', () => {
    assert.notEqual(matchAgentRoute(sessionMessageFeedbackPath('s'))?.kind, 'session')
    assert.notEqual(matchAgentRoute(sessionFeedbackPath('s'))?.kind, 'session')
  })
})

describe('forwarded control error statuses', () => {
  it('separates not-resumable, delivery-unavailable, unauthorized and invalid content', () => {
    assert.equal(httpStatusForCode('subagent/not-resumable'), 409)
    assert.equal(httpStatusForCode('subagent/delivery-unavailable'), 409)
    assert.equal(httpStatusForCode('subagent/unauthorized'), 403)
    assert.equal(httpStatusForCode('subagent/attachment-invalid'), 400)
    assert.equal(httpStatusForCode('subagent/invalid-time-zone'), 400)
    assert.equal(httpStatusForCode('subagent/model-unconfirmed'), 409)
    assert.equal(httpStatusForCode('subagent/model-unavailable'), 400)
    assert.equal(httpStatusForCode('subagent/model-selection-unavailable'), 400)
    assert.equal(isRetryableCode('subagent/model-unconfirmed'), false)
    assert.equal(isRetryableCode('subagent/model-selection-unavailable'), false)
  })
})

describe('forwarded control guards', () => {
  it('accepts a message id receipt and rejects an empty one', () => {
    assert.equal(isSubagentPromptReceipt({ messageId: 'm1' }), true)
    assert.equal(isSubagentPromptReceipt({ messageId: '' }), false)
    assert.equal(isSubagentPromptReceipt({}), false)
    assert.equal(isSubagentPromptReceipt('m1'), false)
  })

  it('accepts only a non-empty normalized model choice as a selection receipt', () => {
    assert.equal(isSelectedModelResult({ selected: { provider: 'p1', model: 'm1', reasoningEffort: 'high' } }), true)
    for (const wrong of [
      null, {}, [], { selected: null }, { selected: { provider: '', model: 'm1' } },
      { selected: { provider: 'p1', model: '' } }, { selected: { provider: 'p1' } },
      { selected: { provider: 'p1', model: 'm1', reasoningEffort: '' } },
      { selected: { provider: 'p1', model: 'm1', reasoningEffort: 7 } }, { selected: { provider: 7, model: 'm1' } },
    ]) assert.equal(isSelectedModelResult(wrong), false, JSON.stringify(wrong))
  })

  it('accepts only accepted:true for an interrupt', () => {
    assert.equal(isSubagentInterruptReceipt({ accepted: true }), true)
    assert.equal(isSubagentInterruptReceipt({ accepted: false }), false)
    assert.equal(isSubagentInterruptReceipt({}), false)
  })


  it('accepts a put success item and a delete absent', () => {
    assert.equal(isRemoteMessageFeedbackPutResult({ ok: true, value: item }), true)
    assert.equal(isRemoteMessageFeedbackPutResult({ ok: true, value: { messageId: 'm1' } }), false)
    assert.equal(isRemoteMessageFeedbackDeleteResult({ ok: true, value: { absent: true } }), true)
    assert.equal(isRemoteMessageFeedbackDeleteResult({ ok: true, value: { absent: false } }), false)
  })

  it('accepts each failure arm and rejects a unknown ok discriminator', () => {
    for (const error of [
      { code: 'session-not-found', sessionId: 's1' },
      { code: 'target-not-found', sessionId: 's1', messageId: 'm1' },
      { code: 'version-conflict', current: item },
      { code: 'version-conflict', current: null },
      { code: 'note-blank' },
      { code: 'note-too-large', maxBytes: 10, actualBytes: 11 },
    ]) {
      assert.equal(isRemoteMessageFeedbackPutResult({ ok: false, error }), true, JSON.stringify(error))
    }
    assert.equal(
      isRemoteMessageFeedbackPutResult({ ok: false, error: { code: 'version-conflict', current: 'x' } }),
      false,
    )
    assert.equal(
      isRemoteMessageFeedbackPutResult({ ok: false, error: { code: 'note-too-large' } }),
      false,
    )
    assert.equal(isRemoteMessageFeedbackPutResult({ ok: 'yes' }), false)
  })

  it('accepts a future failure code instead of rejecting a newer host', () => {
    assert.equal(
      isRemoteMessageFeedbackPutResult({ ok: false, error: { code: 'rate-limited', retryAfter: 5 } }),
      true,
    )
    assert.equal(isRemoteSessionFeedbackResult({ ok: false, error: { code: 'rate-limited' } }), true)
  })

  it('accepts session feedback success and session-not-found', () => {
    assert.equal(isRemoteSessionFeedbackResult({ ok: true, value: { recorded: true } }), true)
    assert.equal(isRemoteSessionFeedbackResult({ ok: true, value: { recorded: false } }), false)
    assert.equal(
      isRemoteSessionFeedbackResult({ ok: false, error: { code: 'session-not-found', sessionId: 's1' } }),
      true,
    )
    assert.equal(isRemoteSessionFeedbackResult({ ok: false, error: { code: 'session-not-found' } }), false)
    assert.equal(isRemoteSessionFeedbackResult({ ok: false }), false)
  })
})

describe('forwarded control client', () => {
  let server: Server
  let baseUrl: string
  const token = 'test-token'
  const seen: Array<{ path: string; body: unknown }> = []

  before(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => { chunks.push(chunk as Buffer) })
      req.on('end', () => {
        const body = chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        seen.push({ path: url.pathname, body, ...req.headers['x-test-signal'] === '1' ? { signal: req.signal } : {} })
        const answers: Record<string, unknown> = {
          [sessionSubagentPromptPath('s1', 'c1')]: { messageId: 'm1' },
          [sessionSubagentInterruptPath('s1', 'c1')]: { accepted: true },
          [sessionSubagentModelPath('s1', 'c1')]: { selected: { provider: 'p1', model: 'm1', reasoningEffort: 'high' } },
          [sessionModelPath('s1')]: { selected: { provider: 'p1', model: 'm1', reasoningEffort: 'high' } },
          [sessionMessageFeedbackPath('s1')]: { ok: true, value: item },
          [sessionMessageFeedbackDeletePath('s1')]: { ok: true, value: { absent: true } },
          [sessionFeedbackPath('s1')]: { ok: true, value: { recorded: true } },
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          data: answers[url.pathname],
          protocolVersion: PROTOCOL_VERSION,
          serverTime: new Date().toISOString(),
        }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  function client() {
    return new RemoteAgentClient({ baseUrl, token })
  }

  it('prompts a subagent with the whole request and its cancellation signal', async () => {
    const controller = new AbortController()
    const request = {
      requestId: 'r1',
      delivery: 'steer' as const,
      content: [
        { type: 'text' as const, text: 'go' },
        { type: 'image' as const, data: 'AAAA', mediaType: 'image/png', name: 'shot.png' },
      ],
      clientTimeZone: 'Asia/Shanghai',
      futureField: 'kept',
    }
    const receipt = await client().promptSubagent('s1', 'c1', request, controller.signal)
    assert.deepEqual(receipt, { messageId: 'm1' })
    assert.deepEqual(seen.at(-1), { path: sessionSubagentPromptPath('s1', 'c1'), body: request })
  })

  it('applies a child model pick whole and returns the host-normalized selection', async () => {
    const controller = new AbortController()
    const request = { provider: 'p1', model: 'm1', reasoningEffort: 'high' }
    const receipt = await client().selectSubagentModel('s1', 'c1', request, controller.signal)
    assert.deepEqual(receipt, { selected: { provider: 'p1', model: 'm1', reasoningEffort: 'high' } })
    assert.equal(seen.at(-1)?.path, sessionSubagentModelPath('s1', 'c1'))
    assert.deepEqual(seen.at(-1)?.body, request)
    assert.deepEqual(await client().selectModel('s1', request), receipt)
    assert.equal(seen.at(-1)?.path, sessionModelPath('s1'))
  })

  it('rejects a child-model success without a normalized selection', async () => {
    const probe = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, data: { selected: { provider: '', model: 'm1' } },
        protocolVersion: PROTOCOL_VERSION, serverTime: new Date().toISOString() }))
    })
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
    try {
      await assert.rejects(new RemoteAgentClient({ baseUrl: `http://127.0.0.1:${(probe.address() as AddressInfo).port}`, token })
        .selectSubagentModel('s1', 'c1', { provider: 'p1', model: 'm1' }), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'request/invalid')
        return true
      })
    } finally { await new Promise<void>(resolve => probe.close(() => resolve())) }
  })

  it('interrupts a subagent with an empty body', async () => {
    assert.deepEqual(await client().interruptSubagent('s1', 'c1'), { accepted: true })
    assert.deepEqual(seen.at(-1), { path: sessionSubagentInterruptPath('s1', 'c1'), body: {} })
  })

  it('sends put, delete and record bodies whole', async () => {
    const put = { messageId: 'm1', rating: 'positive' as const, ifVersion: null, futureField: 1 }
    assert.deepEqual(await client().putMessageFeedback('s1', put), { ok: true, value: item })
    assert.deepEqual(seen.at(-1), { path: sessionMessageFeedbackPath('s1'), body: put })

    const remove = { messageId: 'm1', ifVersion: 'v1', futureField: 1 }
    assert.deepEqual(await client().deleteMessageFeedback('s1', remove), { ok: true, value: { absent: true } })
    assert.deepEqual(seen.at(-1), { path: sessionMessageFeedbackDeletePath('s1'), body: remove })

    const record = { text: 'slow', category: 'service-stability' as const, futureField: 1 }
    assert.deepEqual(await client().recordSessionFeedback('s1', record), { ok: true, value: { recorded: true } })
    assert.deepEqual(seen.at(-1), { path: sessionFeedbackPath('s1'), body: record })
  })

  it('rejects a malformed success answer with request/invalid', async () => {
    // A put success must carry a complete item; a bare `{}` is malformed and must
    // become a protocol error rather than be returned as a value to render.
    const probe = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        data: { ok: true, value: {} },
        protocolVersion: PROTOCOL_VERSION,
        serverTime: new Date().toISOString(),
      }))
    })
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
    const probeBase = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`
    try {
      await assert.rejects(
        new RemoteAgentClient({ baseUrl: probeBase, token })
          .putMessageFeedback('s1', { messageId: 'm1', rating: 'positive', ifVersion: null }),
        (error: unknown) => {
          assert.ok(error instanceof RemoteProtocolError)
          assert.equal(error.code, 'request/invalid')
          return true
        },
      )
    } finally {
      await new Promise<void>(resolve => probe.close(() => resolve()))
    }
  })
})
