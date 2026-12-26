import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { installMirrorForgeWorktreeRefusal } from '../../src/client/mirror-worktree-refusal.ts'

describe('client worktree guard for mirrors', () => {
  it('short-circuits remote worktree actions for mirrored Sessions and delegates local ones', async () => {
    const calls: string[] = []
    const face = {
      async requestWorktree(sessionId: string) { calls.push(`request:${sessionId}`); return { ok: true, value: undefined } },
      async restoreWorktree(sessionId: string) { calls.push(`restore:${sessionId}`); return { ok: true, value: undefined } },
      async retryWorktree(sessionId: string) { calls.push(`retry:${sessionId}`); return { ok: true, value: undefined } },
      async continueInProject(sessionId: string) { calls.push(`continue:${sessionId}`); return { ok: true, value: undefined } },
    }
    const api = {
      sessionMirror: async (id: string) => id === 'mirror-session'
        ? { hostId: 'h', hostLabel: 'H', remoteSessionId: 'r' }
        : null,
    }
    const t = ((key: string) => key) as never
    const restore = installMirrorForgeWorktreeRefusal({} as never, face as never, api as never, t)
    assert.deepEqual(await face.requestWorktree('mirror-session'), { ok: true, value: undefined })
    assert.deepEqual(await face.restoreWorktree('mirror-session'), { ok: true, value: undefined })
    assert.deepEqual(await face.retryWorktree('mirror-session'), { ok: true, value: undefined })
    assert.deepEqual(await face.continueInProject('mirror-session'), { ok: true, value: undefined })
    assert.deepEqual(calls, [])
    await face.requestWorktree('local-session')
    assert.deepEqual(calls, ['request:local-session'])
    restore()
    await face.restoreWorktree('mirror-session')
    assert.deepEqual(calls, ['request:local-session', 'restore:mirror-session'])
  })
})
