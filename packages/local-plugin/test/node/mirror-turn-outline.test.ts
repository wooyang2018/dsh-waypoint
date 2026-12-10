import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { harness, parent } from '../support/mirror-fixture.ts'

/**
 * A replayed prompt has to sit where the remote wrote it.
 *
 * `turnOutline` (DSH's own projection) anchors each rail entry on `turn/start`
 * and attaches a prompt preview only to a `user/message` that arrives **after**
 * that turn's start. The mirror breaks that order on its own: `#sendPrompt`
 * appends the optimistic bubble *after* awaiting the forward, so if the replayed
 * `turn/start` lands during that await the local log reads
 *
 * ```text
 * user/message   ← the bubble the user is looking at
 * turn/start     ← the remote's, delivered a moment later
 * ```
 *
 * Every mirrored Session in a real profile showed `prompt: ''` for every turn
 * because of it, while native Sessions showed the text. Nothing else noticed:
 * the bubble renders correctly, so the conversation looked right and only the
 * outline was mute.
 *
 * The fix re-appends the echo as a surface replacement over its own node, which
 * moves it inside the turn without adding a second bubble. Both halves are
 * asserted here, because either one alone is a different bug: no move leaves the
 * outline empty, and an extra node shows the user their own prompt twice.
 */

/** A remote event before the fake host stamps it: everything but its time. */
type RawEvent = Omit<RemoteSessionEvent, 'time'>

const TIME = Date.parse('2026-12-10T00:00:00.000Z')

