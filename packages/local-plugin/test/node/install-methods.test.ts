/**
 * The shared method installer every `remote/` adapter uses.
 *
 * The cases here are the ones that cost time when they are wrong: a restore that
 * leaves a hole where an own method used to be, a restore that undoes somebody
 * else's later patch, and a patch that silently never runs because the name was
 * not there.
 *
 * @module test/install-methods
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'

import {
  checkReplacementSurface,
  methodClaimed,
  replaceMethods,
  subscribeMethodClaims,
} from '../../src/remote/install.ts'

describe('method installation', () => {
  it('restores an own-property method instead of deleting the slot', () => {
    const original = () => 'stock'
    const service: Record<string, unknown> = { greet: original }
    const restore = replaceMethods(service, { greet: () => 'patched' })
    assert.equal((service.greet as () => string)(), 'patched')
    restore()
    assert.equal(service.greet, original, 'the own property comes back, not a hole')
  })

  it('lets a prototype method show through again after uninstall', () => {
    class Service {
      greet(): string {
        return 'stock'
      }
    }
    const service = new Service()
    const restore = replaceMethods(service, { greet: () => 'patched' })
    assert.equal((service.greet as () => string)(), 'patched')
    restore()
    assert.equal(service.greet(), 'stock')
    assert.equal(Object.hasOwn(service, 'greet'), false, 'the patch is gone, the prototype is back')
  })

  it('leaves a foreign replacement alone', () => {
    const service: Record<string, unknown> = { greet: () => 'stock' }
    const restore = replaceMethods(service, { greet: () => 'patched' })
    service.greet = () => 'theirs'
    restore()
    assert.equal((service.greet as () => string)(), 'theirs', 'a later installer owns the slot now')
  })

  it('skips a missing name rather than patching a method the load never had', () => {
    const missing: string[] = []
    const service: Record<string, unknown> = {}
    replaceMethods(service, { read: () => 'patched' }, name => missing.push(name))
    assert.deepEqual(missing, ['read'])
    assert.equal(Object.hasOwn(service, 'read'), false)
  })

  it('restores a real Cordis Service method even though ctx.get returns traceable proxies', () => {
    class Greeter extends Service {
      constructor(ctx: Context) { super(ctx, 'greeter') }
      greet(): string { return 'stock' }
    }
    const ctx = new Context()
    new Greeter(ctx)
    const live = ctx.get('greeter') as unknown as { greet(): string }
    const restore = replaceMethods(live, { greet: () => 'patched' })
    assert.equal(live.greet(), 'patched')
    restore()
    assert.equal(live.greet(), 'stock')
    assert.equal((ctx.get('greeter') as unknown as { greet(): string }).greet(), 'stock')
    assert.equal(Object.hasOwn(live, 'greet'), false, 'no proxy-created own property survives restore')
  })

  it('tracks adapter claims per raw service and notifies on install and removal', () => {
    const service = { greet: () => 'stock' }
    const events: string[] = []
    const stop = subscribeMethodClaims((target, member) => {
      assert.equal(target, service)
      events.push(`${member}:${String(methodClaimed(service, member))}`)
    })
    try {
      assert.equal(methodClaimed(service, 'greet'), false)
      const restore = replaceMethods(service, { greet: () => 'patched' })
      assert.deepEqual(events, ['greet:true'])
      assert.equal(methodClaimed(service, 'greet'), true)
      restore()
      assert.deepEqual(events, ['greet:true', 'greet:false'])
      assert.equal(methodClaimed(service, 'greet'), false)
    } finally {
      stop()
    }
  })

  it('keeps the guarded slot transparent when replaceMethods is asked not to claim it', () => {
    const service = { greet: () => 'stock' }
    const restore = replaceMethods(service, { greet: () => 'guarded' }, undefined, { claims: false })
    assert.equal(methodClaimed(service, 'greet'), false)
    assert.equal(service.greet(), 'guarded')
    restore()
    assert.equal(service.greet(), 'stock')
  })
})

describe('method installation with stock shape checks', () => {
  const signature = { greet: { arity: 1, returnsPromise: false } }

  it('refuses an async replacement over a synchronous stock method unless the adapter declares the asymmetry', () => {
    const service = { greet: (_value: string) => 'stock' }
    const replacement = { greet: async (_value: string) => 'patched' }
    assert.equal(checkReplacementSurface(service, replacement, signature, ['greet']).active, false)
    assert.equal(
      checkReplacementSurface(service, replacement, signature, ['greet'], { allowAsyncOverSync: ['greet'] }).active,
      true,
    )
  })

  it('does not require an optional method when it is absent and reports it when it changed shape', () => {
    const absent = checkReplacementSurface(
      { other: () => 'stock' },
      {},
      { optional: { arity: 2, returnsPromise: true } },
      ['optional'],
      { optional: ['optional'] },
    )
    assert.equal(absent.active, true)
    const wrong = checkReplacementSurface(
      { optional: () => 'stock' },
      {},
      { optional: { arity: 2, returnsPromise: true } },
      ['optional'],
      { optional: ['optional'] },
    )
    assert.equal(wrong.active, false)
  })
})
