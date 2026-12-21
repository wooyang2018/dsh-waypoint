import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { apply } from '../../src/index.ts'
import { harness, parent, child, grandchild, parentSnapshot, descriptorSnapshot, REMOTE_EVENT_TIME } from '../support/mirror-fixture.ts'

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

  it('awaits child scope teardown before archiving and forgetting a remote subagent', async () => {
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
      assert.equal(test.archived.includes(child.sessionId), true)
      assert.equal(test.liveAgents.has(child.sessionId), false)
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

  it('installs persisted-mirror ownership before the plugin entry awaits host startup', async () => {
    const test = harness()
    test.ctx.provide('connection', { fetch: { register: () => async () => {} } } as never)
    test.ctx.provide('credentials', { resolve: async () => undefined } as never)
    await writeFile(join(test.stateDir, 'mirrors.json'), JSON.stringify({ version: 2, sessions: {
      'host:remote': { hostId: 'host', remoteSessionId: 'remote', localSessionId: 'persisted-mirror' },
    }, workspaces: {}, testHidden: [] }))
    const starting = apply(test.ctx, { stateDir: test.stateDir, mirrorRemote: false, autoProvision: false, copyModelKey: false })
    try {
      await assert.rejects(test.ctx.serial('agent/created' as never, { agent: { id: 'persisted-mirror' } } as never), /remote mirror/i)
      await starting
    } finally { await starting; await test.ctx.fiber.dispose() }
  })

  it('blocks native resume for a persisted mirror from the beginning of startup', async () => {
    const test = harness()
    await writeFile(join(test.stateDir, 'mirrors.json'), JSON.stringify({ version: 2, sessions: {
      'host:remote': { hostId: 'host', remoteSessionId: 'remote', localSessionId: 'persisted-mirror' },
    }, workspaces: {}, testHidden: [] }))
    const starting = test.service.start()
    try {
      await assert.rejects(test.ctx.serial('agent/created' as never, { agent: { id: 'persisted-mirror' } } as never), /remote mirror/i)
      await starting
      await test.ctx.serial('agent/created' as never, { agent: { id: 'ordinary-local' } } as never)
    } finally { await starting; await test.service.dispose(); await test.ctx.fiber.dispose() }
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

describe('mirror record pruning', () => {
  it('drops a record whose local Session is gone and whose remote is gone', async () => {
    const test = harness()
    const second = { ...parent, sessionId: 'session-parent-2' }
    test.setRemote([parent, second])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    test.setSnapshot(second.sessionId, parentSnapshot([]))
    await test.service.start()
    await test.service.sync()
    try {
      const before = Object.values((await test.state()).sessions)
      assert.equal(before.length, 2, 'both mirrored sessions must register')
      const doomed = before.find(entry => entry.remoteSessionId === second.sessionId)
      assert.ok(doomed !== undefined)
      const kept = before.find(entry => entry.remoteSessionId === parent.sessionId)
      assert.ok(kept !== undefined)
      for (const entry of before) {
        await mkdir(join(test.dshHome, 'sessions', 'bucket', entry.localSessionId), { recursive: true })
      }

      // The record becomes permanently detached only when the local Session is
      // gone from both memory AND its persisted directory, AND the remote no
      // longer reports it; a remote that still lists the Session is
      // legitimately re-mirrored on the next sync.
      test.sessions.delete(doomed.localSessionId)
      await rm(join(test.dshHome, 'sessions', 'bucket', doomed.localSessionId), { recursive: true, force: true })
      test.setRemote([parent])
      await test.service.sync()

      const after = Object.values((await test.state()).sessions)
      assert.equal(after.length, 1, 'the permanently detached record must be dropped')
      assert.equal(
        after[0]?.remoteSessionId,
        parent.sessionId,
        'the surviving Session must keep its record',
      )
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('keeps a record whose local Session still exists', async () => {
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    await test.service.start()
    await test.service.sync()
    try {
      const before = Object.values((await test.state()).sessions)
      assert.equal(before.length, 1)

      await test.service.sync()
      const after = Object.values((await test.state()).sessions)
      assert.equal(after.length, 1, 'a live Session must keep its mirror record across syncs')
      assert.equal(after[0]?.localSessionId, before[0]?.localSessionId)
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('rebuilds a cold mapping under a fresh id when its persisted Session still occupies the old id', async () => {
    const test = harness()
    const second = { ...parent, sessionId: 'session-parent-2' }
    test.setRemote([parent, second])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    test.setSnapshot(second.sessionId, parentSnapshot([]))
    await test.service.start()
    await test.service.sync()
    try {
      const before = Object.values((await test.state()).sessions)
      const cold = before.find(entry => entry.remoteSessionId === second.sessionId)
      const hot = before.find(entry => entry.remoteSessionId === parent.sessionId)
      assert.ok(cold !== undefined && hot !== undefined)
      const owner = [...test.workspaces.values()].find(workspace => workspace.sessionIds.includes(cold.localSessionId))
      assert.ok(owner !== undefined)
      // Only one local Session is hydrated; the other exists only as a persisted
      // directory below this test's private DSH home.
      test.sessions.delete(cold.localSessionId)
      await test.service.dispose()
      await mkdir(join(test.dshHome, 'sessions', 'bucket', cold.localSessionId), { recursive: true })
      const reopened = test.newService()
      await reopened.start()
      try {
        const after = Object.values((await test.state()).sessions)
        assert.equal(after.length, 2, 'a memory miss is not proof the persisted Session was deleted')
        const remapped = after.find(entry => entry.remoteSessionId === cold.remoteSessionId)
        assert.ok(remapped !== undefined)
        assert.notEqual(
          remapped.localSessionId,
          cold.localSessionId,
          'DSH would refuse to create a second Session under the persisted id',
        )
        assert.ok(reopened.mirrorFor(remapped.localSessionId) !== undefined, 'the rebuilt mirror is mounted under its new id')
        assert.equal(reopened.mirrorFor(cold.localSessionId), undefined, 'the occupied id is not mapped to the rebuilt mirror')
        assert.ok(test.archivedSessionIds.includes(cold.localSessionId), 'only the old local projection is archived')
        assert.equal(owner.sessionIds.includes(cold.localSessionId), false, 'the old projection leaves workspace accounting')
        assert.equal(
          after.find(entry => entry.remoteSessionId === hot.remoteSessionId)?.localSessionId,
          hot.localSessionId,
        )
      } finally { await reopened.dispose() }
    } finally { await test.ctx.fiber.dispose() }
  })

  it('detaches the retired projection when the registry refuses to archive its old id', async () => {
    const test = harness()
    const second = { ...parent, sessionId: 'session-parent-2' }
    test.setRemote([parent, second])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    test.setSnapshot(second.sessionId, parentSnapshot([]))
    await test.service.start()
    await test.service.sync()
    try {
      const before = Object.values((await test.state()).sessions)
      const cold = before.find(entry => entry.remoteSessionId === second.sessionId)
      assert.ok(cold !== undefined)
      const coldId = cold.localSessionId
      const owner = [...test.workspaces.values()].find(workspace => workspace.sessionIds.includes(coldId))
      assert.ok(owner !== undefined, 'the cold mirror starts as a member of its local workspace')
      test.sessions.delete(coldId)
      await test.service.dispose()
      const artifact = join(test.dshHome, 'sessions', 'bucket', coldId)
      await mkdir(artifact, { recursive: true })
      // Real DSH can reject an old projection its session index no longer knows.
      test.setArchiveFailure(id => id === coldId ? new Error('WorkspaceUnknownSessionError: archive') : undefined)
      const reopened = test.newService()
      await reopened.start()
      try {
        const after = Object.values((await test.state()).sessions)
        const remapped = after.find(entry => entry.remoteSessionId === second.sessionId)
        assert.ok(remapped !== undefined)
        assert.notEqual(remapped.localSessionId, coldId, 'the occupied id is replaced')
        assert.ok(reopened.mirrorFor(remapped.localSessionId) !== undefined, 'the fresh mirror is mounted')
        assert.equal(test.archivedSessionIds.includes(coldId), false, 'the registry never archived the old id')
        assert.equal(owner.sessionIds.includes(coldId), false, 'the unfiled old projection is detached from its workspace')
        assert.equal(statSync(artifact).isDirectory(), true, 'the old artifact is preserved, not deleted')
        assert.ok(
          test.warnings.some(line => line.includes('could not archive stale mirror projection') && line.includes(coldId)),
          'the fallback is reported at warn rather than hidden at debug',
        )
      } finally { await reopened.dispose() }
    } finally { await test.ctx.fiber.dispose() }
  })

  it('retires the old projection even when mounting the reseeded mirror fails afterwards', async () => {
    const test = harness()
    const second = { ...parent, sessionId: 'session-parent-2' }
    test.setRemote([parent, second])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    test.setSnapshot(second.sessionId, parentSnapshot([]))
    await test.service.start()
    await test.service.sync()
    try {
      const before = Object.values((await test.state()).sessions)
      const cold = before.find(entry => entry.remoteSessionId === second.sessionId)
      assert.ok(cold !== undefined)
      const coldId = cold.localSessionId
      const owner = [...test.workspaces.values()].find(workspace => workspace.sessionIds.includes(coldId))
      assert.ok(owner !== undefined)
      test.sessions.delete(coldId)
      await test.service.dispose()
      await mkdir(join(test.dshHome, 'sessions', 'bucket', coldId), { recursive: true })
      test.setFailEnter(true)
      const reopened = test.newService()
      await reopened.start()
      try {
        assert.equal(owner.sessionIds.includes(coldId), false, 'the replaced id left accounting before mounting')
        assert.ok(test.archivedSessionIds.includes(coldId), 'the old projection is also archived')
        const remapped = reopened.localSessionId('host-test', second.sessionId)
        assert.ok(remapped !== undefined && remapped !== coldId, 'the in-memory mapping points at the fresh id')
      } finally { await reopened.dispose() }
    } finally { await test.ctx.fiber.dispose() }
  })

  it('keeps mappings when the persisted archive cannot be read', async () => {
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    await test.service.start()
    await test.service.sync()
    try {
      const before = Object.values((await test.state()).sessions)
      const record = before[0]
      assert.ok(record !== undefined)
      await test.service.dispose()
      test.sessions.delete(record.localSessionId)
      // A file where the `sessions` directory should be makes enumeration fail.
      await rm(test.dshHome, { recursive: true, force: true })
      await mkdir(test.dshHome, { recursive: true })
      await writeFile(join(test.dshHome, 'sessions'), 'not a directory')
      const reopened = test.newService()
      await reopened.start()
      try {
        const after = Object.values((await test.state()).sessions)
        assert.equal(after.length, 1, 'an unreadable archive is no evidence of deletion')
        assert.equal(after[0]?.localSessionId, record.localSessionId)
      } finally { await reopened.dispose() }
    } finally { await test.ctx.fiber.dispose() }
  })

  it('drops a mapping whose local Session is gone from both memory and the persisted archive', async () => {
    const test = harness()
    const second = { ...parent, sessionId: 'session-parent-2' }
    test.setRemote([parent, second])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    test.setSnapshot(second.sessionId, parentSnapshot([]))
    await test.service.start()
    await test.service.sync()
    try {
      const before = Object.values((await test.state()).sessions)
      const doomed = before.find(entry => entry.remoteSessionId === second.sessionId)
      assert.ok(doomed !== undefined)
      for (const entry of before) {
        await mkdir(join(test.dshHome, 'sessions', 'bucket', entry.localSessionId), { recursive: true })
      }
      test.sessions.delete(doomed.localSessionId)
      await rm(join(test.dshHome, 'sessions', 'bucket', doomed.localSessionId), { recursive: true, force: true })
      test.setRemote([parent])
      await test.service.sync()
      const after = Object.values((await test.state()).sessions)
      assert.equal(after.length, 1)
      assert.equal(after[0]?.remoteSessionId, parent.sessionId)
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
      assert.ok(test.archived.includes('child-1'))
      // The parent mirror itself is never pruned by the subagent cleanup.
      assert.ok(records.some(record => record.remoteSessionId === 'session-parent'))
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
