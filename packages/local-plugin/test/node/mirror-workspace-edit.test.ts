/**
 * The mirror-workspace “Edit workspace” Host API, end to end below the browser.
 *
 * The four routes take the local mirrored workspace id, resolve it to the owning
 * host and remote workspace id, and forward to `RemoteHostsService`: they never
 * write the local environment row, whose `setResources` would `stat` remote paths
 * on this machine. These cases drive the real `registerHostApi` against a
 * `removalFixture` mirror and a stub service, asserting the resolved ids, the
 * ordering, the error mapping and the refusal for an inactive mirror.
 *
 * @module test/mirror-workspace-edit
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { RemoteWorkspaceEnvironment, RemoteEnvironmentValue } from '@dsh-waypoint/protocol'
import { registerHostApi } from '../../src/host-api/handler.ts'
import { LocalError } from '../../src/errors.ts'
import type { RemoteHostsService } from '../../src/service.ts'
import { removalFixture } from '../support/workspace-removal-fixture.ts'

const ENVIRONMENT = {
  environmentId: 'env-1',
  resources: [{ kind: 'dir' as const, path: '/srv/w1' }],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

async function mounted(stub: Partial<Record<keyof RemoteHostsService, unknown>>) {
  const f = await removalFixture()
  f.hostB.phase = 'disconnected'
  let fetchRoute!: (request: Request) => Promise<Response>
  f.ctx.provide('connection', {
    fetch: {
      register: (route: { fetch: (request: Request) => Promise<Response> }) => {
        fetchRoute = route.fetch
        return async () => {}
      },
    },
  } as never)
  const dispose = registerHostApi(f.ctx, stub as unknown as RemoteHostsService, f.service)
  await f.service.start()
  const localId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)
  assert.ok(localId !== undefined)
  const call = async (endpoint: string, payload: unknown) => {
    const response = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return await response.json() as {
      ok: boolean
      value?: unknown
      error?: { code: string; message: string; details?: Record<string, unknown> }
    }
  }
  return { ...f, localId, call, dispose }
}

describe('mirror workspace edit Host API', () => {
  it('reads the live title and environment from the host that owns the mirror', async () => {
    const reads: Array<{ hostId: string; workspaceId: string }> = []
    const h = await mounted({
      async workspaceEnvironment(hostId: string, workspaceId: string): Promise<RemoteWorkspaceEnvironment> {
        reads.push({ hostId, workspaceId })
        return { workspaceId, title: 'remote project', environment: ENVIRONMENT }
      },
    })
    try {
      const body = await h.call('host/mirror/workspace/environment', { localWorkspaceId: h.localId })
      assert.equal(body.ok, true)
      assert.deepEqual(body.value, { title: 'remote project', environment: ENVIRONMENT })
      assert.deepEqual(reads, [{ hostId: h.host.id, workspaceId: h.workspace.workspaceId }])
      // The local environment row keeps its own anchor: nothing remote is written.
      assert.equal(h.registry.get(h.localId)?.path, h.rows.get(h.localId)?.path)
    } finally { h.dispose(); await h.close() }
  })

  it('forwards a folder update with the remote workspace id and returns the stored environment', async () => {
    const updates: Array<{ hostId: string; workspaceId: string; resources: readonly unknown[] }> = []
    const next = { ...ENVIRONMENT, resources: [{ kind: 'dir' as const, path: '/srv/w1' }, { kind: 'dir' as const, path: '/srv/docs' }] }
    const h = await mounted({
      async updateWorkspaceEnvironment(hostId: string, workspaceId: string, request: { resources: readonly unknown[] }): Promise<RemoteEnvironmentValue> {
        updates.push({ hostId, workspaceId, resources: request.resources })
        return { environment: next }
      },
    })
    try {
      const body = await h.call('host/mirror/workspace/environment/update', {
        localWorkspaceId: h.localId,
        resources: [{ kind: 'dir', path: '/srv/w1' }, { kind: 'dir', path: '/srv/docs' }],
      })
      assert.equal(body.ok, true)
      assert.deepEqual(body.value, { environment: next })
      assert.deepEqual(updates, [{
        hostId: h.host.id,
        workspaceId: h.workspace.workspaceId,
        resources: [{ kind: 'dir', path: '/srv/w1' }, { kind: 'dir', path: '/srv/docs' }],
      }])
    } finally { h.dispose(); await h.close() }
  })

  it('checks a draft list on the host, not against this machine', async () => {
    const checked: Array<{ hostId: string; resources: readonly unknown[] }> = []
    const h = await mounted({
      async checkWorkspaceResources(hostId: string, request: { resources: readonly unknown[] }) {
        checked.push({ hostId, resources: request.resources })
        return { unavailable: [{ kind: 'dir' as const, path: '/srv/missing' }] }
      },
    })
    try {
      const body = await h.call('host/mirror/workspace/environment/check', {
        localWorkspaceId: h.localId,
        resources: [{ kind: 'dir', path: '/srv/missing' }],
      })
      assert.equal(body.ok, true)
      assert.deepEqual(body.value, { unavailable: [{ kind: 'dir', path: '/srv/missing' }] })
      assert.deepEqual(checked, [{ hostId: h.host.id, resources: [{ kind: 'dir', path: '/srv/missing' }] }])
    } finally { h.dispose(); await h.close() }
  })

  it('renames on the host and then updates the local mirror title', async () => {
    const renamed: Array<{ hostId: string; workspaceId: string; title: string }> = []
    const h = await mounted({
      async renameWorkspace(hostId: string, workspaceId: string, title: string) {
        renamed.push({ hostId, workspaceId, title })
        return { workspaceId, title }
      },
    })
    try {
      const body = await h.call('host/mirror/workspace/rename', { localWorkspaceId: h.localId, title: 'New name' })
      assert.equal(body.ok, true)
      assert.deepEqual(renamed, [{ hostId: h.host.id, workspaceId: h.workspace.workspaceId, title: 'New name' }])
      assert.equal(h.rows.get(h.localId)?.title, `${h.host.label} · New name`)
    } finally { h.dispose(); await h.close() }
  })

  it('refuses every route for a workspace that is not an active mirror, without touching the service', async () => {
    const touched: string[] = []
    const h = await mounted({
      async workspaceEnvironment(hostId: string, workspaceId: string): Promise<RemoteWorkspaceEnvironment> {
        touched.push(`read:${hostId}:${workspaceId}`)
        return { workspaceId, title: 't', environment: ENVIRONMENT }
      },
      async updateWorkspaceEnvironment(): Promise<RemoteEnvironmentValue> {
        touched.push('update')
        return { environment: ENVIRONMENT }
      },
      async checkWorkspaceResources() {
        touched.push('check')
        return { unavailable: [] }
      },
      async renameWorkspace() {
        touched.push('rename')
        return { workspaceId: 'x', title: 'y' }
      },
    })
    try {
      const unknown = await h.call('host/mirror/workspace/environment', { localWorkspaceId: 'not-a-mirror' })
      assert.equal(unknown.ok, false)
      assert.equal(unknown.error?.code, 'request/invalid')
      const update = await h.call('host/mirror/workspace/environment/update', {
        localWorkspaceId: 'not-a-mirror',
        resources: [{ kind: 'dir', path: '/srv/x' }],
      })
      assert.equal(update.ok, false)
      assert.equal(update.error?.code, 'request/invalid')
      const check = await h.call('host/mirror/workspace/environment/check', {
        localWorkspaceId: 'not-a-mirror',
        resources: [{ kind: 'dir', path: '/srv/x' }],
      })
      assert.equal(check.ok, false)
      const rename = await h.call('host/mirror/workspace/rename', { localWorkspaceId: 'not-a-mirror', title: 't' })
      assert.equal(rename.ok, false)
      assert.deepEqual(touched, [], 'nothing reached the remote service')
    } finally { h.dispose(); await h.close() }
  })

  it('surfaces the host error code through the API envelope, keeping the remote code', async () => {
    const h = await mounted({
      async updateWorkspaceEnvironment() {
        throw new LocalError('agent/error', 'remote agent: environment directory does not resolve', {
          details: {
            remoteCode: 'workspace/environment-resources-invalid',
            resources: [{ kind: 'dir', path: '/srv/missing' }],
          },
        })
      },
    })
    try {
      const body = await h.call('host/mirror/workspace/environment/update', {
        localWorkspaceId: h.localId,
        resources: [{ kind: 'dir', path: '/srv/missing' }],
      })
      assert.equal(body.ok, false)
      assert.equal(body.error?.code, 'agent/error')
      assert.equal(body.error?.details?.remoteCode, 'workspace/environment-resources-invalid')
    } finally { h.dispose(); await h.close() }
  })

  it('refuses malformed resource lists before calling the service', async () => {
    const touched: string[] = []
    const h = await mounted({
      async updateWorkspaceEnvironment() {
        touched.push('update')
        return { environment: ENVIRONMENT }
      },
    })
    try {
      for (const resources of [[{ kind: 'file', path: '/srv/x' }], [{ kind: 'dir', path: '' }], 'nope']) {
        const body = await h.call('host/mirror/workspace/environment/update', { localWorkspaceId: h.localId, resources })
        assert.equal(body.ok, false)
        assert.equal(body.error?.code, 'request/invalid')
      }
      assert.deepEqual(touched, [])
    } finally { h.dispose(); await h.close() }
  })
})
