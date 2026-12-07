/**
 * Unmounting must not become the slowest thing the plugin does.
 *
 * Disabling the plugin stops every mirrored Session, and each stop may talk to a
 * remote host. Those teardowns were awaited one after another, so unmounting cost
 * the *sum* of its parts: with a 15 s request timeout, ten mirrors whose hosts had
 * stopped answering meant two and a half minutes of a foreground action that looks
 * hung. The rules below are the two properties that bound it, kept here rather
 * than in the service because they are about the settle, not about mirrors.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { settleAll, TEARDOWN_STEP_MS } from '../../src/mirror/settle.ts'

/** A step that resolves when told to, so the test controls the timing. */
function gated(): { promise: Promise<void>, release: () => void } {
  let release: () => void = () => {}
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

describe('settling teardown work', () => {
  it('runs every step even when the first one finishes immediately', async () => {
    // A cheap guard on the loop itself: an implementation that stopped at the
    // first settled step, or dropped the rest after a rejection, would leave these
    // unrun. The *concurrency* property is measured by the timing case below —
    // this one cannot see it, because an async function begins executing the
    // moment it is called, so even a sequential settle has started step N before
    // it awaits step 0.
    const ran: number[] = []
    await settleAll([0, 1, 2].map(index => async () => { ran.push(index) }), 5_000)
    assert.deepEqual(ran, [0, 1, 2])
  })

  it('gives up on a step that never settles', async () => {
    // A `dispose` that awaits an RPC can outlive any single request timeout: it may
    // await several, and it may await work that never reaches the network at all.
    // The step is abandoned, not cancelled — it is still running when this returns,
    // and that is the contract, because there is no way to stop it.
    let finished = false
    const started = Date.now()
    await settleAll([async () => {
      await new Promise(() => {})
      finished = true
    }], 50)
    assert.equal(finished, false, 'a step that never settles is abandoned')
    assert.ok(Date.now() - started < 1_000, 'the settle returned on its own deadline')
  })

  it('returns as soon as the slowest step is done, so one deadline bounds the whole', async () => {
    // Three steps, each waiting on a deadline shorter than the step timeout: the
    // total must be one deadline, not three. This is what turns "sequential
    // timeouts" into "one timeout" on the unmount path.
    const started = Date.now()
    await settleAll(Array.from({ length: 3 }, () => async () => {
      await new Promise(resolve => setTimeout(resolve, 60))
    }), 5_000)
    const elapsed = Date.now() - started
    assert.ok(elapsed < 180, `three concurrent 60 ms steps took ${String(elapsed)}ms, which is not concurrent`)
  })

  it('swallows a failing step so one cleanup cannot fail the unmount', async () => {
    // Teardown has no caller that could act on a rejection, and an unhandled one
    // during unmount replaces "the plugin stopped" with "the process errored".
    let reached = false
    await settleAll([
      async () => { throw new Error('remote gone') },
      async () => { reached = true },
    ], 1_000)
    assert.equal(reached, true, 'a failing step must not stop the others')
  })

  it('clears its timer for a step that finishes early', async () => {
    // A pending timer keeps the event loop alive and, under `--test-force-exit`,
    // hides the difference between "finished" and "still holding a handle".
    const before = process.getActiveResourcesInfo().filter(name => name === 'Timeout').length
    await settleAll([async () => {}], TEARDOWN_STEP_MS)
    const afterCount = process.getActiveResourcesInfo().filter(name => name === 'Timeout').length
    assert.ok(afterCount <= before, 'no timer may outlive the step it was guarding')
  })
})
