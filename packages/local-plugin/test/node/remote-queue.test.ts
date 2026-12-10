import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent, RemoteSessionPending } from '@dsh-waypoint/protocol'

import { FakeSessionController, type FakeQueueMessage } from '../support/session-queue-fixture.ts'

import { installRemoteSessionQueue } from '../../src/remote/session-queue.ts'
import { harness, parent } from '../support/mirror-fixture.ts'

/**
 * A mirrored Session's queue lives on the host that will run it.
 *
 * Every action the queue dock offers — edit, remove, steer — is forwarded, because
 * the item's identity is the owning host's and the list it sits in is that host's
 * Agent inbox. What this side shows is a *read*: the host's own pending answer,
 * refreshed per poll and after every mutation, falling back to the replayed
 * `agent/inbox/spliced` projection when the host cannot be asked.
 *
 * These cases used to assert the opposite — that a mutation landed in a local
 * inbox and that a local flush then delivered it. That arrangement could not
 * survive a restart, and its justification ("the remote has no such item to find")
 * was circular: the remote had no such item only because the id had been minted
 * here. So the cases below drive the wire that replaced it.
 */

type RawEvent = Omit<RemoteSessionEvent, 'time'>

/** Snapshot the fixture will serve, in the shape the remote contract uses. */
function snapshotOf(events: RawEvent[], live = false, cursor?: number) {
  return {
    cursor: cursor ?? (events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0) + 1),
    live,
    truncated: false,
    events: events.map(event => ({ ...event, time: Date.parse('2026-11-27T00:00:00.000Z') })),
  }
}

const start = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/start', data: { turn } })
const say = (turn: number, text: string, seq: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
const end = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/end', data: { turn } })

/** One complete first turn: the mounted history every case starts from. */
const HISTORY = [start(1, 0), say(1, 'earlier', 1), end(1, 2)]
/** Ephemeral remote seqs: the open second turn runs from 3. */
const OPEN = [start(2, 3), say(2, 'working', 4)]

/** The façade as these cases use it: the Agent the mirror registered. */
interface QueueAgent {
  readonly inbox: { readonly nextTurn: readonly unknown[]; readonly nextStep: readonly unknown[]; hasPending: boolean }
  send(message: unknown): void
  /** Stop the running turn, as the client's Stop button does. */
  cancel(): void
}

/** One queued message, identified the way the queue dock identifies it. */
function queuedMessage(id: string, text: string): FakeQueueMessage {
  return {
    id,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  }
}

/** The pending document a host reports for a queue holding one item. */
function pendingWith(item: FakeQueueMessage, plan: { active: boolean; pending?: boolean } = { active: false }): RemoteSessionPending {
  return { queue: { 'next-turn': [item], 'next-step': [] }, plan }
}

/** Let a fire-and-forget path finish when nothing is expected to arrive. */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 40))
}

interface Mounted {
  readonly test: ReturnType<typeof harness>
  readonly sessionId: string
  readonly remoteSessionId: string
  readonly agent: QueueAgent
  readonly controller: FakeSessionController
  /** Serve one more snapshot and let the poll act on it. */
  poll(next: RawEvent[], live?: boolean): Promise<void>
  /** End the open turn. */
  endTurn(): Promise<void>
  /** Restore the patched service. */
  dispose(): Promise<void>
}

/**
 * Mount one mirrored Session with a live second turn already running.
 *
 * `running` only becomes true when a `turn/start` is *projected*, and the mount
 * seeds history without projecting it — so the open turn is appended by an
 * explicit poll. That is also how a real Session reaches this state: it is already
 * running when the user queues the follow-up.
 */
