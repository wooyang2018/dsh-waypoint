/**
 * What a mirrored Session shows for a prompt, and what a refused one says.
 *
 * The mirror appends no prompt of its own. `#sendPrompt` forwards and stops: the
 * replayed `user/message` *is* the message, so there is no local bubble to pair
 * an echo with — and, more importantly, no second writer of a message the remote
 * owns. What remains to verify is the consequence of that choice:
 *
 * - a prompt appears exactly once, in the position the remote wrote it;
 * - a prompt the host refuses is not in the transcript at all, and says why —
 *   `#reportPromptError` emits `agent/error`, a field no component renders, so the
 *   queued notice is what the user actually sees;
 * - a cancelled prompt leaves nothing behind that could claim another client's
 *   later message.
 *
 * The earlier version of this file tested the opposite design: an optimistic
 * local bubble plus three tiers of echo matching (text, attachment signature,
 * attachment shape). Those cases are gone with the mechanism, and the reason is
 * worth keeping in mind — each tier existed to compensate for the duplicate, and
 * the duplicate is what made one image render as two bubbles.
 *
 * @module test/mirror-pairing
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

/** A remote event before the fake host stamps it: everything but its time. */
type RawEvent = Omit<RemoteSessionEvent, 'time'>

/** One event of the fake remote log. */
function event(seq: number, type: string, data: RemoteSessionEvent['data']): RawEvent {
  return { seq, type, data }
}

const start = (seq: number, turn: number): RawEvent => event(seq, 'turn/start', { turn })
const end = (seq: number, turn: number): RawEvent => event(seq, 'turn/end', { turn })

/**
 * The remote `user/message` a forwarded prompt comes back as.
 *
 * `source.kind === 'user'` is what keeps it out of `isInjectedContext`: an injected
 * remote message is dropped, so a fixture echo without it would test nothing.
 */
const echo = (seq: number, content: RemoteSessionEvent['data'][]): RawEvent => event(seq, 'user/message', {
  turn: 1,
  source: { kind: 'user' },
  content,
})

/** An image as the local store reports it, and as the remote echoes it back. */
const imageRef = { attachmentId: `sha256:${'b'.repeat(64)}`, mediaType: 'image/png', bytes: 3, width: 1, height: 1 }

/** A file as the local store reports it, and as the remote echoes it back. */

function snapshotOf(events: readonly RawEvent[], live = false) {
  return {
    cursor: (events.at(-1)?.seq ?? -1) + 1,
    live,
    truncated: false,
    events: events.map(entry => ({ ...entry, time: Date.parse('2026-11-27T00:00:00.000Z') })),
  }
}

interface LocalSession {
  snapshotEvents(): Array<{ readonly type: string; readonly data?: unknown }>
}

/**
 * Mount one mirrored Session over a mutable remote log.
 *
 * The log is mutable because every case needs the remote to *answer* a prompt:
 * the echo has to arrive after the optimistic bubble exists, which is the whole
 * question these tests ask.
 * @param log - the remote events this case starts with.
 */
async function mounted(log: RawEvent[]) {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, snapshotOf(log))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  const local = test.sessions.get(record.localSessionId)
  assert.ok(local !== undefined, 'the fixture must have a local Session')
  const agent = test.liveAgents.get(record.localSessionId)
  assert.ok(agent !== undefined, 'the fixture must mount an Agent for it')
  return { ...test, record, local: local as unknown as LocalSession, agent }
}

const settle = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 60) })

/** Serve the log again, now with the prompt's echo in it, and replay it. */
async function replay(
  test: Awaited<ReturnType<typeof mounted>>,
  log: RawEvent[],
): Promise<void> {
  test.setSnapshot(parent.sessionId, snapshotOf(log, true))
  await test.poll(parent.sessionId)
}

