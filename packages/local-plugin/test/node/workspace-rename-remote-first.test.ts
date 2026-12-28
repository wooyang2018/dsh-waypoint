import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { installRemoteWorkspaceRename } from '../../src/remote/workspace-rename.ts'
import { removalFixture } from '../support/workspace-removal-fixture.ts'

/**
 * Renaming a mirrored workspace has to rename the registration that owns it.
 *
 * These cases drive the Host's own `workspaceController.rename` — the method the
 * sidebar's context menu resolves through (`workspaces.rename(workspaceId, title)`
 * on the Client face) — with the shipped interposer installed over the fixture's
 * controller. A suite that called `RemoteMirrorService` directly would pass the
 * sidebar's call by and prove nothing about the reported bug, which is that the
 * local row changed and the remote registration did not.
 *
 * The id is the point the fixture makes easy to get wrong: the caller passes the
 * id in *this* machine's registry, because the stock controller resolves it against
 * `ctx.workspaceRegistry`. `remoteWorkspaceFor` walks that back to the host and its
 * remote registration, and every case below is addressed the way the sidebar
 * addresses it.
 */

/** Advertise the capabilities a current agent would, plus the archive pair the fixture expects. */
const BASE_CAPABILITIES = [
  'session.archive', 'session.unarchive',
  'approval.follow', 'approval.answer', 'question.follow', 'question.answer',
]

/**
 * One started mirror with the workspace-rename interposer installed.
 *
 * The controller is provided before the interposer reads it, and after the mirror
 * service exists, which is the same order `index.ts` establishes.
 */
