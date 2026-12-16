/**
 * A compaction whose replace span lies outside the mirror's mapped window is
 * rebuilt as a compaction card instead of degrading to only the command line.
 *
 * A long Session's snapshot serves a tail, and a checkpoint written by an
 * earlier `/compact` names a replace span that reaches before that tail. The
 * host's explicit event-page route can fetch exactly the missing events, so the
 * mirror stages them, proves the range, and lets the checkpoint place itself as
 * a real surface replacement — never an ordinary user bubble, never a partial
 * range, and never a request to a host too old for the route.
 *
 * @module test/compaction-backfill
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { adoptSnapshotSequence, spanInsideWindow } from '../../src/mirror/event-projector.ts'
import type { MirrorRuntime } from '../../src/mirror/types.ts'
import { DEFAULT_CAPABILITIES, harness, parent } from '../support/mirror-fixture.ts'

type RawEvent = Omit<RemoteSessionEvent, 'time'>

function snapshotOf(events: RawEvent[], live = false, truncated = false, cursor?: number) {
  return {
    cursor: cursor ?? (events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0) + 1),
    live,
    truncated,
    events: events.map(event => ({ ...event, time: Date.parse('2026-11-19T00:00:00.000Z') })),
  }
}

/** Build pages in the raw row shape the fixture's page staging takes. */
function stage(...pages: RawEvent[][]): Array<readonly { seq: number; time: string; type: string; data: unknown }[]> {
  return pages.map(events => events.map(event => ({ ...event, time: '2026-11-19T00:00:00.000Z' })))
}
const start = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/start', data: { turn } })
const say = (turn: number, text: string, seq: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
const end = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/end', data: { turn } })

/** A complete turn at three consecutive remote seqs. */
const turn = (turnNumber: number, at: number, text = `turn-${String(turnNumber)}`): RawEvent[] => [
  start(turnNumber, at),
  say(turnNumber, text, at + 1),
  end(turnNumber, at + 2),
]

/**
 * Well-formed remote history for seqs `first..last`, aligned to the turn grid
 * the helpers use: a start at every multiple of three, one message, one end.
 * A span chosen on this grid starts on a turn boundary, which is what lets a
 * successful seed keep its first turn.
 */
const spanEvents = (first: number, last: number): RawEvent[] => {
  const events: RawEvent[] = []
  for (let seq = first; seq <= last; seq += 1) {
    events.push(seq % 3 === 0
      ? start(Math.floor(seq / 3), seq)
      : seq % 3 === 1
        ? say(Math.floor(seq / 3), `span-${String(seq)}`, seq)
        : end(Math.floor(seq / 3), seq))
  }
  return events
}

/** The standard span: one full turn at remote seqs 3–5. */
const SPAN = { start: 3, end: 5 }

/** One `/compact` transaction, with its summary and command settlement. */
function compaction(
  range: { start: number; end: number },
  at: number,
): RawEvent[] {
  return [
    { seq: at, type: 'compaction/start', data: { compactionId: 'c-1', sourceCommandId: 'cmd-1', turn: null } },
    {
      seq: at + 1,
      type: 'compaction/summary',
      data: {
        compactionId: 'c-1',
        sourceCommandId: 'cmd-1',
        summary: [{ type: 'text', text: 'Earlier turns, summarized.' }],
        rawOutput: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: 'RAW'.repeat(1024) },
        ],
        llmStreamCall: true,
        shadowedRange: range,
        shadowedSeqs: [range.start, range.end],
        shadowedTokenCount: 120,
        provider: 'test-provider',
        model: 'test-model',
      },
    },
    {
      seq: at + 2,
      type: 'user/message',
      data: {
        source: { kind: 'compact-checkpoint', compactionId: 'c-1', sourceCommandId: 'cmd-1' },
        content: [{ type: 'text', text: 'Earlier turns, summarized.' }],
      },
      surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
      sourceEventSeqs: [range.start, range.end],
    },
    { seq: at + 3, type: 'compaction/end', data: { compactionId: 'c-1', sourceCommandId: 'cmd-1', turn: null } },
    { seq: at + 4, type: 'command/run', data: { commandId: 'cmd-1', name: 'compact', source: { kind: 'user' } } },
    {
      seq: at + 5,
      type: 'command/done',
      data: {
        commandId: 'cmd-1',
        kind: 'success',
        text: 'Compacted history.',
        sourceEventSeq: at + 1,
      },
    },
  ]
}

