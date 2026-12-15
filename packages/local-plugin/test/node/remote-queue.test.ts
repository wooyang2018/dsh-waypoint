import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent, RemoteSessionPending } from '@dsh-waypoint/protocol'

import { FakeSessionController, type FakeQueueMessage } from '../support/session-queue-fixture.ts'

import { LocalError } from '../../src/errors.ts'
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

/** The ids the dock would render, in order. */
function ids(messages: readonly unknown[]): unknown[] {
  return messages.map(message => (message as { id?: unknown }).id)
}

/**
 * Answer the `inbox` projection from a fixed pair of queues.
 *
 * A replayed fold reduced to its answer: what these cases are about is which
 * reader the dock consults, not how DSH derives the queue it replays.
 * `mirror-queued-input.test.ts` owns the fold itself.
 *
 * @param test - fixture whose `sessionProjections` is replaced.
 * @param nextTurn - the rows the projection reports for the next turn.
 * @param nextStep - the rows it reports for the next step; empty by default.
 */
function provideReplayedQueue(
  test: ReturnType<typeof harness>,
  nextTurn: readonly unknown[],
  nextStep: readonly unknown[] = [],
): void {
  test.ctx.provide('sessionProjections', {
    stateOf: (_session: unknown, key: string) => key === 'inbox'
      ? { 'next-turn': nextTurn, 'next-step': nextStep }
      : undefined,
  } as never)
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

  it('refuses a connected host that does not advertise session.pending', async () => {
    const view = await mountedRunning()
    try {
      view.test.setCapabilities(['health', 'host.info', 'session.list', 'session.snapshot', 'session.follow', 'session.prompt', 'session.cancel'])
      view.test.setPending(view.remoteSessionId, pendingWith(queuedMessage('ignored-1', 'the host would have said this')))
      await view.poll([...HISTORY, ...OPEN])
      assert.ok(view.test.debugLines.some(line => /pending queue read.*predates this route/u.test(line)),
        'the missing capability is reported at debug by the best-effort poll read')
      assert.equal(view.agent.inbox.nextTurn.length, 0, 'an unadvertised route is not guessed at')
    } finally {
      await view.dispose()
    }
  })

  it('shows the replayed queue, not the last pending snapshot, once the host is gone', async () => {
    // `runtime.pending` is the last answer the host gave, and nothing on this side
    // can date it: a queue the host has since drained would keep rendering as
    // current input with no sign it is a copy. The replay is what the host actually
    // wrote down, so it is the honest answer for a disconnected dock — the cost,
    // an item accepted but not yet spilled into the host's log, is accepted and
    // visible as "one fewer row" rather than as a stale row.
    const view = await mountedRunning()
    try {
      const replayed = queuedMessage('replayed-1', 'the host committed this')
      provideReplayedQueue(view.test, [replayed])

      const stale = queuedMessage('stale-1', 'the host reported this before it dropped')
      view.test.setPending(view.remoteSessionId, pendingWith(stale))
      await view.poll([...HISTORY, ...OPEN])
      assert.deepEqual(ids(view.agent.inbox.nextTurn), ['stale-1'], 'connected: the live answer wins')

      view.test.setHostPhase('disconnected')
      assert.deepEqual(ids(view.agent.inbox.nextTurn), ['replayed-1'],
        'disconnected: the undated snapshot is not rendered as current input')
      assert.equal(view.agent.inbox.hasPending, true)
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

describe('a queue mutation while the host is disconnected', () => {
  it('is attempted and fails loudly rather than answered from the stale copy', async () => {
    // A mutation is not a read. `pendingQueues` answers `undefined` for a
    // disconnected host precisely so a snapshot is never rendered as current
    // input, and the projection fallback is a *read* fallback — the row it shows
    // is the one the host last committed. The mutation still goes to the owner:
    // the host is the only place the item exists, so an edit that cannot reach it
    // has to fail, not succeed against a replayed row that would then disagree
    // with the machine that will run it.
    //
    // The refusal itself comes from the transport, not from the mirror's decision
    // table: `RemoteHostsService.updateQueue` goes through `#requireClient`, which
    // throws `host/not-connected` before a request is built. The fake host below
    // does not model a dropped tunnel, so this case wraps that one seam with the
    // rule the real service applies — the attempt is recorded on the way in, which
    // is what the mirror owes regardless of what the transport answers.
    const view = await mountedRunning()
    const hosts = view.test.hosts
    const stockUpdateQueue = hosts.updateQueue.bind(hosts)
    const attempts: string[] = []
    hosts.updateQueue = async (hostId, sessionId, request) => {
      attempts.push(`${hostId}:${sessionId}:${request.action.kind}`)
      if (view.test.hosts.list().find(host => host.id === hostId)?.phase !== 'connected') {
        throw new LocalError('host/not-connected', `host ${hostId} is not connected; connect it first`)
      }
      return await stockUpdateQueue(hostId, sessionId, request)
    }
    try {
      const replayed = queuedMessage('replayed-row', 'the host committed this')
      provideReplayedQueue(view.test, [replayed])
      await view.poll([...HISTORY, ...OPEN])
      view.test.setHostPhase('disconnected')
      assert.deepEqual(ids(view.agent.inbox.nextTurn), ['replayed-row'],
        'the dock still shows the replayed row, which is what the user is clicking on')

      await assert.rejects(
        view.controller.updateQueue({
          sessionId: view.sessionId,
          itemId: 'replayed-row',
          action: { kind: 'edit', content: [{ type: 'text', text: 'edited here' }] },
        }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError, 'the dock gets a failure, not an acceptance receipt')
          assert.equal(error.code, 'host/not-connected',
            'the refusal names the connection, which is the thing the user can fix')
          return true
        },
        'a disconnected mutation must not be answered locally',
      )
      assert.deepEqual(attempts, [`host-test:${parent.sessionId}:edit`],
        'the owner was addressed, so the failure is the host being gone rather than this side refusing')
      assert.deepEqual(view.test.queueMutations, [], 'nothing was applied anywhere')
    } finally {
      hosts.updateQueue = stockUpdateQueue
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
    } finally {
      await view.dispose()
    }
  })
})
