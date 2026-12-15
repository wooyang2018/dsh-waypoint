/**
 * Forwarded feedback: per-message feedback writes and Session-level feedback.
 *
 * Both are Session-log facts the host owns. A mirrored Session must send them
 * there, and must pass the host's strict business result back unchanged — a
 * `version-conflict` carries the authoritative item the browser has to retry
 * against. The host's own services are reached structurally, so a profile that
 * composes no feedback only loses the corresponding capabilities.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { Context } from '@deepseek-ai/cordis'
import {
  RemoteProtocolError,
  sessionFeedbackPath,
  sessionMessageFeedbackDeletePath,
  sessionMessageFeedbackPath,
  type RemoteMessageFeedbackPutRequest,
} from '@dsh-waypoint/protocol'
import {
  asMessageFeedbackDeleteRequest,
  asMessageFeedbackPutRequest,
  asSessionFeedbackRequest,
} from '../src/http-bodies.ts'
import { handleAgentRequest } from '../src/http.ts'
import {
  RemoteAgentService,
  deleteForwardedMessageFeedback,
  putForwardedMessageFeedback,
  recordForwardedSessionFeedback,
} from '../src/service.ts'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(async dir => await rm(dir, { recursive: true, force: true })))
})

const ITEM = {
  messageId: 'message-1',
  rating: 'positive',
  note: 'clear answer',
  category: 'task-result',
  version: 'v1',
  createdAt: 1,
  updatedAt: 1,
} as const

/** A host context whose feedback services record every call. */
function host(options: {
  readonly withoutMessageFeedback?: boolean
  readonly withoutSessionFeedback?: boolean
  readonly result?: unknown
  readonly throwError?: Error
} = {}) {
  const puts: Array<Record<string, unknown>> = []
  const deletes: Array<Record<string, unknown>> = []
  const records: Array<Record<string, unknown>> = []
  const services = new Map<string, unknown>()
  if (options.withoutMessageFeedback !== true) {
    services.set('messageFeedback', {
      put: async (request: Record<string, unknown>) => {
        puts.push(request)
        if (options.throwError !== undefined) throw options.throwError
        return options.result ?? { ok: true, value: ITEM }
      },
      delete: async (request: Record<string, unknown>) => {
        deletes.push(request)
        if (options.throwError !== undefined) throw options.throwError
        return options.result ?? { ok: true, value: { absent: true } }
      },
    })
  }
  if (options.withoutSessionFeedback !== true) {
    services.set('sessionFeedback', {
      record: async (request: Record<string, unknown>) => {
        records.push(request)
        if (options.throwError !== undefined) throw options.throwError
        return options.result ?? { ok: true, value: { recorded: true } }
      },
    })
  }
  const ctx = { get: (name: string) => services.get(name) } as unknown as Context
  return { ctx, puts, deletes, records }
}

const PUT_REQUEST: RemoteMessageFeedbackPutRequest = {
  messageId: 'message-1',
  rating: 'positive',
  note: 'clear answer',
  category: 'task-result',
  ifVersion: null,
}