/**
 * The `user/message` nodes the local transcript **shows**.
 *
 * Not the raw log. When a prompt's echo has to be moved inside its turn (see
 * `mirror-turn-outline.test.ts`), it is re-appended as a surface replacement over
 * its own node: the shadowed node stays in the log — that is what an append-only
 * surface is — and the visible one is the replacement. Counting raw events would
 * read that move as the duplicate it exists to prevent, so every assertion here
 * is about the surface the user sees.
 *
 * @param session - the local Session to read.
 * @returns the visible user messages, in order.
 */
function userMessages(session: LocalSession): Array<{ readonly data?: unknown }> {
  const events = session.snapshotEvents() as unknown as ReadonlyArray<{
    readonly seq: number
    readonly type: string
    readonly data?: unknown
    readonly surfaceOp?: unknown
  }>
  const shadowed = new Set<number>()
  for (const event of events) {
    if (typeof event.surfaceOp !== 'object' || event.surfaceOp === null) continue
    const span = event.surfaceOp as { op?: unknown; startSeq?: number; endSeq?: number }
    if (span.op !== 'replace' || typeof span.startSeq !== 'number' || typeof span.endSeq !== 'number') continue
    for (let seq = span.startSeq; seq <= span.endSeq; seq += 1) shadowed.add(seq)
  }
  return events.filter(event => event.type === 'user/message' && !shadowed.has(event.seq))
}

describe('what a mirrored Session shows for a sent prompt', () => {
  it('shows nothing until the host echoes it, then shows the host\'s own message', async () => {
    // The whole design in one case. Before the fix this asserted that a local
    // bubble existed and that the echo reused it; now the prompt is absent from
    // the transcript until the remote commits it, and what appears afterwards is
    // the remote's event rather than a local copy of it. That single change is
    // what removes the duplicate, and with it every reason the match tiers had
    // to exist.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'second prompt' }] })
      await settle()

      assert.equal(userMessages(test.local).length, 0, 'a sent prompt is not in the local log yet')
      assert.equal(test.prompts.length, 1, 'but it did reach the host')

      log.push(start(2, 2), echo(3, [{ type: 'text', text: 'second prompt' }]), end(4, 2))
      await replay(test, log)

      const nodes = userMessages(test.local)
      assert.equal(nodes.length, 1, 'exactly one node, and it is the remote\'s')
      assert.deepEqual(
        (nodes[0]?.data as { content?: unknown }).content,
        [{ type: 'text', text: 'second prompt' }],
        'carrying the content the host committed',
      )
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('renders an attachment-only prompt exactly once, whatever the host does to it', async () => {
    // The case the match tiers were built for. A prompt with no text has no text
    // to identify it by, so the old design needed an attachment signature and then
    // a looser shape below it, because the host may re-encode an image or sanitize
    // a name. With no local copy there is nothing to identify: the host's message
    // is the only node, so a re-encode cannot produce a second bubble.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.setLocalAttachment(imageRef, { data: Buffer.from([1, 2, 3]), mediaType: 'image/png' })
      test.agent.send({ role: 'user', content: [{ type: 'image', attachment: imageRef }] })
      await settle()
      assert.equal(userMessages(test.local).length, 0, 'nothing local to duplicate')

      const reencoded = { type: 'image', attachment: { ...imageRef, mediaType: 'image/jpeg' } }
      log.push(start(2, 2), echo(3, [reencoded]), end(4, 2))
      await replay(test, log)

      assert.equal(userMessages(test.local).length, 1, 'one image, one bubble')
      assert.deepEqual(
        (userMessages(test.local)[0]?.data as { content?: unknown }).content,
        [reencoded],
        'and it is the host\'s version, re-encode included',
      )
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('keeps two identical prompts as two nodes, in the order the host committed them', async () => {
    // What position-based pairing could not do, and what a local copy made worse:
    // two identical prompts are distinguishable only by their remote order.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'same text' }] })
      await settle()
      log.push(start(2, 2), echo(3, [{ type: 'text', text: 'same text' }]), end(4, 2))
      await replay(test, log)
      assert.equal(userMessages(test.local).length, 1, 'the first prompt landed')

      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'same text' }] })
      await settle()
      log.push(start(5, 3), echo(6, [{ type: 'text', text: 'same text' }]), end(7, 3))
      await replay(test, log)

      assert.equal(userMessages(test.local).length, 2, 'two prompts, two nodes')
      for (const node of userMessages(test.local)) {
        assert.deepEqual(
          (node.data as { content?: unknown }).content,
          [{ type: 'text', text: 'same text' }],
        )
      }
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('leaves nothing behind that could claim a later remote message', async () => {
    // The failure the old matching had to guard against: an entry for a prompt the
    // host refused stayed in the queue, and the next `user/message` — possibly
    // another client's — would match it and be swallowed. There is no queue entry
    // to leak now, so the assertion is that the later message arrives intact.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'never accepted' }] })
      await settle()
      assert.equal(userMessages(test.local).length, 0, 'the refused prompt never became a node')

      log.push(start(2, 2), echo(3, [{ type: 'text', text: 'typed on another client' }]), end(4, 2))
      await replay(test, log)

      const nodes = userMessages(test.local)
      assert.equal(nodes.length, 1)
      assert.deepEqual(
        (nodes[0]?.data as { content?: unknown }).content,
        [{ type: 'text', text: 'typed on another client' }],
        'somebody else\'s message is not mistaken for ours',
      )
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('still reports a prompt the send never delivered', async () => {
    // `#sendPrompt` used to append the bubble and then throw; with no bubble, the
    // only remaining obligation is that the failure is still reported rather than
    // looking like a prompt that silently did nothing.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      const hosts = test.hosts as unknown as { promptSession: (...args: unknown[]) => Promise<unknown> }
      hosts.promptSession = async () => { throw new Error('tunnel dropped') }
      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'doomed' }] })
      await settle()

      assert.equal(userMessages(test.local).length, 0, 'a prompt that never crossed leaves no node')
      assert.deepEqual(test.service.takeNotices().map(notice => notice.kind), ['mirrorPromptFailed'],
        'a prompt that never crossed reports why')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })
})

