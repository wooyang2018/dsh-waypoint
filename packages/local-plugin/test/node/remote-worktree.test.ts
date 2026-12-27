import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { installMirroredWorktreeRefusal } from '../../src/remote/worktree.ts'

describe('mirrored worktree refusal', () => {
  it('the local safety net stops create/restore/enter/exit before side effects and never replaces the Forge remote adapter', async () => {
    const calls: string[] = []
    const mirrorBefore = (name: string) => calls.push(`mirror-before:${name}`)
    const mirrorAfter = (name: string) => calls.push(`mirror-after:${name}`)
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
      mirrorBefore(method)
      await assert.rejects(
        () => (service[method] as (...args: unknown[]) => Promise<unknown>)(mirrored, 'arg'),
        (error: any) => error.code === 'mirror/unsupported'
          && error.ui?.key === 'error.mirrorUnsupported'
          && /route it through the remote Forge panel/.test(error.message)
          && /not supported/i.test(error.message) === false,
      )
      mirrorAfter(method)
    }
    assert.deepEqual(calls, [
      'mirror-before:create', 'mirror-after:create',
      'mirror-before:restore', 'mirror-after:restore',
      'mirror-before:enter', 'mirror-after:enter',
      'mirror-before:exit', 'mirror-after:exit',
    ], 'the safety net runs before a local worktree operation; no adapter intercept is needed on the normal remote path')
    // A normal routed create/restore/enter/exit is handled by the native remote
    // Forge controller and never reaches this local safety net; the adapter's
    // separate tests prove every table method bypasses the stock service.
    const local = { session: { id: 'local-session' } }
    assert.equal(await service.create(local, 'a'), 'create')
    assert.equal(await service.enter(local, 'b'), 'enter')
    assert.deepEqual(calls.slice(-2), ['create:a', 'enter:b'], 'the non-mirror calls reach the stock methods unchanged')
    assert.equal(calls.some(call => call === 'restore:c' || call === 'exit:x' || call === 'enter:arg' || call === 'create:arg'), false, 'the rejected mirror calls never reached the stock methods')
    restore()
    assert.equal(await service.create(mirrored, 'c'), 'create')
    assert.equal(calls.at(-1), 'create:c')
    assert.equal(calls.includes('mirror-before:create'), true)
  })
})
