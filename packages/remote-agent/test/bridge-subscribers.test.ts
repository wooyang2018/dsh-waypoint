/**
 * Both bridges must decline a request when nothing local is listening.
 *
 * This is the rule that took a bug to learn. A waterfall listener that is
 * `prepend`ed sees every request first; returning without settling it is not a
 * "no", it is a claim that never resolves. The remote turn then waits behind a
 * question no human can be shown, because the chain's own answerer — the remote
 * browser carrier — never gets to run. With `approvalTimeoutMs` defaulting to 0
 * (DSH itself has no timer), nothing ever released it.
 *
 * `QuestionBridge` had the gate from the start. The approval side did not, so a
 * mirrored Session whose local plugin had disconnected hung on the first tool call
 * that needed approval. Both are asserted here together, because the pair is the
 * invariant: one of them acquiring the gate without the other is exactly how this
 * happened.
 *
 * The second half of each suite is the other direction. A gate that always
 * delegates would also never hang — and would silently break every approval card,
 * which is the quieter of the two failures.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { QuestionBridge } from '../src/questions.ts'
import { RemoteAgentService } from '../src/service.ts'

/** Directories created by the real-service cases, removed once the file finishes. */
const tempDirectories: string[] = []
after(async () => {
  for (const directory of tempDirectories) await rm(directory, { recursive: true, force: true })
})

describe('question bridge subscriber gate', () => {
  it('delegates to next() when no stream is attached', async () => {
    const bridge = new QuestionBridge(0)
    let delegated = 0
    const answer = await bridge.ask(
      { questions: [{ id: 'q1', question: 'Which?', header: 'H', options: [{ label: 'a' }] }] },
      async () => {
        delegated += 1
        return { answers: [{ id: 'q1', selected: [] }] }
      },
    )
    assert.equal(delegated, 1, 'with no subscriber the chain must answer')
    assert.deepEqual(answer, { answers: [{ id: 'q1', selected: [] }] })
    assert.deepEqual(bridge.requests(), [], 'nothing may be parked locally')
  })

  it('claims the request once a stream is attached', async () => {
    const bridge = new QuestionBridge(0)
    const detach = bridge.attachStream()
    let delegated = 0
    const pending = bridge.ask(
      { questions: [{ id: 'q1', question: 'Which?', header: 'H', options: [{ label: 'a' }] }] },
      async () => {
        delegated += 1
        return { answers: [] }
      },
    )
    // The request is parked, not delegated: answering it locally is what the
    // attached stream exists for.
    assert.equal(bridge.requests().length, 1)
    const [request] = bridge.requests()
    // The batch has to name every question exactly once, which `assertCompleteBatch`
    // enforces; anything else reads as "answered by omission" to the model.
    bridge.answer(request!.id, { kind: 'answer', answers: [{ id: 'q1', selected: ['a'] }] })
    await pending
    assert.equal(delegated, 1, 'an attached bridge also hands the question to the chain, never instead of it')
    detach()
  })

  it('returns to delegating after the last stream detaches', async () => {
    // The awkward case: a stream closes while a turn is still running. The next
    // request must go back to the chain rather than park forever.
    const bridge = new QuestionBridge(0)
    const detach = bridge.attachStream()
    assert.equal(bridge.hasSubscriber(), true)
    detach()
    assert.equal(bridge.hasSubscriber(), false)
    let delegated = 0
    await bridge.ask(
      { questions: [{ id: 'q2', question: 'Which?', header: 'H', options: [{ label: 'a' }] }] },
      async () => {
        delegated += 1
        return { answers: [] }
      },
    )
    assert.equal(delegated, 1)
  })

  it('counts two streams once each and tolerates a double detach', () => {
    // A socket can emit `close` twice. A count that decremented per call would
    // go negative and start delegating while a stream is still open.
    const bridge = new QuestionBridge(0)
    const first = bridge.attachStream()
    const second = bridge.attachStream()
    assert.equal(bridge.hasSubscriber(), true)
    first()
    first()
    assert.equal(bridge.hasSubscriber(), true, 'the second stream is still attached')
    second()
    assert.equal(bridge.hasSubscriber(), false)
  })
})

/**
 * The approval side of the same rule, against a real service.
 *
 * `ApprovalBridge.ask` is reached through the registered waterfall and the
 * service has a private constructor, so the only
 * honest way to reach it is through the waterfall it registers — which is also the
 * path production takes. `ctx.on` captures the handler instead of dispatching, so
 * the test calls exactly what the chain would.
 */
describe('approval bridge subscriber gate', () => {
  /** Build a service whose approval handler is captured rather than dispatched. */
  async function approvalHandler(): Promise<{
    invoke: (request: unknown, next: () => Promise<string>) => Promise<string>
    service: RemoteAgentService
  }> {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-approval-'))
    tempDirectories.push(dir)
    /** @type {((request: unknown, next: () => Promise<string>) => Promise<string>) | undefined} */
    let captured
    const ctx = {
      logger: { info() {}, warn() {}, debug() {} },
      effect(fn: () => unknown) {
        const dispose = fn()
        return () => { if (typeof dispose === 'function') (dispose as () => void)() }
      },
      on(event: string, handler: never) {
        if (event === 'approval/request') captured = handler
        return () => {}
      },
      off() {},
      get() { return undefined },
      // `create` refuses to finish without a bound listener; these cases open no
      // socket, so the port and origin are constants rather than a real server.
      webServer: { register: () => () => {}, port: 12_345, getOrigin: () => 'http://127.0.0.1:12345' },
    }
    const stateFile = join(dir, 'agent.json')
    const service = await RemoteAgentService.create(ctx as never, {
      stateFile,
      token: 'approval-test-token',
    })
    assert.ok(captured !== undefined, 'the bridge must register an approval/request listener')
    return { invoke: captured, service }
  }

  it('hands the request to the chain when no stream is attached', async () => {
    const { invoke } = await approvalHandler()
    let delegated = 0
    const outcome = await invoke({ agent: { id: 'a1' }, toolName: 'write' }, async () => {
      delegated += 1
      return 'unavailable'
    })
    // The bug this pins: without the gate the promise never settles, the chain's
    // own answerer never runs, and the remote turn waits forever.
    assert.equal(delegated, 1, 'the chain must be asked when nothing local is listening')
    assert.equal(outcome, 'unavailable')
  })

  it('claims the request once a stream is attached', async () => {
    const { invoke, service } = await approvalHandler()
    const detach = service.attachApprovalStream()
    let delegated = 0
    const pending = invoke({ agent: { id: 'a1' }, toolName: 'write' }, async () => {
      delegated += 1
      return 'unavailable'
    })
    const [request] = service.approvalRequests()
    assert.ok(request !== undefined, 'an attached bridge must park the request')
    service.answerApproval(request.id, 'allowed-once')
    assert.equal(await pending, 'allowed-once')
    assert.equal(delegated, 1, 'an attached bridge also hands the approval to the chain, never instead of it')
    detach()
    assert.equal(service.hasApprovalSubscriber(), false)
  })
})
