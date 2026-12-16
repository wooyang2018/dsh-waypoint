import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { relativeBelowAnchor, RemoteScheduleRouter } from '../../src/remote/schedule.ts'
import type { RemoteHostsService } from '../../src/service.ts'
import type { ScheduleMirrorPort } from '../../src/remote/schedule.ts'

describe('schedule local directory mapping', () => {
  it('maps a directory below a Windows anchor and keeps the relative path', () => {
    assert.equal(relativeBelowAnchor('C:\\anchor', 'C:\\anchor\\sub\\dir'), 'sub/dir')
  })

  it('returns an empty relative path for the anchor itself', () => {
    assert.equal(relativeBelowAnchor('C:\\anchor', 'C:\\anchor'), '')
    assert.equal(relativeBelowAnchor('/anchor', '/anchor'), '')
  })

  it('refuses a Windows path that escapes its anchor through parent segments', () => {
    assert.equal(relativeBelowAnchor('C:\\anchor', 'C:\\anchor\\..\\outside'), undefined)
    assert.equal(relativeBelowAnchor('C:\\anchor', 'C:\\outside'), undefined)
    assert.equal(relativeBelowAnchor('C:\\anchor', 'C:\\anchor2\\sub'), undefined)
  })

  it('refuses a POSIX path that escapes its anchor', () => {
    assert.equal(relativeBelowAnchor('/anchor', '/anchor/../outside'), undefined)
    assert.equal(relativeBelowAnchor('/anchor', '/outside'), undefined)
    assert.equal(relativeBelowAnchor('/anchor', '/anchor2/sub'), undefined)
  })

  it('does not let parent segments route a task to a host', () => {
    const mirrors = {
      mirroredPlaces: () => [{ kind: 'workspace' as const, anchor: 'C:\\anchor', remoteRoot: '/remote/root' }],
      isAnchorRemoved: () => false,
      localSessionId: () => undefined,
      mirrorFor: () => undefined,
      ensureRemoteSession: async () => undefined,
    } as unknown as ScheduleMirrorPort
    const hosts = {
      list: () => [{ id: 'host-a', phase: 'connected' }],
      supportsAgent: () => true,
    } as unknown as RemoteHostsService
    const router = new RemoteScheduleRouter(hosts, mirrors)
    assert.deepEqual(router.routeForCreate({
      target: { kind: 'new', create: { cwd: 'C:\\anchor\\sub' } },
    }), { kind: 'host', hostId: 'host-a' })
    assert.deepEqual(router.routeForCreate({
      target: { kind: 'new', create: { cwd: 'C:\\anchor\\..\\outside' } },
    }), { kind: 'local' })
  })

  it('refuses to translate an escaping directory for a remote write', async () => {
    const mirrors = {
      mirroredPlaces: () => [{ kind: 'workspace' as const, anchor: 'C:\\anchor', remoteRoot: '/remote/root' }],
      isAnchorRemoved: () => false,
      localSessionId: () => undefined,
      mirrorFor: () => undefined,
      ensureRemoteSession: async () => undefined,
    } as unknown as ScheduleMirrorPort
    const hosts = {
      list: () => [{ id: 'host-a', phase: 'connected' }],
      supportsAgent: () => true,
    } as unknown as RemoteHostsService
    const router = new RemoteScheduleRouter(hosts, mirrors)
    await assert.rejects(
      async () => await router.remoteCreateRequest('host-a', {
        title: 't',
        prompt: 'p',
        timing: {},
        target: { kind: 'new', create: { cwd: 'C:\\anchor\\..\\outside' } },
      }),
      (error: unknown) => (error as { code?: string }).code === 'request/invalid',
    )
    assert.deepEqual(
      await router.remoteCreateRequest('host-a', {
        title: 't',
        prompt: 'p',
        timing: {},
        target: { kind: 'new', create: { cwd: 'C:\\anchor\\sub' } },
      }),
      {
        title: 't',
        prompt: 'p',
        timing: {},
        target: { kind: 'new', create: { cwd: '/remote/root/sub' } },
      },
    )
  })
})
