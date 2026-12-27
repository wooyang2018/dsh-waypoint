/**
 * Where a mirrored Session's subagent is actually started.
 *
 * A subagent belongs to the process that owns its parent conversation: DSH binds
 * it to the live parent Agent, seeds a `fork` child from that log, and runs the
 * child's tools in that execution world. A child started on this side therefore
 * inherits the empty local anchor, none of the parent's tools, and an id no host
 * knows — which is why a handoff from a mirrored Session died in the child's
 * directory setup instead of running.
 *
 * These cases pin the forwarding: the host is asked, the child it answers with is
 * mirrored under the mirrored parent, and every refusal names what actually
 * failed rather than blaming a draft that does not exist.
 *
 * @module test/mirror-subagent-start
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { LocalError } from '../../src/errors.ts'

import { DEFAULT_CAPABILITIES, harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

/** One mounted fixture, as the cases below receive it. */
type Mounted = ReturnType<typeof harness> & {
  readonly record: { readonly localSessionId: string; readonly anchor: string }
}

/** Mirror `parent` as a local Session and hand back its record. */
async function mountParent(options: { readonly subagentStart?: boolean } = {}): Promise<Mounted> {
  const test = harness()
  if (options.subagentStart === false) {
    test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'subagent.start'))
  }
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(entry => entry.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  return { ...test, record }
}

/**
 * Run one case against a mounted mirror and always tear it down.
 *
 * The fixture starts the mirror's polling loop, which holds the process open; a
 * suite that skipped the disposal would look hung rather than failed.
 */
async function withMounted(
  body: (test: Mounted) => Promise<void>,
  options: { readonly subagentStart?: boolean } = {},
): Promise<void> {
  const test = await mountParent(options)
  try {
    await body(test)
  } finally {
    await test.service.dispose()
    await test.ctx.fiber.dispose()
  }
}

/** The activation spec a caller like the desktop's handoff sends. */
const SPEC = {
  provider: 'fork',
  label: 'Handoff document',
  prompt: [{ type: 'text' as const, text: 'write the handoff document' }],
  delivery: 'caller' as const,
}

