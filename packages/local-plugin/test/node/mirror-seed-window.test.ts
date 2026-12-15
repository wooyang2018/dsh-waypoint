/**
 * The seed window of a truncated remote log.
 *
 * A capped snapshot can begin mid-turn; replaying that partial turn gives a local
 * log whose opening turn cannot fold. The window rule is one function now, and this
 * pins the three outcomes: untouched, one complete turn, and a tail that never
 * closes.
 *
 * @module test/mirror-seed-window
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'
import { seedWindow, seedableInboxEvents } from '../../src/mirror/events.ts'

/** One event, with just the fields the window rule reads. */
function event(seq: number, type: string): RemoteSessionEvent {
  return { seq, type, time: seq, data: null } as RemoteSessionEvent
}

describe('mirror seed window', () => {
  it('passes an untruncated log through', () => {
    const events = [event(1, 'user/message'), event(2, 'turn/start')]
    const window = seedWindow({ truncated: false, events })
    assert.deepEqual(window.events.map(entry => entry.seq), [1, 2])
    assert.equal(window.endSeq, 2)
  })

  it('starts a truncated tail at its first complete turn', () => {
    const events = [
      event(4, 'user/message'),
      event(5, 'turn/start'),
      event(6, 'user/message'),
      event(7, 'turn/end'),
      event(8, 'turn/start'),
    ]
    const window = seedWindow({ truncated: true, events })
    assert.deepEqual(window.events.map(entry => entry.seq), [5, 6, 7], 'the half turn at the end is dropped')
    assert.equal(window.endSeq, 7)
  })

  it('keeps a tail that never closes rather than seeding nothing', () => {
    const events = [event(4, 'user/message'), event(5, 'turn/start'), event(6, 'user/message')]
    const window = seedWindow({ truncated: true, events })
    assert.deepEqual(window.events.map(entry => entry.seq), [5, 6], 'a visible partial turn beats an empty mirror')
    assert.equal(window.endSeq, 6)
  })
})

describe('inbox splices in a truncated seed', () => {
  function splice(seq: number, start: number, removedCount: number, inserted = 0): RemoteSessionEvent {
    return {
      seq,
      type: 'agent/inbox/spliced',
      time: seq,
      data: {
        target: 'next-turn',
        start,
        removedCount,
        inserted: Array.from({ length: inserted }, (_, index) => ({
          id: `message-${seq}-${index}`,
          role: 'user',
          content: [{ type: 'text', text: 'queued' }],
        })),
      },
    } as RemoteSessionEvent
  }

  it('drops a splice whose removed item is outside the window', () => {
    const events = [
      event(24494, 'turn/start'),
      splice(24495, 0, 1),
      splice(24885, 0, 0, 1),
      splice(24887, 0, 1),
      event(24888, 'turn/end'),
    ]
    const seedable = seedableInboxEvents(events)
    assert.deepEqual(seedable.map(entry => entry.seq), [24494, 24885, 24887, 24888])
  })

  it('keeps every splice in a window whose queue starts empty', () => {
    const events = [
      splice(1, 0, 0, 1),
      splice(2, 0, 1),
    ]
    assert.deepEqual(seedableInboxEvents(events).map(entry => entry.seq), [1, 2])
  })

  it('drops a splice that would duplicate a pending message id', () => {
    const events = [
      splice(1, 0, 0, 1),
      splice(2, 1, 0, 1),
    ]
    events[1] = {
      seq: 2,
      time: 2,
      type: 'agent/inbox/spliced',
      data: {
        target: 'next-turn',
        start: 1,
        inserted: [{ id: 'message-1-0', role: 'user', content: [] }],
      },
    } as RemoteSessionEvent
    assert.deepEqual(seedableInboxEvents(events).map(entry => entry.seq), [1])
  })
})