async function mountedRunning(): Promise<Mounted> {
  const test = harness()
  const restore: Array<() => void> = []
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, snapshotOf(HISTORY, false, 3))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the remote session was mirrored')
  test.setSnapshot(parent.sessionId, snapshotOf([...HISTORY, ...OPEN], true, 5))
  await test.poll(parent.sessionId)

  const agent = test.liveAgents.get(record.localSessionId) as unknown as QueueAgent
  assert.ok(agent !== undefined, 'the mirror Agent is registered')

  // Installed the way `src/index.ts` installs it: the service is looked up by
  // name, so the adapter must patch the instance the context carries.
  const controller = new FakeSessionController()
  test.ctx.provide('sessionController', controller)
  restore.push(installRemoteSessionQueue(test.ctx, test.service))

  return {
    test,
    sessionId: record.localSessionId,
    remoteSessionId: parent.sessionId,
    agent,
    controller,
    async poll(next, live = true) {
      test.setSnapshot(parent.sessionId, snapshotOf(next, live, (next.at(-1)?.seq ?? 0) + 1))
      await test.poll(parent.sessionId)
    },
    async endTurn() {
      test.setSnapshot(parent.sessionId, snapshotOf([...HISTORY, ...OPEN, end(2, 5)], false, 6))
      await test.poll(parent.sessionId)
    },
    async dispose() {
      for (const undo of restore.reverse()) undo()
      await test.service.dispose()
    },
  }
}

describe('the queue a mirrored Session shows', () => {
  it('is the owner\u2019s pending answer, not a local list', async () => {
    const view = await mountedRunning()
    try {
      assert.equal(view.agent.inbox.nextTurn.length, 0, 'the queue starts empty')
      const item = queuedMessage('remote-1', 'queued on the host')
      view.test.setPending(view.remoteSessionId, pendingWith(item))

      // A poll is the only thing that moves it: nothing in the replayed log
      // describes input the host has accepted but not yet written.
      await view.poll([...HISTORY, ...OPEN])

      assert.deepEqual(
        view.agent.inbox.nextTurn.map(message => (message as { id?: unknown }).id),
        ['remote-1'],
        'the host\u2019s queue is what the dock reads',
      )
      assert.equal(view.agent.inbox.hasPending, true)
    } finally {
      await view.dispose()
    }
  })

  it('falls back to the replayed projection when the host cannot answer', async () => {
    // An old agent, or a composition whose host has no route: the mirror still
    // knows the queue the host last wrote into the log, which is what a
    // disconnected client shows.
    const view = await mountedRunning()
    try {
      view.test.setCapabilities(['health', 'host.info', 'session.list', 'session.snapshot', 'session.follow', 'session.prompt', 'session.cancel'])
      view.test.setPending(view.remoteSessionId, pendingWith(queuedMessage('ignored-1', 'the host would have said this')))
      await view.poll([...HISTORY, ...OPEN])
      assert.equal(view.agent.inbox.nextTurn.length, 0, 'an unadvertised route is not guessed at')
    } finally {
      await view.dispose()
    }
  })
})

describe('a queued message deleted through the dock', () => {
  it('is removed on the host, which is the only queue there is', async () => {
    const view = await mountedRunning()
    try {
      const item = queuedMessage('item-delete', 'delete me')
      view.test.setPending(view.remoteSessionId, pendingWith(item))
      await view.poll([...HISTORY, ...OPEN])
      assert.equal(view.agent.inbox.nextTurn.length, 1, 'the host reports it pending')

      await view.controller.updateQueue({
        sessionId: view.sessionId,
        itemId: 'item-delete',
        action: { kind: 'remove' },
      })

      assert.deepEqual(
        view.test.queueMutations.map(mutation => mutation.request.action.kind),
        ['remove'],
        'the removal was forwarded, not applied locally',
      )
      // The fixture applies the action to its own pending table, so the refresh
      // that follows the mutation reads the queue the host now holds.
      assert.equal(view.agent.inbox.nextTurn.length, 0, 'the dock follows the host')

      await view.endTurn()
      await settle()
      assert.deepEqual(view.test.prompts.map(prompt => prompt.text), [], 'nothing was sent for a removed item')
    } finally {
      await view.dispose()
    }
  })
})

describe('a queued message edited through the dock', () => {
  it('reaches the host and comes back as the queue\u2019s own content', async () => {
    const view = await mountedRunning()
    try {
      const item = queuedMessage('item-edit', 'teh typo')
      view.test.setPending(view.remoteSessionId, pendingWith(item))
      await view.poll([...HISTORY, ...OPEN])

      await view.controller.updateQueue({
        sessionId: view.sessionId,
        itemId: 'item-edit',
        action: { kind: 'edit', content: [{ type: 'text', text: 'the corrected text' }] },
      })

      const forwarded = view.test.queueMutations.at(-1)?.request
      assert.equal(forwarded?.itemId, 'item-edit', 'the host\u2019s own id travels as-is')
      assert.deepEqual(forwarded?.action, { kind: 'edit', content: [{ type: 'text', text: 'the corrected text' }] })

      const queued = view.agent.inbox.nextTurn[0] as FakeQueueMessage
      assert.deepEqual(queued.content, [{ type: 'text', text: 'the corrected text' }])
    } finally {
      await view.dispose()
    }
  })
})

