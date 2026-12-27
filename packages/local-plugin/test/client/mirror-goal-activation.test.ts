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

/**
 * The stock read in the shape rc5's generated Remote actually exposes.
 *
 * `RemoteNamespaceService.install` defines every namespace method as an own,
 * configurable, enumerable getter with no setter (`dsh-api-gateway/src/client/
 * index.ts`). Assigning `goals.get = …` in strict mode therefore throws
 * `TypeError: Cannot set property get which has only a getter`; reproducing
 * that shape here is what makes the accessor case fail before the fix instead
 * of passing against a plain value property no released DSH uses.
 *
 * `get` returns a fresh bound function on each read, like the Gateway's getter,
 * and records calls to the stock implementation in `calls`.
 */
function goalsDouble(answer: unknown = 'stock') {
  const calls: unknown[] = []
  const goals = {} as { get(agent: unknown): Promise<unknown> }
  Object.defineProperty(goals, 'get', {
    configurable: true,
    enumerable: true,
    get() {
      return (agent: unknown): Promise<unknown> => {
        calls.push(agent)
        return Promise.resolve(answer)
      }
    },
  })
  return { goals, calls }
}

/** One goal view as the owning Host reports it. */
const GOAL_VIEW = {
  id: 'goal-1',
  revision: 4,
  objective: 'ship rc5',
  phase: 'active',
  maxGoalRounds: 8,
  roundsStarted: 1,
  createdAt: 1,
  updatedAt: 2,
  activation: 'armed',
}

