import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { listenReachable } from '../../../scripts/test/listen.ts'

import {
  PROTOCOL_VERSION,
  RemoteAgentClient,
  RemoteProtocolError,
  isWorkspaceSessionsResult,
  isListSessionsResult,
  isRemoteWorkspace,
  matchAgentRoute,
  isRemoteEnvironment,
  isRemoteWorkspaceEnvironment,
  isRemoteEnvironmentCheckResult,
  workspaceEnvironmentPath,
  workspaceResourcesCheckPath,
  workspaceDeletePath,
  workspaceRenamePath,
  workspaceSessionsPath,
} from '../src/index.ts'
import type { AgentCapability } from '../src/index.ts'

/**
 * The workspace registrations this plugin may rename or remove on the host.
 *
 * A workspace title and a workspace registration both live in the remote
 * registry: the Settings page lists that record and the local sidebar row is
 * named after it. A local-only write would be reverted by the next catalog read,
 * so both mutations travel — and these cases pin the wire shape, the optional
 * fields an older agent omits, and the guards that keep a malformed id or count
 * off the wire.
 */
describe('workspace rename and delete routes', () => {
  it('routes each workspace action to its own kind, not to the sessions list', () => {
    assert.deepEqual(matchAgentRoute(workspaceRenamePath('w1')), { kind: 'workspace-rename', workspaceId: 'w1' })
    assert.deepEqual(matchAgentRoute(workspaceDeletePath('w1')), { kind: 'workspace-delete', workspaceId: 'w1' })
    // The per-workspace session list shares the prefix, so a matcher that was too
    // eager would read a rename as a listing and answer with a snapshot.
    assert.deepEqual(matchAgentRoute(workspaceSessionsPath('w1')), { kind: 'workspace-sessions', workspaceId: 'w1' })
  })

  it('decodes an encoded id and refuses a malformed segment', () => {
    assert.deepEqual(
      matchAgentRoute(workspaceRenamePath('workspace/with-slash')),
      { kind: 'workspace-rename', workspaceId: 'workspace/with-slash' },
    )
    // `segment` rejects a control character after decoding: it is never part of a
    // registry id, and `%00` would otherwise reach a handler and land in a log.
    assert.equal(matchAgentRoute(workspaceDeletePath('w\u0000')), undefined)
    assert.equal(matchAgentRoute('/dsh-waypoint-agent/api/v1/workspaces/w1'), undefined)
    assert.equal(matchAgentRoute('/dsh-waypoint-agent/api/v1/workspaces/w1/rename/extra'), undefined)
  })

  it('names the capabilities a client requires before offering either action', () => {
    // Wire *types*, so there is no runtime list here; the agent's own
    // advertisement is pinned in `packages/remote-agent/test`. What this protects
    // is the spelling: a client asking for a different string silently treats
    // every host as too old.
    const rename: AgentCapability = 'workspace.rename'
    const remove: AgentCapability = 'workspace.delete'
    assert.equal(rename, 'workspace.rename')
    assert.equal(remove, 'workspace.delete')
  })
})

describe('workspace sessions route and result shape', () => {
  it('routes the all-sessions subresource without being swallowed by the active listing', () => {
    assert.deepEqual(matchAgentRoute('/dsh-waypoint-agent/api/v1/workspaces/w1/sessions/all'), {
      kind: 'workspace-sessions-all', workspaceId: 'w1',
    })
    assert.deepEqual(matchAgentRoute('/dsh-waypoint-agent/api/v1/workspaces/w1/sessions'), {
      kind: 'workspace-sessions', workspaceId: 'w1',
    })
    assert.equal(matchAgentRoute('/dsh-waypoint-agent/api/v1/workspaces/w1/sessions/other'), undefined)
    assert.equal(matchAgentRoute('/dsh-waypoint-agent/api/v1/workspaces/w1/sessions/all/extra'), undefined)
  })

  it('accepts active and archived sessions with optional metadata, and requires the archived flag', () => {
    const result = {
      workspaceId: 'w1',
      path: '/srv/project',
      title: 'project',
      sessions: [
        { sessionId: 's1', title: 'Latest title', createdAt: '2026-01-01T00:00:00.000Z', cwd: '/srv/project', archived: false },
        { sessionId: 's2', cwd: null, archived: true },
      ],
    }
    assert.equal(isWorkspaceSessionsResult(result), true)
    assert.equal(isWorkspaceSessionsResult({
      ...result,
      sessions: [{ sessionId: 's1', cwd: null, archived: false, title: 3 }],
    }), false)
    assert.equal(isWorkspaceSessionsResult({
      ...result,
      sessions: [{ sessionId: 's1', cwd: null }],
    }), false)
  })
})

