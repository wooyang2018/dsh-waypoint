/**
 * Cancelling a mirrored Session writes nothing and stops nothing.
 *
 * The turn belongs to the remote. A cancel used to answer that on this side: it
 * appended a synthetic `turn/end` and set the local Agent idle, and the remote's
 * own `turn/end` then had to be filtered out of the replay so the same turn was
 * not closed twice. That made the local log a second writer of the one fact the
 * remote owns, with a bookkeeping table (`closedTurns`) to remember which ends it
 * had invented, and a stop button that disappeared while the host was still
 * working.
 *
 * What is left is what the remote says, read from its log:
 *
 * - a cancel marks the forwarded entries and drops them, so a stopped prompt
 *   cannot claim the next message another client sends;
 * - the local Agent keeps reporting `running` until a `turn/end` arrives;
 * - a prompt the user stopped is not reported as a failure.
 *
 * @module test/mirror-cancel
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { harness, parent } from '../support/mirror-fixture.ts'

/** A remote event before the fake host stamps it: everything but its time. */
type RawEvent = Omit<RemoteSessionEvent, 'time'>

function snapshotOf(events: readonly RawEvent[], live = false) {
  return {
    cursor: (events.at(-1)?.seq ?? -1) + 1,
    live,
    truncated: false,
    events: events.map(entry => ({ ...entry, time: Date.parse('2026-12-10T00:00:00.000Z') })),
  }
}

const start = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/start', data: { turn } })
const say = (turn: number, text: string, seq: number, rpcId?: string): RawEvent => ({
  seq,
  type: 'user/message',
  data: {
    turn,
    source: rpcId === undefined ? { kind: 'user' } : { kind: 'user', rpcId },
    content: [{ type: 'text', text }],
  },
})
const end = (turn: number, seq: number): RawEvent => ({
  seq,
  type: 'turn/end',
  data: { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } },
})

/** One complete first turn, the history every case starts from. */
const HISTORY: RawEvent[] = [start(1, 0), say(1, 'earlier', 1), end(1, 2)]

/**
 * Mount one mirror over the completed first turn, then project `log` into it.
 *
 * The mount seeds without projecting: `running` only becomes true when a
 * `turn/start` is *projected* by a poll, so a case that needs an open turn has
 * to poll one in rather than seed it.
 *
 * @param log - the remote events to project after the mount.
 */
async function mounted(log: RawEvent[] = HISTORY) {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, snapshotOf(HISTORY, true))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  const local = test.sessions.get(record.localSessionId)
  assert.ok(local !== undefined, 'the fixture must have a local Session')
  const agent = test.liveAgents.get(record.localSessionId)
  assert.ok(agent !== undefined, 'the fixture must mount an Agent for it')
  const runtime = test.service.runtimeForLocalSession(record.localSessionId)
  assert.ok(runtime !== undefined, 'the mirror must have a mounted runtime')
  if (log.length > HISTORY.length) {
    test.setSnapshot(parent.sessionId, snapshotOf(log, true))
    await test.poll(parent.sessionId)
  }
  return { ...test, record, local, agent, runtime }
}

const settle = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 40) })

/** The `turn/end` turns the local log holds, in order. */
function turnEnds(local: { snapshotEvents(): Array<{ type: string; data?: unknown }> }): number[] {
  return local.snapshotEvents()
    .filter(event => event.type === 'turn/end')
    .map(event => (event.data as { turn?: number }).turn ?? -1)
}

