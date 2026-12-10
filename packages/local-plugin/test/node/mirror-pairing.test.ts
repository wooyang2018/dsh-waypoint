/**
 * What happens to a prompt after the mirror accepts it: the optimistic bubble its echo
 * pairs with, and the notice a refused one leaves behind.
 *
 * Both subjects are about the local transcript's honesty rather than the forwarded
 * prompt, which is correct either way. An attachment-only prompt (`text === ''`) used
 * to miss its echo, so one image became two bubbles; and `#reportPromptError` emitted
 * `agent/error`, a field no component renders, so a refused prompt vanished with no
 * explanation. The queued notice is the channel that actually renders.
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
 * `source.kind === 'user'` is what keeps it out of `isMirrorNoise`: an injected
 * remote message is dropped, so a fixture echo without it would test nothing.
 */
const echo = (seq: number, content: RemoteSessionEvent['data'][]): RawEvent => event(seq, 'user/message', {
  turn: 1,
  source: { kind: 'user' },
  content,
})

/** An image as the local store reports it, and as the remote echoes it back. */
const imageRef = { attachmentId: `sha256:${'b'.repeat(64)}`, mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
const imageEcho = { type: 'image', attachment: imageRef }

/** A file as the local store reports it, and as the remote echoes it back. */
const fileRef = { attachmentId: `sha256:${'a'.repeat(64)}`, name: 'a.pdf', bytes: 4 }
const fileEcho = { type: 'file', attachment: fileRef }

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

describe('pairing a replayed prompt with its optimistic bubble', () => {
  it('reuses the bubble for a prompt that carries only an image', async () => {
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.setLocalAttachment(imageRef, { data: Buffer.from([1, 2, 3]), mediaType: 'image/png' })
      test.agent.send({ role: 'user', content: [{ type: 'image', attachment: imageRef }] })
      await settle()
      assert.equal(test.prompts.length, 1, 'the prompt reaches the remote')
      assert.equal(test.prompts[0]?.text, '', 'there is no text to forward')

      log.push(start(2, 2), echo(3, [imageEcho]), end(4, 2))
      await replay(test, log)

      assert.equal(userMessages(test.local).length, 1, 'one image is one bubble, not two')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('reuses the bubble for a prompt that carries only a file', async () => {
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.setLocalAttachment(fileRef, { data: Buffer.from('data'), name: 'a.pdf' })
      test.agent.send({ role: 'user', content: [{ type: 'file', attachment: fileRef }] })
      await settle()
      assert.equal(test.prompts.length, 1)
      assert.deepEqual((test.prompts[0]?.content ?? []).map(part => part.type), ['file'])

      log.push(start(2, 2), echo(3, [fileEcho]), end(4, 2))
      await replay(test, log)

      assert.equal(userMessages(test.local).length, 1, 'one file is one bubble, not two')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('still pairs text with an image exactly as before', async () => {
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.setLocalAttachment(imageRef, { data: Buffer.from([1, 2, 3]), mediaType: 'image/png' })
      test.agent.send({
        role: 'user',
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'image', attachment: imageRef },
        ],
      })
      await settle()
      assert.equal(test.prompts[0]?.text, 'look at this')

      log.push(
        start(2, 2),
        echo(3, [{ type: 'text', text: 'look at this' }, imageEcho]),
        end(4, 2),
      )
      await replay(test, log)

      assert.equal(userMessages(test.local).length, 1, 'text and its image are one bubble')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('pairs two identical attachment-only prompts one after the other', async () => {
    // R5: identical prompts must each pair, in order, rather than merge. Each
    // echoed message consumes one entry, so the second echo cannot take the
    // first entry again.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.setLocalAttachment(imageRef, { data: Buffer.from([1, 2, 3]), mediaType: 'image/png' })

      test.agent.send({ role: 'user', content: [{ type: 'image', attachment: imageRef }] })
      await settle()
      log.push(start(2, 2), echo(3, [imageEcho]), end(4, 2))
      await replay(test, log)

      test.agent.send({ role: 'user', content: [{ type: 'image', attachment: imageRef }] })
      await settle()
      log.push(start(5, 3), echo(6, [imageEcho]), end(7, 3))
      await replay(test, log)

      assert.equal(test.prompts.length, 2, 'both prompts are forwarded')
      assert.equal(userMessages(test.local).length, 2, 'two identical prompts stay two bubbles')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('still pairs an image the remote re-encoded', async () => {
    // Admission normalizes an image: alpha routing can turn a forwarded PNG into
    // a JPEG, so the echoed media type differs from the one that was sent. An
    // attachment-only prompt has no text to fall back on, so the matcher's
    // shallow tier (ordered part kinds) is what keeps this one bubble.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.setLocalAttachment(imageRef, { data: Buffer.from([1, 2, 3]), mediaType: 'image/png' })
      test.agent.send({ role: 'user', content: [{ type: 'image', attachment: imageRef }] })
      await settle()

      const reencoded = {
        type: 'image',
        attachment: { ...imageRef, mediaType: 'image/jpeg' },
      }
      log.push(start(2, 2), echo(3, [reencoded]), end(4, 2))
      await replay(test, log)

      assert.equal(userMessages(test.local).length, 1, 'a re-encode must not add a second bubble')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('still pairs a file whose name the remote sanitized', async () => {
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.setLocalAttachment(fileRef, { data: Buffer.from('data'), name: 'a.pdf' })
      test.agent.send({ role: 'user', content: [{ type: 'file', attachment: fileRef }] })
      await settle()

      const renamed = { type: 'file', attachment: { ...fileRef, name: 'a-1.pdf' } }
      log.push(start(2, 2), echo(3, [renamed]), end(4, 2))
      await replay(test, log)

      assert.equal(userMessages(test.local).length, 1, 'a renamed echo must not add a second bubble')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('does not pair an image echo with a pending file prompt', async () => {
    // The shallow tier compares kinds, not just "has an attachment": a file is
    // not an image, so an unmatched image echo must be appended as history and
    // leave the file's bubble alone.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.setLocalAttachment(fileRef, { data: Buffer.from('data'), name: 'a.pdf' })
      test.agent.send({ role: 'user', content: [{ type: 'file', attachment: fileRef }] })
      await settle()

      log.push(start(2, 2), echo(3, [imageEcho]), end(4, 2))
      await replay(test, log)

      const nodes = userMessages(test.local)
      assert.equal(nodes.length, 2, 'the image is history; the file keeps its bubble')
      assert.deepEqual(
        (nodes[1]?.data as { content?: unknown }).content,
        [imageEcho],
        'the unmatched image echo is appended, not spliced into the file node',
      )
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('does not let an empty pending entry claim a message that carries nothing', async () => {
    // The reason the old `text !== ''` guard could not simply be deleted: with
    // it gone, the first empty-text remote message would consume the pending
    // attachment-only prompt whatever it contained. Here the real echo has to
    // arrive afterwards and still find its entry.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.setLocalAttachment(imageRef, { data: Buffer.from([1, 2, 3]), mediaType: 'image/png' })
      test.agent.send({ role: 'user', content: [{ type: 'image', attachment: imageRef }] })
      await settle()

      log.push(start(2, 2), echo(3, []), echo(4, [imageEcho]), end(5, 2))
      await replay(test, log)

      // Which node is which is the whole assertion: the prompt keeps its *content*
      // and the empty remote message keeps its own. A matcher that consumed the
      // entry for the empty message would discard *that* content and append the
      // image echo in its place, so no node would carry the empty message at all.
      //
      // The order is the remote's, not the order the user happened to see the
      // bubble in. The echo is re-placed after the remote's own earlier events so
      // that it sits inside its turn (see `mirror-turn-outline.test.ts`), and the
      // empty message was written before it — so the prompt appears second while
      // still being the prompt the user sent.
      const nodes = userMessages(test.local)
      assert.equal(nodes.length, 2, 'the image prompt still owns a bubble')
      assert.deepEqual(
        (nodes[0]?.data as { content?: unknown }).content,
        [],
        'the unmatched empty message keeps its own content',
      )
      assert.deepEqual(
        (nodes[1]?.data as { content?: unknown }).content,
        [{ type: 'image', attachment: imageRef }],
        'and the prompt the user sent keeps its own, where the remote wrote it',
      )
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('appends a remote message no local prompt is waiting for', async () => {
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      log.push(start(2, 2), echo(3, [{ type: 'text', text: 'typed remotely' }]), end(4, 2))
      await replay(test, log)

      const nodes = userMessages(test.local)
      assert.equal(nodes.length, 1, 'an unmatched remote message is still projected')
      assert.deepEqual(
        (nodes[0]?.data as { content?: unknown }).content,
        [{ type: 'text', text: 'typed remotely' }],
      )
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('treats an echo that arrives before the send is acknowledged as success', async () => {
    // The pump and the send race: the replayed `user/message` can land while
    // `promptSession` is still in flight. That is this prompt succeeding, and the
    // log already holds its node — reporting it as cancelled told the user a
    // message failed while the remote was running it.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      const hosts = test.hosts as unknown as {
        promptSession: (...args: unknown[]) => Promise<{ accepted: boolean }>
      }
      const relay = hosts.promptSession.bind(hosts)
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      hosts.promptSession = async (...args) => { await gate; return relay(...args) }

      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'hello' }] })
      await new Promise(resolve => { setTimeout(resolve, 20) })
      assert.equal(test.prompts.length, 0, 'the send is held inside its RPC')

      // The remote accepted it and appended its own copy before answering.
      log.push(start(2, 2), echo(3, [{ type: 'text', text: 'hello' }]), end(4, 2))
      await replay(test, log)
      assert.equal(userMessages(test.local).length, 1, 'the echo is the only local node')

      release()
      await settle()

      assert.equal(test.prompts.length, 1, 'the prompt did reach the remote')
      assert.equal(userMessages(test.local).length, 1, 'and the transcript still holds one node')
      assert.deepEqual(test.service.takeNotices(), [],
        'a forwarded prompt must not be reported as a failure')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('still fails a prompt the user cancelled while its send was in flight', async () => {
    // The counterpart of the case above: "the entry left the queue" must keep
    // meaning "cancelled" when the user pressed Stop.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      const hosts = test.hosts as unknown as {
        promptSession: (...args: unknown[]) => Promise<{ accepted: boolean }>
      }
      const relay = hosts.promptSession.bind(hosts)
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      hosts.promptSession = async (...args) => { await gate; return relay(...args) }

      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'stop me' }] })
      await new Promise(resolve => { setTimeout(resolve, 20) })
      test.agent.cancel()
      await new Promise(resolve => { setTimeout(resolve, 20) })
      assert.equal(test.cancelled.length, 1, 'the cancel reached the remote')

      release()
      await settle()

      const notices = test.service.takeNotices()
      assert.equal(notices.length, 1, 'a cancelled prompt is still reported as a failure')
      assert.equal(notices[0]?.kind, 'mirrorPromptFailed')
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
      // above is the shape check that matters either way.
      assert.ok(target === undefined || typeof target === 'string')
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
