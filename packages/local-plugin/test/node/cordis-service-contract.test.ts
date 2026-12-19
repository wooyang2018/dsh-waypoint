import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'

import { installRemoteWorkspaceChanges, RemoteChangesCache } from '../../src/remote/workspace-changes.ts'

/**
 * Pin the Cordis behaviour every adapter in `src/remote/` depends on.
 *
 * The adapters replace methods on a service obtained from `ctx.get` and rely on
 * every consumer seeing that replacement. That works because `ctx.provide`
 * stores the object and `ctx.get` hands back the SAME object for a plain value
 * (`getTraceable` returns it unchanged when there is no tracker). A Cordis
 * upgrade that wrapped provided values in a proxy — or that made `ctx.get`
 * clone — would break the routing silently: the adapters would appear to
 * install while the stock methods kept serving every caller.
 *
 * These assertions fail loudly in that case, with the mechanism named.
 */
describe('cordis service replacement contract', () => {
  it('ctx.get returns the provided object itself, so an own property is visible', async () => {
    const root = new Context()
    const original = {
      // Optional parameters so the double satisfies both the Host's own
      // declaration and the bare call this contract case makes.
      summary(_sessionId?: SessionId, _seq?: number) { return 'original' },
      async diff(_sessionId?: SessionId, _seq?: number, _index?: number, _signal?: AbortSignal) { return 'original' },
    }
    root.provide('workspaceChanges', original)

    const fetched = root.get('workspaceChanges')
    assert.equal(fetched, original, 'ctx.get must return the provided object, not a proxy or a copy')

    // The provided object is typed by the Host's own declaration, whose summary
    // returns a summary record; this case is about the reference, so the patch goes
    // through a narrow view of the same object.
    const mutable = fetched as unknown as { summary: () => string }
    mutable.summary = () => 'patched'
    // The original reference must observe the patch: that is what makes a
    // single instance assignment reach every consumer.
    assert.equal(original.summary(), 'patched')
  })

  it('rejects ctx.set from a fiber that does not own the provide', async () => {
    const root = new Context()
    root.provide('workspaceChanges', { summary() { return 'original' } })

    // The guard is per-fiber: the providing fiber may overwrite, a different one
    // may not. This is why the adapters assign an own property instead of
    // calling `ctx.set` — they are never the providing fiber.
    const outcome: { error?: string } = {}
    root.inject(['workspaceChanges'], (child) => {
      try {
        child.reflect.set('workspaceChanges', { summary() { return 'hijack' } })
      } catch (error: unknown) {
        outcome.error = String(error)
      }
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.match(outcome.error ?? '', /multiple fibers|without provide/)
  })

  it('rejects a second ctx.provide for the same name', () => {
    const root = new Context()
    root.provide('workspaceChanges', { summary() { return 'original' } })
    assert.throws(
      () => root.provide('workspaceChanges', { summary() { return 'hijack' } }),
      /already|registered/,
    )
  })

  it('reaches the patched method through a dependent plugin context', async () => {
    const root = new Context()
    const original = {
      summary(_sessionId?: SessionId, _seq?: number) { return 'original' },
      async diff(_sessionId?: SessionId, _seq?: number, _index?: number, _signal?: AbortSignal) { return 'original' },
    }
    root.provide('workspaceChanges', original)

    // One announcement the adapter answers from its cache. That is the value the
    // patch is responsible for, and the one a restorer that never runs must take
    // away again — a non-mirrored Session delegates either way, so asserting only
    // that case made the restore assertion identical to the install assertion and
    // a restorer stubbed to `() => {}` still passed.
    const summary = { turn: 7, cwd: '/srv/project', files: [], total: 0, added: 2, deleted: 1 }
    const cache = new RemoteChangesCache()
    cache.set('mirrored', summary.turn, summary)
    const mirrors = {
      changesEvent: (sessionId: string, seq: number) => sessionId === 'mirrored' && seq === 2
        ? { hostId: 'host-test', remoteSessionId: 'remote-1', turn: summary.turn }
        : undefined,
    }
    const hosts = { supportsAgent: () => true, agentFor: () => ({}) }
    let restore: (() => void) | undefined
    root.inject(['workspaceChanges'], (child) => {
      restore = installRemoteWorkspaceChanges(child, mirrors as never, hosts as never, cache)
    })
    await new Promise(resolve => setTimeout(resolve, 0))

    assert.ok(restore !== undefined, 'the installer must run')
    const installed = root.get('workspaceChanges')!
    // The patched answer: the mirrored announcement comes from the cache while a
    // non-mirrored Session still delegates, which proves the patch is in the call
    // path rather than shadowed.
    assert.deepEqual(installed.summary('mirrored' as SessionId, 2), summary, 'the cache answers a mirror')
    assert.equal(installed.summary('local' as SessionId, 1), 'original', 'an ordinary Session delegates')

    restore?.()
    const restored = root.get('workspaceChanges')!
    assert.equal(restored.summary('mirrored' as SessionId, 2), 'original', 'the restorer puts the stock method back')
    assert.equal(restored.summary('local' as SessionId, 1), 'original', 'and delegation is unchanged')
  })
})
