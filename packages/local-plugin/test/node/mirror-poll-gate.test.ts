/**
 * One queue for every poll in the process.
 *
 * Problem: each mounted mirror owned its own `mirrorPollMs` timer and its
 * callback called `#poll` directly, so N mounted Sessions on one host opened N
 * `snapshot` requests at the same instant down one SSH tunnel. Nothing bounded
 * that: a heavy user with a few dozen followable Sessions saw the tunnel
 * congested, individual polls time out, and the backoff ladder (`pollDelayMs`)
 * turn "busy" into "stuck". The gate below is the bound, and these cases pin its
 * contract: at most `limit` running, FIFO, a rejection frees the lane, and a
 * teardown settles the queue instead of starting it.
 *
 * Wiring: a service-level test of the timer is not reachable from here without
 * changing `test/support/mirror-fixture.ts` — its config is a fixed
 * `mirrorPollMs: 60_000`, so a real tick is a minute away, and the gate is a
 * `#`-private field that a test must not be handed. What is asserted here is the
 * gate's own contract. Its two callers are covered elsewhere and both go through
 * it: `RemoteMirrorService.#schedule`'s timer callback is
 * `void this.#polls.run(() => this.#poll(runtime))`, and `advance()` — the
 * on-demand path, used by the fixture's `poll()` helper and by the mirror suites —
 * takes a lane the same way (`mirror-poll-backoff.test.ts` counts the concurrent
 * `snapshot` reads it can start). It used to run outside the queue, on the theory
 * that "a queue of one" was what an on-demand caller asks for; that held only while
 * nothing else polled, which is exactly what a live timer does.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { MAX_CONCURRENT_POLLS, MAX_CONCURRENT_POLLS_PER_HOST, PollGate, PollGatePool } from '../../src/mirror/poll-gate.ts'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

/** A promise the test settles by hand, so "still running" is observable. */
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

/** Let the gate's own `then` chain and every queued microtask run. */
async function settle(): Promise<void> {
  await new Promise(resolve => { setImmediate(resolve) })
}