async function mounted(options: { readonly capabilities?: readonly string[] } = {}) {
  const f = await removalFixture()
  f.hostB.phase = 'disconnected'
  f.setCapabilities(options.capabilities ?? [...BASE_CAPABILITIES, 'workspace.rename'])
  let fetchRoute!: (request: Request) => Promise<Response>
  f.ctx.provide('connection', {
    fetch: {
      register: (route: { fetch: (request: Request) => Promise<Response> }) => {
        fetchRoute = route.fetch
        return async () => {}
      },
    },
  } as never)
  /** Renames that reached the stock controller — the local write. */
  const calls: Array<{ workspaceId: string; title: string }> = []
  const stockRenames = new Map<string, string>()
  f.ctx.provide('workspaceController', {
    rename(request: { workspaceId: string; title: string }) {
      calls.push({ workspaceId: request.workspaceId, title: request.title })
      const title = request.title.trim()
      if (title === '') return Promise.reject(new Error('Workspace rename requires a non-blank title'))
      stockRenames.set(request.workspaceId, title)
      const row = f.rows.get(request.workspaceId)
      if (row === undefined) return Promise.reject(new Error(`workspace "${request.workspaceId}" is not registered`))
      row.title = title
      return Promise.resolve({
        workspace: {
          workspaceId: request.workspaceId,
          path: row.path,
          title: row.title,
          sessionIds: [...row.sessionIds],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      })
    },
  } as never)
  try {
    await f.service.start()
    const restore = installRemoteWorkspaceRename(f.ctx, f.service, f.hosts as never)
    const localId = f.service.localWorkspaceId(f.host.id, f.workspace.workspaceId)
    assert.ok(localId !== undefined, 'the fixture must have mirrored its workspace')
    const controller = f.ctx.get('workspaceController') as unknown as {
      rename(request: { workspaceId: string; title: string }): Promise<{
        workspace: { title: string; defaultEnvironmentId: string; path: string }
      }>
    }
    return { ...f, fetchRoute, controller, calls, stockRenames, localId, restore }
  } catch (error) {
    await f.close()
    throw error
  }
}

/** The title the local sidebar row currently shows. */
function localTitle(f: Awaited<ReturnType<typeof mounted>>): string | undefined {
  return f.rows.get(f.localId)?.title
}

describe('mirrored workspace rename', () => {
  it('renames the remote registration first and then the local row', async () => {
    const f = await mounted()
    try {
      const accepted = await f.controller.rename({ workspaceId: f.localId, title: 'Renamed project' })

      // The host is the write that matters: one call, addressed by the *remote*
      // registration id rather than the local one the caller passed.
      assert.deepEqual(f.remoteRenamedWorkspaces, [{
        hostId: f.host.id,
        workspaceId: f.workspace.workspaceId,
        title: 'Renamed project',
      }])
      // The local row follows the accepted title, in the mirror's
      // `<host label> · <remote title>` form, and never with a `session/title`-style
      // local-only rename of its own.
      assert.equal(localTitle(f), `${f.host.label} · Renamed project`)
      // The stock method, which writes only this machine's registry, must not run.
      assert.deepEqual(f.calls, [], 'the local-only write did not run')
      // What the caller receives is the row as it stands after the accepted title,
      // which is the `WorkspaceValue` shape the stock controller answers with.
      assert.equal(accepted.workspace.title, `${f.host.label} · Renamed project`)
      // rc.1's WorkspaceView carries the default environment and the directory
      // resolved through it; `Workspace.path` no longer exists on the entity.
      assert.equal(accepted.workspace.defaultEnvironmentId, f.registry.get(f.localId)?.defaultEnvironmentId)
      assert.equal(accepted.workspace.path, f.registry.get(f.localId)?.path)
    } finally {
      f.restore()
      await f.close()
    }
  })

  it('leaves the local title alone when the host refuses, and reports why', async () => {
    const f = await mounted()
    try {
      const before = localTitle(f)
      // A title the host will not store — a name conflict there, say. Nothing about
      // it is this machine's business to guess, so the refusal is passed on.
      f.setFailRename(new Error('Workspace name is already in use'))

      await assert.rejects(
        f.controller.rename({ workspaceId: f.localId, title: 'Doomed' }),
        (error: unknown) => {
          // The Gateway identifies a Remote failure by the marker and the code, and
          // the browser renders the `ui` key rather than the host's sentence.
          assert.equal((error as { isDSHRemoteError?: unknown }).isDSHRemoteError, true)
          assert.equal((error as { code?: unknown }).code, 'mirror/unsupported')
          assert.equal((error as { ui?: { key?: unknown } }).ui?.key, 'error.workspaceRenameFailed')
          // The same key travels inside `details`, which is what survives JSON —
          // a rebuilt `RemoteError` carries no top-level `ui`.
          assert.deepEqual((error as { details?: { ui?: unknown } }).details?.ui, {
            key: 'error.workspaceRenameFailed',
          })
          return true
        },
        'a host refusal must surface, not be swallowed',
      )

      // Remote first and the only write: neither side changed.
      assert.equal(localTitle(f), before, 'the local title is unchanged')
      assert.deepEqual(f.calls, [], 'the stock method did not run either')
    } finally {
      f.restore()
      await f.close()
    }
  })

  it('refuses when the agent cannot rename a remote workspace', async () => {
    const f = await mounted({ capabilities: BASE_CAPABILITIES })
    try {
      const before = localTitle(f)
      await assert.rejects(
        f.controller.rename({ workspaceId: f.localId, title: 'Remote only' }),
        (error: unknown) => {
          // An agent one release behind is a deployment fact, so the key is the
          // existing "reinstall the agent" copy rather than the general failure.
          assert.equal((error as { code?: unknown }).code, 'agent/unavailable')
          assert.equal((error as { ui?: { key?: unknown } }).ui?.key, 'error.workspaceRenameUnsupported')
          return true
        },
      )

      // Nothing was asked of the host and nothing was written here. A local rename
      // that is never forwarded is the bug this interposer exists to remove.
      assert.deepEqual(f.remoteRenamedWorkspaces, [])
      assert.deepEqual(f.calls, [])
      assert.equal(localTitle(f), before)
    } finally {
      f.restore()
      await f.close()
    }
  })

  it('refuses while the owning host is disconnected rather than renaming locally', async () => {
    const f = await mounted()
    try {
      const before = localTitle(f)
      // The mirror was established while the host was connected; the disconnect
      // happens between the sidebar rendering the row and the user renaming it.
      f.host.phase = 'disconnected'
      f.setCapabilities([...BASE_CAPABILITIES, 'workspace.rename'])

      await assert.rejects(
        f.controller.rename({ workspaceId: f.localId, title: 'Offline name' }),
        (error: unknown) => {
          // `RemoteHostsService.renameWorkspace` reaches `#requireClient` before the
          // capability guard, so a disconnected host is the retryable answer and the
          // old agent is the reinstall one. The two are not interchangeable — and
          // telling them apart is why the interposer asks `hostInfoFor` before
          // `supportsAgent`: a disconnect clears the health document the capability
          // list lives in, so the capability question alone answered "reinstall the
          // agent" for a host whose only problem was a closed tunnel.
          assert.equal((error as { code?: unknown }).code, 'mirror/unsupported')
          assert.equal((error as { ui?: { key?: unknown } }).ui?.key, 'error.workspaceRenameFailed')
          return true
        },
        'an unreachable host is not an outdated agent',
      )

      assert.deepEqual(f.remoteRenamedWorkspaces, [], 'nothing reached a disconnected host')
      assert.deepEqual(f.calls, [], 'and the local title was not written as a fallback')
      assert.equal(localTitle(f), before)
    } finally {
      f.host.phase = 'connected'
      f.restore()
      await f.close()
    }
  })

  it('renames an ordinary local workspace through the original method and nothing else', async () => {
    const f = await mounted()
    try {
      // A registration this Host owns outright: no mirror row points at it, which
      // is what `remoteWorkspaceFor` answers `undefined` for.
      const native = await f.registry.create('/srv/native', 'Native project')

      const accepted = await f.controller.rename({ workspaceId: native.id, title: 'Native renamed' })

      assert.deepEqual(f.remoteRenamedWorkspaces, [], 'a local workspace has no remote registration')
      assert.deepEqual(f.calls, [{ workspaceId: native.id, title: 'Native renamed' }])
      assert.equal(accepted.workspace.title, 'Native renamed')
      assert.equal(f.registry.get(native.id)?.title, 'Native renamed')
    } finally {
      f.restore()
      await f.close()
    }
  })
})
