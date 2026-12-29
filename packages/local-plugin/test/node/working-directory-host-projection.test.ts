/**
 * The real rc.1 WorkingDirectoryService folds `workingDirectoryHost` from the
 * replayed log, like the mirror needs.
 *
 * A mirror's holder of `workingDirectoryHost` is never written by this machine:
 * the real service registers the projection and folds `workspace-root/change`
 * events; a change that carries `{ host: { id, cwd } }` selects an execution
 * host and one without it clears the selection. A mirror replays exactly those
 * events, so classifying the key as `durable-replay` (not `local-view`) matches
 * what the installed service does. This test mounts the installed service (not a
 * look-alike) over a temporary Session store and asserts the fold.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { PersistedSessionDataService } from '@deepseek-ai/dsh-session-data-persisted'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { Session, SessionStore } from '@deepseek-ai/dsh-session-store'
import { WorkingDirectoryService } from '@deepseek-ai/dsh-working-directory'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { MIRRORED_PROJECTION_POLICY } from '../../src/remote/surface-manifest.ts'

describe('real rc.1 workingDirectoryHost projection', () => {
  it('folds { id, cwd } from workspace-root/change{host} and clears it without host', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-waypoint-wdhost-'))
    const ctx = new Context()
    ctx.logger.warn = () => {}
    const register = ctx.plugin.bind(ctx) as unknown as (plugin: unknown, config?: unknown) => Promise<unknown>
    const data = await (async () => {
      await register(PersistedSessionDataService)
      await register(SessionProjectionRegistry)
      await register(SessionStore)
      await register(LocalFileSystem, {})
      await register(WorkingDirectoryService, { defaultDirectory: tmp })
      const created = await ctx.sessionData.create('session-wdhost-probe' as SessionId, { cwd: tmp, createdAt: Date.now() })
      const session = Session.fromData(created, { mode: 'create' })
      const detach = ctx.sessions.enter(session)
      ctx.sessions.announce(session)
      return { session, detach }
    })()
    try {
      const { session } = data
      const projections = ctx.sessionProjections
      const workingDirectory = ctx.workingDirectory as unknown as {
        host(candidate: unknown): { id: string; cwd: string } | undefined
      }
      assert.equal(projections.stateOf(session, 'workingDirectoryHost'), null)
      session.append('workspace-root/change', { cwd: '/remote/dir', host: { id: 'remote-exec', cwd: '/remote/dir' } })
      assert.deepEqual(projections.stateOf(session, 'workingDirectoryHost'), { id: 'remote-exec', cwd: '/remote/dir' })
      assert.deepEqual(workingDirectory.host(session), { id: 'remote-exec', cwd: '/remote/dir' }, 'the real service reads the folded value')
      session.append('workspace-root/change', { cwd: '/remote/dir' })
      assert.equal(projections.stateOf(session, 'workingDirectoryHost'), null, 'a change without host clears the selection')
      assert.equal(workingDirectory.host(session), undefined)
    } finally {
      data.detach()
      await ctx.fiber.dispose()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('classifies workingDirectoryHost as durable replay and drops the removed rc.5 toolExecHost', () => {
    assert.equal(MIRRORED_PROJECTION_POLICY['workingDirectoryHost']?.kind, 'durable-replay')
    assert.equal(MIRRORED_PROJECTION_POLICY['workingDirectoryHost']?.owner, 'local-host')
    assert.equal('toolExecHost' in MIRRORED_PROJECTION_POLICY, false)
  })
})
