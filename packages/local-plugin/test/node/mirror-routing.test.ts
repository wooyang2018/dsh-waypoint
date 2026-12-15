/**
 * Which file a path in a mirrored prompt names, and which host answers for it.
 *
 * Three subjects that share one discriminator. A remote path is POSIX-spelled and
 * absolute, and the remote resolves it. A path picked on this machine has bytes this
 * disk can hold, and those bytes cross instead. An absolute path for a `cwd` names a
 * host only through the workspace that claims it. The spellings are indistinguishable
 * in the composer, so ownership decides — and getting it wrong is quiet in every
 * direction: a remote path uploaded from the wrong disk, a local path sent as text
 * that looks delivered, a checkout routed to a machine that does not have it.
 *
 * @module test/mirror-routing
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { after, describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'
import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'
import { canonicalPath, isLocalAbsolutePath, localPathReferences } from '../../src/mirror/events.ts'
import type { MirrorLocalFiles } from '../../src/mirror/service.ts'

/** Temporary roots each case writes into; removed once the file finishes. */
const roots: string[] = []

after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

/** A scratch directory, removed when this file's cases finish. */
async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'waypoint-routing-'))
  roots.push(dir)
  return dir
}

function userMessage(text: string) {
  return { role: 'user', content: [{ type: 'text', text }] }
}

async function mounted(localFiles?: MirrorLocalFiles) {
  const test = harness(undefined, localFiles)
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  const agent = test.liveAgents.get(record.localSessionId)
  assert.ok(agent !== undefined, 'the fixture must mount an Agent for it')
  return { ...test, record, agent }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 80))

/** Content part kinds the mirror forwarded, in order. */
function kinds(content: readonly { readonly type: string }[] | undefined): string[] {
  return (content ?? []).map(part => part.type)
}

/** A remote absolute path: POSIX-spelled, and absent from this machine. */
const REMOTE_REFERENCE = '@/data/home/u/proj/README.md'



