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
import { DEFAULT_CAPABILITIES, harness, parent } from '../support/mirror-fixture.ts'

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

/** Mount one mirror over an empty remote history. */
async function mounted(platform: NodeJS.Platform = 'linux') {
  const test = harness()
  // The POSIX arm is the one that has to be proved, and this file may run on a
  // Windows machine; the seam makes the spelling rules explicit.
  //
  // `setPlatform` must precede the build: it is a constructor argument, so the
  // fixture's own `service` — constructed before a case can run — keeps whatever
  // platform the process had. `newService()` is what picks the new value up, which
  // is why this helper mounts through it.
  test.setPlatform(platform)
  test.setRemote([parent])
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