describe('cancelling a mirrored turn', () => {
  it('writes no end of its own and keeps the Agent running until the host ends the turn', async () => {
    // The whole change in one case. Stop is a request to the host, not a fact
    // about the turn: the log says the turn ended when the remote's `turn/end`
    // arrives, and not before. A synthetic end here is what let the transcript
    // claim a finished turn the host was still running.
    const log = [...HISTORY, start(2, 3), say(2, 'work in progress', 4)]
    const test = await mounted(log)
    try {
      assert.equal(test.runtime.running, true, 'the projected turn/start means the mirror is running')
      assert.deepEqual(turnEnds(test.local), [1], 'only the turn the remote ended is closed')

      test.agent.cancel()
      await settle()

      assert.deepEqual(test.cancelled, [parent.sessionId], 'the request reached the host')
      assert.deepEqual(turnEnds(test.local), [1], 'and this side wrote no end the remote did not send')
      assert.equal(test.runtime.running, true, 'so the UI still shows a turn the host has not ended')

      // The remote answers the cancel in its own log, which is the only end there is.
      log.push(end(2, 5))
      test.setSnapshot(parent.sessionId, snapshotOf(log, true))
      await test.poll(parent.sessionId)

      assert.deepEqual(turnEnds(test.local), [1, 2], 'the remote\'s end is replayed as itself, once')
      assert.equal(test.runtime.running, false, 'and it is what stops the local Agent')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('does not report a prompt the user stopped as a failure', async () => {
    // The prompt is in flight when Stop is pressed: the host takes the cancel,
    // then answers the prompt it had already accepted. Telling the user their
    // message "could not be forwarded" would be false — the host has it — and
    // the notice would arrive beside the turn the host is still ending.
    const test = await mounted()
    try {
      let release = (): void => {}
      const gate = new Promise<void>(resolve => { release = resolve })
      let entered = false
      test.gatePromptSession(gate, () => { entered = true })

      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'stop me' }] })
      await settle()
      assert.equal(entered, true, 'the prompt is inside the host call')

      test.agent.cancel()
      await settle()
      test.releasePromptSession()
      release()
      await settle()

      assert.deepEqual(test.service.takeNotices(), [], 'a stopped prompt is not a failure')
      assert.equal(
        test.warnings.some(line => line.includes('remote prompt failed')),
        false,
        'and nothing is logged as one either',
      )
    } finally {
      test.releasePromptSession()
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('still reports a prompt the host refused while it was in flight', async () => {
    // The other side of the same window: the user did not stop anything, so a
    // refusal is a real failure and must reach the notice surface.
    const test = await mounted()
    try {
      let release = (): void => {}
      const gate = new Promise<void>(resolve => { release = resolve })
      test.gatePromptSession(gate, () => {})
      test.setFailPrompt(true)

      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'will fail' }] })
      await settle()
      test.releasePromptSession()
      release()
      await settle()

      const [notice] = test.service.takeNotices()
      assert.equal(notice?.kind, 'mirrorPromptFailed', 'a refused prompt is reported')
      assert.equal(test.runtime.running, false, 'and nothing is running for a prompt the host never took')
    } finally {
      test.releasePromptSession()
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps running when the host refuses the cancel', async () => {
    // The one case where this side does set the status: nothing was cancelled, so
    // the turn the remote is running is still running, and Stop must stay
    // available. This is not a local copy of an event — it is the absence of one.
    const log = [...HISTORY, start(2, 3), say(2, 'still working', 4)]
    const test = await mounted(log)
    try {
      test.setCancelFailure(new Error('remote cancel failed'))
      test.agent.cancel()
      await settle()

      assert.deepEqual(turnEnds(test.local), [1], 'a refused cancel writes nothing')
      assert.equal(test.runtime.running, true, 'and the turn keeps running')
      assert.deepEqual(test.service.takeNotices(), [], 'a refused cancel is not a failed prompt')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('is not stopped by the end of an older turn', async () => {
    // The prompt forwarded while idle is waiting for a *new* turn. A `turn/end`
    // replayed for an earlier turn — a late answer from the host, or a turn that
    // closed on another client — says nothing about the one being awaited, and
    // reading it as that turn's end would stop the UI while the host is starting
    // the turn the user just asked for.
    const test = await mounted()
    try {
      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'next turn' }] })
      await settle()
      assert.equal(test.runtime.running, true, 'the forwarded prompt is waiting for its turn')

      // The host answers the first turn again (a re-read of its log, seq reused),
      // which projects no new node but is a `turn/end` for turn 1.
      test.setSnapshot(parent.sessionId, snapshotOf(HISTORY, true))
      await test.poll(parent.sessionId)

      assert.equal(test.runtime.running, true, 'an end for turn 1 does not end the awaited turn')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('leaves a stopped prompt nothing that could claim another client\'s message', async () => {
    // The entry a cancel leaves behind is what used to swallow the next message
    // with the same text. A cancel marks its entries before clearing the list, so
    // the sender knows it was stopped rather than echoed, and an echo that arrives
    // afterwards is history.
    const test = await mounted()
    try {
      let release = (): void => {}
      const gate = new Promise<void>(resolve => { release = resolve })
      test.gatePromptSession(gate, () => {})

      test.agent.send({
        role: 'user',
        source: { kind: 'user', rpcId: 'stopped-1' },
        content: [{ type: 'text', text: 'same words' }],
      })
      await settle()
      test.agent.cancel()
      await settle()
      test.releasePromptSession()
      release()
      await settle()

      const log = [...HISTORY, start(2, 3), say(2, 'same words', 4, 'someone-else'), end(2, 5)]
      test.setSnapshot(parent.sessionId, snapshotOf(log, true))
      await test.poll(parent.sessionId)

      const texts = test.local.snapshotEvents()
        .filter(event => event.type === 'user/message')
        .map(event => JSON.stringify(event.data))
      assert.equal(
        texts.filter(text => text.includes('same words')).length,
        1,
        'the other client\'s message is appended once, as itself',
      )
      assert.deepEqual(test.runtime.pendingUsers, [], 'and nothing of the stopped prompt is left behind')
    } finally {
      test.releasePromptSession()
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
