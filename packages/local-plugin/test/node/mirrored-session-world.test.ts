/**
 * The services a mirrored Session still reached on this machine.
 *
 * Each adapter here answers one question — "does this call belong to the host?" —
 * for a surface the Remote facades cannot see: a model pick validated against this
 * registry, an approval policy recorded locally whose notice the façade swallows, a
 * remote path handed to this desktop's opener, and a local answer to a question
 * nobody here asked.
 *
 * @module test/mirrored-session-world
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  installMirroredApprovalPolicy,
  installMirroredModelSelection,
  installMirroredPathOpening,
  installMirroredUserQuestionAnswer,
} from '../../src/remote/namespaces.ts'
import { LocalError } from '../../src/errors.ts'

const ANCHOR = 'C:\\Users\\dev\\.dsh\\waypoint\\anchors\\abc'
const REMOTE_PATH = '/srv/project/src'

/**
 * One mirror registry whose forwarding records what this side asked for.
 *
 * `draft: true` models a blank Session: the host cannot be addressed yet, so the
 * service records the choice locally and answers `'draft'`. The adapter has to
 * tell that apart from `'not-mirror'` — the second is the only one that may fall
 * back to the stock method.
 */
function fakeMirrors(options: { readonly mirror?: boolean; readonly draft?: boolean } = {}) {
  const modelForwards: Array<{ sessionId: string; selection: Record<string, unknown> }> = []
  const approvalForwards: Array<{ sessionId: string; policy: string }> = []
  const mirrors: any = {
    modelForwards,
    approvalForwards,
    mirrorFor(sessionId: string) {
      if (options.mirror === false || sessionId !== 'mirror-1') return undefined
      return { hostId: 'host-1', remoteSessionId: options.draft === true ? '' : 'remote-1' }
    },
    installSelection(sessionId: string, selection: Record<string, unknown>) {
      if (this.mirrorFor(sessionId) === undefined) return Promise.resolve(false)
      modelForwards.push({ sessionId, selection })
      return Promise.resolve(true)
    },
    forwardApprovalPolicy(sessionId: string, policy: string) {
      if (this.mirrorFor(sessionId) === undefined) return Promise.resolve('not-mirror')
      if (this.mirrorFor(sessionId).remoteSessionId === '') return Promise.resolve('draft')
      approvalForwards.push({ sessionId, policy })
      return Promise.resolve('forwarded')
    },
    remoteFileContext(path: string) {
      return path.startsWith(ANCHOR) ? { hostId: 'host-1', remoteRoot: REMOTE_PATH, anchor: ANCHOR } : undefined
    },
    ownsMirroredRemotePath(path: string) {
      return path.startsWith('/srv/')
    },
    remotePathClaimants(path: string) {
      return path.startsWith('/srv/') ? ['host-1'] : []
    },
  }
  return mirrors
}

/** Install one adapter over a context that answers only the named services. */
function install(services: Record<string, unknown>, installer: (ctx: any, mirrors: any) => () => void, mirrors: any) {
  const ctx = {
    get: (name: string) => services[name],
    logger: { warn() {}, info() {}, debug() {} },
  }
  return installer(ctx, mirrors)
}

/**
 * One session controller that records which implementation ran.
 *
 * `selectModel` is **synchronous with one parameter**, which is the stock
 * `SessionController` shape: `installMirroredModelSelection` now compares the live
 * method against the pinned shape before it installs anything, so an `async` double
 * with a different arity would leave the adapter uninstalled and every case here
 * asserting against the fake instead of against the forwarder.
 *
 * The other two stay `async` because nothing shape-checks them — the path-opening
 * adapter is name-checked only.
 */
function fakeController() {
  const calls: string[] = []
  return {
    calls,
    selectModel(request: { sessionId: string; provider: string; model: string }) {
      calls.push(`select:${request.sessionId}`)
      return { accepted: true }
    },
    async openWorkspacePath(request: { path: string }, _signal?: AbortSignal) {
      calls.push(`open:${request.path}`)
      return { opened: true }
    },
    async workspacePathApplications(request: { path: string }, _signal?: AbortSignal) {
      calls.push(`applications:${request.path}`)
      return [{ name: 'Editor' }]
    },
  }
}

describe('model selection on a mirrored Session', () => {
  it('forwards the pick instead of validating it against this Host', async () => {
    const controller = fakeController()
    const mirrors = fakeMirrors()
    install({ sessionController: controller }, installMirroredModelSelection, mirrors)
    await controller.selectModel({ sessionId: 'mirror-1', provider: 'remote-only', model: 'remote-model' })
    assert.deepEqual(mirrors.modelForwards, [{
      sessionId: 'mirror-1',
      selection: { provider: 'remote-only', model: 'remote-model' },
    }])
    assert.deepEqual(controller.calls, [], 'the local catalog was never consulted')
  })

  it('keeps the stock behaviour for a local Session', async () => {
    const controller = fakeController()
    const mirrors = fakeMirrors()
    install({ sessionController: controller }, installMirroredModelSelection, mirrors)
    await controller.selectModel({ sessionId: 'local-1', provider: 'p', model: 'm' })
    assert.deepEqual(mirrors.modelForwards, [])
    assert.deepEqual(controller.calls, ['select:local-1'])
  })
})