describe('PollGate', () => {
  it('runs only up to the limit and admits the next task when a lane frees', async () => {
    const gate = new PollGate(2)
    const started: string[] = []
    const gates = [deferred<string>(), deferred<string>(), deferred<string>()]
    const runs = gates.map((item, index) => gate.run(() => {
      started.push(`#${index}`)
      return item.promise
    }))
    await settle()
    assert.deepEqual(started, ['#0', '#1'], 'the third task waits for a lane')
    assert.equal(gate.running, 2)

    gates[0]!.resolve('first')
    await settle()
    assert.deepEqual(started, ['#0', '#1', '#2'], 'settling one task starts the next')
    assert.equal(await runs[0], 'first', 'the settled value reaches its own caller')
    assert.equal(gate.running, 2)

    gates[1]!.resolve('second')
    gates[2]!.resolve('third')
    assert.deepEqual(await Promise.all(runs), ['first', 'second', 'third'])
    assert.equal(gate.running, 0)
  })

  it('starts waiting tasks in the order they arrived', async () => {
    const gate = new PollGate(1)
    const order: number[] = []
    const gates = [deferred<number>(), deferred<number>(), deferred<number>(), deferred<number>()]
    const runs = gates.map((item, index) => gate.run(() => {
      order.push(index)
      return item.promise
    }))
    await settle()
    assert.deepEqual(order, [0])
    for (const [index, item] of gates.entries()) {
      item.resolve(index)
      await settle()
    }
    assert.deepEqual(order, [0, 1, 2, 3], 'FIFO, not whichever promise settles first')
    assert.deepEqual(await Promise.all(runs), [0, 1, 2, 3])
    assert.equal(gate.running, 0)
  })

  it('frees the lane on a rejection and hands that rejection to the caller', async () => {
    const gate = new PollGate(1)
    const failure = new Error('snapshot failed')
    const queued = deferred<string>()
    const first = gate.run(async () => { throw failure })
    const second = gate.run(() => queued.promise)
    await assert.rejects(first, /snapshot failed/, 'the caller sees the original failure')
    await settle()
    assert.equal(gate.running, 1, 'one task, not a leaked lane')
    queued.resolve('recovered')
    assert.equal(await second, 'recovered', 'the queue keeps moving after a failure')
    assert.equal(gate.running, 0)
  })

  it('turns a synchronous throw into a caller-visible rejection that frees the lane', async () => {
    const gate = new PollGate(1)
    const first = gate.run((() => { throw new Error('sync boom') }) as () => Promise<number>)
    const second = gate.run(async () => 2)
    await assert.rejects(first, /sync boom/)
    assert.equal(await second, 2)
    assert.equal(gate.running, 0)
  })

  it('starts nothing queued after dispose, and settles it as undefined', async () => {
    const gate = new PollGate(1)
    const started: string[] = []
    const running = deferred<string>()
    const first = gate.run(() => {
      started.push('running')
      return running.promise
    })
    const queued = ['a', 'b'].map(name => gate.run(() => {
      started.push(name)
      return Promise.resolve(name)
    }))
    await settle()
    assert.deepEqual(started, ['running'])

    gate.dispose()
    assert.deepEqual(await Promise.all(queued), [undefined, undefined], 'queued work settles unrun')
    await settle()
    assert.deepEqual(started, ['running'], 'a queued task never started')

    running.resolve('done')
    assert.equal(await first, 'done', 'the in-flight task is left to finish')

    const after = gate.run(() => {
      started.push('after')
      return Promise.resolve('after')
    })
    assert.equal(await after, undefined, 'a run after dispose does not start')
    await settle()
    assert.deepEqual(started, ['running'])
    assert.equal(gate.running, 0)
  })

  it('admits work queued from inside a running task once that task settles', async () => {
    const gate = new PollGate(1)
    const started: string[] = []
    const outer = deferred<void>()
    let inner: Promise<string | undefined> | undefined
    const first = gate.run(async () => {
      started.push('outer')
      inner = gate.run(async () => {
        started.push('inner')
        return 'inner'
      })
      await outer.promise
      return 'outer'
    })
    await settle()
    assert.deepEqual(started, ['outer'], 'a run from inside a task takes its place in the queue')
    assert.equal(gate.running, 1)
    outer.resolve()
    assert.equal(await first, 'outer')
    assert.equal(await inner, 'inner', 'a re-entrant run is queued behind, not rejected')
    assert.equal(gate.running, 0)
  })

  it('defaults to the process-wide ceiling of four polls', async () => {
    assert.equal(MAX_CONCURRENT_POLLS, 4)
    const gate = new PollGate()
    const started: number[] = []
    const gates = Array.from({ length: MAX_CONCURRENT_POLLS + 1 }, () => deferred<number>())
    const runs = gates.map((item, index) => gate.run(() => {
      started.push(index)
      return item.promise
    }))
    await settle()
    assert.deepEqual(started, [0, 1, 2, 3], 'the fifth poll waits')
    assert.equal(gate.running, MAX_CONCURRENT_POLLS)
    gates[MAX_CONCURRENT_POLLS - 1]!.resolve(MAX_CONCURRENT_POLLS - 1)
    await settle()
    assert.deepEqual(started, [0, 1, 2, 3, 4], 'the freed lane admits the fifth')
    for (const [index, item] of gates.entries()) item.resolve(index)
    assert.deepEqual(await Promise.all(runs), [0, 1, 2, 3, 4])
    assert.equal(gate.running, 0)
  })

  it('refuses a limit that is not a positive integer', () => {
    assert.throws(() => new PollGate(0), RangeError)
    assert.throws(() => new PollGate(1.5), RangeError)
  })

  it('drains a long backlog in FIFO order across queue compaction', async () => {
    const gate = new PollGate(1)
    const started: number[] = []
    const total = 5_000
    const runs = Array.from({ length: total }, (_, index) => gate.run(async () => {
      started.push(index)
      return index
    }))
    assert.deepEqual(await Promise.all(runs), Array.from({ length: total }, (_, index) => index))
    assert.deepEqual(started, Array.from({ length: total }, (_, index) => index))
    assert.equal(gate.running, 0)
  })
})

