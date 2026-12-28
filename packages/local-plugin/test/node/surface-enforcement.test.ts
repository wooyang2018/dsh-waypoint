/**
 * Descriptor-driven fail-closed enforcement for mirrored-Session Remote surfaces.
 *
 * These cases use real Cordis services and real `replaceMethods` claims, not a
 * single hand-shaped prototype. The guard must follow the descriptor's actual
 * service key and implementation alias, leave proven-local calls transparent,
 * stop when an adapter claims a method, protect again when that adapter withdraws,
 * and re-evaluate when services or descriptors arrive or disappear.
 *
 * @module test/surface-enforcement
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'

import { LocalError } from '../../src/errors.ts'
import { replaceMethods } from '../../src/remote/install.ts'
import { MIRRORED_REFUSALS } from '../../src/remote/namespace-policy.ts'
import {
  installSurfaceEnforcement,
  type SurfaceDescriptor,
} from '../../src/remote/surface-enforcement.ts'

const MIRROR = 'session-mirror'
const LOCAL = 'session-local'

/** Minimal mutable registry matching the real Typert local registry's contract. */
function typertRegistry(initial: readonly SurfaceDescriptor[]) {
  const descriptors = new Map<string, SurfaceDescriptor>()
  const listeners = new Set<(change: { readonly kind: 'local'; readonly key: string }) => void>()
  for (const descriptor of initial) descriptors.set(`${descriptor.namespace}/${descriptor.method}`, descriptor)
  return {
    local: {
      get: (endpoint: string) => descriptors.get(endpoint),
      list: () => [...descriptors.values()],
      subscribe: (listener: (change: { readonly kind: 'local'; readonly key: string }) => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    set(descriptor: SurfaceDescriptor): void {
      const endpoint = `${descriptor.namespace}/${descriptor.method}`
      descriptors.set(endpoint, descriptor)
      for (const listener of [...listeners]) listener({ kind: 'local', key: endpoint })
    },
    remove(descriptor: SurfaceDescriptor): void {
      const endpoint = `${descriptor.namespace}/${descriptor.method}`
      descriptors.delete(endpoint)
      for (const listener of [...listeners]) listener({ kind: 'local', key: endpoint })
    },
    listenerCount: () => listeners.size,
  }
}

function mirrorsFor(...ids: string[]) {
  const set = new Set(ids)
  return { mirrorFor: (id: string) => (set.has(id) ? { hostId: 'host-a', remoteSessionId: `remote-${id}` } : undefined) }
}

/** A real Cordis Service whose methods expose this call-time state. */
class JobController extends Service {
  readonly calls: Array<{ readonly method: string; readonly invokedWith: string }> = []
  constructor(ctx: Context) { super(ctx, 'jobController') }
  list(this: JobController, _request: { readonly sessionId: string }): string {
    this.calls.push({ method: 'list', invokedWith: this.name })
    return 'stock-list'
  }
  async kill(this: JobController, request: { readonly sessionId: string }): Promise<string> {
    this.calls.push({ method: 'kill', invokedWith: this.name })
    return `stock-kill:${request.sessionId}`
  }
  restart(this: JobController, _request: { readonly sessionId: string }): string {
    this.calls.push({ method: 'restart', invokedWith: this.name })
    return 'stock-restart'
  }
}

function jobDescriptor(method: 'list' | 'kill' | 'restart', overrides: Partial<SurfaceDescriptor> = {}): SurfaceDescriptor {
  return {
    namespace: 'job',
    method,
    service: 'jobController',
    invocation: { kind: 'direct' },
    parameters: [{
      name: 'request',
      wire: 'request',
      source: 'json',
      codec: { jsonSchema: { type: 'object', properties: { sessionId: { type: 'string' } } } },
    }],
    ...overrides,
  }
}

function setup(initial: readonly SurfaceDescriptor[] = [
  jobDescriptor('list'),
  jobDescriptor('kill'),
  jobDescriptor('restart'),
], mirroredIds: readonly string[] = [MIRROR]) {
  const ctx = new Context()
  const jobs = new JobController(ctx)
  const typert = typertRegistry(initial)
  ctx.provide('typert' as never, typert as never)
  const restore = installSurfaceEnforcement(ctx, mirrorsFor(...mirroredIds))
  return { ctx, jobs, typert, restore }
}

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 15))

