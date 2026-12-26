/**
 * Assistant token streams are transient UI, so they follow what a client shows.
 *
 * A live mirrored Session always needs its durable event stream and poll: those
 * carry history, `running` and the queue. The dense assistant stream only feeds
 * in-progress tokens, so a hidden Session has no consumer for it and must not
 * hold a tunnel connection plus remote listeners. These cases drive the fake
 * host's assistant generator to pin when the mirror subscribes, when it lets the
 * subscription go, and what keeps it from reopening in a heartbeat loop.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteAssistantFrame, RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { SYSTEM_CLOCK, type MirrorClock } from '../../src/mirror/service.ts'
import { harness, parent } from '../support/mirror-fixture.ts'

type RawEvent = Omit<RemoteSessionEvent, 'time'>
type Snapshot = ReturnType<typeof snapshotOf>
type Fixture = ReturnType<typeof harness>

function snapshotOf(events: RawEvent[], live: boolean, cursor?: number) {
  return {
    cursor: cursor ?? (events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0) + 1),
    live,
    truncated: false,
    events: events.map(event => ({ ...event, time: Date.parse('2026-12-08T00:00:00.000Z') })),
  }
}

const start = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/start', data: { turn } })
const say = (turn: number, text: string, seq: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
const HISTORY: RawEvent[] = [start(1, 0), say(1, 'hello', 1)]
const OPEN: RawEvent[] = [start(2, 2)]
const LIVE_SNAPSHOT = snapshotOf([...HISTORY, ...OPEN], true, 3)

async function waitFor(check: () => boolean, message: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) assert.fail(message)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function clockAt(time: { value: number }): MirrorClock {
  return { ...SYSTEM_CLOCK, now: () => time.value }
}

/** Mount one live mirror over a Session whose snapshot is `live`. */
async function mounted(test: Fixture, live = true, snapshot: Snapshot = LIVE_SNAPSHOT) {
  test.setRemote([{ ...parent, live }])
  test.setSnapshot(parent.sessionId, snapshot)
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the remote Session was mirrored')
  const runtime = test.service.runtimeForLocalSession(record.localSessionId)
  assert.ok(runtime !== undefined, 'the mirror has a runtime')
  return { localId: record.localSessionId, runtime }
}

function assistantStart(attemptId = 'attempt-1'): RemoteAssistantFrame {
  return {
    type: 'start',
    attemptId,
    revision: 1,
    turn: 2,
    step: 1,
    startedAfterSeq: 2,
  } as RemoteAssistantFrame
}

function assistantChunk(attemptId = 'attempt-1'): RemoteAssistantFrame {
  return {
    type: 'chunk',
    attemptId,
    revision: 1,
    chunk: { type: 'text-delta', text: 'hello' },
  } as RemoteAssistantFrame
}

async function close(test: Fixture): Promise<void> {
  await test.service.dispose()
  await test.ctx.fiber.dispose()
}

