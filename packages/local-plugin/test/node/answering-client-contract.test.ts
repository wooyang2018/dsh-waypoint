/**
 * The card bridges rely on a DSH gateway probe that cannot be guessed when absent.
 *
 * `hasLiveClient` decides whether a forwarded approval or question can be shown
 * locally. An older Host without the probe used to be read as "a Client is
 * attached", which kept the old wait-forever failure on exactly the Hosts this
 * plugin no longer supports. The surface is now declared beside every other
 * replaced service and checked before the plugin creates anything.
 *
 * @module test/answering-client-contract
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Context } from '@deepseek-ai/cordis'

import { apply } from '../../src/index.ts'
import {
  answeringClientAttached,
  checkAnsweringClientContract,
} from '../../src/mirror/answering-client.ts'

describe('the gateway live-client contract', () => {
  it('accepts a synchronous zero-argument hasLiveClient probe', () => {
    const ctx = new Context()
    ctx.provide('typertGateway', { hasLiveClient: () => true } as never)
    assert.deepEqual(checkAnsweringClientContract(ctx), { active: true, missing: [] })
    assert.equal(answeringClientAttached(ctx), true)
  })

  it('reports a Host without a gateway service', () => {
    const ctx = new Context()
    assert.deepEqual(checkAnsweringClientContract(ctx), {
      active: false,
      missing: [{ method: 'typertGateway', reason: 'absent' }],
    })
  })

  it('reports a gateway without hasLiveClient as not callable', () => {
    const ctx = new Context()
    ctx.provide('typertGateway', { hasLiveClient: undefined } as never)
    assert.deepEqual(checkAnsweringClientContract(ctx), {
      active: false,
      missing: [{ method: 'hasLiveClient', reason: 'absent' }],
    })

    const nonCallable = new Context()
    nonCallable.provide('typertGateway', { hasLiveClient: true } as never)
    assert.deepEqual(checkAnsweringClientContract(nonCallable), {
      active: false,
      missing: [{ method: 'hasLiveClient', reason: 'not-callable' }],
    })
  })

  it('reports a probe whose synchronous shape moved', () => {
    const asyncProbe = new Context()
    asyncProbe.provide('typertGateway', { hasLiveClient: async () => true } as never)
    assert.deepEqual(checkAnsweringClientContract(asyncProbe), {
      active: false,
      missing: [{ method: 'hasLiveClient', reason: 'shape' }],
    })

    const parameterized = new Context()
    parameterized.provide('typertGateway', { hasLiveClient: (_client: unknown) => true } as never)
    assert.deepEqual(checkAnsweringClientContract(parameterized), {
      active: false,
      missing: [{ method: 'hasLiveClient', reason: 'shape' }],
    })
  })

  it('throws from the runtime check instead of treating a missing probe as attached', () => {
    const ctx = new Context()
    assert.throws(() => answeringClientAttached(ctx), /typertGateway: absent/u)
    const incomplete = new Context()
    incomplete.provide('typertGateway', {} as never)
    assert.throws(() => answeringClientAttached(incomplete), /hasLiveClient: absent/u)
  })

  it('keeps treating a throwing probe as attached, because the gateway still exists', () => {
    const ctx = new Context()
    ctx.provide('typertGateway', {
      hasLiveClient: () => {
        throw new Error('gateway hiccup')
      },
    } as never)
    assert.equal(answeringClientAttached(ctx), true)
  })

  it('refuses plugin installation before creating a mirror when the gateway is missing', async () => {
    const ctx = new Context()
    await assert.rejects(
      apply(ctx, {}),
      (error: unknown) => {
        assert.match((error as Error).message, /Typert gateway live-client probe is unavailable/u)
        assert.match((error as Error).message, /typertGateway: absent/u)
        return true
      },
    )
    assert.equal(ctx.get('sessions'), undefined, 'installation failed before any host service was created')
  })

  it('refuses plugin installation when the probe is absent or changed shape', async () => {
    for (const [gateway, reason] of [
      [{}, 'hasLiveClient: absent'],
      [{ hasLiveClient: async () => true }, 'hasLiveClient: shape'],
    ] as const) {
      const ctx = new Context()
      ctx.provide('typertGateway', gateway as never)
      await assert.rejects(apply(ctx, {}), (error: unknown) => {
        assert.match((error as Error).message, /typertGateway\.hasLiveClient/u)
        assert.ok((error as Error).message.includes(reason), `expected ${reason} in ${(error as Error).message}`)
        return true
      })
    }
  })
})