describe('forwarded message feedback', () => {
  it('passes the request, with the Session id, to the host and returns its item', async () => {
    const h = host()
    assert.deepEqual(await putForwardedMessageFeedback(h.ctx, 'session-1', PUT_REQUEST), { ok: true, value: ITEM })
    assert.deepEqual(h.puts, [{ ...PUT_REQUEST, sessionId: 'session-1' }])
  })

  it('passes a delete and its observed version through', async () => {
    const h = host()
    assert.deepEqual(
      await deleteForwardedMessageFeedback(h.ctx, 'session-1', { messageId: 'message-1', ifVersion: 'v1' }),
      { ok: true, value: { absent: true } },
    )
    assert.deepEqual(h.deletes, [{ messageId: 'message-1', ifVersion: 'v1', sessionId: 'session-1' }])
  })

  it('returns a version conflict verbatim, with the authoritative item', async () => {
    const conflict = {
      ok: false,
      error: { code: 'version-conflict', current: { ...ITEM, version: 'v2' } },
    }
    const h = host({ result: conflict })
    assert.deepEqual(await putForwardedMessageFeedback(h.ctx, 'session-1', PUT_REQUEST), conflict)
  })

  it('passes every business failure shape through unchanged', async () => {
    for (const result of [
      { ok: false, error: { code: 'session-not-found', sessionId: 'session-1' } },
      { ok: false, error: { code: 'target-not-found', sessionId: 'session-1', messageId: 'message-1' } },
      { ok: false, error: { code: 'note-blank' } },
      { ok: false, error: { code: 'note-too-large', maxBytes: 100, actualBytes: 101 } },
    ]) {
      const h = host({ result })
      assert.deepEqual(await putForwardedMessageFeedback(h.ctx, 'session-1', PUT_REQUEST), result)
    }
  })

  it('refuses a host that composes no message-feedback service', async () => {
    const h = host({ withoutMessageFeedback: true })
    await assert.rejects(putForwardedMessageFeedback(h.ctx, 'session-1', PUT_REQUEST), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'request/invalid')
      return true
    })
  })

  it('reports a thrown host failure as internal with its sentence', async () => {
    const h = host({ throwError: new Error('no durability listener') })
    await assert.rejects(putForwardedMessageFeedback(h.ctx, 'session-1', PUT_REQUEST), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'internal')
      assert.equal(error.message, 'no durability listener')
      return true
    })
  })
})

describe('forwarded session feedback', () => {
  it('passes the remark and category with the Session id and returns the host result', async () => {
    const h = host()
    assert.deepEqual(
      await recordForwardedSessionFeedback(h.ctx, 'session-1', { text: 'slow', category: 'service-stability' }),
      { ok: true, value: { recorded: true } },
    )
    assert.deepEqual(h.records, [{ text: 'slow', category: 'service-stability', sessionId: 'session-1' }])
  })

  it('returns a session-not-found business failure verbatim instead of refusing locally', async () => {
    const result = { ok: false, error: { code: 'session-not-found', sessionId: 'session-1' } }
    const h = host({ result })
    assert.deepEqual(await recordForwardedSessionFeedback(h.ctx, 'session-1', { text: 'slow' }), result)
  })

  it('refuses a host that composes no session-feedback service', async () => {
    const h = host({ withoutSessionFeedback: true })
    await assert.rejects(recordForwardedSessionFeedback(h.ctx, 'session-1', {}), (error: unknown) => {
      assert.ok(error instanceof RemoteProtocolError)
      assert.equal(error.code, 'request/invalid')
      return true
    })
  })
})

describe('feedback body parsers', () => {
  it('keeps unknown fields so a newer host sees them', () => {
    assert.deepEqual(asMessageFeedbackPutRequest({
      messageId: 'message-1',
      rating: 'negative',
      ifVersion: 'v1',
      futureField: 'kept',
    }), {
      messageId: 'message-1',
      rating: 'negative',
      ifVersion: 'v1',
      futureField: 'kept',
    })
  })

  for (const [label, body] of [
    ['empty messageId', { messageId: '', rating: 'positive', ifVersion: null }],
    ['unknown rating', { messageId: 'm1', rating: 'neutral', ifVersion: null }],
    ['empty ifVersion', { messageId: 'm1', rating: 'positive', ifVersion: '' }],
    ['non-string note', { messageId: 'm1', rating: 'positive', ifVersion: null, note: 5 }],
    ['non-string category', { messageId: 'm1', rating: 'positive', ifVersion: null, category: 5 }],
  ] as const) {
    it(`refuses ${label} in a put`, () => {
      assert.throws(() => asMessageFeedbackPutRequest(body), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'request/invalid')
        return true
      })
    })
  }

  it('requires a message and version for delete', () => {
    assert.deepEqual(asMessageFeedbackDeleteRequest({ messageId: 'm1', ifVersion: 'v1', extra: 1 }), {
      messageId: 'm1',
      ifVersion: 'v1',
      extra: 1,
    })
    assert.throws(() => asMessageFeedbackDeleteRequest({ messageId: 'm1', ifVersion: '' }))
    assert.throws(() => asMessageFeedbackDeleteRequest({ messageId: '', ifVersion: 'v1' }))
  })

  it('accepts a blank session remark, which the host records as absent', () => {
    assert.deepEqual(asSessionFeedbackRequest({ text: '   ' }), { text: '   ' })
    assert.deepEqual(asSessionFeedbackRequest({}), {})
    assert.throws(() => asSessionFeedbackRequest({ category: 5 }))
  })
})

