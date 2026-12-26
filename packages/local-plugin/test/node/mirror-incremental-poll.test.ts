/**
 * Steady-state polls ask for the delta and never re-enter projection for events
 * the mirror already consumed.
 *
 * The remote answer is paged forward from `lastSeq`, so a burst larger than one
 * page is drained over several polls without a gap. An older agent that ignores
 * `from` still answers with the whole tail; the local early exit keeps those
 * duplicates out of `#projectEvent`, including its projection lock.
 *
 * @module test/mirror-incremental-poll
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { harness, parent } from '../support/mirror-fixture.ts'

type RawEvent = Omit<RemoteSessionEvent, 'time'>

function snapshotOf(events: RawEvent[], live = true, cursor?: number) {
  return {
    cursor: cursor ?? (events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0) + 1),
    live,
    truncated: false,
    events: events.map(event => ({ ...event, time: Date.parse('2026-12-26T00:00:00.000Z') })),
  }
}

const start = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/start', data: { turn } })
const say = (turn: number, text: string, seq: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
const end = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/end', data: { turn } })

/** One complete turn, seqs 0..2. */
const HEALTHY = [start(1, 0), say(1, 'hello', 1), end(1, 2)]

async function mounted(live = true) {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, snapshotOf(HEALTHY, live, 3))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the remote session was mirrored')
  const local = test.sessions.get(record.localSessionId)
  assert.ok(local !== undefined, 'the local mirror session exists')
  return { ...test, local, record }
}

async function lastSeqOf(test: ReturnType<typeof harness>): Promise<number> {
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the mirrored record exists')
  return record.lastSeq
}

function gapsIn(session: { snapshotEvents(): Array<{ type: string }> }): number {
  return session.snapshotEvents().filter(event => event.type === 'plugin:dsh-waypoint/log-gap').length
}

function userTexts(session: { snapshotEvents(): Array<{ type: string; data: unknown }> }): string[] {
  return session.snapshotEvents()
    .filter(event => event.type === 'user/message')
    .flatMap(event => {
      const content = (event.data as { content?: Array<{ type?: string; text?: string }> }).content ?? []
      return content.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text as string)
    })
}