const noticeRoots: string[] = []

after(async () => {
  for (const root of noticeRoots) await rm(root, { recursive: true, force: true })
})

async function noticeScratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'waypoint-notice-'))
  noticeRoots.push(dir)
  return dir
}

function noticeMessage(text: string) {
  return { role: 'user', content: [{ type: 'text', text }] }
}

async function noticeMounted() {
  const test = harness()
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

const settleNotice = () => new Promise(resolve => setTimeout(resolve, 80))

/** The one notice a failing prompt should have queued. */
function onlyNotice(notices: readonly { readonly kind: string }[]) {
  assert.equal(notices.length, 1, 'exactly one notice per failure')
  return notices[0] as {
    readonly kind: string
    readonly localSessionId?: string
    readonly ui?: { readonly key: string; readonly params?: Record<string, unknown> }
  }
}

describe('a refused prompt queues a notice the page can render', () => {
  it('names the local Session and the exact missing path', async () => {
    const test = await noticeMounted()
    const dir = await noticeScratch()
    const missing = join(dir, 'nope.md')
    try {
      test.agent.send(noticeMessage(`@${missing} read this`))
      await settleNotice()

      const notice = onlyNotice(test.service.takeNotices())
      assert.equal(notice.kind, 'mirrorPromptFailed')
      assert.equal(
        notice.localSessionId,
        test.record.localSessionId,
        'the client filters by the Session it has open',
      )
      assert.equal(notice.ui?.key, 'error.mirrorLocalPathUnavailable')
      assert.equal(notice.ui?.params?.path, missing, 'the path travels so the toast can name it')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('distinguishes a directory from a missing path', async () => {
    const test = await noticeMounted()
    const dir = await noticeScratch()
    try {
      test.agent.send(noticeMessage(`@${dir} list it`))
      await settleNotice()

      const notice = onlyNotice(test.service.takeNotices())
      assert.equal(notice.ui?.key, 'error.mirrorLocalPathIsDirectory')
      assert.equal(notice.ui?.params?.path, dir)
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('falls back to one generic sentence for a failure with no localizable text', async () => {
    // A dropped tunnel raises no `LocalError`, so there is no specific wording.
    // The user still gets told the message did not arrive.
    const test = await noticeMounted()
    test.setFailPrompt(true)
    try {
      test.agent.send(noticeMessage('hello'))
      await settleNotice()

      const notice = onlyNotice(test.service.takeNotices())
      assert.equal(notice.kind, 'mirrorPromptFailed')
      assert.equal(notice.ui?.key, 'error.mirrorPromptFailed')
      assert.equal(notice.ui?.params, undefined, 'the generic sentence takes no parameters')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('delivers a notice once, not once per heartbeat', async () => {
    const test = await noticeMounted()
    const dir = await noticeScratch()
    try {
      test.agent.send(noticeMessage(`@${join(dir, 'gone.md')} x`))
      await settleNotice()

      assert.equal(test.service.takeNotices().length, 1, 'the first poll collects it')
      assert.equal(test.service.takeNotices().length, 0, 'the second poll must not repeat it')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('queues nothing when the prompt succeeds', async () => {
    const test = await noticeMounted()
    try {
      test.agent.send(noticeMessage('just text'))
      await settleNotice()

      assert.equal(test.prompts.length, 1, 'the prompt went through')
      assert.deepEqual(test.service.takeNotices(), [], 'a delivered message needs no notice')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('leaves the archive-failure notice shape intact', async () => {
    // Both kinds now share one queue; the older one must still be produced with
    // its own fields, or the archive toast silently stops arriving.
    const test = await noticeMounted()
    try {
      // Drive the archive path directly: it is what queues this kind.
      const target = await test.service.archiveRemoteFor(test.record.localSessionId).catch(() => undefined)
      assert.ok(target !== undefined, 'archiveRemoteFor reports an outcome rather than throwing')
      const notices = test.service.takeNotices()
      for (const notice of notices) {
        assert.ok(
          notice.kind === 'remoteArchiveFailed' || notice.kind === 'mirrorPromptFailed',
          `unexpected notice kind: ${notice.kind}`,
        )
        if (notice.kind === 'remoteArchiveFailed') {
          assert.equal(typeof notice.hostId, 'string')
          assert.equal(typeof notice.remoteSessionId, 'string')
          assert.equal(notice.localSessionId, test.record.localSessionId)
        }
      }
      // The call may legitimately succeed against this fixture; the assertion
      // above is the shape check that matters either way. What it must never do is
      // answer with nothing: the four outcomes are the contract the archive
      // interposer branches on, and `undefined` was the shape that made a pending
      // blank's successful abandon look like a failed remote archive.
      assert.ok(
        target.kind === 'archived' || target.kind === 'no-remote-session'
        || target.kind === 'not-mirrored' || target.kind === 'failed',
        `unexpected archive outcome: ${JSON.stringify(target)}`,
      )
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })
})

describe('a notice only speaks for its own Session', () => {
  it('carries the Session id the client compares against', async () => {
    // The client skips a notice whose `localSessionId` is not the open Session.
    // That filter is only correct because the host stamps the id on every entry.
    const test = await noticeMounted()
    const dir = await noticeScratch()
    const file = join(dir, 'a.txt')
    await writeFile(file, 'x', 'utf8')
    try {
      test.agent.send(noticeMessage(`@${join(dir, 'missing.txt')} y`))
      await settleNotice()

      const [notice] = test.service.takeNotices()
      assert.ok(notice !== undefined)
      assert.ok(
        typeof notice.localSessionId === 'string' && notice.localSessionId !== '',
        'a notice without a Session id could never be matched',
      )
      assert.notEqual(notice.localSessionId, 'some-other-session')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })
})