describe('archived counts on the workspace projection', () => {
  const base = {
    workspaceId: 'w1',
    path: '/srv/project',
    title: 'project',
    sessionIds: ['s1'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }

  it('accepts the count an agent reports, including a reported zero', () => {
    assert.equal(isRemoteWorkspace({ ...base, archivedSessionCount: 0 }), true)
    assert.equal(isRemoteWorkspace({ ...base, archivedSessionCount: 3 }), true)
  })

  it('refuses a workspace that does not report its archive count', () => {
    assert.equal(isRemoteWorkspace(base), false)
  })

  it('rejects a count that cannot describe sessions', () => {
    assert.equal(isRemoteWorkspace({ ...base, archivedSessionCount: -1 }), false)
    assert.equal(isRemoteWorkspace({ ...base, archivedSessionCount: 1.5 }), false)
    assert.equal(isRemoteWorkspace({ ...base, archivedSessionCount: '2' }), false)
  })

  it('requires the archive set on a session list', () => {
    const sessions = { sessions: [], archivedSessionIds: [] as unknown[] }
    assert.equal(isListSessionsResult(sessions), true)
    assert.equal(isListSessionsResult({ ...sessions, archivedSessionIds: ['s1'] }), true)
    assert.equal(isListSessionsResult({ sessions: [] }), false)
    assert.equal(isListSessionsResult({ ...sessions, archivedSessionIds: [1] }), false)
  })
})

describe('RemoteAgentClient workspace writes', () => {
  let server: Server
  let baseUrl: string
  const token = 'workspace-token'
  /** What the fake agent received, in order. */
  const received: Array<{ path: string; method: string; body: unknown }> = []
  /** When true the next write answers as an agent that predates both routes. */
  let unsupported = false

  before(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const send = (status: number, body: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        received.push({
          path: url.pathname,
          method: req.method ?? 'GET',
          body: chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString('utf8')),
        })
        if (unsupported) {
          send(404, {
            ok: false,
            protocolVersion: PROTOCOL_VERSION,
            serverTime: new Date().toISOString(),
            error: { code: 'route/not-found', message: 'not found', retryable: false },
          })
          return
        }
        const data = url.pathname === workspaceRenamePath('w1')
          ? { workspaceId: 'w1', title: 'renamed' }
          // An id the registry no longer holds answers idempotently; the caller
          // treats it as the state it asked for, not as a miss.
          : { deleted: false }
        send(200, {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          serverTime: new Date().toISOString(),
          data,
        })
      })
    })
    await listenReachable(server)
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('posts the title and reports the one the host accepted', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const result = await client.renameWorkspace('w1', { title: '  Renamed  ' })
    assert.equal(received.at(-1)?.path, workspaceRenamePath('w1'))
    assert.equal(received.at(-1)?.method, 'POST')
    // The raw text travels; normalization belongs to the registry that stores it.
    assert.deepEqual(received.at(-1)?.body, { title: '  Renamed  ' })
    assert.deepEqual(result, { workspaceId: 'w1', title: 'renamed' })
  })

  it('posts an empty body and reports an idempotent delete', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const result = await client.deleteWorkspace('w1')
    assert.equal(received.at(-1)?.path, workspaceDeletePath('w1'))
    assert.equal(received.at(-1)?.method, 'POST')
    assert.deepEqual(received.at(-1)?.body, {})
    assert.deepEqual(result, { deleted: false })
  })

  it('surfaces the code an agent without the routes answers', async () => {
    unsupported = true
    try {
      const client = new RemoteAgentClient({ baseUrl, token })
      await assert.rejects(client.renameWorkspace('w1', { title: 'Renamed' }), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'route/not-found')
        return true
      })
      await assert.rejects(client.deleteWorkspace('w1'), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'route/not-found')
        return true
      })
    } finally {
      unsupported = false
    }
  })
})

describe('rc.1 workspace environment routes', () => {
  it('routes the environment read/write path and the draft check', () => {
    assert.deepEqual(matchAgentRoute(workspaceEnvironmentPath('w1')), {
      kind: 'workspace-environment', workspaceId: 'w1',
    })
    assert.deepEqual(matchAgentRoute(workspaceResourcesCheckPath()), { kind: 'workspace-resources-check' })
    assert.equal(matchAgentRoute('/dsh-waypoint-agent/api/v1/workspaces/w1/environment/extra'), undefined)
    assert.equal(matchAgentRoute('/dsh-waypoint-agent/api/v1/workspaces/w1/environmental'), undefined)
  })

  it('validates the environment read answer, including the closed resource kind', () => {
    const environment = {
      environmentId: 'env-1',
      resources: [{ kind: 'dir', path: '/srv/project' }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    assert.equal(isRemoteEnvironment(environment), true)
    assert.equal(isRemoteWorkspaceEnvironment({ workspaceId: 'w1', title: 'project', environment }), true)
    assert.equal(isRemoteEnvironment({
      ...environment,
      resources: [{ kind: 'file', path: '/srv/project' }],
    }), false)
    assert.equal(isRemoteEnvironment(environment), true)
    assert.equal(isRemoteWorkspaceEnvironment({ workspaceId: 'w1', title: 'project' }), false)
  })

  it('accepts an availability answer with zero or more unavailable directories', () => {
    assert.equal(isRemoteEnvironmentCheckResult({ unavailable: [] }), true)
    assert.equal(isRemoteEnvironmentCheckResult({
      unavailable: [{ kind: 'dir', path: '/srv/missing' }],
    }), true)
    assert.equal(isRemoteEnvironmentCheckResult({ unavailable: [{ kind: 'dir', path: 'not absolute' }] }), true)
    assert.equal(isRemoteEnvironmentCheckResult({ unavailable: 'none' }), false)
    assert.equal(isRemoteEnvironmentCheckResult({}), false)
  })
})
