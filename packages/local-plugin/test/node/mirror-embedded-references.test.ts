/**
 * Remote logs number their events independently of the local mirror's log.
 *
 * Title events, compaction shadow ranges and image-offload targets carry
 * sequence references inside `data`, not only in the event envelope. Replaying
 * those numbers unchanged makes the local log cite unrelated events or itself;
 * the V4 loader rejects the Session as corrupt. These cases cover both the seed
 * and live replay paths, including events whose references cannot be mapped and
 * therefore cannot be represented locally at all.
 *
 * @module test/mirror-embedded-references
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { remapRemoteEvent } from '../../src/mirror/events.ts'
import { REMOTE_EVENT_TIME, harness, parent } from '../support/mirror-fixture.ts'
import { assertValidV4LocalLog } from '../support/v4-validator.ts'

/** A remote event before the fake host stamps it: everything but its time. */
type RawEvent = Omit<RemoteSessionEvent, 'time'>

function snapshotOf(events: RawEvent[], live = false) {
  return {
    cursor: events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0) + 1,
    live,
    truncated: false,
    events: events.map(event => ({ ...event, time: REMOTE_EVENT_TIME })),
  }
}

/** Remote-injected model context: dropped by the mirror, which creates the offset. */
const injected = (seq: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'Project rules' }] },
})

const say = (seq: number, text: string): RawEvent => ({
  seq,
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

const title = (seq: number, messageSeqs: number[]): RawEvent => ({
  seq,
  type: 'session/title',
  data: { title: 'A title', messageSeqs, source: { kind: 'fallback' } },
})

const titleRequest = (seq: number, messageSeqs: number[]): RawEvent => ({
  seq,
  type: 'session/title-llm-request',
  data: {
    titleProvider: 'session-title-all-prompts-llm',
    messageSeqs,
    route: { provider: 'test-provider', model: 'test-model' },
    system: 'Create a concise title.',
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: 'Generate the session title.' }],
      source: { kind: 'dsh-session-title-llm' },
    }],
    maxTokens: 64,
  },
})

async function mounted(events: RawEvent[], prepare?: (test: ReturnType<typeof harness>) => void) {
  const test = harness()
  prepare?.(test)
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, snapshotOf(events, true))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the remote Session was mirrored')
  const local = test.sessions.get(record.localSessionId) as unknown as {
    snapshotEvents(): Array<{ seq: number; type: string; data: Record<string, unknown> }>
  }
  assert.ok(local !== undefined, 'the local mirror Session exists')
  return { ...test, local, record }
}

function messageSeqsOf(event: { data: Record<string, unknown> }): unknown {
  return event.data.messageSeqs
}

