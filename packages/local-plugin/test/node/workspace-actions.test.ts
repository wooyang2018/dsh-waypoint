/**
 * The Settings page's workspace actions, end to end below the browser.
 *
 * Three facts are worth more than the endpoints themselves:
 *
 * - a manual sync reports *why* it added nothing, because "0 added" is the honest
 *   answer for a host whose workspaces the user removed and is indistinguishable
 *   from a pass that never ran;
 * - removing a registration on the host retires the local mirror without touching
 *   the remote directory or session logs, and the removal is sticky until an
 *   explicit add;
 * - a Session the host archived is still mirrored — its history is the user's —
 *   but using it says so instead of failing at the first prompt.
 *
 * @module test/workspace-actions
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import type { RemoteSessionSummary, RemoteWorkspace } from '@dsh-waypoint/protocol'
import { HostStore } from '../../src/hosts/store.ts'
import { resolveConfig } from '../../src/config.ts'
import { registerHostApi } from '../../src/host-api/handler.ts'
import { RemoteHostsService } from '../../src/service.ts'
import { LocalError } from '../../src/errors.ts'
import { removalFixture } from '../support/workspace-removal-fixture.ts'

/** One user message in the shape the façade's `send` receives. */
function userMessage(text: string) {
  return { role: 'user' as const, content: [{ type: 'text' as const, text }] }
}

function summary(sessionId: string, workspaceId: string, cwd: string): RemoteSessionSummary {
  return {
    sessionId,
    workspaceId,
    cwd,
    createdAt: '2026-01-02T00:00:00.000Z',
    live: true,
    eventCount: 1,
  }
}

function snapshotFor(hostId: string, sessionId: string, workspaceId: string, cwd: string) {
  return {
    hostId,
    sessionId,
    workspaceId,
    cwd,
    cursor: 1,
    live: true,
    truncated: false,
    events: [{ seq: 0, type: 'turn/start', time: 0, data: { turn: 1 } }],
  }
}

/** Let the queued prompt rejection settle its notice. */
async function settle(): Promise<void> {
  await new Promise(done => setImmediate(done))
}

describe('manual reconciliation', () => {
  it('reports what the pass added and what the user already removed', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const other: RemoteWorkspace = {
      workspaceId: 'remote-other',
      path: '/srv/other',
      title: 'other',
      sessionIds: ['remote-session-2'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    try {
      await f.service.start()
      const first = await f.service.syncHostNow(f.host.id)
      // Everything the first pass could mirror is already there: the report says
      // the state, not that the pass ran.
      assert.equal(first.workspaces, 1)
      assert.equal(first.addedWorkspaces, 0)
      assert.equal(first.sessions, 1)
      assert.equal(first.addedSessions, 0)

      f.setWorkspaces([f.workspace, other])
      f.setCatalog([summary('remote-session', f.workspace.workspaceId, f.workspace.path), summary('remote-session-2', other.workspaceId, other.path)])
      f.snapshots.set('remote-session-2', snapshotFor(f.host.id, 'remote-session-2', other.workspaceId, other.path))
      const second = await f.service.syncHostNow(f.host.id)
      assert.equal(second.addedWorkspaces, 1)
      assert.equal(second.addedSessions, 1)
      assert.equal(second.workspaces, 2)
      assert.equal(second.sessions, 2)
    } finally { await f.close() }
  })

  it('refuses a disconnected host and a profile with mirroring switched off', async () => {
    const f = await removalFixture()
    await f.service.start()
    f.host.phase = 'disconnected'
    try {
      await assert.rejects(f.service.syncHostNow(f.host.id), (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'host/not-connected')
        return true
      })
    } finally { await f.close() }

    const off = await removalFixture(undefined, { mirrorRemote: false })
    off.hostB.phase = 'disconnected'
    try {
      await off.service.start()
      await assert.rejects(off.service.syncHostNow(off.host.id), (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'request/invalid')
        assert.equal(error.ui?.key, 'error.mirrorDisabled')
        return true
      })
    } finally { await off.close() }
  })
})

