/**
 * A dispatch that rejects must reach the log, never the process.
 *
 * Both bridges hand each stream frame to `handle()` with `void`, because the
 * `for await` loop must not wait for a card the user may take minutes to answer.
 * That is fine while `#dispatch` cannot reject, and both bridges end it with a
 * `try`/`catch` around the waterfall and a `.catch` on the answer — but the first
 * half of `#dispatch` (the runtime lookup, the record lookup, a new service call)
 * is unguarded, and a rejection from there has no owner: Node treats an unhandled
 * rejection as fatal, so a single bug in that half takes the whole Host down
 * instead of logging one line.
 *
 * These cases make the unguarded half throw and assert the two observations that
 * matter: `ctx.logger.warn` carries the host and the request id, and no
 * `unhandledRejection` was emitted. The listener is installed only around the
 * case, so it observes this file's process and nothing else.
 *
 * @module test/bridge-rejections
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { RemoteApprovalFrame, RemoteQuestionFrame } from '@dsh-waypoint/protocol'

import { ApprovalBridge } from '../../src/mirror/approval-bridge.ts'
import { QuestionBridge } from '../../src/mirror/question-bridge.ts'
import type { HostView } from '../../src/hosts/types.ts'
import type { RemoteHostsService } from '../../src/service.ts'

/** A host as far as a bridge looks at it: an id and nothing else. */
const host = { id: 'host-a' } as unknown as HostView

/** The failure a runtime lookup can raise — a `Map`-shaped bug or a service call. */
const exploding = (): never => {
  throw new Error('the runtime lookup exploded')
}

/** Let the stream's `for await` body run, reject, and reach its `.catch`. */
const settle = async (): Promise<void> => {
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setTimeout(resolve, 10))
}

/**
 * One logger call, formatted the way the Host's logger prints it.
 *
 * The `%s` placeholders are load-bearing: they are how the other log lines in
 * these modules carry a host id and a request id without building a string.
 * @param args - what the bridge passed to `warn`, format first.
 * @returns the line with each `%s` substituted in order.
 */
function format(args: readonly unknown[]): string {
  let next = 1
  return String(args[0]).replace(/%s/g, () => String(args[next++]))
}

/** Every warning this fixture logged, formatted into one line each. */
function loggingContext(): { readonly ctx: Context; readonly warnings: string[] } {
  const ctx = new Context()
  ctx.provide('typertGateway', { hasLiveClient: () => true })
  const warnings: string[] = []
  ctx.logger.warn = (...args: unknown[]) => { warnings.push(format(args)) }
  return { ctx, warnings }
}

/**
 * Observe the rejections Node would otherwise act on.
 *
 * A listener is also what keeps a failing case from killing the runner: without
 * one, `unhandledRejection` throws and the test process ends before the assertion.
 * @returns the reasons seen so far, and a disposer for the listener.
 */
function watchUnhandledRejections(): { readonly seen: unknown[]; readonly stop: () => void } {
  const seen: unknown[] = []
  const listener = (reason: unknown): void => { seen.push(reason) }
  process.on('unhandledRejection', listener)
  return { seen, stop: () => { process.off('unhandledRejection', listener) } }
}

describe('a bridge dispatch that rejects', () => {
  it('logs an approval dispatch failure instead of rejecting the process', async () => {
    const { ctx, warnings } = loggingContext()
    const hosts = {
      supportsAgent: () => true,
      followApprovals: async function* (): AsyncGenerator<RemoteApprovalFrame> {
        yield {
          type: 'request',
          request: { id: 'approval-1', sessionId: 'remote-session', toolName: 'bash' },
        }
      },
      answerApproval: (): never => {
        throw new Error('an unresolvable request must not be answered')
      },
    } as unknown as RemoteHostsService
    const bridge = new ApprovalBridge({
      ctx,
      hosts,
      runtimeFor: exploding,
      recordFor: () => undefined,
      workspaceRemovedForAnchor: () => false,
      isSessionVisible: () => true,
    })
    const unhandled = watchUnhandledRejections()
    try {
      // The real call point: one request frame from a host's approval stream.
      bridge.ensureStream(host)
      await settle()
      assert.deepEqual(unhandled.seen, [], 'the rejection reached the process')
      assert.equal(warnings.length, 1, 'exactly one line, once')
      assert.match(warnings[0]!, /approval dispatch failed for host-a\/approval-1/)
      assert.match(warnings[0]!, /the runtime lookup exploded/)
    } finally {
      unhandled.stop()
      bridge.dispose()
    }
  })

  it('logs a question dispatch failure instead of rejecting the process', async () => {
    const { ctx, warnings } = loggingContext()
    const hosts = {
      supportsAgent: () => true,
      followQuestions: async function* (): AsyncGenerator<RemoteQuestionFrame> {
        yield {
          type: 'request',
          request: {
            id: 'question-1',
            sessionId: 'remote-session',
            questions: [{ id: 'q1', question: 'Which mode?' }],
          },
        }
      },
      answerQuestion: (): never => {
        throw new Error('an unresolvable question must not be answered')
      },
    } as unknown as RemoteHostsService
    const bridge = new QuestionBridge({
      ctx,
      hosts,
      runtimeFor: exploding,
      recordFor: () => undefined,
      workspaceRemovedForAnchor: () => false,
      isSessionVisible: () => true,
    })
    const unhandled = watchUnhandledRejections()
    try {
      bridge.ensureStream(host)
      await settle()
      assert.deepEqual(unhandled.seen, [], 'the rejection reached the process')
      assert.equal(warnings.length, 1, 'exactly one line, once')
      assert.match(warnings[0]!, /question dispatch failed for host-a\/question-1/)
      assert.match(warnings[0]!, /the runtime lookup exploded/)
    } finally {
      unhandled.stop()
      bridge.dispose()
    }
  })
})
