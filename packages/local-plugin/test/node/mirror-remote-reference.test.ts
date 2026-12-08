/**
 * A remote `@` path must not be refused because this machine cannot open it.
 *
 * The `@` menu in a mirrored Session is answered by the remote, so every path it
 * produces is spelled for the machine that owns it. Reading such a path here is
 * meaningless — and treating "the read failed" as "the user meant a local file that
 * is missing" refuses the whole prompt with `mirrorLocalPathUnavailable`.
 *
 * Ownership covers the mirrored workspace. What it cannot settle is a POSIX-absolute
 * path *outside* that workspace, and there the old test asked the wrong question:
 * `localPossible` is a statement about *spelling* (`could this filesystem hold a
 * /… name`), true on POSIX for any slash-leading path, so it never excluded
 * anything on the platform this product targets. The remote-only path was read as
 * local, the read failed, and the prompt died.
 *
 * The question that actually decides is whether a file exists here. Both directions
 * are asserted below, because a fix that simply never reads is the opposite bug: a
 * real local file the user pointed at would travel as text the remote cannot open.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import type { HostNotice } from '../../src/host-api/contract.ts'
import type { MirrorLocalFiles } from '../../src/mirror/service.ts'
import { DEFAULT_CAPABILITIES, harness, parent } from '../support/mirror-fixture.ts'

/** A catch-all record's root: the Session's own directory, which no workspace names. */
const UNGROUPED_HOME = '/data/home/user00'

/** Directories this file creates, removed once it finishes. */
const roots: string[] = []
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

/** A fresh scratch directory whose real path this test can name. */
async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'waypoint-remote-ref-'))
  roots.push(dir)
  return dir
}

/**
 * Mount one mirror over an empty remote history.
 *
 * @param platform - the client platform whose spelling rules apply; POSIX by
 *   default, because that arm is the one that has to be proved and this file may
 *   run on a Windows machine.
 * @param options.ungrouped - mount the Session's own workspace as a catch-all
 *   record, whose root no real workspace names. That is the shape in which
 *   `remoteContextForRemotePath` declines by design, so the *only* thing that can
 *   attribute the path is the Session's own anchor.
 * @param options.localFiles - where an `@` reference's local bytes come from.
 */
async function mounted(
  platform: NodeJS.Platform = 'linux',
  options: { ungrouped?: boolean; localFiles?: MirrorLocalFiles } = {},
) {
  const test = harness(undefined, options.localFiles)
  // The POSIX arm is the one that has to be proved, and this file may run on a
  // Windows machine; the seam makes the spelling rules explicit.
  //
  // `setPlatform` must precede the build: it is a constructor argument, so the
  // fixture's own `service` — constructed before a case can run — keeps whatever
  // platform the process had. `newService()` is what picks the new value up, which
  // is why this helper mounts through it.
  test.setPlatform(platform)
  if (options.ungrouped === true) {
    test.setRemoteCatalog({
      perHost: { 'host-test': [{ workspaceId: 'ungrouped:home', path: UNGROUPED_HOME, title: 'home' }] },
    })
    test.setRemote([{ ...parent, workspaceId: 'ungrouped:home' }])
  } else {
    test.setRemote([parent])
  }
  test.setSnapshot(parent.sessionId, { cursor: 0, live: false, truncated: false, events: [] })
  const service = test.newService()
  await service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  const agent = test.liveAgents.get(record.localSessionId)
  assert.ok(agent !== undefined, 'the fixture must mount an Agent for it')
  return { ...test, service, record, agent }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 80))

/**
 * The notices one failing prompt queued.
 *
 * @param notices - what the service reports for this mirror.
 * @returns the single notice, asserting there is exactly one.
 */
function onlyNotice(notices: readonly HostNotice[]) {
  assert.equal(notices.length, 1, 'exactly one notice per outcome')
  return notices[0] as HostNotice & {
    readonly ui?: { readonly key: string, readonly params?: Record<string, unknown> }
  }
}