describe('mirror state and restore', () => {
  it('reports active, then removed, and comes back only through an explicit add', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'active')
      const localId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      await f.registry.delete(localId)
      // A removed mirror is matched by id *and* by path: a registration re-created
      // on the host at the same directory is still not mirrored.
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'removed')
      assert.equal(f.service.mirrorState(f.host.id, 'a-new-id-at-the-same-path', f.workspace.path), 'removed')
      await f.add()
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'active')
      assert.ok(f.service.localSessionId(f.host.id, 'remote-session') !== undefined)
    } finally { await f.close() }
  })
})

describe('remote removal of a workspace registration', () => {
  it('drops the mirror bindings, hides the old rows, and re-seeds a restore from the remote log', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localWorkspaceId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const localSessionId = f.service.localSessionId(f.host.id, 'remote-session')!
      await f.service.remoteWorkspaceGone(f.host.id, f.workspace.workspaceId)
      assert.equal(f.registry.get(localWorkspaceId), undefined, 'the local row is removed')
      // The mirror binding goes, so nothing can resurrect this projection...
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      assert.equal((await f.state()).sessions[`${f.host.id}:remote-session`], undefined)
      // ...and the local row is hidden. DSH has no way to delete a Session, so an
      // archive is what takes it out of the sidebar; the record is what decides
      // whether it is ever reused.
      assert.ok(f.archivedSessionIds.includes(localSessionId))
      assert.ok(f.sessions.has(localSessionId))
      const state = await f.state()
      assert.equal(state.workspaces[`${f.host.id}:${f.workspace.workspaceId}`].removed, true)
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'removed')

      // An explicit add re-seeds from the remote log: a fresh projection, not the
      // archived one.
      await f.add()
      const fresh = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(fresh !== undefined)
      assert.notEqual(fresh, localSessionId, 'a restore seeds a fresh projection instead of reusing the dropped one')
      assert.equal(f.archivedSessionIds.includes(fresh), false)
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'active')
    } finally { await f.close() }
  })
})

describe('an unattributed remote Session', () => {
  it('is never mirrored, even when asked for on demand', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    f.setWorkspaces([])
    f.setCatalog([{
      sessionId: 'ungrouped-session',
      workspaceId: null,
      cwd: '/tmp/scratch',
      createdAt: '2026-01-01T00:00:00.000Z',
      live: true,
      eventCount: 1,
    }])
    f.snapshots.set('ungrouped-session', snapshotFor(f.host.id, 'ungrouped-session', '', '/tmp/scratch'))
    try {
      await f.service.start()
      // No UI path creates a remote Session without a workspace, so one is never
      // given a local row — there is no compatibility branch for old records either.
      assert.equal(await f.service.ensureRemoteSession(f.host.id, 'ungrouped-session'), undefined)
      assert.equal(f.rows.size, 0)
      assert.equal(f.service.localSessionId(f.host.id, 'ungrouped-session'), undefined)
    } finally { await f.close() }
  })
})

describe('a title the host accepted', () => {
  it('renames the local row to <host label> · <remote title>', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      await f.service.applyRemoteTitle(f.host.id, f.workspace.workspaceId, 'renamed')
      assert.equal(f.rows.get(localId)?.title, `${f.host.label} · renamed`)
      const state = await f.state()
      const record = state.workspaces[`${f.host.id}:${f.workspace.workspaceId}`]
      assert.equal(record.title, `${f.host.label} · renamed`)
      assert.equal(record.remoteTitle, 'renamed')
    } finally { await f.close() }
  })
})

