/**
 * Serialize the two loops that project a remote log into one local Session.
 *
 * A mirrored Session is fed from two independent async sources: a poll that fetches
 * a snapshot, and an SSE stream that follows live events. Both must project remote
 * events into the local Session, and both must fetch — a change summary for the
 * card, attachment bytes for the image — *before* they append, because the read
 * that the card performs is synchronous and the image loader does not retry a miss.
 *
 * That await is the whole problem. Two loops deciding "this seq is unprojected",
 * awaiting the fetches and then writing `lastSeq` would have nothing between those
 * steps: during the await the other loop can see the same seq as unprojected,
 * project it, and move `lastSeq` past it, after which the first loop resumes and
 * writes its stale value back. Two symptoms, both silent: the same remote event
 * appears twice in the transcript, and `lastSeq` moves backwards so the next pass
 * re-fetches and re-skips the same range.
 *
 * `#detectDivergence` cannot see it. Its test is `snapshot.cursor < last`, which
 * asks whether the remote log moved backwards; a *local* position written back to a
 * smaller value is invisible to it.
 *
 * So the unit is not "one event" but "decide, fetch, append, record", and the two
 * loops take turns over that whole unit. The lock is per mirror rather than global:
 * two different Sessions share nothing but the tunnel, and `PollGate` already bounds
 * concurrency there.
 *
 * **Why a promise chain and not a queue with a wait list.** A tail is enough
 * because the work is strictly serial — the second waiter starts when the first
 * settles, and ordering is arrival order. It also degrades correctly: a holder that
 * throws must not wedge every later caller, which is why the tail is rebuilt from
 * both `then` branches.
 *
 * @module dsh-waypoint/mirror/projection-lock
 */

/** One serialized section of projection work. */
export class ProjectionLock {
  /** Tail of the chain; always settles, never rejects. */
  #tail: Promise<unknown> = Promise.resolve()

  /**
   * Run one projection step with exclusive access to this mirror's tables.
   *
   * The callback may await; it must not start another mirror's projection (that
   * would be a lock inversion) and must not call back into {@link run} for the same
   * mirror (that is a deadlock, not a queue).
   *
   * @param work - the step to run.
   * @returns whatever the step returns.
   */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.#tail
    /** @type {() => void} */
    let release = () => {}
    this.#tail = new Promise<void>(resolve => { release = resolve })
    await previous
    try {
      return await work()
    } finally {
      // Released in a `finally` so a rejected step cannot wedge the chain: the
      // next caller waits on this promise, and an unhandled rejection here would
      // take the process down instead of surfacing through its own `await`.
      release()
    }
  }
}
