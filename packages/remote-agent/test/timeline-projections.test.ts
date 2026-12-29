/**
 * Forwarded Timeline edits and remote Session projections.
 *
 * The remote agent is the only place that can land a Timeline edit on the
 * process that owns the projection, and the only place that can read the remote
 * projection registry without activating the Session. These cases pin the two
 * capabilities to the services that actually answer, the two HTTP routes'
 * predictable JSON shapes, and the client methods the local plugin calls.
 *
 * @module test/timeline-projections
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { listenReachable } from '../../../scripts/test/listen.ts'
import { after, describe, it } from 'node:test'

import {
  AGENT_ROUTES,
  PROTOCOL_VERSION,
  RemoteAgentClient,
  RemoteProtocolError,
  isRemoteSessionProjectionsValue,
  isRemoteTimelineEditResult,
  matchAgentRoute,
  sessionPath,
  sessionProjectionsPath,
} from '@dsh-waypoint/protocol'
import { handleAgentRequest } from '../src/http.ts'
import { RemoteAgentService } from '../src/service.ts'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

interface HostOptions {
  readonly timeline?: { edit(payload: unknown): Promise<unknown> } | 'method-less' | 'absent'
  readonly projections?: ((request: { readonly sessionId: string }, signal: AbortSignal) => Promise<unknown>) | 'absent' | 'no-method'
}

/** The narrowest Host context that starts the service and answers both routes. */
function host(options: HostOptions = {}) {
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
  const timelineOption = options.timeline ?? 'absent'
  const timeline = timelineOption === 'absent'
    ? undefined
    : timelineOption === 'method-less'
      ? {}
      : timelineOption
  const projectionsOption = options.projections ?? 'absent'
  const controller = projectionsOption === 'absent'
    ? undefined
    : projectionsOption === 'no-method'
      ? {}
      : { projections: projectionsOption }
  const ctx = {
    webServer,
    workspaceRegistry: { list: () => [] },
    sessions: { get: () => undefined, list: () => [] },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on() { return () => {} },
    off() {},
    get(key: string) {
      if (key === 'webServer') return webServer
      if (key === 'workspaceRegistry') return ctx.workspaceRegistry
      if (key === 'sessions') return ctx.sessions
      if (key === 'timeline') return timeline
      if (key === 'sessionController') return controller
      return undefined
    },
  }
  return ctx
}

async function serviceFor(options: HostOptions): Promise<{ service: RemoteAgentService; ctx: ReturnType<typeof host> }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-timeline-projections-'))
  tempDirs.push(dir)
  const ctx = host(options)
  const service = await RemoteAgentService.create(ctx as never, { stateFile: join(dir, 'agent.json') })
  return { service, ctx }
}

async function serve(service: RemoteAgentService, ctx: unknown): Promise<{ base: string; stop: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void handleAgentRequest(ctx as never, service, req, res).catch((error: unknown) => {
      if (!res.headersSent) res.statusCode = 500
      res.end(String(error))
    })
  })
  await listenReachable(server)
  const { port } = server.address() as AddressInfo
  return {
    base: `http://127.0.0.1:${String(port)}`,
    stop: async () => { await new Promise<void>((resolve, reject) => {
      server.close(error => { if (error) reject(error); else resolve() })
    }) },
  }
}

function post(base: string, token: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

function get(base: string, token: string, path: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION),
    },
  })
}

