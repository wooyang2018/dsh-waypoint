import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { installMirrorGoalActivation } from '../../src/client/mirror-goal-activation.ts'
import type { HostsApi } from '../../src/client/api.ts'

/**
 * The activation read is installed through a `remote` the caller obtained from a
 * context that declared it, or `undefined` when this composition has no Remote
 * faces.
 *
 * The shape of this function is the point, not an implementation detail. An
 * earlier version took `ctx` and read `ctx.remote.goals` itself. Cordis resolves
 * a service through the context it is read from and **throws** on a name that
 * context did not inject, so the read was a hard failure inside `apply`: the
 * entire plugin stopped activating on every host — "web boot: warning: 1 entry
 * did not activate" — taking the Settings section, the `/` menu bridge and every
 * mirror path down with it. The profile still listed `dsh-waypoint` as a bundle,
 * so nothing looked wrong until a page was opened and the console read.
 *
 * That failure is invisible from a unit test that builds its own `ctx`, which is
 * why this file asserts the two things a test *can* pin: an absent `remote` is a
 * no-op rather than a throw, and the routing replacement happens only when the
 * face is really there.
 */

/** A `HostsApi` with only the member this module touches. */
function apiWith(sessionGoal: (id: string) => Promise<unknown>): HostsApi {
  return { sessionGoal } as unknown as HostsApi
}

/** The stock read: names the Session back, so a call is visible in the result. */
function goalsDouble(answer: unknown = 'stock') {
  const calls: unknown[] = []
  const goals = {
    get: (agent: unknown): Promise<unknown> => {
      calls.push(agent)
      return Promise.resolve(answer)
    },
  }
  return { goals, calls }
}

describe('mirror goal activation', () => {
  it('is a no-op when this composition exposes no Remote faces', () => {
    // The case that took the plugin down. `undefined` must answer a disposer-less
    // no-op, not reach into anything.
    assert.equal(installMirrorGoalActivation(undefined, apiWith(async () => null)), undefined)
    assert.equal(installMirrorGoalActivation({}, apiWith(async () => null)), undefined)
    assert.equal(installMirrorGoalActivation({ goals: {} as never }, apiWith(async () => null)), undefined)
  })

  it('routes a read that names a Session to the host', async () => {
    const { goals, calls } = goalsDouble()
    const asked: string[] = []
    const dispose = installMirrorGoalActivation(
      { goals },
      apiWith(async (id) => {
        asked.push(id)
        return { ok: true, value: { activation: 'armed' } }
      }),
    )
    assert.equal(typeof dispose, 'function')
    try {
      await goals.get({ session: { id: 'session-1' } })
      assert.deepEqual(asked, ['session-1'])
      // The stock read is not consulted when the host answers.
      assert.deepEqual(calls, [])
    } finally {
      dispose?.()
    }
  })

  it('falls back to the stock read when the host cannot answer', async () => {
    const { goals, calls } = goalsDouble('stock-answer')
    const dispose = installMirrorGoalActivation(
      { goals },
      apiWith(async () => {
        throw new Error('this host has no goal route')
      }),
    )
    try {
      assert.equal(await goals.get({ session: { id: 'session-1' } }), 'stock-answer')
      assert.deepEqual(calls, [{ session: { id: 'session-1' } }])
    } finally {
      dispose?.()
    }
  })

  it('leaves a read with no Session on the stock path', async () => {
    const { goals, calls } = goalsDouble('stock-answer')
    let asked = 0
    const dispose = installMirrorGoalActivation(
      { goals },
      apiWith(async () => {
        asked += 1
        return null
      }),
    )
    try {
      assert.equal(await goals.get({}), 'stock-answer')
      // Nothing named a Session, so there was nothing to route.
      assert.equal(asked, 0)
      assert.equal(calls.length, 1)
    } finally {
      dispose?.()
    }
  })

  it('puts the stock read back when disposed', async () => {
    const { goals } = goalsDouble('stock-answer')
    const dispose = installMirrorGoalActivation({ goals }, apiWith(async () => null))
    const routed = goals.get
    dispose?.()
    assert.notEqual(goals.get, routed)
    assert.equal(await goals.get({ session: { id: 'x' } }), 'stock-answer')
  })
})
