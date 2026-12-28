/**
 * A failed file watch must be visible and must back off.
 *
 * `watchAgent` wrapped its stream in `catch {}` and slept a flat two seconds, so
 * a revoked token or an agent that lost the `file.watch` capability produced one
 * request every two seconds forever and told nobody: the change card and the
 * document preview simply stopped updating. The cases below drive the generator
 * with fake timers, so the retry ladder is asserted without waiting for it.
 */
import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import { LocalError } from '../../src/errors.ts'
import { installRemoteWorkspaceFiles } from '../../src/remote/files.ts'

const anchor = process.platform === 'win32' ? 'C:\\tmp\\dshwp-anchor' : '/tmp/dshwp-anchor'

/** Let the generator reach whatever it is awaiting before a timer is advanced. */
function settle(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

function fixture(client: { followFileChanges(path: string, signal: AbortSignal): AsyncIterable<unknown> }) {
  const warnings: string[] = []
  const debugLines: string[] = []
  const service = {
    async read(_scope: unknown, _location: unknown, _range?: unknown, _signal?: AbortSignal) { throw new Error('unused') },
    async readBytes(_scope: unknown, _location: unknown, _options?: unknown, _signal?: AbortSignal) { throw new Error('unused') },
    async stat(_scope: unknown, _location: unknown, _signal?: AbortSignal) { throw new Error('unused') },
    async list(_scope: unknown, _location: unknown, _signal?: AbortSignal) { throw new Error('unused') },
    async *changes(_scope: unknown, _location: unknown, _signal: AbortSignal) { throw new Error('unused') },
    async search(_scope: unknown, _location: unknown, _request?: unknown, _signal?: AbortSignal) { return { matches: [] } },
  }
  const hosts = { supportsAgent: () => true, agentFor: () => client }
  const mirrors = {
    remoteFileContext: (path: string) => path === anchor || path.startsWith(`${anchor}/`) || path.startsWith(`${anchor}\\`)
      ? { hostId: 'h', remoteRoot: '/remote', anchor }
      : undefined,
  }
  const ctx = {
    get: () => service,
    logger: {
      warn: (message: unknown, ...args: unknown[]) => { warnings.push([message, ...args].map(String).join(' ')) },
      debug: (message: unknown, ...args: unknown[]) => { debugLines.push([message, ...args].map(String).join(' ')) },
      info() {},
    },
  }
  installRemoteWorkspaceFiles(ctx as never, mirrors as never, hosts as never)
  return {
    changes: (signal: AbortSignal) => service.changes({ workspaceRoot: anchor }, { path: 'a.txt' }, signal),
    warnings,
    debugLines,
  }
}

describe('remote file watch retries', () => {
  it('backs off after a failed stream and reports the failure once', async () => {
    mock.timers.enable({ apis: ['setTimeout'], now: 0 })
    let attempts = 0
    const client = {
      // eslint-disable-next-line require-yield
      async *followFileChanges(): AsyncIterable<never> {
        attempts += 1
        throw new LocalError('agent/unavailable', 'remote agent request failed')
      },
    }
    const { changes, warnings, debugLines } = fixture(client)
    const controller = new AbortController()
    try {
      const iterator = changes(controller.signal)[Symbol.asyncIterator]()
      const pending = iterator.next()
      await settle()
      assert.equal(attempts, 1, 'the first attempt runs immediately')
      assert.equal(warnings.length, 1, 'a silent watch failure is what this case exists to stop')
      assert.match(warnings[0] ?? '', /watching .* failed/)

      mock.timers.tick(2_000)
      await settle()
      assert.equal(attempts, 2)
      assert.equal(warnings.length, 1, 'the same failure is not repeated at warn level')
      assert.equal(debugLines.length, 1)

      // The ladder doubles: 2 s, then 4 s, then 8 s.
      mock.timers.tick(3_999)
      await settle()
      assert.equal(attempts, 2, 'the second wait is longer than the first')
      mock.timers.tick(1)
      await settle()
      assert.equal(attempts, 3)
      mock.timers.tick(7_999)
      await settle()
      assert.equal(attempts, 3)
      mock.timers.tick(1)
      await settle()
      assert.equal(attempts, 4)

      controller.abort()
      mock.timers.tick(60_000)
      await settle()
      assert.equal((await pending).done, true)
    } finally {
      controller.abort()
      mock.timers.reset()
    }
  })

  it('gives up the backoff sleep as soon as the watch is aborted', async () => {
    // The retry ladder ends at thirty seconds and the sleep ignored the signal, so
    // closing the file tree mid-backoff left a timer holding the generator — and the
    // agent client with it — alive for up to half a minute after the consumer had
    // gone. Nothing observed the result, which is why it survived: the panel simply
    // stops updating, and a closed panel looks like the same thing.
    //
    // The assertion is that no timer tick is needed at all. The previous shape
    // required one: `mock.timers.tick(60_000)` above is what the uninterruptible
    // sleep forced every aborting case to do.
    mock.timers.enable({ apis: ['setTimeout'], now: 0 })
    let attempts = 0
    const client = {
      // eslint-disable-next-line require-yield
      async *followFileChanges(): AsyncIterable<never> {
        attempts += 1
        throw new LocalError('agent/unavailable', 'remote agent request failed')
      },
    }
    const { changes } = fixture(client)
    const controller = new AbortController()
    try {
      const iterator = changes(controller.signal)[Symbol.asyncIterator]()
      const pending = iterator.next()
      await settle()
      assert.equal(attempts, 1, 'the first attempt runs and fails')
      // The generator is now inside the 2 s backoff wait.
      controller.abort()
      await settle()
      assert.equal((await pending).done, true, 'the abort ended the stream without a timer tick')
      assert.equal(attempts, 1, 'and no further attempt was made')
    } finally {
      controller.abort()
      mock.timers.reset()
    }
  })

  it('ends the watch on a failure that a retry cannot change', async () => {
    mock.timers.enable({ apis: ['setTimeout'], now: 0 })
    let attempts = 0
    const permanent = new LocalError('agent/unavailable', 'remote agent does not advertise file.watch; reinstall it', {
      retryable: false,
    })
    const client = {
      // eslint-disable-next-line require-yield
      async *followFileChanges(): AsyncIterable<never> {
        attempts += 1
        throw permanent
      },
    }
    const { changes } = fixture(client)
    const controller = new AbortController()
    try {
      const iterator = changes(controller.signal)[Symbol.asyncIterator]()
      await assert.rejects(
        () => iterator.next(),
        (error: unknown) => {
          const failure = error as { isDSHRemoteError?: unknown; code?: unknown; cause?: unknown }
          return failure.isDSHRemoteError === true
            && failure.code === 'gateway/internal'
            && (failure.cause as { code?: unknown } | undefined)?.code === 'agent/unavailable'
            && failure.cause === permanent
        },
        'the permanent refusal is not retried and leaves as a named rc5 Remote failure',
      )
      assert.equal(attempts, 1, 'a refusal that is the same on every attempt is not retried')
    } finally {
      controller.abort()
      mock.timers.reset()
    }
  })

  it('announces readiness once, and only after a stream actually opened', async () => {
    mock.timers.enable({ apis: ['setTimeout'], now: 0 })
    let attempts = 0
    const client = {
      async *followFileChanges(): AsyncIterable<{ kind: 'ready' }> {
        attempts += 1
        if (attempts === 1) throw new LocalError('agent/unavailable', 'remote agent request failed')
        yield { kind: 'ready' }
      },
    }
    const { changes, warnings } = fixture(client)
    const controller = new AbortController()
    try {
      const iterator = changes(controller.signal)[Symbol.asyncIterator]()
      const first = iterator.next()
      await settle()
      assert.equal(warnings.length, 1, 'a failed attempt is reported, not announced as ready')
      mock.timers.tick(2_000)
      await settle()
      assert.deepEqual((await first).value, { kind: 'ready' })

      // The retry ladder is reset by a stream that opened: the next failure would
      // start again at two seconds rather than at the cap.
      const next = iterator.next()
      controller.abort()
      mock.timers.tick(2_000)
      await settle()
      assert.equal((await next).done, true)
    } finally {
      controller.abort()
      mock.timers.reset()
    }
  })
})
