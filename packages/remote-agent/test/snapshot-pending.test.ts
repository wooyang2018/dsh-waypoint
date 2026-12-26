/**
 * Snapshot merges the pending read only when explicitly asked.
 *
 * The pending half is an optional add-on: default snapshots keep their older
 * shape, `includePending=1` requests one round trip carrying both facts, and a
 * failing pending read never takes the snapshot down with it.
 *
 * @module test/snapshot-pending
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { listenReachable } from '../../../scripts/test/listen.ts'

import {
  PROTOCOL_VERSION,
  isRemoteSessionPending,
  isSessionSnapshot,
  type SessionSnapshot,
} from '@dsh-waypoint/protocol'
import { handleAgentRequest } from '../src/http.ts'
import { RemoteAgentService } from '../src/service.ts'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

const queued = (id: string, text: string) => ({
  id,
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text }],
})

/**
 * A live Session plus the minimal Host context the service and routes touch.
 *
 * `resolveAgent` is what the pending read calls, so its counter is the proof
 * that only an opted-in request performs that read.
 */
function host(options: { pendingError?: Error } = {}) {
  const events = [{
    seq: 0,
    type: 'user/message',
    time: Date.parse('2026-12-26T00:00:00.000Z'),
    data: { content: [{ type: 'text', text: 'hello' }] },
  }]
  const session = {
    id: 's1',
    seq: events.length,
    header: { cwd: '/srv/project' },
    snapshotEvents: (from = 0, to = events.length) => events.slice(from, to),
  }
  const inbox = {
    nextTurn: [queued('q-1', 'queued turn')],
    nextStep: [],
  }
  const agent = { id: 's1', session, inbox }
  let resolveCalls = 0
  const debugLogs: string[] = []
  const controller = {
    async resolveAgent() {
      resolveCalls += 1
      if (options.pendingError !== undefined) throw options.pendingError
      return { agent }
    },
  }
  const planMode = { get: () => ({ active: false, pending: true }) }
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
  const ctx = {
    webServer,
    workspaceRegistry: { list: () => [] },
    sessions: { get: (id: string) => id === 's1' ? session : undefined, list: () => [] },
    logger: { info() {}, warn() {}, debug(message: string) { debugLogs.push(message) } },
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
      if (key === 'planMode') return planMode
      if (key === 'sessionController') return controller
      return undefined
    },
  }
  return {
    ctx,
    resolveCalls: () => resolveCalls,
    debugLogs,
  }
}

async function agentFor(h: ReturnType<typeof host>): Promise<RemoteAgentService> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-snapshot-pending-'))
  tempDirs.push(dir)
  return RemoteAgentService.create(h.ctx as never, { stateFile: join(dir, 'agent.json') })
}

async function serve(service: RemoteAgentService, ctx: unknown): Promise<{ stop: () => Promise<void>; base: string }> {
  const server = createServer((req, res) => {
    void handleAgentRequest(ctx as never, service, req, res).catch((error: unknown) => {
      res.statusCode = 500
      res.end(String(error))
    })
  })
  const port = await listenReachable(server)
  return {
    base: `http://127.0.0.1:${String(port)}`,
    stop: async () => { await new Promise<void>((resolve, reject) => {
      server.close(error => { error === undefined ? resolve() : reject(error) })
    }) },
  }
}

function get(base: string, path: string, token: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION),
    },
  })
}

const SESSION_URL = '/dsh-waypoint-agent/api/v1/sessions/s1'

describe('snapshotSession pending merge', () => {
  it('advertises session.snapshot-pending beside session.pending unconditionally', async () => {
    const h = host()
    const service = await agentFor(h)
    const capabilities = service.hostInfo('host-1').capabilities
    assert.ok(capabilities.includes('session.pending'))
    assert.ok(capabilities.includes('session.snapshot-pending'))
  })

  it('leaves the default snapshot without pending and without reading it', async () => {
    const h = host()
    const service = await agentFor(h)
    const server = await serve(service, h.ctx)
    try {
      const response = await get(server.base, SESSION_URL, service.token)
      assert.equal(response.status, 200)
      const body = await response.json() as { data: unknown }
      assert.ok(isSessionSnapshot(body.data), 'the response still passes the snapshot guard')
      const snapshot = body.data as SessionSnapshot & { pending?: unknown }
      assert.equal('pending' in snapshot, false, 'absence means "not requested", not an empty queue')
      assert.equal(snapshot.events.length, 1)
      assert.equal(h.resolveCalls(), 0, 'a default snapshot never resolves the Agent for pending')
    } finally {
      await server.stop()
    }
  })

  it('ignores values other than exactly 1 for includePending', async () => {
    const h = host()
    const service = await agentFor(h)
    const server = await serve(service, h.ctx)
    try {
      for (const value of ['0', 'true', 'yes', '']) {
        const response = await get(server.base, `${SESSION_URL}?includePending=${value}`, service.token)
        assert.equal(response.status, 200)
        const body = await response.json() as { data: unknown }
        assert.equal('pending' in (body.data as Record<string, unknown>), false, `includePending=${value} is not the opt-in`)
      }
      assert.equal(h.resolveCalls(), 0)
    } finally {
      await server.stop()
    }
  })

  it('returns events and pending together for one includePending=1 request', async () => {
    const h = host()
    const service = await agentFor(h)
    const server = await serve(service, h.ctx)
    try {
      const response = await get(server.base, `${SESSION_URL}?includePending=1`, service.token)
      assert.equal(response.status, 200)
      const body = await response.json() as { data: unknown }
      assert.ok(isSessionSnapshot(body.data))
      const snapshot = body.data as SessionSnapshot
      assert.ok(snapshot.pending !== undefined, 'the opted-in response carries pending')
      assert.ok(isRemoteSessionPending(snapshot.pending))
      assert.deepEqual(
        snapshot.pending.queue['next-turn'].map(message => (message as { id?: unknown }).id),
        ['q-1'],
      )
      assert.deepEqual(snapshot.pending.plan, { active: false, pending: true })
      assert.equal(snapshot.events.length, 1)
      assert.equal(h.resolveCalls(), 1, 'one request performed one pending read')
    } finally {
      await server.stop()
    }
  })

  it('still answers 200 with the full snapshot when the pending read throws', async () => {
    const h = host({ pendingError: new Error('inbox exploded') })
    const service = await agentFor(h)
    const server = await serve(service, h.ctx)
    try {
      const response = await get(server.base, `${SESSION_URL}?includePending=1`, service.token)
      assert.equal(response.status, 200)
      const body = await response.json() as { data: unknown }
      assert.ok(isSessionSnapshot(body.data))
      const snapshot = body.data as SessionSnapshot & { pending?: unknown }
      assert.equal('pending' in snapshot, false, 'a failed pending read omits the field')
      assert.equal(snapshot.events.length, 1, 'the snapshot half is intact')
      assert.equal(snapshot.live, true)
      assert.equal(snapshot.cursor, 1)
      assert.equal(h.resolveCalls(), 1)
      assert.ok(h.debugLogs.some(line => line.includes('pending')), 'the failure is logged at debug')
    } finally {
      await server.stop()
    }
  })

  it('takes includePending directly on the service while defaulting it off', async () => {
    const h = host()
    const service = await agentFor(h)
    const plain = await service.snapshotSession('host-1', 's1')
    assert.equal('pending' in plain, false)
    const merged = await service.snapshotSession('host-1', 's1', undefined, undefined, true)
    assert.ok(merged.pending !== undefined)
    assert.equal(merged.pending.queue['next-turn'].length, 1)
  })
})