describe('a mirrored Session starting a subagent', () => {
  it('starts the child on the host and mirrors it under the mirrored parent', async () => {
    await withMounted(async test => {
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, SPEC)
      assert.ok(started !== undefined, 'a mirror answers with the child it created')
      assert.deepEqual(test.subagentStarts, [{
        hostId: 'host-test',
        sessionId: parent.sessionId,
        request: {
          provider: 'fork',
          label: 'Handoff document',
          prompt: [{ type: 'text', text: 'write the handoff document' }],
          delivery: 'caller',
        },
      }])
      assert.equal(started.remoteSessionId, 'session-subagent-1')
      assert.equal(started.name, 'agent-1')
      // The child is a real local Session, addressed by the id the caller opens.
      assert.notEqual(started.localSessionId, test.record.localSessionId)
      assert.ok(test.sessions.get(started.localSessionId) !== undefined, 'the child has a local Session')
      const childRecord = Object.values((await test.state()).sessions)
        .find(entry => entry.remoteSessionId === started.remoteSessionId)
      assert.ok(childRecord !== undefined, 'the child is mirrored')
      assert.equal(childRecord.parentSessionId, test.record.localSessionId, 'under the mirrored parent')
      assert.deepEqual(test.service.mirrorFor(started.localSessionId), {
        hostId: 'host-test',
        remoteSessionId: started.remoteSessionId,
      })
    })
  })

  it('leaves a Session that is not a mirror to DSH\u2019s own local start', async () => {
    await withMounted(async test => {
      // A local Session's child belongs in this process; forwarding it would move
      // a local conversation onto a host that never held it.
      assert.equal(await test.service.forwardSubagentStart('session-local-only', SPEC), undefined)
      assert.deepEqual(test.subagentStarts, [])
    })
  })

  it('names the reinstall when the host predates the route', async () => {
    await withMounted(async test => {
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, SPEC),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'mirror/unsupported')
          assert.match(error.message, /predates this route/u)
          assert.deepEqual(error.ui, { key: 'error.agentOutdated' })
          return true
        },
      )
      assert.deepEqual(test.subagentStarts, [], 'nothing is asked of the host')
    }, { subagentStart: false })
  })

  it('refuses a host that only predates the receipt lifecycle capability', async () => {
    await withMounted(async test => {
      test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'subagent.receipt-lifecycle'))
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, SPEC),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'mirror/unsupported')
          assert.deepEqual(error.ui, { key: 'error.agentOutdated' })
          return true
        },
      )
      assert.deepEqual(test.subagentStarts, [], 'an old host is never asked to create a handle it cannot keep')
    })
  })

  it('answers a pre-aborted start before any remote call', async () => {
    await withMounted(async test => {
      const controller = new AbortController()
      controller.abort()
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, SPEC, controller.signal),
        (error: unknown) => {
          assert.equal((error as Error).name, 'AbortError')
          return true
        },
      )
      assert.deepEqual(test.subagentStarts, [])
      assert.deepEqual(test.attachmentReads, [])
      assert.deepEqual(test.subagentObservations, [])
      assert.deepEqual(test.subagentDisposals, [])
      assert.equal(test.sessions.size, 1, 'no local child mirror was created')
    })
  })

  it('disposes a child the host started while the start was pending, and creates no mirror', async () => {
    await withMounted(async test => {
      let releaseStart!: () => void
      let entered!: () => void
      const gate = new Promise<void>(resolve => { releaseStart = resolve })
      const inside = new Promise<void>(resolve => { entered = resolve })
      test.setSubagentStartGate(gate, entered)
      const controller = new AbortController()
      const pending = test.service.forwardSubagentStart(test.record.localSessionId, SPEC, controller.signal)
      // Wait until the host has actually been asked and has not answered yet.
      await inside
      assert.deepEqual(test.subagentStarts.map(start => start.sessionId), [parent.sessionId])
      controller.abort()
      releaseStart()
      await assert.rejects(pending, (error: unknown) => {
        assert.equal((error as Error).name, 'AbortError')
        return true
      })
      assert.deepEqual(test.subagentDisposals, [{
        hostId: 'host-test',
        sessionId: parent.sessionId,
        childId: 'session-subagent-1',
      }], 'the already-started child is disposed through the dedicated route')
      assert.deepEqual(test.cancelled, [], 'never a generic Session cancel')
      assert.equal(test.sessions.has('session-subagent-1'), false)
      assert.equal(test.sessions.size, 1)
      assert.equal(Object.values((await test.state()).sessions).some(record => record.remoteSessionId === 'session-subagent-1'), false)
    })
  })

  it('marks cleanup as failed when disposing a cancelled child fails, never claiming it stopped', async () => {
    await withMounted(async test => {
      let releaseStart!: () => void
      let entered!: () => void
      const inside = new Promise<void>(resolve => { entered = resolve })
      test.setSubagentStartGate(new Promise<void>(resolve => { releaseStart = resolve }), entered)
      const controller = new AbortController()
      const pending = test.service.forwardSubagentStart(test.record.localSessionId, SPEC, controller.signal)
      await inside
      test.setFailSubagentDispose(new Error('teardown failed'))
      controller.abort()
      releaseStart()
      await assert.rejects(pending, (error: unknown) => {
        const abort = error as Error & { cause?: { cleanup?: string; error?: Error } }
        assert.equal(abort.name, 'AbortError')
        assert.equal(abort.cause?.cleanup, 'failed')
        assert.match(String(abort.cause?.error), /teardown failed/u)
        return true
      })
      assert.equal(test.sessions.has('session-subagent-1'), false, 'no unusable mirror is published')
      assert.ok(test.warnings.some(line => line.includes('could not dispose abandoned subagent')), 'the failure is visible')
    })
  })

  it('marks cleanup failed when a cancelled child cannot be disposed because the host lacks subagent.control', async () => {
    await withMounted(async test => {
      let releaseStart!: () => void
      let entered!: () => void
      const inside = new Promise<void>(resolve => { entered = resolve })
      test.setSubagentStartGate(new Promise<void>(resolve => { releaseStart = resolve }), entered)
      const controller = new AbortController()
      const pending = test.service.forwardSubagentStart(test.record.localSessionId, SPEC, controller.signal)
      await inside
      // The capability can disappear while the start is in flight (e.g. host
      // reconnects to an older build). Compensation must refuse honestly.
      test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'subagent.control'))
      controller.abort()
      releaseStart()
      await assert.rejects(pending, (error: unknown) => {
        const abort = error as Error & { cause?: { cleanup?: string } }
        assert.equal(abort.name, 'AbortError')
        assert.equal(abort.cause?.cleanup, 'failed')
        return true
      })
      assert.deepEqual(test.subagentDisposals, [], 'no disposal route is attempted without the capability')
      assert.deepEqual(test.cancelled, [], 'never a generic Session cancel')
      assert.equal(test.sessions.has('session-subagent-1'), false)
    })
  })

  it('waits for the host answer before disposing, even when cancellation happens while the start is pending', async () => {
    await withMounted(async test => {
      let releaseStart!: () => void
      let entered!: () => void
      const inside = new Promise<void>(resolve => { entered = resolve })
      test.setSubagentStartGate(new Promise<void>(resolve => { releaseStart = resolve }), entered)
      const controller = new AbortController()
      let settled = false
      const pending = test.service.forwardSubagentStart(test.record.localSessionId, SPEC, controller.signal)
        .finally(() => { settled = true })
      await inside
      controller.abort()
      await new Promise(resolve => { setImmediate(resolve) })
      assert.equal(settled, false, 'the start does not reject before the host answered its child id')
      assert.deepEqual(test.subagentDisposals, [], 'dispose needs the child id the host has not returned yet')
      releaseStart()
      await assert.rejects(pending, (error: unknown) => {
        assert.equal((error as Error).name, 'AbortError')
        return true
      })
      assert.deepEqual(
        test.subagentDisposals.map((disposal: { childId: string }) => disposal.childId),
        ['session-subagent-1'],
      )
      assert.deepEqual(test.cancelled, [])
    })
  })

  it('removes a partially built shadow when cancellation lands while the child snapshot is loading', async () => {
    await withMounted(async test => {
      let releaseSnapshot!: () => void
      let entered!: () => void
      const inside = new Promise<void>(resolve => { entered = resolve })
      test.setSnapshotGate('session-subagent-1', new Promise<void>(resolve => { releaseSnapshot = resolve }), entered)
      const controller = new AbortController()
      const pending = test.service.forwardSubagentStart(test.record.localSessionId, SPEC, controller.signal)
      await inside
      controller.abort()
      releaseSnapshot()
      await assert.rejects(pending, (error: unknown) => {
        const abort = error as Error & { cause?: { cleanup?: string } }
        assert.equal(abort.name, 'AbortError')
        assert.equal(abort.cause?.cleanup, 'disposed')
        return true
      })
      assert.deepEqual(test.subagentDisposals, [{
        hostId: 'host-test',
        sessionId: parent.sessionId,
        childId: 'session-subagent-1',
      }])
      assert.equal(test.sessions.has('session-subagent-1'), false, 'the child shadow is removed')
      assert.equal(Object.values((await test.state()).sessions).some(record => record.remoteSessionId === 'session-subagent-1'), false)
      assert.equal(test.sessions.size, 1)
    })
  })

  it('disposes the child and removes the local shadow when cancellation lands during mirror creation', async () => {
    await withMounted(async test => {
      const controller = new AbortController()
      // Abort as soon as the host answered: `ensureRemoteSession` is then in
      // flight, and the only safe compensation is local shadow removal plus the
      // owning host's dedicated dispose.
      const original = test.hosts.startRemoteSubagent
      let calls = 0
      test.hosts.startRemoteSubagent = async (...args) => {
        const result = await original.apply(test.hosts, args)
        calls += 1
        controller.abort()
        return result
      }
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, SPEC, controller.signal),
        (error: unknown) => {
          assert.equal((error as Error).name, 'AbortError')
          return true
        },
      )
      assert.equal(calls, 1)
      assert.deepEqual(test.subagentDisposals, [{
        hostId: 'host-test',
        sessionId: parent.sessionId,
        childId: 'session-subagent-1',
      }])
      assert.equal(test.sessions.has('session-subagent-1'), false, 'a shadow built during cancellation is removed')
      assert.equal(test.sessions.size, 1)
      assert.equal(Object.values((await test.state()).sessions).some(record => record.remoteSessionId === 'session-subagent-1'), false)
    })
  })

  it('says which backend the host never composed instead of reporting a generic failure', async () => {
    await withMounted(async test => {
      // This is the shape `#remoteFailure` produces for the host's own refusal.
      test.setFailSubagentStart(new LocalError('agent/error', 'remote agent: no such backend', {
        details: { remoteCode: 'subagent/unknown-provider', sessionId: parent.sessionId, provider: 'fork' },
      }))
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, SPEC),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'mirror/unsupported')
          assert.match(error.message, /composes no subagent backend named "fork"/u)
          return true
        },
      )
    })
  })

  it('stops a child whose local mirror could not be built', async () => {
    await withMounted(async test => {
      // The host started the child but never lists it, so this side cannot mirror
      // it. The caller is told the start failed, so nothing will ever read that
      // child — leaving it running would be an invisible session on the host.
      test.setStartSubagentUnlisted(true)
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, SPEC),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'mirror/unsupported')
          assert.match(error.message, /could not be mirrored here/u)
          assert.equal((error.details as { cleanup?: unknown }).cleanup, 'disposed')
          return true
        },
      )
      // Compensation is the owning host's activation.dispose(), not a generic
      // Session cancel: DSH's ordinary cancel refuses a subagent Session.
      assert.deepEqual(test.subagentDisposals, [{
        hostId: 'host-test',
        sessionId: parent.sessionId,
        childId: 'session-subagent-unlisted',
      }])
      assert.deepEqual(test.cancelled, [])
    })
  })

  it('compensates a start whose child mirror throws, removes any record, and reports cleanup', async () => {
    await withMounted(async test => {
      test.setSnapshotFailure(new Error('child snapshot transport failed'))
      // The child snapshot fetch rejects rather than returning an answer the
      // seeder could process, so `ensureRemoteSession` throws instead of
      // answering `undefined`.
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, SPEC),
        (error: unknown) => {
          assert.ok(error instanceof LocalError, 'a mirror failure is reported as a start failure')
          assert.equal(error.code, 'mirror/unsupported')
          assert.equal(error.retryable, false)
          assert.deepEqual(error.ui, { key: 'error.mirrorUnsupported' })
          assert.equal((error.details as { cleanup?: unknown }).cleanup, 'disposed')
          assert.match(String(error.cause), /child snapshot transport failed/u, 'the mirror failure travels as the cause')
          return true
        },
      )
      assert.deepEqual(test.subagentDisposals, [{
        hostId: 'host-test',
        sessionId: parent.sessionId,
        childId: 'session-subagent-1',
      }], 'the child is closed through the dedicated owning-host route')
      assert.deepEqual(test.cancelled, [])
      assert.equal(test.sessions.has('session-subagent-1'), false)
      assert.equal(Object.values((await test.state()).sessions).some(record => record.remoteSessionId === 'session-subagent-1'), false)
      test.setSnapshotFailure(undefined)
    })
  })

  it('also reports a failed compensation when the child mirror could not be built and disposal fails', async () => {
    await withMounted(async test => {
      test.setStartSubagentUnlisted(true)
      test.setFailSubagentDispose(new Error('teardown backend is down'))
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, SPEC),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'mirror/unsupported')
          assert.deepEqual(error.ui, { key: 'error.mirrorUnsupported' })
          assert.deepEqual(error.details, {
            localSessionId: test.record.localSessionId,
            hostId: 'host-test',
            remoteSessionId: 'session-subagent-unlisted',
            cleanup: 'failed',
          })
          return true
        },
      )
      assert.deepEqual(test.cancelled, [])
      assert.equal(test.subagentDisposals.length, 1)
      assert.ok(test.warnings.some(line => line.includes('could not dispose abandoned subagent')))
    })
  })

  it('refuses an image part with no staged attachment', async () => {
    await withMounted(async test => {
      // An image now has an admission path (see
      // `mirror-subagent-attachments.test.ts`); a bare `{ type: 'image' }`
      // carries nothing the local store could read, so it is refused before
      // anything crosses.
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, {
          ...SPEC,
          prompt: [{ type: 'image', data: 'AAAA' }],
        }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'request/invalid')
          assert.match(error.message, /an image part carries no attachment/u)
          return true
        },
      )
      assert.deepEqual(test.subagentStarts, [], 'a prompt the host cannot carry never leaves this side')
    })
  })

  it('refuses a part kind this route has no admission path for', async () => {
    await withMounted(async test => {
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, {
          ...SPEC,
          prompt: [{ type: 'audio', data: 'AAAA' }],
        }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'mirror/unsupported')
          assert.match(error.message, /text, file and image parts/u)
          return true
        },
      )
      assert.deepEqual(test.subagentStarts, [])
    })
  })

  it('reports the host\u2019s own result, and closes the activation rather than cancelling a Session', async () => {
    await withMounted(async test => {
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, SPEC)
      assert.ok(started !== undefined)
      // The host's inbox id travels with the handle, so the local activation is a
      // faithful one rather than a guess at which queue the child listens on.
      assert.equal(started.messageId, 'message-1')
      assert.equal(started.parentRemoteSessionId, parent.sessionId)

      test.setSubagentObservation({
        state: 'settled',
        result: { output: [{ type: 'text', text: 'done' }], stopReason: 'completed' },
      })
      assert.deepEqual(await test.service.awaitForwardedSubagent(started), {
        output: [{ type: 'text', text: 'done' }],
        stopReason: 'completed',
      })

      await test.service.stopForwardedSubagent(started)
      // The activation route, not `cancelSession`: closing a finished child is a
      // legal release, and DSH refuses to cancel one with no active turn.
      assert.deepEqual(test.subagentDisposals, [{
        hostId: 'host-test',
        sessionId: parent.sessionId,
        childId: started.remoteSessionId,
      }])
      assert.deepEqual(test.cancelled, [])
    })
  })

  it('asks the host until the activation settles instead of folding the mirrored log', async () => {
    await withMounted(async test => {
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, SPEC)
      assert.ok(started !== undefined)
      const pending = test.service.awaitForwardedSubagent(started)
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.equal(test.subagentObservations.length, 1, 'the first answer was asked for, not derived')
      test.setSubagentObservation({ state: 'settled', result: { output: [], stopReason: 'max-tokens' } })
      assert.deepEqual(await pending, { output: [], stopReason: 'max-tokens' })
    })
  })

  it('rejects when the host no longer holds the activation, rather than inventing a result', async () => {
    await withMounted(async test => {
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, SPEC)
      assert.ok(started !== undefined)
      test.setSubagentUnknown(true)
      await assert.rejects(test.service.awaitForwardedSubagent(started), (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'subagent/receipt-lost')
        assert.match(error.message, /no longer holds the activation/u)
        return true
      })
    })
  })

  it('rejects with the host\u2019s own capture failure', async () => {
    await withMounted(async test => {
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, SPEC)
      assert.ok(started !== undefined)
      test.setSubagentObservation({ state: 'failed', message: 'the run could not be captured' })
      await assert.rejects(test.service.awaitForwardedSubagent(started), (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'subagent/receipt-lost')
        assert.match(error.message, /could not be captured/u)
        return true
      })
    })
  })

  it('reports release as unconfirmed when the host holds no activation handle', async () => {
    await withMounted(async test => {
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, SPEC)
      assert.ok(started !== undefined)
      test.setSubagentUnknown(true)
      // The host holds no handle and this side has no proof the child already
      // ended. Reporting success would hide a child that may still be running.
      await assert.rejects(test.service.stopForwardedSubagent(started), (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'subagent/release-unconfirmed')
        assert.deepEqual(error.ui, { key: 'error.subagentReleaseUnconfirmed' })
        return true
      })
      assert.deepEqual(test.cancelled, [])
      // It did ask the host first.
      assert.equal(test.subagentDisposals.length, 1)
    })
  })

  it('propagates a real teardown failure instead of pretending the child stopped', async () => {
    await withMounted(async test => {
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, SPEC)
      assert.ok(started !== undefined)
      test.setFailSubagentDispose(new Error('teardown failed'))
      await assert.rejects(test.service.stopForwardedSubagent(started), /teardown failed/u)
    })
  })

  it('refuses to stop a child when the agent lacks the control route', async () => {
    await withMounted(async test => {
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, SPEC)
      assert.ok(started !== undefined)
      // An agent with `subagent.start` but no `subagent.control` is a mixed-version
      // host: it can create the child and cannot let anyone close or observe it.
      test.setCapabilities(DEFAULT_CAPABILITIES.filter(capability => capability !== 'subagent.control'))
      await assert.rejects(test.service.awaitForwardedSubagent(started), (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'subagent/receipt-lost')
        assert.match(error.message, /cannot report a forwarded child's result/u)
        return true
      })
      await assert.rejects(
        test.service.stopForwardedSubagent(started),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'mirror/unsupported')
          assert.equal(error.ui?.key, 'error.agentOutdated')
          return true
        },
      )
      assert.deepEqual(test.cancelled, [], 'a Session cancel is not a substitute for teardown')
    })
  })

  it('translates a directory named below the anchor into the remote world', async () => {
    await withMounted(async test => {
      // A caller that read the Session's own header names the local anchor; the
      // host resolves the directory it will pass to DSH, so the spelling has to
      // be its own. Everything below the anchor is the same relative path.
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, {
        ...SPEC,
        cwd: `${test.record.anchor}/packages/app`,
      })
      assert.ok(started !== undefined)
      assert.equal(test.subagentStarts[0]?.request.cwd, '/srv/project/packages/app')
    })
  })

  it('leaves a directory already in the remote world alone', async () => {
    await withMounted(async test => {
      // A child of a `/cd`ed parent is named in the host's namespace already, so
      // nothing translates it. This case also pins the fallback's position: on
      // POSIX the anchor is absolute too, and a leading-slash test ahead of the
      // anchor match claimed this path for the machine instead of the host.
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, {
        ...SPEC,
        cwd: '/srv/project/packages/app',
      })
      assert.ok(started !== undefined)
      assert.equal(test.subagentStarts[0]?.request.cwd, '/srv/project/packages/app')
    })
  })
})
