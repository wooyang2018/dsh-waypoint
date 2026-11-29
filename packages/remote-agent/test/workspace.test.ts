/**
 * Remote workspace projections and the two registration mutations.
 *
 * A workspace title and a registration both live in this host's registry, so the
 * Settings page reads them from here and writes them here. Two facts are easy to
 * get wrong and are pinned below: the archived sessions keep their slot in the
 * registry, so they have to be subtracted from `sessionIds` *and* reported as a
 * count (otherwise a client cannot tell "one session" from "one visible, two
 * archived"), and removing a registration must leave the directory and every
 * session log untouched.
 *
 * @module test/workspace
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import {
  PROTOCOL_VERSION,
  workspaceDeletePath,
  workspaceRenamePath,
  workspaceSessionsPath,
} from '@dsh-waypoint/protocol'
import { handleAgentRequest } from '../src/http.ts'
import { RemoteAgentService } from '../src/service.ts'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

interface FakeWorkspace {
  id: string
  path: string
  title: string
  sessionIds: string[]
  readonly createdAt: string
  readonly updatedAt: string
  setTitle(title: string): Promise<void>
}

/**
 * The minimum host these routes touch.
 *
 * `workspaceRegistry` is the real contract's shape rather than a mock of this
 * service: `list`/`get`/`delete` and the archive set are exactly what the agent
 * calls, so a drift in what it expects fails here.
 * @param options - sessions and archive set the host reports.
 */
function host(options: {
  workspaces: ReadonlyArray<{ path: string; title: string; sessionIds: readonly string[] }>
  archived?: readonly string[]
  headers?: ReadonlyArray<{ id: string; cwd: string; createdAt: number }>
}) {
  const rows = new Map<string, FakeWorkspace>()
  for (const [index, row] of options.workspaces.entries()) {
    const id = `workspace-${String(index)}`
    rows.set(id, {
      id,
      path: row.path,
      title: row.title,
      sessionIds: [...row.sessionIds],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      async setTitle(title: string) { this.title = title },
    })
  }
  const archivedSessionIds = [...options.archived ?? []]
  const headers = options.headers ?? []
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
  const ctx = {
    webServer,
    workspaceRegistry: {
      list: () => [...rows.values()],
      get: (id: string) => rows.get(id),
      delete: async (id: string) => rows.delete(id),
      archivedSessionIds,
      async archiveSession() {},
      async unarchiveSession() {},
    },
    sessions: { get: () => undefined, list: () => [] },
    sessionPersistence: {
      async list() {
        return headers.map(header => ({ header, eventCount: 1 }))
      },
    },
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on() { return () => {} },
    off() {},
    get(key: string) {
      const services = ctx as unknown as Record<string, unknown>
      if (key === 'webServer' || key === 'workspaceRegistry') return services[key]
      if (key === 'sessions' || key === 'sessionPersistence') return services[key]
      return undefined
    },
  }
  return { ctx, rows, archivedSessionIds }
}

async function agentFor(h: ReturnType<typeof host>): Promise<RemoteAgentService> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-workspace-'))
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
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as AddressInfo).port
  return {
    base: `http://127.0.0.1:${String(port)}`,
    stop: async () => { await new Promise<void>((resolve, reject) => {
      server.close(error => { error === undefined ? resolve() : reject(error) })
    }) },
  }
}

/** POST one route, with the protocol and bearer headers the client always sends. */
async function post(base: string, path: string, body: unknown, token: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION),
    },
    body: JSON.stringify(body),
  })
}

describe('workspace projection', () => {
  it('reports archived sessions as a count instead of dropping them silently', async () => {
    const h = host({
      workspaces: [
        { path: '/srv/project', title: 'project', sessionIds: ['s1', 's2', 's3'] },
        { path: '/srv/other', title: 'other', sessionIds: ['s4'] },
      ],
      archived: ['s2', 's3'],
    })
    const service = await agentFor(h)
    const [project, other] = service.listWorkspaces().workspaces
    // The grouping surface sees only the unarchived account...
    assert.deepEqual(project?.sessionIds, ['s1'])
    // ...and the difference travels beside it, because "1 session" and "1 visible
    // out of 3, two archived" are different answers to the same question.
    assert.equal(project?.archivedSessionCount, 2)
    assert.equal(other?.archivedSessionCount, 0)
    assert.deepEqual(other?.sessionIds, ['s4'])
  })

  it('keeps the archive set beside the session list and out of it', async () => {
    const h = host({
      workspaces: [{ path: '/srv/project', title: 'project', sessionIds: ['s1', 's2'] }],
      archived: ['s2'],
      headers: [
        { id: 's1', cwd: '/srv/project', createdAt: Date.parse('2026-01-01T00:00:00.000Z') },
        { id: 's2', cwd: '/srv/project', createdAt: Date.parse('2026-01-01T00:01:00.000Z') },
      ],
    })
    const service = await agentFor(h)
    const result = await service.listSessions()
    assert.deepEqual(result.sessions.map(summary => summary.sessionId), ['s1'])
    // The ids travel so a mirror already holding s2 can learn it is archived
    // rather than gone; the grouping list itself still leaves it out.
    assert.deepEqual(result.archivedSessionIds, ['s2'])
  })
})

