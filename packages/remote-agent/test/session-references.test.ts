/**
 * Remote `@` session reference candidates: passive, non-activating discovery.
 *
 * Mirrored Sessions must list candidates from the owning host's
 * `sessionReferenceResolver` instead of this machine's shadow index, and opening
 * the `@` menu must never resume a cold Session or translate a remote id. These
 * cases pin the static route and its body validation, the capability gate, the
 * live-only agent lookup, the trimming of resolver output, and the named failure
 * when the resolver itself throws.
 *
 * @module test/session-references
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
  isRemoteSessionReferenceCandidatesResult,
  matchAgentRoute,
  sessionPath,
} from '@dsh-waypoint/protocol'
import { handleAgentRequest } from '../src/http.ts'
import { RemoteAgentService } from '../src/service.ts'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

const LIVE_AGENT = { id: 'session-live', kind: 'fake-agent' }

interface ResolverLike {
  remoteExportCandidates(agent: unknown, query: string, signal: AbortSignal): Promise<unknown>
}

interface HostOptions {
  readonly resolver?: ResolverLike | 'absent' | 'method-less'
  readonly liveAgent?: unknown
}

interface Host {
  readonly ctx: Record<string, unknown>
  readonly resolveAgentCalls: { count: number }
  readonly agentGetCalls: string[]
}

/** The narrowest Host context that starts the service and answers the route. */
function host(options: HostOptions = {}): Host {
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
  const resolverOption = options.resolver ?? 'absent'
  const resolver = resolverOption === 'absent'
    ? undefined
    : resolverOption === 'method-less'
      ? {}
      : resolverOption
  const liveAgent = options.liveAgent ?? LIVE_AGENT
  const resolveAgentCalls = { count: 0 }
  const agentGetCalls: string[] = []
  const controller = {
    resolveAgent: async (id: string) => {
      resolveAgentCalls.count += 1
      if (id === 'session-live') return { agent: LIVE_AGENT }
      if (id === 'session-cold') return { agent: { id: 'session-cold', kind: 'resumed-agent' } }
      return { error: { code: 'session/not-found' } }
    },
  }
  const ctx: Record<string, unknown> = {
    webServer,
    workspaceRegistry: { list: () => [] },
    sessions: { get: () => undefined, list: () => [] },
    agents: {
      get(id: string) {
        agentGetCalls.push(id)
        return id === 'session-live' ? liveAgent : undefined
      },
    },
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
      if (key === 'agents') return ctx.agents
      if (key === 'sessionReferenceResolver') return resolver
      if (key === 'sessionController') return controller
      return undefined
    },
  }
  return { ctx, resolveAgentCalls, agentGetCalls }
}

async function serviceFor(options: HostOptions = {}): Promise<{
  service: RemoteAgentService
  host: Host
}> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-session-references-'))
  tempDirs.push(dir)
  const builtHost = host(options)
  const service = await RemoteAgentService.create(builtHost.ctx as never, { stateFile: join(dir, 'agent.json') })
  return { service, host: builtHost }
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

const VALID_CANDIDATE = {
  sessionId: 'session-remote-2',
  label: 'Design notes',
  displayTitle: 'Design notes',
  cwd: '/srv/project',
  sameWorkspace: true,
  createdAt: 1_700_000_000_000,
  mention: '@[Design notes](dsh-session:eyJzZXNzaW9uSWQiOiJzZXNzaW9uLXJlbW90ZS0yIn0)',
}