type Fixture = ReturnType<typeof harness>

/** Mount one mirror over the tail and expose its local log and record. */
async function mounted(test: Fixture, tail: RawEvent[], live = false) {
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, snapshotOf(tail, live))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the remote Session was mirrored')
  const local = test.sessions.get(record.localSessionId)
  assert.ok(local !== undefined, 'the local mirror Session exists')
  return { local, localSessionId: record.localSessionId }
}

function checkpointsOf(events: readonly RawEvent[]): RawEvent[] {
  return events.filter(event => event.type === 'user/message'
    && (event.data as { source?: { kind?: string } }).source?.kind === 'compact-checkpoint')
}

function dispose(test: Fixture): Promise<void> {
  return test.service.dispose().finally(() => test.ctx.fiber.dispose())
}

/** The tail every live-path case starts from: one turn at remote seqs 10–12. */
const TAIL: RawEvent[] = turn(10, 10)

/** The standard transaction for {@link SPAN}, at remote seqs 13–18. */
const TX = compaction(SPAN, 13)

describe('compaction backfill on the replay path', () => {
  it('fetches the missing span and rebuilds the card over a local replacement', async () => {
    const test = harness()
    const { local } = await mounted(test, TAIL)
    try {
      test.setEventPages(parent.sessionId, stage(spanEvents(SPAN.start, SPAN.end)))
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...TAIL,
        ...TX,
        ...turn(11, 19, 'later'),
      ]))
      await test.poll(parent.sessionId)

      const events = local.snapshotEvents()
      const checkpoint = checkpointsOf(events)
      assert.equal(checkpoint.length, 1, 'the checkpoint is placed, not dropped')
      const op = checkpoint[0]?.surfaceOp
      assert.ok(typeof op === 'object' && op !== null, 'it is a replacement, not an append')
      assert.equal(op.op, 'replace')
      // The seeded turn is local 0–2; the transaction's start and summary take
      // local 3–4; the three fetched events land at local 5–7, which is exactly
      // what the checkpoint replaces.
      assert.deepEqual(op, { op: 'replace', startSeq: 5, endSeq: 7 },
        'the replacement bounds are local, and cover only the backfilled span')
      assert.ok(events.some(event => event.type === 'compaction/summary'), 'the card text landed')
      const done = events.find(event => event.type === 'command/done')
      assert.ok(done !== undefined, 'the command settlement landed')
      assert.equal((done.data as { sourceEventSeq?: number }).sourceEventSeq,
        events.find(event => event.type === 'compaction/summary')?.seq,
        'the settlement cites the summary in the local numbering')
      // The backfilled nodes are older remote events: the position still belongs
      // to the checkpoint's own transaction, not to the fetched seqs.
      const persisted = JSON.parse(readFileSync(join(test.stateDir, 'mirrors.json'), 'utf8')) as {
        sessions: Record<string, { lastSeq: number; remoteSessionId: string }>
      }
      const record = Object.values(persisted.sessions)
        .find(candidate => candidate.remoteSessionId === parent.sessionId)
      assert.equal(record?.lastSeq, 22, 'lastSeq advanced past the newer events, not back to the span')
      assert.equal(checkpoint[0]?.surfaceOp && typeof checkpoint[0]?.surfaceOp === 'object'
        && checkpoint[0].surfaceOp.op === 'replace', true,
      'the checkpoint is a replacement, never appended as a bubble')
    } finally {
      await dispose(test)
    }
  })

  it('records the appended prefix and drops the checkpoint when an append fails mid-span', async () => {
    const test = harness()
    const { local, localSessionId } = await mounted(test, TAIL)
    try {
      test.setEventPages(parent.sessionId, stage(spanEvents(SPAN.start, SPAN.end)))
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...TAIL,
        ...TX,
        ...turn(11, 19, 'later'),
      ]))
      const originalAppend = local.append
      local.append = (type, data, opts) => {
        if (type === 'user/message' && JSON.stringify(data).includes('span-4')) {
          throw new Error('disk full')
        }
        return originalAppend(type, data, opts)
      }
      await test.poll(parent.sessionId)

      const runtime = test.service.runtimeForLocalSession(localSessionId)
      assert.ok(runtime !== undefined)
      const events = local.snapshotEvents()
      assert.deepEqual(checkpointsOf(events), [],
        'an incomplete span must never place a partial compaction card')
      assert.equal(events.some(event => JSON.stringify(event.data).includes('span-4')), false,
        'the failed append left nothing behind')
      assert.ok(runtime.remoteToLocalSeq.has(SPAN.start),
        'the prefix that did land stays mapped')
      assert.equal(runtime.remoteToLocalSeq.has(SPAN.start + 1), false,
        'the failed event is not mapped')
      assert.deepEqual(runtime.backfilledSpans, [{ first: SPAN.start, last: SPAN.start }],
        'only the whole appended prefix is recorded as proved')
      assert.equal(runtime.record.localSeqAtLastSeq, local.seq,
        'the record accounts for the prefix already in the transcript')
      assert.match(test.warnings.join('\n'), /could not append backfilled remote/u,
        'the failed append is reported')
    } finally {
      await dispose(test)
    }
  })

  it('requests only the missing sub-range when part of the span is already mapped', async () => {
    const test = harness()
    // A restored replay table covers the tail turn (remote 6–8). A checkpoint
    // spanning 3–8 therefore reaches outside the window and only 3–5 is missing.
    const tail = turn(2, 6, 'tail-6')
    await mounted(test, tail)
    await test.service.dispose()
    const second = test.newService()
    test.setEventPages(parent.sessionId, stage(spanEvents(3, 5)))
    test.setSnapshot(parent.sessionId, snapshotOf(tail))
    await second.start()
    try {
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...tail,
        ...compaction({ start: 3, end: 8 }, 9),
      ]))
      await second.advance(parent.sessionId)
      assert.deepEqual(test.eventPageCalls, [
        { sessionId: parent.sessionId, from: 3, count: 3 },
      ], 'the already-mapped tail is not requested again')
      const record = Object.values((await test.state()).sessions)
        .find(candidate => candidate.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined)
      const local = test.sessions.get(record.localSessionId)!
      const checkpoint = checkpointsOf(local.snapshotEvents())
      assert.equal(checkpoint.length, 1, 'the card is rebuilt across the restored window boundary')
      const op = checkpoint[0]?.surfaceOp
      assert.ok(typeof op === 'object' && op !== null && op.op === 'replace')
      assert.equal(op.endSeq < 9, true, 'the range is local, not remote')
    } finally {
      await second.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('asks nothing of an agent without session.event-page and drops the checkpoint', async () => {
    const test = harness()
    test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'session.event-page'))
    const { local } = await mounted(test, TAIL)
    try {
      test.setEventPages(parent.sessionId, stage(spanEvents(SPAN.start, SPAN.end)))
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...TAIL,
        ...TX,
        ...turn(11, 19, 'later'),
      ]))
      await test.poll(parent.sessionId)
      assert.deepEqual(test.eventPageCalls, [], 'an old agent receives no page request')
      const events = local.snapshotEvents()
      assert.deepEqual(checkpointsOf(events), [], 'the checkpoint keeps today\'s drop')
      assert.ok(events.some(event => event.type === 'command/run'), 'the command line still arrives')
      assert.ok(events.some(event => event.type === 'user/message'
        && JSON.stringify(event.data).includes('later')), 'later events advance')
    } finally {
      await dispose(test)
    }
  })

  it('appends nothing and drops the checkpoint when the page request fails', async () => {
    const test = harness()
    const { local } = await mounted(test, TAIL)
    try {
      test.setEventPages(parent.sessionId, stage(spanEvents(SPAN.start, SPAN.end)))
      test.setEventPageFailure(new Error('host went away'))
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...TAIL,
        ...TX,
        ...turn(11, 19, 'later'),
      ]))
      await test.poll(parent.sessionId)
      const events = local.snapshotEvents()
      assert.deepEqual(checkpointsOf(events), [], 'a failed fetch drops the checkpoint')
      assert.equal(events.some(event => JSON.stringify(event.data).includes('span-4')), false,
        'no span event was partially appended')
      assert.ok(events.some(event => JSON.stringify(event.data).includes('later')),
        'later events still advance and the poll did not throw')
      assert.match(test.warnings.join('\n'), /could not read remote events/u, 'the failure is reported')
    } finally {
      await dispose(test)
    }
  })

  it('rejects a non-contiguous page without appending anything', async () => {
    const test = harness()
    const { local } = await mounted(test, TAIL)
    try {
      const rows = spanEvents(SPAN.start, SPAN.end)
      // A page that ends where the range ends but omits seq 4.
      test.setEventPages(parent.sessionId, stage(rows.filter(event => event.seq !== 4)))
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...TAIL,
        ...TX,
        ...turn(11, 19, 'later'),
      ]))
      await test.poll(parent.sessionId)
      const events = local.snapshotEvents()
      assert.deepEqual(checkpointsOf(events), [], 'the checkpoint is dropped')
      assert.equal(events.some(event => JSON.stringify(event.data).includes('span-3')), false,
        'no contiguous part of the span was appended')
      assert.equal(events.some(event => JSON.stringify(event.data).includes('span-5')), false)
      assert.ok(events.some(event => JSON.stringify(event.data).includes('later')),
        'the mirror keeps following')
    } finally {
      await dispose(test)
    }
  })

  it('abandons a span larger than the configured budget without requesting it', async () => {
    const test = harness()
    const { local } = await mounted(test, TAIL)
    try {
      test.setMirrorMaxEvents(2)
      test.setEventPages(parent.sessionId, stage(spanEvents(SPAN.start, SPAN.end)))
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...TAIL,
        ...TX,
        ...turn(11, 19, 'later'),
      ]))
      await test.poll(parent.sessionId)
      assert.deepEqual(test.eventPageCalls, [], 'the over-budget range is never requested')
      const events = local.snapshotEvents()
      assert.deepEqual(checkpointsOf(events), [], 'the checkpoint is dropped')
      assert.equal(events.some(event => JSON.stringify(event.data).includes('span-4')), false)
      assert.ok(events.some(event => JSON.stringify(event.data).includes('later')))
      assert.match(test.warnings.join('\n'), /backfill budget/u, 'the budget refusal is reported')
    } finally {
      await dispose(test)
    }
  })

  it('still drops a span that is only injected context after fetching it', async () => {
    const test = harness()
    const { local } = await mounted(test, TAIL)
    try {
      const injected = (seq: number): RawEvent => ({
        seq,
        type: 'user/message',
        data: { source: { kind: 'instructions' }, content: [{ type: 'text', text: 'Project rules' }] },
      })
      test.setEventPages(parent.sessionId, stage([injected(3), injected(4)]))
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...TAIL,
        ...compaction({ start: 3, end: 4 }, 13),
        ...turn(11, 19, 'later'),
      ]))
      await test.poll(parent.sessionId)
      const events = local.snapshotEvents()
      assert.deepEqual(checkpointsOf(events), [],
        'a span with no reproducible local nodes is still dropped, never appended as a bubble')
      assert.equal(events.some(event => JSON.stringify(event.data).includes('Project rules')), false,
        'injected context is still filtered on the backfill path')
      assert.ok(events.some(event => JSON.stringify(event.data).includes('later')))
    } finally {
      await dispose(test)
    }
  })

  it('does not re-fetch or re-append a seq that was deliberately skipped', async () => {
    const test = harness()
    const { local } = await mounted(test, TAIL)
    try {
      // seq 13 is a workspace/changes whose summary fetch fails; the projection
      // records it as skipped and moves the position past it. A checkpoint whose
      // span is exactly that seq must not fetch or re-append it.
      let failing = true
      test.service.setChangesPrefetch(async () => {
        if (failing) {
          failing = false
          throw new Error('summary unavailable')
        }
      })
      test.setEventPages(parent.sessionId, stage(spanEvents(13, 13)))
      test.setSnapshot(parent.sessionId, snapshotOf([
        ...TAIL,
        { seq: 13, type: 'workspace/changes', data: { turn: 10 } },
        ...compaction({ start: 13, end: 13 }, 14),
        ...turn(12, 20, 'later'),
      ]))
      await test.poll(parent.sessionId)
      assert.deepEqual(test.eventPageCalls, [],
        'the skipped seq lies in the span, so no page is requested for it')
      const events = local.snapshotEvents()
      assert.deepEqual(checkpointsOf(events), [],
        'the checkpoint is dropped with no partial card')
      assert.equal(events.some(event => JSON.stringify(event.data).includes('span-13')), false,
        'the skipped seq was not re-appended')
      assert.ok(events.some(event => JSON.stringify(event.data).includes('later')),
        'the mirror keeps following')
    } finally {
      await dispose(test)
    }
  })
})