describe('PollGatePool', () => {
  it('keeps a busy host from spending a quiet host\'s turn', async () => {
    // The failure this pins: one per-process FIFO meant forty mirrors on a slow
    // host sat in front of a mirror on a healthy one, and the healthy host looked
    // slow too. With a per-host bound the quiet host's first task starts even
    // while the busy host is saturated.
    const pool = new PollGatePool(2, 4)
    const started: string[] = []
    const busy = Array.from({ length: 4 }, () => deferred<string>())
    const quiet = deferred<string>()

    for (const [index, item] of busy.entries()) {
      void pool.run('slow', () => {
        started.push(`slow#${String(index)}`)
        return item.promise
      })
    }
    await settle()
    assert.deepEqual(started, ['slow#0', 'slow#1'], 'one host takes only its own two lanes')

    void pool.run('fast', () => {
      started.push('fast#0')
      return quiet.promise
    })
    await settle()
    assert.deepEqual(
      started,
      ['slow#0', 'slow#1', 'fast#0'],
      'the quiet host starts while the slow host still has queued work',
    )
    assert.equal(pool.hosts, 2)

    for (const item of busy) item.resolve('slow')
    quiet.resolve('fast')
    await settle()
    assert.equal(pool.running, 0)
  })

  it('still caps the process across hosts', async () => {
    // The per-host bound alone would let one host per remote host poll at once,
    // and the event loop is shared. Four is the process ceiling.
    const pool = new PollGatePool(2, 4)
    const started: string[] = []
    const gates = Array.from({ length: 6 }, () => deferred<string>())
    for (const [index, item] of gates.entries()) {
      void pool.run(`host-${String(index)}`, () => {
        started.push(`h${String(index)}`)
        return item.promise
      })
    }
    await settle()
    assert.deepEqual(started, ['h0', 'h1', 'h2', 'h3'], 'six hosts, four process lanes')
    assert.equal(pool.running, 4)
    for (const [index, item] of gates.entries()) item.resolve(`h${String(index)}`)
    await settle()
    assert.deepEqual(started, ['h0', 'h1', 'h2', 'h3', 'h4', 'h5'])
    assert.equal(pool.running, 0)
  })

  it('settles a forgotten host\'s queued work without running it', async () => {
    const pool = new PollGatePool(1, 4)
    const first = deferred<string>()
    const started: string[] = []
    const running = pool.run('gone', () => {
      started.push('running')
      return first.promise
    })
    const queuedStart: string[] = []
    const queued = pool.run('gone', () => {
      queuedStart.push('queued')
      return Promise.resolve('queued')
    })
    await settle()
    assert.deepEqual(started, ['running'])

    pool.forget('gone')
    assert.equal(await queued, undefined, 'a forgotten host never starts its backlog')
    assert.deepEqual(queuedStart, [])
    assert.equal(pool.hosts, 0)

    first.resolve('done')
    assert.equal(await running, 'done', 'the in-flight task is left to finish')
  })

  it('refuses a per-host limit that is not a positive integer', () => {
    assert.throws(() => new PollGatePool(0), RangeError)
    assert.throws(() => new PollGatePool(1.5), RangeError)
  })

  it('defaults to fewer lanes per host than per process', () => {
    // The invariant behind the two constants: a host may never claim every process
    // lane, or one busy host is back to starving the others. Two independent
    // numbers, one relationship that has to hold for the design to mean anything.
    assert.ok(
      MAX_CONCURRENT_POLLS_PER_HOST < MAX_CONCURRENT_POLLS,
      `per-host ${String(MAX_CONCURRENT_POLLS_PER_HOST)} must stay below the process ceiling ${String(MAX_CONCURRENT_POLLS)}`,
    )
    const pool = new PollGatePool()
    assert.equal(pool.hosts, 0, 'no gate exists until a host polls')
  })
})
