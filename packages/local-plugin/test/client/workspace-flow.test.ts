/**
 * The parts of the directory-flow integration that run without a browser.
 *
 * Three boundaries are covered here: which slot holes get an occupant and at
 * what rank, the order in which the click fallback recognises the sidebar "+",
 * and the one outcome a confirmed dialog hands back to the flow owner. The
 * dialog's own DOM wiring (modal construction, button state) is deliberately
 * outside this suite — there is no DOM in it — so nothing below should be read
 * as covering the modal itself.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { Context } from '@deepseek-ai/cordis'
import type { DirectoryFlowSlotName } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { RemoteWorkspace } from '@dsh-waypoint/protocol'
import type { HostsApi } from '../../src/client/api.ts'
import type { HostWorkspace } from '../../src/host-api/contract.ts'
import type { Translate } from '../../src/client/locale.ts'
import {
  classifyAddTrigger,
  readAddTriggerSignals,
  runWorkspaceSubmission,
  type AddTriggerElement,
  type SubmissionApi,
} from '../../src/client/workspace-add.ts'
import {
  DIRECTORY_FLOW_SLOTS,
  installWorkspaceDirectoryFlow,
} from '../../src/client/workspace-flow.tsx'

/** Copy lookups resolve to their own key, which is what the assertions compare. */
const t: Translate = key => key

/** One host workspace, in the shape `host/workspaces` answers with. */
function remoteWorkspace(workspaceId: string, localWorkspaceId?: string): HostWorkspace {
  const base: RemoteWorkspace = {
    workspaceId,
    path: '/srv/app',
    title: 'app',
    sessionIds: [],
    archivedSessionCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  return {
    ...base,
    mirror: 'active',
    ...(localWorkspaceId === undefined ? {} : { localWorkspaceId }),
  }
}

/** A host API double that also records the order the dialog reached it in. */
function submissionApi(overrides: Partial<SubmissionApi> = {}): SubmissionApi & { calls: string[] } {
  const calls: string[] = []
  const base: SubmissionApi = {
    createLocalWorkspace: async () => {
      calls.push('local/create')
      return { workspaceId: 'local-1' }
    },
    createWorkspace: async (hostId, input) => {
      calls.push(`remote/create ${hostId} ${input.path}`)
      return remoteWorkspace('remote-1')
    },
    workspaces: async (hostId) => {
      calls.push(`workspaces ${hostId}`)
      return { workspaces: [remoteWorkspace('remote-1', 'local-mirror')] }
    },
    startBlankSession: async (hostId, input) => {
      calls.push(`session ${hostId} ${input.localWorkspaceId ?? ''}`)
      return { localSessionId: 'session-1' }
    },
  }
  return Object.assign({ ...base, ...overrides }, { calls })
}

describe('directory-flow occupant registration', () => {
  const SLOTS: readonly DirectoryFlowSlotName[] = [
    'sidebar.workspaces.directoryFlow',
    'conversation.hero.workspace.directoryFlow',
    'workspace.picker.directoryFlow',
  ]

  /** A slot registry double: `inject` runs at once, as a declared slot would. */
  function harness(fail: readonly string[] = [], occupied: readonly string[] = []) {
    const registrations: { name: string; priority: number | undefined }[] = []
    const warnings: string[] = []
    const ctx = {
      slots: {
        inject: (_name: string, callback: () => () => void) => callback(),
        entries: (name: string) => occupied.includes(name) ? [{ name }] : [],
        register: (options: { name: string; priority?: number }, _component: unknown) => {
          if (fail.includes(options.name)) throw new Error(`slot "${options.name}" registration failed`)
          const entry = { name: options.name, priority: options.priority }
          registrations.push(entry)
          return () => {
            const index = registrations.indexOf(entry)
            if (index >= 0) registrations.splice(index, 1)
          }
        },
      },
      logger: { warn: (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) } },
    } as unknown as Context
    const installation = installWorkspaceDirectoryFlow(ctx, {} as unknown as HostsApi, t)
    return { installation, registrations, warnings }
  }

  it('covers every declared hole with a component at the same shadowing rank', () => {
    const { installation, registrations } = harness()
    assert.deepEqual(registrations.map(entry => entry.name), SLOTS)
    assert.deepEqual(DIRECTORY_FLOW_SLOTS, SLOTS, 'the exported list is what the installer iterates')
    // The registry renders the LOWEST priority, so outranking a stock occupant
    // registered at 0 means a negative rank.
    assert.deepEqual(registrations.map(entry => entry.priority), [-100, -100, -100])
    for (const name of SLOTS) assert.equal(installation.occupies(name), true)
  })

  it('reports an empty hole as unoccupied after dispose', () => {
    const { installation, registrations } = harness()
    installation.dispose()
    assert.deepEqual(registrations, [])
    for (const name of SLOTS) assert.equal(installation.occupies(name), false)
  })

  it('keeps the other holes when one registration fails, and names who holds it', () => {
    const { installation, registrations, warnings } = harness(
      ['sidebar.workspaces.directoryFlow'],
      ['sidebar.workspaces.directoryFlow'],
    )
    assert.deepEqual(registrations.map(entry => entry.name), SLOTS.slice(1))
    assert.equal(installation.occupies('sidebar.workspaces.directoryFlow'), false,
      'a failed hole must leave the click fallback in charge of that surface')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /sidebar\.workspaces\.directoryFlow/)
    assert.match(warnings[0] ?? '', /held by another plugin/)
  })

  it('says the trigger is unreachable when the failed hole is empty', () => {
    const { warnings } = harness(['sidebar.workspaces.directoryFlow'])
    assert.match(warnings[0] ?? '', /empty, so only the click fallback can serve it/)
  })
})

