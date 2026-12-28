import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { harness, parent, child, grandchild, parentSnapshot, descriptorSnapshot, REMOTE_EVENT_TIME, type Summary } from '../support/mirror-fixture.ts'

async function mounted(children = false) {
  const test = harness()
  test.setRemote(children ? [parent, child] : [parent])
  test.setSnapshot(parent.sessionId, parentSnapshot(children ? [child.sessionId] : []))
  if (children) test.setSnapshot(child.sessionId, descriptorSnapshot())
  await test.service.start()
  const record = Object.values((await test.state()).sessions).find(record => record.remoteSessionId === parent.sessionId)!
  return { ...test, agent: test.liveAgents.get(record.localSessionId)!, record }
}

/**
 * Wait for asynchronous work a case asserts on.
 *
 * `agent.model.select` hands the forward to the service without awaiting it — DSH's
 * `AgentModel.select` is synchronous — so the observable appears some turns later.
 * Checking it each turn stops as soon as it holds and fails by name when it never
 * does, which a fixed sleep cannot do in both directions.
 * @param done - state to wait for.
 * @param reason - what the case waited for, named on failure.
 */
async function settle(done: () => boolean, reason: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    if (done()) return
    await new Promise(resolve => { setImmediate(resolve) })
  }
  assert.fail(`the forward never settled: ${reason}`)
}

