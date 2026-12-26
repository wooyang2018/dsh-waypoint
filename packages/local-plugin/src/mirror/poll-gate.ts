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
 * with no one waiting on a particular answer.
 *
 * **Two bounds, two scopes.** A poll now takes a lane from its *host's* gate and
 * then a lane from the process-wide one (`PollGatePool`). A single per-process
 * gate was the original design and it had one failure: FIFO across every host, so
 * forty mirrors on a slow host sat in front of a mirror on a healthy one, and the
 * second host looked slow too. The per-host bound is what keeps one host's queue
 * from spending another host's turn; the process bound is still there because the
 * event loop and the remote agents' own log reads are shared, and an unbounded
 * number of hosts each polling would saturate that instead.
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
 * concurrency limit, which a per-interval burst of dozens would exceed.
 *
 * This is the *process* bound. See {@link MAX_CONCURRENT_POLLS_PER_HOST} for the
 * one that keeps a busy host from spending a quiet host's turn.
 */
export const MAX_CONCURRENT_POLLS = 4

/**
 * How many polls one host may have in flight.
 *
 * Two, against a process bound of four: that admits two hosts polling at full
 * speed while the process ceiling still holds, which is the shape "one slow host
 * must not starve another" needs. Raising it is not free — two is already more
 * than one snapshot needs to hide the poll interval, and the point of the host
 * bound is that a backlog stays with the host that caused it.
 */
export const MAX_CONCURRENT_POLLS_PER_HOST = 2

/** One caller waiting for a lane; `start` begins it, `abandon` settles it unrun. */
interface Waiter {
  start: () => void
  abandon: () => void
}

/** A FIFO lane limiter for background poll work; see the module comment. */
export class PollGate {
  readonly #limit: number
  #queue: Waiter[] = []
  #queueHead = 0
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
    for (const waiter of this.#queue.slice(this.#queueHead)) waiter.abandon()
    this.#queue = []
    this.#queueHead = 0
  }

  /** Free one lane and admit the next waiter, if the gate is still open. */
  #release(): void {
    this.#running -= 1
    while (!this.#disposed && this.#running < this.#limit) {
      const next = this.#queue[this.#queueHead]
      if (next === undefined) {
        this.#queue = []
        this.#queueHead = 0
        return
      }
      this.#queueHead += 1
      this.#compactQueue()
      next.start()
    }
  }

  /**
   * Drop consumed prefix entries once they dominate the array, so a long-lived
   * gate neither shifts on every dequeue nor keeps departed waiters referenced.
   */
  #compactQueue(): void {
    if (this.#queueHead === 0) return
    if (this.#queueHead === this.#queue.length) {
      this.#queue = []
      this.#queueHead = 0
      return
    }
    if (this.#queueHead >= 64 && this.#queueHead * 2 >= this.#queue.length) {
      this.#queue = this.#queue.slice(this.#queueHead)
      this.#queueHead = 0
    }
  }
}

/**
 * One gate per host, plus the process-wide gate behind them.
 *
 * The two bounds answer different questions and must not be collapsed into one
 * number. `perHost` is what stops forty mirrors on a slow host from occupying
 * every lane, which is exactly what a single FIFO did: the symptom was a *second*
 * host's mirrors arriving late, and nothing about that symptom pointed at the
 * poll gate. `perProcess` stays because the SSH tunnels are per host but the event
 * loop and the remote agents' log reads are not.
 *
 * A host's gate is created on first use and dropped by {@link forget} when the
 * host goes away, so a user who adds and removes hosts does not accumulate
 * gates. Forgetting a host disposes its gate, which settles its queued work as
 * `undefined` — the same contract as {@link PollGate.dispose}.
 */
export class PollGatePool {
  readonly #perHost: number
  readonly #process: PollGate
  readonly #hosts = new Map<string, PollGate>()
  #disposed = false

  constructor(perHost: number = MAX_CONCURRENT_POLLS_PER_HOST, perProcess: number = MAX_CONCURRENT_POLLS) {
    if (!Number.isInteger(perHost) || perHost < 1) {
      throw new RangeError(`per-host poll limit must be a positive integer, got ${String(perHost)}`)
    }
    this.#perHost = perHost
    this.#process = new PollGate(perProcess)
  }

  /** How many tasks are running right now across every host. */
  get running(): number {
    return this.#process.running
  }

  /** How many hosts currently own a gate. */
  get hosts(): number {
    return this.#hosts.size
  }

  /** The hosts currently owning a gate, for a caller reconciling against a registry. */
  hostIds(): readonly string[] {
    return [...this.#hosts.keys()]
  }

  /**
   * Run `task` once this host and the process both have a lane free.
   *
   * The host gate is taken first, so a task belongs to its host's queue and not to
   * the shared one until it actually starts. `hostId` is the host that owns the
   * Session being polled; it is required rather than optional because an
   * unlabelled poll would silently fall back to the shared queue and reintroduce
   * the starvation this class exists to prevent.
   *
   * @param hostId the host whose tunnel the poll reads through.
   * @param task the poll to run; it starts on a later microtask, never inline.
   * @returns the task's result, or `undefined` when either gate is disposed.
   */
  run<T>(hostId: string, task: () => Promise<T>): Promise<T | undefined> {
    if (this.#disposed) return Promise.resolve(undefined)
    const host = this.#hostFor(hostId)
    // No `await` between the two: the outer gate's task starts on a microtask, so
    // the host lane is held for exactly as long as the shared one is wanted.
    return host.run(async () => this.#process.run(task))
  }

  /**
   * Drop one host's gate, settling anything still queued on it.
   *
   * Called when a host is disconnected or removed: its mirrors are being stopped,
   * and a gate left behind would keep their queued polls reserved for a host that
   * is no longer followed.
   * @param hostId the host whose gate should go.
   */
  forget(hostId: string): void {
    const gate = this.#hosts.get(hostId)
    if (gate === undefined) return
    this.#hosts.delete(hostId)
    gate.dispose()
  }

  /** Refuse further work on every gate; queued tasks settle as `undefined`. */
  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const gate of this.#hosts.values()) gate.dispose()
    this.#hosts.clear()
    this.#process.dispose()
  }

  #hostFor(hostId: string): PollGate {
    const existing = this.#hosts.get(hostId)
    if (existing !== undefined) return existing
    const gate = new PollGate(this.#perHost)
    this.#hosts.set(hostId, gate)
    return gate
  }
}