describe('a Session the host archived', () => {
  it('is flagged, warned about on open, and refused before anything is forwarded', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localSessionId = f.service.localSessionId(f.host.id, 'remote-session')!
      f.setRemoteArchivedSessionIds(['remote-session'])
      await f.service.syncHostNow(f.host.id)
      assert.equal((await f.state()).sessions[`${f.host.id}:remote-session`].remoteArchived, true)

      // Opening it says so, once per window rather than on every heartbeat.
      f.service.reportVisibleSession(localSessionId)
      const notices = f.service.takeNotices()
      assert.deepEqual(notices.map(notice => notice.kind), ['remoteArchived'])
      f.service.reportVisibleSession(localSessionId)
      assert.deepEqual(f.service.takeNotices(), [])

      // A prompt is refused locally, with the reason the user can act on, and it
      // never reaches the host — whose gate would reject it anyway, later and less
      // helpfully.
      f.agents.get(localSessionId)!.send(userMessage('hello'))
      await settle()
      assert.equal(f.effects.prompts, 0)
      const failure = f.service.takeNotices().find(notice => notice.kind === 'mirrorPromptFailed')
      assert.ok(failure !== undefined)
      assert.equal(failure.ui.key, 'error.remoteSessionArchived')

      // Unarchiving on the host clears the flag on the next pass.
      f.setRemoteArchivedSessionIds([])
      await f.service.syncHostNow(f.host.id)
      assert.equal((await f.state()).sessions[`${f.host.id}:remote-session`].remoteArchived, undefined)
    } finally { await f.close() }
  })
})

describe('one broken workspace does not stop the pass', () => {
  it('still mirrors the workspaces listed after the one that failed', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const a: RemoteWorkspace = {
      workspaceId: 'remote-a', path: '/srv/a', title: 'a', sessionIds: ['session-a'],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const b: RemoteWorkspace = {
      workspaceId: 'remote-b', path: '/srv/b', title: 'b', sessionIds: ['session-b'],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    f.setWorkspaces([])
    f.setCatalog([summary('session-a', a.workspaceId, a.path), summary('session-b', b.workspaceId, b.path)])
    f.snapshots.set('session-a', snapshotFor(f.host.id, 'session-a', a.workspaceId, a.path))
    f.snapshots.set('session-b', snapshotFor(f.host.id, 'session-b', b.workspaceId, b.path))
    try {
      await f.service.start()
      f.setWorkspaces([a, b])
      const original = f.registry.create.bind(f.registry)
      let created = 0
      f.registry.create = async (path: string, title: string) => {
        created += 1
        // The first row is the one that fails; the pass must keep going.
        if (created === 1) throw new Error('registry write failed')
        return await original(path, title)
      }
      await f.service.sync()
      assert.equal(f.rows.size, 1, 'the second workspace is mirrored')
      assert.ok(f.service.localSessionId(f.host.id, 'session-b') !== undefined)
      assert.equal(f.service.localSessionId(f.host.id, 'session-a'), undefined)
    } finally { await f.close() }
  })
})

describe('host API endpoints', () => {
  it('reports each workspace mirror state and renders a manual sync result', async () => {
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
    const stub = {
      workspaces: async () => [f.workspace],
    } as unknown as RemoteHostsService
    const dispose = registerHostApi(f.ctx, stub, f.service)
    try {
      await f.service.start()
      const listed = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST',
        body: JSON.stringify({ endpoint: 'host/workspaces', payload: { hostId: f.host.id } }),
      }))
      const listBody = await listed.json() as { ok: boolean; value: { workspaces: Array<{ mirror: string }> } }
      assert.equal(listBody.value.workspaces[0]?.mirror, 'active')

      const synced = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST',
        body: JSON.stringify({ endpoint: 'host/mirror/sync', payload: { hostId: f.host.id } }),
      }))
      const syncBody = await synced.json() as { ok: boolean; value: { workspaces: number; skipped: { removedWorkspaces: number } } }
      assert.equal(syncBody.value.workspaces, 1)
      assert.equal(syncBody.value.skipped.removedWorkspaces, 0)
    } finally { dispose(); await f.close() }
  })

  it('renames through the host and then the local row', async () => {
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
    const renamed: Array<{ workspaceId: string; title: string }> = []
    const stub = {
      async renameWorkspace(_hostId: string, workspaceId: string, title: string) {
        renamed.push({ workspaceId, title })
        return { workspaceId, title }
      },
    } as unknown as RemoteHostsService
    const dispose = registerHostApi(f.ctx, stub, f.service)
    try {
      await f.service.start()
      const localId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const response = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: 'host/workspace/rename',
          payload: { hostId: f.host.id, workspaceId: f.workspace.workspaceId, title: 'renamed' },
        }),
      }))
      const body = await response.json() as { ok: boolean }
      assert.equal(body.ok, true)
      assert.deepEqual(renamed, [{ workspaceId: f.workspace.workspaceId, title: 'renamed' }])
      assert.equal(f.rows.get(localId)?.title, `${f.host.label} · renamed`)
    } finally { dispose(); await f.close() }
  })

  it('removes the remote registration first and leaves the mirror alone when that fails', async () => {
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
    const stub = {
      async deleteWorkspace() { throw new LocalError('agent/unavailable', 'host refused') },
    } as unknown as RemoteHostsService
    const dispose = registerHostApi(f.ctx, stub, f.service)
    try {
      await f.service.start()
      const localId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      const response = await fetchRoute(new Request('http://localhost/api/dsh-waypoint', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: 'host/workspace/delete',
          payload: { hostId: f.host.id, workspaceId: f.workspace.workspaceId },
        }),
      }))
      const body = await response.json() as { ok: boolean; error?: { code: string } }
      assert.equal(body.ok, false)
      // The local mirror is untouched: the host still holds the registration.
      assert.ok(f.registry.get(localId) !== undefined)
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'active')
    } finally { dispose(); await f.close() }
  })
})

