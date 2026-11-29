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

import { addMethod, replaceMethods } from '../../src/remote/install.ts'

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

  it('adds a method the service lacks and removes it again', () => {
    const service: Record<string, unknown> = {}
    const restore = addMethod(service, 'search', () => 'added')
    assert.equal((service.search as () => string)(), 'added')
    restore()
    assert.equal(Object.hasOwn(service, 'search'), false)
  })

  it('skips a missing name rather than patching a method the load never had', () => {
    const missing: string[] = []
    const service: Record<string, unknown> = {}
    replaceMethods(service, { read: () => 'patched' }, name => missing.push(name))
    assert.deepEqual(missing, ['read'])
    assert.equal(Object.hasOwn(service, 'read'), false)
  })
})
