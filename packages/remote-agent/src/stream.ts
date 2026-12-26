/**
 * Live session follower: replay the missing suffix, then stream committed
 * events with gap/duplicate handling and heartbeats.
 *
 * A follower never executes anything. It is a read projection over
 * `session/event`, which keeps attach idempotent and safe across reconnects.
 *
 * @module dsh-waypoint-agent/stream
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionLogOffset } from '@deepseek-ai/dsh-session'
import {
  EventCursor,
  type SessionStreamFrame,
} from '@dsh-waypoint/protocol'
import { toWireEvent } from './projection.ts'
import { AsyncQueue } from './queue.ts'
import type { HeartbeatSource } from './heartbeat.ts'

/** Options for one live follower. */
export interface FollowOptions {
  readonly hostId: string
  /** Shared per-service ticker; the follower never arms a timer of its own. */
  readonly heartbeat: HeartbeatSource
  readonly signal: AbortSignal
}

/**
 * Follow one live session from `startCursor`.
 *
 * The first frame is always `ready`; replayed and live events follow. The
 * generator ends on session disposal, client abort, or an event gap. It never
 * mutates the session.
 */
export async function* followLiveSession(
  ctx: Context,
  session: Session,
  startCursor: number,
  options: FollowOptions,
): AsyncGenerator<SessionStreamFrame> {
  const cursor = new EventCursor(startCursor)
  const queue = new AsyncQueue<SessionStreamFrame>(2_048)
  const sessionId = String(session.id)

  // Subscribe BEFORE reading the live length so nothing appended between the
  // snapshot and the subscription can be lost. A duplicate is filtered by the
  // cursor below.
  const onEvent = (owner: Session, event: SessionEvent): void => {
    if (owner.id !== session.id) return
    if (event.seq < cursor.next) return
    // The frame's cursor is the position *after* the event it carries, which is
    // `seq + 1` — not `cursor.next`, which at enqueue time still points at this
    // event. The replay path below gets this right by calling `accept()` first;
    // this path did not, so a live frame advertised one position too few and a
    // client that trusted it would re-request the event it had just received.
    // Read from the event rather than mutating the cursor here: the consumer
    // advances it when the frame is yielded, and doing it twice would skip.
    queue.push({
      type: 'event',
      cursor: event.seq + 1,
      event: toWireEvent(event),
    })
  }

  const onDisposed = (owner: Session): void => {
    if (owner.id !== session.id) return
    queue.push({ type: 'end', cursor: cursor.next, reason: 'session-closed' })
    queue.close()
  }

  const disposers = [
    ctx.on('session/event', onEvent),
    ctx.on('session/disposed', onDisposed),
  ]

  const unsubscribeHeartbeat = options.heartbeat.subscribe(() => {
    queue.push({ type: 'heartbeat', cursor: cursor.next, time: Date.now() })
  })

  const onAbort = (): void => {
    queue.push({ type: 'end', cursor: cursor.next, reason: 'client-abort' })
    queue.close()
  }
  if (options.signal.aborted) onAbort()
  else options.signal.addEventListener('abort', onAbort, { once: true })

  const liveEnd = session.seq

  try {
    yield {
      type: 'ready',
      hostId: options.hostId,
      sessionId,
      cursor: cursor.next,
      live: true,
    }

    if (startCursor < liveEnd) {
      for (const event of session.snapshotEvents(startCursor as SessionLogOffset, liveEnd as SessionLogOffset)) {
        if (event.seq < cursor.next) continue
        if (event.seq > cursor.next) {
          yield { type: 'end', cursor: cursor.next, reason: 'error' }
          return
        }
        cursor.accept(event)
        yield {
          type: 'event',
          cursor: cursor.next,
          event: toWireEvent(event),
        }
      }
    }

    for await (const frame of queue) {
      if (frame.type === 'event') {
        const acceptance = cursor.inspect(frame.event)
        if (acceptance === 'duplicate') continue
        if (acceptance === 'gap') {
          yield { type: 'end', cursor: cursor.next, reason: 'error' }
          return
        }
        cursor.accept(frame.event)
      }
      yield frame
      if (frame.type === 'end') return
    }
  } finally {
    unsubscribeHeartbeat()
    options.signal.removeEventListener('abort', onAbort)
    for (const dispose of disposers) dispose()
    queue.close()
  }
}