describe('a queued message promoted to steer', () => {
  it('forwards the action and leaves the host\u2019s queue as it reports it', async () => {
    const view = await mountedRunning()
    try {
      view.test.setPending(view.remoteSessionId, pendingWith(queuedMessage('item-steer', 'promote me')))
      await view.poll([...HISTORY, ...OPEN])

      await view.controller.updateQueue({
        sessionId: view.sessionId,
        itemId: 'item-steer',
        action: { kind: 'steer' },
      })

      assert.deepEqual(view.test.queueMutations.map(mutation => mutation.request.action.kind), ['steer'])
      assert.equal(view.agent.inbox.nextTurn.length, 0, 'the host took it out of the queue')
    } finally {
      await view.dispose()
    }
  })
})

describe('a mutation the host refuses', () => {
  it('travels back to the dock with the host\u2019s own code', async () => {
    // `session/queue-item-not-found` is what the client renders as "that message
    // has already gone". Wrapping it in a generic failure would turn an ordinary
    // race — the item started sending while the menu was open — into a fault.
    const view = await mountedRunning()
    try {
      view.test.setUpdateQueueFailure(
        Object.assign(new Error('queued item is no longer pending'), {
          name: 'RemoteError',
          code: 'session/queue-item-not-found',
          details: { itemId: 'item-gone' },
        }),
      )

      await assert.rejects(
        view.controller.updateQueue({
          sessionId: view.sessionId,
          itemId: 'item-gone',
          action: { kind: 'remove' },
        }),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, 'session/queue-item-not-found')
          return true
        },
      )
      assert.deepEqual(view.test.queueMutations, [], 'a refused mutation never reaches the host twice')
    } finally {
      await view.dispose()
    }
  })

  it('refuses a steer the running turn cannot take', async () => {
    const view = await mountedRunning()
    try {
      view.test.setUpdateQueueFailure(
        Object.assign(new Error('current turn no longer accepts steering'), {
          name: 'RemoteError',
          code: 'session/steer-unavailable',
          details: { itemId: 'item-steer-gone' },
        }),
      )
      await assert.rejects(
        view.controller.updateQueue({
          sessionId: view.sessionId,
          itemId: 'item-steer-gone',
          action: { kind: 'steer' },
        }),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, 'session/steer-unavailable')
          return true
        },
      )
    } finally {
      await view.dispose()
    }
  })
})

describe('an edit this build would never forward', () => {
  it('rejects non-text content before anything crosses the tunnel', async () => {
    const view = await mountedRunning()
    try {
      await assert.rejects(
        view.controller.updateQueue({
          sessionId: view.sessionId,
          itemId: 'item-attachment',
          // A remote caller can submit untyped JSON; the native text-only rule is
          // this side's to enforce, because forwarding it would ask the host to
          // render an image into a queue that only carries text.
          action: { kind: 'edit', content: [{ type: 'image', data: 'aGk=', mediaType: 'image/png' }] },
        }),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, 'session/attachment-invalid')
          assert.equal((error as { details?: { reason?: unknown } }).details?.reason, 'QUEUE_EDIT_NON_TEXT')
          return true
        },
      )
      assert.deepEqual(view.test.queueMutations, [], 'nothing was forwarded')
    } finally {
      await view.dispose()
    }
  })

  it('rejects an action kind the contract does not define', async () => {
    // The contract has three kinds. A newer client could send a fourth; forwarding
    // it would let a remote switch read an unknown kind as "remove the message".
    const view = await mountedRunning()
    try {
      await assert.rejects(
        view.controller.updateQueue({
          sessionId: view.sessionId,
          itemId: 'item-unknown',
          action: { kind: 'reorder' } as never,
        }),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, 'gateway/bad-request')
          return true
        },
      )
      assert.deepEqual(view.test.queueMutations, [])
    } finally {
      await view.dispose()
    }
  })
})

