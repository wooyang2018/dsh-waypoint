/**
 * rc.1 workspace environment routes on the remote agent.
 *
 * The environment routes live under `/workspaces/:id/environment` and
 * `/workspace-resources/check`; this file drives a real RemoteAgentService and
 * HTTP dispatcher against a stubbed workspaceRegistry whose environment store
 * follows the rc.1 public contract (`require`, `setResources`, `unavailable`).
 * Whether the real DSH store's path checks behave exactly like this stub is the
 * real-host question the suite cannot answer; it pins the service's own mapping,
 * error codes and body framing.
 *
 * @module test/workspace-environment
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
  RemoteProtocolError,
  workspaceEnvironmentPath,
  workspaceResourcesCheckPath,
} from '@dsh-waypoint/protocol'
import { handleAgentRequest } from '../src/http.ts'
import { RemoteAgentService } from '../src/service.ts'

const tempDirs: string[] = []
after(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

/** A 400-style refusal from the environment store, in its rc.1 class shape. */
function invalidError(message: string): Error {
  const error = new Error(message)
  error.name = 'EnvironmentResourcesInvalidError'
  Object.defineProperty(error, 'code', { value: 'ENVIRONMENT_RESOURCES_INVALID', configurable: true })
  return error
}

function unknownEnvironment(environmentId: string): Error {
  const error = new Error(`no environment has the id '${environmentId}'`)
  error.name = 'EnvironmentUnknownError'
  Object.defineProperty(error, 'environmentId', { value: environmentId, configurable: true })
  Object.defineProperty(error, 'code', { value: 'ENVIRONMENT_UNKNOWN', configurable: true })
  return error
}

function host(options: { withEnvironment?: boolean; failSet?: 'invalid' | 'unknown' } = {}) {
  const environment = {
    id: 'env-1',
    resources: [{ kind: 'dir' as const, path: '/srv/project' }],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const updates: Array<{ id: string; resources: readonly { kind: string; path: string }[] }> = []
  const envStore = {
    get: (id: string) => (id === environment.id ? environment : undefined),
    require: (id: string) => {
      if (id !== environment.id) throw unknownEnvironment(id)
      return environment
    },
    mainDirectory: () => '/srv/project',
    async setResources(id: string, resources: readonly { kind: 'dir'; path: string }[]) {
      updates.push({ id, resources })
      if (options.failSet === 'invalid') throw invalidError("environment directory '/tmp/missing' does not resolve to a directory")
      if (options.failSet === 'unknown') throw unknownEnvironment(id)
      environment.resources = [...resources]
      environment.updatedAt = '2026-01-02T00:00:00.000Z'
      return environment
    },
    async unavailable(resources: readonly { kind: 'dir'; path: string }[]) {
      return resources.filter(resource => resource.path.includes('missing'))
    },
  }
  const workspace = {
    id: 'workspace-0',
    defaultEnvironmentId: environment.id,
    title: 'project',
    sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const ctx = {
    webServer: { port: 0, getOrigin: () => 'http://127.0.0.1:0' },
    workspaceRegistry: {
      list: () => [workspace],
      get: (id: string) => (id === workspace.id ? workspace : undefined),
      environments: options.withEnvironment === false ? undefined : envStore,
      async setTitle() {},
    },
    sessions: { get: () => undefined, list: () => [] },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on() { return () => {} },
    off() {},
    get(key: string) {
      const services = ctx as unknown as Record<string, unknown>
      return key === 'webServer' || key === 'workspaceRegistry' || key === 'sessions' || key === 'sessionPersistence'
        ? services[key]
        : undefined
    },
  }
  return { ctx, envStore, environment, workspace, updates }
}

async function agentFor(h: ReturnType<typeof host>): Promise<RemoteAgentService> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-env-'))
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

async function request(base: string, path: string, method: 'GET' | 'POST', body: unknown, token: string): Promise<Response> {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'x-dsh-waypoint-protocol': String(PROTOCOL_VERSION),
    },
    ...method === 'POST' ? { body: JSON.stringify(body) } : {},
  })
}

