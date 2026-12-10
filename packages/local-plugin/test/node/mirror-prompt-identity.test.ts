/**
 * A prompt keeps the identity its caller gave it, from the client to the host
 * that writes the durable message.
 *
 * The client mints one id per submission and settles its own pending echo — and
 * retires the uploads it bound to that id — when a durable `user/message`, or an
 * inbox row, comes back carrying the id as `source.rpcId`. The mirror forwards the
 * prompt to the process that owns the log, so the id has to travel with it: the
 * host writes `source.rpcId` from whatever it is handed, and an id minted here
 * instead is one the caller never sees again. Nothing on this side can repair that
 * afterwards — the message is durable, the replay floor has passed it, and the
 * echo the client waits for is keyed by an id that exists nowhere.
 *
 * These cases assert the three halves that are observable here: the id is
 * forwarded, an agent that cannot record it is refused rather than allowed to
 * mint its own, and a cancelled prompt cannot claim another client's message. What
 * they cannot assert is the browser's own settlement — that lives above this
 * layer, in an acceptance scenario with a `ui` driver.
 *
 * @module test/mirror-prompt-identity
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { DEFAULT_CAPABILITIES, harness, parent } from '../support/mirror-fixture.ts'

/** A remote event before the fake host stamps it: everything but its time. */
type RawEvent = Omit<RemoteSessionEvent, 'time'>

function event(seq: number, type: string, data: RemoteSessionEvent['data']): RawEvent {
  return { seq, type, data }
}

const start = (seq: number, turn: number): RawEvent => event(seq, 'turn/start', { turn })
const end = (seq: number, turn: number): RawEvent => event(seq, 'turn/end', { turn })

/**
 * The remote `user/message` a forwarded prompt comes back as, under the id the
 * caller minted — which is what the real host records, because the id was
 * forwarded rather than re-minted.
 */
const echo = (seq: number, text: string, rpcId: string): RawEvent => event(seq, 'user/message', {
  turn: 1,
  source: { kind: 'user', rpcId },
  content: [{ type: 'text', text }],
})

/** A message another client sent, under an id this side never issued. */
const foreign = (seq: number, text: string, rpcId: string): RawEvent => event(seq, 'user/message', {
  turn: 1,
  source: { kind: 'user', rpcId },
  content: [{ type: 'text', text }],
})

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

async function replay(test: Awaited<ReturnType<typeof mounted>>, log: RawEvent[]): Promise<void> {
  test.setSnapshot(parent.sessionId, snapshotOf(log, true))
  await test.poll(parent.sessionId)
}

/** The `user/message` texts the local transcript shows, in order. */
function shownTexts(session: LocalSession): string[] {
  return session.snapshotEvents()
    .filter(event => event.type === 'user/message')
    .map(event => {
      const content = (event.data as { content?: unknown } | undefined)?.content
      return Array.isArray(content)
        ? content.map(part => (part as { text?: unknown }).text ?? '').join('')
        : ''
    })
}

/** A prompt as DSH's own client hands it to the Agent façade, with its id. */
function submitted(text: string, rpcId: string) {
  return { role: 'user', source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] }
}

