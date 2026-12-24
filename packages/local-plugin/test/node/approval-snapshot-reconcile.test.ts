/**
 * Closing cards a reconnected approval stream proves the host no longer holds.
 *
 * An approval answered by the browser is closed by `noteAnswered`, driven by the
 * replayed `approval/decided` audit event. A host restart is different: it empties
 * the in-memory pending table without writing `approval/decided`, so that replay
 * never arrives and an approval card left on screen would wait for an answer the
 * host rejects as `not pending`. The reconnected stream's closing `snapshot` names
 * what the host still holds, which is the only frame that makes the loss visible.
 *
 * These cases drive the real `ApprovalBridge` over a scripted stream. A local
 * waterfall holds a pending card until the case answers it (the way a native
 * approval UI resolves the waterfall) or a snapshot aborts its signal; the bridge
 * then posts the outcome, or stays silent when the host already dropped the request.
 *
 * @module test/approval-snapshot-reconcile
 */

import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import type { RemoteApprovalFrame } from '@dsh-waypoint/protocol'
import { describe, it } from 'node:test'

import { ApprovalBridge } from '../../src/mirror/approval-bridge.ts'
import type { HostView } from '../../src/hosts/types.ts'
import type { MirrorRecord, MirrorRuntime } from '../../src/mirror/types.ts'
import type { RemoteHostsService } from '../../src/service.ts'

const hostA = { id: 'host-a' } as unknown as HostView
const hostB = { id: 'host-b' } as unknown as HostView

/** A runtime for one host, with the mutable sets the bridge writes. */
function runtimeForHost(hostId: string): MirrorRuntime & {
  expiredApprovals: Set<string>
  remoteAnswered: Set<string>
} {
  return {
    record: {
      hostId,
      remoteSessionId: 'remote-session',
      localSessionId: `local-${hostId}`,
      anchor: '/anchor/project',
    } as unknown as MirrorRecord,
    agent: {},
    stopped: false,
    expiredApprovals: new Set<string>(),
    remoteAnswered: new Set<string>(),
  } as unknown as MirrorRuntime & { expiredApprovals: Set<string>; remoteAnswered: Set<string> }
}

/** One pending local card: a click resolves the waterfall, an abort rejects it. */
interface Card {
  readonly aborted: () => boolean
  readonly click: (outcome: string) => void
}

/**
 * One bridge whose local waterfall opens a pending card per tool call.
 *
 * @param frames - scripted approval stream per host, each ending in an open promise.
 */
function fixture(frames: Readonly<Record<string, readonly RemoteApprovalFrame[]>>) {
  const ctx = new Context()
  ctx.provide('typertGateway', { hasLiveClient: () => true })
  const debug: string[] = []
  ctx.logger.warn = (...args: unknown[]) => { debug.push(args.map(String).join(' ')) }
  ctx.logger.debug = (...args: unknown[]) => { debug.push(args.map(String).join(' ')) }
  const hosts = new Map([
    ['host-a', runtimeForHost('host-a')],
    ['host-b', runtimeForHost('host-b')],
  ])
  const cards = new Map<string, Card>()
  ;(ctx as unknown as { waterfall: unknown }).waterfall = async (
    _target: unknown,
    _event: unknown,
    request: { signal: AbortSignal; callId?: string },
    _next: unknown,
  ) => new Promise<string>((resolve, reject) => {
    cards.set(request.callId!, {
      aborted: () => request.signal.aborted,
      click: outcome => { resolve(outcome) },
    })
    request.signal.addEventListener('abort', () => {
      reject(new Error('the card was closed'))
    }, { once: true })
  })
  const answers: Array<{ hostId: string; id: string; outcome: unknown }> = []
  const hostsService = {
    supportsAgent: () => true,
    followApprovals: async function* (hostId: string): AsyncGenerator<RemoteApprovalFrame> {
      for (const frame of frames[hostId] ?? []) yield frame
      await new Promise(() => {})
    },
    answerApproval: (hostId: string, id: string, outcome: unknown) => {
      answers.push({ hostId, id, outcome })
      return Promise.resolve()
    },
  } as unknown as RemoteHostsService
  const bridge = new ApprovalBridge({
    ctx,
    hosts: hostsService,
    runtimeFor: (hostId: string, remoteSessionId: string) =>
      remoteSessionId === 'remote-session' ? hosts.get(hostId) : undefined,
    recordFor: (hostId: string, remoteSessionId: string) =>
      remoteSessionId === 'remote-session' ? hosts.get(hostId)?.record : undefined,
    workspaceRemovedForAnchor: () => false,
    isSessionVisible: () => true,
  })
  return { bridge, cards, answers, debug, hosts }
}

