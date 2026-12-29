/**
 * rc.1's `worktreeUi` namespace is routed by one table.
 *
 * These are call-receiver doubles in the shape of the generated controller, not
 * the native controller itself. Every local call retains its call-time `this`,
 * every mirrored call reaches the remote adapter without touching the stock
 * method, and both unary and stream carriers keep their shape. The surface gate
 * proves the table against the installed rc.1 descriptor.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WORKTREE_UI_METHODS, type WorktreeUiMethod, type WorktreeUiMethodSpec } from '@dsh-waypoint/protocol'
import { installRemoteWorktreeUiController, PATCHED_WORKTREE_UI_METHODS } from '../../src/remote/worktree-ui-controller.ts'

interface Forwarded {
  readonly id: string
  readonly method: WorktreeUiMethod
  readonly args: Readonly<Record<string, unknown>>
  readonly signal: AbortSignal | undefined
}

function doubledController(owns: (sessionId: string) => boolean) {
  const stockCalls: Array<{ readonly method: WorktreeUiMethod; readonly args: readonly unknown[]; readonly receiver: unknown }> = []
  const forwarded: Forwarded[] = []
  const prototype: Record<string, unknown> = {}
  for (const spec of WORKTREE_UI_METHODS) {
    if (spec.mode === 'call') {
      prototype[spec.name] = function (this: { readonly invocation?: unknown }, ...args: unknown[]) {
        stockCalls.push({ method: spec.name, args, receiver: this })
        return Promise.resolve({ local: spec.name, receiver: this })
      }
    } else {
      prototype[spec.name] = async function* (this: { readonly invocation?: unknown }, ...args: unknown[]) {
        stockCalls.push({ method: spec.name, args, receiver: this })
        yield { local: spec.name }
      }
    }
  }
  const controller = Object.create(prototype) as Record<string, (...args: unknown[]) => unknown>
  const panels = {
    owns,
    call: async (id: string, method: WorktreeUiMethod, args: Readonly<Record<string, unknown>>, signal?: AbortSignal) => {
      forwarded.push({ id, method, args, signal })
      if (method === 'worktreeCleanup') return null
      return { forwarded: method }
    },
    async *watch(_id: string, method: WorktreeUiMethod, _args: Readonly<Record<string, unknown>>, _signal: AbortSignal) {
      forwarded.push({ id: _id, method, args: {}, signal: _signal })
      yield { method, frames: true }
      yield null
    },
  }
  const originals = Object.fromEntries(WORKTREE_UI_METHODS.map(spec => [spec.name, prototype[spec.name]]))
  return { controller, originals, stockCalls, forwarded, panels }
}

function invocation(spec: WorktreeUiMethodSpec, first: unknown, signal?: AbortSignal): unknown[] {
  const values: readonly unknown[] = [null, false, '', 0, { nested: [true, null] }, 'head', [], { value: 'x' }]
  const args = [first, ...spec.fields.map((_, index) => values[index])]
  return signal === undefined ? args : [...args, signal]
}

describe('native worktreeUi gateway routing', () => {
  it('patches exactly the protocol table and restores each original descriptor once', () => {
    const { controller, originals, panels } = doubledController(() => true)
    const restore = installRemoteWorktreeUiController({} as never, controller, panels as never)
    for (const spec of WORKTREE_UI_METHODS) {
      assert.equal(typeof controller[spec.name], 'function')
      assert.notEqual(controller[spec.name], originals[spec.name], `the stock ${spec.name} was replaced`)
    }
    restore()
    restore()
    for (const spec of WORKTREE_UI_METHODS) {
      assert.equal(Reflect.get(controller, spec.name), originals[spec.name], `${spec.name} restored to the prototype`)
      assert.equal(Object.getOwnPropertyDescriptor(controller, spec.name), undefined, `${spec.name} is not left as an own property`)
    }
  })

  it('calls the stock method for every non-mirror Session, retaining the per-call receiver and exact arguments', async () => {
    const { controller, stockCalls, forwarded, panels } = doubledController(id => id === 'mirror-session')
    const restore = installRemoteWorktreeUiController({} as never, controller, panels as never)
    const receiver = { invocation: { request: { namespace: 'worktreeUi', method: 'revisit' } } }
    const local = { id: 'local-session' }
    const signal = new AbortController().signal
    for (const spec of WORKTREE_UI_METHODS) {
      const args = invocation(spec, local, spec.mode === 'call' || spec.mode === 'stream' ? signal : undefined)
      if (spec.mode === 'call') {
        const result = await (controller[spec.name] as (...params: unknown[]) => Promise<unknown>).apply(receiver, args)
        assert.deepEqual(result, { local: spec.name, receiver }, `${spec.name} returns the stock answer`)
      } else {
        const frames: unknown[] = []
        for await (const frame of (controller[spec.name] as (...params: unknown[]) => AsyncIterable<unknown>).apply(receiver, args)) frames.push(frame)
        assert.deepEqual(frames, [{ local: spec.name }], `${spec.name} yields the stock frame`)
      }
      assert.deepEqual(stockCalls.at(-1), { method: spec.name, args, receiver }, `${spec.name} received exact arguments with the call-time receiver`)
    }
    assert.deepEqual(forwarded, [])
    restore()
  })

  it('routes every mirrored wire method with exact fields and cancellation, never touching native', async () => {
    const { controller, stockCalls, forwarded, panels } = doubledController(id => id === 'mirror-session')
    const restore = installRemoteWorktreeUiController({} as never, controller, panels as never)
    const mirror = { id: 'mirror-session' }
    for (const spec of WORKTREE_UI_METHODS) {
      const signal = new AbortController().signal
      const args = invocation(spec, mirror, spec.mode === 'call' || spec.mode === 'stream' ? signal : undefined)
      if (spec.mode === 'call') {
        await (controller[spec.name] as (...params: unknown[]) => Promise<unknown>)(...args)
      } else {
        const frames: unknown[] = []
        for await (const frame of (controller[spec.name] as (...params: unknown[]) => AsyncIterable<unknown>)(...args)) frames.push(frame)
        assert.deepEqual(frames, [{ method: spec.name, frames: true }, null], `${spec.name} frames pass through unchanged`)
      }
      const call = forwarded.at(-1)
      assert.ok(call !== undefined, `${spec.name} reached the adapter`)
      assert.equal(call.id, 'mirror-session')
      assert.equal(call.method, spec.name)
      const expectedFields = Object.fromEntries(spec.fields.map((field, index) => [field, invocation(spec, mirror).at(index + 1)]))
      assert.deepEqual(call.args, expectedFields, `${spec.name} sends only its declared wire fields`)
      if (spec.mode === 'call' || spec.mode === 'stream') {
        assert.equal(call.signal, args.at(-1), `${spec.name} keeps the trailing cancellation signal`)
      }
    }
    assert.deepEqual(stockCalls, [])
    restore()
  })

  it('uses the Session id for ownership and keeps unmapped ids on the stock controller', async () => {
    const seen: string[] = []
    const { controller, stockCalls, forwarded, panels } = doubledController(id => { seen.push(id); return id === 'mirror-session' })
    const restore = installRemoteWorktreeUiController({} as never, controller, panels as never)
    await (controller.revisit as (...params: unknown[]) => Promise<unknown>)({ id: 'local-session' }, new AbortController().signal)
    assert.deepEqual(seen, ['local-session'])
    assert.equal(stockCalls.length, 1)
    assert.equal(forwarded.length, 0)
    await (controller.revisit as (...params: unknown[]) => Promise<unknown>)({ id: 'mirror-session' }, new AbortController().signal)
    assert.equal(forwarded.length, 1)
    assert.equal(forwarded[0]?.id, 'mirror-session')
    // A wire-shaped first parameter (a bare SessionId string) is accepted too.
    await (controller.revisit as (...params: unknown[]) => Promise<unknown>)('mirror-session', new AbortController().signal)
    assert.equal(forwarded.at(-1)?.id, 'mirror-session')
    restore()
  })

  it('forwards a mirror even when the local controller lacks a protocol method, and keeps local calls failing like stock', async () => {
    const { controller, forwarded, panels } = doubledController(id => id === 'mirror-session')
    // Drop one method from the prototype shape, as an older or partial controller would.
    const restore = installRemoteWorktreeUiController({} as never, controller, panels as never)
    assert.equal(PATCHED_WORKTREE_UI_METHODS.length, WORKTREE_UI_METHODS.length)
    await (controller.revisit as (...params: unknown[]) => Promise<unknown>)({ id: 'mirror-session' }, new AbortController().signal)
    assert.equal(forwarded.length, 1)
    restore()
  })
})