function deferred() {  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('mirror Agent integration', () => {
  it('forwards model choices through the service rather than the local log', async () => {
    const test = await mounted()
    try {
      const choice = { provider: 'fixture', model: 'model', reasoningEffort: 'high' }
      test.agent.model.select(choice)
      choice.model = 'mutated-by-caller'
      // The pick is forwarded by the operation that owns model choices, so the
      // assertion has to wait for that round trip rather than for a local append.
      await settle(() => test.selections.length === 1, 'the first pick is forwarded')
      assert.deepEqual(test.service.forwardedSelection(test.record.localSessionId), {
        provider: 'fixture',
        model: 'model',
        reasoningEffort: 'high',
      }, 'the in-flight pick is what the picker shows until the host confirms')

      // The same choice again is not a second round trip.
      test.agent.model.select({ provider: 'fixture', model: 'model', reasoningEffort: 'high' })
      assert.equal(test.selections.length, 1, 'a repeated pick is already what the host was told')

      // A different effort is a different choice, so it is forwarded.
      test.agent.model.select({ provider: 'fixture', model: 'model' })
      await settle(() => test.selections.length === 2, 'a changed effort is forwarded')
      assert.equal(test.service.forwardedSelection(test.record.localSessionId)?.reasoningEffort, undefined)

      // A read is detached: mutating it must not reach the recorded choice.
      const read = test.service.forwardedSelection(test.record.localSessionId)
      assert.ok(read !== undefined)
      read.model = 'mutated-read'
      assert.equal(test.service.forwardedSelection(test.record.localSessionId)?.model, 'model')
      // The Agent façade itself never advertises a local route for a mirror.
      assert.equal(test.agent.model.current(), undefined)
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('forwards a pick the host has not recorded and prefers its record once the echo lands', async () => {
    const test = await mounted()
    try {
      const initial = test.service.forwardedSelection(test.record.localSessionId)
      assert.ok(initial !== undefined)
      // The snapshot carries no `request/header`, so the mirror's Agent options
      // hold this profile's fallback rather than a fact the host recorded. A
      // pick matching that guess still has to reach the host: the remote log
      // never named this model, and skipping it left the host on its own default.
      test.agent.model.select(initial)
      await settle(() => test.selections.length === 1, 'a pick the host has not recorded is forwarded')
      // Re-picking the same choice while it is in flight is not a second round trip.
      test.agent.model.select(initial)
      assert.equal(test.selections.length, 1, 'the in-flight pick collapses a repeated click')
      const recorded = { provider: 'remote-provider', model: 'remote-model' }
      test.ctx.provide('sessionProjections', { stateOf: () => ({ pending: null, lastUsed: recorded }) } as never)
      assert.deepEqual(test.service.forwardedSelection(test.record.localSessionId), initial,
        'the in-flight pick answers until the echo lands')
      // Once the host record names a choice, re-picking it is not a forward at all.
      test.agent.model.select(recorded)
      await settle(() => test.selections.length === 2, 'a choice the host is not on is forwarded')
      const afterEcho = test.service.forwardedSelection(test.record.localSessionId)
      assert.deepEqual(afterEcho, recorded)
      const read = afterEcho
      assert.ok(read !== undefined)
      read.model = 'mutated-read'
      assert.equal(recorded.model, 'remote-model')
      await test.ctx.serial('agent/created' as never, { agent: test.agent } as never)
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('owns a real Agent scope and waits for asynchronous scope teardown', async () => {
    const test = await mounted()
    const gate = deferred()
    let disposing = false
    let finished = false
    try {
      assert.equal(scopeOf(test.agent.ctx), test.agent)
      test.agent.ctx.effect(() => async () => { disposing = true; await gate.promise; finished = true })
      let disposed = false
      const job = test.service.dispose().then(() => { disposed = true })
      await new Promise(setImmediate)
      assert.equal(disposing, true)
      assert.equal(disposed, false)
      gate.resolve()
      await job
      assert.equal(finished, true)
      assert.equal(test.liveAgents.size, 0)
    } finally { gate.resolve(); await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('awaits child scope teardown before deleting a remote subagent shadow', async () => {
    const test = await mounted(true)
    const gate = deferred()
    const disposing = deferred()
    try {
      test.liveAgents.get(child.sessionId)!.ctx.effect(() => async () => { disposing.resolve(); await gate.promise })
      test.setRemote([parent])
      const job = test.service.sync()
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('child teardown did not start')), 2_000)
        void disposing.promise.then(() => { clearTimeout(timer); resolve() })
      })
      assert.equal(test.archived.includes(child.sessionId), false)
      gate.resolve()
      await job
      assert.equal(test.archived.includes(child.sessionId), false, 'a removed shadow is deleted, not locally archived')
      assert.equal(test.liveAgents.has(child.sessionId), false)
      assert.equal(test.service.mirrorRecords().some(record => record.remoteSessionId === child.sessionId), false)
    } finally { gate.resolve(); await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('replays a remote session/title instead of treating it as mirror noise', async () => {
    const test = await mounted()
    try {
      const seeded = parentSnapshot([])
      test.setSnapshot(parent.sessionId, {
        cursor: seeded.cursor + 1,
        live: true,
        truncated: false,
        events: [
          ...seeded.events,
          {
            seq: seeded.cursor,
            time: REMOTE_EVENT_TIME,
            type: 'session/title',
            data: { title: 'Renamed on the remote', messageSeqs: [], source: { kind: 'user' } },
          },
        ],
      })

      await test.poll(parent.sessionId)

      // A renamed mirror converges on the replayed event and has no local writer
      // of its own, so adding `session/title` to `isInjectedContext` would silently
      // undo every remote rename — the local title would revert, and the remote
      // Web UI would keep showing one this projection never updates.
      const local = test.sessions.get(test.record.localSessionId)
      assert.ok(local !== undefined)
      const titles = local.snapshotEvents().filter(event => event.type === 'session/title')
      assert.equal(titles.length, 1)
      assert.equal((titles[0]?.data as { title?: unknown }).title, 'Renamed on the remote')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('dispatches a question as soon as the mirror is mounted, without a visibility report', async () => {
    // A question card belongs to its Session: publishing it as soon as the mirror
    // exists is what makes the Session list report the question as "waiting
    // answer". Holding the request until a client reported that Session visible
    // hid the question from every UI — the remote's card had already been
    // bypassed — while the remote turn waited for an answer nobody could see.
    const test = await mounted()
    const answered: string[] = []
    const hosts = test.hosts as unknown as {
      answerQuestion: (id: string, outcome: unknown) => Promise<unknown>
    }
    const relay = hosts.answerQuestion.bind(hosts)
    hosts.answerQuestion = async (id, outcome) => {
      answered.push(id)
      return relay(id, outcome)
    }
    let opened = 0
    const off = test.ctx.on('user-questions/request' as never, ((request: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        opened += 1
        request.signal.addEventListener('abort', () => { reject(new Error('closed')) }, { once: true })
      })) as never, { global: true } as never)
    try {
      test.pushQuestionFrame({
        type: 'request',
        request: {
          id: 'q-open',
          sessionId: parent.sessionId,
          questions: [{ id: 'i1', question: 'Still there?' }],
        },
      })
      await new Promise(resolve => { setTimeout(resolve, 20) })
      assert.equal(opened, 1, 'the card opened although no client reported the Session visible')
      assert.deepEqual(answered, [], 'an open card reports nothing yet')

      // The remote's window closed: the card is closed and nothing is answered,
      // because the remote already knows why the question ended.
      test.pushQuestionFrame({ type: 'expired', id: 'q-open', reason: 'the window closed' })
      await new Promise(resolve => { setTimeout(resolve, 20) })
      assert.deepEqual(answered, [], 'an expired question is never reported as an answer')
    } finally {
      off()
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('mirror record lifetime', () => {
  it('keeps a live shadow\'s local id across syncs', async () => {
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    await test.service.start()
    await test.service.sync()
    try {
      const before = test.service.mirrorRecords()
      assert.equal(before.length, 1)
      await test.service.sync()
      const after = test.service.mirrorRecords()
      assert.equal(after.length, 1, 'a live shadow keeps its record across syncs')
      assert.equal(after[0]?.localSessionId, before[0]?.localSessionId)
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })
})
describe('mirror lookup', () => {
  it('resolves a mirrored Session and rejects an unknown one', async () => {
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    await test.service.start()
    await test.service.sync()
    try {
      const record = Object.values((await test.state()).sessions)[0]
      assert.ok(record !== undefined)

      const target = test.service.mirrorFor(record.localSessionId)
      assert.ok(target !== undefined, 'a registered Session must resolve')
      assert.equal(target.remoteSessionId, parent.sessionId)
      assert.equal(test.service.mirrorFor('session-not-a-mirror'), undefined)
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })
})


describe('mirror subagent sessions', () => {
  it('classifies by origin only and ignores a workspace attributed to a child', async () => {
    const test = harness()
    // Upstream bootstrap can leave a child in workspace.sessionIds. That must
    // not make it a top-level mirror, and its anchor still comes from the parent.
    test.setRemote([
      parent,
      { ...child, workspaceId: 'remote-workspace' },
      { ...grandchild, workspaceId: 'remote-workspace' },
    ])
    test.setSnapshot('session-parent', parentSnapshot(['child-1']))
    test.setSnapshot('child-1', descriptorSnapshot())
    test.setSnapshot('child-1-1', descriptorSnapshot())
    try {
      await test.service.sync()
      const records = Object.values((await test.state()).sessions)
      assert.equal(records.length, 3)
      const parentRecord = records.find(record => record.remoteSessionId === 'session-parent')
      const childRecord = records.find(record => record.remoteSessionId === 'child-1')
      const grandchildRecord = records.find(record => record.remoteSessionId === 'child-1-1')
      assert.ok(parentRecord !== undefined)
      assert.ok(childRecord !== undefined)
      assert.ok(grandchildRecord !== undefined)
      assert.equal(childRecord.parentSessionId, parentRecord.localSessionId)
      assert.equal(grandchildRecord.parentSessionId, childRecord.localSessionId)
      assert.equal(test.sessions.get('child-1')?.header.origin, 'subagent')
      assert.equal(test.sessions.get('child-1-1')?.header.parentSession, 'child-1')
      assert.equal(test.attached.includes('child-1'), false)
      assert.equal(test.attached.includes('child-1-1'), false)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('converges a deep chain in one pass regardless of summary order', async () => {
    const test = harness()
    const depth = 12
    const chain: Summary[] = []
    for (let index = 0; index < depth; index += 1) {
      chain.push({
        sessionId: `depth-${index}`,
        workspaceId: index === 0 ? 'remote-workspace' : null,
        cwd: '/srv/project',
        createdAt: `2026-10-25T10:00:${String(index).padStart(2, '0')}.000Z`,
        live: true,
        eventCount: 3,
        ...index === 0 ? {} : { origin: 'subagent' as const, parentSession: `depth-${index - 1}` },
      })
    }
    test.setRemote([...chain].reverse())
    test.setSnapshot('depth-0', parentSnapshot(['depth-1']))
    for (let index = 1; index < depth; index += 1) test.setSnapshot(`depth-${index}`, descriptorSnapshot())
    try {
      await test.service.sync()
      const records = Object.values((await test.state()).sessions)
      assert.equal(records.length, depth)
      for (let index = 1; index < depth; index += 1) {
        const parent = records.find(record => record.remoteSessionId === `depth-${index - 1}`)
        assert.ok(parent !== undefined)
        const local = test.sessions.get(`depth-${index}`)
        assert.equal(local?.header.origin, 'subagent')
        assert.equal(local?.header.parentSession, parent.localSessionId)
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('warns and leaves parent cycles and missing parents unmirrored without looping', async () => {
    const test = harness()
    test.setRemote([
      parent,
      { ...child, sessionId: 'cycle-a', parentSession: 'cycle-b' },
      { ...child, sessionId: 'cycle-b', parentSession: 'cycle-a' },
      { ...child, sessionId: 'orphan', parentSession: 'never-reported' },
    ])
    try {
      await test.service.sync()
      assert.equal(test.sessions.has('cycle-a'), false)
      assert.equal(test.sessions.has('cycle-b'), false)
      assert.equal(test.sessions.has('orphan'), false)
      assert.ok(test.warnings.some(line => line.includes('cycle-a') && line.includes('cycle')))
      assert.ok(test.warnings.some(line => line.includes('orphan') && line.includes('never-reported')))
      // A malformed origin:subagent without a parent is warned, not attached anywhere.
      test.setRemote([parent, { ...child, sessionId: 'no-parent', parentSession: undefined } as Summary])
      await test.service.sync()
      assert.equal(test.sessions.has('no-parent'), false)
      assert.ok(test.warnings.some(line => line.includes('no-parent') && line.includes('no parent Session')))
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('prunes a subagent whose parent record is gone even when the remote still lists it', async () => {
    const test = harness()
    test.setRemote([parent, child])
    test.setSnapshot('session-parent', parentSnapshot(['child-1']))
    test.setSnapshot('child-1', descriptorSnapshot())
    try {
      await test.service.sync()
      assert.ok(test.sessions.has('child-1'))
      // Remove only the parent from the remote catalog: the child is still listed
      // (and still names the parent), but nothing anchors it locally.
      test.setRemote([child])
      await test.service.sync()
      assert.equal(test.sessions.has('child-1'), false, 'orphaned child is pruned')
      assert.equal(test.sessions.has('session-parent'), false, 'parent shadow is pruned as no longer reported')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('mirrors remote subagent children under their local parent, including nested children', async () => {
    const test = harness()
    test.setRemote([parent, child, grandchild])
    test.setSnapshot('session-parent', parentSnapshot(['child-1']))
    test.setSnapshot('child-1', descriptorSnapshot())
    test.setSnapshot('child-1-1', descriptorSnapshot())

    try {
      await test.service.sync()
      const state = await test.state()
      const records = Object.values(state.sessions)
      const parentRecord = records.find(record => record.remoteSessionId === 'session-parent')
      const childRecord = records.find(record => record.remoteSessionId === 'child-1')
      const grandchildRecord = records.find(record => record.remoteSessionId === 'child-1-1')

      assert.ok(parentRecord !== undefined)
      assert.ok(childRecord !== undefined)
      assert.ok(grandchildRecord !== undefined)
      assert.equal(childRecord.parentSessionId, parentRecord.localSessionId)
      assert.equal(grandchildRecord.parentSessionId, childRecord.localSessionId)

      const mirroredChild = test.sessions.get('child-1')
      assert.ok(mirroredChild !== undefined)
      assert.equal(mirroredChild.header.origin, 'subagent')
      assert.equal(mirroredChild.header.parentSession, parentRecord.localSessionId)
      assert.equal(mirroredChild.header.cwd, parentRecord.anchor)
      assert.ok(mirroredChild.snapshotEvents().some(event => event.type === 'subagent/descriptor'))

      assert.ok(test.attached.includes(parentRecord.localSessionId), 'parent attaches to the workspace row')
      assert.equal(test.attached.includes('child-1'), false, 'child is not a workspace row')

      const created = test.sessions.size
      await test.service.sync()
      assert.equal(test.sessions.size, created, 'second sync reuses every mirror session')
      assert.equal(Object.keys((await test.state()).sessions).length, records.length)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('prunes only children the remote no longer reports', async () => {
    const test = harness()
    test.setRemote([parent, child])
    test.setSnapshot('session-parent', parentSnapshot(['child-1']))
    test.setSnapshot('child-1', descriptorSnapshot())

    try {
      await test.service.sync()
      assert.ok(test.sessions.has('child-1'))

      test.setRemote([parent])
      await test.service.sync()
      const records = Object.values((await test.state()).sessions)
      assert.equal(records.some(record => record.remoteSessionId === 'child-1'), false)
      assert.equal(test.archived.includes('child-1'), false, 'a pruned child is deleted, not locally archived')
      assert.equal(test.sessions.has('child-1'), false)
      // The parent mirror itself is never pruned by the subagent cleanup.
      assert.ok(records.some(record => record.remoteSessionId === 'session-parent'))
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('mirrors a workspace-attributed child on demand under its parent, ignoring workspace membership', async () => {
    const test = harness()
    test.setSnapshot('session-parent', parentSnapshot(['child-1']))
    test.setRemote([parent])
    test.setSnapshot('child-1', descriptorSnapshot())
    try {
      await test.service.sync()
      const parentRecord = test.service.mirrorRecords().find(record => record.remoteSessionId === 'session-parent')
      assert.ok(parentRecord !== undefined)
      test.setRemote([parent, { ...child, workspaceId: 'remote-workspace' }])
      const childLocal = await test.service.ensureRemoteSession('host-test', 'child-1')
      assert.equal(childLocal, 'child-1')
      const childRecord = test.service.mirrorRecords().find(record => record.remoteSessionId === 'child-1')
      assert.ok(childRecord !== undefined)
      assert.equal(childRecord.parentSessionId, parentRecord.localSessionId)
      assert.equal(childRecord.anchor, parentRecord.anchor)
      assert.equal(test.sessions.get('child-1')?.header.origin, 'subagent')
      assert.equal(test.sessions.get('child-1')?.header.parentSession, parentRecord.localSessionId)
      assert.equal(test.attached.includes('child-1'), false, 'never attached to a workspace row')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('replaces a shadow whose live header disagrees with its subagent record', async () => {
    const test = harness()
    test.setRemote([parent, child])
    test.setSnapshot('session-parent', parentSnapshot(['child-1']))
    test.setSnapshot('child-1', descriptorSnapshot())
    try {
      await test.service.sync()
      const original = test.sessions.get('child-1')
      assert.ok(original !== undefined)
      original.header.parentSession = 'some-unrelated-local-session'
      await test.service.sync()
      const repaired = test.sessions.get('child-1')
      assert.ok(repaired !== undefined)
      assert.notEqual(repaired, original, 'the mismatched shadow was deleted and seeded fresh')
      assert.equal(repaired.header.origin, 'subagent')
      const parentRecord = test.service.mirrorRecords().find(record => record.remoteSessionId === 'session-parent')
      assert.equal(repaired.header.parentSession, parentRecord?.localSessionId)
      // A third pass keeps the repaired session rather than rebuilding again.
      await test.service.sync()
      assert.equal(test.sessions.get('child-1'), repaired)
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('rebuilds a former top-level shadow as a subagent under its reported parent', async () => {
    const test = harness()
    const misplaced: Summary = { ...child, origin: undefined, parentSession: undefined, workspaceId: 'remote-workspace' }
    test.setRemote([parent, misplaced])
    test.setSnapshot('session-parent', parentSnapshot(['child-1']))
    test.setSnapshot('child-1', parentSnapshot([]))
    try {
      await test.service.sync()
      const records = test.service.mirrorRecords()
      const parentBefore = records.find(record => record.remoteSessionId === 'session-parent')
      const formerTopLevel = records.find(record => record.remoteSessionId === 'child-1')
      assert.ok(parentBefore !== undefined)
      assert.ok(formerTopLevel !== undefined)
      assert.equal(formerTopLevel.parentSessionId, undefined, 'built on demand or before the parent was reported')
      assert.ok(test.sessions.get(formerTopLevel.localSessionId) !== undefined)
      assert.equal(test.sessions.get(formerTopLevel.localSessionId)?.header.origin, undefined)

      test.setRemote([parent, child])
      test.setSnapshot('child-1', descriptorSnapshot())
      await test.service.sync()
      assert.equal(test.sessions.has(formerTopLevel.localSessionId), false, 'the old top-level shadow is removed')
      const rebuilt = test.service.mirrorRecords().find(record => record.remoteSessionId === 'child-1')
      assert.ok(rebuilt !== undefined)
      assert.equal(rebuilt.parentSessionId, parentBefore.localSessionId)
      assert.equal(rebuilt.localSessionId, 'child-1')
      const session = test.sessions.get('child-1')
      assert.ok(session !== undefined)
      assert.equal(session.header.origin, 'subagent')
      assert.equal(session.header.parentSession, parentBefore.localSessionId)
      assert.equal(test.service.mirrorRecords().length, 2, 'the parent and its rebuilt child only')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('leaves a child unmirrored when its window lost the descriptor', async () => {
    const test = harness()
    test.setRemote([parent, child])
    test.setSnapshot('session-parent', parentSnapshot(['child-1']))
    test.setSnapshot('child-1', {
      cursor: 3_000,
      live: true,
      truncated: true,
      events: [
        { seq: 2_500, time: REMOTE_EVENT_TIME, type: 'turn/start', data: { turn: 9 } },
        { seq: 2_501, time: REMOTE_EVENT_TIME, type: 'user/message', data: { id: 'u9', role: 'user', content: [] } },
      ],
    })

    try {
      await test.service.sync()
      assert.equal(test.sessions.has('child-1'), false)
      assert.ok(test.warnings.some(line => line.includes('has no descriptor')))
      assert.equal(
        Object.values((await test.state()).sessions).some(record => record.remoteSessionId === 'child-1'),
        false,
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})

describe('mirror state writeback', () => {
  it('leaves mirrors.json alone when a poll finds nothing new', async () => {
    // An idle mirror polls roughly every 1.5s, and almost every pass answers the
    // snapshot with a state that has not moved. Writing the catalog for those
    // rewrote the file, and restamped `updatedAt`, several times a second on the
    // disk the Session logs are kept on.
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    await test.service.start()
    try {
      // Settle the cursor first: the mount seeds history without consuming it, so
      // the first pass is a real state change and has to persist.
      await test.poll(parent.sessionId)
      type StoredRecord = { readonly updatedAt?: string }
      const before = Object.values((await test.state()).sessions)[0] as StoredRecord | undefined
      assert.ok(before?.updatedAt !== undefined, 'the mount persisted a record')
      const path = join(test.stateDir, 'mirrors.json')
      const mtime = statSync(path).mtimeMs
      // A whole tick apart, so a rewrite cannot hide inside one timestamp.
      await new Promise(resolve => setTimeout(resolve, 20))

      await test.poll(parent.sessionId)

      const after = Object.values((await test.state()).sessions)[0] as StoredRecord | undefined
      assert.equal(after?.updatedAt, before.updatedAt, 'an unchanged poll must not restamp the record')
      assert.equal(statSync(path).mtimeMs, mtime, 'an unchanged poll must not rewrite the catalog')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