describe('feedback routes', () => {
  async function serve(service: RemoteAgentService, ctx: Context) {
    const server = createServer((req, res) => {
      void handleAgentRequest(ctx, service, req, res)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return { base, stop: () => new Promise<void>(resolve => server.close(() => resolve())) }
  }

  async function serviceWith(options: Parameters<typeof host>[0] = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-feedback-'))
    tempDirs.push(dir)
    const h = host(options)
    const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
    const base = h.ctx as unknown as { get(name: string): unknown }
    const ctx = {
      ...h.ctx,
      webServer,
      workspaceRegistry: { list: () => [] },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      effect(fn: () => unknown) {
        const dispose = fn()
        return () => { if (typeof dispose === 'function') (dispose as () => void)() }
      },
      on() { return () => {} },
      off() {},
      get: (name: string) => name === 'webServer' ? webServer
        : name === 'workspaceRegistry' ? { list: () => [] }
          : base.get(name),
    } as unknown as Context
    const service = await RemoteAgentService.create(ctx, { stateFile: join(dir, 'agent.json') })
    return { service, ctx, h }
  }

  function post(base: string, token: string, path: string, body: unknown) {
    return fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-waypoint-protocol': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
  }

  it('puts, deletes and records over the three routes', async () => {
    const { service, ctx, h } = await serviceWith()
    const { base, stop } = await serve(service, ctx)
    try {
      const put = await post(base, service.token, sessionMessageFeedbackPath('session-1'), PUT_REQUEST)
      assert.equal(put.status, 200, await put.clone().text())
      assert.deepEqual((await put.json() as { data: unknown }).data, { ok: true, value: ITEM })
      assert.equal(h.puts.length, 1)

      const removed = await post(base, service.token, sessionMessageFeedbackDeletePath('session-1'), {
        messageId: 'message-1',
        ifVersion: 'v1',
      })
      assert.equal(removed.status, 200, await removed.clone().text())
      assert.deepEqual((await removed.json() as { data: unknown }).data, { ok: true, value: { absent: true } })
      assert.equal(h.deletes.length, 1)

      const recorded = await post(base, service.token, sessionFeedbackPath('session-1'), { text: 'slow' })
      assert.equal(recorded.status, 200, await recorded.clone().text())
      assert.deepEqual((await recorded.json() as { data: unknown }).data, { ok: true, value: { recorded: true } })
      assert.deepEqual(h.records, [{ text: 'slow', sessionId: 'session-1' }])
    } finally {
      await stop()
    }
  })

  it('advertises each feedback capability only when its service is composed', async () => {
    for (const [options, expected] of [
      [{}, ['session.message-feedback', 'session.feedback']],
      [{ withoutMessageFeedback: true }, ['session.feedback']],
      [{ withoutSessionFeedback: true }, ['session.message-feedback']],
      [{ withoutMessageFeedback: true, withoutSessionFeedback: true }, []],
    ] as ReadonlyArray<[Parameters<typeof host>[0], readonly string[]]>) {
      const { service } = await serviceWith(options)
      const capabilities = service.hostInfo('h').capabilities
      for (const capability of ['session.message-feedback', 'session.feedback'] as const) {
        assert.equal(
          capabilities.includes(capability),
          expected.includes(capability),
          `${capability} under ${JSON.stringify(options)}`,
        )
      }
    }
  })
})
