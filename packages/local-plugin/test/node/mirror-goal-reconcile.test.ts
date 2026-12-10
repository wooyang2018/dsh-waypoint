import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteGoalView } from '@dsh-waypoint/protocol'

import { repairableEvent, repairPlan, type GoalRepairEvent } from '../../src/mirror/goal-reconcile.ts'
import type { GoalProjectionState } from '../../src/mirror/projections.ts'

/**
 * What reconciliation does with a mirrored goal, decided from two values.
 *
 * `repairPlan` is a pure function on purpose: the comparison that decides
 * "append these events" versus "this log can never be right again" is the whole
 * risk in the feature, and it has to be testable without a host, a mirror, or a
 * Session. Everything around it (the lock, the appends, the rebuild) is
 * mechanical by comparison.
 *
 * The shape of the answer matters as much as the decision. `applyGoalProjection`
 * latches the first event it cannot place, so an appended repair event that the
 * fold rejects converts a cosmetic divergence into a permanent freeze — worse
 * than the divergence. Every case below therefore asserts the *exact* event, not
 * merely that some repair was planned.
 */

const GOAL_ID = 'goal-1'
const CREATED_AT = 1_000
const UPDATED_AT = 2_000

/** One folded goal, as the local projection reports it. */
function local(overrides: {
  phase?: GoalProjectionState['goal']['phase']
  revision?: number
  roundsStarted?: number
  updatedAt?: number
  objective?: string
  maxGoalRounds?: number
} = {}, failure: string | null = null) {
  return {
    current: {
      goal: {
        id: GOAL_ID,
        revision: overrides.revision ?? 1,
        objective: overrides.objective ?? 'do X',
        phase: overrides.phase ?? 'active',
        maxGoalRounds: overrides.maxGoalRounds ?? 8,
      },
      roundsStarted: overrides.roundsStarted ?? 0,
      createdAt: CREATED_AT,
      updatedAt: overrides.updatedAt ?? UPDATED_AT,
    },
    failure,
  }
}

/** The host's answer, when it holds a goal. */
function remote(overrides: {
  phase?: RemoteGoalView['phase']
  revision?: number
  roundsStarted?: number
  updatedAt?: number
  objective?: string
  maxGoalRounds?: number
  blockedReason?: { code: string; message: string }
} = {}): RemoteGoalView {
  return {
    id: GOAL_ID,
    revision: overrides.revision ?? 1,
    objective: overrides.objective ?? 'do X',
    phase: overrides.phase ?? 'active',
    maxGoalRounds: overrides.maxGoalRounds ?? 8,
    ...overrides.blockedReason === undefined ? {} : { blockedReason: overrides.blockedReason },
    roundsStarted: overrides.roundsStarted ?? 0,
    createdAt: CREATED_AT,
    updatedAt: overrides.updatedAt ?? UPDATED_AT,
    activation: 'disarmed',
  }
}