describe('add-trigger fallback signals', () => {
  /** The smallest object that answers the three reads the matcher performs. */
  function button(attributes: {
    shortcut?: string
    label?: string
    icons?: readonly string[]
    hrefs?: readonly string[]
  }): AddTriggerElement {
    return {
      getAttribute: (name) => {
        if (name === 'aria-keyshortcuts') return attributes.shortcut ?? null
        if (name === 'aria-label') return attributes.label ?? null
        return null
      },
      querySelectorAll: (selectors) => {
        if (selectors === 'svg') {
          return (attributes.icons ?? []).map(id => ({
            getAttribute: (name: string) => (name === 'data-icon' ? id : null),
          }))
        }
        return (attributes.hrefs ?? []).map(href => ({
          getAttribute: (name: string) => (name === 'href' ? href : null),
        }))
      },
    }
  }

  it('recognises a button that only advertises the shortcut', () => {
    // The case the fallback exists for: no translated label this build knows.
    assert.equal(classifyAddTrigger(readAddTriggerSignals(button({ shortcut: 'Meta+O' }))), 'shortcut')
    assert.equal(classifyAddTrigger(readAddTriggerSignals(button({ shortcut: 'Control+O' }))), 'shortcut')
    // A user-rebound chord keeps the same trailing key.
    assert.equal(classifyAddTrigger(readAddTriggerSignals(button({ shortcut: 'Alt+Shift+O' }))), 'shortcut')
  })

  it('does not mistake the search chord for the add chord', () => {
    // `session.search` renders in the same header region with its own chord.
    assert.equal(classifyAddTrigger(readAddTriggerSignals(button({ shortcut: 'Control+K' }))), 'none')
  })

  it('falls back to the project-add icon when the label is in another language', () => {
    assert.equal(
      classifyAddTrigger(readAddTriggerSignals(button({ label: 'ワークスペースを追加', icons: ['dsw-icon-project-add-outline-regular'] }))),
      'icon',
    )
    // The medium-weight artwork is the same symbol at another weight.
    assert.equal(
      classifyAddTrigger(readAddTriggerSignals(button({ icons: ['dsw-icon-project-add-outline-medium'] }))),
      'icon',
    )
    // A sprite reference identifies the icon even without `data-icon`.
    assert.equal(
      classifyAddTrigger(readAddTriggerSignals(button({ hrefs: ['#dsw-icon-project-add-outline-regular'] }))),
      'icon',
    )
  })

  it('uses the translated label only as the last resort', () => {
    assert.equal(classifyAddTrigger(readAddTriggerSignals(button({ label: 'Add workspace' }))), 'label')
    assert.equal(classifyAddTrigger(readAddTriggerSignals(button({ label: '添加工作区' }))), 'label')
    assert.equal(classifyAddTrigger(readAddTriggerSignals(button({ label: 'Ajouter un espace de travail' }))), 'none',
      'a language outside the set is exactly what the other layers must cover')
  })

  it('ranks the signals shortcut, then icon, then label', () => {
    assert.equal(
      classifyAddTrigger({ ariaShortcuts: 'Control+O', ariaLabel: 'Add workspace', iconIds: [], iconHrefs: [] }),
      'shortcut',
    )
    assert.equal(
      classifyAddTrigger({ ariaShortcuts: null, ariaLabel: 'Add workspace', iconIds: ['dsw-icon-project-add-outline-regular'], iconHrefs: [] }),
      'icon',
    )
    assert.equal(
      classifyAddTrigger({ ariaShortcuts: null, ariaLabel: 'Add workspace', iconIds: [], iconHrefs: [] }),
      'label',
    )
  })
})