describe('session reference candidates route', () => {
  it('routes the static POST path and leaves the session family alone', () => {
    assert.equal(AGENT_ROUTES.sessionReferenceCandidates, '/dsh-waypoint-agent/api/v1/session-reference-candidates')
    assert.deepEqual(matchAgentRoute(AGENT_ROUTES.sessionReferenceCandidates), {
      kind: 'session-reference-candidates',
    })
    assert.equal(matchAgentRoute(`${AGENT_ROUTES.sessionReferenceCandidates}/extra`), undefined)
    assert.equal(matchAgentRoute(`${AGENT_ROUTES.sessionReferenceCandidates}/extra`)?.kind, undefined)
    assert.notEqual(matchAgentRoute(sessionPath('session-live'))?.kind, 'session-reference-candidates')
  })

  it('strictly guards the candidates result field by field', () => {
    assert.equal(isRemoteSessionReferenceCandidatesResult({ candidates: [] }), true)
    assert.equal(isRemoteSessionReferenceCandidatesResult({ candidates: [VALID_CANDIDATE] }), true)
    // Optional fields may be absent; unknown extra keys are tolerated.
    const { displayTitle: _displayTitle, cwd: _cwd, ...requiredOnly } = VALID_CANDIDATE
    assert.equal(isRemoteSessionReferenceCandidatesResult({ candidates: [requiredOnly] }), true)
    assert.equal(isRemoteSessionReferenceCandidatesResult({
      candidates: [{ ...VALID_CANDIDATE, futureField: { nested: true } }],
    }), true)

    assert.equal(isRemoteSessionReferenceCandidatesResult(null), false)
    assert.equal(isRemoteSessionReferenceCandidatesResult({}), false)
    assert.equal(isRemoteSessionReferenceCandidatesResult({ candidates: 'nope' }), false)
    assert.equal(isRemoteSessionReferenceCandidatesResult({ candidates: [null] }), false)
    assert.equal(isRemoteSessionReferenceCandidatesResult({ candidates: [VALID_CANDIDATE, 'nope'] }), false)
    for (const field of ['sessionId', 'label', 'mention'] as const) {
      assert.equal(isRemoteSessionReferenceCandidatesResult({
        candidates: [{ ...VALID_CANDIDATE, [field]: '' }],
      }), false, `${field} must be non-empty`)
      assert.equal(isRemoteSessionReferenceCandidatesResult({
        candidates: [{ ...VALID_CANDIDATE, [field]: 7 }],
      }), false, `${field} must be a string`)
      const { [field]: _omitted, ...rest } = VALID_CANDIDATE
      assert.equal(isRemoteSessionReferenceCandidatesResult({ candidates: [rest] }), false, `${field} is required`)
    }
    assert.equal(isRemoteSessionReferenceCandidatesResult({
      candidates: [{ ...VALID_CANDIDATE, sameWorkspace: 'true' }],
    }), false)
    assert.equal(isRemoteSessionReferenceCandidatesResult({
      candidates: [{ ...VALID_CANDIDATE, sameWorkspace: undefined }],
    }), false)
    for (const createdAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1700', undefined]) {
      assert.equal(isRemoteSessionReferenceCandidatesResult({
        candidates: [{ ...VALID_CANDIDATE, createdAt }],
      }), false, `createdAt ${String(createdAt)} is not a finite number`)
    }
    assert.equal(isRemoteSessionReferenceCandidatesResult({
      candidates: [{ ...VALID_CANDIDATE, displayTitle: 5 }],
    }), false)
    assert.equal(isRemoteSessionReferenceCandidatesResult({
      candidates: [{ ...VALID_CANDIDATE, cwd: null }],
    }), false)
  })

  it('advertises session.references only when a callable resolver is composed', async () => {
    const cases: ReadonlyArray<[HostOptions, boolean]> = [
      [{}, false],
      [{ resolver: 'method-less' }, false],
      [{ resolver: { remoteExportCandidates: async () => [] } }, true],
    ]
    for (const [options, expected] of cases) {
      const { service } = await serviceFor(options)
      try {
        const capabilities = service.hostInfo('h').capabilities
        assert.equal(capabilities.includes('session.references'), expected, `session.references under ${JSON.stringify(Object.keys(options))}`)
        for (const kept of ['health', 'session.snapshot', 'session.pending', 'file.read'] as const) {
          assert.ok(capabilities.includes(kept), `${kept} must survive a missing resolver`)
        }
      } finally {
        await service.dispose()
      }
    }
  })

  it('forwards a live query to resolver.remoteExportCandidates and trims its answer', async () => {
    const calls: Array<{ agent: unknown; query: string; signal: AbortSignal; aborted: boolean }> = []
    const resolver: ResolverLike = {
      async remoteExportCandidates(agent, query, signal) {
        calls.push({ agent, query, signal, aborted: signal.aborted })
        return [
          VALID_CANDIDATE,
          // Optional fields absent: result keeps only the required fields.
          { ...VALID_CANDIDATE, sessionId: 'session-remote-3', displayTitle: undefined, cwd: undefined },
          // Non-string optional fields are dropped, not kept as raw values.
          { ...VALID_CANDIDATE, sessionId: 'session-remote-4', displayTitle: 123, cwd: { path: '/x' } },
          // Malformed entries are filtered out instead of failing the whole read.
          null,
          'nope',
          { ...VALID_CANDIDATE, sessionId: '' },
          { ...VALID_CANDIDATE, label: '' },
          { ...VALID_CANDIDATE, mention: '' },
          { ...VALID_CANDIDATE, sameWorkspace: 'yes' },
          { ...VALID_CANDIDATE, createdAt: Number.NaN },
          { ...VALID_CANDIDATE, createdAt: '1700000000000' },
          // Unknown extra key is not forwarded on the wire.
          { ...VALID_CANDIDATE, sessionId: 'session-remote-5', extra: 'drop me' },
        ]
      },
    }
    const { service, host: builtHost } = await serviceFor({ resolver })
    const server = await serve(service, builtHost.ctx)
    try {
      const client = new RemoteAgentClient({ baseUrl: server.base, token: service.token })
      const result = await client.sessionReferenceCandidates('session-live', 'des')
      assert.deepEqual(result, {
        candidates: [
          VALID_CANDIDATE,
          {
            sessionId: 'session-remote-3',
            label: VALID_CANDIDATE.label,
            sameWorkspace: true,
            createdAt: VALID_CANDIDATE.createdAt,
            mention: VALID_CANDIDATE.mention,
          },
          {
            sessionId: 'session-remote-4',
            label: VALID_CANDIDATE.label,
            sameWorkspace: true,
            createdAt: VALID_CANDIDATE.createdAt,
            mention: VALID_CANDIDATE.mention,
          },
          {
            sessionId: 'session-remote-5',
            label: VALID_CANDIDATE.label,
            displayTitle: VALID_CANDIDATE.displayTitle,
            cwd: VALID_CANDIDATE.cwd,
            sameWorkspace: true,
            createdAt: VALID_CANDIDATE.createdAt,
            mention: VALID_CANDIDATE.mention,
          },
        ],
      })
      assert.equal(calls.length, 1)
      assert.equal(calls[0]?.agent, LIVE_AGENT, 'the live registry Agent is passed to the resolver')
      assert.equal(calls[0]?.query, 'des')
      assert.ok(calls[0]?.signal instanceof AbortSignal)
      assert.equal(builtHost.resolveAgentCalls.count, 1, 'the native open path resolves the live Agent')
      assert.deepEqual(builtHost.agentGetCalls, [])
    } finally {
      await server.stop()
      await service.dispose()
    }
  })

  it('passes an omitted query as the empty string to the resolver', async () => {
    const queries: string[] = []
    const resolver: ResolverLike = {
      async remoteExportCandidates(_agent, query) {
        queries.push(query)
        return []
      },
    }
    const { service, host: builtHost } = await serviceFor({ resolver })
    const server = await serve(service, builtHost.ctx)
    try {
      const client = new RemoteAgentClient({ baseUrl: server.base, token: service.token })
      assert.deepEqual(await client.sessionReferenceCandidates('session-live'), { candidates: [] })
      const response = await post(server.base, service.token, AGENT_ROUTES.sessionReferenceCandidates, { sessionId: 'session-live' })
      assert.equal(response.status, 200)
      const envelope = await response.json() as { ok: boolean; data: unknown }
      assert.equal(envelope.ok, true)
      assert.deepEqual(envelope.data, { candidates: [] })
      assert.deepEqual(queries, ['', ''])
    } finally {
      await server.stop()
      await service.dispose()
    }
  })

  it('resumes a cold Session through sessionController and answers candidates like the native open Session', async () => {
    let consulted = 0
    const resolver: ResolverLike = {
      async remoteExportCandidates() {
        consulted += 1
        return [VALID_CANDIDATE]
      },
    }
    const { service, host: builtHost } = await serviceFor({ resolver })
    const server = await serve(service, builtHost.ctx)
    try {
      const client = new RemoteAgentClient({ baseUrl: server.base, token: service.token })
      assert.deepEqual(await client.sessionReferenceCandidates('session-cold', 'des'), { candidates: [VALID_CANDIDATE] })
      assert.equal(consulted, 1, 'the resumed Agent answers the query')
      assert.equal(builtHost.resolveAgentCalls.count, 1, 'a cold Session is resumed through the native open path')
      assert.deepEqual(
        await service.sessionReferenceCandidates('session-cold', '', new AbortController().signal),
        { candidates: [VALID_CANDIDATE] },
      )
      assert.equal(consulted, 2)
    } finally {
      await server.stop()
      await service.dispose()
    }
  })

  it('answers empty for an unknown Session without consulting the resolver', async () => {
    let consulted = 0
    const resolver: ResolverLike = {
      async remoteExportCandidates() {
        consulted += 1
        return [VALID_CANDIDATE]
      },
    }
    const { service, host: builtHost } = await serviceFor({ resolver })
    const server = await serve(service, builtHost.ctx)
    try {
      const client = new RemoteAgentClient({ baseUrl: server.base, token: service.token })
      assert.deepEqual(await client.sessionReferenceCandidates('session-unknown', 'des'), { candidates: [] })
      assert.equal(consulted, 0)
      assert.equal(builtHost.resolveAgentCalls.count, 1)
    } finally {
      await server.stop()
      await service.dispose()
    }
  })

  it('answers empty when the profile composes no resolver or one without remoteExportCandidates', async () => {
    for (const resolver of ['absent', 'method-less'] as const) {
      const { service, host: builtHost } = await serviceFor({ resolver })
      try {
        // Even for a live Agent the route answers an empty list rather than failing.
        const result = await service.sessionReferenceCandidates('session-live', '', new AbortController().signal)
        assert.deepEqual(result, { candidates: [] }, `resolver ${resolver}`)
        assert.equal(builtHost.resolveAgentCalls.count, 1)
        assert.deepEqual(builtHost.agentGetCalls, [])
      } finally {
        await service.dispose()
      }
    }
  })

  it('reports a throwing resolver as a named 409 session/references-unavailable failure', async () => {
    const resolver: ResolverLike = {
      async remoteExportCandidates() {
        throw Object.assign(new Error('projection fold failed'), { code: 'SESSION_REFERENCE_READ_FAILED' })
      },
    }
    const { service, host: builtHost } = await serviceFor({ resolver })
    const server = await serve(service, builtHost.ctx)
    try {
      const client = new RemoteAgentClient({ baseUrl: server.base, token: service.token })
      const response = await post(server.base, service.token, AGENT_ROUTES.sessionReferenceCandidates, {
        sessionId: 'session-live',
        query: 'des',
      })
      assert.equal(response.status, 409)
      const body = await response.json() as {
        ok: boolean
        protocolVersion: number
        error: { code: string; message: string; retryable: boolean; details?: Record<string, unknown> }
      }
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'session/references-unavailable')
      assert.equal(body.error.message, 'projection fold failed')
      assert.deepEqual(body.error.details, { sessionId: 'session-live' })
      await assert.rejects(client.sessionReferenceCandidates('session-live', 'des'), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'session/references-unavailable')
        assert.equal(error.httpStatus, 409)
        assert.equal(error.message, 'projection fold failed')
        // The client echoes the wire code beside the remote's details.
        assert.deepEqual(error.details, {
          sessionId: 'session-live',
          remoteCode: 'session/references-unavailable',
        })
        return true
      })
      assert.equal(builtHost.resolveAgentCalls.count, 2)
    } finally {
      await server.stop()
      await service.dispose()
    }
  })

  it('reports a resolver returning a non-array as session/references-unavailable', async () => {
    const resolver: ResolverLike = {
      async remoteExportCandidates() {
        return { not: 'an array' }
      },
    }
    const { service, host: builtHost } = await serviceFor({ resolver })
    const server = await serve(service, builtHost.ctx)
    try {
      const response = await post(server.base, service.token, AGENT_ROUTES.sessionReferenceCandidates, {
        sessionId: 'session-live',
      })
      assert.equal(response.status, 409)
      const body = await response.json() as { error?: { code?: string; details?: Record<string, unknown> } }
      assert.equal(body.error?.code, 'session/references-unavailable')
      assert.deepEqual(body.error?.details, { sessionId: 'session-live' })
    } finally {
      await server.stop()
      await service.dispose()
    }
  })

  it('rejects malformed bodies with request/invalid before consulting the resolver', async () => {
    let consulted = 0
    const resolver: ResolverLike = {
      async remoteExportCandidates() {
        consulted += 1
        return []
      },
    }
    const { service, host: builtHost } = await serviceFor({ resolver })
    const server = await serve(service, builtHost.ctx)
    try {
      const invalidBodies: unknown[] = [
        null,
        [],
        'session-live',
        {},
        { sessionId: '' },
        { sessionId: '   ' },
        { sessionId: 42 },
        { sessionId: 'session-live', query: 42 },
        { sessionId: 'session-live', query: null },
      ]
      for (const bad of invalidBodies) {
        const response = await post(server.base, service.token, AGENT_ROUTES.sessionReferenceCandidates, bad)
        assert.equal(response.status, 400, `body ${JSON.stringify(bad)} must be rejected`)
        const body = await response.json() as { ok: boolean; error?: { code?: string } }
        assert.equal(body.ok, false)
        assert.equal(body.error?.code, 'request/invalid')
      }
      assert.equal(consulted, 0, 'malformed requests never reach the resolver')
      assert.deepEqual(builtHost.agentGetCalls, [])
    } finally {
      await server.stop()
      await service.dispose()
    }
  })

  it('refuses GET on the POST-only route as a wrong method', async () => {
    const { service, host: builtHost } = await serviceFor({ resolver: { remoteExportCandidates: async () => [] } })
    const server = await serve(service, builtHost.ctx)
    try {
      const response = await fetch(`${server.base}${AGENT_ROUTES.sessionReferenceCandidates}`, {
        headers: {
          authorization: `Bearer ${service.token}`,
          'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION),
        },
      })
      assert.equal(response.status, 405)
      const body = await response.json() as { error?: { code?: string } }
      assert.equal(body.error?.code, 'request/invalid')
    } finally {
      await server.stop()
      await service.dispose()
    }
  })
})
