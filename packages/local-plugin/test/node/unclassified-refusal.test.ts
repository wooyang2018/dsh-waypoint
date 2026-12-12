/**
 * An operation nobody classified must fail loudly, not run locally.
 *
 * The policy table was a *transcription* of what the adapters do, not an input to
 * them: `policyFor()` had no production caller, and an Agent-addressed method no
 * adapter took fell through to the stock implementation. For a mirrored Session that
 * is the third outcome `namespace-policy.ts` opens with — the write succeeds here,
 * the host never learns about it, and the local copy drives behaviour in the
 * meantime. The startup warning named it and changed nothing; these cases are the
 * behaviour that replaces the warning.
 *
 * The scenario is the one the review named: DSH grows an operation on a namespace
 * this plugin already adapts (`job/restart` was the example), and no adapter claims
 * it. Before this, it ran locally. Now it refuses, with an error that says which
 * operation and where to do it instead.
 *
 * @module test/unclassified-refusal
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'

import { LocalError } from '../../src/errors.ts'
import { installUnclassifiedRefusals } from '../../src/remote/namespaces.ts'

/** One Typert descriptor, in the shape the installer reads. */
interface Descriptor {
  readonly namespace: string
  readonly method: string
  readonly scope?: { readonly context: string }
}

/**
 * A Host whose composition exposes the descriptors a case chooses.
 *
 * @param services namespace to service double.
 * @param descriptors what the Typert registry reports.
 * @returns the context, plus the warnings it collected.
 */
function host(services: Record<string, Record<string, unknown>>, descriptors: readonly Descriptor[]) {
  const warnings: string[] = []
  const ctx = {
    get: (name: string) => name === 'typert'
      ? { local: { list: () => descriptors } }
      : services[name],
    logger: {
      warn: (...args: unknown[]) => {
        let next = 1
        warnings.push(String(args[0]).replace(/%[sd]/g, () => String(args[next++])))
      },
      info() {},
      debug() {},
    },
  }
  return { ctx: ctx as unknown as Context, warnings }
}

/** One stock method: callable, and not this module's wrapper. */
const stock = (): string => 'ran locally'

describe('an unclassified operation on an adapted namespace', () => {
  it('refuses instead of running the local implementation', () => {
    // `job` is adapted (`list` and `follow` forward, `kill` refuses). A new
    // `restart` is in nobody's table, so before this it ran on this machine.
    const service = { list: stock, follow: stock, kill: stock, restart: stock }
    const { ctx, warnings } = host({ job: service }, [
      { namespace: 'job', method: 'list', scope: { context: 'agent' } },
      { namespace: 'job', method: 'follow', scope: { context: 'agent' } },
      { namespace: 'job', method: 'kill', scope: { context: 'agent' } },
      { namespace: 'job', method: 'restart', scope: { context: 'agent' } },
    ])
    const restore = installUnclassifiedRefusals(ctx)
    try {
      assert.throws(
        () => (service.restart as () => unknown)(),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'mirror/unsupported')
          assert.equal(error.retryable, false, 'a refusal must never invite a retry')
          assert.deepEqual(error.ui, { key: 'error.mirrorUnclassifiedOperation' })
          assert.match(error.message, /^job\/restart: /u, 'the message names the operation')
          return true
        },
      )
      assert.equal(warnings.length, 1, 'one line for the set, not one per endpoint')
      assert.match(warnings[0] ?? '', /refusing 1 unclassified Agent-addressed operation/u)
      assert.match(warnings[0] ?? '', /job\/restart/u)
    } finally { restore() }
  })

  it('leaves a method an adapter already replaced alone', () => {
    // The installer runs *after* the adapters, so a slot that is no longer the stock
    // function belongs to somebody else. The comparison is against the prototype,
    // because that is where the stock implementation still lives: an adapter assigns
    // an own property on the instance and leaves the prototype untouched.
    class JobService {
      list(): string { return 'stock list' }
      restart(): string { return 'stock restart' }
    }
    const service = new JobService()
    Object.defineProperty(service, 'restart', {
      value: () => 'forwarded by the job adapter',
      configurable: true,
      writable: true,
    })
    const { ctx } = host({ job: service as unknown as Record<string, unknown> }, [
      { namespace: 'job', method: 'restart', scope: { context: 'agent' } },
    ])
    const restore = installUnclassifiedRefusals(ctx)
    try {
      assert.equal(
        (service.restart as () => string)(),
        'forwarded by the job adapter',
        'the adapter\'s replacement survives',
      )
    } finally { restore() }
  })

  it('leaves a namespace no adapter has ever classified alone', () => {
    // A namespace this plugin has never heard of is reported by
    // `reportUnclassifiedNamespaces` instead. Refusing every method of it would
    // break surfaces that have nothing to do with mirrors — a plugin's own
    // Client-addressed namespace is the obvious case, and it is why the two mechanisms
    // report separately.
    const service = { doThing: stock }
    const { ctx, warnings } = host({ brandNew: service }, [
      { namespace: 'brandNew', method: 'doThing', scope: { context: 'agent' } },
    ])
    const restore = installUnclassifiedRefusals(ctx)
    try {
      assert.equal((service.doThing as () => string)(), 'ran locally')
      assert.deepEqual(warnings, [], 'nothing to refuse means nothing to say')
    } finally { restore() }
  })

  it('ignores a descriptor that is not Agent-addressed', () => {
    // The dangerous shape is an operation reached *through the façade Agent*. A
    // session-addressed or client-only one cannot arrive that way, so refusing it
    // would be noise over a path no mirror takes.
    const service = { restart: stock }
    const { ctx, warnings } = host({ job: service }, [
      { namespace: 'job', method: 'restart', scope: { context: 'session' } },
    ])
    const restore = installUnclassifiedRefusals(ctx)
    try {
      assert.equal((service.restart as () => string)(), 'ran locally')
      assert.deepEqual(warnings, [])
    } finally { restore() }
  })

  it('restores the stock method when the effect is torn down', () => {
    const service = { restart: stock }
    const { ctx } = host({ job: service }, [
      { namespace: 'job', method: 'restart', scope: { context: 'agent' } },
    ])
    const restore = installUnclassifiedRefusals(ctx)
    assert.throws(() => (service.restart as () => unknown)())
    restore()
    assert.equal((service.restart as () => string)(), 'ran locally', 'a restorer puts the stock method back')
  })

  it('does not wrap its own refusal when installed twice', () => {
    // The restorer makes a reinstall harmless, but a second pass without the marker
    // would wrap the wrapper and log the same refusal twice.
    const service = { restart: stock }
    const { ctx, warnings } = host({ job: service }, [
      { namespace: 'job', method: 'restart', scope: { context: 'agent' } },
    ])
    const first = installUnclassifiedRefusals(ctx)
    try {
      const second = installUnclassifiedRefusals(ctx)
      try {
        assert.equal(warnings.length, 1, 'the second pass recognises its own wrapper and says nothing')
        assert.throws(() => (service.restart as () => unknown)())
      } finally { second() }
    } finally { first() }
  })

  it('does nothing when the Host exposes no Typert registry', () => {
    // A composition without a registry has no Remote surface at all, which is not the
    // same fact as "every operation is unclassified".
    const ctx = {
      get: () => undefined,
      logger: { warn() {}, info() {}, debug() {} },
    } as unknown as Context
    const restore = installUnclassifiedRefusals(ctx)
    assert.equal(typeof restore, 'function')
    restore()
  })
})
