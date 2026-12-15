import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { remoteScheduleId } from '@dsh-waypoint/protocol'
import { installScheduleMerge, type ScheduleRemoteLike } from '../../src/client/schedule-merge.ts'
import type { HostsApi } from '../../src/client/api.ts'
import { RemoteUiError } from '../../src/client/api.ts'

const entry = (id: string, status: 'active' | 'paused' | 'ended', scheduledAt = '2027-01-01T00:00:00.000Z') => ({
  id, kind: 'rrule', title: id, prompt: 'p', scheduledAt, status,
  target: { kind: 'session' as const, sessionId: 's' }, involvedSessionIds: [],
})

function remoteDouble() {
  const calls: string[] = []
  const service: ScheduleRemoteLike = {
    catalog: async () => { calls.push('catalog'); return { ok: true, value: [entry('local-a', 'active')] } },
    view: async () => { calls.push('view'); return { ok: true, value: { id: 'x', code: 'schedule_not_found' as const } } },
    history: async () => { calls.push('history'); return { ok: true, value: { id: 'x', records: [], earlierRecordsUnavailable: false, earlierRecordsPruned: false, retention: {} } } },
    create: async () => { calls.push('create'); return { ok: true, value: entry('local-created', 'active') } },
    edit: async () => { calls.push('edit'); return { ok: true, value: { id: 'x', deleted: true as const } } },
    run: async () => { calls.push('run'); return { ok: true, value: { id: 'x', code: 'schedule_not_found' as const } } },
    deleteInactive: async () => { calls.push('deleteInactive'); return { ok: true, value: { deleted: 2 } } },
    deliveryLimits: async () => { calls.push('deliveryLimits'); return { ok: true, value: { newSessionIntervalSeconds: 3 } } },
  }
  return { service, calls }
}

function apiDouble(overrides: Partial<HostsApi> = {}): HostsApi & { calls: unknown[]; routes: unknown[] } {
  const calls: unknown[] = []
  const routes: unknown[] = []
  return {
    calls, routes,
    scheduleCatalog: async () => { calls.push('catalog'); return [entry(remoteScheduleId('h', 'r1'), 'active', '2027-01-02T00:00:00.000Z')] },
    scheduleView: async (id: string) => { calls.push(['view', id]); return { id, code: 'schedule_not_found' as const } },
    scheduleHistory: async (r: unknown) => { calls.push(['history', r]); return { id: 'x', code: 'schedule_not_found' as const } },
    scheduleCreate: async (hostId: string, r: unknown) => { calls.push(['create', hostId, r]); return entry(remoteScheduleId('h', 'new'), 'active') },
    scheduleEdit: async (r: unknown) => { calls.push(['edit', r]); return { id: 'x', deleted: true as const } },
    scheduleRun: async (id: string) => { calls.push(['run', id]); return { id, code: 'schedule_not_found' as const } },
    scheduleDeleteInactive: async () => { calls.push('deleteInactive'); return { deleted: 1 } },
    scheduleDeliveryLimits: async () => { calls.push('limits'); return { newSessionIntervalSeconds: 7 } },
    scheduleRoute: async (input: unknown) => { routes.push(input); return { kind: 'host' as const, hostId: 'h' } },
    ...overrides,
  } as unknown as HostsApi & { calls: unknown[]; routes: unknown[] }
}

describe('merged schedule routing', () => {
  it('is a no-op when no schedule namespace exists', () => {
    assert.equal(installScheduleMerge(undefined, apiDouble()), undefined)
  })

  it('merges local and remote catalogs and keeps local ids for local tasks', async () => {
    const { service, calls } = remoteDouble()
    const api = apiDouble()
    const dispose = installScheduleMerge(service, api)
    const result = await service.catalog!()
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(result.value.map(item => item.id), ['local-a', remoteScheduleId('h', 'r1')])
    assert.deepEqual(calls, ['catalog'])
    assert.deepEqual(api.calls, ['catalog'])
    dispose?.()
  })

  it('routes a synthetic id to the host API and a plain id to the stock method', async () => {
    const { service, calls } = remoteDouble()
    const api = apiDouble()
    const dispose = installScheduleMerge(service, api)
    const remoteId = remoteScheduleId('h', 'r1')
    await service.view!({ id: remoteId })
    assert.deepEqual(api.calls, [['view', remoteId]])
    assert.deepEqual(calls, [])
    await service.view!({ id: 'plain' })
    assert.deepEqual(calls, ['view'])
    dispose?.()
  })

  it('creates on the host the route selected and leaves a local create to the stock call', async () => {
    const { service, calls } = remoteDouble()
    const api = apiDouble()
    const dispose = installScheduleMerge(service, api)
    await service.create!({ title: 't', prompt: 'p', timing: {} })
    assert.deepEqual((api.calls[0] as unknown[])[0], 'create')
    assert.equal((api.calls[0] as unknown[])[1], 'h')
    assert.deepEqual(calls, [])
    dispose?.()
    const fresh = remoteDouble()
    const localApi = apiDouble({ scheduleRoute: async () => ({ kind: 'local' as const }) })
    const local = installScheduleMerge(fresh.service, localApi)
    await fresh.service.create!({ title: 't', prompt: 'p', timing: {} })
    assert.deepEqual(fresh.calls, ['create'])
    local?.()
  })

  it('clears remote ended tasks before the local registry and sums the counts', async () => {
    const { service, calls } = remoteDouble()
    const api = apiDouble()
    const dispose = installScheduleMerge(service, api)
    const result = await service.deleteInactive!()
    assert.deepEqual(result, { ok: true, value: { deleted: 3 } })
    assert.deepEqual(calls, ['deleteInactive'])
    assert.deepEqual(api.calls, ['deleteInactive'])
    dispose?.()
  })

  it('does not clear local ended tasks when the remote clear fails', async () => {
    const { service, calls } = remoteDouble()
    const api = apiDouble({ scheduleDeleteInactive: async () => { throw new RemoteUiError('request/invalid', 'no') } })
    const dispose = installScheduleMerge(service, api)
    const result = await service.deleteInactive!()
    assert.equal(result.ok, false)
    assert.deepEqual(calls, [])
    dispose?.()
  })

  it('takes the largest new-session interval across local and remote limits', async () => {
    const { service } = remoteDouble()
    const api = apiDouble()
    const dispose = installScheduleMerge(service, api)
    const result = await service.deliveryLimits!()
    assert.deepEqual(result, { ok: true, value: { newSessionIntervalSeconds: 7 } })
    dispose?.()
  })

  it('keeps the original schedule error code from the host failure', async () => {
    const { service } = remoteDouble()
    const api = apiDouble({ scheduleView: async () => { throw new RemoteUiError('agent/error', 'bad', { remoteCode: 'schedule/input-invalid', code: 'invalid_rule' }) } })
    const dispose = installScheduleMerge(service, api)
    const result = await service.view!({ id: remoteScheduleId('h', 'x') })
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.error.code, 'schedule/input-invalid')
    dispose?.()
  })

  it('restores every stock method on dispose', async () => {
    const { service, calls } = remoteDouble()
    const original = service.catalog
    const dispose = installScheduleMerge(service, apiDouble())
    assert.notEqual(service.catalog, original)
    dispose?.()
    assert.equal(service.catalog, original)
    await service.view!({ id: 'plain' })
    assert.deepEqual(calls, ['view'])
  })
})