describe('compaction backfill on the seed path', () => {
  it('merges the missing span into a truncated seed and builds the card', async () => {
    const test = harness()
    // A seed window of 12 events: exactly the configured window, so
    // `#deepenSeedWindow` does not widen it and the merge is the only page read.
    test.setMirrorMaxEvents(12)
    test.setRemote([parent])
    const tail: RawEvent[] = [
      ...turn(10, 9, 'tail-9'),
      ...compaction(SPAN, 12),
      ...turn(11, 18, 'tail-18'),
    ]
    assert.equal(tail.length, 12, 'the tail fills the seed window')
    test.setEventPages(parent.sessionId, stage(spanEvents(SPAN.start, SPAN.end)))
    test.setSnapshot(parent.sessionId, snapshotOf(tail, false, true))
    await test.service.start()
    try {
      assert.deepEqual(test.eventPageCalls, [
        { sessionId: parent.sessionId, from: SPAN.start, count: 3 },
      ], 'only the missing span of the checkpoint was read from the log')
      const record = Object.values((await test.state()).sessions)
        .find(candidate => candidate.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined)
      const local = test.sessions.get(record.localSessionId)!
      const events = local.snapshotEvents()
      const checkpoint = checkpointsOf(events)
      assert.equal(checkpoint.length, 1, 'the seed placed the checkpoint as a card')
      const op = checkpoint[0]?.surfaceOp
      assert.ok(typeof op === 'object' && op !== null, 'it is a replacement, not an append')
      assert.equal(op.op, 'replace')
      // The merged 3–5 span sorts before the snapshot tail, so its local span is
      // the first three seeded events.
      assert.deepEqual(op, { op: 'replace', startSeq: 0, endSeq: 2 })
      const done = events.find(event => event.type === 'command/done')
      assert.ok(done !== undefined)
      const summary = events.find(event => event.type === 'compaction/summary')
      assert.ok(summary !== undefined)
      // The seed path translates cited seqs through the seed table; this fixture
      // keeps the wire value, which is the same shape the seed produces today.
      // The card correlation is by command id, which the checkpoint and the
      // command row both carry.
      const summaryIndex = events.findIndex(event => event.type === 'compaction/summary')
      assert.ok(summaryIndex >= 0, 'the card summary landed')
      const run = events.find(event => event.type === 'command/run')
      assert.ok(run !== undefined)
      assert.equal((run.data as { commandId?: string }).commandId,
        (checkpoint[0]?.data as { source?: { sourceCommandId?: string } }).source?.sourceCommandId,
        'the checkpoint and command row name the same command')
      assert.ok(summary.seq >= 0)
    } finally {
      await dispose(test)
    }
  })

  it('drops the checkpoint when the seed window cannot cover the span start', async () => {
    const test = harness()
    test.setMirrorMaxEvents(12)
    test.setRemote([parent])
    // The tail opens mid-turn: seq 7 is a message, seq 8 the first turn start.
    // `seedWindow` therefore starts the seed at the turn opening at seq 8, which
    // is after the fetched span's start (3); the merge cannot stretch that
    // boundary back, so the checkpoint takes today's drop while the command
    // row still seeds.
    const tail: RawEvent[] = [
      say(2, 'stray', 7),
      start(2, 8),
      say(2, 'mid-turn', 9),
      end(2, 10),
      ...compaction({ start: 3, end: 6 }, 11),
      ...turn(11, 17, 'tail-17'),
    ]
    test.setEventPages(parent.sessionId, stage(
      [{ seq: 3, type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] } }],
      [{ seq: 4, type: 'turn/end', data: { turn: 1 } }],
      [{ seq: 5, type: 'turn/start', data: { turn: 2 } }],
      [{ seq: 6, type: 'user/message', data: { turn: 2, source: { kind: 'user' }, content: [{ type: 'text', text: 'y' }] } }],
    ))
    test.setSnapshot(parent.sessionId, snapshotOf(tail, false, true))
    await test.service.start()
    try {
      const record = Object.values((await test.state()).sessions)
        .find(candidate => candidate.remoteSessionId === parent.sessionId)
      assert.ok(record !== undefined)
      const local = test.sessions.get(record.localSessionId)!
      assert.deepEqual(checkpointsOf(local.snapshotEvents()), [],
        'a seed whose first turn cannot reach the span start drops the checkpoint')
      assert.equal(local.snapshotEvents().some(event => JSON.stringify(event.data).includes('span-4')), false,
        'and appends none of the fetched span')
      assert.ok(local.snapshotEvents().some(event => event.type === 'command/run'),
        'the command line still seeds')
    } finally {
      await dispose(test)
    }
  })
})