describe('assistant token stream follows Session visibility', () => {
  it('does not open an assistant stream for a hidden live mirror', async () => {
    const test = harness()
    try {
      const { runtime } = await mounted(test)
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(test.assistantStreams.length, 0, 'nothing consumes transient tokens while hidden')
      assert.ok(test.streamOpens.includes(parent.sessionId), 'the main event stream still follows the Session')
      assert.equal(runtime.remoteLive, true, 'the snapshot reported a live remote log')
      test.pushEvent(parent.sessionId, { seq: 3, type: 'turn/start', data: { turn: 3 } })
      await waitFor(() => runtime.running === true, 'running comes from the durable turn event')
      assert.equal(test.assistantStreams.length, 0, 'a running but hidden Session needs no token stream')
    } finally {
      await close(test)
    }
  })

  it('opens exactly one assistant stream when the Session becomes visible and forwards its frames', async () => {
    const test = harness()
    try {
      const { localId, runtime } = await mounted(test)
      test.service.reportVisibleSession(localId)
      await waitFor(() => test.assistantStreams.length === 1, 'visibility opens the assistant stream')
      test.service.reportVisibleSession(localId)
      test.service.reportVisibleSession(localId)
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(test.assistantStreams.length, 1, 'heartbeats for the same Session do not duplicate the stream')

      test.pushAssistantFrame(parent.sessionId, assistantStart())
      test.pushAssistantFrame(parent.sessionId, assistantChunk())
      await waitFor(() => runtime.assistantAttempt?.index === 1, 'the visible stream forwards its chunks')
      assert.equal(runtime.assistantAttempt?.attemptId, 'attempt-1')
      assert.equal(test.assistantStreams[0]?.open, true)
    } finally {
      await close(test)
    }
  })

  it('closes the assistant stream when visibility expires while the main stream keeps running', async () => {
    const time = { value: 1_000_000 }
    const test = harness(clockAt(time))
    try {
      const { localId, runtime } = await mounted(test)
      test.service.reportVisibleSession(localId)
      await waitFor(() => test.assistantStreams.length === 1 && test.assistantStreams[0]?.open === true, 'assistant stream opened')
      const first = test.assistantStreams[0]!

      time.value += 5_001
      test.service.reportVisibleSession(undefined)
      await waitFor(() => first.signal.aborted && !first.open, 'a heartbeat without the Session lets it expire')
      assert.equal(runtime.stopped, false, 'the mirror keeps following')
      assert.equal(runtime.stream === undefined || runtime.stream.signal.aborted, false, 'the durable event stream stays open')
      assert.equal(test.assistantStreams.length, 1, 'expiry does not open another stream')

      test.service.reportVisibleSession(localId)
      await waitFor(() => test.assistantStreams.length === 2 && test.assistantStreams[1]?.open === true, 'returning to the Session opens a fresh stream')
      assert.equal(runtime.remoteLive, true, 'a visibility abort does not mark the remote cold')
    } finally {
      await close(test)
    }
  })

  it('closes an assistant stream at the next poll when heartbeats stop altogether', async () => {
    const time = { value: 1_000_000 }
    const test = harness(clockAt(time))
    try {
      const { localId } = await mounted(test)
      test.service.reportVisibleSession(localId)
      await waitFor(() => test.assistantStreams.length === 1 && test.assistantStreams[0]?.open === true, 'assistant stream opened')
      const first = test.assistantStreams[0]!

      time.value += 5_001
      test.setSnapshot(parent.sessionId, LIVE_SNAPSHOT)
      await test.poll(parent.sessionId)
      await waitFor(() => first.signal.aborted && !first.open, 'the reconciliation poll notices stale visibility')
      assert.equal(test.assistantStreams.length, 1, 'a hidden poll does not reopen the stream')
      assert.ok(test.streamOpens.includes(parent.sessionId), 'polling still follows the main stream')
    } finally {
      await close(test)
    }
  })

  it('opens no assistant stream for a visible cold mirror until a poll reports it live', async () => {
    const test = harness()
    try {
      const cold = snapshotOf([...HISTORY, ...OPEN], false, 3)
      const { localId, runtime } = await mounted(test, false, cold)
      test.service.reportVisibleSession(localId)
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(test.assistantStreams.length, 0, 'a cold remote cannot serve assistant frames')
      assert.equal(runtime.remoteLive, false)

      test.setSnapshot(parent.sessionId, LIVE_SNAPSHOT)
      await test.poll(parent.sessionId)
      await waitFor(() => test.assistantStreams.length === 1 && test.assistantStreams[0]?.open === true, 'the live snapshot opens the stream for the visible Session')
      assert.equal(runtime.remoteLive, true)
    } finally {
      await close(test)
    }
  })

  it('does not let visibility heartbeats reopen a naturally ended or failed assistant stream', async () => {
    const test = harness()
    try {
      const { localId, runtime } = await mounted(test)
      test.service.reportVisibleSession(localId)
      await waitFor(() => test.assistantStreams.length === 1 && test.assistantStreams[0]?.open === true, 'assistant stream opened')

      test.endAssistantStream(parent.sessionId)
      await waitFor(() => !test.assistantStreams[0]!.open && runtime.assistant === undefined, 'natural end clears the subscription')
      assert.equal(runtime.remoteLive, false, 'natural end waits for a fresh live snapshot')
      for (let i = 0; i < 3; i += 1) test.service.reportVisibleSession(localId)
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(test.assistantStreams.length, 1, 'heartbeats alone do not reopen a closed remote stream')

      test.setSnapshot(parent.sessionId, LIVE_SNAPSHOT)
      await test.poll(parent.sessionId)
      await waitFor(() => test.assistantStreams.length === 2 && test.assistantStreams[1]?.open === true, 'a fresh live snapshot reopens it')

      test.endAssistantStream(parent.sessionId, new Error('assistant bridge unavailable'))
      await waitFor(() => !test.assistantStreams[1]!.open && runtime.assistant === undefined, 'a failed stream clears the subscription')
      for (let i = 0; i < 3; i += 1) test.service.reportVisibleSession(localId)
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(test.assistantStreams.length, 2, 'a failing stream is not retried by every visibility heartbeat')
      assert.equal(runtime.stopped, false, 'assistant failure does not stop the mirror')
    } finally {
      await close(test)
    }
  })

  it('keeps a hidden Session followed by its durable events and running state', async () => {
    const test = harness()
    try {
      const { localId, runtime } = await mounted(test)
      test.pushEvent(parent.sessionId, { seq: 3, type: 'turn/start', data: { turn: 3 } })
      await waitFor(() => runtime.running === true, 'turn/start reports running while hidden')
      test.pushEvent(parent.sessionId, say(3, 'hidden but followed', 4))
      await waitFor(
        () => runtime.session.snapshotEvents().some(event => JSON.stringify(event.data).includes('hidden but followed')),
        'the durable event stream projects while hidden',
      )
      test.pushEvent(parent.sessionId, { seq: 5, type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
      await waitFor(() => runtime.running === false, 'turn/end still reports idle while hidden')
      assert.equal(test.assistantStreams.length, 0)
      assert.equal(test.service.isSessionVisible(localId), false)
    } finally {
      await close(test)
    }
  })

  it('opens the assistant stream when a visible draft materializes its remote Session', async () => {
    const test = harness()
    try {
      await test.service.start()
      const localWorkspaceId = test.service.localWorkspaceIds()[0]
      assert.ok(localWorkspaceId !== undefined)
      const blank = await test.service.startBlankSession('host-test', { localWorkspaceId })
      test.service.reportVisibleSession(blank.localSessionId)
      assert.equal(test.assistantStreams.length, 0, 'a draft has no remote Session to stream from')

      const lazy = test.liveAgents.get(blank.localSessionId) as unknown as { send(message: unknown): void }
      assert.ok(lazy !== undefined)
      lazy.send({ id: 'message-1', role: 'user', content: [{ type: 'text', text: 'hello' }] })
      await waitFor(
        () => test.assistantStreams.length === 1 && test.assistantStreams[0]?.open === true,
        'the materialized draft opens its assistant stream while still visible',
      )
      assert.notEqual(test.assistantStreams[0]?.sessionId, blank.localSessionId, 'the stream targets the remote Session id')
      assert.equal(test.service.mirrorRecords().length, 1, 'the draft became a materialized mirror')
    } finally {
      await close(test)
    }
  })
})
