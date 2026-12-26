/**
 * Seed prefetch is bounded: one remote round trip per turn or attachment used
 * to be waited one after another before the mirror was settled, and a helper
 * that starts work concurrently must still stop on the first failure without
 * leaving in-flight work running after it rejects.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { runBounded } from '../../src/mirror/util.ts'
import { harness, parent } from '../support/mirror-fixture.ts'

type RawEvent = Omit<RemoteSessionEvent, 'time'>

function snapshotOf(events: RawEvent[]) {
  return {
    cursor: (events.at(-1)?.seq ?? -1) + 1,
    live: false,
    truncated: false,
    events: events.map(event => ({ ...event, time: Date.parse('2026-12-08T00:00:00.000Z') })),
  }
}

async function waitFor(check: () => boolean, message: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) assert.fail(message)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('bounded seed change-summary prefetch', () => {
  it('prefetches seeded turns with at most four summaries in flight and settles before start returns', async () => {
    const test = harness()
    let release = (): void => {}
    try {
      const events: RawEvent[] = Array.from({ length: 6 }, (_, index) => ({
        seq: index,
        type: 'workspace/changes',
        data: { turn: index + 1, files: [], total: 0, added: 0, deleted: 0 },
      }))
      test.setRemote([parent])
      test.setSnapshot(parent.sessionId, snapshotOf(events))
      const gate = new Promise<void>(resolve => { release = resolve })
      let inFlight = 0
      let maxInFlight = 0
      const prefetched: number[] = []
      test.service.setChangesPrefetch(async (_sessionId, target) => {
        prefetched.push(target.turn)
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await gate
        inFlight -= 1
      })

      const starting = test.service.start()
      await waitFor(() => inFlight === 4, 'four change summaries in flight')
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(maxInFlight, 4, 'concurrency never exceeds the seed bound')
      assert.equal(inFlight, 4, 'a fifth summary waits for a lane')
      assert.equal(prefetched.length, 4, 'only four summaries have been requested')

      release()
      await starting
      assert.equal(prefetched.length, 6, 'every seeded change turn is prefetched')
      assert.equal(inFlight, 0, 'start only returns after every summary settled')
      assert.equal(maxInFlight, 4)
      assert.deepEqual([...prefetched].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6])
    } finally {
      release()
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('runBounded', () => {
  it('stops scheduling after the first failure, drains in-flight work, and rethrows that failure', async () => {
    const started: number[] = []
    let release = (): void => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const running = runBounded([1, 2, 3, 4, 5, 6], 4, async item => {
      started.push(item)
      if (item === 1) throw new Error('first failure')
      await gate
    })
    let settled = false
    const observed = running.then(() => undefined, error => error as Error).finally(() => { settled = true })
    try {
      await waitFor(() => started.length === 4, 'the first four workers started')
      await waitFor(() => true, 'yield once')
      await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(settled, false, 'the rejection waits for in-flight workers to settle')
      release()
      const error = await observed
      assert.ok(error instanceof Error)
      assert.match(error.message, /first failure/u)
      assert.deepEqual(started, [1, 2, 3, 4], 'items after the failure were never started')
      assert.equal(settled, true)
    } finally {
      release()
      await observed.catch(() => undefined)
    }
  })
})
