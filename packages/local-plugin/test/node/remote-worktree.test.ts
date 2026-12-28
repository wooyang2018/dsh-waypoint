import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { installMirroredWorktreeRefusal } from '../../src/remote/worktree.ts'

describe('mirrored worktree refusal', () => {
  it('the local safety net stops every rc.1 Session-addressed method before side effects', async () => {
    const calls: string[] = []
    const mirrorBefore = (name: string) => calls.push(`mirror-before:${name}`)
    const mirrorAfter = (name: string) => calls.push(`mirror-after:${name}`)
    const make = (name: string) => async (_agent: unknown, ...args: unknown[]) => {
      calls.push(`${name}:${args.join(',')}`)
      return name
    }
    const makeSync = (name: string) => (_agent: unknown, ...args: unknown[]) => {
      calls.push(`${name}:${args.join(',')}`)
      return name
    }
    const service = {
      create: make('create'),
      restore: make('restore'),
      enter: make('enter'),
      exit: make('exit'),
      request: make('request'),
      cancel: makeSync('cancel'),
      stopCreation: makeSync('stopCreation'),
      retry: makeSync('retry'),
      restoreMissing: make('restoreMissing'),
      continueInProject: make('continueInProject'),
      holdTurn: makeSync('holdTurn'),
      inspectSource: make('inspectSource'),
      checkMissing: make('checkMissing'),
      baseBranches: make('baseBranches'),
      sessionState: makeSync('sessionState'),
      cleanupOf: make('cleanupOf'),
    }
    const ctx = { get: (name: string) => name === 'worktrees' ? service : undefined }
    const mirrors = {
      mirrorFor: (id: string) => id === 'mirror-session'
        ? { hostId: 'h', remoteSessionId: 'r' }
        : undefined,
    }
    const restore = installMirroredWorktreeRefusal(ctx as never, mirrors as never)
    const mirrored = { session: { id: 'mirror-session' } }
    const asyncMethods = [
      'create', 'restore', 'enter', 'exit', 'request', 'restoreMissing',
      'continueInProject', 'inspectSource', 'checkMissing', 'baseBranches',
    ] as const
    for (const method of asyncMethods) {
      mirrorBefore(method)
      await assert.rejects(
        () => (service[method] as (...args: unknown[]) => Promise<unknown>)(mirrored, 'arg'),
        (error: any) => error.code === 'mirror/unsupported'
          && error.ui?.key === 'error.mirrorUnsupported'
          && /mirrored worktree lifecycle forwarding is not available/.test(error.message)
          && /not supported/i.test(error.message) === false,
      )
      mirrorAfter(method)
    }
    // The rc.1 surface also mixes synchronous methods; the wrapper must keep
    // their synchronous throw/return shape rather than turning them async.
    for (const method of ['cancel', 'stopCreation', 'retry', 'holdTurn', 'sessionState'] as const) {
      mirrorBefore(method)
      assert.throws(
        () => (service[method] as (...args: unknown[]) => unknown)(mirrored, 'arg'),
        (error: any) => error.code === 'mirror/unsupported',
      )
      mirrorAfter(method)
    }
    // `cleanupOf` names the Session by id, not by an Agent/Session object.
    await assert.rejects(
      () => service.cleanupOf('mirror-session', null),
      (error: any) => error.code === 'mirror/unsupported',
    )
    // A normal routed create/restore/enter/exit is handled by the native remote
    // Forge controller and never reaches this local safety net; the adapter's
    // separate tests prove every table method bypasses the stock service.
    const local = { session: { id: 'local-session' } }
    assert.equal(await service.create(local, 'a'), 'create')
    assert.equal(await service.enter(local, 'b'), 'enter')
    assert.deepEqual(calls.slice(-2), ['create:a', 'enter:b'], 'the non-mirror calls reach the stock methods unchanged')
    restore()
    assert.equal(await service.create(mirrored, 'c'), 'create')
    assert.equal(calls.at(-1), 'create:c')
  })
})
