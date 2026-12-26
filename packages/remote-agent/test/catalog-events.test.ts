import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { followCatalogEvents } from '../src/catalog-events.ts'

describe('catalog invalidation stream', () => {
  it('announces ready, coalesces command/plugin changes, and releases listeners on abort', async () => {
    const listeners = new Map<string, () => void>()
    const offs: string[] = []
    const ctx = {
      on(name: string, listener: () => void) {
        listeners.set(name, listener)
        return () => { offs.push(name); listeners.delete(name) }
      },
    }
    const controller = new AbortController()
    const iterator = followCatalogEvents(ctx as never, controller.signal)[Symbol.asyncIterator]()
    assert.deepEqual((await iterator.next()).value, { type: 'ready' })
    listeners.get('commands/change')?.()
    listeners.get('plugin-manager/changed')?.()
    assert.deepEqual((await iterator.next()).value, { type: 'changed' }, 'a synchronous burst is one invalidation')
    const pending = iterator.next()
    listeners.get('plugin-manager/changed')?.()
    assert.deepEqual((await pending).value, { type: 'changed' })
    const end = iterator.next()
    controller.abort()
    assert.equal((await end).done, true)
    assert.deepEqual(offs.sort(), ['commands/change', 'plugin-manager/changed'])
  })
})