describe('sequence references embedded in mirrored event payloads', () => {
  it('maps title references during seeding', async () => {
    const base: RawEvent[] = [injected(0), say(1, 'hello')]
    const test = await mounted([...base, title(2, [1]), titleRequest(3, [1])])
    try {
      const local = test.local.snapshotEvents()
      const user = local.find(event => event.type === 'user/message')
      assert.ok(user !== undefined)
      assert.equal(user.seq, 0, 'the dropped preamble creates a remote/local offset')

      const seededTitle = local.find(event => event.type === 'session/title')
      const seededRequest = local.find(event => event.type === 'session/title-llm-request')
      assert.ok(seededTitle !== undefined)
      assert.ok(seededRequest !== undefined)
      assert.deepEqual(messageSeqsOf(seededTitle), [user.seq])
      assert.deepEqual(messageSeqsOf(seededRequest), [user.seq])
      assertValidV4LocalLog(local)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('maps title references on live updates and keeps each prompt pointing at its local message', async () => {
    const base: RawEvent[] = [injected(0), say(1, 'hello')]
    const test = await mounted(base)
    try {
      const firstWave: RawEvent[] = [...base, title(2, [1]), titleRequest(3, [1])]
      test.setSnapshot(parent.sessionId, snapshotOf(firstWave, true))
      await test.poll(parent.sessionId)

      const firstLocal = test.local.snapshotEvents()
      const firstRequest = firstLocal.find(event => event.type === 'session/title-llm-request')
      assert.ok(firstRequest !== undefined)
      assert.deepEqual(messageSeqsOf(firstRequest), [0])
      const remoteTitle = firstLocal.find(event => event.type === 'session/title'
        && (event.data.source as { kind?: string } | undefined)?.kind === 'fallback')
      const pin = firstLocal.find(event => event.type === 'session/title'
        && (event.data.source as { kind?: string } | undefined)?.kind === 'user')
      assert.ok(remoteTitle !== undefined)
      assert.ok(pin !== undefined, 'the local title pin was appended beside the remote title')
      assert.notEqual(pin.seq, remoteTitle.seq)
      const runtime = test.service.runtimeForLocalSession(test.record.localSessionId)
      assert.ok(runtime !== undefined)
      assert.equal(
        runtime.replay.remoteToLocalSeq.get(2),
        remoteTitle.seq,
        'the remote title maps to its own local event, not the pin appended after it',
      )
      assert.equal(runtime.replay.remoteToLocalSeq.get(3), firstRequest.seq)

      const secondWave: RawEvent[] = [
        ...firstWave,
        say(4, 'again'),
        titleRequest(5, [1, 4]),
      ]
      test.setSnapshot(parent.sessionId, snapshotOf(secondWave, true))
      await test.poll(parent.sessionId)

      const local = test.local.snapshotEvents()
      const requests = local.filter(event => event.type === 'session/title-llm-request')
      assert.equal(requests.length, 2, 'both title requests reached the local log')
      const latest = requests.at(-1)
      assert.ok(latest !== undefined)
      const users = local.filter(event => event.type === 'user/message')
      assert.equal(users.length, 2, 'both human messages are local log events')
      assert.deepEqual(
        messageSeqsOf(latest),
        users.map(event => event.seq),
        'both references follow the remote messages into local numbering',
      )
      assert.notDeepEqual(messageSeqsOf(latest), [1, 4], 'the remote numbers must not survive')
      assertValidV4LocalLog(local)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('omits title events whose cited prompts never reached the local log', async () => {
    const base: RawEvent[] = [injected(0), say(1, 'hello')]
    const test = await mounted(base)
    try {
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...base,
        title(2, [9]),
        titleRequest(3, [9]),
      ], true))
      await test.poll(parent.sessionId)

      const local = test.local.snapshotEvents()
      assert.equal(
        local.some(event => event.type === 'session/title-llm-request'),
        false,
        'a request with no representable source message must not be appended',
      )
      assert.equal(
        local.some(event => event.type === 'session/title'),
        false,
        'a non-user title cannot keep an empty reference list',
      )
      assertValidV4LocalLog(local)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps mapped title references when older cited prompts are outside the window', async () => {
    const base: RawEvent[] = [injected(0), say(1, 'hello')]
    const test = await mounted(base)
    try {
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...base,
        title(2, [1, 9]),
        titleRequest(3, [1, 9]),
      ], true))
      await test.poll(parent.sessionId)

      const local = test.local.snapshotEvents()
      const keptTitle = local.find(event => event.type === 'session/title')
      const keptRequest = local.find(event => event.type === 'session/title-llm-request')
      assert.ok(keptTitle !== undefined)
      assert.ok(keptRequest !== undefined)
      assert.deepEqual(messageSeqsOf(keptTitle), [0])
      assert.deepEqual(messageSeqsOf(keptRequest), [0])
      assertValidV4LocalLog(local)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('remaps image-offload targets and drops an offload with none left', async () => {
    const base: RawEvent[] = [injected(0), say(1, 'hello')]
    const test = await mounted(base)
    try {
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...base,
        {
          seq: 2,
          type: 'image/offload',
          data: {
            targets: [
              { seq: 1, imageIndexes: [0] },
              { seq: 0, imageIndexes: [1] },
            ],
          },
        },
        {
          seq: 3,
          type: 'image/offload',
          data: { targets: [{ seq: 0, imageIndexes: [0] }] },
        },
      ], true))
      await test.poll(parent.sessionId)

      const offloads = test.local.snapshotEvents().filter(event => event.type === 'image/offload')
      assert.equal(offloads.length, 1, 'the offload with only dropped targets is omitted')
      assert.deepEqual(offloads[0]?.data.targets, [{ seq: 0, imageIndexes: [0] }])
      assertValidV4LocalLog(test.local.snapshotEvents())
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('remaps compaction prune shadow ranges into local numbering', () => {
    const remapped = remapRemoteEvent({
      seq: 9,
      type: 'compaction/prune',
      time: REMOTE_EVENT_TIME,
      data: {
        shadowedRange: { start: 4, end: 7 },
        shadowedSeqs: [4, 7],
        shadowedTokenCount: 10,
      },
    }, new Map([[4, 1], [7, 3]]))
    assert.deepEqual(remapped.data, {
      shadowedRange: { start: 1, end: 3 },
      shadowedSeqs: [1, 3],
      shadowedTokenCount: 10,
    })
  })

  it('writes a compaction transaction whose shadow refs pass the real V4 validator', async () => {
    const test = await mounted([
      injected(0),
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      say(2, 'hello'),
      { seq: 3, type: 'turn/end', data: { turn: 1 } },
      {
        seq: 4,
        type: 'compaction/start',
        data: { compactionId: 'c-1', sourceCommandId: 'cmd-1', turn: null },
      },
      {
        seq: 5,
        type: 'compaction/summary',
        data: {
          compactionId: 'c-1',
          sourceCommandId: 'cmd-1',
          summary: [{ type: 'text', text: 'Earlier turns, summarized.' }],
          shadowedRange: { start: 2, end: 2 },
          shadowedSeqs: [2],
          shadowedTokenCount: 10,
          provider: 'test-provider',
          model: 'test-model',
        },
      },
      {
        seq: 6,
        type: 'user/message',
        data: {
          source: { kind: 'compact-checkpoint', compactionId: 'c-1', sourceCommandId: 'cmd-1' },
          content: [{ type: 'text', text: 'Earlier turns, summarized.' }],
        },
        surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
        sourceEventSeqs: [2],
      },
      {
        seq: 7,
        type: 'compaction/end',
        data: { compactionId: 'c-1', sourceCommandId: 'cmd-1', turn: null },
      },
    ])
    try {
      const local = test.local.snapshotEvents()
      const summary = local.find(event => event.type === 'compaction/summary')
      assert.ok(summary !== undefined)
      assert.deepEqual(summary.data.shadowedRange, { start: 1, end: 1 })
      assert.deepEqual(summary.data.shadowedSeqs, [1])
      assertValidV4LocalLog(local)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('closes an unrepresentable compaction transaction without corrupting later turns', async () => {
    const base: RawEvent[] = [
      injected(0),
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      say(2, 'hello'),
      { seq: 3, type: 'turn/end', data: { turn: 1 } },
    ]
    const test = await mounted(base)
    let second: ReturnType<typeof test.newService> | undefined
    try {
      test.setEventPageFailure(new Error('host went away'))
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...base,
        {
          seq: 4,
          type: 'compaction/start',
          data: { compactionId: 'c-1', sourceCommandId: 'cmd-1', turn: null },
        },
        {
          seq: 5,
          type: 'compaction/summary',
          data: {
            compactionId: 'c-1',
            sourceCommandId: 'cmd-1',
            summary: [{ type: 'text', text: 'Unreachable history.' }],
            shadowedRange: { start: 0, end: 0 },
            shadowedSeqs: [0],
            shadowedTokenCount: 10,
            provider: 'test-provider',
            model: 'test-model',
          },
        },
        {
          seq: 6,
          type: 'user/message',
          data: {
            source: { kind: 'compact-checkpoint', compactionId: 'c-1', sourceCommandId: 'cmd-1' },
            content: [{ type: 'text', text: 'Unreachable history.' }],
          },
          surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
          sourceEventSeqs: [0],
        },
        {
          seq: 7,
          type: 'compaction/end',
          data: { compactionId: 'c-1', sourceCommandId: 'cmd-1', turn: null },
        },
        { seq: 8, type: 'turn/start', data: { turn: 2 } },
        say(9, 'still usable'),
        { seq: 10, type: 'turn/end', data: { turn: 2 } },
      ], true))
      await test.poll(parent.sessionId)

      const local = test.local.snapshotEvents()
      assert.equal(
        local.some(event => event.type === 'compaction/summary'),
        false,
        'the summary with no representable shadow nodes is dropped',
      )
      const end = local.find(event => event.type === 'compaction/end')
      assert.ok(end !== undefined, 'the open start is closed with an error end')
      assert.equal(typeof end.data.error, 'string')
      const later = local.filter(event => event.type === 'user/message')
      assert.match(JSON.stringify(later.at(-1)?.data.content), /still usable/u)
      assertValidV4LocalLog(local)

      await test.service.dispose()
      second = test.newService()
      await second.start()
      const runtime = second.runtimeForLocalSession(test.record.localSessionId)
      assert.ok(runtime !== undefined)
      assert.equal(runtime.replay.compaction.suppressed.has('c-1'), true,
        'reattach recovers the suppressed transaction from the local log')
      assert.equal(runtime.replay.compaction.active, undefined,
        'the synthetic error end leaves no open compaction to close again')
    } finally {
      if (second === undefined) await test.service.dispose()
      else await second.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('omits an unrepresentable compaction transaction from a seed', async () => {
    const events: RawEvent[] = [
      injected(0),
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      say(2, 'hello'),
      { seq: 3, type: 'turn/end', data: { turn: 1 } },
      {
        seq: 4,
        type: 'compaction/start',
        data: { compactionId: 'c-seed', sourceCommandId: 'cmd-1', turn: null },
      },
      {
        seq: 5,
        type: 'compaction/summary',
        data: {
          compactionId: 'c-seed',
          sourceCommandId: 'cmd-1',
          summary: [{ type: 'text', text: 'Unreachable history.' }],
          shadowedRange: { start: 0, end: 0 },
          shadowedSeqs: [0],
          shadowedTokenCount: 10,
          provider: 'test-provider',
          model: 'test-model',
        },
      },
      {
        seq: 6,
        type: 'user/message',
        data: {
          source: { kind: 'compact-checkpoint', compactionId: 'c-seed', sourceCommandId: 'cmd-1' },
          content: [{ type: 'text', text: 'Unreachable history.' }],
        },
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
        sourceEventSeqs: [0],
      },
      {
        seq: 7,
        type: 'compaction/end',
        data: { compactionId: 'c-seed', sourceCommandId: 'cmd-1', turn: null },
      },
      { seq: 8, type: 'turn/start', data: { turn: 2 } },
      say(9, 'still usable'),
      { seq: 10, type: 'turn/end', data: { turn: 2 } },
    ]
    const test = await mounted(events, fixture => fixture.setEventPageFailure(new Error('host went away')))
    try {
      const local = test.local.snapshotEvents()
      assert.equal(local.some(event => event.type.startsWith('compaction/')), false)
      assert.equal(local.some(event => event.type === 'user/message'
        && (event.data.source as { kind?: string } | undefined)?.kind === 'compact-checkpoint'), false)
      const later = local.filter(event => event.type === 'user/message')
      assert.match(JSON.stringify(later.at(-1)?.data.content), /still usable/u)
      assertValidV4LocalLog(local)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
