/**
 * The one remote-path decision, exercised as a table.
 *
 * The four adapter suites (`mirror-routing`, `remote-fs`, `remote-subprocess`,
 * `remote-working-directory`) still drive the real services end to end; this file
 * pins the policy itself, including the precedence differences between the adapters
 * that used to exist only as three branch ladders.
 *
 * `sessionContext` is supplied by the mirror service, which enforces both halves of
 * the Session rule (`remoteContextForSessionPath`): it answers for a Session's own
 * host or a tie it is part of, and returns nothing otherwise. The table therefore
 * represents "a Session that may not decide" as an absent context.
 *
 * @module dsh-waypoint/test/node/mirror-path-attribution
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  attributeRemotePath,
  type RemotePathWorld,
  type RemoteWorkspace,
} from '../../src/mirror/path-owner.ts'

const A: RemoteWorkspace = { hostId: 'a', remoteRoot: '/work/proj', anchor: '/local/a' }
const B: RemoteWorkspace = { hostId: 'b', remoteRoot: '/work/proj', anchor: '/local/b' }
const C_UNGROUPED: RemoteWorkspace = { hostId: 'c', remoteRoot: '/data/home', anchor: '/local/c' }

interface Facts {
  readonly claimants?: readonly string[]
  /** Real-workspace contexts, by host. */
  readonly contexts?: Readonly<Record<string, RemoteWorkspace>>
  readonly minted?: RemoteWorkspace
  /** What the Session offers, when it may decide at all. */
  readonly session?: RemoteWorkspace
  readonly enclosed?: boolean
}

/** A world whose facts are read straight out of the literal. */
function makeWorld(facts: Facts): RemotePathWorld {
  return {
    claimants: () => facts.claimants ?? [],
    claimantContext: (_path, hostId) => facts.contexts?.[hostId],
    mintedContext: () => facts.minted,
    sessionContext: () => facts.session,
    ownsEnclosed: () => facts.enclosed ?? false,
  }
}

describe('remote path attribution', () => {
  it('does not consult the world for a path that is not remote-absolute', () => {
    let asked = 0
    const world = makeWorld({ claimants: ['a'] })
    const spied: RemotePathWorld = {
      ...world,
      claimants: path => {
        asked += 1
        return world.claimants(path)
      },
    }
    assert.deepEqual(attributeRemotePath('C:/work/proj', spied, { order: ['claims'] }), {
      kind: 'unattributed',
      enclosed: false,
    })
    assert.equal(asked, 0)
  })

  it('lets one claimant decide, and does not let provenance overrule it', () => {
    const outcome = attributeRemotePath('/work/proj/src', makeWorld({
      claimants: ['a'],
      contexts: { a: A },
      minted: B,
    }), { order: ['claims', 'provenance'] })
    assert.deepEqual(outcome, { kind: 'owned', workspace: A })
  })

  it('falls through to provenance when the claimant has no covering workspace', () => {
    const outcome = attributeRemotePath('/work/proj/src', makeWorld({
      claimants: ['a'],
      minted: B,
    }), { order: ['claims', 'provenance'] })
    assert.deepEqual(outcome, { kind: 'owned', workspace: B })
  })

  it('refuses a genuine tie when no Session and no provenance settle it', () => {
    const outcome = attributeRemotePath('/work/proj/src', makeWorld({
      claimants: ['a', 'b'],
      contexts: { a: A, b: B },
    }), { order: ['claims', 'session'] })
    assert.deepEqual(outcome, { kind: 'tie', claimants: ['a', 'b'] })
  })

  it('lets a Session that may decide answer a tie or an otherwise unattributed path', () => {
    const tieSettled = attributeRemotePath('/work/proj/src', makeWorld({
      claimants: ['a', 'b'],
      contexts: { a: A, b: B },
      session: A,
    }), { order: ['claims', 'session'], sessionId: 's1' })
    assert.deepEqual(tieSettled, { kind: 'owned', workspace: A })

    const catchAll = attributeRemotePath('/data/home/user00/notes', makeWorld({
      session: C_UNGROUPED,
    }), { order: ['claims', 'session'], sessionId: 's1' })
    assert.deepEqual(catchAll, { kind: 'owned', workspace: C_UNGROUPED })
  })

  it('never asks the Session to decide when the caller has none', () => {
    // A Session context exists here, but the adapter did not offer a Session (the
    // file adapter never has one), so the tie stands.
    const outcome = attributeRemotePath('/work/proj/src', makeWorld({
      claimants: ['a', 'b'],
      session: A,
    }), { order: ['claims', 'session'] })
    assert.deepEqual(outcome, { kind: 'tie', claimants: ['a', 'b'] })
  })

  it('uses the workspace the caller resolved the path against, when no mint is recorded', () => {
    const base = attributeRemotePath('/work/proj/src', makeWorld({}), {
      order: ['claims', 'provenance'],
      base: A,
    })
    assert.deepEqual(base, { kind: 'owned', workspace: A })

    const noProvenance = attributeRemotePath('/work/proj/src', makeWorld({}), {
      order: ['claims'],
      base: A,
    })
    assert.deepEqual(noProvenance, { kind: 'unattributed', enclosed: false })
  })

  it('lets the producing host answer a tie when the layers stay silent', () => {
    // Both fs and subprocess behaved this way before the extraction: a would-be tie
    // is not a tie when this process knows which host produced the string.
    const outcome = attributeRemotePath('/work/proj/src', makeWorld({
      claimants: ['a', 'b'],
      minted: B,
    }), { order: ['claims', 'session', 'provenance'] })
    assert.deepEqual(outcome, { kind: 'owned', workspace: B })
  })

  it('distinguishes "inside a mirror but unattributed" from a tie', () => {
    const enclosed = attributeRemotePath('/data/home/user00/notes', makeWorld({ enclosed: true }), {
      order: ['claims', 'session'],
      sessionId: 's1',
    })
    assert.deepEqual(enclosed, { kind: 'unattributed', enclosed: true })
  })

  it('offers a world without the Session hook to callers that never have a Session', () => {
    const world = makeWorld({})
    const { sessionContext: _omitted, ...withoutSession } = world
    const outcome = attributeRemotePath('/work/proj/src', withoutSession, {
      order: ['claims', 'session'],
      sessionId: 's1',
    })
    assert.deepEqual(outcome, { kind: 'unattributed', enclosed: false })
  })
})