describe('timeline and projections routes', () => {
  it('routes the Timeline edit and Session projections paths to their own kinds', () => {
    assert.equal(AGENT_ROUTES.timelineEdit, '/dsh-waypoint-agent/api/v1/timeline/edit')
    assert.deepEqual(matchAgentRoute(AGENT_ROUTES.timelineEdit), { kind: 'timeline-edit' })
    assert.equal(sessionProjectionsPath('session-1'), '/dsh-waypoint-agent/api/v1/sessions/session-1/projections')
    assert.deepEqual(matchAgentRoute(sessionProjectionsPath('session-1')), {
      kind: 'session-projections',
      sessionId: 'session-1',
    })
    assert.notEqual(matchAgentRoute(sessionProjectionsPath('session-1'))?.kind, 'session')
    assert.equal(matchAgentRoute(`${sessionProjectionsPath('session-1')}/extra`), undefined)
  })

  it('guards the Timeline business union and the projections answer', () => {
    assert.equal(isRemoteTimelineEditResult({ ok: true, value: { action: 'priority' } }), true)
    assert.equal(isRemoteTimelineEditResult({ ok: true, value: null }), true)
    assert.equal(isRemoteTimelineEditResult({ ok: true }), false)
    assert.equal(isRemoteTimelineEditResult({
      ok: false,
      error: { code: 'timeline/unavailable', message: 'no timeline', details: { hint: 1 } },
    }), true)
    assert.equal(isRemoteTimelineEditResult({ ok: false, error: { code: '', message: 'x' } }), false)
    assert.equal(isRemoteTimelineEditResult({ ok: false, error: { code: 'timeline/request-failed' } }), false)
    assert.equal(isRemoteTimelineEditResult({ ok: false }), false)
    assert.equal(isRemoteTimelineEditResult(null), false)

    assert.equal(isRemoteSessionProjectionsValue(null), true)
    assert.equal(isRemoteSessionProjectionsValue({ kind: 'sequenced', asOfSeq: 4, values: { timeline: { trees: [] } } }), true)
    assert.equal(isRemoteSessionProjectionsValue({ kind: 'sequenced', asOfSeq: 0, values: {} }), true)
    assert.equal(isRemoteSessionProjectionsValue({ kind: 'sequenced', asOfSeq: -1, values: {} }), false)
    assert.equal(isRemoteSessionProjectionsValue({ kind: 'sequenced', asOfSeq: 1.5, values: {} }), false)
    assert.equal(isRemoteSessionProjectionsValue({ kind: 'sequenced', values: {} }), false)
    assert.equal(isRemoteSessionProjectionsValue({ kind: 'migration-required', values: { plan: { active: false } } }), true)
    assert.equal(isRemoteSessionProjectionsValue({ kind: 'other', values: {} }), false)
    assert.equal(isRemoteSessionProjectionsValue({ kind: 'sequenced', asOfSeq: 1, values: [] }), false)
  })

  it('advertises each capability only when its service can answer', async () => {
    const cases: ReadonlyArray<[HostOptions, boolean, boolean]> = [
      [{}, false, false],
      [{ timeline: { edit: async () => ({}) } }, true, false],
      [{ timeline: 'method-less' }, false, false],
      [{ projections: async () => null }, false, true],
      [{ projections: 'no-method' }, false, false],
      [{ timeline: { edit: async () => ({}) }, projections: async () => null }, true, true],
    ]
    for (const [options, timeline, projections] of cases) {
      const { service } = await serviceFor(options)
      const capabilities = service.hostInfo('h').capabilities
      assert.equal(capabilities.includes('session.timeline'), timeline, `session.timeline under ${JSON.stringify(Object.keys(options))}`)
      assert.equal(capabilities.includes('session.projections'), projections, `session.projections under ${JSON.stringify(Object.keys(options))}`)
      for (const kept of ['health', 'session.snapshot', 'session.pending', 'file.read'] as const) {
        assert.ok(capabilities.includes(kept), `${kept} must survive missing Timeline/projections services`)
      }
      await service.dispose()
    }
  })

  it('forwards a Timeline edit verbatim to the remote storage and returns its value', async () => {
    const calls: unknown[] = []
    const { service, ctx } = await serviceFor({
      timeline: {
        edit: async (payload: unknown) => {
          calls.push(payload)
          return { action: 'annotate', annotation: { id: 'a1' }, context: { kind: 'tree' } }
        },
      },
    })
    const server = await serve(service, ctx)
    try {
      const payload = { action: 'annotate', sessionId: 'session-remote', target: { kind: 'tree', tree: 't1' }, id: 'a1', text: 'hi' }
      const response = await post(server.base, service.token, AGENT_ROUTES.timelineEdit, payload)
      assert.equal(response.status, 200)
      const body = await response.json() as { ok: boolean; data: unknown }
      assert.equal(body.ok, true)
      assert.deepEqual(body.data, {
        ok: true,
        value: { action: 'annotate', annotation: { id: 'a1' }, context: { kind: 'tree' } },
      })
      assert.deepEqual(calls, [payload], 'payload, including the remote sessionId, is forwarded untouched')

      // The client parses the same business union and returns it as a value.
      const client = new RemoteAgentClient({ baseUrl: server.base, token: service.token })
      const edited = await client.timelineEdit(payload)
      assert.equal(edited.ok, true)
      assert.equal(calls.length, 2)
    } finally {
      await server.stop()
    }
  })

  it('answers a Timeline rejection as a named business failure over HTTP 200', async () => {
    const { service, ctx } = await serviceFor({
      timeline: {
        edit: async () => {
          throw new Error('Timeline requires durable session persistence')
        },
      },
    })
    const server = await serve(service, ctx)
    try {
      const response = await post(server.base, service.token, AGENT_ROUTES.timelineEdit, {
        action: 'priority',
        sessionId: 'session-remote',
        tree: 't1',
        task: 'k1',
        priority: 'P0',
      })
      assert.equal(response.status, 200)
      const body = await response.json() as { ok: boolean; data: unknown }
      assert.equal(body.ok, true, 'the transport envelope succeeded; the refusal is the route business union')
      assert.deepEqual(body.data, {
        ok: false,
        error: { code: 'timeline/request-failed', message: 'Timeline requires durable session persistence' },
      })
      const client = new RemoteAgentClient({ baseUrl: server.base, token: service.token })
      const refused = await client.timelineEdit({ action: 'priority', sessionId: 'session-remote' })
      assert.deepEqual(refused, body.data)
    } finally {
      await server.stop()
    }
  })

  it('answers timeline/unavailable when the host composes no writable Timeline', async () => {
    for (const timeline of ['absent', 'method-less'] as const) {
      const { service, ctx } = await serviceFor({ timeline })
      const server = await serve(service, ctx)
      try {
        const response = await post(server.base, service.token, AGENT_ROUTES.timelineEdit, {
          action: 'priority',
          sessionId: 'session-remote',
        })
        assert.equal(response.status, 200)
        const body = await response.json() as { data: unknown }
        assert.equal(isRemoteTimelineEditResult(body.data), true)
        const result = body.data as { ok: boolean; error?: { code: string } }
        assert.equal(result.ok, false)
        assert.equal(result.error?.code, 'timeline/unavailable')
      } finally {
        await server.stop()
      }
    }
  })

  it('refuses GET on the Timeline edit route as a wrong method', async () => {
    const { service, ctx } = await serviceFor({ timeline: { edit: async () => ({}) } })
    const server = await serve(service, ctx)
    try {
      const response = await get(server.base, service.token, AGENT_ROUTES.timelineEdit)
      assert.equal(response.status, 405)
      const body = await response.json() as { error?: { code?: string } }
      assert.equal(body.error?.code, 'request/invalid')
    } finally {
      await server.stop()
    }
  })

  it('returns the remote projections value and null for an absent Session', async () => {
    const requested: string[] = []
    const sequenced = { kind: 'sequenced' as const, asOfSeq: 7, values: { timeline: { activeTreeId: 't1', trees: [] }, plan: { active: false } } }
    const migration = { kind: 'migration-required' as const, values: { timeline: null } }
    let answer: unknown = sequenced
    const { service, ctx } = await serviceFor({
      projections: async (request) => {
        requested.push(request.sessionId)
        return answer
      },
    })
    const server = await serve(service, ctx)
    try {
      const client = new RemoteAgentClient({ baseUrl: server.base, token: service.token })
      assert.deepEqual(await client.sessionProjections('session-remote'), sequenced)
      answer = migration
      assert.deepEqual(await client.sessionProjections('session-remote'), migration)
      answer = null
      assert.equal(await client.sessionProjections('session-remote'), null)
      assert.deepEqual(requested, ['session-remote', 'session-remote', 'session-remote'])
    } finally {
      await server.stop()
    }
  })

  it('maps a controller not-found to null and other projection failures to a named code', async () => {
    assert.equal(await (async () => {
      const { service, ctx } = await serviceFor({
        projections: async () => {
          throw Object.assign(new Error('session "gone" not found'), { code: 'session/not-found' })
        },
      })
      const server = await serve(service, ctx)
      try {
        return await new RemoteAgentClient({ baseUrl: server.base, token: service.token }).sessionProjections('gone')
      } finally {
        await server.stop()
      }
    })(), null)

    const { service, ctx } = await serviceFor({
      projections: async () => {
        throw Object.assign(new Error('projection fold failed'), { code: 'SESSION_QUERY_FAILED' })
      },
    })
    const server = await serve(service, ctx)
    try {
      const response = await get(server.base, service.token, sessionProjectionsPath('session-remote'))
      assert.equal(response.status, 409)
      const body = await response.json() as { ok: boolean; error: { code: string; message: string; details?: Record<string, unknown> } }
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'session/projections-unavailable')
      assert.equal(body.error.message, 'projection fold failed')
      assert.deepEqual(body.error.details, { sessionId: 'session-remote', reason: 'SESSION_QUERY_FAILED' })
      await assert.rejects(
        new RemoteAgentClient({ baseUrl: server.base, token: service.token }).sessionProjections('session-remote'),
        (error: unknown) => {
          assert.ok(error instanceof RemoteProtocolError)
          assert.equal(error.code, 'session/projections-unavailable')
          assert.equal(error.httpStatus, 409)
          return true
        },
      )
    } finally {
      await server.stop()
    }
  })

  it('names a controller without a projections read instead of returning 500', async () => {
    for (const projections of ['absent', 'no-method'] as const) {
      const { service, ctx } = await serviceFor({ projections })
      const server = await serve(service, ctx)
      try {
        const response = await get(server.base, service.token, `${sessionPath('session-remote')}/projections`)
        assert.equal(response.status, 409)
        const body = await response.json() as { error?: { code?: string; details?: Record<string, unknown> } }
        assert.equal(body.error?.code, 'session/projections-unavailable')
        assert.deepEqual(body.error?.details, { sessionId: 'session-remote' })
      } finally {
        await server.stop()
      }
    }
  })
})