describe('approval policy on a mirrored Session', () => {
  it('forwards the policy so the host records it and injects its own notice', async () => {
    const approvals = {
      calls: [] as string[],
      setPolicy(_agent: unknown, _policy: string) { this.calls.push('local') },
    }
    const mirrors = fakeMirrors()
    install({ approval: approvals }, installMirroredApprovalPolicy, mirrors)
    approvals.setPolicy({ id: 'mirror-1', session: {} }, 'never')
    assert.deepEqual(mirrors.approvalForwards, [{ sessionId: 'mirror-1', policy: 'never' }])
    assert.deepEqual(approvals.calls, [], 'no local `approval/policy` event is written')
  })

  it('keeps the stock behaviour for a local agent', async () => {
    const approvals = {
      calls: [] as string[],
      setPolicy(_agent: unknown, _policy: string) { this.calls.push('local') },
    }
    const mirrors = fakeMirrors()
    install({ approval: approvals }, installMirroredApprovalPolicy, mirrors)
    approvals.setPolicy({ id: 'local-1', session: {} }, 'ask')
    assert.deepEqual(mirrors.approvalForwards, [])
    assert.deepEqual(approvals.calls, ['local'])
  })
})

describe('opening a path from a mirrored Session', () => {
  it('refuses a path that belongs to a host, naming it', async () => {
    const controller = fakeController()
    const mirrors = fakeMirrors()
    install({ sessionController: controller }, installMirroredPathOpening, mirrors)
    await assert.rejects(
      controller.openWorkspacePath({ path: REMOTE_PATH }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal((error as { isDSHRemoteError?: unknown }).isDSHRemoteError, true)
        assert.match(error.message, /lives on host-1/u)
        return true
      },
    )
    assert.deepEqual(controller.calls, [], 'this desktop opened nothing')
  })

  it('refuses a path below a mirrored anchor', async () => {
    const controller = fakeController()
    const mirrors = fakeMirrors()
    install({ sessionController: controller }, installMirroredPathOpening, mirrors)
    await assert.rejects(controller.openWorkspacePath({ path: `${ANCHOR}\\src` }), /lives on host-1/u)
  })

  it('serves a genuinely local path through the stock opener', async () => {
    const controller = fakeController()
    const mirrors = fakeMirrors()
    install({ sessionController: controller }, installMirroredPathOpening, mirrors)
    await controller.openWorkspacePath({ path: 'C:\\work\\project\\file.ts' })
    assert.deepEqual(controller.calls, ['open:C:\\work\\project\\file.ts'])
  })

  it('offers no applications for a remote path', async () => {
    const controller = fakeController()
    const mirrors = fakeMirrors()
    install({ sessionController: controller }, installMirroredPathOpening, mirrors)
    assert.deepEqual(await controller.workspacePathApplications({ path: REMOTE_PATH }), [])
    assert.deepEqual(controller.calls, [], 'no desktop query ran')
  })
})

describe('answering a question on a mirrored Session', () => {
  it('refuses, because the bridge that forwarded the question holds the wait', () => {
    const questions = {
      calls: [] as string[],
      answer(agent: { id: string }, _callId: string, _answer: unknown) {
        this.calls.push(agent.id)
        return true
      },
    }
    const mirrors = fakeMirrors()
    install({ userQuestions: questions }, installMirroredUserQuestionAnswer, mirrors)
    assert.throws(() => questions.answer({ id: 'mirror-1' }, 'call-1', { answers: [] }), (error: unknown) => {
      assert.ok(error instanceof LocalError)
      assert.equal(error.code, 'mirror/unsupported')
      assert.match(error.message, /bridge/u)
      return true
    })
    assert.deepEqual(questions.calls, [], 'the local inbox never received a reply')
  })

  it('keeps the stock behaviour for a local Session', () => {
    const questions = {
      calls: [] as string[],
      answer(agent: { id: string }, _callId: string, _answer: unknown) {
        this.calls.push(agent.id)
        return true
      },
    }
    const mirrors = fakeMirrors()
    install({ userQuestions: questions }, installMirroredUserQuestionAnswer, mirrors)
    assert.equal(questions.answer({ id: 'local-1' }, 'call-1', { answers: [] }), true)
    assert.deepEqual(questions.calls, ['local-1'])
  })
})