describe('mirror goal activation', () => {
  it('is a no-op when this composition exposes no Remote faces', () => {
    // The case that took the plugin down. `undefined` must answer a disposer-less
    // no-op, not reach into anything.
    assert.equal(installMirrorGoalActivation(undefined, apiWith(async () => null)), undefined)
    assert.equal(installMirrorGoalActivation({}, apiWith(async () => null)), undefined)
    assert.equal(installMirrorGoalActivation({ goals: {} as never }, apiWith(async () => null)), undefined)
  })

  it('routes a read that names a Session to the host and wraps { view } as a RemoteResult', async () => {
    const { goals, calls } = goalsDouble()
    const asked: string[] = []
    const dispose = installMirrorGoalActivation(
      { goals },
      apiWith(async (id) => {
        asked.push(id)
        // `host/session/goal` answers `{ view }`, not a RemoteResult.
        return { view: GOAL_VIEW }
      }),
    )
    assert.equal(typeof dispose, 'function')
    try {
      const answer = await goals.get({ session: { id: 'session-1' } })
      assert.deepEqual(asked, ['session-1'])
      // The stock read is not consulted when the host answers.
      assert.deepEqual(calls, [])
      assert.deepEqual(answer, { ok: true, value: GOAL_VIEW }, 'rc5 expects { ok, value }, not { view }')
    } finally {
      dispose?.()
    }
  })

  it('answers an empty hosted view as an explicit undefined value, not as a falsy result', async () => {
    const { goals, calls } = goalsDouble('stock-answer')
    const dispose = installMirrorGoalActivation(
      { goals },
      apiWith(async () => ({})),
    )
    try {
      // A materialized mirror whose host currently holds no goal answers `{}`.
      // The fallback must not be taken here: the authoritative answer is
      // "there is no goal", not "ask the local fold instead".
      assert.deepEqual(await goals.get({ session: { id: 'session-1' } }), { ok: true, value: undefined })
      assert.deepEqual(calls, [], 'the stock read is not consulted for an authoritative no-goal answer')
    } finally {
      dispose?.()
    }
  })

  it('passes an already-shaped RemoteResult refusal through unchanged', async () => {
    const { goals, calls } = goalsDouble('stock-answer')
    const refusal = { ok: false, error: { code: 'session/not-found', message: 'gone' } }
    const dispose = installMirrorGoalActivation(
      { goals },
      apiWith(async () => refusal),
    )
    try {
      assert.deepEqual(await goals.get({ session: { id: 'session-1' } }), refusal)
      assert.deepEqual(calls, [], 'a refusal is forwarded as a refusal, never turned into a local goal')
    } finally {
      dispose?.()
    }
  })

  it('falls back to the stock read for a Session that is not a mirror', async () => {
    const { goals, calls } = goalsDouble('stock-answer')
    const dispose = installMirrorGoalActivation(
      { goals },
      // `host/session/goal` returns null for a local Session (or a draft).
      apiWith(async () => null),
    )
    try {
      assert.equal(await goals.get({ session: { id: 'session-local' } }), 'stock-answer')
      assert.deepEqual(calls, [{ session: { id: 'session-local' } }], 'the stock read answers a local Session')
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
    const { goals, calls } = goalsDouble('stock-answer')
    const before = Object.getOwnPropertyDescriptor(goals, 'get')
    assert.equal(typeof before?.get, 'function', 'the double starts as a getter-only accessor')
    assert.equal('value' in (before ?? {}), false)
    assert.equal(before?.set, undefined)
    const dispose = installMirrorGoalActivation({ goals }, apiWith(async () => null))
    const during = Object.getOwnPropertyDescriptor(goals, 'get')
    // The routed method is an own value property: configurable and enumerable
    // as the stock accessor was, and assignment to it never runs a setter.
    assert.equal(typeof during?.value, 'function')
    assert.equal(during?.configurable, true)
    assert.equal(during?.enumerable, true)
    assert.equal(during?.get, undefined)
    const routed = goals.get
    dispose?.()
    const after = Object.getOwnPropertyDescriptor(goals, 'get')
    assert.deepEqual(after, before, 'dispose restores the exact original descriptor, getter included')
    assert.equal(after?.get, before?.get)
    assert.equal(after?.set, undefined)
    assert.notEqual(goals.get, routed)
    assert.equal(await goals.get({ session: { id: 'x' } }), 'stock-answer')
    assert.deepEqual(calls, [{ session: { id: 'x' } }], 'the restored getter still reaches the stock read')
  })

  it('is idempotent when disposed twice and leaves an unconfigurable face untouched', async () => {
    const { goals } = goalsDouble('stock-answer')
    const before = Object.getOwnPropertyDescriptor(goals, 'get')
    const dispose = installMirrorGoalActivation({ goals }, apiWith(async () => null))
    dispose?.()
    dispose?.()
    assert.deepEqual(Object.getOwnPropertyDescriptor(goals, 'get'), before)

    // A face that froze its descriptor cannot be replaced without throwing;
    // installing must degrade to a no-op, never a mount failure.
    const frozen = {} as { get(agent: unknown): Promise<unknown> }
    Object.defineProperty(frozen, 'get', {
      configurable: false,
      enumerable: true,
      get: () => async (agent: unknown) => agent,
    })
    const frozenBefore = Object.getOwnPropertyDescriptor(frozen, 'get')
    assert.equal(installMirrorGoalActivation({ goals: frozen }, apiWith(async () => null)), undefined)
    assert.deepEqual(Object.getOwnPropertyDescriptor(frozen, 'get'), frozenBefore)
  })

  it('restores an inherited stock getter by removing the own routed property', async () => {
    const calls: unknown[] = []
    class GoalsWithPrototypeGetter {
      get(agent: unknown): Promise<unknown> {
        calls.push(agent)
        return Promise.resolve('prototype-stock')
      }
    }
    const goals = new GoalsWithPrototypeGetter()
    assert.equal(Object.getOwnPropertyDescriptor(goals, 'get'), undefined)
    const dispose = installMirrorGoalActivation({ goals }, apiWith(async () => null))
    assert.equal(typeof Object.getOwnPropertyDescriptor(goals, 'get')?.value, 'function')
    dispose?.()
    assert.equal(Object.getOwnPropertyDescriptor(goals, 'get'), undefined, 'no own property is left behind')
    assert.equal(await goals.get({ session: { id: 'local' } }), 'prototype-stock')
    assert.deepEqual(calls, [{ session: { id: 'local' } }])
  })
})
