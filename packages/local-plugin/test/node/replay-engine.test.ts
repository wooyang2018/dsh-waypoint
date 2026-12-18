/**
 * Unit coverage for the extracted replay state machine and local-write registry.
 *
 * @module test/replay-engine
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { MIRROR_LOCAL_APPENDS } from '../../src/mirror/events.ts'
import { CompactionLedger, SYNTHETIC_COMPACTION_END_ERROR } from '../../src/mirror/replay/compaction.ts'
import { ReplayEngine } from '../../src/mirror/replay/engine.ts'
import { LOCAL_WRITE_REGISTRY, MIRROR_WRITES_TOO } from '../../src/mirror/replay/local-writes.ts'
import { createReplayState } from '../../src/mirror/replay/state.ts'

function record(lastSeq: number) {
  return {
    hostId: 'h',
    remoteSessionId: 'r',
    localSessionId: 'l',
    lastSeq,
  } as never
}

describe('ReplayEngine positions', () => {
  it('classifies duplicates, the next event and past-gap events', () => {
    const engine = new ReplayEngine(createReplayState(record(3)))
    assert.equal(engine.incoming(2), 'duplicate')
    assert.equal(engine.incoming(3), 'next')
    assert.equal(engine.incoming(5), 'past-gap')
  })

  it('advances mapping and replay window in one step', () => {
    const state = createReplayState(record(3), {
      remoteToLocalSeq: new Map([[3, 10]]),
      replayWindow: { first: 2, last: 2 },
    })
    const engine = new ReplayEngine(state)
    const event = { seq: 3, type: 'user/message', time: 1, data: {} } as RemoteSessionEvent
    assert.equal(engine.recordProjected(event, 10, 11, 10), 3)
    assert.equal(state.remoteToLocalSeq.get(3), 10)
    engine.advance(3, 11)
    assert.equal(state.record.lastSeq, 4)
    assert.equal(state.record.localSeqAtLastSeq, 11)
    assert.deepEqual(state.replayWindow, { first: 2, last: 3 })
  })

  it('remembers skipped seqs and drops their pending assistant ends', () => {
    const state = createReplayState(record(4))
    state.pendingAssistantEnds.set(4, { type: 'end', index: 0 } as never)
    const engine = new ReplayEngine(state)
    engine.skip(4, 7)
    assert.equal(state.skippedRemoteSeqs.has(4), true)
    assert.equal(state.pendingAssistantEnds.has(4), false)
    assert.equal(state.record.lastSeq, 5)
    assert.equal(state.record.localSeqAtLastSeq, 7)
  })

  it('adopts a snapshot position and prunes mappings above it', () => {
    const state = createReplayState(record(4), {
      remoteToLocalSeq: new Map([[3, 1], [5, 2]]),
      replayWindow: { first: 3, last: 5 },
      backfilledSpans: [{ first: 3, last: 5 }],
    })
    const engine = new ReplayEngine(state)
    engine.adoptSnapshot(5, 12)
    assert.equal(state.record.lastSeq, 5)
    assert.equal(state.record.localSeqAtLastSeq, 12)
    assert.deepEqual([...state.remoteToLocalSeq.keys()], [3])
    assert.equal(state.replayWindow, undefined)
    assert.deepEqual(state.backfilledSpans, [])
  })
})

describe('CompactionLedger', () => {
  it('restores an open start and a synthetically suppressed id from local events', () => {
    const open = CompactionLedger.fromLocalEvents([
      { type: 'compaction/start', data: { compactionId: 'c-1', sourceCommandId: 'cmd', turn: null } },
    ])
    assert.deepEqual(open.active, { compactionId: 'c-1', sourceCommandId: 'cmd', turn: null })
    assert.equal(open.isSuppressed('c-1'), false)

    const closed = CompactionLedger.fromLocalEvents([
      { type: 'compaction/start', data: { compactionId: 'c-1', turn: null } },
      {
        type: 'compaction/end',
        data: { compactionId: 'c-1', turn: null, error: SYNTHETIC_COMPACTION_END_ERROR },
      },
    ])
    assert.equal(closed.active, undefined)
    assert.equal(closed.isSuppressed('c-1'), true)
  })

  it('returns the matching open transaction to close and clears it after the synthetic end', () => {
    const ledger = new CompactionLedger()
    ledger.observe({ type: 'compaction/start', data: { compactionId: 'c-2', turn: 2 } })
    assert.deepEqual(ledger.suppress('c-2'), { compactionId: 'c-2', turn: 2 })
    assert.equal(ledger.isSuppressed('c-2'), true)
    ledger.closedSynthetically()
    assert.equal(ledger.active, undefined)
  })
})

describe('local write registry', () => {
  it('lists every local write with a recovery rule and keeps tolerant types in the allowlist', () => {
    assert.ok(LOCAL_WRITE_REGISTRY.length >= 4)
    for (const descriptor of LOCAL_WRITE_REGISTRY) {
      assert.ok(descriptor.reason.length > 0)
      if (descriptor.recovery === 'plugin-record') assert.match(descriptor.type, /^plugin:dsh-waypoint\//u)
      if (descriptor.overlapRemote) {
        assert.equal(MIRROR_WRITES_TOO.has(descriptor.type), true)
        assert.equal(MIRROR_LOCAL_APPENDS.has(descriptor.type), true)
      }
    }
    assert.equal(MIRROR_WRITES_TOO.has('compaction/end'), true)
  })
})
