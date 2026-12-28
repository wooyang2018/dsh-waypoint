import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  WORKSPACE_FILE_METHOD_SIGNATURES,
  checkReplacementShape,
  checkStockShape,
} from '../../src/remote/patch-contract.ts'

/**
 * The startup check that a DSH release has not moved the methods we patch.
 *
 * The name-only contract check answers "is `list` still there". It cannot see that
 * `list` grew a parameter, and a replacement written against the old arity is then
 * installed, runs, and reads the wrong argument — silently, because the call still
 * succeeds. The same is true of the `async` keyword: a stock method that became
 * `async` where a caller had a `try`/`catch` around a synchronous call now produces
 * an unhandled rejection, which DSH's fail-loud bootstrap turns into a process exit.
 *
 * `checkStockShape` compares the *live* service against declared expectations, so the
 * thing under test is a claim about DSH rather than about our own replacement. Both
 * halves of the shape are asserted, and both directions of each, because a check that
 * only fires on one side of a difference is a check that passes for the wrong reason.
 */
describe('checkStockShape', () => {
  it('accepts a service whose methods still match the declaration', () => {
    // The shape the shipped workspace-files contract has: four parameters on the two
    // content reads, three on the metadata reads, and `changes` synchronous because
    // it is an async generator rather than an async method.
    const service = {
      read: async (_a: unknown, _b: unknown, _c: unknown, _d: unknown) => {},
      readBytes: async (_a: unknown, _b: unknown, _c: unknown, _d: unknown) => {},
      stat: async (_a: unknown, _b: unknown, _c: unknown) => {},
      list: async (_a: unknown, _b: unknown, _c: unknown) => {},
      search: async (_a: unknown, _b: unknown, _c: unknown, _d: unknown) => {},
      changes: function* (_a: unknown, _b: unknown, _c: unknown) { yield 1 },
    }
    assert.deepEqual(checkStockShape(service, WORKSPACE_FILE_METHOD_SIGNATURES), [])
  })

  it('reports a method that gained a parameter', () => {
    // `list` in a newer release takes a fifth argument. Our replacement forwards
    // three positional values, so the fourth and fifth would arrive as whatever the
    // caller happened to pass — and the call still succeeds.
    const service = {
      list: async (_a: unknown, _b: unknown, _c: unknown, _d: unknown) => {},
    }
    const mismatches = checkStockShape(service, { list: { arity: 3, returnsPromise: true } })
    assert.deepEqual(mismatches, [
      { method: 'list', expected: { arity: 3, returnsPromise: true }, actual: { arity: 4, shape: 'async' } },
    ])
  })

  it('reports a method that lost a parameter', () => {
    // The other direction, and the one that changes behaviour rather than merely
    // passing an extra argument: a replacement reading `range` from position four
    // gets `undefined` when the stock method no longer takes it.
    const service = { read: async (_a: unknown, _b: unknown) => {} }
    const mismatches = checkStockShape(service, { read: { arity: 4, returnsPromise: true } })
    assert.deepEqual(mismatches, [
      { method: 'read', expected: { arity: 4, returnsPromise: true }, actual: { arity: 2, shape: 'async' } },
    ])
  })

  it('reports a synchronous method that became async', () => {
    // The failure that took the process down twice in December 2026: a synchronous
    // `throw` inside an `async` method is a rejected promise, and a caller that never
    // awaits holds nothing.
    const service = { summary: async () => ({}) }
    const mismatches = checkStockShape(service, { summary: { arity: 0, returnsPromise: false } })
    assert.deepEqual(mismatches, [
      { method: 'summary', expected: { arity: 0, returnsPromise: false }, actual: { arity: 0, shape: 'async' } },
    ])
  })

  it('reports an async method that became synchronous', () => {
    // The mirror image, which breaks the caller in a different way: `await` on a
    // non-promise works, but the stock code that stored the promise breaks.
    const service = { complete: () => ({}) }
    const mismatches = checkStockShape(service, { complete: { arity: 0, returnsPromise: true } })
    assert.deepEqual(mismatches, [
      { method: 'complete', expected: { arity: 0, returnsPromise: true }, actual: { arity: 0, shape: 'sync' } },
    ])
  })

  it('leaves an unverifiable arity to `checkPatchContract` instead of guessing', () => {
    // A declaration that omits `returnsPromise` compares arity only. That is the
    // honest shape of the check: whether the stock method is `async` is not
    // something a release change is expected to flip silently, and asserting it
    // where nobody decided would make the check fire on a correct service.
    const service = { stat: async (_a: unknown, _b: unknown) => {} }
    assert.deepEqual(checkStockShape(service, { stat: { arity: 2 } }), [])
  })

  it('ignores a method the service does not expose', () => {
    // Absence is `checkPatchContract`'s answer, and it is reported there by name.
    // Duplicating it here would make one problem produce two warnings.
    assert.deepEqual(checkStockShape({}, { list: { arity: 3 } }), [])
  })

  it('ignores a non-callable slot, for the same reason', () => {
    assert.deepEqual(checkStockShape({ list: 42 }, { list: { arity: 3 } }), [])
  })

  it('declares every method it also requires', async () => {
    // The two lists have to name the same methods, or the check silently covers less
    // than the contract does — a method required but not shape-checked is the exact
    // gap this test exists to keep closed.
    const { REQUIRED_WORKSPACE_FILE_METHODS } = await import('../../src/remote/patch-contract.ts')
    assert.deepEqual(
      Object.keys(WORKSPACE_FILE_METHOD_SIGNATURES).sort(),
      [...REQUIRED_WORKSPACE_FILE_METHODS].sort(),
    )
  })

  it('matches the DSH release this repository pins', async () => {
    // The declared shapes are a claim about a *dependency*, so a release bump is
    // exactly when they can go stale — and the failure mode if nobody notices is a
    // startup warning on every launch of a correct install, which trains the reader
    // to ignore the line that matters. This asserts the claim against the installed
    // package, so moving `DSH_TARGET` without revisiting the numbers fails here.
    const { WorkspaceFiles } = await import('@deepseek-ai/dsh-api-workspace-files')
    assert.deepEqual(
      checkStockShape(WorkspaceFiles.prototype, WORKSPACE_FILE_METHOD_SIGNATURES),
      [],
      'update WORKSPACE_FILE_METHOD_SIGNATURES for the new DSH release',
    )
  })

  it('matches the pinned desktop-files service the path refusal patches', async () => {
    // `installMirroredPathOpening` replaces `desktopFiles.open` and `.applications`
    // on the host-mounted `DesktopFiles` instance. The pinned class is exported from
    // the workspace-files package; a release that renames or reshapes either method
    // must make this fail rather than leave the refusal silently inactive.
    const { DesktopFiles } = await import('@deepseek-ai/dsh-api-workspace-files')
    const { DESKTOP_FILE_SIGNATURES, REQUIRED_DESKTOP_FILE_METHODS } = await import('../../src/remote/patch-contract.ts')
    assert.deepEqual(
      Object.keys(DESKTOP_FILE_SIGNATURES).sort(),
      [...REQUIRED_DESKTOP_FILE_METHODS].sort(),
    )
    assert.deepEqual(
      checkStockShape(DesktopFiles.prototype, DESKTOP_FILE_SIGNATURES),
      [],
      'update DESKTOP_FILE_SIGNATURES for the new DSH release',
    )
    assert.equal(typeof DesktopFiles.prototype.open, 'function')
    assert.equal(typeof DesktopFiles.prototype.applications, 'function')
  })
})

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
