import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { installMirroredWorktreeRefusal } from '../../src/remote/worktree.ts'

describe('mirrored worktree refusal', () => {
  it('refuses create/restore/enter/exit for a mirrored Session and leaves local Sessions alone', async () => {
    const calls: string[] = []
    const make = (name: string) => async (_agent: unknown, ...args: unknown[]) => {
      calls.push(`${name}:${args.join(',')}`)
      return name
    }
    const service = {
      create: make('create'),
      restore: make('restore'),
      enter: make('enter'),
      exit: make('exit'),
    }
    const ctx = { get: (name: string) => name === 'worktrees' ? service : undefined }
    const mirrors = {
      mirrorFor: (id: string) => id === 'mirror-session'
        ? { hostId: 'h', remoteSessionId: 'r' }
        : undefined,
    }
    const restore = installMirroredWorktreeRefusal(ctx as never, mirrors as never)
    const mirrored = { session: { id: 'mirror-session' } }
    for (const method of ['create', 'restore', 'enter', 'exit'] as const) {
      await assert.rejects(
        () => (service[method] as (...args: unknown[]) => Promise<unknown>)(mirrored, 'arg'),
        (error: any) => error.code === 'mirror/unsupported' && error.ui?.key === 'error.mirrorWorktreeUnsupported',
      )
    }
    const local = { session: { id: 'local-session' } }
    assert.equal(await service.create(local, 'a'), 'create')
    assert.equal(await service.enter(local, 'b'), 'enter')
    assert.deepEqual(calls, ['create:a', 'enter:b'])
    restore()
    assert.equal(await service.create(mirrored, 'c'), 'create')
    assert.deepEqual(calls, ['create:a', 'enter:b', 'create:c'])
  })
})