describe('workspace rename', () => {
  it('writes the title on the registry that owns it and echoes the accepted one', async () => {
    const h = host({ workspaces: [{ path: '/srv/project', title: 'project', sessionIds: [] }] })
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await post(base, workspaceRenamePath('workspace-0'), { title: '  renamed  ' }, service.token)
      assert.equal(response.status, 200)
      const body = await response.json() as { data: { workspaceId: string; title: string } }
      assert.deepEqual(body.data, { workspaceId: 'workspace-0', title: 'renamed' })
      assert.equal(h.rows.get('workspace-0')?.title, 'renamed')
    } finally { await stop() }
  })

  it('refuses an unknown id, a blank title, and an over-long title', async () => {
    const h = host({ workspaces: [{ path: '/srv/project', title: 'project', sessionIds: [] }] })
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const missing = await post(base, workspaceRenamePath('nope'), { title: 'renamed' }, service.token)
      assert.equal(missing.status, 404)
      const missingBody = await missing.json() as { error: { code: string } }
      assert.equal(missingBody.error.code, 'workspace/not-found')

      const blank = await post(base, workspaceRenamePath('workspace-0'), { title: '   ' }, service.token)
      assert.equal(blank.status, 400)
      assert.equal(((await blank.json()) as { error: { code: string } }).error.code, 'request/invalid')

      const long = await post(base, workspaceRenamePath('workspace-0'), { title: 'x'.repeat(201) }, service.token)
      assert.equal(long.status, 400)
      assert.equal(((await long.json()) as { error: { code: string } }).error.code, 'request/invalid')
      // Nothing was written by either rejection.
      assert.equal(h.rows.get('workspace-0')?.title, 'project')
    } finally { await stop() }
  })

  it('answers 405 for a GET on the rename route', async () => {
    const h = host({ workspaces: [{ path: '/srv/project', title: 'project', sessionIds: [] }] })
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const response = await fetch(`${base}${workspaceRenamePath('workspace-0')}`, {
        headers: { authorization: `Bearer ${service.token}`, 'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION) },
      })
      assert.equal(response.status, 405)
    } finally { await stop() }
  })
})

describe('workspace delete', () => {
  it('removes only the registration and is idempotent', async () => {
    const h = host({
      workspaces: [{ path: '/srv/project', title: 'project', sessionIds: ['s1'] }],
      headers: [{ id: 's1', cwd: '/srv/project', createdAt: Date.parse('2026-01-01T00:00:00.000Z') }],
    })
    const service = await agentFor(h)
    const { base, stop } = await serve(service, h.ctx)
    try {
      const first = await post(base, workspaceDeletePath('workspace-0'), {}, service.token)
      assert.equal(first.status, 200)
      assert.deepEqual((await first.json() as { data: unknown }).data, { deleted: true })
      assert.equal(h.rows.size, 0)
      // The session log survives the registration: the host still lists it, now
      // unattributed, which is DSH's own "remove from the workspace list".
      const after = await service.listSessions()
      assert.deepEqual(after.sessions.map(summary => summary.sessionId), ['s1'])
      assert.equal(after.sessions[0]?.workspaceId, null)

      const again = await post(base, workspaceDeletePath('workspace-0'), {}, service.token)
      assert.equal(again.status, 200)
      assert.deepEqual((await again.json() as { data: unknown }).data, { deleted: false })
    } finally { await stop() }
  })

  it('keeps the session-scoped listing route intact next to the new routes', () => {
    // The three paths share a prefix; a matcher that changed shape would answer a
    // rename with a session list, so the existing route is pinned here too.
    assert.equal(workspaceSessionsPath('workspace-0').endsWith('/workspace-0/sessions'), true)
  })
})

describe('workspace capabilities', () => {
  it('advertises both registration mutations and the archive list', async () => {
    const h = host({ workspaces: [] })
    const service = await agentFor(h)
    const capabilities = service.hostInfo('h').capabilities
    assert.ok(capabilities.includes('workspace.rename'))
    assert.ok(capabilities.includes('workspace.delete'))
    assert.ok(capabilities.includes('session.archive-list'))
  })
})
