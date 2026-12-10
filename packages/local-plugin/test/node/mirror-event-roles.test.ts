/**
 * One table answers "what is this event to the mirror", and it is exhaustive.
 *
 * Three lists used to answer that question separately: `isMirrorNoise` in
 * `mirror/events.ts`, `SURFACE_TYPES` in the same file, and `MIRROR_LOCAL_APPENDS`
 * in `mirror/service.ts`. They described one vocabulary, and the failure when they
 * drift is not a wrong branch — it is `#transcriptBeyondRecord` mistaking the
 * mirror's own bookkeeping for remote content and raising `lastSeq` past events
 * nobody has seen.
 *
 * The exhaustiveness assertion below is the guard, not the coverage figure: a DSH
 * release that adds an event type must classify it here, or this file fails naming
 * the type. A `bookkeeping` default that nobody chose is indistinguishable from a
 * decision once it is in a log.
 *
 * @module dsh-waypoint/test/node/mirror-event-roles
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { KNOWN_SESSION_EVENT_TYPES, isSurfaceEligibleType } from '@deepseek-ai/dsh-session'
import {
  MIRROR_LOCAL_APPENDS,
  eventRole,
  isClassifiedEventType,
  isMirrorLocalAppend,
  isMirrorNoise,
} from '../../src/mirror/events.ts'

/** A remote event of one type, with whatever data the caller needs. */
function remoteEvent(type: string, data: unknown = {}): Parameters<typeof isMirrorNoise>[0] {
  return { seq: 1, type, time: 0, data } as Parameters<typeof isMirrorNoise>[0]
}

describe('mirror event roles', () => {
  it('classifies every event type this build knows', () => {
    // `KNOWN_SESSION_EVENT_TYPES` is generated from `SessionEventMap`, so it is the
    // repository's own definition of "every type that exists". Anything it names
    // and the role table does not is a type the mirror will silently treat as
    // `bookkeeping` — replayed as if it were ordinary transaction state.
    const unclassified = [...KNOWN_SESSION_EVENT_TYPES].filter(type => !isClassifiedEventType(type))
    assert.deepEqual(
      unclassified,
      [],
      'every known event type needs a role; add it to the table in mirror/events.ts',
    )
  })

  it('reports a type nobody classified as not classified, without throwing', () => {
    // The fallback has to exist: a remote newer than this build can send a type
    // from its own future, and stopping the Session on it is worse than replaying
    // it as transaction state. The distinction from a *chosen* `bookkeeping` is
    // what the assertion above relies on, so it has to be observable.
    assert.equal(eventRole('some-future/event'), 'bookkeeping')
    assert.equal(isClassifiedEventType('some-future/event'), false)
    assert.equal(eventRole('turn/start'), 'bookkeeping')
    assert.equal(isClassifiedEventType('turn/start'), true)
  })

  it('agrees with DSH on which types can join the surface', () => {
    // `appendRemoteEvent` passes a `surfaceOp` exactly for the surface-eligible
    // types. If this side's list and DSH's disagree, a message node lands without
    // its replacement range, or a transaction event claims one.
    for (const type of KNOWN_SESSION_EVENT_TYPES) {
      assert.equal(
        eventRole(type) === 'remote-surface',
        isSurfaceEligibleType(type),
        `surface eligibility disagrees with DSH for ${type}`,
      )
    }
  })

  it('treats every plugin record as local-only, by prefix', () => {
    // The remote cannot name one of our records: `plugin:` is this package's own
    // namespace. The prefix rule is why a new record type needs no table edit.
    assert.equal(eventRole('plugin:dsh-waypoint/log-gap'), 'local-only')
    assert.equal(eventRole('plugin:dsh-waypoint/routing-miss'), 'local-only')
    assert.equal(isClassifiedEventType('plugin:dsh-waypoint/anything'), true)
    assert.equal(isMirrorLocalAppend('plugin:dsh-waypoint/anything'), true)
  })

  it('replays the remote queue history as bookkeeping', () => {
    // The queue is the remote Agent's inbox, and `agent/inbox/spliced` is its
    // durable history: the `inbox` projection folds these. Dropping them is what
    // used to make a mirrored Session's queue a local invention, so this asserts
    // both halves — replayed, and not a transcript node.
    assert.equal(eventRole('agent/inbox/spliced'), 'bookkeeping')
    assert.equal(isMirrorNoise(remoteEvent('agent/inbox/spliced')), false)
    assert.equal(isClassifiedEventType('agent/inbox/spliced'), true)
    // Bookkeeping, not "the mirror wrote it": the mirror no longer appends one.
    assert.equal(isMirrorLocalAppend('agent/inbox/spliced'), false)
  })

  it('drops the remote compaction lock and keeps its summary', () => {
    // The pair is the *remote* transaction; the middle is conversation evidence.
    // Replaying the lock would imply a local one, dropping the summary would lose
    // the card.
    assert.equal(eventRole('compaction/start'), 'noise')
    assert.equal(eventRole('compaction/end'), 'noise')
    assert.equal(eventRole('compaction/summary'), 'bookkeeping')
    assert.equal(isMirrorNoise(remoteEvent('compaction/start')), true)
    assert.equal(isMirrorNoise(remoteEvent('compaction/summary')), false)
  })

  it('keeps injected remote context out but lets a real prompt through', () => {
    // The one content-dependent case: the type is `user/message` either way, so the
    // role table cannot answer it and `isMirrorNoise` reads the source.
    assert.equal(eventRole('user/message'), 'remote-surface')
    assert.equal(isMirrorNoise(remoteEvent('user/message', { source: { kind: 'user' } })), false)
    assert.equal(isMirrorNoise(remoteEvent('user/message', { source: { kind: 'developer' } })), true)
    assert.equal(isMirrorNoise(remoteEvent('user/message', { source: { kind: 'compact-checkpoint' } })), false)
  })

  it('counts a type the mirror writes itself as no evidence of remote content', () => {
    // `MIRROR_LOCAL_APPENDS` gates `#transcriptBeyondRecord`: a node above the
    // recorded floor that the mirror wrote is routine, and reading it as remote
    // content raises `lastSeq` on the normal path, dropping events.
    for (const type of ['user/message', 'turn/end', 'model/selection', 'request/header']) {
      assert.equal(MIRROR_LOCAL_APPENDS.has(type), true, `${type} is written locally`)
      assert.equal(isMirrorLocalAppend(type), true)
    }
    // Remote-only content proves the floor is behind, and must stay out.
    for (const type of ['assistant/message', 'tool/call', 'turn/start', 'goal/change']) {
      assert.equal(MIRROR_LOCAL_APPENDS.has(type), false, `${type} can only come from the remote`)
      assert.equal(isMirrorLocalAppend(type), false)
    }
  })
})