function isNamedRefusal(error: unknown, uiKey: string, operation?: string): boolean {
  assert.ok(error instanceof LocalError)
  assert.equal(error.code, 'mirror/unsupported')
  assert.equal(error.retryable, false)
  assert.deepEqual(error.ui, { key: uiKey })
  if (operation !== undefined) assert.match(error.message, new RegExp(`^${operation}: `))
  return true
}

describe('descriptor-driven surface enforcement', () => {
  it('uses the descriptor service key, not the wire namespace, and forwards only mirror calls to the guard', async () => {
    const { ctx, jobs, restore } = setup()
    try {
      assert.equal(ctx.get('job'), undefined, 'the wire namespace is not a Cordis service key')
      assert.equal(ctx.get('jobController').list({ sessionId: LOCAL }), 'stock-list')
      assert.throws(
        () => (ctx.get('jobController') as unknown as { list(request: unknown): unknown }).list({ sessionId: MIRROR }),
        error => error instanceof LocalError,
      )
      assert.equal(jobs.calls.length, 1, 'proven-local calls reach the stock implementation; a mirror does not')
      assert.equal(jobs.calls[0]?.invokedWith, 'jobController')
    } finally {
      restore()
    }
  })

  it('refuses an unclassified operation on an adapted namespace for a mirror, with a named UI key', () => {
    const { ctx, restore } = setup([
      { namespace: 'job', method: 'restart', service: 'jobController', parameters: [{
        name: 'request', wire: 'request', source: 'json',
        codec: { jsonSchema: { type: 'object', properties: { sessionId: { type: 'string' } } } },
      }] },
    ])
    try {
      assert.throws(
        () => (ctx.get('jobController') as unknown as { restart(request: unknown): unknown }).restart({ sessionId: MIRROR }),
        error => isNamedRefusal(error, 'error.mirrorUnclassifiedOperation', 'job/restart'),
      )
    } finally {
      restore()
    }
  })

  it('preserves sync throw, promises, generators and async-generator shapes', async () => {
    class Shapes extends Service {
      constructor(ctx: Context) { super(ctx, 'shapes') }
      sync(_request: { readonly sessionId: string }): string { return 'sync-stock' }
      async promise(_request: { readonly sessionId: string }): Promise<string> { return 'promise-stock' }
      *syncStream(_request: { readonly sessionId: string }): Generator<string> { yield 'sync-frame' }
      async *asyncStream(_request: { readonly sessionId: string }): AsyncGenerator<string> { yield 'async-frame' }
    }
    const ctx = new Context()
    new Shapes(ctx)
    const typert = typertRegistry([])
    ctx.provide('typert' as never, typert as never)
    const parameter = { name: 'request', wire: 'request', source: 'json', codec: { jsonSchema: { type: 'object', properties: { sessionId: { type: 'string' } } } } }
    for (const [method, policy] of [['sync', 'forward'], ['promise', 'forward'], ['syncStream', 'forward'], ['asyncStream', 'refuse']] as const) {
      typert.set({
        namespace: 'shapes',
        method,
        service: 'shapes',
        ...(policy === 'refuse' || method.endsWith('Stream') ? { mode: 'stream' } : {}),
        parameters: [parameter],
      } as SurfaceDescriptor)
    }
    // Add a declared namespace default and explicit refuse entry for these operations.
    const restore = installSurfaceEnforcement(ctx, mirrorsFor(MIRROR))
    try {
      const shapes = ctx.get('shapes') as unknown as {
        sync(args: unknown): unknown
        promise(args: unknown): unknown
        syncStream(args: unknown): IterableIterator<string>
        asyncStream(args: unknown): AsyncIterableIterator<string>
      }
      // `shapes` has no namespace policy, so addressable operations are guarded
      // as unclassified; sync refusal is still a synchronous throw.
      assert.throws(() => shapes.sync({ sessionId: MIRROR }), error => error instanceof LocalError)
      const rejected = shapes.promise({ sessionId: MIRROR })
      assert.equal(rejected instanceof Promise, true, 'an async stock method still answers a rejected promise')
      await assert.rejects(rejected as Promise<unknown>, error => error instanceof LocalError)
      assert.equal(shapes.sync({ sessionId: LOCAL }), 'sync-stock')
      assert.equal(await (shapes.promise({ sessionId: LOCAL }) as Promise<unknown>), 'promise-stock')
      const syncIterator = shapes.syncStream({ sessionId: MIRROR })
      assert.throws(() => syncIterator.next(), error => error instanceof LocalError)
      const asyncIterator = shapes.asyncStream({ sessionId: MIRROR })
      await assert.rejects(asyncIterator.next(), error => error instanceof LocalError)
      const localSyncFrames = [...shapes.syncStream({ sessionId: LOCAL })]
      assert.deepEqual(localSyncFrames, ['sync-frame'])
      const localAsyncFrames: string[] = []
      for await (const frame of shapes.asyncStream({ sessionId: LOCAL })) localAsyncFrames.push(frame)
      assert.deepEqual(localAsyncFrames, ['async-frame'])
    } finally {
      restore()
    }
  })

  it('refuses a declared refusal with its table message and UI key', () => {
    const { ctx, restore } = setup([
      {
        namespace: 'subagents',
        method: 'selectModelByUser',
        service: 'subagents',
        parameters: [{
          name: 'request',
          wire: 'request',
          source: 'json',
          codec: { jsonSchema: { type: 'object', properties: { childSessionId: { type: 'string' } } } },
        }],
      },
    ])
    try {
      const before = ctx.get('subagents')
      assert.equal(before, undefined, 'the guard must not invent a missing service')
    } finally {
      restore()
    }
    // The descriptor's real service is `subagents`; when that service exists but
    // the adapter is absent, the declared refusal must hold for a mirrored child.
    class Subagents extends Service {
      constructor(ctx: Context) { super(ctx, 'subagents') }
      selectModelByUser(_request: unknown): Promise<string> { return Promise.resolve('local-choice') }
    }
    const ctx2 = new Context()
    new Subagents(ctx2)
    const typert2 = typertRegistry([{
      namespace: 'subagents',
      method: 'selectModelByUser',
      service: 'subagents',
      parameters: [{
        name: 'request',
        wire: 'request',
        source: 'json',
        codec: { jsonSchema: { type: 'object', properties: { childSessionId: { type: 'string' } } } },
      }],
    }])
    ctx2.provide('typert' as never, typert2 as never)
    const childMirror = 'child-mirror'
    const restore2 = installSurfaceEnforcement(ctx2, mirrorsFor(childMirror))
    try {
      const subagents = ctx2.get('subagents') as unknown as { selectModelByUser(request: unknown): Promise<unknown> }
      assert.throws(
        () => { void subagents.selectModelByUser({ childSessionId: childMirror }) },
        error => isNamedRefusal(error, MIRRORED_REFUSALS['subagents/selectModelByUser'].ui, 'subagents/selectModelByUser'),
      )
      assert.equal(subagents.selectModelByUser({ childSessionId: 'local-child' }) instanceof Promise, true)
    } finally {
      restore2()
    }
  })

  it('keeps local calls transparent and only acts on the proven mirror', async () => {
    const { ctx, jobs, restore } = setup([jobDescriptor('kill')])
    try {
      const controller = ctx.get('jobController') as unknown as { kill(request: { sessionId: string }): Promise<string> }
      assert.equal(await controller.kill({ sessionId: LOCAL }), `stock-kill:${LOCAL}`)
      await assert.rejects(async () => await controller.kill({ sessionId: MIRROR }), error => isNamedRefusal(error, 'error.mirrorUnsupported', 'job/kill'))
      assert.equal(jobs.calls.length, 1)
    } finally {
      restore()
    }
  })

  it('preserves implementation aliases and the original receiver', async () => {
    class Alias extends Service {
      readonly calls: string[] = []
      constructor(ctx: Context) { super(ctx, 'aliasService') }
      inner(this: Alias, _request: { readonly sessionId: string }): Promise<string> {
        this.calls.push(this.name)
        return Promise.resolve('stock-alias')
      }
      wire(request: { readonly sessionId: string }): Promise<string> { return this.inner(request) }
    }
    const ctx = new Context()
    const alias = new Alias(ctx)
    const typert = typertRegistry([{
      namespace: 'session',
      method: 'fork',
      service: 'aliasService',
      implementation: 'inner',
      parameters: [{ name: 'request', wire: 'request', source: 'json', codec: { jsonSchema: { type: 'object', properties: { sessionId: { type: 'string' } } } } }],
    }])
    ctx.provide('typert' as never, typert as never)
    const restore = installSurfaceEnforcement(ctx, mirrorsFor(MIRROR))
    try {
      const service = ctx.get('aliasService') as unknown as { wire(request: unknown): Promise<unknown>; inner(request: unknown): Promise<unknown> }
      assert.equal(await service.inner({ sessionId: LOCAL }), 'stock-alias')
      await assert.rejects(async () => await service.inner({ sessionId: MIRROR }), error => error instanceof LocalError)
      assert.throws(
        () => service.wire({ sessionId: MIRROR }),
        error => error instanceof LocalError,
        'the guarded alias throws through the stock synchronous wrapper',
      )
      assert.deepEqual(alias.calls, ['aliasService'])
    } finally {
      restore()
    }
  })

  it('keeps an adapter claim transparent and becomes effective when the adapter withdraws', async () => {
    const ctx = new Context()
    const jobs = new JobController(ctx)
    const typert = typertRegistry([jobDescriptor('list')])
    ctx.provide('typert' as never, typert as never)
    let forwarded = 0
    const restoreAdapter = replaceMethods(jobs, {
      list: function (this: JobController, _request: { readonly sessionId: string }): string {
        forwarded += 1
        return this.name
      },
    })
    const restoreGuard = installSurfaceEnforcement(ctx, mirrorsFor(MIRROR))
    try {
      const controller = ctx.get('jobController') as unknown as { list(request: { readonly sessionId: string }): string }
      assert.equal(controller.list({ sessionId: MIRROR }), 'jobController')
      assert.equal(forwarded, 1)
      restoreAdapter()
      await tick()
      assert.throws(() => controller.list({ sessionId: MIRROR }), error => isNamedRefusal(error, 'error.mirrorUnsupported', 'job/list'))
      assert.equal(controller.list({ sessionId: LOCAL }), 'stock-list', 'the original method is back and still used for local targets')
    } finally {
      restoreGuard()
    }
  })

  it('lets a later adapter delegate back to the guard without re-classifying its draft branch as a mirror failure', async () => {
    const ctx = new Context()
    const jobs = new JobController(ctx)
    const typert = typertRegistry([jobDescriptor('list')])
    ctx.provide('typert' as never, typert as never)
    // A draft-like mirror id is present in the registry but the adapter chooses
    // to handle it locally and delegates to the original implementation.
    const DRAFT = 'session-draft'
    const restoreGuard = installSurfaceEnforcement(ctx, mirrorsFor(MIRROR, DRAFT))
    try {
      const before = ctx.get('jobController') as unknown as { list(request: { readonly sessionId: string }): string }
      // The guard is already installed below the adapter.
      assert.throws(() => before.list({ sessionId: DRAFT }), error => error instanceof LocalError)
      const captured = jobs.list
      const restoreAdapter = replaceMethods(jobs, {
        list: function (this: JobController, request: { readonly sessionId: string }): string {
          // The adapter decides drafts are its own local business and delegates.
          if (request.sessionId === DRAFT) return Reflect.apply(captured, this, [request]) as string
          return 'adapter-handled'
        },
      })
      try {
        const live = ctx.get('jobController') as unknown as { list(request: { readonly sessionId: string }): string }
        assert.equal(live.list({ sessionId: DRAFT }), 'stock-list', 'the adapter delegate passes through the guard')
        assert.equal(live.list({ sessionId: MIRROR }), 'adapter-handled')
        restoreAdapter()
        await tick()
        assert.throws(() => live.list({ sessionId: DRAFT }), error => error instanceof LocalError)
      } finally {
        restoreAdapter()
      }
    } finally {
      restoreGuard()
    }
  })

  it('installs once for duplicate and late descriptors, and follows service replacement', async () => {
    const ctx = new Context()
    const first = ctx.provide('jobController' as never, {
      list: (_request: { readonly sessionId: string }): string => 'first-list',
      kill: async (request: { readonly sessionId: string }): Promise<string> => `first-kill:${request.sessionId}`,
      restart: (_request: { readonly sessionId: string }): string => 'first-restart',
    } as never) as unknown as () => Promise<void>
    const typert = typertRegistry([jobDescriptor('kill')])
    ctx.provide('typert' as never, typert as never)
    const restore = installSurfaceEnforcement(ctx, mirrorsFor(MIRROR))
    try {
      typert.set(jobDescriptor('kill'))
      typert.set(jobDescriptor('kill'))
      await tick()
      const controller = ctx.get('jobController') as unknown as { kill(request: { sessionId: string }): Promise<string> }
      await assert.rejects(async () => await controller.kill({ sessionId: MIRROR }), error => error instanceof LocalError)
      // A late provider replaces the binding after the old one is disposed.
      await Promise.resolve(first())
      ctx.provide('jobController' as never, {
        list: (_request: { readonly sessionId: string }): string => 'second-list',
        kill: async (request: { readonly sessionId: string }): Promise<string> => `second-kill:${request.sessionId}`,
        restart: (_request: { readonly sessionId: string }): string => 'second-restart',
      } as never)
      await tick()
      const successor = ctx.get('jobController') as unknown as { kill(request: { sessionId: string }): Promise<string> }
      await assert.rejects(async () => await successor.kill({ sessionId: MIRROR }), error => error instanceof LocalError)
      assert.equal(await (successor.kill({ sessionId: LOCAL })), `second-kill:${LOCAL}`)
    } finally {
      restore()
    }
  })

  it('ends a tool-results watch stream for mirrors instead of throwing', async () => {
    const ctx = new Context()
    const typert = typertRegistry([],)
    typert.set({
      namespace: 'toolResults',
      method: 'watch',
      service: 'sessionToolResults',
      mode: 'stream',
      parameters: [{
        name: 'request', wire: 'request', source: 'json', codec: { jsonSchema: { type: 'object', properties: { sessionId: { type: 'string' } } } },
      }],
    })
    class ToolResults extends Service {
      constructor(ctx: Context) { super(ctx, 'sessionToolResults') }
      watch(_request: { readonly sessionId: string }, _signal: AbortSignal): AsyncIterable<string> {
        return (async function* () { yield 'live' })()
      }
    }
    new ToolResults(ctx)
    ctx.provide('typert' as never, typert as never)
    const restore = installSurfaceEnforcement(ctx, mirrorsFor(MIRROR))
    try {
      const results = ctx.get('sessionToolResults') as unknown as { watch(request: { readonly sessionId: string }, signal: AbortSignal): AsyncIterable<string> }
      const frames: string[] = []
      for await (const frame of results.watch({ sessionId: MIRROR }, new AbortController().signal)) frames.push(frame)
      assert.deepEqual(frames, [], 'a mirrored live-value stream ends without inventing frames')
      const local: string[] = []
      for await (const frame of results.watch({ sessionId: LOCAL }, new AbortController().signal)) local.push(frame)
      assert.deepEqual(local, ['live'])
    } finally {
      restore()
    }
  })

  it('stops following descriptors and restores the stock method when torn down', async () => {
    const ctx = new Context()
    new JobController(ctx)
    const typert = typertRegistry([jobDescriptor('list')])
    ctx.provide('typert' as never, typert as never)
    const guard = installSurfaceEnforcement(ctx, mirrorsFor(MIRROR))
    const controller = ctx.get('jobController') as unknown as { list(request: { sessionId: string }): string }
    assert.throws(() => controller.list({ sessionId: MIRROR }), error => error instanceof LocalError)
    guard()
    assert.equal(controller.list({ sessionId: MIRROR }), 'stock-list')
    assert.equal(typert.listenerCount(), 0, 'the Typert descriptor subscription is removed on teardown')
    typert.set(jobDescriptor('restart'))
    await tick()
    assert.equal(controller.list({ sessionId: MIRROR }), 'stock-list')
  })

  it('preserves a real Cordis Service across guard install, adapter overlay, and adapter withdrawal', async () => {
    class Controller extends Service {
      readonly calls: string[] = []
      constructor(ctx: Context) { super(ctx, 'sessionController') }
      async rename(request: { readonly sessionId: string; readonly title: string }): Promise<string> {
        this.calls.push(`rename:${request.sessionId}:${request.title}`)
        return `local:${request.title}`
      }
    }
    const ctx = new Context()
    const controller = new Controller(ctx)
    const typert = typertRegistry([{
      namespace: 'session',
      method: 'rename',
      service: 'sessionController',
      parameters: [{
        name: 'request', wire: 'request', source: 'json',
        codec: { jsonSchema: { type: 'object', properties: { sessionId: { type: 'string' }, title: { type: 'string' } } } },
      }],
    }])
    ctx.provide('typert' as never, typert as never)
    const restoreGuard = installSurfaceEnforcement(ctx, mirrorsFor(MIRROR))
    try {
      const live = ctx.get('sessionController') as unknown as { rename(request: { sessionId: string; title: string }): Promise<string> }
      // Guard first: an adapter that installs later must still be able to
      // capture the guarded method and replace it; its claims make the guard pass.
      const captured = controller.rename.bind(controller)
      const restoreAdapter = replaceMethods(controller, {
        async rename(request: { readonly sessionId: string; readonly title: string }): Promise<string> {
          if (request.sessionId === LOCAL) return await captured(request)
          return `remote:${request.title}`
        },
      })
      try {
        assert.equal(await live.rename({ sessionId: LOCAL, title: 'Local' }), 'local:Local')
        assert.equal(await live.rename({ sessionId: MIRROR, title: 'Remote' }), 'remote:Remote')
      } finally {
        restoreAdapter()
      }
      await tick()
      await assert.rejects(
        async () => await live.rename({ sessionId: MIRROR, title: 'Gone' }),
        error => isNamedRefusal(error, 'error.mirrorUnsupported', 'session/rename'),
      )
      assert.equal(await live.rename({ sessionId: LOCAL, title: 'Still local' }), 'local:Still local')
      assert.deepEqual(controller.calls, ['rename:session-local:Local', 'rename:session-local:Still local'])
    } finally {
      restoreGuard()
    }
  })

  it('follows a real ctx.inject adapter that installs after the guard and a late-provided service', async () => {
    const ctx = new Context()
    const typert = typertRegistry([jobDescriptor('kill')])
    ctx.provide('typert' as never, typert as never)
    const restoreGuard = installSurfaceEnforcement(ctx, mirrorsFor(MIRROR))
    try {
      assert.equal(ctx.get('jobController'), undefined, 'the service has not mounted yet')
      const order: string[] = []
      let restoreAdapter: (() => void) | undefined
      ctx.inject(['jobController'], child => {
        child.effect(() => {
          const live = child.get('jobController') as unknown as {
            kill(request: { readonly sessionId: string }): Promise<string>
          }
          order.push('adapter')
          restoreAdapter = replaceMethods(live as unknown as object, {
            kill: async (request: { readonly sessionId: string }) =>
              request.sessionId === MIRROR ? 'adapter-forwarded' : `adapter-local:${request.sessionId}`,
          })
          return () => { restoreAdapter?.() }
        })
      })
      new JobController(ctx)
      await tick()
      assert.deepEqual(order, ['adapter'])
      const live = ctx.get('jobController') as unknown as { kill(request: { readonly sessionId: string }): Promise<string> }
      assert.equal(await live.kill({ sessionId: MIRROR }), 'adapter-forwarded')
      assert.equal(await live.kill({ sessionId: LOCAL }), `adapter-local:${LOCAL}`)
      restoreAdapter?.()
      await tick()
      await assert.rejects(async () => await live.kill({ sessionId: MIRROR }), error => error instanceof LocalError)
      assert.equal(await live.kill({ sessionId: LOCAL }), `stock-kill:${LOCAL}`)
    } finally {
      restoreGuard()
    }
  })

  it('installs the guard when a descriptor arrives after the service is already live', async () => {
    const ctx = new Context()
    new JobController(ctx)
    const typert = typertRegistry([])
    ctx.provide('typert' as never, typert as never)
    const restore = installSurfaceEnforcement(ctx, mirrorsFor(MIRROR))
    try {
      const live = ctx.get('jobController') as unknown as { restart(request: { readonly sessionId: string }): string }
      assert.equal(live.restart({ sessionId: MIRROR }), 'stock-restart', 'before the descriptor exists the guard does nothing')
      typert.set(jobDescriptor('restart'))
      await tick()
      assert.throws(() => live.restart({ sessionId: MIRROR }), error => error instanceof LocalError)
      assert.equal(live.restart({ sessionId: LOCAL }), 'stock-restart')
    } finally {
      restore()
    }
  })
})
