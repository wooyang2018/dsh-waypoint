import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { installScheduleMerge, type ScheduleRemoteLike } from '../../src/client/schedule-merge.ts'
import type { HostsApi } from '../../src/client/api.ts'

/**
 * The namespace methods a Cordis service defines are getter properties on the
 * service object, so a wrapper that reaches the namespace through the traceable
 * proxy has to replace the descriptor on the real service. These cases build
 * that exact shape: a getter on a plain service object, read through a proxy
 * whose `set` trap refuses (as Cordis does), to prove installation and restore
 * both work through the real object.
 */
function proxyOverService<T extends object>(target: T): T {
  return new Proxy(target, {
    set: () => false,
    get: (object, key, receiver) => Reflect.get(object, key, receiver),
  })
}

function apiDouble(): HostsApi {
  return {
    scheduleCatalog: async () => [],
    scheduleView: async () => ({ id: 'x', code: 'schedule_not_found' }),
    scheduleHistory: async () => ({ id: 'x', code: 'schedule_not_found' }),
    scheduleCreate: async () => ({ id: 'x' }) as never,
    scheduleEdit: async () => ({ id: 'x', deleted: true }),
    scheduleRun: async () => ({ id: 'x', code: 'schedule_not_found' }),
    scheduleDeleteInactive: async () => ({ deleted: 0 }),
    scheduleDeliveryLimits: async () => ({ newSessionIntervalSeconds: 0 }),
    scheduleRoute: async () => ({ kind: 'local' }),
  } as unknown as HostsApi
}

function serviceObject(): Record<string, unknown> {
  const service: Record<string, unknown> = {}
  Object.defineProperty(service, 'catalog', {
    configurable: true,
    enumerable: true,
    get: () => async () => ({ ok: true, value: [] }),
  })
  return service
}

describe('schedule merge with a Cordis-shaped namespace service', () => {
  it('wraps and restores a getter-backed method behind a non-writable proxy', async () => {
    const service = serviceObject()
    const proxy = proxyOverService(service)
    const dispose = installScheduleMerge(proxy as unknown as ScheduleRemoteLike, apiDouble())
    assert.equal(typeof dispose, 'function')
    const result = await (proxy.catalog as () => Promise<unknown>)()
    assert.deepEqual(result, { ok: true, value: [] })
    dispose?.()
    assert.equal(typeof service.catalog, 'function')
  })

  it('reads methods from the underlying object when a traceable proxy hides its own', () => {
    const service = serviceObject()
    const context = new Context()
    context.provide('remote.schedule', service)
    assert.equal(typeof context.get('remote.schedule'), 'object')
    assert.equal(typeof (context.get('remote.schedule') as { catalog: unknown }).catalog, 'function')
  })
})
