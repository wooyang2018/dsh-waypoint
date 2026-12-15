import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { RemoteScheduleRouter, parseRemoteScheduleId } from '../../src/remote/schedule.ts'
import type { RemoteHostsService } from '../../src/service.ts'
import type { ScheduleMirrorPort } from '../../src/remote/schedule.ts'
import { isRemoteScheduleEntry } from '@dsh-waypoint/protocol'

const entry = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, kind: 'rrule', title: id, prompt: 'p', scheduledAt: '2027-01-01T00:00:00.000Z',
  rrule: 'DTSTART:20270101T000000Z\nRRULE:FREQ=DAILY;COUNT=3',
  target: { kind: 'session' as const, sessionId: 'remote-session' },
  involvedSessionIds: ['remote-session'], status: 'active' as const,
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
})

function hostApi(schedule: {
  catalog: () => Promise<unknown[]>
  create?: (id: string, request: unknown) => Promise<unknown>
  edit?: (id: string, request: unknown) => Promise<unknown>
}) {
  const calls: unknown[] = []
  return {
    calls,
    hosts: {
      list: () => [{ id: 'host-a', phase: 'connected' }],
      supportsAgent: () => true,
      scheduleCatalog: async (id: string) => { calls.push(['catalog', id]); return await schedule.catalog() },
      scheduleCreate: async (id: string, request: unknown) => {
        calls.push(['create', id, request]); return await schedule.create!(id, request)
      },
      scheduleEdit: async (id: string, request: unknown) => {
        calls.push(['edit', id, request]); return await schedule.edit!(id, request)
      },
      scheduleList: async () => ({ items: [], shown: 0, total: 0, limit: 100, offset: 0 }),
      scheduleView: async (_id: string, request: { id: string }) => entry(request.id),
    } as unknown as RemoteHostsService,
    mirrors: {
      mirroredPlaces: () => [],
      isAnchorRemoved: () => false,
      localSessionId: () => undefined,
      mirrorFor: () => undefined,
      ensureRemoteSession: async () => undefined,
    } as unknown as ScheduleMirrorPort,
  }
}