describe('reconciling a mirrored goal', () => {
  it('says nothing when the two already agree', () => {
    assert.deepEqual(repairPlan(local(), remote(), 1), { kind: 'unchanged' })
  })

  it('says nothing when neither side holds a goal', () => {
    assert.deepEqual(repairPlan({ current: null, failure: null }, undefined, 1), { kind: 'unchanged' })
  })

  it('replays the rounds the host counted and this side missed', () => {
    // The failure that started this: one dropped round message left the fold one
    // counter behind, and the *next* mutation was what latched it.
    const plan = repairPlan(local(), remote({ roundsStarted: 2 }), 1)
    assert.equal(plan.kind, 'repair')
    if (plan.kind !== 'repair') return
    assert.deepEqual(plan.events.map(event => event.type), ['user/message', 'user/message'])
    assert.deepEqual(plan.events.map(event => (event.data['source'] as { round: number }).round), [1, 2])
    // Only the missing rounds: a repair that replayed round 1 twice would make
    // the fold reject the second as "not the next admitted round".
    for (const event of plan.events) assert.equal(repairableEvent(event), true)
  })

  it('replays a phase change the host made at the next revision', () => {
    // No rounds in flight: the only thing this side missed is the completion
    // itself, so exactly one event is planned.
    const plan = repairPlan(
      local({ phase: 'active' }),
      remote({ revision: 2, phase: 'complete', roundsStarted: 0, updatedAt: UPDATED_AT + 1 }),
      1,
    )
    assert.equal(plan.kind, 'repair')
    if (plan.kind !== 'repair') return
    assert.equal(plan.events.length, 1)
    const event = plan.events[0]
    assert.ok(event !== undefined)
    assert.equal(event.type, 'goal/change')
    assert.equal(event.data['operation'], 'complete')
    // The host's own timestamps, not this clock: the fold validates `createdAt`
    // equality and a non-decreasing `updatedAt`.
    assert.equal(event.data['createdAt'], CREATED_AT)
    assert.equal(event.data['updatedAt'], UPDATED_AT + 1)
    assert.equal(event.data['roundsStarted'], 0)
    assert.equal(repairableEvent(event), true)
  })

  it('orders the round replays before the phase change, because the fold checks the counter', () => {
    // A completion that declares `roundsStarted: 2` is rejected unless the fold
    // already reads 2, so appending the phase change first would latch it.
    const plan = repairPlan(
      local({ roundsStarted: 0 }),
      remote({ revision: 2, phase: 'complete', roundsStarted: 2, updatedAt: UPDATED_AT + 1 }),
      1,
    )
    assert.equal(plan.kind, 'repair')
    if (plan.kind !== 'repair') return
    assert.deepEqual(
      plan.events.map(event => event.type === 'goal/change' ? `change:${String(event.data['operation'])}` : 'round'),
      ['round', 'round', 'change:complete'],
    )
  })

  it('empties the fold when the host holds no goal', () => {
    const plan = repairPlan(local({ phase: 'paused', revision: 3 }), undefined, 1)
    assert.equal(plan.kind, 'repair')
    if (plan.kind !== 'repair') return
    const event = plan.events[0]
    assert.ok(event !== undefined)
    assert.equal(event.data['operation'], 'clear')
    assert.deepEqual(event.data['cleared'], { id: GOAL_ID, revision: 4 })
    // The tombstone's timestamp is the one field the fold compares against the
    // goal it clears, and it may not precede it.
    assert.ok(Number(event.data['clearedAt']) >= UPDATED_AT)
    assert.equal(repairableEvent(event), true)
  })

  it('introduces a goal this log never carried, but only while a create is still legal', () => {
    const plan = repairPlan({ current: null, failure: null }, remote(), 1)
    assert.equal(plan.kind, 'repair')
    if (plan.kind !== 'repair') return
    assert.equal(plan.events[0]?.data['operation'], 'create')

    // Past revision 1 there is no append that can reintroduce it: `create`
    // demands a fresh revision-one goal with zero rounds.
    const late = repairPlan({ current: null, failure: null }, remote({ revision: 2, roundsStarted: 1 }), 1)
    assert.equal(late.kind, 'rebuild')
  })

  it('rebuilds instead of appending once the fold has latched', () => {
    // The case that cannot be repaired by construction. Nothing appended to a
    // latched fold is ever folded again, so even an *identical* pair — which
    // above answers `unchanged` — has to be rebuilt here.
    const plan = repairPlan(
      local({}, 'goal replay failed at session event 33: goal complete does not preserve the current counters and timestamps'),
      remote(),
      1,
    )
    assert.equal(plan.kind, 'rebuild')
    if (plan.kind !== 'rebuild') return
    assert.match(plan.reason, /stopped folding/u)
  })

  it('rebuilds when the two sides hold different goals', () => {
    const plan = repairPlan(local(), { ...remote(), id: 'goal-2' }, 1)
    assert.equal(plan.kind, 'rebuild')
  })

  it('rebuilds when this side is ahead, which no replay can produce', () => {
    const plan = repairPlan(local({ revision: 5 }), remote({ revision: 4 }), 1)
    assert.equal(plan.kind, 'rebuild')
  })

  it('rebuilds when the host skipped a revision', () => {
    const plan = repairPlan(local({ revision: 1 }), remote({ revision: 4, phase: 'complete', updatedAt: UPDATED_AT + 1 }), 1)
    assert.equal(plan.kind, 'rebuild')
  })

  it('rebuilds when the host changed the objective, which only the host can replay', () => {
    // An `edit` bumps the revision, and the fold compares an edit against the
    // goal it already holds — so the new objective cannot be reconstructed from
    // the host's current view, which no longer contains the old one.
    const plan = repairPlan(local(), remote({ revision: 2, objective: 'do Y', updatedAt: UPDATED_AT + 1 }), 1)
    assert.equal(plan.kind, 'rebuild')
  })

  it('rebuilds on a disagreement no append explains', () => {
    // Same identity, same counters, different phase: the fold would read the same
    // numbers, so a replay gap cannot be the cause.
    const plan = repairPlan(local({ phase: 'paused' }), remote({ phase: 'blocked', blockedReason: { code: 'x', message: 'y' } }), 1)
    assert.equal(plan.kind, 'rebuild')
  })

  it('rebuilds rather than append a change the fold would reject', () => {
    // A blocked goal with no reason, and a resume whose budget is exhausted: both
    // are transitions the fold refuses, so a repair built from them would latch
    // the very failure this module exists to clear.
    assert.equal(
      repairPlan(local({ phase: 'active' }), remote({ revision: 2, phase: 'blocked', updatedAt: UPDATED_AT + 1 }), 1).kind,
      'rebuild',
    )
    assert.equal(
      repairPlan(
        local({ phase: 'paused', roundsStarted: 8 }),
        remote({ revision: 2, phase: 'active', roundsStarted: 8, updatedAt: UPDATED_AT + 1 }),
        1,
      ).kind,
      'rebuild',
    )
  })

  it('carries the change version this log already speaks', () => {
    // A release that bumps the version would otherwise reject every repair.
    const plan = repairPlan({ current: null, failure: null }, remote(), 7)
    assert.equal(plan.kind, 'repair')
    if (plan.kind !== 'repair') return
    assert.equal(plan.events[0]?.data['version'], 7)
  })
})

describe('a planned repair event', () => {
  const round = (overrides: Partial<Record<string, unknown>> = {}): GoalRepairEvent => ({
    type: 'user/message',
    data: {
      id: 'msg-1',
      role: 'user',
      content: [{ type: 'text', text: 'round' }],
      source: { kind: 'goal', goalId: GOAL_ID, revision: 1, round: 1 },
      ...overrides,
    },
    goalId: GOAL_ID,
    revision: 1,
  })

  it('must name the goal it claims', () => {
    assert.equal(repairableEvent(round()), true)
    assert.equal(repairableEvent({ ...round(), goalId: 'other' }), false)
    assert.equal(repairableEvent({ ...round(), revision: 2 }), false)
  })

  it('must be a goal round, not some other message', () => {
    assert.equal(
      repairableEvent({ ...round(), data: { ...round().data, source: { kind: 'user' } } }),
      false,
    )
    assert.equal(
      repairableEvent({ ...round(), data: { ...round().data, source: { kind: 'goal', goalId: GOAL_ID, revision: 1, round: 0 } } }),
      false,
      'round 0 is not an automatic round',
    )
    assert.equal(
      repairableEvent({ ...round(), data: { ...round().data, content: [] } }),
      false,
      'an empty message is not a turn',
    )
  })
})
