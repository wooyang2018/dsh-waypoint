/**
 * The Session-scoped native Forge gateway methods are routed by one table.
 *
 * These are call-receiver doubles in the shape of the generated controller,
 * not the official controller itself. Here every local call retains its
 * call-time `this`, and every mirrored call reaches the remote adapter without
 * touching the stock method. The rc5 descriptor gate proves the shape.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FORGE_PANEL_METHODS, type ForgePanelMethod, type ForgePanelMethodSpec } from '@dsh-waypoint/protocol'
import { installRemoteForgeController, PATCHED_FORGE_METHODS } from '../../src/remote/forge-controller.ts'

interface Forwarded {
  readonly id: string
  readonly method: ForgePanelMethod
  readonly args: Readonly<Record<string, unknown>>
  readonly signal: AbortSignal | undefined
}

function doubledController(owns: (id: string, method: ForgePanelMethod) => boolean) {
  const stockCalls: Array<{ readonly method: ForgePanelMethod | 'hostReadiness'; readonly args: readonly unknown[]; readonly receiver: unknown }> = []
  const forwarded: Forwarded[] = []
  const prototype: Record<string, unknown> = {
    // A global method outside the table never has a replacement installed.
    hostReadiness: function (this: unknown, ...args: unknown[]) {
      stockCalls.push({ method: 'hostReadiness', args, receiver: this })
      return Promise.resolve(null)
    },
  }
  for (const spec of FORGE_PANEL_METHODS) {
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
  const controller = Object.create(prototype) as Record<string, (...args: unknown[]) => any> & { hostReadiness: (...args: unknown[]) => unknown }
  const panels = {
    owns,
    call: async (id: string, method: ForgePanelMethod, args: Readonly<Record<string, unknown>>, signal?: AbortSignal) => {
      forwarded.push({ id, method, args, signal })
      return method === 'worktreeCleanup' ? null : undefined
    },
    async *watch(id: string, method: ForgePanelMethod, args: Readonly<Record<string, unknown>>, signal: AbortSignal) {
      forwarded.push({ id, method, args, signal })
      // Two distinct frames, including null and scalars: no local translation.
      yield { method, frames: true }
      yield null
    },
  }
  const originals = Object.fromEntries(FORGE_PANEL_METHODS.map(spec => [spec.name, prototype[spec.name]]))
  return { controller, originals, stockCalls, forwarded, panels }
}

function invocation(spec: ForgePanelMethodSpec, first: unknown, signal: AbortSignal): unknown[] {
  // Distinct values also catch accidental coercion or the substitution of
  // defaults: JSON null, boolean false, an empty string, zero and structured data.
  const values: readonly unknown[] = [null, false, '', 0, { nested: [true, null] }, 'head', [], { value: 'x' }, undefined, null]
  return [first, ...spec.fields.map((_, index) => values[index]), ...(spec.name === 'worktreeCleanup' ? [] : [signal])]
}

describe('native Forge gateway routing', () => {
  it('patches exactly the protocol table and restores each original descriptor once', () => {
    const doubled = doubledController(() => true)
    assert.deepEqual(PATCHED_FORGE_METHODS, FORGE_PANEL_METHODS.map(spec => spec.name))
    const restore = installRemoteForgeController({} as never, doubled.controller, doubled.panels as never)
    for (const name of PATCHED_FORGE_METHODS) {
      assert.notEqual(doubled.controller[name], doubled.originals[name])
      assert.equal(Object.hasOwn(doubled.controller, name), true)
    }
    assert.equal(doubled.controller.hostReadiness, doubled.controller.hostReadiness)
    assert.equal(Object.hasOwn(doubled.controller, 'hostReadiness'), false)
    restore()
    restore()
    for (const name of PATCHED_FORGE_METHODS) {
      assert.equal(doubled.controller[name], doubled.originals[name])
      assert.equal(Object.hasOwn(doubled.controller, name), false)
    }
    assert.equal(Object.hasOwn(doubled.controller, 'hostReadiness'), false)
  })

  it('calls the stock method for every non-mirror Session, retaining the per-call receiver and exact arguments', async () => {
    const doubled = doubledController(() => false)
    const restore = installRemoteForgeController({} as never, doubled.controller, doubled.panels as never)
    try {
      for (const spec of FORGE_PANEL_METHODS) {
        const receiver = { id: 'local', invocation: { call: spec.name } }
        // Both the generated Session object and the native direct SessionId are accepted.
        const first = spec.name === 'worktreeCleanup' || spec.name === 'refresh' || spec.name === 'revisit' || spec.name === 'reviewStage'
          ? 'local-session'
          : { id: 'local-session' }
        const signal = new AbortController().signal
        const input = invocation(spec, first, signal)
        const method = doubled.controller[spec.name]!
        if (spec.mode === 'call') {
          const result = await Reflect.apply(method, receiver, input)
          assert.deepEqual(result, { local: spec.name, receiver })
        } else {
          const frames: unknown[] = []
          for await (const frame of Reflect.apply(method, receiver, input)) frames.push(frame)
          assert.deepEqual(frames, [{ local: spec.name }])
        }
        assert.deepEqual(doubled.stockCalls.at(-1), { method: spec.name, args: input, receiver })
      }
      const rootReceiver = { root: true }
      await doubled.controller.hostReadiness.call(rootReceiver, 'anything')
      assert.equal(doubled.stockCalls.at(-1)?.receiver, rootReceiver)
      assert.deepEqual(doubled.forwarded, [])
    } finally {
      restore()
    }
  })

  it('routes every mirrored wire method with exact fields and cancellation, never touching native', async () => {
    const doubled = doubledController((id, _method) => id === 'mirror')
    const restore = installRemoteForgeController({} as never, doubled.controller, doubled.panels as never)
    try {
      for (const spec of FORGE_PANEL_METHODS) {
        const signal = new AbortController().signal
      const input = invocation(spec, { id: 'mirror', own: true }, signal)
        const expected: Record<string, unknown> = {}
        spec.fields.forEach((field, index) => {
          const value = input[index + 1]
          if (value !== undefined) expected[field] = value
        })
        const method = doubled.controller[spec.name]!
        if (spec.mode === 'call') {
          const result = await method(...input)
          assert.equal(result, spec.name === 'worktreeCleanup' ? null : undefined)
        } else {
          const frames: unknown[] = []
          for await (const frame of method(...input)) frames.push(frame)
          assert.deepEqual(frames, [{ method: spec.name, frames: true }, null])
        }
        assert.deepEqual(doubled.forwarded.at(-1), {
          id: 'mirror',
          method: spec.name,
          args: expected,
          // Only worktreeCleanup's generated method has no cancellation.
          signal: spec.name === 'worktreeCleanup' ? undefined : signal,
        })
      }
      assert.deepEqual(doubled.stockCalls, [])
    } finally { restore() }
  })

  it('passes an absent optional field as absent, and carries later null/false fields explicitly', async () => {
    const doubled = doubledController(() => true)
    const restore = installRemoteForgeController({} as never, doubled.controller, doubled.panels as never)
    try {
      const signal = new AbortController().signal
      // changeRequestReview: url, headSha, fresh. Optional trailing fresh is
      // omitted by the generated invocation; this is not `fresh: undefined` JSON.
      await doubled.controller.changeRequestReview!({ id: 'mirror' }, null, false, signal)
      assert.deepEqual(doubled.forwarded.at(-1)?.args, { url: null, headSha: false })
      // direct worktreeCleanup receives a native null revision, not a default.
      assert.equal(await doubled.controller.worktreeCleanup!('mirror', null), null)
      assert.deepEqual(doubled.forwarded.at(-1)?.args, { revision: null })
    } finally { restore() }
  })

  it('uses both Session id and method for ownership, so an archived receipt only reaches cleanup', async () => {
    const doubled = doubledController((id, method) => id === 'mirror' || (id === 'archived' && method === 'worktreeCleanup'))
    const restore = installRemoteForgeController({} as never, doubled.controller, doubled.panels as never)
    try {
      const signal = new AbortController().signal
      assert.equal(await doubled.controller.worktreeCleanup!({ id: 'archived' }, 7), null)
      assert.deepEqual(doubled.forwarded.at(-1), { id: 'archived', method: 'worktreeCleanup', args: { revision: 7 }, signal: undefined })
      const partial = { id: 'archived', own: true }
      const receiver = { id: 'gateway-call-view', invocation: { method: 'refresh' } }
      const result = await Reflect.apply(doubled.controller.refresh!, receiver, [partial, signal])
      assert.equal(doubled.stockCalls.at(-1)?.method, 'refresh')
      assert.equal(result.receiver, receiver)
      assert.equal(doubled.stockCalls.at(-1)?.receiver, receiver)
      // A string id with no mapping also stays stock.
      await doubled.controller.worktreeCleanup!('unknown', null)
      assert.equal(doubled.stockCalls.at(-1)?.method, 'worktreeCleanup')
      assert.equal(doubled.stockCalls.at(-1)?.args.length, 2)
    } finally { restore() }
  })

  it('still forwards a mirror when the local controller lacks a protocol method, and keeps local calls failing like stock', async () => {
    const doubled = doubledController(() => false)
    // An older/partial native controller missing one call and one watch method.
    const prototype = Object.getPrototypeOf(doubled.controller) as Record<string, unknown>
    delete prototype['refresh']
    delete prototype['follow']
    const panels = {
      ...doubled.panels,
      owns: (id: string) => id === 'mirror',
    }
    const restore = installRemoteForgeController({} as never, doubled.controller, panels as never)
    try {
      assert.equal(Object.hasOwn(doubled.controller, 'refresh'), true)
      assert.equal(Object.hasOwn(doubled.controller, 'follow'), true)
      const signal = new AbortController().signal
      // The mirrored call still reaches the remote Host rather than dying on
      // this machine's missing method.
      await doubled.controller.refresh!({ id: 'mirror' }, signal)
      assert.deepEqual(doubled.forwarded.at(-1), { id: 'mirror', method: 'refresh', args: {}, signal })
      const frames: unknown[] = []
      for await (const frame of doubled.controller.follow!({ id: 'mirror' }, signal)) frames.push(frame)
      assert.equal(frames.length, 2)
      assert.deepEqual(doubled.forwarded.at(-1), { id: 'mirror', method: 'follow', args: {}, signal })
      // A local call fails as it would have without the installer: no silent
      // invented implementation was left behind for a missing stock method.
      await assert.rejects(async () => await doubled.controller.refresh!({ id: 'local' }, signal), TypeError)
      await assert.rejects(async () => {
        for await (const _frame of doubled.controller.follow!({ id: 'local' }, signal)) void _frame
      }, TypeError)
    } finally {
      restore()
    }
    assert.equal(Object.hasOwn(doubled.controller, 'refresh'), false, 'restore deletes the method that did not exist')
    assert.equal(Object.hasOwn(doubled.controller, 'follow'), false)
  })
})