describe('incremental snapshot polling', () => {
  it('asks from lastSeq, projects one new event once, and sends an empty page when caught up', async () => {
    const test = await mounted()
    try {
      test.snapshotCalls.length = 0
      await test.poll(parent.sessionId)
      assert.deepEqual(test.snapshotCalls, [{
        sessionId: parent.sessionId,
        limit: 2_000,
        from: 3,
      }], 'a caught-up poll still starts at the mirror position')
      assert.equal(gapsIn(test.local), 0)

      const grown = [...HEALTHY, start(2, 3), say(2, 'only once', 4), end(2, 5)]
      test.setSnapshot(parent.sessionId, snapshotOf(grown, true, 6))
      const before = test.local.snapshotEvents().length
      await test.poll(parent.sessionId)
      assert.equal(test.snapshotCalls.at(-1)?.from, 3)
      assert.equal(userTexts(test.local).filter(text => text === 'only once').length, 1)
      assert.equal(test.local.snapshotEvents().length, before + 3)
      assert.equal(await lastSeqOf(test), 6)

      const lengthAfterGrowth = test.local.snapshotEvents().length
      await test.poll(parent.sessionId)
      assert.equal(test.snapshotCalls.at(-1)?.from, 6)
      assert.equal(test.local.snapshotEvents().length, lengthAfterGrowth, 'the empty delta appends nothing')
      assert.equal(await lastSeqOf(test), 6)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('drains a burst larger than one page over several polls without a gap', async () => {
    const test = harness()
    test.setRemote([parent])
    test.setMirrorMaxEvents(100)
    test.setSnapshot(parent.sessionId, snapshotOf(HEALTHY, true, 3))
    await test.service.start()
    const record = Object.values((await test.state()).sessions)
      .find(candidate => candidate.remoteSessionId === parent.sessionId)
    assert.ok(record !== undefined)
    const local = test.sessions.get(record.localSessionId)
    assert.ok(local !== undefined)
    try {
      const burst: RawEvent[] = []
      let seq = 3
      for (let turn = 2; turn <= 126; turn += 1) {
        burst.push(start(turn, seq), end(turn, seq + 1))
        seq += 2
      }
      const grown = [...HEALTHY, ...burst]
      test.setSnapshot(parent.sessionId, snapshotOf(grown, true, seq))
      test.snapshotCalls.length = 0
      const before = local.snapshotEvents().length

      await test.poll(parent.sessionId)
      assert.equal(test.snapshotCalls.at(-1)?.from, 3)
      assert.equal(test.snapshotCalls.at(-1)?.limit, 100)
      assert.equal(local.snapshotEvents().length, before + 100)
      assert.equal(await lastSeqOf(test), 103)
      assert.equal(gapsIn(local), 0)

      await test.poll(parent.sessionId)
      assert.equal(test.snapshotCalls.at(-1)?.from, 103)
      assert.equal(local.snapshotEvents().length, before + 200)
      assert.equal(await lastSeqOf(test), 203)
      assert.equal(gapsIn(local), 0)

      await test.poll(parent.sessionId)
      assert.equal(test.snapshotCalls.at(-1)?.from, 203)
      assert.equal(local.snapshotEvents().length, before + 250)
      assert.equal(await lastSeqOf(test), 253)
      assert.equal(gapsIn(local), 0)

      await test.poll(parent.sessionId)
      assert.equal(test.snapshotCalls.at(-1)?.from, 253)
      assert.equal(local.snapshotEvents().length, before + 250)
      assert.deepEqual(
        test.snapshotCalls.map(call => call.from),
        [3, 103, 203, 253],
        'each poll resumes exactly where the previous page ended',
      )
      assert.equal(gapsIn(local), 0, 'paging forward never records a hole')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('stays correct when an older agent ignores from and keeps returning the full tail', async () => {
    const test = await mounted()
    try {
      test.setSnapshotIgnoresFrom(true)
      const grown = [...HEALTHY, start(2, 3), say(2, 'old agent', 4), end(2, 5)]
      test.setSnapshot(parent.sessionId, snapshotOf(grown, true, 6))
      test.snapshotCalls.length = 0
      await test.poll(parent.sessionId)
      assert.equal(test.snapshotCalls.at(-1)?.from, 3)
      assert.equal(userTexts(test.local).filter(text => text === 'hello').length, 1, 'consumed events are skipped')
      assert.equal(userTexts(test.local).filter(text => text === 'old agent').length, 1)
      assert.equal(await lastSeqOf(test), 6)

      const lengthAfterGrowth = test.local.snapshotEvents().length
      await test.poll(parent.sessionId)
      assert.equal(test.snapshotCalls.at(-1)?.from, 6)
      assert.equal(test.local.snapshotEvents().length, lengthAfterGrowth, 'a full duplicate tail appends nothing')
      assert.equal(await lastSeqOf(test), 6)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not wait for a held projection lock to skip consumed events', async () => {
    const test = await mounted()
    try {
      const data = Buffer.from([1, 2, 3])
      const attachmentId = `sha256:${createHash('sha256').update(data).digest('hex')}`
      const ref = { attachmentId, mediaType: 'image/png', bytes: data.byteLength, width: 1, height: 1 }
      test.setRemoteAttachment(attachmentId, data)
      const imageEvent: RawEvent = {
        seq: 4,
        type: 'user/message',
        data: {
          turn: 2,
          source: { kind: 'user' },
          content: [{ type: 'image', attachment: ref }],
        },
      }
      const grown = [...HEALTHY, start(2, 3), imageEvent, end(2, 5)]
      test.setSnapshot(parent.sessionId, snapshotOf(grown, true, 6))

      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let entered!: () => void
      const enteredRead = new Promise<void>(resolve => { entered = resolve })
      test.gateAttachmentRead(gate, entered)

      const firstPoll = test.poll(parent.sessionId)
      await enteredRead
      assert.equal(await lastSeqOf(test), 4, 'the first poll is holding the projection lock on seq 4')

      // The second poll emulates an old agent answering a duplicate-only tail
      // whose cursor is already at the mirror position. Nothing in it is new.
      test.setSnapshotIgnoresFrom(true)
      test.setSnapshot(parent.sessionId, snapshotOf([...HEALTHY, start(2, 3)], true, 4))
      const secondPoll = test.poll(parent.sessionId)
      let secondResolved = false
      try {
        const outcome = await Promise.race([
          secondPoll.then(() => 'done' as const),
          new Promise<'waiting'>(resolve => setTimeout(() => resolve('waiting'), 500)),
        ])
        secondResolved = outcome === 'done'
        assert.equal(secondResolved, true, 'a duplicate-only poll must finish without acquiring the held projection lock')
      } finally {
        test.releaseAttachmentRead()
        release()
        await firstPoll
        if (!secondResolved) await secondPoll
      }
      assert.equal(await lastSeqOf(test), 6)
      assert.equal(test.local.snapshotEvents().filter(event => event.type === 'user/message').length, 2)
    } finally {
      test.releaseAttachmentRead()
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