const start = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/start', data: { turn } })
const end = (turn: number, seq: number): RawEvent => ({
  seq,
  type: 'turn/end',
  data: { turn, reason: { kind: 'completed' } },
})
const say = (text: string, seq: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: { id: `msg-${String(seq)}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})

/** The remote snapshot the fake host serves for `events`. */
function snapshotOf(events: RawEvent[], live = false) {
  return {
    cursor: events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0) + 1,
    live,
    truncated: false,
    events: events.map(event => ({ ...event, time: TIME })),
  }
}

/** Mount one mirror over `events`, with a live Agent so a prompt can be sent. */
async function mounted(events: RawEvent[]) {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, snapshotOf(events))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  const local = test.sessions.get(record.localSessionId)
  assert.ok(local !== undefined, 'the fixture must have a local Session')
  const agent = test.liveAgents.get(record.localSessionId)
  assert.ok(agent !== undefined, 'the fixture must mount an Agent for it')
  return { ...test, record, local, agent }
}

const settle = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 80) })

/** The local log, as the *surface* reads it: replacements shadowed out. */
function order(session: { snapshotEvents(): ReadonlyArray<SurfaceEventLike> }) {
  return surfaceOnly(session)
    .filter(event => event.type === 'turn/start' || event.type === 'user/message')
    .map(event => event.type === 'turn/start'
      ? 'turn/start'
      : `user:${String((event.data as { source?: { kind?: string } }).source?.kind)}`)
}

/** One event, as far as placement questions need to read it. */
interface SurfaceEventLike {
  readonly seq: number
  readonly type: string
  readonly data?: unknown
  readonly surfaceOp?: unknown
}

/**
 * The events still on the surface, in log order.
 *
 * A `surfaceOp: { op: 'replace', startSeq, endSeq }` shadows the nodes it names —
 * they stay in the log, which is the whole point of an append-only surface, but
 * they are no longer visible. Reading the raw log would count a re-placed prompt
 * twice and make the fix look like the duplicate it exists to avoid.
 *
 * @param session - the local Session to read.
 * @returns the visible events.
 */
function surfaceOnly(session: { snapshotEvents(): ReadonlyArray<SurfaceEventLike> }): SurfaceEventLike[] {
  const shadowed = new Set<number>()
  const events = session.snapshotEvents()
  for (const event of events) {
    const span = event.surfaceOp
    if (typeof span !== 'object' || span === null) continue
    const { op, startSeq, endSeq } = span as { op?: unknown; startSeq?: number; endSeq?: number }
    if (op !== 'replace' || typeof startSeq !== 'number' || typeof endSeq !== 'number') continue
    for (let seq = startSeq; seq <= endSeq; seq += 1) shadowed.add(seq)
  }
  return events.filter(event => !shadowed.has(event.seq))
}

/** The visible `user/message` nodes the local transcript holds. */
function prompts(session: { snapshotEvents(): ReadonlyArray<SurfaceEventLike> }) {
  return surfaceOnly(session).filter(event => event.type === 'user/message')
}

describe('placing a replayed prompt inside its turn', () => {
  it('moves the echo after the turn start when the bubble was written first', async () => {
    // The race: the bubble exists, then the remote's turn start arrives during
    // the send, so the echo has to be re-placed.
    const log: RawEvent[] = [start(1, 0), say('hello', 1), end(1, 2)]
    const test = await mounted(log)
    try {
      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'second prompt' }] })
      await settle()
      // The seeded turn's prompt, then the optimistic bubble with no turn start
      // of its own yet — which is exactly the order the outline cannot read.
      assert.deepEqual(
        order(test.local),
        ['turn/start', 'user:user', 'user:user'],
        'the optimistic bubble is in the log, before any turn start',
      )

      // The host answers: its own turn/start, then the echo of the prompt.
      log.push(start(2, 3), say('second prompt', 4), end(2, 5))
      test.setSnapshot(parent.sessionId, snapshotOf(log, true))
      await test.poll(parent.sessionId)

      assert.deepEqual(
        order(test.local),
        ['turn/start', 'user:user', 'turn/start', 'user:user'],
        'the echo lands inside its turn, after the turn start',
      )
      assert.equal(prompts(test.local).length, 2, 'and it is still one bubble, not two')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('leaves an echo that already follows its turn start exactly where it is', async () => {
    // The ordinary path, and the reason the move is conditional: the remote's
    // `turn/start` reached this side *before* the prompt was sent, so the
    // optimistic bubble already sits inside its turn and re-appending it would be
    // an extra log event per prompt for every user, to fix an order that was
    // already right.
    const log: RawEvent[] = [start(1, 0), say('hello', 1), end(1, 2), start(2, 3)]
    const test = await mounted(log)
    try {
      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'second prompt' }] })
      await settle()
      assert.deepEqual(
        order(test.local),
        ['turn/start', 'user:user', 'turn/start', 'user:user'],
        'the optimistic bubble is already inside the turn it belongs to',
      )

      log.push(say('second prompt', 4), end(2, 5))
      test.setSnapshot(parent.sessionId, snapshotOf(log, true))
      await test.poll(parent.sessionId)

      const events = test.local.snapshotEvents()
      const replacements = events.filter(event =>
        typeof event.surfaceOp === 'object' && event.surfaceOp !== null
        && (event.surfaceOp as { op?: string }).op === 'replace')
      assert.deepEqual(replacements, [], 'an echo that needs no move is not re-appended')
      assert.deepEqual(
        order(test.local),
        ['turn/start', 'user:user', 'turn/start', 'user:user'],
        'one prompt per turn, in the order the remote produced',
      )
      assert.equal(prompts(test.local).length, 2, 'two visible prompts, one per turn')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps the bubble the user is looking at when the node cannot be replaced', async () => {
    // A local compaction can shadow the node the bubble occupied. The echo then
    // has no span to replace, and the only safe answer is the pre-fix behaviour:
    // leave the bubble alone rather than append a second copy of it.
    const log: RawEvent[] = [start(1, 0), say('hello', 1), end(1, 2)]
    const test = await mounted(log)
    try {
      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'second prompt' }] })
      await settle()
      const before = prompts(test.local).length

      log.push(start(2, 3), say('second prompt', 4), end(2, 5))
      test.setSnapshot(parent.sessionId, snapshotOf(log, true))
      await test.poll(parent.sessionId)

      assert.equal(prompts(test.local).length, before, 'no duplicate bubble, ever')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
