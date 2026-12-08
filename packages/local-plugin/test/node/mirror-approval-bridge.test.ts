/**
 * An approval with nobody to show a card to must be held, not waited on.
 *
 * `ApprovalBridge.#dispatch` ran the local waterfall unconditionally. That is fine
 * when a Client is attached: `approval/request` reaches it as a forwarded waterfall
 * and a card opens. With none attached — every headless run and every closed window
 * — the Host delivers the waterfall to nobody, so it is never settled by either
 * side, and the remote tool call stays blocked for as long as the mirror lives. The
 * user sees nothing anywhere, because there was never a card to see.
 *
 * The question bridge already asked this question (`#answeringClientAttached`, now
 * `mirror/answering-client.ts`); the approval bridge did not, which is why a closed
 * window parked one and handed the other back.
 *
 * These cases drive the real call points — a stream frame and a mount flush — and
 * assert three things that only hold together: no waterfall ran, the remote was not
 * answered, and the request stayed queued so a Client that opens later can answer
 * it instead of losing it.
 *
 * @module test/mirror-approval-bridge
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { RemoteApprovalFrame } from '@dsh-waypoint/protocol'

import { ApprovalBridge } from '../../src/mirror/approval-bridge.ts'
import type { HostView } from '../../src/hosts/types.ts'
import type { MirrorRecord, MirrorRuntime } from '../../src/mirror/types.ts'
import type { RemoteHostsService } from '../../src/service.ts'

/** The only part of a host a bridge reads. */
const host = { id: 'host-a' } as unknown as HostView

const record = {
  hostId: 'host-a',
  remoteSessionId: 'remote-session',
  localSessionId: 'local-session',
  anchor: '/anchor/project',
} as unknown as MirrorRecord

/** One mounted runtime, as far as `#dispatch` reads it. */
function runtime(): MirrorRuntime {
  return {
    record,
    agent: {},
    stopped: false,
  } as unknown as MirrorRuntime
}

/** Let the stream's `for await` body run to its `.catch`. */
const settle = async (): Promise<void> => {
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setTimeout(resolve, 10))
}

/** Format a logger call the way the Host's logger does, `%s` in order. */
function format(args: readonly unknown[]): string {
  let next = 1
  return String(args[0]).replace(/%s/g, () => String(args[next++]))
}

/**
 * A fixture over one `typertGateway` probe and one waterfall.
 *
 * @param liveClient - what `hasLiveClient()` answers, or `undefined` for a Host
 *   without the probe at all.
 * @param withProbe - whether the gateway exposes `hasLiveClient` at all.
 * @returns the bridge, the observations, and a disposer.
 */
function fixture(liveClient: boolean | undefined, withProbe = true) {
  const ctx = new Context()
  const warnings: string[] = []
  ctx.logger.warn = (...args: unknown[]) => { warnings.push(format(args)) }
  ctx.logger.debug = (...args: unknown[]) => { warnings.push(format(args)) }
  const waterfalls: unknown[] = []
  ctx.waterfall = (async (...args: unknown[]) => {
    waterfalls.push(args[2])
    return 'allow'
  }) as never
  const gateway = withProbe
    ? { hasLiveClient: () => liveClient ?? true }
    : {}
  ;(ctx as unknown as { get: (name: string) => unknown }).get = (name: string) =>
    name === 'typertGateway' ? gateway : undefined
  const answers: Array<{ id: string; outcome: unknown }> = []
  const hosts = {
    supportsAgent: () => true,
    followApprovals: async function* (): AsyncGenerator<RemoteApprovalFrame> {
      yield { type: 'request', request: { id: 'approval-1', sessionId: 'remote-session', toolName: 'bash' } }
    },
    answerApproval: (_hostId: string, id: string, outcome: unknown) => {
      answers.push({ id, outcome })
      return Promise.resolve()
    },
  } as unknown as RemoteHostsService
  const bridge = new ApprovalBridge({
    ctx,
    hosts,
    runtimeFor: () => runtime(),
    recordFor: () => record,
    workspaceRemovedForAnchor: () => false,
    isSessionVisible: () => true,
  })
  return { ctx, bridge, warnings, waterfalls, answers }
}

describe('approval bridge with no Client attached', () => {
  it('holds the approval rather than running a waterfall nobody can settle', async () => {
    const { bridge, warnings, waterfalls, answers } = fixture(false)
    try {
      bridge.ensureStream(host)
      await settle()
      assert.deepEqual(waterfalls, [], 'no card was opened anywhere, so none should have been asked for')
      assert.deepEqual(answers, [], 'the remote must not be answered on the user\'s behalf')
      assert.equal(
        warnings.filter(line => /no Client is attached/u.test(line)).length,
        1,
        'the reason is logged once, naming the approval and the host',
      )
      assert.match(warnings.join('\n'), /no Client is attached to answer approval approval-1 from host-a/u)
    } finally { bridge.dispose() }
  })

  it('answers it once a Client opens the app, through the mount flush', async () => {
    // The point of holding rather than answering: the request is not lost. `flush`
    // runs when a mirror mounts, which is what happens when a user opens the app.
    const { ctx, bridge, answers } = fixture(false)
    try {
      bridge.ensureStream(host)
      await settle()
      assert.deepEqual(answers, [], 'still held while no Client is attached')

      // A Client attaches; the next mount flush asks the question again.
      const gateway = (ctx.get('typertGateway') as { hasLiveClient: () => boolean })
      gateway.hasLiveClient = () => true
      bridge.flush(record)
      await settle()
      assert.deepEqual(answers, [{ id: 'approval-1', outcome: 'allow' }], 'the held approval is answered now')
    } finally { bridge.dispose() }
  })

  it('does not hold an approval when the Host has no probe at all', async () => {
    // An older Host, or a test double providing only the seams the mirror patches,
    // has no `typertGateway`. Reading that absence as "nobody is attached" would
    // hand every approval back on those Hosts; the caller's own default is to run
    // the waterfall and let the ordinary path decide.
    const { bridge, waterfalls, answers } = fixture(undefined, false)
    try {
      bridge.ensureStream(host)
      await settle()
      assert.equal(waterfalls.length, 1, 'the waterfall ran, as it did before this check existed')
      assert.deepEqual(answers, [{ id: 'approval-1', outcome: 'allow' }])
    } finally { bridge.dispose() }
  })

  it('still runs the waterfall when a Client is attached', async () => {
    const { bridge, waterfalls, answers } = fixture(true)
    try {
      bridge.ensureStream(host)
      await settle()
      assert.equal(waterfalls.length, 1)
      assert.deepEqual(answers, [{ id: 'approval-1', outcome: 'allow' }])
    } finally { bridge.dispose() }
  })
})
