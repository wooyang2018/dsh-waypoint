import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LocalError } from '../../src/errors.ts'
import { mirroredNamespaceFixture } from '../support/mirrored-namespace-fixture.ts'

/**
 * The operations a mirrored Session refuses, and the one it forwards.
 *
 * Each refusal used to succeed *locally* while the remote knew nothing: a child
 * Session that would never be born on the remote, a feedback record nothing could
 * reconcile, a live-value stream that could never fill. A refusal is only useful
 * if it says which operation it refused and what the user can do instead, so every
 * case checks the error's shape rather than only that it threw.
 *
 * Fork is the interesting neighbour: it was refused for the same reason (a child
 * cut out of this replay), and it is now forwarded so the child is cut from the
 * log that actually owns it.
 */

/** Collect every value a stream yields. */
async function drain<T>(frames: AsyncIterable<T>): Promise<T[]> {
  const seen: T[] = []
  for await (const frame of frames) seen.push(frame)
  return seen
}

/** Assert the documented refusal shape for one endpoint. */
function refusesWith(error: unknown, key: string): true {
  assert.ok(error instanceof LocalError, `expected LocalError, got ${String(error)}`)
  assert.equal(error.code, 'mirror/unsupported')
  assert.equal(error.retryable, false)
  assert.deepEqual(error.ui, { key })
  assert.match(error.message, /^[a-zA-Z]+\/[a-zA-Z]+: /, 'the message opens with the refused endpoint')
  return true
}

