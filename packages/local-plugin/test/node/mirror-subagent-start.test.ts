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
          return true
        },
      )
      assert.deepEqual(test.cancelled, ['session-subagent-unlisted'])
    })
  })

  it('refuses a prompt carrying bytes this route cannot stage', async () => {
    await withMounted(async test => {
      await assert.rejects(
        test.service.forwardSubagentStart(test.record.localSessionId, {
          ...SPEC,
          prompt: [{ type: 'image', data: 'AAAA' }],
        }),
        (error: unknown) => {
          assert.ok(error instanceof LocalError)
          assert.equal(error.code, 'mirror/unsupported')
          assert.match(error.message, /text prompt only/u)
          return true
        },
      )
      assert.deepEqual(test.subagentStarts, [], 'a prompt the host cannot carry never leaves this side')
    })
  })

  it('settles dispose when the host refuses to cancel a finished child', async () => {
    await withMounted(async test => {
      // DSH refuses to cancel a Session with no active turn, which is exactly the
      // child a fast handoff leaves behind. Dispose has no recovery step to offer
      // there, and an unhandled rejection would surface over a workflow that
      // already succeeded.
      const started = await test.service.forwardSubagentStart(test.record.localSessionId, SPEC)
      assert.ok(started !== undefined)
      // The activation's result is this promise; dispose has to settle it.
      const pending = test.service.awaitForwardedSubagent(started)
      test.setCancelFailure(new Error('session has no active turn'))
      await test.service.stopForwardedSubagent(started)
      assert.deepEqual(await pending, { output: [], stopReason: 'aborted' })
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
})