describe('remote workspace environment routes', () => {
  it('advertises workspace.environment', async () => {
    const h = host()
    const agent = await agentFor(h)
    try {
      assert.ok(agent.hostInfo('h1').capabilities.includes('workspace.environment'))
    } finally { await agent.dispose() }
  })

  it('reads the title and default environment from the registry', async () => {
    const h = host()
    const agent = await agentFor(h)
    try {
      const read = agent.workspaceEnvironment(h.workspace.id)
      assert.deepEqual(read, {
        workspaceId: h.workspace.id,
        title: 'project',
        environment: {
          environmentId: 'env-1',
          resources: [{ kind: 'dir', path: '/srv/project' }],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      })
      assert.throws(() => agent.workspaceEnvironment('unknown'), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'workspace/not-found')
        return true
      })
    } finally { await agent.dispose() }
  })

  it('routes GET /workspaces/:id/environment to the service', async () => {
    const h = host()
    const agent = await agentFor(h)
    const served = await serve(agent, h.ctx)
    try {
      const res = await request(served.base, workspaceEnvironmentPath(h.workspace.id), 'GET', undefined, agent.token)
      assert.equal(res.status, 200)
      const body = await res.json() as { ok: true; data: { workspaceId: string; title: string } }
      assert.equal(body.data.workspaceId, h.workspace.id)
      assert.equal(body.data.title, 'project')
    } finally { await served.stop(); await agent.dispose() }
  })

  it('writes the default environment through setResources and answers the stored value', async () => {
    const h = host()
    const agent = await agentFor(h)
    try {
      const answer = await agent.updateWorkspaceEnvironment(h.workspace.id, {
        resources: [{ kind: 'dir', path: '/srv/project' }, { kind: 'dir', path: '/srv/docs' }],
      })
      assert.deepEqual(h.updates, [{ id: 'env-1', resources: [{ kind: 'dir', path: '/srv/project' }, { kind: 'dir', path: '/srv/docs' }] }])
      assert.deepEqual(answer.environment.resources.map(resource => resource.path), ['/srv/project', '/srv/docs'])
      assert.equal(answer.environment.updatedAt, '2026-01-02T00:00:00.000Z')
    } finally { await agent.dispose() }
  })

  it('maps an invalid list to workspace/environment-resources-invalid keeping the sent resources', async () => {
    const h = host({ failSet: 'invalid' })
    const agent = await agentFor(h)
    try {
      await assert.rejects(agent.updateWorkspaceEnvironment(h.workspace.id, {
        resources: [{ kind: 'dir', path: '/srv/project' }, { kind: 'dir', path: '/tmp/missing' }],
      }), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'workspace/environment-resources-invalid')
        assert.match(error.message, /does not resolve to a directory/)
        return true
      })
    } finally { await agent.dispose() }
  })

  it('maps an unknown environment to workspace/environment-not-found', async () => {
    const h = host({ failSet: 'unknown' })
    const agent = await agentFor(h)
    try {
      await assert.rejects(agent.updateWorkspaceEnvironment(h.workspace.id, {
        resources: [{ kind: 'dir', path: '/srv/project' }],
      }), (error: unknown) => {
        assert.ok(error instanceof RemoteProtocolError)
        assert.equal(error.code, 'workspace/environment-not-found')
        return true
      })
    } finally { await agent.dispose() }
  })

  it('reports unavailable draft directories in order through the check route', async () => {
    const h = host()
    const agent = await agentFor(h)
    const served = await serve(agent, h.ctx)
    try {
      const res = await request(served.base, workspaceResourcesCheckPath(), 'POST', {
        resources: [
          { kind: 'dir', path: '/srv/project' },
          { kind: 'dir', path: '/srv/missing' },
          { kind: 'dir', path: '/srv/missing-2' },
        ],
      }, agent.token)
      assert.equal(res.status, 200)
      const body = await res.json() as { ok: true; data: { unavailable: Array<{ path: string }> } }
      assert.deepEqual(body.data.unavailable.map(resource => resource.path), ['/srv/missing', '/srv/missing-2'])
    } finally { await served.stop(); await agent.dispose() }
  })

  it('rejects a malformed body and unsupported kind before reaching the store', async () => {
    const h = host()
    const agent = await agentFor(h)
    const served = await serve(agent, h.ctx)
    try {
      for (const body of [{ resources: 'x' }, { resources: [{ kind: 'file', path: '/x' }] }, { resources: [{ kind: 'dir', path: '' }] }]) {
        const res = await request(served.base, workspaceEnvironmentPath(h.workspace.id), 'POST', body, agent.token)
        const parsed = await res.json() as { ok: false; error: { code: string } }
        assert.equal(parsed.error.code, 'request/invalid')
      }
      assert.deepEqual(h.updates, [], 'no write reached the store')
    } finally { await served.stop(); await agent.dispose() }
  })

  it('returns workspace/not-found for an unknown workspace id without touching the store', async () => {
    const h = host()
    const agent = await agentFor(h)
    const served = await serve(agent, h.ctx)
    try {
      const res = await request(served.base, workspaceEnvironmentPath('nope'), 'POST', {
        resources: [{ kind: 'dir', path: '/srv/project' }],
      }, agent.token)
      const parsed = await res.json() as { ok: false; error: { code: string } }
      assert.equal(parsed.error.code, 'workspace/not-found')
      assert.deepEqual(h.updates, [])
    } finally { await served.stop(); await agent.dispose() }
  })
})
