import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { SessionRoutingPort } from '../../src/mirror/contracts.ts'
import { installMirrorTimelineStorageGate } from '../../src/remote/timeline-storage-guard.ts'

/** A local Timeline storage whose `available` answers true for every id-bearing Session. */
class Storage {
  available(session: { readonly id?: unknown }): boolean {
    return typeof session?.id === 'string'
  }
}

function fixture() {
  const storage = new Storage()
  const ctx = new Context()
  ctx.provide('timeline', storage as never)
  const mirrors = {
    mirrorFor: (id: string) => id === 'local-mirror' ? { hostId: 'host-1', remoteSessionId: 'remote-1' } : undefined,
  } as unknown as Pick<SessionRoutingPort, 'mirrorFor'>
  return { ctx, storage, mirrors }
}

describe('mirror timeline storage gate', () => {
  it('refuses local storage ownership for mirrored Sessions and lets local Sessions through', () => {
    const { ctx, storage, mirrors } = fixture()
    const restore = installMirrorTimelineStorageGate(ctx, mirrors)
    try {
      assert.equal(storage.available({ id: 'local-mirror' }), false)
      assert.equal(storage.available({ id: 'local-session' }), true)
      // Id-less and undefined inputs carry no mirror id, so the stock delegate answers.
      assert.equal(storage.available({}), false)
      assert.equal(storage.available(undefined as never), false)
    } finally {
      restore()
    }
  })

  it('restores the original method and is idempotent', () => {
    const { ctx, storage, mirrors } = fixture()
    const before = storage.available
    const restore = installMirrorTimelineStorageGate(ctx, mirrors)
    const wrapped = storage.available
    assert.notEqual(wrapped, before)
    assert.equal(wrapped({ id: 'local-mirror' }), false)
    restore()
    assert.equal(storage.available, before)
    assert.equal(storage.available({ id: 'local-mirror' }), true)
    restore()
  })

  it('is a no-op when the composition mounts no timeline', () => {
    const ctx = new Context()
    const restore = installMirrorTimelineStorageGate(ctx, {
      mirrorFor: () => undefined,
    } as unknown as Pick<SessionRoutingPort, 'mirrorFor'>)
    assert.equal(typeof restore, 'function')
    restore()
  })
})
