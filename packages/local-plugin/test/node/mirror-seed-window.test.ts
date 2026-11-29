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
import { seedWindow } from '../../src/mirror/events.ts'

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