describe('an agent that cannot serve the mutations', () => {
  it('refuses a rename and a delete instead of pretending they landed', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dshwp-ws-actions-'))
    try {
      const stateDir = join(home, 'waypoint')
      const store = new HostStore(`${stateDir}/hosts.json`)
      const now = '2026-01-01T00:00:00.000Z'
      await store.add({
        id: 'idle-host',
        label: 'idle',
        sshTarget: 'idle',
        sshPort: null,
        remoteAgentPort: null,
        token: null,
        autoConnect: false,
        createdAt: now,
        updatedAt: now,
      })
      const config = resolveConfig({ stateDir, sshConfigPath: join(home, 'ssh-config'), autoProvision: false }, { DSH_HOME: home })
      const service = new RemoteHostsService({
        logger: { info() {}, warn() {}, error() {}, debug() {} },
      } as never, config, { localDshVersion: '0.3.0-rc.2' })
      await service.start()
      try {
        // An unconnected host reports no capabilities, which is the same answer an
        // a host without the capability gives: both must refuse rather than write locally.
        await assert.rejects(service.renameWorkspace('idle-host', 'ws', 'renamed'), (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'agent/unavailable')
          assert.equal(error.ui?.key, 'error.workspaceRenameUnsupported')
          return true
        })
        await assert.rejects(service.deleteWorkspace('idle-host', 'ws'), (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.ui?.key, 'error.workspaceDeleteUnsupported')
          return true
        })
      } finally { await service.dispose() }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe('restoring a registration the host re-created at the same path', () => {
  /**
   * The shape `Restore mirror` produces on a real host.
   *
   * The button registers the directory again through `workspaceController`, and the
   * host mints a *new* workspace id for the same path — the directory was never
   * removed, only its registration. `mirrorState` matches a removed row by id **or**
   * by path, so the row must go back to active even though the id it is asked about
   * has never been seen here.
   *
   * This is the case a real `settings-workspaces` run failed on, and the existing
   * coverage missed it: `add()` above always re-sends the same id, which is the
   * easier half.
   */
  it('goes back to active when the explicit add carries a new id for the same path', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      const localId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)!
      await f.registry.delete(localId)
      assert.equal(f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path), 'removed')

      // What the host answers after re-registering the same directory.
      const replacement = { ...f.workspace, workspaceId: 'replacement-at-the-same-path' }
      await f.add(f.host.id, replacement)

      assert.equal(
        f.service.mirrorState(f.host.id, replacement.workspaceId, replacement.path),
        'active',
        'a re-registered directory must not stay removed because its id changed',
      )
      // The old key must not linger as a second row for one directory.
      assert.equal(
        f.service.mirrorState(f.host.id, f.workspace.workspaceId, f.workspace.path),
        'active',
        'and the path still answers for the old id, since the mirror is one directory',
      )
    } finally { await f.close() }
  })
})
