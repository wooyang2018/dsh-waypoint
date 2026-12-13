/**
 * A seed reaches as deep as the configured window, not as deep as one reply.
 *
 * `mirrorMaxEvents` says how much history this side wants. It used to be a wish:
 * the snapshot is bounded by one reply, so a Session longer than that bound came
 * back `truncated` and the mirror kept only the newest part, silently. The setting
 * therefore described the *host's* reply size rather than this side's window, and
 * changing it changed nothing.
 *
 * The paged read is what makes it a setting. Pages are read backwards from the
 * oldest sequence the snapshot carried, and the window rule is untouched:
 * `seedWindow` still decides where a seed may start, so widening can only move
 * that boundary earlier — never into the middle of a turn.
 *
 * A host too old for the page route keeps the old behaviour exactly, which is the
 * control case below.
 *
 * @module test/mirror-deep-seed
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { SessionSnapshot } from '@dsh-waypoint/protocol'

import { DEFAULT_CAPABILITIES, harness, parent } from '../support/mirror-fixture.ts'

/**
 * A truncated tail of `count` events ending at `end`.
 *
 * Plain objects rather than the wire type: the fixture's page staging takes the
 * raw shape the fake host serves, and a cast to `RemoteSessionEvent` here would
 * hide a drift between this builder and what the mirror actually reads.
 */
function tail(end: number, count: number): Array<{ seq: number; time: string; type: string; data: unknown }> {
  const events: Array<{ seq: number; time: string; type: string; data: unknown }> = []
  for (let seq = end - count + 1; seq <= end; seq += 1) {
    events.push({
      seq,
      time: '2026-10-25T10:00:00.000Z',
      // Alternating start/end so every consecutive pair is one complete turn,
      // which is what lets `seedWindow` accept any even-length slice of it.
      type: seq % 2 === 0 ? 'turn/start' : 'turn/end',
      data: { turn: Math.floor(seq / 2) },
    })
  }
  return events
}

/** One mounted mirror whose host can serve pages. */
async function mounted(options: { readonly pages?: boolean } = {}) {
  // The snapshot must be plainly shorter than `mirrorMaxEvents` (default 2000),
  // because widening only runs for a truncated window that is short of it.
  const test = harness()
  test.setRemote([parent])
  const events = tail(199, 100) as unknown as SessionSnapshot['events']
  test.setSnapshot(parent.sessionId, {
    cursor: 200,
    live: false,
    truncated: true,
    events,
  })
  if (options.pages !== false) {
    // The fake serves the 100 events immediately before the snapshot's oldest.
    test.setEventPages(parent.sessionId, [tail(99, 100)])
  } else {
    // An agent one release behind: the route does not exist, so the capability is
    // withheld and the widening step must not be attempted at all.
    test.setCapabilities(
      DEFAULT_CAPABILITIES.filter(capability => capability !== 'session.event-page'),
    )
  }
  await test.service.start()
  return test
}

describe('a truncated seed', () => {
  it('is widened with pages when the host can serve them', async () => {
    const test = await mounted()
    try {
      // One page covering the whole shortfall: the window is 2000 by default and
      // the snapshot held 100, so the gap is 1900 events and the read is asked for
      // exactly that. The point is that the *configuration* decided the depth —
      // before this, the snapshot's own bound did.
      assert.deepEqual(test.eventPageCalls, [{ sessionId: parent.sessionId, from: 0, count: 1900 }],
        'the shortfall to `mirrorMaxEvents`, not one snapshot worth')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps the truncated snapshot when the host predates the route', async () => {
    // The control: an older agent must behave exactly as it did before pages
    // existed, rather than failing the mount while trying to widen.
    const test = await mounted({ pages: false })
    try {
      assert.deepEqual(test.eventPageCalls, [], 'no page was requested of a host that cannot serve one')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