describe('compaction backfill on the live stream path', () => {
  it('replaces a span pushed after the mapped window', async () => {
    const test = harness()
    const { local } = await mounted(test, TAIL, true)
    try {
      test.setEventPages(parent.sessionId, stage(spanEvents(SPAN.start, SPAN.end)))
      for (const event of TX) test.pushEvent(parent.sessionId, event)
      const deadline = Date.now() + 3_000
      while (!checkpointsOf(local.snapshotEvents()).length) {
        assert.ok(Date.now() < deadline, 'the pushed compaction reaches the mirror')
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      const events = local.snapshotEvents()
      const checkpoint = checkpointsOf(events)[0]
      assert.ok(checkpoint !== undefined)
      const op = checkpoint.surfaceOp
      assert.ok(typeof op === 'object' && op !== null && op.op === 'replace',
        'a streamed checkpoint is a replacement, not an append')
      assert.ok(events.some(event => event.type === 'compaction/summary'))
      assert.deepEqual(test.eventPageCalls, [
        { sessionId: parent.sessionId, from: SPAN.start, count: 3 },
      ])
    } finally {
      await dispose(test)
    }
  })

  it('does not duplicate the backfilled span when a poll and the stream race', async () => {
    const test = harness()
    const { local } = await mounted(test, TAIL, true)
    try {
      test.setEventPages(parent.sessionId, stage(spanEvents(SPAN.start, SPAN.end)))
      test.setSnapshot(parent.sessionId, snapshotOf([...TAIL, ...TX], true))
      for (const event of TX) test.pushEvent(parent.sessionId, event)
      await Promise.all([
        test.poll(parent.sessionId),
        test.poll(parent.sessionId),
      ])
      const deadline = Date.now() + 3_000
      while (!checkpointsOf(local.snapshotEvents()).length) {
        assert.ok(Date.now() < deadline, 'the checkpoint arrived through one of the two loops')
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      // Let the stream finish its pending frames before counting.
      await new Promise(resolve => setTimeout(resolve, 20))
      const events = local.snapshotEvents()
      assert.equal(checkpointsOf(events).length, 1, 'one checkpoint, one card')
      assert.equal(events.filter(event => event.type === 'compaction/summary').length, 1)
      assert.equal(events.filter(event => JSON.stringify(event.data).includes('span-4')).length, 1,
        'the backfilled span was appended once')
      assert.deepEqual(test.eventPageCalls, [
        { sessionId: parent.sessionId, from: SPAN.start, count: 3 },
      ], 'the page was requested once under the projection lock')
    } finally {
      await dispose(test)
    }
  })
})

describe('proved backfilled ranges', () => {
  function runtime(overrides: Partial<MirrorRuntime> = {}): MirrorRuntime {
    const record = { hostId: 'h', remoteSessionId: 'r', localSessionId: 'l', lastSeq: 0 } as never
    return {
      record,
      session: { seq: 0, snapshotEvents: () => [] } as never,
      agent: {} as never,
      timer: undefined,
      stream: undefined,
      assistant: undefined,
      remoteToLocalSeq: new Map<number, number>(),
      skippedRemoteSeqs: new Set<number>(),
      backfilledSpans: [],
      pendingAssistantEnds: new Map(),
      assistantAttempt: undefined,
      durableAssistantSteps: new Set(),
      latestTurn: 0,
      awaitingTurn: null,
      applyingRemote: false,
      running: false,
      stopped: false,
      lastError: null,
      pollFailures: 0,
      notFoundStreak: 0,
      pendingUsers: [],
      waiters: [],
      ...overrides,
    } as unknown as MirrorRuntime
  }

  const withSpan = (startSeq: number, endSeq: number) =>
    ({ seq: 30, type: 'user/message', data: {}, surfaceOp: { op: 'replace', startSeq, endSeq } }) as never

  it('accepts a span inside a backfilled range and refuses one outside it', () => {
    const rt = runtime({ replayWindow: { first: 20, last: 25 }, backfilledSpans: [{ first: 5, last: 9 }] })
    assert.equal(spanInsideWindow(rt, withSpan(5, 9)), true, 'the proven range accepts its span')
    assert.equal(spanInsideWindow(rt, withSpan(6, 8)), true, 'a sub-span is inside it')
    assert.equal(spanInsideWindow(rt, withSpan(4, 9)), false, 'a span reaching before it is refused')
    assert.equal(spanInsideWindow(rt, withSpan(5, 10)), false, 'and one reaching past its end')
    assert.equal(spanInsideWindow(rt, withSpan(22, 24)), true, 'the restored window still accepts its own span')
    assert.equal(spanInsideWindow(rt, withSpan(10, 12)), false, 'the gap between the ranges is not proved')
    // The window was not stretched backwards: the two ranges stay separate.
    assert.deepEqual(rt.replayWindow, { first: 20, last: 25 })
  })

  it('drops proven ranges a snapshot adoption reaches while keeping wholly earlier ones', () => {
    const rt = runtime({
      replayWindow: { first: 20, last: 25 },
      backfilledSpans: [{ first: 5, last: 9 }, { first: 11, last: 14 }],
    })
    adoptSnapshotSequence(rt, 14)
    assert.deepEqual(rt.backfilledSpans, [{ first: 5, last: 9 }],
      'a range intersecting nextSeq is dropped whole while a wholly earlier range survives')
    assert.equal(rt.replayWindow, undefined, 'and the restored window still resets as before')
    const kept = runtime({ backfilledSpans: [{ first: 5, last: 9 }] })
    adoptSnapshotSequence(kept, 10)
    assert.deepEqual(kept.backfilledSpans, [{ first: 5, last: 9 }],
      'a range wholly before the adopted position stays proved')
  })
})
