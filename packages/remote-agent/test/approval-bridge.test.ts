/**
 * The approval bridge's own state machine, without a Cordis Host.
 *
 * Its pending records, subscriber gate, timers and abort listener are what make
 * an approval reach a local card and stop reaching it when that card is gone.
 * These cases drive `ApprovalBridge` directly so those rules do not need the
 * service's session, workspace or terminal composition to be exercised.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'

import { ApprovalBridge } from '../src/approvals.ts'

function approvalRequest(
  overrides: Partial<{ callId: string; reason: string; displayReason: string; signal: AbortSignal }> = {},
): ApprovalRequestEvent {
  return {
    agent: { id: 'session-1' },
    toolName: 'write',
    ...overrides,
  } as unknown as ApprovalRequestEvent
}

describe('approval bridge', () => {
  it('delegates to next when no local stream is attached', async () => {
    const bridge = new ApprovalBridge(0)
    let delegated = 0
    const outcome = await bridge.ask(approvalRequest(), async () => {
      delegated += 1
      return 'allowed-once'
    })
    assert.equal(outcome, 'allowed-once')
    assert.equal(delegated, 1)
    assert.deepEqual(bridge.requests(), [])
  })

  it('claims a request, exposes its wire shape and accepts the answer', async () => {
    const bridge = new ApprovalBridge(0)
    const detach = bridge.attachStream()
    let delegated = 0
    const pending = bridge.ask(
      approvalRequest({ callId: 'call-1', reason: 'write file', displayReason: 'Write file' }),
      async () => {
        delegated += 1
        return 'unavailable'
      },
    )
    const [request] = bridge.requests()
    assert.ok(request !== undefined)
    assert.equal(request.id.length > 0, true)
    assert.equal(request.sessionId, 'session-1')
    assert.equal(request.callId, 'call-1')
    assert.equal(request.reason, 'write file')
    assert.equal(request.displayReason, 'Write file')
    assert.deepEqual(bridge.answer(request.id, 'allowed-once'), { accepted: true })
    assert.equal(await pending, 'allowed-once')
    assert.equal(delegated, 1, 'both UIs are offered the request; the local answer won the race')
    assert.deepEqual(bridge.requests(), [])
    detach()
  })

  it('refuses an unknown or already settled id', async () => {
    const bridge = new ApprovalBridge(0)
    const detach = bridge.attachStream()
    assert.throws(
      () => bridge.answer('missing', 'allowed-once'),
      (error: unknown) => (error as { code?: string }).code === 'request/invalid',
    )
    const pending = bridge.ask(approvalRequest(), async () => 'unavailable')
    const [request] = bridge.requests()
    assert.ok(request !== undefined)
    bridge.answer(request.id, 'allowed-once')
    assert.throws(
      () => bridge.answer(request.id, 'cancelled'),
      (error: unknown) => (error as { code?: string }).code === 'request/invalid',
    )
    assert.equal(await pending, 'allowed-once')
    detach()
  })

  it('notifies listeners and clears a request answered synchronously from the notification', async () => {
    const bridge = new ApprovalBridge(10_000)
    const detach = bridge.attachStream()
    bridge.onRequest(request => {
      assert.deepEqual(bridge.answer(request.id, 'allowed-once'), { accepted: true })
    })
    const outcome = await bridge.ask(approvalRequest(), async () => 'unavailable')
    assert.equal(outcome, 'allowed-once')
    assert.deepEqual(bridge.requests(), [], 'a synchronous answer leaves no pending record')
    detach()
  })

  it('answers unavailable when a configured timeout expires', async () => {
    const bridge = new ApprovalBridge(5)
    const detach = bridge.attachStream()
    const outcome = await bridge.ask(approvalRequest(), async () => 'unavailable')
    assert.equal(outcome, 'unavailable')
    assert.deepEqual(bridge.requests(), [])
    detach()
  })

  it('answers cancelled for a pre-aborted and a running request', async () => {
    const bridge = new ApprovalBridge(0)
    const detach = bridge.attachStream()
    const pre = new AbortController()
    pre.abort()
    assert.equal(await bridge.ask(approvalRequest({ signal: pre.signal }), async () => 'unavailable'), 'cancelled')
    assert.deepEqual(bridge.requests(), [])

    const running = new AbortController()
    const pending = bridge.ask(approvalRequest({ signal: running.signal }), async () => 'unavailable')
    assert.equal(bridge.requests().length, 1)
    running.abort()
    assert.equal(await pending, 'cancelled')
    assert.deepEqual(bridge.requests(), [], 'abort removes the pending record')
    detach()
  })

  it('counts streams individually and tolerates a double detach', () => {
    const bridge = new ApprovalBridge(0)
    const first = bridge.attachStream()
    const second = bridge.attachStream()
    first()
    first()
    assert.equal(bridge.hasSubscriber(), true)
    second()
    assert.equal(bridge.hasSubscriber(), false)
  })

  it('offers the request to the remote half too and accepts the local answer when it wins', async () => {
    const bridge = new ApprovalBridge(0)
    const detach = bridge.attachStream()
    let delegated = 0
    const pending = bridge.ask(approvalRequest(), async () => {
      delegated += 1
      return 'unavailable'
    })
    const [request] = bridge.requests()
    assert.ok(request !== undefined)
    bridge.answer(request.id, 'allowed-once')
    assert.equal(await pending, 'allowed-once')
    assert.equal(delegated, 1, 'the remote UI is never excluded from a claimed decision')
    detach()
  })

  it('withdraws the remote card when the local card answers first', async () => {
    const bridge = new ApprovalBridge(0)
    const detach = bridge.attachStream()
    const request = approvalRequest()
    let observedSignal: AbortSignal | undefined
    let withdrawn = false
    const pending = bridge.ask(request as never, async () => {
      observedSignal = request.signal
      return new Promise<'unavailable'>(resolve => {
        request.signal?.addEventListener('abort', () => {
          withdrawn = true
          resolve('unavailable')
        }, { once: true })
      })
    })
    assert.ok(observedSignal !== undefined, 'the continuation receives the replacement signal')
    const [pendingRequest] = bridge.requests()
    assert.ok(pendingRequest !== undefined)
    bridge.answer(pendingRequest.id, 'allowed-once')
    assert.equal(await pending, 'allowed-once')
    assert.equal(withdrawn, true)
    assert.equal(observedSignal.aborted, true)
    assert.deepEqual(bridge.requests(), [], 'the local record retires when it wins')
    detach()
  })

  it('uses the remote answer when the browser answers first and retires the local record', async () => {
    const bridge = new ApprovalBridge(0)
    const detach = bridge.attachStream()
    const request = approvalRequest()
    let resolveRemote: ((outcome: 'allowed-once') => void) | undefined
    const pending = bridge.ask(request as never, () => new Promise<'allowed-once'>(resolve => {
      resolveRemote = resolve
    }))
    assert.equal(bridge.requests().length, 1)
    resolveRemote?.('allowed-once')
    assert.equal(await pending, 'allowed-once')
    assert.deepEqual(bridge.requests(), [], 'a browser answer clears the local pending record')
    detach()
  })

  it('keeps waiting for the local card when the remote chain fails closed', async () => {
    const bridge = new ApprovalBridge(0)
    const detach = bridge.attachStream()
    const request = approvalRequest()
    const pending = bridge.ask(request as never, async () => 'unavailable')
    const [pendingRequest] = bridge.requests()
    assert.ok(pendingRequest !== undefined)
    bridge.answer(pendingRequest.id, 'allowed-once')
    assert.equal(await pending, 'allowed-once')
    detach()
  })

  it('keeps waiting for the local card when the remote chain rejects', async () => {
    const bridge = new ApprovalBridge(0)
    const detach = bridge.attachStream()
    const request = approvalRequest()
    const pending = bridge.ask(request as never, async () => {
      throw new Error('withdrawn')
    })
    const [pendingRequest] = bridge.requests()
    assert.ok(pendingRequest !== undefined)
    bridge.answer(pendingRequest.id, 'allowed-once')
    assert.equal(await pending, 'allowed-once')
    detach()
  })

})