describe('a prompt forwarded to the host that owns the log', () => {
  it('carries the id the client submitted it under', async () => {
    // The whole mechanism in one assertion. The id is what the client settles its
    // own echo on and what the uploads it bound to that prompt are keyed by; the
    // host records whatever it is given as the durable message's `source.rpcId`.
    // An id minted on the way would look identical here and leave a second
    // bubble beside the real message in the browser, forever.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.agent.send(submitted('second prompt', 'caller-1'))
      await settle()

      assert.equal(test.prompts.length, 1, 'the prompt reached the host')
      assert.equal(test.prompts[0]?.requestId, 'caller-1', 'under the id the caller minted')

      log.push(start(2, 2), echo(3, 'second prompt', 'caller-1'), end(4, 2))
      await replay(test, log)
      assert.deepEqual(shownTexts(test.local), ['second prompt'], 'and its echo is the only node')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('carries one id on both attempts when the remote refuses a model selection', async () => {
    // The selection fallback resends the prompt. The remote treats a repeated
    // request id as the same request, so one id across both attempts is what
    // makes that resend safe — and it is also what keeps the message the client
    // is waiting for the message it finally gets.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    const unavailable = { provider: 'local-only', model: 'not-on-remote' }
    test.setRejectSelection(unavailable)
    test.disableCatalog()
    try {
      test.agent.model.select(unavailable)
      test.agent.send(submitted('retry me', 'caller-2'))
      await settle()

      assert.equal(test.rejectedPrompts.length, 1, 'the selection was tried first')
      assert.equal(test.prompts.length, 1, 'and the resend was delivered')
      assert.equal(test.prompts[0]?.requestId, 'caller-2', 'the delivered attempt carries the same id')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('is refused on an agent that cannot record it, rather than re-minted', async () => {
    // An agent that predates the field accepts the route and silently mints an id
    // of its own. Nothing here could detect that afterwards: the message is
    // durable, the replay floor has passed it, and the echo the client waits for
    // is keyed by an id that now exists nowhere. So the prompt does not happen
    // and the notice says why — the one answer the user can act on.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'session.prompt-identity'))
      test.agent.send(submitted('would be lost', 'caller-3'))
      await settle()

      assert.equal(test.prompts.length, 0, 'nothing may reach a host that cannot record the id')
      const [notice] = test.service.takeNotices()
      assert.equal(notice?.kind, 'mirrorPromptFailed', 'the refusal is what the page shows')
      assert.equal(notice?.ui?.key, 'error.agentOutdated', 'and it names the reinstall')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('still forwards a prompt that never had an id', async () => {
    // Not every message is a client submission: an automatic turn, a relay from
    // another agent and a scheduled prompt arrive with no id, and nothing is
    // waiting on an echo for them. The gate must not turn those into refusals.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'session.prompt-identity'))
      test.agent.send({ role: 'user', content: [{ type: 'text', text: 'no identity' }] })
      await settle()

      assert.equal(test.prompts.length, 1, 'a prompt with no id needs no capability')
      assert.equal(test.prompts[0]?.requestId, undefined, 'and none is invented for it')
      assert.deepEqual(test.service.takeNotices(), [], 'so there is nothing to tell the user')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })
})

describe('the id is what recognises an echo', () => {
  it('never lets a cancelled prompt claim a message another client sent', async () => {
    // The failure the three tiers of resemblance existed to prevent, in its
    // sharpest form: two prompts with the same text, one cancelled here and one
    // typed on another client. Matching on text bound them; matching on an id
    // cannot, because the other client's message carries an id this side never
    // issued.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.agent.send(submitted('same words', 'caller-4'))
      await settle()
      test.agent.cancel()
      await settle()

      log.push(start(2, 2), foreign(3, 'same words', 'someone-else'), end(4, 2))
      await replay(test, log)

      assert.deepEqual(shownTexts(test.local), ['same words'], 'the other client\'s message is history')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('recognises an echo that arrives while the send is still awaiting its answer', async () => {
    // Both sides race: the pump is an independent async iterator, so the
    // replayed message can land before `promptSession` answers. The entry has to
    // be marked rather than inferred from an emptied array, or the sender reads
    // its own success as a cancellation and reports a failure for a prompt the
    // host did accept.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.agent.send(submitted('raced', 'caller-5'))
      log.push(start(2, 2), echo(3, 'raced', 'caller-5'), end(4, 2))
      // No `settle()` first: the replay runs while the forward is still in flight.
      await replay(test, log)
      await settle()

      assert.deepEqual(shownTexts(test.local), ['raced'], 'the echo is the only node')
      assert.deepEqual(test.service.takeNotices(), [], 'and its own success is not reported as a failure')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('leaves nothing waiting after a prompt the host accepted', async () => {
    // The entry answers "accepted or cancelled?" and nothing else. Once the send
    // has answered, a prompt the host took is this side's to forget: an echo that
    // never arrives would otherwise leave a row in a table that grows with every
    // message ever typed.
    const log: RawEvent[] = [start(0, 1), end(1, 1)]
    const test = await mounted(log)
    try {
      test.agent.send(submitted('accepted, never echoed', 'caller-6'))
      await settle()
      assert.equal(test.prompts.length, 1)

      const runtime = test.service.runtimeForLocalSession(test.record.localSessionId)
      assert.ok(runtime !== undefined)
      assert.deepEqual(runtime.pendingUsers, [], 'a prompt the host accepted leaves no entry behind')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })
})