const ask = (id: string, callId: string): RemoteApprovalFrame => ({
  type: 'request',
  request: { id, sessionId: 'remote-session', toolName: 'bash', callId },
})
const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve))
}

describe('approval snapshot reconciliation', () => {
  it('closes a card the restarted host forgot, without posting an answer', async () => {
    const f = fixture({ 'host-a': [ask('approval-1', 'call-1'), { type: 'snapshot', pending: [] }] })
    try {
      f.bridge.ensureStream(hostA)
      await settle()
      assert.equal(f.cards.get('call-1')?.aborted(), true, 'the request opened the card and the empty snapshot closed it')
      assert.deepEqual(f.answers, [], 'a lost approval is not a user decision')
      assert.equal(f.hosts.get('host-a')!.expiredApprovals.size, 0, 'the silent marker was consumed by the dispatch tail')
      assert.ok(f.debug.some(line => line.includes('no longer pending')), 'the card closed as a silent reconcile')
      assert.ok(f.debug.some(line => line.includes('closing the local card without an answer')), 'the tail skipped the POST')
    } finally { f.bridge.dispose() }
  })

  it('keeps a card the snapshot still names and lets the local answer reach the host', async () => {
    const f = fixture({ 'host-a': [ask('approval-2', 'call-2'), { type: 'snapshot', pending: ['approval-2'] }] })
    try {
      f.bridge.ensureStream(hostA)
      await settle()
      const card = f.cards.get('call-2')
      assert.ok(card !== undefined, 'the request opened a card')
      assert.equal(card.aborted(), false, 'the host still holds it')
      card.click('allowed-once')
      await settle()
      assert.deepEqual(f.answers, [{ hostId: 'host-a', id: 'approval-2', outcome: 'allowed-once' }])
      assert.equal(f.hosts.get('host-a')!.expiredApprovals.size, 0)
    } finally { f.bridge.dispose() }
  })

  it('still closes an answered card through noteAnswered without posting an answer', async () => {
    const f = fixture({ 'host-a': [ask('approval-4', 'call-4')] })
    const runtime = f.hosts.get('host-a')!
    try {
      f.bridge.ensureStream(hostA)
      await settle()
      const card = f.cards.get('call-4')
      assert.ok(card !== undefined)
      assert.equal(card.aborted(), false)
      f.bridge.noteAnswered(runtime, 'call-4')
      await settle()
      assert.equal(card.aborted(), true, 'the answered card closes')
      assert.equal(runtime.remoteAnswered.size, 0, 'the marker was consumed by the dispatch tail')
      assert.deepEqual(f.answers, [], 'the browser already holds the decision')
    } finally { f.bridge.dispose() }
  })

  it('leaves another host\'s card alone when one host reports an empty snapshot', async () => {
    // The snapshot is per host: a second host's open card must survive a replay
    // that only speaks about the first one.
    const f = fixture({
      'host-a': [ask('approval-a', 'call-a'), { type: 'snapshot', pending: [] }],
      'host-b': [ask('approval-b', 'call-b')],
    })
    try {
      f.bridge.ensureStream(hostB)
      await settle()
      f.bridge.ensureStream(hostA)
      await settle()
      assert.equal(f.cards.get('call-a')?.aborted(), true, 'host-a forgot its approval')
      assert.equal(f.cards.get('call-b')?.aborted(), false, 'host-b still holds its approval')
      assert.equal(f.hosts.get('host-b')!.expiredApprovals.size, 0, 'host-b\'s runtime was not marked')
    } finally { f.bridge.dispose() }
  })
})