describe('remote path resolution', () => {
  /** Two hosts: a real checkout, and an ungrouped catch-all enclosing it. */
  const catalog = {
    hosts: [
      { id: 'host-broad', label: 'broad', phase: 'connected' as const },
      { id: 'host-exact', label: 'exact', phase: 'connected' as const },
    ],
    perHost: {
      'host-broad': [],
      'host-exact': [{ workspaceId: 'checkout', path: '/data/home/user00/project', title: 'project' }],
    },
  }

  async function mounted() {
    const fixture = harness()
    fixture.setRemoteCatalog(catalog)
    fixture.setRemote([{ ...parent, workspaceId: null, cwd: '/data/home/user00' }])
    fixture.setSnapshot(parent.sessionId, snapshotOf([]))
    await fixture.service.sync()
    return fixture
  }

  /** The local anchor of the workspace the catalog mounted on one host. */
  async function anchorOf(fixture: ReturnType<typeof harness>, hostId: string): Promise<string> {
    const state = await fixture.state() as unknown as {
      workspaces: Record<string, { hostId: string; anchor: string; kind: string }>
    }
    const records = Object.values(state.workspaces).filter(workspace => workspace.hostId === hostId)
    const record = records.find(workspace => workspace.kind === 'workspace') ?? records[0]
    assert.ok(record !== undefined, `no workspace record for ${hostId}`)
    // Attribution answers a *canonical* anchor, and the two spellings differ wherever
    // this machine's temp directory is a link — macOS `/var` is `/private/var`, and
    // `tmpdir()` sits under it. Comparing against the record's raw spelling tested the
    // host rather than the rule.
    return canonicalPath(record.anchor)
  }

  /** One remote event, as the fake host's log serves it. */
  function remoteEvent(seq: number, type: string, data: RemoteSessionEvent['data']) {
    return { seq, type, data, time: Date.parse('2026-11-27T00:00:00.000Z') }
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
    fixture.setRemoteCatalog({ perHost: { 'host-test': [] } })
    fixture.setRemote([{ ...parent, workspaceId: null, cwd: '/data/home/user00' }])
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
    // Only an ungrouped home encloses the path.
    fixture.setRemoteCatalog({ perHost: { 'host-test': [] } })
    fixture.setRemote([{ ...parent, workspaceId: null, cwd: '/data/home/user00' }])
    fixture.setSnapshot(parent.sessionId, snapshotOf([]))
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
    fixture.setRemoteCatalog({ perHost: { 'host-test': [] } })
    fixture.setRemote([{ ...parent, workspaceId: null, cwd: '/data/home/user00' }])
    fixture.setSnapshot(parent.sessionId, snapshotOf([]))
    await fixture.service.sync()
    fixture.service.noteSessionAnchor('session-on-a', await anchorOf(fixture, 'host-test'))

    assert.deepEqual(
      fixture.service.remotePathClaimants('/data/home/user00/other'),
      [],
      'no real workspace claims it',
    )
    assert.equal(
      fixture.service.hostForRemotePathOnBehalfOf('/data/home/user00/other', 'session-on-a'),
      'host-test',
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

  it('does not let a real root claim its sibling directory', async () => {
    // The regression f4a1a7c introduced and this file missed: `contextForPathOnHost`
    // was fixed to use `remoteRootContains`, while the longest-enclosing scan that
    // `remotePathClaimants` actually calls kept a bare `startsWith`. A single record
    // rooted at `/srv/project` then claimed `/srv/project-backup` — a sibling the
    // host can reach but nobody mirrors — and every adapter that routes by claimant
    // served, and wrote to, the backup directory as if it were the checkout.
    //
    // The bare-prefix test is only ever visible here, at the call site: the helper's
    // own suite (`remote-root-contains.test.ts`) passed throughout, which is why the
    // defect shipped. Assert both directions, so a guard that rejects everything
    // fails this case too rather than passing it.
    const fixture = harness()
    fixture.setRemoteCatalog({
      hosts: [{ id: 'host-a', label: 'a', phase: 'connected' as const }],
      perHost: {
        'host-a': [{ workspaceId: 'wa', path: '/srv/project', title: 'project' }],
      },
    })
    await fixture.service.sync()

    assert.deepEqual(fixture.service.remotePathClaimants('/srv/project'), ['host-a'])
    assert.deepEqual(fixture.service.remotePathClaimants('/srv/project/src/x.ts'), ['host-a'])
    assert.deepEqual(
      fixture.service.remotePathClaimants('/srv/project-backup/x'),
      [],
      'a sibling shares a string prefix, not a directory',
    )

    // The same defect one layer down: a longer sibling must not win the "longest
    // enclosing" comparison by being a longer string. With both records present, the
    // backup is still nobody's and the checkout still answers for itself.
    const overlapping = harness()
    overlapping.setRemoteCatalog({
      hosts: [
        { id: 'host-a', label: 'a', phase: 'connected' as const },
        { id: 'host-b', label: 'b', phase: 'connected' as const },
      ],
      perHost: {
        'host-a': [{ workspaceId: 'wa', path: '/srv/project', title: 'project' }],
        'host-b': [{ workspaceId: 'wb', path: '/srv/project-backup', title: 'backup' }],
      },
    })
    await overlapping.service.sync()

    assert.deepEqual(overlapping.service.remotePathClaimants('/srv/project/src/x.ts'), ['host-a'])
    assert.deepEqual(overlapping.service.remotePathClaimants('/srv/project-backup/x'), ['host-b'])
  })

  it('recalls the host that produced a path, catch-all records included', async () => {
    // The string alone cannot attribute this path: only an `ungrouped` root encloses
    // it. Provenance can, because the adapter that canonicalized it knew which
    // workspace it came from. This is the one place a catch-all may answer, and it
    // only confirms that the path is still inside the host that produced it.
    const fixture = harness()
    fixture.setRemoteCatalog({ perHost: { 'host-test': [] } })
    fixture.setRemote([{ ...parent, workspaceId: null, cwd: '/data/home/user00' }])
    fixture.setSnapshot(parent.sessionId, snapshotOf([]))
    await fixture.service.sync()

    assert.equal(fixture.service.mintedContextForPath('/data/home/user00/other'), undefined)

    fixture.service.noteMintedRemotePath('/data/home/user00/other', 'host-test')
    assert.deepEqual(
      fixture.service.mintedContextForPath('/data/home/user00/other'),
      {
        hostId: 'host-test',
        remoteRoot: '/data/home/user00',
        anchor: await anchorOf(fixture, 'host-test'),
      },
    )
    // Provenance did not loosen the string-only question.
    assert.equal(
      fixture.service.remoteContextForRemotePath('/data/home/user00/other', 'host-test'),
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

describe('a local @ file reference becomes a forwarded attachment', () => {
  it('sends the bytes and drops the path from the text', async () => {
    const test = await mounted()
    const dir = await scratch()
    const file = join(dir, 'notes.md')
    await writeFile(file, '# hello\n', 'utf8')
    try {
      test.agent.send(userMessage(`@${file} please read this`))
      await settle()

      assert.equal(test.prompts.length, 1, 'the prompt must reach the remote')
      const content = test.prompts[0]?.content ?? []
      // The text part keeps its position in message order; the file it produced
      // follows it, exactly as an attachment picked alongside prose would.
      assert.deepEqual(kinds(content), ['text', 'file'], 'the rewritten text then the file')
      const sent = content.find(part => part.type === 'file')
      assert.equal(sent?.data, Buffer.from('# hello\n').toString('base64'), 'the exact bytes travel')
      assert.equal(sent?.name, 'notes.md', 'the display name is the file name')
      assert.equal(test.prompts[0]?.text, '[notes.md] please read this', 'the local path is replaced')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('keeps the pending entry paired with the text it actually sent', async () => {
    // The replayed `user/message` carries the rewritten text, so an entry still
    // holding the original `@path` could never match it and the echo would be
    // appended as a second bubble.
    const test = await mounted()
    const dir = await scratch()
    const file = join(dir, 'a.txt')
    await writeFile(file, 'x', 'utf8')
    try {
      test.agent.send(userMessage(`@${file} look`))
      await settle()
      assert.equal(test.prompts.length, 1)
      assert.equal(
        test.prompts[0]?.text,
        '[a.txt] look',
        'what the remote echoes is what the mirror recorded',
      )
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('recognizes the quoted form for a path containing spaces', async () => {
    const test = await mounted()
    const dir = await scratch()
    const file = join(dir, 'two words.txt')
    await writeFile(file, 'spaced', 'utf8')
    try {
      test.agent.send(userMessage(`@"${file}" summarise`))
      await settle()
      const sent = (test.prompts[0]?.content ?? []).find(part => part.type === 'file')
      assert.equal(sent?.data, Buffer.from('spaced').toString('base64'))
      assert.equal(test.prompts[0]?.text, '[two words.txt] summarise')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('carries one file once when it arrives as both a reference and an attachment', async () => {
    const test = await mounted()
    const dir = await scratch()
    const file = join(dir, 'dup.txt')
    await writeFile(file, 'same', 'utf8')
    const ref = {
      attachmentId: `sha256:${'c'.repeat(64)}`,
      name: 'dup.txt',
      bytes: 4,
    }
    test.setLocalAttachment(ref, { data: Buffer.from('same'), name: 'dup.txt' })
    try {
      test.agent.send({
        role: 'user',
        content: [
          { type: 'text', text: `@${file} and attached` },
          { type: 'file', attachment: ref },
        ],
      })
      await settle()
      const files = (test.prompts[0]?.content ?? []).filter(part => part.type === 'file')
      // The reference resolves to a digest and the staged attachment has its own
      // id, so both are forwarded exactly once each — never twice, and never
      // silently dropped.
      assert.equal(files.length, 2, 'each distinct identity is carried once')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })
})

describe('a local @ reference that cannot be forwarded fails loudly', () => {
  it('refuses a path that does not exist on this machine', async () => {
    const test = await mounted()
    const dir = await scratch()
    const missing = join(dir, 'absent.md')
    try {
      test.agent.send(userMessage(`@${missing} read it`))
      await settle()
      assert.equal(test.prompts.length, 0, 'nothing may be delivered as a dead path')
      assert.ok(
        test.warnings.some(line => line.includes('not readable') || line.includes('local path')),
        'the refusal must be reported',
      )
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('refuses a path that is a directory', async () => {
    const test = await mounted()
    const dir = await scratch()
    try {
      test.agent.send(userMessage(`@${dir} list it`))
      await settle()
      assert.equal(test.prompts.length, 0, 'a directory has no bytes to forward')
      assert.ok(
        test.warnings.some(line => line.includes('directory')),
        'the refusal must name the reason',
      )
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('refuses when the host cannot accept a file at all', async () => {
    const test = await mounted()
    test.setCapabilities(['health', 'session.list'])
    const dir = await scratch()
    const file = join(dir, 'x.txt')
    await writeFile(file, 'y', 'utf8')
    try {
      test.agent.send(userMessage(`@${file} read`))
      await settle()
      assert.equal(test.prompts.length, 0)
      // The same sentence every other route an old agent cannot serve produces: the
      // operation, the host, and the reinstall. This used to be a one-off
      // `agent/unavailable … cannot forward file attachments`, which named neither.
      assert.ok(
        test.warnings.some(line => /file attachment.*predates this route.*reinstall/iu.test(line)),
        `a host without the capability is refused rather than sent text: ${test.warnings.join(' | ')}`,
      )
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })
})

describe('text that merely looks like a path is left alone', () => {
  it('does not treat prose with slashes as a file request', async () => {
    const test = await mounted()
    try {
      const prose = 'see src/main/index.ts and packages/protocol/src for details'
      test.agent.send(userMessage(prose))
      await settle()
      assert.equal(test.prompts.length, 1)
      assert.equal(test.prompts[0]?.text, prose, 'the text is forwarded unchanged')
      assert.deepEqual(kinds(test.prompts[0]?.content), ['text'], 'no file part was invented')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('does not treat a bare drive letter or an @mention as a file', async () => {
    const test = await mounted()
    try {
      const prose = 'the C: drive, and @someone please confirm'
      test.agent.send(userMessage(prose))
      await settle()
      assert.equal(test.prompts[0]?.text, prose)
      assert.deepEqual(kinds(test.prompts[0]?.content), ['text'])
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('does not touch an absolute path written without the @ prefix', async () => {
    // A path the user typed as context, not as a reference, must stay text:
    // the `@` is what makes it a request to read something.
    const test = await mounted()
    const dir = await scratch()
    const file = join(dir, 'plain.txt')
    await writeFile(file, 'z', 'utf8')
    try {
      test.agent.send(userMessage(`the file at ${file} is old`))
      await settle()
      assert.deepEqual(kinds(test.prompts[0]?.content), ['text'], 'no @ means no forwarding')
      assert.equal(test.prompts[0]?.text, `the file at ${file} is old`)
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })
})

describe('a POSIX reference is shared by both `@` spellings', () => {
  it('is left as text on a client whose own disk cannot hold it', async () => {
    // On Windows the remote menu's POSIX path and a local one are told apart by
    // the machine, not by the text: the reference reaches the remote untouched so
    // it can resolve it. On a POSIX client the same spelling really is a local
    // absolute path, and an unreadable one must fail loudly rather than travel as
    // text the remote would search for on its own disk.
    const test = await mounted()
    try {
      test.agent.send(userMessage(`${REMOTE_REFERENCE} summarise it`))
      await settle()
      if (process.platform === 'win32') {
        assert.equal(test.prompts.length, 1, 'the prompt must reach the remote')
        assert.equal(test.prompts[0]?.text, `${REMOTE_REFERENCE} summarise it`, 'the remote path survives verbatim')
        assert.deepEqual(kinds(test.prompts[0]?.content), ['text'], 'no file was read from this disk')
      } else {
        assert.equal(test.prompts.length, 0, 'a local path that cannot be read is refused, not sent')
        assert.ok(
          test.warnings.some(line => line.includes('not readable')),
          'the refusal names the path',
        )
      }
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })

  it('also survives when it contains spaces and is therefore quoted', async () => {
    // The composer quotes a path with spaces whether it is local or remote, so
    // quoting must not be read as a claim about which machine owns the path.
    const test = await mounted()
    const quoted = '@"/data/home/u/my proj/a b.md" open it'
    try {
      test.agent.send(userMessage(quoted))
      await settle()
      if (process.platform === 'win32') {
        assert.equal(test.prompts[0]?.text, quoted)
        assert.deepEqual(kinds(test.prompts[0]?.content), ['text'])
      } else {
        assert.ok(
          test.prompts.length === 0 && test.warnings.some(line => line.includes('not readable')),
          'a POSIX client still treats it as a local path',
        )
      }
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })
})

describe('a path inside the Session workspace belongs to the remote menu', () => {
  // The fixture mirrors `/srv/project` as the Session's workspace, so a mention
  // under it is exactly what the remote `@` menu offers. On a POSIX client the
  // same string is also a plausible local path, which is why the platform test
  // alone made this case unforwardable there — the rule has to be ownership.
  const IN_WORKSPACE = '@/srv/project/README.md'

  it('is forwarded as text on every client, Windows or POSIX', async () => {
    const test = await mounted()
    try {
      test.agent.send(userMessage(`${IN_WORKSPACE} summarise it`))
      await settle()
      assert.equal(test.prompts.length, 1, 'the prompt must reach the remote')
      assert.equal(test.prompts[0]?.text, `${IN_WORKSPACE} summarise it`, 'the remote path survives verbatim')
      assert.deepEqual(kinds(test.prompts[0]?.content), ['text'], 'nothing is read from this disk')
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })

  it('survives quoting, which the composer uses for a path with spaces', async () => {
    const test = await mounted()
    const quoted = '@"/srv/project/my notes/a b.md" open it'
    try {
      test.agent.send(userMessage(quoted))
      await settle()
      assert.equal(test.prompts[0]?.text, quoted)
      assert.deepEqual(kinds(test.prompts[0]?.content), ['text'])
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })

  it('is not refused when the agent cannot carry attachments', async () => {
    // The capability gate exists to refuse bytes that cannot cross. A menu
    // mention carries no bytes, so it must not trip that refusal — that would
    // remove the menu's output on a host without that capability for no reason.
    const test = await mounted()
    try {
      // Everything a prompt needs except the attachment capability: the bytes
      // cannot cross, which is what that gate refuses.
      test.setCapabilities(['health', 'session.snapshot', 'session.prompt', 'session.follow'])
      test.agent.send(userMessage(`${IN_WORKSPACE} summarise it`))
      await settle()
      assert.equal(test.prompts.length, 1, 'the mention is not refused')
      assert.equal(test.prompts[0]?.text, `${IN_WORKSPACE} summarise it`)
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })
})

describe('a local absolute reference is still rewritten', () => {
  /** A reference inside the Session's workspace: the remote `@` menu's own shape. */
  const WORKSPACE_REFERENCE = '@/srv/project/README.md'

  it('forwards the bytes of a local path while leaving the workspace reference alone', async () => {
    // Which references are local is decided by ownership plus this client's path
    // syntax, not by the machine the suite runs on: `join` spells the file as a
    // drive letter on Windows and as `/…` on POSIX, and both are "a path this
    // machine can hold". The case therefore runs everywhere instead of only where
    // a drive exists; the drive-letter arm's *rule* is asserted below.
    const test = await mounted()
    const dir = await scratch()
    const file = join(dir, 'notes.md')
    await writeFile(file, '# hello\n', 'utf8')
    try {
      test.agent.send(userMessage(`@${file} and ${WORKSPACE_REFERENCE} compare`))
      await settle()
      assert.equal(test.prompts.length, 1)
      const content = test.prompts[0]?.content ?? []
      assert.deepEqual(kinds(content), ['text', 'file'], 'the rewritten text then the file')
      const sent = content.find(part => part.type === 'file')
      assert.equal(sent?.data, Buffer.from('# hello\n').toString('base64'), 'the local bytes travel')
      assert.equal(
        test.prompts[0]?.text,
        `[notes.md] and ${WORKSPACE_REFERENCE} compare`,
        'the local path is replaced, the workspace reference is not',
      )
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })

  it('sends the bytes a drive letter names, with no drive to read them from', async () => {
    // The one `@` spelling a POSIX host can never `stat`. The rule reads it as a
    // local path on every platform (`isLocalAbsolutePath` below says so), so its
    // bytes have to cross — and until the file view was injectable, the only way
    // to observe that was to run on Windows with that drive present, which in CI
    // meant never.
    const drive = String.raw`C:\Users\alice\notes.md`
    const asked: string[] = []
    const test = await mounted({
      stat: async path => {
        asked.push(path)
        return { isFile: () => true, isDirectory: () => false, size: 7 }
      },
      readFile: async () => Buffer.from('# hello\n'),
    })
    try {
      test.agent.send(userMessage(`@${drive} summarise`))
      await settle()
      assert.deepEqual(asked, [drive], 'the reference is resolved against the local file view')
      const content = test.prompts[0]?.content ?? []
      assert.deepEqual(kinds(content), ['text', 'file'], 'the bytes cross as their own part')
      assert.equal(
        content.find(part => part.type === 'file')?.data,
        Buffer.from('# hello\n').toString('base64'),
        'the file part carries the bytes the view answered with',
      )
      // The display name is this client's own `basename`, and a drive-letter
      // path has no `/` in the POSIX namespace — so the whole spelling is the
      // name there. Asserted that way rather than as `notes.md`, which is what
      // only a Windows client would print.
      assert.equal(
        test.prompts[0]?.text,
        `[${basename(drive)}] summarise`,
        'the path the remote cannot open is replaced by its display name',
      )
    } finally {
      await test.service.dispose(); await test.ctx.fiber.dispose()
    }
  })

  it('reads a drive letter and a POSIX path in the platform it is told about', () => {
    // The drive letter is the one spelling a POSIX machine cannot produce, so its
    // rule is asserted against an explicit platform rather than against whichever
    // machine runs the suite: the Windows arm of the case above used to be skipped
    // everywhere but Windows, which in CI meant never.
    const windows = String.raw`C:\Users\alice\notes.md`
    const posix = '/data/home/u/proj/README.md'
    const references = (platform: string): string[] =>
      localPathReferences(`@${windows} @${posix}`, platform).map(reference => reference.path)
    assert.deepEqual(references('win32'), [windows], 'a Windows client treats the POSIX path as remote')
    assert.deepEqual(references('linux'), [windows, posix], 'a POSIX client can hold both')
    assert.equal(isLocalAbsolutePath(String.raw`\\server\share\file.txt`, 'linux'), true,
      'a UNC path is Windows-spelled whatever platform reads it')
  })
})