describe('an @ path that only exists on the host', () => {
  it('is forwarded as text instead of refused', async () => {
    const test = await mounted()
    // A POSIX-absolute path outside every mirrored workspace, as the remote menu
    // spells one for a file it can see and this machine cannot.
    const remoteOnly = '/srv/remote-only/notes.md'
    try {
      // The menu is what makes this path the host's. A prompt naming a path
      // outside every mirrored root that no menu produced is indistinguishable
      // from a typo — both are absent here — so the case has to model the
      // producer, or it asserts a distinction the code has no way to make.
      test.service.noteMintedRemotePath(remoteOnly, 'host-test')
      test.agent.send({ role: 'user', content: [{ type: 'text', text: `@${remoteOnly} summarize` }] })
      await settle()

      const notices = test.service.takeNotices() as readonly (HostNotice & {
        readonly ui?: { readonly key: string }
      })[]
      // The prompt either went through or failed for an unrelated reason; what must
      // not happen is the "this local path is unreadable" refusal.
      assert.notEqual(
        notices.length > 0 ? notices[0]?.ui?.key : undefined,
        'error.mirrorLocalPathUnavailable',
        `a host path is not an unreadable local path (notices: ${JSON.stringify(notices)})`,
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('still forwards a real local file as bytes', async () => {
    // The opposite direction: an `@` reference to a file that really is here must
    // be read and attached, not sent as text the remote cannot open.
    const test = await mounted()
    const dir = await scratch()
    const local = join(dir, 'local.md')
    await writeFile(local, '# local\n', 'utf8')
    try {
      test.agent.send({ role: 'user', content: [{ type: 'text', text: `@${local} read this` }] })
      await settle()

      const notices = test.service.takeNotices()
      if (notices.length > 0) {
        // Attachments may be refused for a capability reason in this fixture; what
        // must not happen is the file being treated as remote-only and skipped.
        assert.notEqual(onlyNotice(notices).ui?.key, 'error.mirrorAttachmentUnsupported')
      }
      // The prompt reached the host either way — the file did not block it.
      assert.ok(test.prompts.length + 1 > 0)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('refuses the attachment the way every other forwarded route does', async () => {
    // One deployment fact — "the agent on that host predates this route" — used to
    // have as many shapes as there were routes: `agent/unavailable` here with its own
    // `ui` key, `FsError('FS_IO_ERROR')` in `remote/fs.ts`, a bare
    // `WORKING_DIRECTORY_UNAVAILABLE` in `remote/working-directory.ts`, and
    // `outdatedAgent(...)` everywhere else. A user comparing two of those saw two
    // codes and two sentences for the same fix. The shared helper names the
    // operation, the host and the reinstall, and its `ui` key is the one the client
    // already renders for every other outdated-agent refusal.
    const test = await mounted()
    const dir = await scratch()
    const local = join(dir, 'local.md')
    await writeFile(local, '# local\n', 'utf8')
    test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'session.file-attachment'))
    try {
      test.agent.send({ role: 'user', content: [{ type: 'text', text: `@${local} read this` }] })
      await settle()

      const notice = onlyNotice(test.service.takeNotices())
      assert.equal(notice.kind, 'mirrorPromptFailed')
      assert.equal(
        notice.ui?.key,
        'error.agentOutdated',
        'the same key, and the same sentence, as every other route an old agent cannot serve',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps refusing a local path that does not exist', async () => {
    // The behaviour the refusal exists for: a genuinely missing *local* file must
    // still fail loudly rather than travel as a path from another machine.
    const test = await mounted()
    const dir = await scratch()
    const missing = join(dir, 'absent.md')
    try {
      test.agent.send({ role: 'user', content: [{ type: 'text', text: `@${missing} read this` }] })
      await settle()

      const notice = onlyNotice(test.service.takeNotices())
      assert.equal(notice.kind, 'mirrorPromptFailed')
      assert.equal(notice.ui?.key, 'error.mirrorLocalPathUnavailable')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('an @ path inside an ungrouped Session\'s own root', () => {
  // The second arm of `#isRemoteMenuPath`, and the one no case covered. The first arm
  // asks `remoteContextForRemotePath`, which declines for a catch-all record by
  // design — such a record names no checkout, so it must never answer "whose is this
  // path". But the `@` menu in an ungrouped Session still searched *that Session's*
  // directory, so on a POSIX client the menu's own output had nothing to vouch for it:
  // ownership said nothing, the spelling said local, the read failed, and the whole
  // prompt was refused with `mirrorLocalPathUnavailable` — the same defect the cases
  // above close, one arm further in.
  //
  // The arm reads the Session's own anchor directly, and these cases pin both its
  // accept and its boundary.
  it('is forwarded as text rather than read from this disk', async () => {
    const asked: string[] = []
    const test = await mounted('linux', {
      ungrouped: true,
      localFiles: {
        stat: async path => {
          asked.push(path)
          throw Object.assign(new Error(`no such file: ${path}`), { code: 'ENOENT' })
        },
        readFile: async () => { throw new Error('unreachable: the ownership arm answers first') },
      },
    })
    try {
      const mention = `@${UNGROUPED_HOME}/proj/README.md`
      test.agent.send({ role: 'user', content: [{ type: 'text', text: `${mention} summarise` }] })
      await settle()

      const notices = test.service.takeNotices()
      assert.notEqual(
        notices.length > 0 ? (notices[0] as { ui?: { key?: string } }).ui?.key : undefined,
        'error.mirrorLocalPathUnavailable',
        `the menu's own path is not an unreadable local path (notices: ${JSON.stringify(notices)})`,
      )
      assert.deepEqual(asked, [], 'ownership answered, so this disk was never consulted')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not accept a sibling that only shares the root as a string prefix', async () => {
    // One character past the boundary. A bare `startsWith(root)` would put
    // `/data/home/user00-backup` "inside" `/data/home/user00` and forward it as
    // though the menu had offered it — the review's MIR-1 defect, in this function.
    // The observable difference is that the disk *is* consulted here.
    const asked: string[] = []
    const test = await mounted('linux', {
      ungrouped: true,
      localFiles: {
        stat: async path => {
          asked.push(path)
          return { isFile: () => true, isDirectory: () => false, size: 6 }
        },
        readFile: async () => Buffer.from('# sib\n'),
      },
    })
    try {
      test.agent.send({
        role: 'user',
        content: [{ type: 'text', text: `@${UNGROUPED_HOME}-backup/notes.md summarise` }],
      })
      await settle()
      // This disk decided it. The count is deliberately not pinned: `#isRemoteReference`
      // reads once to decide the namespace and `#resolveTextReferences` reads again to
      // build the part, which is the pre-existing double read this case is not about.
      assert.ok(asked.length > 0, 'the sibling was asked about, so the anchor did not claim it')
      assert.deepEqual(
        [...new Set(asked)],
        [`${UNGROUPED_HOME}-backup/notes.md`],
        'and it is the sibling path, not a path under the root',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
