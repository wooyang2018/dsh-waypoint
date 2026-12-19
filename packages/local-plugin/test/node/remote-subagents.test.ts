/**
 * The one subagent service method that creates rather than controls.
 *
 * `prompt` and `interruptByUser` are refused on a mirrored child, because they act
 * on a process this side does not own. `startActivation` is the opposite direction
 * and cannot be refused without breaking every caller that delegates work: the
 * child has to exist somewhere, and creating it here binds it to this machine.
 *
 * These cases pin the adapter's decision — forward for a mirrored parent, delegate
 * for everything else — and the shape of the activation it hands back, which is
 * built here because nothing DSH checks about a local activation survives the
 * tunnel.
 *
 * @module test/remote-subagents
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { installMirroredSubagentControl } from '../../src/remote/namespaces.ts'

/** The subagent runtime, recording which implementation ran. */
function fakeSubagents() {
  const calls: string[] = []
  const service: any = {
    calls,
    async prompt(_request?: unknown, _signal?: AbortSignal) {
      calls.push('prompt')
      return { accepted: true }
    },
    interruptByUser(_childId?: string) {
      calls.push('interrupt')
      return { accepted: true }
    },
    async startActivation(spec: any) {
      calls.push(`start:${spec.parent?.session?.id}`)
      return {
        childId: 'local-stock-child',
        name: 'agent-stock',
        result: Promise.resolve({ output: [], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
  }
  return service
}

/**
 * A mirror registry whose forwarding answers `forwarded`, or delegates when it is
 * undefined — the two arms the adapter has to tell apart.
 */
function fakeMirrors(options: {
  readonly forwarded?: {
    readonly hostId: string
    readonly remoteSessionId: string
    readonly localSessionId: string
    readonly name: string
  }
} = {}) {
  const forwardedTo: Array<{ sessionId: string; spec: Record<string, unknown> }> = []
  const awaited: string[] = []
  const stopped: string[] = []
  const mirrors: any = {
    forwardedTo,
    awaited,
    stopped,
    mirrorFor(localSessionId: string) {
      return localSessionId === 'mirror-1'
        ? { hostId: 'host-1', remoteSessionId: 'remote-1' }
        : undefined
    },
    forwardSubagentStart(sessionId: string, spec: Record<string, unknown>) {
      if (options.forwarded === undefined) return Promise.resolve(undefined)
      forwardedTo.push({ sessionId, spec })
      return Promise.resolve(options.forwarded)
    },
    awaitForwardedSubagent(start: { localSessionId: string }) {
      awaited.push(start.localSessionId)
      return Promise.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' })
    },
    async stopForwardedSubagent(start: { remoteSessionId: string }) {
      stopped.push(start.remoteSessionId)
    },
    forwardSubagentPrompt: async (childId: string) => {
      forwardedTo.push({ sessionId: childId, spec: { op: 'prompt' } })
      return { messageId: 'forwarded-message' }
    },
    forwardSubagentInterrupt: async (childId: string) => {
      forwardedTo.push({ sessionId: childId, spec: { op: 'interrupt' } })
      return { accepted: true }
    },
  }
  return mirrors
}

function install(subagents: unknown, mirrors: unknown) {
  const ctx = {
    get: (name: string) => name === 'subagents' ? subagents : undefined,
    logger: { warn() {}, info() {}, debug() {} },
  } as any
  return installMirroredSubagentControl(ctx, mirrors as never)
}

/** One activation spec: the live parent is the only part that cannot cross. */
function spec(parentSessionId: string) {
  return {
    provider: 'fork',
    label: 'Handoff document',
    prompt: [{ type: 'text', text: 'write the handoff document' }],
    delivery: 'caller' as const,
    parent: { session: { id: parentSessionId } },
  }
}

describe('subagent start forwarding', () => {
  it('forwards a mirrored parent and answers with an activation addressed locally', async () => {
    const subagents = fakeSubagents()
    const mirrors = fakeMirrors({
      forwarded: { hostId: 'host-1', remoteSessionId: 'remote-child', localSessionId: 'local-child', name: 'agent-1' },
    })
    install(subagents, mirrors)
    const activation = await subagents.startActivation(spec('mirror-1'))
    assert.deepEqual(mirrors.forwardedTo, [{
      sessionId: 'mirror-1',
      spec: {
        provider: 'fork',
        label: 'Handoff document',
        prompt: [{ type: 'text', text: 'write the handoff document' }],
        delivery: 'caller',
      },
    }])
    // The caller opens the local mirror, not the id only the host knows.
    assert.equal(activation.childId, 'local-child')
    assert.equal(activation.name, 'agent-1')
    // No `messageId`: there is no inbox for this child on this side.
    assert.equal(activation.messageId, undefined)
    assert.deepEqual(await activation.result, { output: [{ type: 'text', text: 'done' }], stopReason: 'completed' })
    assert.deepEqual(mirrors.awaited, ['local-child'])
    await activation.dispose()
    assert.deepEqual(mirrors.stopped, ['remote-child'])
  })

  it('delegates to DSH when the Session is not a mirror', async () => {
    const subagents = fakeSubagents()
    const mirrors = fakeMirrors()
    install(subagents, mirrors)
    const activation = await subagents.startActivation(spec('local-1'))
    assert.deepEqual(subagents.calls, ['start:local-1'], 'the stock start ran, for its own parent')
    assert.equal(activation.childId, 'local-stock-child')
    assert.deepEqual(mirrors.forwardedTo, [])
  })

  it('delegates when the caller names no parent at all', async () => {
    const subagents = fakeSubagents()
    const mirrors = fakeMirrors()
    install(subagents, mirrors)
    await subagents.startActivation({ ...spec('mirror-1'), parent: {} })
    // Nothing to attribute, so nothing is guessed: the local start is the answer.
    assert.deepEqual(subagents.calls, ['start:undefined'])
    assert.deepEqual(mirrors.forwardedTo, [])
  })

  it('forwards child control on a mirrored child', async () => {
    const subagents = fakeSubagents()
    const mirrors = fakeMirrors()
    install(subagents, mirrors)
    const receipt = await subagents.prompt({
      childSessionId: 'mirror-1',
      requestId: 'r1',
      delivery: 'queue',
      content: [{ type: 'text', text: 'go' }],
    })
    assert.deepEqual(receipt, { messageId: 'forwarded-message' })
    assert.deepEqual(await subagents.interruptByUser('mirror-1'), { accepted: true })
    assert.deepEqual(subagents.calls, [], 'neither forwarded call reached the stock implementation')
    assert.deepEqual(mirrors.forwardedTo, [
      { sessionId: 'mirror-1', spec: { op: 'prompt' } },
      { sessionId: 'mirror-1', spec: { op: 'interrupt' } },
    ])
  })
})
