/**
 * One table answers "what is this event to the mirror", and it is exhaustive.
 *
 * Three lists used to answer that question separately: `isInjectedContext` in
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
  isInjectedContext,
} from '../../src/mirror/events.ts'

/** A remote event of one type, with whatever data the caller needs. */
function remoteEvent(type: string, data: unknown = {}): Parameters<typeof isInjectedContext>[0] {
  return { seq: 1, type, time: 0, data } as Parameters<typeof isInjectedContext>[0]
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

  it('separates our plugin namespace from every other plugin record', () => {
    // The prefix alone used to answer this: `plugin:` was this package's own
    // namespace, so `local-only` was the whole class. It is not any more — a
    // remote host commits records under its own owners' names
    // (`plugin:worktree/created` is one), so the bare prefix says "some plugin
    // wrote this" and nothing about *which side*. The rule is now the owner:
    // our namespace is local-only and not remote content; a foreign record is
    // bookkeeping — replayed like any other remote fact — and is never something
    // this side wrote.
    assert.equal(eventRole('plugin:dsh-waypoint/log-gap'), 'local-only')
    assert.equal(eventRole('plugin:dsh-waypoint/routing-miss'), 'local-only')
    assert.equal(isClassifiedEventType('plugin:dsh-waypoint/anything'), true)
    assert.equal(isMirrorLocalAppend('plugin:dsh-waypoint/anything'), true)

    // The other half, and the reason the table had to change: a record another
    // owner wrote is remote content. Reading it as ours would hide exactly the
    // condition `#transcriptBeyondRecord` exists to detect.
    for (const type of ['plugin:worktree/created', 'plugin:anything', 'plugin:some-other-plugin/note']) {
      assert.equal(eventRole(type), 'bookkeeping', `${type} is a remote fact`)
      assert.equal(isClassifiedEventType(type), true, `${type} needs no table entry`)
      assert.equal(isMirrorLocalAppend(type), false, `${type} was not written by this side`)
    }
  })

  it('replays the remote queue history as bookkeeping', () => {
    // The queue is the remote Agent's inbox, and `agent/inbox/spliced` is its
    // durable history: the `inbox` projection folds these. Dropping them is what
    // used to make a mirrored Session's queue a local invention, so this asserts
    // both halves — replayed, and not a transcript node.
    assert.equal(eventRole('agent/inbox/spliced'), 'bookkeeping')
    assert.equal(isInjectedContext(remoteEvent('agent/inbox/spliced')), false)
    assert.equal(isClassifiedEventType('agent/inbox/spliced'), true)
    // Bookkeeping, not "the mirror wrote it": the mirror no longer appends one.
    assert.equal(isMirrorLocalAppend('agent/inbox/spliced'), false)
  })

  it('replays the whole compaction transaction as bookkeeping', () => {
    // All three are bookkeeping: appended, never a transcript node. `start` and
    // `end` used to be dropped as a transaction this log "could not run", which
    // was the wrong reading — they are not surface-eligible, so replaying them
    // adds no conversation, and the lock they carry is inert here because a
    // mirror never compacts. The client's trajectory and stats folds both need
    // `start` as their start role, so dropping it silently omitted a mirrored
    // compaction from those panels while the chat card still rendered.
    for (const type of ['compaction/start', 'compaction/summary', 'compaction/end']) {
      assert.equal(eventRole(type), 'bookkeeping', type)
      assert.equal(isInjectedContext(remoteEvent(type)), false, type)
      assert.equal(isClassifiedEventType(type), true, type)
    }
    // None of them is a transcript node, which is what "bookkeeping" buys.
    assert.equal(eventRole('compaction/start'), eventRole('turn/start'))
  })

  it('has no role left for a type the mirror simply drops', () => {
    // The role table used to carry `noise` for the compaction lock. With that
    // reversed, the only drop left is content-dependent (`isInjectedContext`),
    // so a type-level `noise` answer would be a role nothing returns — the kind
    // of residue that later reads as "somebody must be using this".
    const roles = new Set([...KNOWN_SESSION_EVENT_TYPES].map(type => eventRole(type)))
    assert.deepEqual([...roles].sort(), ['bookkeeping', 'local-only', 'remote-surface'])
  })

  it('keeps injected remote context out but lets a real prompt through', () => {
    // The one content-dependent case: the type is `user/message` either way, so the
    // role table cannot answer it and `isInjectedContext` reads the source.
    assert.equal(eventRole('user/message'), 'remote-surface')
    assert.equal(isInjectedContext(remoteEvent('user/message', { source: { kind: 'user' } })), false)
    assert.equal(isInjectedContext(remoteEvent('user/message', { source: { kind: 'compact-checkpoint' } })), false)
    for (const kind of ['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context']) {
      assert.equal(
        isInjectedContext(remoteEvent('user/message', { source: { kind } })),
        true,
        `${kind} describes model context, not the conversation`,
      )
    }
    // A producer that *declares* a standing-context form is filtered even when
    // this build has never heard of its name: the form is the structural half of
    // the rule, so a new producer cannot silently become a transcript node.
    assert.equal(
      isInjectedContext(remoteEvent('user/message', { source: { kind: 'some-new-producer', form: 'catalog' } })),
      true,
    )
  })

  it('keeps every automatic turn and every injected turn trigger', () => {
    // The regression this table exists for. The old rule was "a `user/message`
    // whose source is not `user` is noise", which agreed with every producer that
    // existed when it was written and silently dropped every one added since. A
    // goal round was the expensive one: `@deepseek-ai/dsh-goal` counts those
    // messages, and with one missing it latches `failure` on the *next*
    // `goal/change` and stops folding for the rest of the Session's life. The
    // banner then freezes at a valid-looking phase, and every later mutation is
    // refused by the host as a stale revision — with nothing on this side saying
    // why, and no way back short of rebuilding the Session.
    //
    // Each source below is a real producer in the pinned DSH release, and each
    // renders as its own card (`turnTriggerDetails` in the chat client), so
    // dropping one loses a visible turn as well as whatever state it carried.
    const triggers = [
      'goal',
      'tool-goal',
      'agent-message',
      'team-message',
      'subagent-settled',
      'subagent-report',
      'webhook',
      'schedule',
      'tool-jobs',
      'cordis-host-runner',
      'retry',
    ]
    for (const kind of triggers) {
      assert.equal(
        isInjectedContext(remoteEvent('user/message', { source: { kind } })),
        false,
        `${kind} is a real turn and must be replayed`,
      )
    }
    // A source this build has never seen is kept. The asymmetry is the whole
    // design: an extra card is visible and harmless, a dropped event is
    // unrecoverable — the replay floor has already passed it.
    assert.equal(isInjectedContext(remoteEvent('user/message', { source: { kind: 'producer-from-a-later-release' } })), false)
    // A message with no source at all is a prompt, not injected context.
    assert.equal(isInjectedContext(remoteEvent('user/message', {})), false)
  })

  it('counts a type the mirror writes itself as no evidence of remote content', () => {
    // `MIRROR_LOCAL_APPENDS` gates `#transcriptBeyondRecord`: a node above the
    // recorded floor that the mirror wrote is routine, and reading it as remote
    // content raises `lastSeq` on the normal path, dropping events.
    for (const type of ['request/header', 'session/title', 'session/title-llm-request', 'compaction/end']) {
      assert.equal(MIRROR_LOCAL_APPENDS.has(type), true, `${type} is written locally`)
      assert.equal(isMirrorLocalAppend(type), true)
    }
    // Remote-only content proves the floor is behind, and must stay out.
    // `user/message`, `turn/end` and `model/selection` are the three that moved:
    // each was listed for a local write that no longer exists — the optimistic
    // prompt copy, the end the mirror wrote for a cancelled or abandoned turn, and
    // the draft pick the lazy Agent appended to its blank log — so above the floor
    // they are now exactly what they look like, content the record does not
    // account for. Keeping them in the set would make a real replay gap look like
    // the mirror's own bookkeeping. The draft pick lives on
    // `PendingBlankSession.selection` instead, because materialization reuses that
    // log as the mirror's transcript. `session/title` is the opposite case and
    // belongs above for the same reason it is absent here: the host writes titles
    // too, and the pin this side appends to stand its own title service down has
    // the same type, so the type alone cannot say which side wrote one.
    for (const type of ['user/message', 'turn/end', 'model/selection', 'permission/preset',
      'approval/policy', 'sandbox/mode', 'assistant/message', 'tool/call', 'turn/start', 'goal/change']) {
      assert.equal(MIRROR_LOCAL_APPENDS.has(type), false, `${type} can only come from the remote`)
      assert.equal(isMirrorLocalAppend(type), false)
    }
  })
})
