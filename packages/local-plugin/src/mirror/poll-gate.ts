/**
 * Bound how many mirrors may poll at the same time.
 *
 * Every mounted Session owns its own `mirrorPollMs` timer, and each tick opened
 * a `snapshot` request straight away. Nothing in the mirror coordinated them, so
 * N Sessions on one host meant N requests in flight down the same SSH tunnel at
 * the same instant — the shape a heavy user reaches easily, since the mirror
 * follows every Session they merely opened. At that point the tunnel saturates,
 * individual polls time out, the failure ladder backs their timers off
 * (`pollDelayMs`), and the whole mirror looks stuck rather than busy.
 *
 * The ceiling lives here rather than in the SSH layer because the queue has to
 * see *which* work is poll work. A transport-level limit would also throttle
 * prompts, approval answers and attachment reads, which are user-initiated and
 * already rare; a poll is the only thing this side generates at a fixed interval
 * with no one waiting on a particular answer. It is also per process rather than
 * per host: there is one tunnel per host, but the event loop and the remote
 * agent's own log reads are shared by all of them, so an idle host would gain
 * nothing from a per-host table.
 *
 * `dispose()` is for teardown. A task that is already running is left to finish
 * — it owns real I/O and its result is still worth having — but a task that is
 * still queued never starts, and its promise settles as `undefined`. That value
 * is the reason the promise type is optional: the callers are `void` timer
 * callbacks, and a rejection invented at teardown would become an unhandled one
 * and, under `--unhandled-rejections=throw`, end the process while it was
 * shutting down cleanly.
 *
 * @module dsh-waypoint/mirror/poll-gate
 */

/**
 * How many polls one process may have in flight.
 *
 * Four is enough to hide the poll interval: with a tunnel answering a snapshot
 * in a few tens of milliseconds, four lanes drain a queue of dozens of waiting
 * mirrors well inside one `mirrorPollMs` tick, so catching up still feels
 * immediate. It is also small enough that the tunnel is nowhere near its
 * concurrency limit, which is what a per-interval burst of dozens used to be.
 */
export const MAX_CONCURRENT_POLLS = 4

/** One caller waiting for a lane; `start` begins it, `abandon` settles it unrun. */
interface Waiter {
  start: () => void
  abandon: () => void
}

/** A FIFO lane limiter for background poll work; see the module comment. */
export class PollGate {
  readonly #limit: number
  readonly #queue: Waiter[] = []
  #running = 0
  #disposed = false

  constructor(limit: number = MAX_CONCURRENT_POLLS) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`PollGate limit must be a positive integer, got ${String(limit)}`)
    }
    this.#limit = limit
  }

  /** How many tasks are running right now, queued ones excluded. */
  get running(): number {
    return this.#running
  }

  /**
   * Run `task` once a lane is free.
   *
   * The promise settles with the task's own value, or with its rejection
   * unchanged: a failing poll is the caller's business, and swallowing it here
   * would make a dead host look healthy. Either way the lane is released before
   * the next waiter starts, so one failure cannot stall the queue.
   *
   * @param task the poll to run; it starts on a later microtask, never inline.
   * @returns the task's result, or `undefined` when the gate is disposed.
   */
  run<T>(task: () => Promise<T>): Promise<T | undefined> {
    if (this.#disposed) return Promise.resolve(undefined)
    return new Promise<T | undefined>((resolve, reject) => {
      const start = (): void => {
        this.#running += 1
        // `then` with both arms rather than `finally`: the release has to happen
        // for a rejection too, and the caller must still see that rejection.
        Promise.resolve().then(task).then(
          (value) => { this.#release(); resolve(value) },
          (error: unknown) => { this.#release(); reject(error) },
        )
      }
      const abandon = (): void => { resolve(undefined) }
      if (this.#running >= this.#limit) {
        this.#queue.push({ start, abandon })
        return
      }
      start()
    })
  }

  /**
   * Refuse further work: queued tasks never start and settle as `undefined`.
   *
   * In-flight tasks are not cancelled — waiting on them would put SSH reads in
   * the path of a teardown that has already stopped following anything — and
   * their results are simply dropped where they land.
   */
  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const waiter of this.#queue.splice(0)) waiter.abandon()
  }

  /** Free one lane and admit the next waiter, if the gate is still open. */
  #release(): void {
    this.#running -= 1
    while (!this.#disposed && this.#running < this.#limit) {
      const next = this.#queue.shift()
      if (next === undefined) return
      next.start()
    }
  }
}
