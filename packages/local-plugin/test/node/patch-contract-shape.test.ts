import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { checkReplacementShape } from '../../src/remote/patch-contract.ts'

/**
 * The guard that keeps a patch from changing a method's call shape.
 *
 * `installMirroredGoals` replaced `@deepseek-ai/dsh-goal`'s synchronous methods
 * with `async` ones, which turned every `GoalError` into a rejection no caller
 * held; DSH's fail-loud bootstrap answers that with `process.exit(1)`. The guard is
 * what makes the mistake say so at install time, so its own limit is worth pinning:
 * it compares the `async` keyword, and a plain function that happens to return a
 * promise is the shape the adapter deliberately uses.
 */
describe('checkReplacementShape', () => {
  it('flags an async replacement over a synchronous method', () => {
    const service = {
      complete(_agent: unknown, _ref: unknown): unknown { return { id: 'goal-1' } },
    }
    const mismatches = checkReplacementShape(service, { complete: async () => ({ id: 'goal-1' }) })
    assert.deepEqual(mismatches, [{ method: 'complete', stock: 'sync', replacement: 'async' }])
  })

  it('accepts a plain function that returns a promise', () => {
    // The mirrored branch of the goal adapter has exactly this shape: not `async`,
    // so a synchronous throw stays a throw, and still a promise for the wire.
    const service = { complete(_agent: unknown, _ref: unknown): unknown { return { id: 'goal-1' } } }
    assert.deepEqual(checkReplacementShape(service, { complete: () => Promise.resolve({ id: 'goal-1' }) }), [])
  })

  it('flags a synchronous replacement over an async method', () => {
    const service = { setEnabled: async (_agent: unknown, _enabled: boolean): Promise<void> => {} }
    assert.deepEqual(
      checkReplacementShape(service, { setEnabled: () => {} }),
      [{ method: 'setEnabled', stock: 'async', replacement: 'sync' }],
    )
  })

  it('ignores a name the service does not expose', () => {
    // The contract check reports an absent method; this one has nothing to compare.
    assert.deepEqual(checkReplacementShape({}, { complete: async () => {} }), [])
  })
})
