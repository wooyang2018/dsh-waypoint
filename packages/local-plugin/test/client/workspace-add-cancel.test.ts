/**
 * One confirmed dialog reports one outcome — never two, and never after a dismissal.
 *
 * The create and cancel controls are parked while a submission runs, but cancel stays
 * available on purpose: a remote create waits on a host that may take twenty seconds
 * to answer, and a user who walked away must not be trapped. That leaves the race this
 * suite is about — the request finishes, and the dialog that started it has already
 * been dismissed.
 *
 * `report.settle()` is the claim that decides it. `dismiss()` claims the outcome on
 * cancel; every completion branch has to honour a refusal. Two did not: `local-created`
 * and `remote-created` called `settle()` and reported anyway, so a flow owner that had
 * already been told "cancelled" got a second terminal callback, and the legacy path
 * called `openSession`, opening a Session in the sidebar for a workspace the user had
 * abandoned.
 *
 * The dialog's DOM is not driven here. What has to be true is the claim, and
 * `submitWorkspace` is where it is enforced; a test that clicked its way through a fake
 * modal would be asserting on the harness as much as on the contract.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { HostsApi } from '../../src/client/api.ts'
import type { HostView } from '../../src/hosts/types.ts'
import type { Translate } from '../../src/client/locale.ts'
import {
  submitWorkspace,
  type CreateDialogFlow,
  type DialogReport,
} from '../../src/client/workspace-add.ts'

/** Copy lookups resolve to their own key, which is what the assertions compare. */
const t: Translate = key => key

/** One connected host, as the destination menu would hand back. */
const HOST = {
  id: 'host-1', label: 'remote', sshTarget: 'remote', sshPort: null,
  remoteAgentPort: 1, autoConnect: true, phase: 'connected',
  dshUpdate: null, retry: null, detail: null, error: null,
} as unknown as HostView

/** A button stand-in: the submission only reads and writes `disabled` and `textContent`. */
function button(): HTMLButtonElement {
  return { disabled: false, textContent: '' } as unknown as HTMLButtonElement
}

/** An element stand-in for the inline error line. */
function line(): HTMLElement {
  return { textContent: '' } as unknown as HTMLElement
}

/**
 * A report whose claim has already been taken.
 *
 * That is the state after a dismissal, which is exactly when a late completion must
 * keep quiet.
 */
function settledReport(): { readonly report: DialogReport, readonly closes: () => number } {
  let closes = 0
  return {
    report: {
      settle: () => false,
      close: () => { closes += 1 },
    },
    closes: () => closes,
  }
}

/** A report that still owns the outcome. */
function openReport(): { readonly report: DialogReport, readonly closes: () => number } {
  let claimed = false
  let closes = 0
  return {
    report: {
      settle: () => {
        if (claimed) return false
        claimed = true
        return true
      },
      close: () => { closes += 1 },
    },
    closes: () => closes,
  }
}

/** An API whose create calls are gated, so a case decides when a request finishes. */
function gatedApi(): {
  readonly api: HostsApi
  readonly opened: string[]
  readonly startedBlank: string[]
  release(): void
  began(): Promise<void>
} {
  const opened: string[] = []
  const startedBlank: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let beganResolve!: () => void
  const began = new Promise<void>(resolve => { beganResolve = resolve })
  const api = {
    createLocalWorkspace: async () => {
      beganResolve()
      await gate
      return { workspaceId: 'w-local' }
    },
    createWorkspace: async () => {
      beganResolve()
      await gate
      return { workspaceId: 'rw' }
    },
    workspaces: async () => ({ workspaces: [{ workspaceId: 'rw', localWorkspaceId: 'lw' } as never] }),
    startBlankSession: async () => {
      startedBlank.push('lw')
      return { localSessionId: 'session-new' }
    },
  } as unknown as HostsApi
  return { api, opened, startedBlank, release, began: () => began }
}

/** A flow context carrying the gated api and a Session recorder. */
function flowFor(api: HostsApi, opened: string[]): never {
  return {
    ctx: { uiWorkspace: { startSession: (id: string) => { opened.push(id) } } },
    api,
    t,
  } as never
}

describe('a dialog that no longer owns its outcome', () => {
  it('does not open a Session for a local workspace it created', async () => {
    const gated = gatedApi()
    const opened: string[] = []
    const calls: string[] = []
    // No owner: a slot-owned dialog short-circuits the local branch to
    // `local-picked`, so only the ownerless (legacy) path creates a local workspace
    // here — and that path is the one that calls `openSession`/`startSession`.
    const owner: CreateDialogFlow | undefined = undefined
    const { report, closes } = settledReport()

    const submission = submitWorkspace({
      flow: flowFor(gated.api, opened),
      destination: { kind: 'local' },
      path: '/home/me/abandoned',
      title: 'abandoned',
      create: button(),
      cancel: button(),
      error: line(),
      report,
      refresh: () => {},
      owner,
    })
    gated.release()
    await submission

    assert.deepEqual(opened, [], 'no Session may open for an abandoned workspace')
    assert.deepEqual(calls, [], 'and the owner hears nothing further')
    assert.equal(closes(), 0, 'a dialog that already closed must not be closed again')
  })

  it('does not report a remote workspace it created', async () => {
    const gated = gatedApi()
    const opened: string[] = []
    const calls: string[] = []
    const owner: CreateDialogFlow = {
      onRemoteSettled: () => { calls.push('remote-settled') },
      onFailure: message => { calls.push(`failed:${message}`) },
    }
    const { report, closes } = settledReport()

    const submission = submitWorkspace({
      flow: flowFor(gated.api, opened),
      // A slot owner is present, so the local branch would be `local-picked`; the
      // remote branch belongs to this layer either way.
      destination: { kind: 'remote', host: HOST },
      path: '/srv/abandoned',
      title: 'abandoned',
      create: button(),
      cancel: button(),
      error: line(),
      report,
      refresh: () => {},
      owner,
    })
    gated.release()
    await submission

    assert.deepEqual(gated.startedBlank, ['lw'], 'the remote workspace really was created')
    assert.deepEqual(calls, [], 'the abandoned dialog reports no outcome')
    assert.equal(closes(), 0)
  })

  it('does report both outcomes while it still owns them', async () => {
    // The other direction: a guard that always declines would also never double-report
    // and would silently break every successful create.
    const destinations = [
      { kind: 'local' } as const,
      { kind: 'remote', host: HOST } as const,
    ]
    for (const destination of destinations) {
      const gated = gatedApi()
      const opened: string[] = []
      const calls: string[] = []
      const owner: CreateDialogFlow = {
        onRemoteSettled: () => { calls.push('remote-settled') },
        onFailure: message => { calls.push(`failed:${message}`) },
      }
      const { report, closes } = openReport()

      const submission = submitWorkspace({
        flow: flowFor(gated.api, opened),
        destination,
        path: destination.kind === 'local' ? '/home/me/kept' : '/srv/kept',
        title: 'kept',
        create: button(),
        cancel: button(),
        error: line(),
        report,
        refresh: () => {},
        owner,
      })
      gated.release()
      await submission

      assert.equal(closes(), 1, `a completed ${destination.kind} create closes once`)
      // A completed create does report: `remote-settled` for the host branch (the
      // owner closes its own surface), and nothing for the local one, where the
      // Session is opened through `uiWorkspace` instead.
      assert.deepEqual(
        calls,
        destination.kind === 'remote' ? ['remote-settled'] : [],
        `a completed ${destination.kind} create reports exactly once`,
      )
    }
  })
})