describe('remote Schedule router', () => {
  it('round-trips a synthetic id across hosts and task ids', () => {
    assert.deepEqual(parseRemoteScheduleId('waypoint-remote-schedule:h%3A1:a%2Fb'), { hostId: 'h:1', taskId: 'a/b' })
    assert.equal(parseRemoteScheduleId('schedule-1'), undefined)
    assert.equal(parseRemoteScheduleId('waypoint-remote-schedule:h'), undefined)
  })

  it('maps a remote task id in the catalog and its session ids', async () => {
    const { hosts, mirrors, calls } = hostApi({ catalog: async () => [entry('task-1')] })
    const router = new RemoteScheduleRouter(hosts, mirrors)
    const list = await router.catalogOf('host-a')
    assert.equal(list[0]?.id, 'waypoint-remote-schedule:host-a:task-1')
    assert.equal(list[0]?.target.kind, 'session')
    assert.deepEqual(calls, [['catalog', 'host-a']])
    assert.equal(isRemoteScheduleEntry(list[0]), true)
  })

  it('routes a remote create through the target host and keeps timing opaque', async () => {
    const { hosts, mirrors, calls } = hostApi({
      catalog: async () => [],
      create: async () => entry('made', { target: { kind: 'new_once', sessionId: 'reserved-1', create: { cwd: '/remote/root' } } }),
    })
    const router = new RemoteScheduleRouter(hosts, mirrors)
    const timing = { kind: 'rrule', rrule: 'DTSTART:20270101T000000Z\nRRULE:FREQ=DAILY;COUNT=3' }
    const created = await router.create('host-a', {
      title: 't', prompt: 'p', timing, target: { kind: 'new_once' },
    })
    assert.equal(created.id, 'waypoint-remote-schedule:host-a:made')
    assert.deepEqual(calls[0], ['create', 'host-a', { title: 't', prompt: 'p', timing, target: { kind: 'new_once' } }])
  })

  it('translates an edit miss id back to the synthetic id', async () => {
    const { hosts, mirrors } = hostApi({
      catalog: async () => [],
      edit: async () => ({ id: 'task-1', code: 'schedule_not_found' }),
    })
    const router = new RemoteScheduleRouter(hosts, mirrors)
    const result = await router.edit('waypoint-remote-schedule:host-a:task-1', { action: 'delete' })
    assert.deepEqual(result, { id: 'waypoint-remote-schedule:host-a:task-1', code: 'schedule_not_found' })
  })

  it('maps an edit success back to a synthetic entry', async () => {
    const { hosts, mirrors } = hostApi({
      catalog: async () => [],
      edit: async () => entry('task-1'),
    })
    const router = new RemoteScheduleRouter(hosts, mirrors)
    const result = await router.edit('waypoint-remote-schedule:host-a:task-1', { action: 'update', patch: { active: false } })
    assert.equal('title' in result && result.id, 'waypoint-remote-schedule:host-a:task-1')
  })

  it('refuses a write to a host that is no longer connected', async () => {
    const { hosts, mirrors } = hostApi({ catalog: async () => [] })
    ;(hosts as unknown as { list: () => unknown[] }).list = () => []
    const router = new RemoteScheduleRouter(hosts, mirrors)
    await assert.rejects(
      async () => await router.edit('waypoint-remote-schedule:host-a:task-1', { action: 'delete' }),
      (error: unknown) => (error as { code?: string }).code === 'host/not-connected',
    )
  })

  it('maps a remote directory below a mirrored anchor back below the local anchor', async () => {
    // The local anchor is a path on this machine, so its spelling follows the
    // platform the way `path.join` in the router does.
    const anchor = process.platform === 'win32' ? 'C:\\anchor' : '/anchor'
    const hosts = {
      list: () => [{ id: 'host-a', phase: 'connected' }],
      supportsAgent: () => true,
      scheduleCatalog: async () => [entry('task-1', { target: { kind: 'new_once', sessionId: 'reserved-1', create: { cwd: '/remote/root/sub/dir' } } })],
    } as unknown as RemoteHostsService
    const mirrors = {
      mirroredPlaces: () => [{ kind: 'workspace' as const, anchor, remoteRoot: '/remote/root' }],
      isAnchorRemoved: () => false,
      localSessionId: () => undefined,
    } as unknown as ScheduleMirrorPort
    const router = new RemoteScheduleRouter(hosts, mirrors)
    const list = await router.catalogOf('host-a')
    assert.equal(list[0]?.target.kind, 'new_once')
    if (list[0]?.target.kind === 'new_once') {
      assert.equal(list[0].target.create.cwd, join(anchor, 'sub', 'dir'))
    }
  })

  it('routes a new task with no cwd locally and one in a mirrored anchor to its host', () => {
    const { hosts } = hostApi({ catalog: async () => [] })
    const mirrors = {
      mirroredPlaces: () => [{ kind: 'workspace' as const, anchor: 'C:\\anchor', remoteRoot: '/remote/root' }],
      isAnchorRemoved: () => false,
      mirrorFor: () => undefined,
    } as unknown as ScheduleMirrorPort
    const router = new RemoteScheduleRouter(hosts, mirrors)
    assert.deepEqual(router.routeForCreate({ target: { kind: 'new_once' } }), { kind: 'local' })
    assert.deepEqual(router.routeForCreate({ target: { kind: 'new_once', create: { cwd: 'C:\\anchor\\sub' } } }), { kind: 'host', hostId: 'host-a' })
    assert.deepEqual(router.routeForCreate({ target: { kind: 'new', create: { cwd: 'C:\\elsewhere' } } }), { kind: 'local' })
    assert.deepEqual(router.routeForCreate({ target: { kind: 'session', sessionId: 'local' } }), { kind: 'local' })
  })
})
