import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { followGoalActivationEvents } from '../src/goal-activation-events.ts'

function ctxWithListeners(): {
  ctx: { on(name: string, listener: (payload: unknown) => void): () => void }
  fire: (payload: unknown) => void
  offs: string[]
} {
  const listeners = new Map<string, (payload: unknown) => void>()
  const offs: string[] = []
  return {
    ctx: {
      on(name: string, listener: (payload: unknown) => void) {
        listeners.set(name, listener)
        return () => {
          offs.push(name)
          listeners.delete(name)
        }
      },
    },
    fire: (payload: unknown) => {
      listeners.get('goal/activation-changed')?.(payload)
    },
    offs,
  }
}

describe('goal activation event stream', () => {
  it('announces ready and relays a normalized activation edge', async () => {
    const { ctx, fire, offs } = ctxWithListeners()
    const controller = new AbortController()
    const iterator = followGoalActivationEvents(ctx as never, controller.signal)[Symbol.asyncIterator]()
    assert.deepEqual((await iterator.next()).value, { type: 'ready' })
    const pending = iterator.next()
    fire({
      sessionId: 'remote-session',
      goal: { id: 'goal-1', revision: 2, activation: 'armed' },
    })
    assert.deepEqual((await pending).value, {
      type: 'activation',
      change: { sessionId: 'remote-session', goal: { id: 'goal-1', revision: 2, activation: 'armed' } },
    })
    const end = iterator.next()
    controller.abort()
    assert.equal((await end).done, true)
    assert.deepEqual(offs, ['goal/activation-changed'])
  })

  it('ignores malformed events and keeps listening until a valid edge', async () => {
    const { ctx, fire } = ctxWithListeners()
    const controller = new AbortController()
    const iterator = followGoalActivationEvents(ctx as never, controller.signal)[Symbol.asyncIterator]()
    await iterator.next()
    const pending = iterator.next()
    fire({ sessionId: '' })
    fire({ sessionId: 'remote-session', goal: { id: 'g', revision: 1, activation: 'unknown' } })
    fire({ sessionId: 'remote-session' })
    assert.deepEqual((await pending).value, { type: 'activation', change: { sessionId: 'remote-session' } })
    const end = iterator.next()
    controller.abort()
    assert.equal((await end).done, true)
  })
})
