import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { deferred, removalFixture } from '../support/workspace-removal-fixture.ts'

describe('mirrored approval queue', () => {
  it('holds an approval until the mirror runtime mounts, then dispatches it', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const gate = deferred<void>()
    const snapshotEntered = deferred<void>()
    f.gateSnapshots(gate.promise, () => { snapshotEntered.resolve() })
    let entered = 0
    const off = f.ctx.on('approval/request' as never, (() => {
      entered++
      return Promise.resolve('allowed-once')
    }) as never, { global: true } as never)
    try {
      const start = f.service.start()
      await snapshotEntered.promise
      await f.requestApproval(f.host.id, { id: 'queued-approval', sessionId: 'remote-session', toolName: 'shell' })
      await new Promise(done => setImmediate(done))
      assert.equal(entered, 0)
      assert.deepEqual(f.answers, [])
      gate.resolve()
      await start
      for (let attempt = 0; attempt < 20 && f.answers.length === 0; attempt += 1) {
        await new Promise(done => setTimeout(done, 10))
      }
      // Mounting is the whole gate. A pending approval belongs to its Session,
      // so it is published against it and the Session list reports it — waiting
      // for the user to open that Session would hide it instead.
      assert.equal(entered, 1)
      assert.ok(f.service.localSessionId(f.host.id, 'remote-session'))
      assert.deepEqual(f.answers, [{ hostId: f.host.id, requestId: 'queued-approval', outcome: 'allowed-once' }])
    } finally {
      off()
      await f.close()
    }
  })
  it('dispatches a replayed approval id only once', async () => {
    const f = await removalFixture()
    f.hostB.phase = 'disconnected'
    const outcome = deferred<string>()
    let entered = 0
    const off = f.ctx.on('approval/request' as never, (() => {
      entered++
      return outcome.promise
    }) as never, { global: true } as never)
    try {
      await f.service.start()
      const localId = f.service.localSessionId(f.host.id, 'remote-session')
      assert.ok(localId)
      f.service.reportVisibleSession(localId)
      const request = { id: 'replayed-approval', sessionId: 'remote-session', toolName: 'shell' }
      await f.requestApproval(f.host.id, request)
      for (let attempt = 0; attempt < 20 && entered === 0; attempt += 1) {
        await new Promise(done => setTimeout(done, 10))
      }
      assert.equal(entered, 1)
      await f.requestApproval(f.host.id, { ...request })
      await new Promise(done => setImmediate(done))
      assert.equal(entered, 1)
      outcome.resolve('allowed-once')
      for (let attempt = 0; attempt < 20 && f.answers.length === 0; attempt += 1) {
        await new Promise(done => setTimeout(done, 10))
      }
      assert.deepEqual(f.answers, [{ hostId: f.host.id, requestId: 'replayed-approval', outcome: 'allowed-once' }])
    } finally {
      off()
      await f.close()
    }
  })

  it('refuses a connected host that cannot stream approvals', async () => {
    const f = await removalFixture(undefined, { mirrorRemote: false })
    f.hostB.phase = 'disconnected'
    try {
      await f.service.start()
      f.setCapabilities(['session.archive', 'session.unarchive', 'question.follow', 'question.answer'])
      await assert.rejects(
        () => f.service.ensureRemoteSession(f.host.id, 'remote-session'),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, 'mirror/unsupported')
          assert.equal((error as { ui?: { key?: unknown } }).ui?.key, 'error.agentOutdated')
          return true
        },
      )
    } finally { await f.close() }
  })

  it('attaches the approval and question streams when a mirror mounts with the catalog pass off', async () => {
    // With mirrorRemote off there is no sync pass, so the streams used to have
    // no attach site at all. A draft in a mirrored workspace still mounts a
    // mirror there, and a remote approval then had no local card to answer it.
    const f = await removalFixture(undefined, { mirrorRemote: false })
    f.hostB.phase = 'disconnected'
    let entered = 0
    const off = f.ctx.on('approval/request' as never, (() => {
      entered += 1
      return Promise.resolve('allowed-once')
    }) as never, { global: true } as never)
    try {
      await f.service.start()
      assert.equal(f.service.localSessionId(f.host.id, 'remote-session'), undefined)
      await f.requestApproval(f.host.id, { id: 'off-approval', sessionId: 'remote-session', toolName: 'shell' })
      await new Promise(done => setImmediate(done))
      assert.equal(entered, 0, 'nothing is mounted yet, so nothing was asked')

      const localId = await f.service.ensureRemoteSession(f.host.id, 'remote-session')
      assert.ok(localId, 'the mirror mounts on demand without a catalog pass')
      for (let attempt = 0; attempt < 20 && entered === 0; attempt += 1) {
        await new Promise(done => setTimeout(done, 10))
      }
      assert.equal(entered, 1, 'mounting attaches the stream that carries the approval')
      assert.deepEqual(f.answers, [{ hostId: f.host.id, requestId: 'off-approval', outcome: 'allowed-once' }])
    } finally {
      off()
      await f.close()
    }
  })

  it('attaches the question stream on mount with the catalog pass off', async () => {
    const f = await removalFixture(undefined, { mirrorRemote: false })
    f.hostB.phase = 'disconnected'
    const opened = deferred<void>()
    const off = f.ctx.on('user-questions/request' as never, ((request: { signal: AbortSignal }) => {
      opened.resolve()
      return new Promise((_resolve, reject) => {
        request.signal.addEventListener('abort', () => { reject(new Error('closed')) }, { once: true })
      })
    }) as never, { global: true } as never)
    try {
      await f.service.start()
      const localId = await f.service.ensureRemoteSession(f.host.id, 'remote-session')
      assert.ok(localId, 'the mirror mounts on demand without a catalog pass')
      await f.requestQuestion(f.host.id, { id: 'off-question', sessionId: 'remote-session', questions: [] })
      await opened.promise
      assert.deepEqual(f.questionOutcomes, [], 'an open card has not answered yet')
    } finally {
      off()
      await f.close()
    }
  })
})
