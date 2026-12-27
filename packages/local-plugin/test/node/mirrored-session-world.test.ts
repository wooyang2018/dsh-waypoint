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
      return Promise.resolve({ selected: selection as { provider: string; model: string } })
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
    remoteContextForRemotePath(path: string, hostId: string) {
      return hostId === 'host-1' && path.startsWith('/srv/')
        ? { hostId: 'host-1', remoteRoot: '/srv/project', anchor: ANCHOR }
        : undefined
    },
    mintedContextForPath() {
      return undefined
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
 * The desktop opener lives on its own service (`desktopFiles`), with the same
 * two-argument async shape as the pinned `DesktopFiles` class.
 */
function fakeController() {
  const calls: string[] = []
  return {
    calls,
    selectModel(request: { sessionId: string; provider: string; model: string }) {
      calls.push(`select:${request.sessionId}`)
      return { accepted: true }
    },
  }
}

/**
 * The host-level desktop-files surface as the native opener exposes it: both
 * methods are two-argument async Remotes, and each records that the stock
 * implementation actually ran.
 */
function fakeDesktopFiles() {
  const calls: string[] = []
  return {
    calls,
    async open(request: { readonly path: string; readonly action?: 'reveal'; readonly application?: string }, _signal?: AbortSignal) {
      calls.push(`open:${request.action ?? 'default'}:${request.application ?? ''}:${request.path}`)
      return { opened: true }
    },
    async applications(request: { readonly path: string }, _signal?: AbortSignal) {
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

describe('opening a path through the host desktop-files service', () => {
  it('refuses to open a path owned by a mirrored host, naming it, and runs no stock opener', async () => {
    const desktop = fakeDesktopFiles()
    const mirrors = fakeMirrors()
    install({ desktopFiles: desktop }, installMirroredPathOpening, mirrors)
    await assert.rejects(
      desktop.open({ path: REMOTE_PATH, action: 'reveal' }, new AbortController().signal),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal((error as { isDSHRemoteError?: unknown }).isDSHRemoteError, true)
        assert.equal((error as { code?: unknown }).code, 'gateway/bad-request')
        assert.match(error.message, /lives on host-1/u)
        return true
      },
    )
    assert.deepEqual(desktop.calls, [], 'neither the native opener nor the filesystem verification ran')
  })

  it('refuses an application query for a mirrored host path with the same named refusal', async () => {
    // An empty list would read as "this file has no associated applications"; the
    // honest answer is that the file is not on this machine at all.
    const desktop = fakeDesktopFiles()
    const mirrors = fakeMirrors()
    install({ desktopFiles: desktop }, installMirroredPathOpening, mirrors)
    await assert.rejects(
      desktop.applications({ path: REMOTE_PATH }, new AbortController().signal),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal((error as { isDSHRemoteError?: unknown }).isDSHRemoteError, true)
        assert.match(error.message, /lives on host-1/u)
        return true
      },
    )
    assert.deepEqual(desktop.calls, [], 'no native association query ran')
  })

  it('refuses the mirror anchor itself and paths below it', async () => {
    const desktop = fakeDesktopFiles()
    const mirrors = fakeMirrors()
    install({ desktopFiles: desktop }, installMirroredPathOpening, mirrors)
    await assert.rejects(desktop.open({ path: ANCHOR }, new AbortController().signal), /lives on host-1/u)
    await assert.rejects(desktop.open({ path: `${ANCHOR}\\src` }, new AbortController().signal), /lives on host-1/u)
    await assert.rejects(desktop.applications({ path: `${ANCHOR}/src/file.ts` }, new AbortController().signal), /lives on host-1/u)
    assert.deepEqual(desktop.calls, [])
  })

  it('serves genuinely local open and application queries through the stock methods unchanged', async () => {
    const desktop = fakeDesktopFiles()
    const mirrors = fakeMirrors()
    install({ desktopFiles: desktop }, installMirroredPathOpening, mirrors)
    const signal = new AbortController().signal
    assert.deepEqual(await desktop.open({ path: 'C:\\work\\project\\file.ts' }, signal), { opened: true })
    assert.deepEqual(await desktop.open({ path: '/home/me/report.pdf', application: 'org.gnome.Evince' }, signal), { opened: true })
    assert.deepEqual(await desktop.applications({ path: 'C:\\work\\project\\file.ts' }, signal), [{ name: 'Editor' }])
    assert.deepEqual(desktop.calls, [
      'open:default::C:\\work\\project\\file.ts',
      'open:default:org.gnome.Evince:/home/me/report.pdf',
      'applications:C:\\work\\project\\file.ts',
    ])
  })

  it('refuses a remote path claimed by two hosts rather than guessing one', async () => {
    const desktop = fakeDesktopFiles()
    const mirrors = fakeMirrors()
    mirrors.remotePathClaimants = () => ['host-1', 'host-2']
    install({ desktopFiles: desktop }, installMirroredPathOpening, mirrors)
    await assert.rejects(
      desktop.open({ path: REMOTE_PATH }, new AbortController().signal),
      /lives on a mirrored host; open it there/u,
    )
    assert.deepEqual(desktop.calls, [])
  })

  it('leaves the service unpatched and warns when its methods no longer have the stock shape', async () => {
    const desktop = fakeDesktopFiles()
    const flat = { ...desktop, open: async (_path: string) => ({ opened: true }) }
    const stockOpen = flat.open
    const stockApplications = flat.applications
    const warnings: string[] = []
    const ctx = { get: (name: string) => (name === 'desktopFiles' ? flat : undefined), logger: { warn: (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) } } }
    installMirroredPathOpening(ctx as never, fakeMirrors() as never)
    assert.ok(warnings.some(line => /changed shape/u.test(line)), `expected a shape warning, got ${warnings.join(' | ')}`)
    assert.equal(flat.open, stockOpen, 'the wrongly shaped service is not replaced')
    assert.equal(flat.applications, stockApplications, 'no partial install of the other method')
    // The untouched stock method still answers for a remote path: the refusal is
    // inactive and the warning above is the only signal.
    await flat.applications({ path: REMOTE_PATH }, new AbortController().signal)
    assert.ok(desktop.calls.some(line => line.startsWith('applications:')), 'the stock implementation ran')
  })

  it('restores both stock methods when the adapter is disposed', async () => {
    const desktop = fakeDesktopFiles()
    const before = { open: desktop.open, applications: desktop.applications }
    const restore = install({ desktopFiles: desktop }, installMirroredPathOpening, fakeMirrors())
    assert.notEqual(desktop.open, before.open)
    assert.notEqual(desktop.applications, before.applications)
    restore()
    assert.equal(desktop.open, before.open)
    assert.equal(desktop.applications, before.applications)
  })

  it('does nothing when the Host mounts no desktop-files service', () => {
    const mirrors = fakeMirrors()
    assert.doesNotThrow(() => install({}, installMirroredPathOpening, mirrors))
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
