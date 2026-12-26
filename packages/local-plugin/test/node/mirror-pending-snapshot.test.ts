import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RemoteSessionPending } from '@dsh-waypoint/protocol'

import { MAX_CONCURRENT_POLLS_PER_HOST } from '../../src/mirror/poll-gate.ts'
import { DEFAULT_CAPABILITIES, harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

const queued = (id: string, text: string) => ({
  id,
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text }],
})

const pendingWith = (...items: ReturnType<typeof queued>[]): RemoteSessionPending => ({
  queue: { 'next-turn': items, 'next-step': [] },
  plan: { active: false },
})

function ids(pending: RemoteSessionPending | undefined): unknown[] {
  return pending?.queue['next-turn'].map(item => (item as { id?: unknown }).id) ?? []
}

function textOf(pending: RemoteSessionPending | undefined): string | undefined {
  const message = pending?.queue['next-turn'][0] as { content?: Array<{ text?: string }> } | undefined
  return message?.content?.[0]?.text
}

async function mounted(live = false) {
  const test = harness()
  test.setRemote([{ ...parent, live }])
  test.setSnapshot(parent.sessionId, { ...parentSnapshot([]), live })
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined)
  const runtime = test.service.runtimeForLocalSession(record.localSessionId)
  assert.ok(runtime !== undefined)
  // Let the mount's own best-effort pending refresh finish before a case counts calls.
  await new Promise(resolve => setTimeout(resolve, 20))
  return {
    test,
    remoteSessionId: parent.sessionId,
    localSessionId: record.localSessionId,
    runtime,
  }
}

