import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { harness, parent } from '../support/mirror-fixture.ts'

/**
 * A remote path does not name a host on its own, so attribution is layered:
 * an exact workspace root wins, an ungrouped catch-all never answers, and only a
 * genuine tie between two real workspaces is left to the Session.
 *
 * Two things made this necessary. An `ungrouped` workspace takes the whole
 * directory a Session started in as its root, so one host's home enclosed every
 * other host's project and every path looked attributable to that host — the git
 * command then went to a machine with no such directory, which reports
 * `spawn ENOENT` and hides the Forge panel's card. Separately, two hosts can
 * serve the same absolute directory, which no amount of string analysis settles.
 */
describe('remote path resolution', () => {
  /** Two hosts: a real checkout, and an ungrouped catch-all enclosing it. */
  const catalog = {
    hosts: [
      { id: 'host-broad', label: 'broad', phase: 'connected' as const },
      { id: 'host-exact', label: 'exact', phase: 'connected' as const },
    ],
    perHost: {
      'host-broad': [{ workspaceId: 'ungrouped:home', path: '/data/home/user00', title: 'home' }],
      'host-exact': [{ workspaceId: 'checkout', path: '/data/home/user00/project', title: 'project' }],
    },
  }

  async function mounted() {
    const fixture = harness()
    fixture.setRemoteCatalog(catalog)
    await fixture.service.sync()
    return fixture
  }

  /** The local anchor of the workspace the catalog mounted on one host. */
  async function anchorOf(fixture: ReturnType<typeof harness>, hostId: string): Promise<string> {
    const state = await fixture.state() as unknown as {
      workspaces: Record<string, { hostId: string; anchor: string }>
    }
    const record = Object.values(state.workspaces).find(workspace => workspace.hostId === hostId)
    assert.ok(record !== undefined, `no workspace record for ${hostId}`)
    return record.anchor
  }

  /** One remote event, as the fake host's log serves it. */
  function remoteEvent(seq: number, type: string, data: unknown) {
    return { seq, type, data, time: '2026-11-27T00:00:00.000Z' }
  }

  /** A snapshot holding exactly `events`, caught up to their end. */
  function snapshotOf(events: ReturnType<typeof remoteEvent>[]) {
    return { cursor: (events.at(-1)?.seq ?? -1) + 1, live: true, truncated: false, events }
  }

  /**
   * Mount one mirrored Session whose workspace is a catch-all rooted at a home
   * directory.
   *
   * That is the one shape in which no amount of string analysis names a host, so a
   * recorded producer is the only thing that can answer — which is what makes the
   * assertions below measure the recording rather than the layered rule.
   *
   * @param events - the remote log window the mirror seeds and streams from.
   */
  async function mountedCatchAll(events: ReturnType<typeof remoteEvent>[]) {
    const fixture = harness()
    fixture.setRemoteCatalog({
      perHost: {
        'host-test': [{ workspaceId: 'ungrouped:home', path: '/data/home/user00', title: 'home' }],
      },
    })
    fixture.setRemote([{ ...parent, workspaceId: 'ungrouped:home' }])
    fixture.setSnapshot(parent.sessionId, snapshotOf(events))
    await fixture.service.start()
    return fixture
  }

  it('resolves a path on the host that owns it, not the host that encloses it', async () => {
    const fixture = await mounted()

    // The ungrouped root encloses this path but names no checkout, so it is not
    // a candidate at all; the real workspace answers.
    const exact = fixture.service.remoteContextForRemotePath('/data/home/user00/project', 'host-exact')
    assert.equal(exact?.hostId, 'host-exact')
    assert.equal(exact?.remoteRoot, '/data/home/user00/project')

    // The enclosing host has no real workspace covering it, so it answers
    // nothing — previously its ungrouped root claimed the path.
    const broad = fixture.service.remoteContextForRemotePath('/data/home/user00/project', 'host-broad')
    assert.equal(broad, undefined)
  })

  it('prefers an exact workspace root over a root that merely encloses it', async () => {
    const fixture = await mounted()

    // This is the shape Forge uses: `forkPoint` passes the canonicalized checkout
    // root verbatim, which is exactly a workspace's `remoteRoot`.
    assert.deepEqual(fixture.service.remotePathClaimants('/data/home/user00/project'), ['host-exact'])

    // A path no real workspace covers narrows to nothing, even though an
    // ungrouped root encloses it.
    assert.deepEqual(fixture.service.remotePathClaimants('/data/home/user00/other'), [])

    // A path no host serves at all narrows to nothing.
    assert.deepEqual(fixture.service.remotePathClaimants('/srv/outside'), [])
  })

  it('keeps ungrouped workspaces out of attribution but not out of confinement', async () => {
    const fixture = harness()
    // Only an ungrouped root claims the path.
    fixture.setRemoteCatalog({
      hosts: [{ id: 'host-a', label: 'a', phase: 'connected' as const }],
      perHost: {
        'host-a': [{ workspaceId: 'ungrouped:home', path: '/data/home/user00', title: 'home' }],
      },
    })
    await fixture.service.sync()

    // It hosts Sessions; it does not name a checkout, so it never answers "whose
    // is this remote path".
    assert.deepEqual(fixture.service.remotePathClaimants('/data/home/user00/project'), [])

    // Confinement asks a different question — "is this inside a mirror at all" —
    // and an ungrouped workspace does cover it, so the answer stays true.
    assert.equal(fixture.service.ownsMirroredRemotePath('/data/home/user00/project'), true)
  })

  it('narrows to the only host when their roots do not overlap', async () => {
    const fixture = harness()
    fixture.setRemoteCatalog({
      hosts: [
        { id: 'host-a', label: 'a', phase: 'connected' as const },
        { id: 'host-b', label: 'b', phase: 'connected' as const },
      ],
      perHost: {
        'host-a': [{ workspaceId: 'wa', path: '/srv/alpha', title: 'alpha' }],
        'host-b': [{ workspaceId: 'wb', path: '/srv/beta', title: 'beta' }],
      },
    })
    await fixture.service.sync()

    assert.deepEqual(fixture.service.remotePathClaimants('/srv/alpha'), ['host-a'])
    assert.deepEqual(fixture.service.remotePathClaimants('/srv/alpha/src/x.ts'), ['host-a'])
    assert.deepEqual(fixture.service.remotePathClaimants('/srv/beta'), ['host-b'])
    assert.deepEqual(fixture.service.remotePathClaimants('/srv/gamma'), [])
  })

  it('still refuses when two real workspaces serve the same exact directory', async () => {
    const fixture = harness()
    // A directory that genuinely exists at the same absolute path on two hosts.
    fixture.setRemoteCatalog({
      hosts: [
        { id: 'host-a', label: 'a', phase: 'connected' as const },
        { id: 'host-b', label: 'b', phase: 'connected' as const },
      ],
      perHost: {
        'host-a': [{ workspaceId: 'shared', path: '/data/home/user00/shared', title: 'shared' }],
        'host-b': [{ workspaceId: 'shared', path: '/data/home/user00/shared', title: 'shared' }],
      },
    })
    await fixture.service.sync()

    // Path alone: both hosts claim it, because the string genuinely cannot decide.
    assert.deepEqual(
      [...fixture.service.remotePathClaimants('/data/home/user00/shared')].sort(),
      ['host-a', 'host-b'],
    )

    // The Session settles it: its own anchor names one host, so a path that
    // host serves resolves to that host and the tie disappears.
    fixture.service.noteSessionAnchor('session-on-a', '/home/dev/.dsh/anchors/a')
    assert.equal(fixture.service.hostIdForSession('session-on-a'), undefined, 'an unknown anchor names no host')

    // With the host known, the tie is resolved rather than refused.
    assert.equal(
      fixture.service.hostForRemotePathOnBehalfOf('/data/home/user00/shared', 'session-on-a'),
      undefined,
      'still unresolved without a mirrored anchor',
    )
  })

  it('lets a longer real root win over the Session that encloses it', async () => {
    // The defect this closes: host A's root merely encloses the path, host B's
    // root *is* the path, and the Session happened to be on A. The Session-first
    // short-circuit sent Git to A while `fs` — which only reads the path — went
    // to B, so one directory was served by two machines.
    const fixture = harness()
    fixture.setRemoteCatalog({
      hosts: [
        { id: 'host-a', label: 'a', phase: 'connected' as const },
        { id: 'host-b', label: 'b', phase: 'connected' as const },
      ],
      perHost: {
        'host-a': [{ workspaceId: 'wa', path: '/srv', title: 'a' }],
        'host-b': [{ workspaceId: 'wb', path: '/srv/project', title: 'b' }],
      },
    })
    await fixture.service.sync()
    fixture.service.noteSessionAnchor('session-on-a', await anchorOf(fixture, 'host-a'))
    assert.equal(fixture.service.hostIdForSession('session-on-a'), 'host-a')

    assert.equal(
      fixture.service.hostForRemotePathOnBehalfOf('/srv/project', 'session-on-a'),
      'host-b',
      'layers 1–2 name B; the Session on A must not overrule them',
    )
  })

  it('attributes a path only an ungrouped root covers to the Session\'s own host', async () => {
    // `ungrouped` records never answer "whose checkout is this", and they still
    // do not: the host is the Session's, and the catch-all only confirms the path
    // is inside that host's world. Without this layer a Session that started in a
    // home directory could not resolve its own paths at all.
    const fixture = harness()
    fixture.setRemoteCatalog({
      hosts: [{ id: 'host-a', label: 'a', phase: 'connected' as const }],
      perHost: {
        'host-a': [{ workspaceId: 'ungrouped:home', path: '/data/home/user00', title: 'home' }],
      },
    })
    await fixture.service.sync()
    fixture.service.noteSessionAnchor('session-on-a', await anchorOf(fixture, 'host-a'))

    assert.deepEqual(
      fixture.service.remotePathClaimants('/data/home/user00/other'),
      [],
      'no real workspace claims it',
    )
    assert.equal(
      fixture.service.hostForRemotePathOnBehalfOf('/data/home/user00/other', 'session-on-a'),
      'host-a',
    )
    assert.equal(
      fixture.service.remoteContextForSessionPath('session-on-a', '/data/home/user00/other')?.remoteRoot,
      '/data/home/user00',
    )
  })

  it('does not let a Session outside a tie decide it', async () => {
    // The other half of "the Session settles a tie": it may only pick a claimant.
    // A Session on a third host, whose root does not cover the path, proves
    // nothing about a directory it does not serve.
    const fixture = harness()
    fixture.setRemoteCatalog({
      hosts: [
        { id: 'host-a', label: 'a', phase: 'connected' as const },
        { id: 'host-b', label: 'b', phase: 'connected' as const },
        { id: 'host-c', label: 'c', phase: 'connected' as const },
      ],
      perHost: {
        'host-a': [{ workspaceId: 'shared', path: '/data/shared', title: 'shared' }],
        'host-b': [{ workspaceId: 'shared', path: '/data/shared', title: 'shared' }],
        'host-c': [{ workspaceId: 'other', path: '/data/other', title: 'other' }],
      },
    })
    await fixture.service.sync()
    fixture.service.noteSessionAnchor('session-on-c', await anchorOf(fixture, 'host-c'))
    assert.equal(fixture.service.hostIdForSession('session-on-c'), 'host-c')

    assert.deepEqual([...fixture.service.remotePathClaimants('/data/shared')].sort(), ['host-a', 'host-b'])
    assert.equal(
      fixture.service.hostForRemotePathOnBehalfOf('/data/shared', 'session-on-c'),
      undefined,
      'a Session that does not serve the directory cannot break its tie',
    )
  })

  it('stops trusting a policy resolve that is no longer recent', async () => {
    // The Session settles a tie only because Forge resolves its policy and binds its
    // Git runner in one synchronous step. An id from a resolve a minute ago names
    // whoever resolved before it, and using it would let one Session's work decide
    // another's host.
    const fixture = harness()
    fixture.setRemoteCatalog({
      hosts: [
        { id: 'host-a', label: 'a', phase: 'connected' as const },
        { id: 'host-b', label: 'b', phase: 'connected' as const },
      ],
      perHost: {
        'host-a': [{ workspaceId: 'shared', path: '/data/shared', title: 'shared' }],
        'host-b': [{ workspaceId: 'shared', path: '/data/shared', title: 'shared' }],
      },
    })
    await fixture.service.sync()
    fixture.service.noteSessionAnchor('session-on-a', await anchorOf(fixture, 'host-a'))

    assert.equal(fixture.service.lastResolvedSession(), 'session-on-a', 'a fresh resolve answers')
    const stale = fixture.service.lastResolvedSession(Date.now() + 60_000)
    assert.equal(stale, undefined, 'an old one does not')
    assert.equal(
      fixture.service.hostForRemotePathOnBehalfOf('/data/shared', stale),
      undefined,
      'so it cannot settle the tie either',
    )
  })

  it('never matches a partial path segment', async () => {
    const fixture = await mounted()

    // `/data/home/user00X` shares a string prefix with the broad root but is not
    // inside it; a naive startsWith would claim it.
    assert.equal(fixture.service.ownsMirroredRemotePath('/data/home/user00X'), false)
    assert.deepEqual(fixture.service.remotePathClaimants('/data/home/user00X'), [])
  })

  it('recalls the host that produced a path, catch-all records included', async () => {
    // The string alone cannot attribute this path: only an `ungrouped` root encloses
    // it. Provenance can, because the adapter that canonicalized it knew which
    // workspace it came from. This is the one place a catch-all may answer, and it
    // only confirms that the path is still inside the host that produced it.
    const fixture = harness()
    fixture.setRemoteCatalog({
      hosts: [{ id: 'host-a', label: 'a', phase: 'connected' as const }],
      perHost: {
        'host-a': [{ workspaceId: 'ungrouped:home', path: '/data/home/user00', title: 'home' }],
      },
    })
    await fixture.service.sync()

    assert.equal(fixture.service.mintedContextForPath('/data/home/user00/other'), undefined)

    fixture.service.noteMintedRemotePath('/data/home/user00/other', 'host-a')
    assert.deepEqual(
      fixture.service.mintedContextForPath('/data/home/user00/other'),
      {
        hostId: 'host-a',
        remoteRoot: '/data/home/user00',
        anchor: await anchorOf(fixture, 'host-a'),
      },
    )
    // Provenance did not loosen the string-only question.
    assert.equal(
      fixture.service.remoteContextForRemotePath('/data/home/user00/other', 'host-a'),
      undefined,
    )
  })

  it('keeps the newest producer of a path two hosts both serve', async () => {
    // Nothing else can choose between them; the most recent producer is the one
    // whose panel is about to issue commands for this string.
    const fixture = harness()
    fixture.setRemoteCatalog({
      hosts: [
        { id: 'host-a', label: 'a', phase: 'connected' as const },
        { id: 'host-b', label: 'b', phase: 'connected' as const },
      ],
      perHost: {
        'host-a': [{ workspaceId: 'shared', path: '/data/shared', title: 'shared' }],
        'host-b': [{ workspaceId: 'shared', path: '/data/shared', title: 'shared' }],
      },
    })
    await fixture.service.sync()

    fixture.service.noteMintedRemotePath('/data/shared', 'host-a')
    assert.equal(fixture.service.mintedContextForPath('/data/shared')?.hostId, 'host-a')
    fixture.service.noteMintedRemotePath('/data/shared', 'host-b')
    assert.equal(fixture.service.mintedContextForPath('/data/shared')?.hostId, 'host-b')
  })

  it('records the host a `/cd` replayed from the seed commits to', async () => {
    // After a restart this seeded projection is what `workingDirectory.get` answers
    // with, and the panel's first runner is bound to it. A seed never passes
    // through `#appendEvent`, so this is the half that has to record on its own.
    const cwd = '/data/home/user00/proj'
    const fixture = await mountedCatchAll([remoteEvent(0, 'working-directory/change', { cwd })])
    try {
      assert.deepEqual(fixture.service.remotePathClaimants(cwd), [], 'no real workspace names it')
      assert.equal(
        fixture.service.remoteContextForRemotePath(cwd, 'host-test'),
        undefined,
        'and the catch-all is not a real workspace either, so the layers answer nothing',
      )
      assert.equal(fixture.service.mintedContextForPath(cwd)?.hostId, 'host-test')
    } finally {
      await fixture.service.dispose()
      await fixture.ctx.fiber.dispose()
    }
  })

  it('records the host a `/cd` on the live stream commits to', async () => {
    // The stream shares `#appendEvent` with the snapshot replay, so one recording
    // covers both; this case proves the funnel is reached after a mount as well.
    const cwd = '/data/home/user00/other'
    const fixture = await mountedCatchAll([remoteEvent(0, 'turn/start', { turn: 1 })])
    try {
      assert.equal(fixture.service.mintedContextForPath(cwd), undefined, 'nothing has named it yet')
      fixture.pushEvent(parent.sessionId, remoteEvent(1, 'working-directory/change', { cwd }))
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(fixture.service.mintedContextForPath(cwd)?.hostId, 'host-test')
      assert.deepEqual(fixture.service.remotePathClaimants(cwd), [], 'still not a real workspace')
    } finally {
      await fixture.service.dispose()
      await fixture.ctx.fiber.dispose()
    }
  })
})
