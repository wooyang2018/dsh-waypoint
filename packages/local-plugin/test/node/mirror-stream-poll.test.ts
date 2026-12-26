import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SessionStreamFrame } from '@dsh-waypoint/protocol'

import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

type QueuedFrame =
  | { readonly kind: 'frame'; readonly frame: SessionStreamFrame }
  | { readonly kind: 'error'; readonly error: Error }

/**
 * An SSE follower a case drives frame by frame.
 *
 * The real frame stream is network-bound; these cases need to decide exactly
 * when `ready`, `end`, or a gap arrives so the poll timer's rescheduling is
 * observable.
 */
function controlledStream() {
  const queue: QueuedFrame[] = []
  const wakeups: Array<() => void> = []
  let opens = 0
  let openWaiter: (() => void) | undefined

  const wake = (): void => {
    for (const resolve of wakeups.splice(0)) resolve()
  }

  async function* follow(
    hostId: string,
    sessionId: string,
    cursor: number,
    signal: AbortSignal,
  ): AsyncGenerator<SessionStreamFrame> {
    void sessionId
    opens += 1
    openWaiter?.()
    openWaiter = undefined
    const aborted = new Promise<void>(resolve => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', () => resolve(), { once: true })
    })
    while (!signal.aborted) {
      const next = queue.shift()
      if (next !== undefined) {
        if (next.kind === 'error') throw next.error
        yield next.frame
        continue
      }
      await Promise.race([aborted, new Promise<void>(resolve => { wakeups.push(resolve) })])
    }
    void hostId
    void cursor
  }

  return {
    follow,
    get opens(): number {
      return opens
    },
    waitOpen(): Promise<void> {
      if (opens > 0) return Promise.resolve()
      return new Promise<void>(resolve => { openWaiter = resolve })
    },
    push(frame: SessionStreamFrame): void {
      queue.push({ kind: 'frame', frame })
      wake()
    },
    fail(error: Error): void {
      queue.push({ kind: 'error', error })
      wake()
    },
  }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await new Promise<void>(resolve => { setImmediate(resolve) })
  }
}

async function mountLive() {
  const test = harness()
  test.setRemote([{ ...parent, live: true }])
  test.setSnapshot(parent.sessionId, { ...parentSnapshot([]), live: true })
  const stream = controlledStream()
  test.hosts.followSessionEvents = stream.follow
  let snapshotCalls = 0
  const originalSnapshot = test.hosts.snapshot.bind(test.hosts)
  test.hosts.snapshot = async (...args: Parameters<typeof originalSnapshot>) => {
    snapshotCalls += 1
    return originalSnapshot(...args)
  }
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined)
  const runtime = test.service.runtimeForLocalSession(record.localSessionId)
  assert.ok(runtime !== undefined)
  await stream.waitOpen()
  snapshotCalls = 0
  return {
    test,
    stream,
    runtime,
    remoteSessionId: parent.sessionId,
    snapshotCalls: () => snapshotCalls,
  }
}

const ready = (): SessionStreamFrame => ({
  type: 'ready',
  hostId: 'host-test',
  sessionId: parent.sessionId,
  cursor: 0,
  live: true,
})

describe('poll cadence follows SSE health', () => {
  it('slows after ready and restores fast polling after end', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const view = await mountLive()
    try {
      assert.equal(view.runtime.streamHealthy, false, 'connecting is not healthy yet')
      view.stream.push(ready())
      await flush()
      assert.equal(view.runtime.streamHealthy, true)

      t.mock.timers.tick(60_000)
      await flush()
      assert.equal(view.snapshotCalls(), 0, 'the fast interval does not fire while the stream is healthy')

      t.mock.timers.tick(180_000)
      await flush()
      assert.equal(view.snapshotCalls(), 1, 'a reconciliation poll runs at four times the interval')

      view.stream.push({ type: 'end', cursor: 0, reason: 'server-shutdown' })
      await flush()
      assert.equal(view.runtime.streamHealthy, false)
      assert.equal(view.runtime.stream, undefined)

      t.mock.timers.tick(60_000)
      await flush()
      assert.equal(view.snapshotCalls(), 2, 'a stream that ended restores the fast poll')
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
      t.mock.timers.reset()
    }
  })

  it('restores fast polling when the stream throws', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const view = await mountLive()
    try {
      view.stream.push(ready())
      await flush()
      view.stream.fail(new Error('stream transport broke'))
      await flush()
      assert.equal(view.runtime.streamHealthy, false)
      assert.equal(view.runtime.stream, undefined)
      assert.ok(view.test.warnings.some(line => line.includes('mirror stream') && line.includes('failed')))

      t.mock.timers.tick(60_000)
      await flush()
      assert.equal(view.snapshotCalls(), 1, 'the next poll is back on the fast interval')
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
      t.mock.timers.reset()
    }
  })

  it('restores fast polling when the stream exits on a gap', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const view = await mountLive()
    try {
      view.stream.push(ready())
      await flush()
      view.stream.push({
        type: 'event',
        cursor: 1_000,
        event: { seq: 999, time: 0, type: 'user/message', data: {} },
      })
      await flush()
      assert.equal(view.runtime.streamHealthy, false)
      assert.equal(view.runtime.stream, undefined)

      t.mock.timers.tick(60_000)
      await flush()
      assert.equal(view.snapshotCalls(), 1, 'the gap hands recovery to the fast snapshot poll')
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
      t.mock.timers.reset()
    }
  })

  it('does not reschedule a stopped runtime when its stream finishes', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const view = await mountLive()
    try {
      view.stream.push(ready())
      await flush()
      await view.test.service.dispose()
      view.stream.push({ type: 'end', cursor: 0, reason: 'client-abort' })
      await flush()
      t.mock.timers.tick(240_000)
      await flush()
      assert.equal(view.snapshotCalls(), 0, 'teardown leaves no poll timer behind')
    } finally {
      await view.test.ctx.fiber.dispose()
      t.mock.timers.reset()
    }
  })
})