describe('pending input merged into the poll snapshot', () => {
  it('reads pending in the same snapshot request on a capable host', async () => {
    const view = await mounted()
    try {
      const item = queued('merged-1', 'from the snapshot')
      view.test.setPending(view.remoteSessionId, pendingWith(item))
      const originalSnapshot = view.test.hosts.snapshot.bind(view.test.hosts)
      let snapshotCalls = 0
      let includePending: boolean | undefined
      view.test.hosts.snapshot = async (...args: Parameters<typeof originalSnapshot>) => {
        snapshotCalls += 1
        includePending = args[4]
        return originalSnapshot(...args)
      }
      let pendingCalls = 0
      const originalPending = view.test.hosts.pendingState.bind(view.test.hosts)
      view.test.hosts.pendingState = async (...args: Parameters<typeof originalPending>) => {
        pendingCalls += 1
        return originalPending(...args)
      }

      await view.test.poll(view.remoteSessionId)

      assert.equal(snapshotCalls, 1, 'one poll reads one snapshot')
      assert.equal(includePending, true, 'the poll asks the capable agent for pending input')
      assert.equal(pendingCalls, 0, 'no separate pending request is made')
      assert.deepEqual(ids(view.runtime.pending), ['merged-1'])
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })

  it('falls back to one sequential pending read inside the same lane for an old agent', async () => {
    const view = await mounted()
    try {
      view.test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'session.snapshot-pending'))
      view.test.setPending(view.remoteSessionId, pendingWith(queued('legacy-1', 'read separately')))
      const originalSnapshot = view.test.hosts.snapshot.bind(view.test.hosts)
      const originalPending = view.test.hosts.pendingState.bind(view.test.hosts)
      const order: string[] = []
      let includePending: boolean | undefined
      view.test.hosts.snapshot = async (...args: Parameters<typeof originalSnapshot>) => {
        order.push('snapshot:start')
        includePending = args[4]
        const result = await originalSnapshot(...args)
        order.push('snapshot:end')
        return result
      }
      view.test.hosts.pendingState = async (...args: Parameters<typeof originalPending>) => {
        order.push('pending')
        return originalPending(...args)
      }

      await view.test.poll(view.remoteSessionId)

      assert.equal(includePending, false)
      assert.deepEqual(order, ['snapshot:start', 'snapshot:end', 'pending'])
      assert.deepEqual(ids(view.runtime.pending), ['legacy-1'])
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })

  it('keeps the last answer when a capable snapshot omits pending', async () => {
    const view = await mounted()
    try {
      view.test.setPending(view.remoteSessionId, pendingWith(queued('first', 'first')))
      await view.test.poll(view.remoteSessionId)
      assert.deepEqual(ids(view.runtime.pending), ['first'])

      view.test.setPending(view.remoteSessionId, pendingWith(queued('second', 'second')))
      const originalSnapshot = view.test.hosts.snapshot.bind(view.test.hosts)
      view.test.hosts.snapshot = async (...args: Parameters<typeof originalSnapshot>) => {
        const result = await originalSnapshot(...args)
        const { pending: _omitted, ...withoutPending } = result
        return withoutPending
      }

      await view.test.poll(view.remoteSessionId)

      assert.deepEqual(ids(view.runtime.pending), ['first'], 'omission is not an empty queue')
      assert.equal(view.runtime.lastError, null)
      assert.equal(view.runtime.pollFailures, 0)
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })

  it('keeps the last answer when the legacy pending read throws', async () => {
    const view = await mounted()
    try {
      view.test.setPending(view.remoteSessionId, pendingWith(queued('first', 'first')))
      await view.test.poll(view.remoteSessionId)
      view.test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'session.snapshot-pending'))
      view.test.hosts.pendingState = async () => { throw new Error('pending read is down') }
      view.test.setPending(view.remoteSessionId, pendingWith(queued('second', 'second')))

      await view.test.poll(view.remoteSessionId)

      assert.deepEqual(ids(view.runtime.pending), ['first'])
      assert.equal(view.runtime.lastError, null)
      assert.equal(view.runtime.pollFailures, 0)
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })

  it('does not let an older poll overwrite a newer mutation refresh', async () => {
    const view = await mounted(true)
    let releaseSnapshot: (() => void) | undefined
    const snapshotEntered = new Promise<void>(resolve => { releaseSnapshot = resolve })
    let allowSnapshot: (() => void) | undefined
    const holdSnapshot = new Promise<void>(resolve => { allowSnapshot = resolve })
    try {
      view.test.setPending(view.remoteSessionId, pendingWith(queued('item-1', 'stale')))
      await view.test.poll(view.remoteSessionId)
      assert.equal(textOf(view.runtime.pending), 'stale')

      const originalSnapshot = view.test.hosts.snapshot.bind(view.test.hosts)
      let held = false
      view.test.hosts.snapshot = async (...args: Parameters<typeof originalSnapshot>) => {
        const result = await originalSnapshot(...args)
        if (!held) {
          held = true
          releaseSnapshot?.()
          await holdSnapshot
        }
        return result
      }

      const olderPoll = view.test.service.advance(view.remoteSessionId)
      await snapshotEntered
      await view.test.service.applyMirrorQueueMutation(view.runtime, {
        sessionId: view.localSessionId,
        itemId: 'item-1',
        action: { kind: 'edit', content: [{ type: 'text', text: 'fresh' }] },
      })
      assert.equal(textOf(view.runtime.pending), 'fresh')

      allowSnapshot?.()
      await olderPoll
      assert.equal(textOf(view.runtime.pending), 'fresh', 'the older poll response is discarded')
    } finally {
      allowSnapshot?.()
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })

  it('does not trigger a second pending read for turn end replayed from a snapshot', async () => {
    const view = await mounted(true)
    try {
      view.test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'session.snapshot-pending'))
      view.test.setPending(view.remoteSessionId, pendingWith(queued('after-turn', 'waiting')))
      const base = parentSnapshot([])
      view.test.setSnapshot(view.remoteSessionId, {
        ...base,
        cursor: 6,
        events: [
          ...base.events,
          { seq: 4, time: base.events[0]!.time, type: 'turn/start', data: { turn: 2 } },
          { seq: 5, time: base.events[0]!.time, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
        ],
      })
      let pendingCalls = 0
      const originalPending = view.test.hosts.pendingState.bind(view.test.hosts)
      view.test.hosts.pendingState = async (...args: Parameters<typeof originalPending>) => {
        pendingCalls += 1
        return originalPending(...args)
      }

      await view.test.poll(view.remoteSessionId)

      assert.equal(pendingCalls, 1, 'the poll fallback read is the only pending request')
      assert.deepEqual(ids(view.runtime.pending), ['after-turn'])
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })

  it('refreshes pending immediately when a live turn ends', async () => {
    const view = await mounted(true)
    try {
      view.test.setPending(view.remoteSessionId, pendingWith(queued('after-live', 'live end')))
      let pendingCalls = 0
      const originalPending = view.test.hosts.pendingState.bind(view.test.hosts)
      view.test.hosts.pendingState = async (...args: Parameters<typeof originalPending>) => {
        pendingCalls += 1
        return originalPending(...args)
      }

      view.test.pushEvent(view.remoteSessionId, { seq: 4, type: 'turn/end', data: { turn: 2 } })
      await new Promise(resolve => setTimeout(resolve, 30))

      assert.ok(pendingCalls >= 1, 'a live turn end triggers its own pending refresh')
      assert.deepEqual(ids(view.runtime.pending), ['after-live'])
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })
})

describe('pending host lookup and explicit refresh scheduling', () => {
  it('looks the host up by id without scanning list()', async () => {
    const view = await mounted()
    try {
      view.test.setPending(view.remoteSessionId, pendingWith(queued('lookup-1', 'found by id')))
      const originalList = view.test.hosts.list.bind(view.test.hosts)
      view.test.hosts.list = () => { throw new Error('pending lookup must not scan list()') }
      try {
        const pending = await view.test.service.forwardPending(view.localSessionId)
        assert.deepEqual(ids(pending), ['lookup-1'])
        assert.equal(view.test.hosts.hostView('missing-host'), undefined)
      } finally {
        view.test.hosts.list = originalList
      }
    } finally {
      await view.test.service.dispose()
      await view.test.ctx.fiber.dispose()
    }
  })

  it('gates explicit pending refreshes behind the same per-host lanes', async () => {
    const test = harness()
    const summaries = [0, 1, 2].map(index => ({
      ...parent,
      sessionId: `session-gate-${String(index)}`,
      live: false,
    }))
    test.setRemote(summaries)
    for (const summary of summaries) {
      test.setSnapshot(summary.sessionId, { ...parentSnapshot([]), live: false })
    }
    await test.service.start()
    try {
      await new Promise(resolve => setTimeout(resolve, 20))
      const records = Object.values((await test.state()).sessions)
        .filter(record => record.remoteSessionId.startsWith('session-gate-'))
      assert.equal(records.length, 3)
      for (const [index, record] of records.entries()) {
        test.setPending(record.remoteSessionId, pendingWith(queued(`gate-${String(index)}`, `item ${String(index)}`)))
      }

      const originalPending = test.hosts.pendingState.bind(test.hosts)
      const releases: Array<() => void> = []
      let active = 0
      let maxActive = 0
      test.hosts.pendingState = async (...args: Parameters<typeof originalPending>) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise<void>(resolve => { releases.push(resolve) })
        active -= 1
        return originalPending(...args)
      }

      const runs = records.map(record => test.service.forwardPending(record.localSessionId))
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(releases.length, MAX_CONCURRENT_POLLS_PER_HOST, 'the host limit admits only two')
      releases.shift()?.()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(releases.length, MAX_CONCURRENT_POLLS_PER_HOST, 'the third starts after a lane frees')
      while (releases.length > 0) {
        releases.shift()?.()
        await new Promise(resolve => setImmediate(resolve))
      }
      const results = await Promise.all(runs)
      for (const pending of results) assert.ok(pending !== undefined)
      assert.ok(maxActive <= MAX_CONCURRENT_POLLS_PER_HOST)

      active = 0
      maxActive = 0
      releases.length = 0
      const runtimes = records.map(record => test.service.runtimeForLocalSession(record.localSessionId)!)
      const mutations = records.map((record, index) => test.service.applyMirrorQueueMutation(runtimes[index]!, {
        sessionId: record.localSessionId,
        itemId: `gate-${String(index)}`,
        action: { kind: 'edit', content: [{ type: 'text', text: 'edited' }] },
      }))
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(releases.length, MAX_CONCURRENT_POLLS_PER_HOST, 'mutation refreshes share the same host limit')
      releases.shift()?.()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(releases.length, MAX_CONCURRENT_POLLS_PER_HOST)
      while (releases.length > 0) {
        releases.shift()?.()
        await new Promise(resolve => setImmediate(resolve))
      }
      const receipts = await Promise.all(mutations)
      for (const receipt of receipts) assert.deepEqual(receipt, { accepted: true })
      assert.ok(maxActive <= MAX_CONCURRENT_POLLS_PER_HOST)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