describe('confirmed dialog outcomes', () => {
  const local = { kind: 'local' } as const
  const remote = { kind: 'remote', hostId: 'h1' } as const

  it('hands a local pick to the flow owner instead of creating it here', async () => {
    const api = submissionApi()
    const outcome = await runWorkspaceSubmission({
      api, t, destination: local, path: '/home/me/app', title: 'app', slotOwned: true,
    })
    assert.deepEqual(outcome, { kind: 'local-picked' })
    assert.deepEqual(api.calls, [], 'the slot owner creates the workspace, so this layer must not')
  })

  it('creates a local workspace when no slot owns the dialog', async () => {
    const api = submissionApi()
    const outcome = await runWorkspaceSubmission({
      api, t, destination: local, path: '/home/me/app', title: 'app', slotOwned: false,
    })
    assert.deepEqual(outcome, { kind: 'local-created', workspaceId: 'local-1' })
    assert.deepEqual(api.calls, ['local/create'])
  })

  it('creates on the host, waits for the mirror row, then opens a blank Session', async () => {
    const api = submissionApi()
    const outcome = await runWorkspaceSubmission({
      api, t, destination: remote, path: '/srv/app', title: 'app', slotOwned: true,
    })
    assert.deepEqual(outcome, { kind: 'remote-created', localSessionId: 'session-1' })
    assert.deepEqual(api.calls, ['remote/create h1 /srv/app', 'workspaces h1', 'session h1 local-mirror'])
  })

  it('reports a host failure as one failed outcome with the fallback sentence', async () => {
    const api = submissionApi({
      createWorkspace: async () => { throw new Error('host refused') },
    })
    const outcome = await runWorkspaceSubmission({
      api, t, destination: remote, path: '/srv/app', title: 'app', slotOwned: true,
    })
    assert.deepEqual(outcome, { kind: 'failed', message: 'dialog.createFailed' })
  })

  it('reports a workspace that never mirrors rather than claiming it was adopted', async () => {
    const api = submissionApi({ workspaces: async () => ({ workspaces: [] }) })
    const outcome = await runWorkspaceSubmission({
      api,
      t,
      destination: remote,
      path: '/srv/app',
      title: 'app',
      slotOwned: true,
      mirrorPoll: { attempts: 2, intervalMs: 0 },
    })
    assert.deepEqual(outcome, { kind: 'failed', message: 'dialog.selectedFallback' })
  })

  it('reports a Session failure after a successful create as one failed outcome', async () => {
    const api = submissionApi({
      startBlankSession: async () => { throw new Error('session refused') },
    })
    const outcome = await runWorkspaceSubmission({
      api, t, destination: remote, path: '/srv/app', title: 'app', slotOwned: true,
    })
    assert.deepEqual(outcome, { kind: 'failed', message: 'dialog.createFailed' })
  })
})