describe('a host that cannot edit queues', () => {
  it('refuses the mutation instead of editing a local copy', async () => {
    // An agent older than the route has no queue to edit. The refusal names that
    // cause: a local edit would land in a list the remote has never heard of, which
    // is the divergence this whole path exists to remove.
    const view = await mountedRunning()
    try {
      view.test.setCapabilities([
        'health', 'host.info', 'session.list', 'session.snapshot', 'session.follow',
        'session.prompt', 'session.cancel', 'session.pending',
      ])
      await assert.rejects(
        view.controller.updateQueue({
          sessionId: view.sessionId,
          itemId: 'item-old-agent',
          action: { kind: 'remove' },
        }),
        (error: unknown) => {
          assert.match(String((error as Error).message), /queue edit/u)
          return true
        },
      )
      assert.deepEqual(view.test.queueMutations, [])
    } finally {
      await view.dispose()
    }
  })
})

describe('a Session that is not mirrored', () => {
  it('runs the stock method instead of the mirror seam', async () => {
    // Identity, not behaviour: the stock implementation is spied on before the
    // adapter installs, so the assertion is that *that* function ran.
    const test = harness()
    const controller = new FakeSessionController()
    let stockCalls = 0
    const stock = controller.updateQueue
    controller.updateQueue = function (this: FakeSessionController, request) {
      stockCalls += 1
      return stock.call(this, request)
    }
    test.ctx.provide('sessionController', controller)
    const restore = installRemoteSessionQueue(test.ctx, test.service)
    try {
      const inbox = controller.register('local-session')
      inbox.nextTurn.push(queuedMessage('local-item', 'local text'))

      await controller.updateQueue({
        sessionId: 'local-session',
        itemId: 'local-item',
        action: { kind: 'edit', content: [{ type: 'text', text: 'edited locally' }] },
      })

      assert.equal(stockCalls, 1, 'the stock implementation answered')
      assert.equal(controller.requests.length, 1, 'the request reached the stock method')
      assert.deepEqual(inbox.nextTurn[0]?.content, [{ type: 'text', text: 'edited locally' }])

      // And a stock refusal keeps its own shape: the adapter must not wrap or
      // translate it, because a local Session has exactly one implementation.
      await assert.rejects(
        controller.updateQueue({
          sessionId: 'missing-session',
          itemId: 'nope',
          action: { kind: 'remove' },
        }),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, 'session/queue-item-not-found')
          return true
        },
      )
      assert.equal(stockCalls, 2)
    } finally {
      restore()
      await test.service.dispose()
    }
  })
})

describe('a steer on a mirror that is no longer mounted', () => {
  it('refuses instead of reporting an accepted steer', async () => {
    // Disposing detaches every runtime while leaving the object readable, which is
    // the window the queue seam can still be called in — and a steer answered
    // "accepted" there would promise a delivery nothing can make.
    const view = await mountedRunning()
    try {
      const runtime = view.test.service.runtimeForLocalSession(view.sessionId)
      assert.ok(runtime !== undefined)
      await view.test.service.dispose()

      await assert.rejects(
        view.test.service.applyMirrorQueueMutation(runtime, {
          sessionId: view.sessionId,
          itemId: 'item-detached',
          action: { kind: 'steer' },
        }),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, 'session/queue-item-not-found')
          return true
        },
      )
    } finally {
      await view.dispose()
    }
  })
})

describe('the plan selection a host reports', () => {
  it('travels with the queue, and a pending one is visible before its turn', async () => {
    // A plan change made during a turn is not written to the log: it waits for the
    // next accepted pre-step. Without this read the mirror would show the previous
    // mode until the change committed, which reads as the toggle doing nothing.
    const view = await mountedRunning()
    try {
      view.test.setPending(view.remoteSessionId, pendingWith(queuedMessage('q-1', 'waiting'), {
        active: false,
        pending: true,
      }))
      await view.poll([...HISTORY, ...OPEN])

      const runtime = view.test.service.runtimeForLocalSession(view.sessionId)
      assert.ok(runtime !== undefined)
      assert.deepEqual(runtime.pending?.plan, { active: false, pending: true })
      assert.equal(runtime.pendingAt !== undefined, true, 'the read is stamped, so staleness is answerable')
    } finally {
      await view.dispose()
    }
  })
})