describe('mirrored Session refusals', () => {
  it('refuses to prompt a mirrored child Session', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      assert.throws(
        () => f.services.subagents.prompt({ childSessionId: f.childSessionId }),
        (error: unknown) => refusesWith(error, 'error.mirrorSubagentControlUnsupported'),
      )
      assert.deepEqual(f.services.subagents.calls, [], 'the local child must not receive the message')
    } finally {
      await f.teardown()
    }
  })

  it('refuses to interrupt a mirrored child Session', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      assert.throws(
        () => f.services.subagents.interruptByUser(f.childSessionId),
        (error: unknown) => refusesWith(error, 'error.mirrorSubagentControlUnsupported'),
      )
      assert.deepEqual(f.services.subagents.calls, [])
    } finally {
      await f.teardown()
    }
  })

  it('still controls a child Session that is not mirrored', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      f.services.subagents.prompt({ childSessionId: 'child-native' })
      f.services.subagents.interruptByUser('child-native')
      assert.deepEqual(f.services.subagents.calls, ['prompt', 'interrupt'])
    } finally {
      await f.teardown()
    }
  })

  it('refuses to record message feedback for a mirrored Session', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      assert.throws(
        () => f.services.feedback.put({ sessionId: f.localSessionId }),
        (error: unknown) => refusesWith(error, 'error.mirrorFeedbackUnsupported'),
      )
      assert.throws(
        () => f.services.feedback.delete({ sessionId: f.localSessionId }),
        (error: unknown) => refusesWith(error, 'error.mirrorFeedbackUnsupported'),
      )
      assert.deepEqual(f.services.feedback.calls, [], 'no feedback event reaches the local log')
    } finally {
      await f.teardown()
    }
  })

  it('records feedback for a Session that is not mirrored', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      f.services.feedback.put({ sessionId: 'session-native' })
      f.services.feedback.delete({ sessionId: 'session-native' })
      assert.deepEqual(f.services.feedback.calls, ['put', 'delete'])
    } finally {
      await f.teardown()
    }
  })

  it('refuses session-level feedback on a mirrored Session', async () => {
    // `/feedback` and the header dialog record through `sessionFeedback.record`,
    // which appends to the Session log. On a mirror that log is a projection, so
    // recording here would acknowledge a remark the remote never sees and the
    // next rebuild discards. A business failure (not a throw) is the shape the
    // Web dialog renders as its failure toast while keeping the draft.
    const f = await mirroredNamespaceFixture()
    try {
      const result = await f.services.sessionFeedback.record({
        sessionId: f.localSessionId,
        text: 'the remote is slow',
      }) as { ok: boolean; error?: { code: string } }
      assert.equal(result.ok, false)
      // The result type is a strict union whose failure arm admits only
      // `session-not-found`; the dialog turns any code into its own localized
      // generic sentence, so there is no place to carry a mirror-specific message.
      assert.equal(result.error?.code, 'session-not-found')
      assert.deepEqual(f.services.sessionFeedback.calls, [], 'no feedback event reaches the local log')
    } finally {
      await f.teardown()
    }
  })

  it('records session-level feedback for a Session that is not mirrored', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const result = await f.services.sessionFeedback.record({ sessionId: 'session-native' }) as
        { ok: boolean; value?: { recorded: boolean } }
      assert.equal(result.ok, true)
      assert.equal(result.value?.recorded, true)
      assert.deepEqual(f.services.sessionFeedback.calls, ['record'])
    } finally {
      await f.teardown()
    }
  })

  it('ends the live tool-result stream for a mirrored Session without a frame', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const frames = await drain(f.services.toolResults.watch(
        { sessionId: f.localSessionId },
        new AbortController().signal,
      ))
      // A settled stream is the contract's way of saying "no more live values":
      // the tool ran in another process, and its memory is not here.
      assert.deepEqual(frames, [])
      assert.equal(f.services.toolResults.calls, 0, 'the local inspector is not consulted')
    } finally {
      await f.teardown()
    }
  })

  it('keeps watching live values for a Session that is not mirrored', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const frames = await drain(f.services.toolResults.watch(
        { sessionId: 'session-native' },
        new AbortController().signal,
      ))
      assert.deepEqual(frames, [{ available: false }])
      assert.equal(f.services.toolResults.calls, 1)
    } finally {
      await f.teardown()
    }
  })

  it('forks a mirrored Session on its host and mirrors the child', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const created = await f.services.sessionController.fork({ sessionId: f.localSessionId }) as
        { sessionId: string }
      // The stock implementation would cut this side's replay. It must not run at
      // all: the child it produced could never be run by the remote.
      assert.deepEqual(f.services.sessionController.calls, [], 'the replay must not be cut locally')
      assert.deepEqual(f.calls.forks, [{ hostId: 'host-test', sessionId: 'session-parent' }])
      assert.equal(f.calls.forks[0]?.atSeq, undefined, 'an omitted boundary stays omitted')
      // The answer is the *local* id of the host's new Session, because that is
      // the id the client opens; a remote id would address nothing on this side.
      assert.notEqual(created.sessionId, f.localSessionId)
      assert.deepEqual(
        f.mirrors.mirrorFor(created.sessionId),
        { hostId: 'host-test', remoteSessionId: 'session-forked-1' },
      )
    } finally {
      await f.teardown()
    }
  })

  it('translates a local fork boundary into the remote numbering', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      // The fixture's parent log holds a `user/message` the mirror drops as
      // injected context, so the two numberings disagree by one from that point:
      // the projection's `turn/end` is local seq 3, remote seq 4. A mirror that
      // forwarded the client's number blindly would cut the wrong event — or none
      // at all — on the host.
      const end = f.localSession().snapshotEvents().find(event => event.type === 'turn/end')
      assert.ok(end !== undefined, 'the fixture must project the seeded turn end')
      assert.equal(end.seq, 3, 'the projection numbers the turn end after the dropped message')
      await f.services.sessionController.fork({ sessionId: f.localSessionId, atSeq: end.seq })
      assert.equal(f.calls.forks[0]?.atSeq, 4, 'the boundary the host cuts its own log with')
    } finally {
      await f.teardown()
    }
  })

  it('refuses to fork when the host agent predates the fork route', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      f.setForwardingEnabled(false)
      await assert.rejects(
        async () => await f.services.sessionController.fork({ sessionId: f.localSessionId }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError, `expected LocalError, got ${String(error)}`)
          assert.equal(error.code, 'mirror/unsupported')
          assert.deepEqual(error.ui, { key: 'error.agentOutdated' })
          return true
        },
      )
      assert.deepEqual(f.calls.forks, [], 'nothing is asked of an agent without the route')
      assert.deepEqual(f.services.sessionController.calls, [], 'and the replay is not cut either')
    } finally {
      await f.teardown()
    }
  })

  it('reports a branch the host forked but this side could not mirror', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      f.setForkChildUnlisted(true)
      let failure: unknown
      try {
        await f.services.sessionController.fork({ sessionId: f.localSessionId })
        assert.fail('a fork whose child cannot be mirrored must not answer a local id')
      } catch (error: unknown) {
        failure = error
      }
      refusesWith(failure, 'error.mirrorForkFailed')
      // The branch is real and named, so "fork it again in the remote UI" is
      // actionable rather than a guess.
      assert.match(String((failure as LocalError).details?.remoteSessionId), /^session-forked-1$/)
      assert.equal(f.calls.forks.length, 1, 'the host did fork')
    } finally {
      await f.teardown()
    }
  })

  it('cuts at the last visible remote event when the boundary is local-only', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      // A local-only event is a point the remote log does not have: the anchor the
      // mirror writes in place of the remote's `request/header`, or a title this
      // side pinned. The fork must include everything the user could see up to it,
      // so it cuts at the last remote event below — never at a number from the
      // other numbering space.
      const local = f.localSession()
      const localOnly = local.append('todo/write', { todos: [] })
      await f.services.sessionController.fork({ sessionId: f.localSessionId, atSeq: localOnly })
      assert.equal(f.calls.forks[0]?.atSeq, 4, 'the seeded turn end is the last remote event shown')
    } finally {
      await f.teardown()
    }
  })

  it('refuses a fork point before every remote event instead of guessing', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      // DSH's own seq type forbids a negative boundary, so no UI can send this; the
      // case stands for "the projection holds no remote event at or before the
      // request", which is unrepresentable on the host. Forwarding the number
      // anyway would cut somewhere unrelated.
      await assert.rejects(
        async () => await f.services.sessionController.fork({ sessionId: f.localSessionId, atSeq: -1 }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError, `expected LocalError, got ${String(error)}`)
          assert.equal(error.code, 'mirror/unsupported')
          assert.deepEqual(error.ui, { key: 'error.mirrorUnsupported' })
          return true
        },
      )
      assert.deepEqual(f.calls.forks, [], 'nothing is asked of the host')
    } finally {
      await f.teardown()
    }
  })

  for (const [code, message] of [
    ['session/migration-required', 'Open the source Session to complete migration before forking'],
    ['session/fork-unavailable', 'session "session-parent" has no completed turn to fork from'],
  ] as const) {
    it(`carries the host's ${code} code to the browser`, async () => {
      const f = await mirroredNamespaceFixture()
      try {
        f.setForkFailure({ code, message })
        let failure: unknown
        try {
          await f.services.sessionController.fork({ sessionId: f.localSessionId })
          assert.fail('a refused fork must not answer an id')
        } catch (error: unknown) {
          failure = error
        }
        const refusal = failure as {
          name?: unknown
          code?: unknown
          details?: unknown
          isDSHRemoteError?: unknown
          message?: unknown
        }
        // The Gateway keeps a code only for this structural shape; the sidebar
        // branches on `migration-required` to offer "open the source Session", so
        // a `LocalError` here would turn that action into silence.
        assert.equal(refusal.name, 'RemoteError')
        assert.equal(refusal.isDSHRemoteError, true)
        assert.equal(refusal.code, code)
        assert.deepEqual(refusal.details, { sessionId: 'session-parent' })
        assert.equal(refusal.message, message, 'the host sentence travels verbatim')
        assert.deepEqual(f.services.sessionController.calls, [], 'the replay was not cut either')
      } finally {
        await f.teardown()
      }
    })
  }

  it('forks a Session that is not mirrored', async () => {
    const f = await mirroredNamespaceFixture()
    try {
      const created = await f.services.sessionController.fork({ sessionId: 'session-native' }) as
        { sessionId: string }
      assert.equal(created.sessionId, 'session-native-fork')
      assert.deepEqual(f.services.sessionController.calls, ['fork'])
      assert.deepEqual(f.calls.forks, [], 'a local Session never reaches the host')
    } finally {
      await f.teardown()
    }
  })
})
