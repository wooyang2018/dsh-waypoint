/**
 * One shared interval for every live Session follower on this service.
 *
 * Each follower used to arm its own `setInterval` that only pushed a heartbeat
 * frame into its queue. N concurrent Sessions therefore held N timers doing
 * identical work. The ticker owns the single timer and notifies subscribers;
 * the follower closure still supplies its own cursor and queue.
 *
 * @module dsh-waypoint-agent/heartbeat
 */

/** Timer operations the ticker needs. Injectable so tests need no global timer swap. */
export interface HeartbeatScheduler {
  /** Arm a repeating callback for `intervalMs` and return an opaque handle. */
  setInterval(callback: () => void, intervalMs: number): unknown
  /** Cancel a handle returned by {@link setInterval}. */
  clearInterval(handle: unknown): void
}

/** Structural source a follower subscribes to; {@link HeartbeatTicker} implements it. */
export interface HeartbeatSource {
  /** Register a tick callback and return an idempotent unsubscribe function. */
  subscribe(listener: () => void): () => void
}

const defaultScheduler: HeartbeatScheduler = {
  setInterval(callback, intervalMs) {
    return globalThis.setInterval(callback, intervalMs)
  },
  clearInterval(handle) {
    globalThis.clearInterval(handle as ReturnType<typeof setInterval>)
  },
}

/**
 * Fan one interval out to any number of followers.
 *
 * The interval is created lazily for the first subscriber and cleared when the
 * last one leaves, so an idle service holds no timer at all. After
 * {@link dispose} the ticker is inert: new subscriptions do nothing, and
 * previously returned unsubscribe functions remain safe to call.
 */
export class HeartbeatTicker implements HeartbeatSource {
  readonly #intervalMs: number
  readonly #scheduler: HeartbeatScheduler
  // Each subscription is its own entry so the same function subscribed twice
  // still has two independent unsubscribe handles.
  readonly #listeners = new Set<{ readonly listener: () => void }>()
  #handle: unknown
  #armed = false
  #disposed = false

  /**
   * @param intervalMs - tick period; must be a positive finite number.
   * @param scheduler - optional timer implementation, defaulting to globals.
   * @throws RangeError when `intervalMs` is not positive and finite.
   */
  constructor(intervalMs: number, scheduler: HeartbeatScheduler = defaultScheduler) {
    if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError(`heartbeat interval must be a positive finite number, got ${String(intervalMs)}`)
    }
    this.#intervalMs = intervalMs
    this.#scheduler = scheduler
  }

  /** Number of live subscribers (tests and diagnostics). */
  get size(): number {
    return this.#listeners.size
  }

  /**
   * Add one listener. The first subscriber arms the shared interval.
   * @returns an idempotent unsubscribe function; inert after {@link dispose}.
   */
  subscribe(listener: () => void): () => void {
    if (this.#disposed) return () => {}
    const entry = { listener }
    this.#listeners.add(entry)
    this.#arm()
    let subscribed = true
    return () => {
      if (!subscribed) return
      subscribed = false
      if (!this.#listeners.delete(entry)) return
      if (this.#listeners.size === 0) this.#disarm()
    }
  }

  /**
   * Clear the interval and drop every subscriber. Later subscriptions are
   * ignored, and each follower's unsubscribe stays safe to call.
   */
  dispose(): void {
    this.#disposed = true
    this.#disarm()
    this.#listeners.clear()
  }

  #arm(): void {
    if (this.#armed || this.#disposed) return
    this.#armed = true
    const handle = this.#scheduler.setInterval(() => { this.#tick() }, this.#intervalMs)
    const unref = (handle as { unref?: () => unknown } | null | undefined)?.unref
    if (typeof unref === 'function') unref.call(handle)
    this.#handle = handle
  }

  #disarm(): void {
    if (!this.#armed) return
    this.#armed = false
    const handle = this.#handle
    this.#handle = undefined
    this.#scheduler.clearInterval(handle)
  }

  #tick(): void {
    // Snapshot: a subscriber added or removed during this tick does not shift
    // the set being walked, so every listener present when the tick began is
    // called exactly once.
    for (const { listener } of [...this.#listeners]) {
      try {
        listener()
      } catch {
        // A follower with a broken callback must not silence its siblings.
      }
    }
  }
}
