import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { loadClientBundle } from '../support/client-bundle-fixture.ts'
import { requireClientBundle } from '../support/client-bundle-guard.ts'

// Before any case runs: a stale bundle is an environment problem, and the nineteen
// failures it used to produce were one message repeated, not nineteen broken cases.
await requireClientBundle()

async function panel(surfaces: Record<string, unknown>) {
  const loaded = await loadClientBundle(surfaces)
  const exports = loaded.factory(specifier => {
    if (specifier === 'react') return React
    if (specifier === 'react/jsx-runtime') return jsxRuntime
    throw new Error(`unexpected external: ${specifier}`)
  })
  let component!: React.ComponentType<{ api: object; t(key: string): string }>
  const ctx = {
    effect: (callback: () => unknown) => callback(), on: () => () => {},
    locale: { register: () => () => {}, bind: () => (key: string) => key },
    inject: (_keys: string[], callback: (ctx: unknown) => void) => callback(ctx),
    slots: {
      inject: (_key: string, callback: () => unknown) => callback(),
      // Keep only the Settings section: the plugin also contributes a composer
      // model-menu group, and this fixture wants the panel component alone.
      register: (options: { name?: string }, entry: typeof component) => {
        if (options.name === 'settings.section') component = entry
        return () => {}
      },
    },
  }
  ;(exports.apply as (ctx: unknown) => void)(ctx)
  return component
}

async function harness(options: {
  phase?: string
  workspaces?: object[]
  capabilities?: string[]
  modelSource?: 'proxy' | 'direct'
  catalog?: object
  /** Per-workspace all-session responses; an array supplies successive calls. */
  sessions?: Record<string, object | object[]>
  /** When set, the workspace-sessions read rejects with this error. */
  failWorkspaceSessions?: Error
  /** When set, archiving rejects with this error. */
  failArchive?: Error
  /** When set, the next unarchive call rejects with this error. */
  failUnarchive?: Error
  /**
   * Hold `syncHost` open until the returned release is called.
   *
   * The busy slot only exists while a request is in flight, and every other
   * action in this fixture answers on the next microtask — so a case about "what
   * happens while the page is busy" needs one request it can keep open.
   */
  holdSync?: boolean
} = {}) {
  const focus: Array<() => void> = []
  const intervals: Array<() => void> = []
  let releaseSync: (() => void) | undefined
  const syncGate = new Promise<void>(resolve => { releaseSync = resolve })
  const component = await panel({
    HTMLStyleElement: Object,
    window: {
      setInterval: (callback: () => void) => { intervals.push(callback); return intervals.length },
      clearInterval() {}, setTimeout: () => 0,
      addEventListener: (event: string, callback: () => void) => { if (event === 'focus') focus.push(callback) }, removeEventListener() {},
    },
    document: {
      getElementById: () => ({}), addEventListener() {}, removeEventListener() {},
      createElement: () => ({ dataset: {}, textContent: '', remove() {}, setAttribute() {}, style: {} }),
      head: { appendChild() {} },
      // `showToast` appends its node here; without it a row action would throw in
      // this DOM-less harness instead of exercising the handler.
      body: { append() {} },
    },
  })
  let resolve!: (value: { workspaces: object[] }) => void
  let reject!: (error: Error) => void
  let calls = 0
  const host = {
    id: 'fixture-host', label: 'Fixture host', sshTarget: 'example-host', phase: options.phase ?? 'connected',
    dshUpdate: null, retry: null, detail: null, error: null,
    // The segmented control only arms a change that differs from this value.
    modelSource: options.modelSource ?? 'proxy',
    hostInfo: options.capabilities === undefined
      ? null
      : { capabilities: options.capabilities },
  }
  /** Workspace and session actions the panel asked for, in order. */
  const actions: string[] = []
  /** How many times the panel asked for a host's model catalogue. */
  let catalogCalls = 0
  const sessionCallCounts = new Map<string, number>()
  const api = {
    createWorkspace: async (hostId: string, input: { path: string }) => {
      actions.push(`create:${hostId}:${input.path}`)
      return {}
    },
    setModelSource: async (hostId: string, source: string) => {
      actions.push(`source:${hostId}:${source}`)
    },
    removeHost: async (hostId: string) => { actions.push(`remove:${hostId}`) },
    modelCatalog: async () => {
      catalogCalls += 1
      return options.catalog ?? { groups: [], failures: [] }
    },
    syncHost: async (hostId: string) => {
      actions.push(`sync:${hostId}`)
      if (options.holdSync === true) await syncGate
      return {
        workspaces: 2, rebuiltWorkspaces: 2, sessions: 3, rebuiltSessions: 3,
        skipped: { removedWorkspaces: 1, hiddenWorkspaces: 0 },
      }
    },
    renameWorkspace: async (hostId: string, workspaceId: string, title: string) => {
      actions.push(`rename:${hostId}:${workspaceId}:${title}`)
      return { workspaceId, title }
    },
    deleteWorkspace: async (hostId: string, workspaceId: string) => {
      actions.push(`delete:${hostId}:${workspaceId}`)
      return { deleted: true }
    },
    restoreMirror: async (hostId: string, workspaceId: string) => {
      actions.push(`restore:${hostId}:${workspaceId}`)
      return {
        workspaces: 1, rebuiltWorkspaces: 1, sessions: 1, rebuiltSessions: 1,
        skipped: { removedWorkspaces: 0, hiddenWorkspaces: 0 },
      }
    },
    workspaceSessions: async (hostId: string, workspaceId: string) => {
      actions.push(`sessions:${hostId}:${workspaceId}`)
      if (options.failWorkspaceSessions !== undefined) throw options.failWorkspaceSessions
      const configured = options.sessions?.[workspaceId]
      const results = Array.isArray(configured) ? configured : configured === undefined ? [] : [configured]
      const call = sessionCallCounts.get(workspaceId) ?? 0
      sessionCallCounts.set(workspaceId, call + 1)
      return results[Math.min(call, results.length - 1)] ?? { workspaceId, path: '/srv/project', title: 'project', sessions: [] }
    },
    archiveWorkspaceSession: async (hostId: string, sessionId: string) => {
      actions.push(`archive:${hostId}:${sessionId}`)
      if (options.failArchive !== undefined) throw options.failArchive
      return { archived: true as const, shadow: 'deleted' as const }
    },
    unarchiveSession: async (hostId: string, sessionId: string) => {
      actions.push(`unarchive:${hostId}:${sessionId}`)
      if (options.failUnarchive !== undefined) throw options.failUnarchive
      return { unarchived: true as const, rebuild: 'rebuilt' as const, localSessionId: 'session-remirrored' }
    },
    startBlankSession: async (hostId: string, input: { workspaceId?: string }) => {
      actions.push(`session:${hostId}:${input.workspaceId ?? ''}`)
      return { localSessionId: 'session-new' }
    },
    openSession: (sessionId: string) => { actions.push(`open:${sessionId}`) },
    state: async () => ({ hosts: [{ ...host }], mirroredWorkspaceIds: [], mirroredWorkspaces: [] }),
    workspaces: () => {
      calls++
      // Bound a regression's render loop so a failed test cannot hang the suite.
      if (calls > 8) throw new Error('workspace request loop')
      return new Promise<{ workspaces: object[] }>((done, fail) => { resolve = done; reject = fail })
    },
  }
  let renderer!: ReactTestRenderer
  await act(async () => { renderer = create(React.createElement(component, { api, t: key => key })) })
  const click = async (label: string) => {
    await act(async () => { renderer.root.findAllByType('button').find(button => button.children.includes(label))!.props.onClick() })
  }
  /** Open or close the host summary row; its detail region holds the actions. */
  const toggleRow = async () => {
    // Re-query each time: the row's handler closes over the current expansion
    // state, so a stale node would keep toggling the same way.
    const row = renderer.root.findAll(node =>
      node.props?.className === 'dshwp-host-toggle' && typeof node.props?.onClick === 'function')[0]
    await act(async () => { row?.props.onClick({ preventDefault() {} }) })
  }
  /** Open the workspace action menu of the last listed row. */
  const openWorkspaceMenu = async () => {
    // The host row has its own menu with the same trigger, and it renders first;
    // the workspace rows follow it in document order.
    const trigger = renderer.root.findAll(node =>
      node.props?.['aria-haspopup'] === 'menu' && typeof node.props?.onClick === 'function').at(-1)
    assert.ok(trigger !== undefined, 'the row must offer its action menu')
    await act(async () => { trigger.props.onClick({ stopPropagation() {} }) })
  }
  /** Toggle the workspace row at an index (0-based) in the Workspaces card. */
  const toggleWorkspace = async (index = 0) => {
    const toggles = renderer.root.findAll(node =>
      node.props?.className !== undefined
      && String(node.props.className).includes('dshwp-workspace-toggle')
      && typeof node.props?.onClick === 'function')
    assert.ok(toggles[index] !== undefined, 'the workspace row must offer a toggle')
    await act(async () => { toggles[index]!.props.onClick({ stopPropagation() {} }) })
  }
  /** Read the `aria-expanded` state of one workspace toggle. */
  const toggleExpanded = (index = 0): boolean | undefined => renderer.root.findAll(node =>
    node.props?.className !== undefined
    && String(node.props.className).includes('dshwp-workspace-toggle')
    && typeof node.props?.onClick === 'function')[index]?.props['aria-expanded']
  /** Open the host row's own overflow menu. */
  const openHostActions = async () => {
    const trigger = renderer.root.findAll(node =>
      node.props?.['aria-haspopup'] === 'menu' && typeof node.props?.onClick === 'function')[0]
    assert.ok(trigger !== undefined, 'the host row must offer its action menu')
    await act(async () => { trigger.props.onClick({ stopPropagation() {} }) })
  }

  return {
    actions,
    calls: () => calls,
    catalogCalls: () => catalogCalls,
    rendered: () => JSON.stringify(renderer.toJSON()),
    /** Expand or fold the remote model catalogue. */
    async toggleModels() {
      // Found by class, not by `aria-expanded`: the row's own overflow menu
      // trigger carries that attribute too and reads the event it is given.
      const toggle = renderer.root.findAllByType('button')
        .find(button => button.props.className === 'dshwp-models-toggle')
      assert.ok(toggle !== undefined, 'the model section must offer a disclosure')
      await act(async () => { toggle.props.onClick({}) })
    },
    click,
    toggleRow,
    openHostActions,
    openWorkspaceMenu,
    toggleWorkspace,
    toggleExpanded,
    /** The button carrying this visible label, for state assertions. */
    buttonByLabel: (label: string) => renderer.root.findAllByType('button')
      .find(button => button.children.includes(label)),
    async addWorkspace() {
      await act(async () => { renderer.root.findAllByType('input').find(input => input.props.placeholder === 'settings.workspacePathPlaceholder')!.props.onChange({ target: { value: '/srv/another-project' } }) })
      await click('settings.addWorkspace')
    },
    /** Type a path and press Enter in the field, which is the keyboard route. */
    async addWorkspaceByEnter(path = '/srv/another-project') {
      const input = renderer.root.findAllByType('input')
        .find(node => node.props.placeholder === 'settings.workspacePathPlaceholder')!
      await act(async () => {
        input.props.onChange({ target: { value: path } })
      })
      const field = renderer.root.findAllByType('input')
        .find(node => node.props.placeholder === 'settings.workspacePathPlaceholder')!
      await act(async () => { field.props.onKeyDown({ key: 'Enter', preventDefault() {} }) })
    },
    async poll() { await act(async () => { intervals.forEach(callback => callback()); focus.forEach(callback => callback()) }) },
    async flush() { await act(async () => { await Promise.resolve() }) },
    /** Let a held `syncHost` answer. */
    async releaseSync() { await act(async () => { releaseSync?.() }) },
    async succeed(next?: object[]) { await act(async () => { resolve({ workspaces: next ?? options.workspaces ?? [] }) }) },
    async fail() { await act(async () => { reject(new Error('fixture request failed')) }) },
    async dispose() {
      await act(async () => { renderer.unmount() })
    },
  }
}

describe('workspace loading in the real React panel', () => {
  it('keeps one request in flight across effect rerenders and host polling', async () => {
    const test = await harness()
    try {
      await test.toggleRow()
      assert.equal(test.calls(), 1)
      await test.poll()
      assert.equal(test.calls(), 1)
      await test.succeed()
      await test.poll()
      assert.equal(test.calls(), 1)
    } finally { await test.dispose() }
  })

  it('refreshes after adding a workspace even when an older listing is still pending', async () => {
    const test = await harness()
    try {
      await test.toggleRow()
      await test.addWorkspace()
      assert.equal(test.calls(), 1)
      await test.succeed()
      assert.equal(test.calls(), 2, 'workspace creation must request a fresh listing after the older one completes')
      await test.succeed()
    } finally { await test.dispose() }
  })

  it('allows a new workspace request after a failure through the card refresh button', async () => {
    const test = await harness()
    try {
      await test.fail()
      await test.poll()
      // A failed listing is not cached as "no workspaces", and it does not
      // re-request on every poll either: one dropped request must not become a
      // permanent claim that the host has none, nor a request storm.
      assert.equal(test.calls(), 1)
      // The Workspaces card's refresh button is the explicit retry.
      await test.click('settings.workspacesRefresh')
      assert.equal(test.calls(), 2)
      await test.succeed()
      await test.click('settings.workspacesRefresh')
      assert.equal(test.calls(), 3)
      await test.succeed()
    } finally { await test.dispose() }
  })

  it('names a failed listing as unread instead of calling the host disconnected', async () => {
    const test = await harness()
    try {
      await test.toggleRow()
      await test.fail()
      const rendered = test.rendered()
      assert.ok(rendered.includes('settings.workspacesUnavailable'),
        'a connected host whose listing failed must say the listing failed')
      assert.equal(rendered.includes('error.hostNotConnected'), false,
        'the disconnected sentence is reserved for the host phase itself')
    } finally { await test.dispose() }
  })

  it('asks for a connection instead of pretending to read workspaces', async () => {
    const test = await harness({ phase: 'idle' })
    try {
      await test.toggleRow()
      const rendered = test.rendered()
      assert.ok(rendered.includes('settings.workspacesNeedConnection'),
        'an idle host states what has to happen before a listing can exist')
      assert.equal(rendered.includes('settings.readingWorkspaces'), false,
        'nothing is in flight, so "reading…" would describe a request that does not exist')
      assert.equal(test.calls(), 0, 'and no request is attempted')
    } finally { await test.dispose() }
  })

  it('does not start a second create when Enter is pressed while the page is busy', async () => {
    // The report put this defect in the dialog; it was here. The add button is
    // `disabled={busy !== null}`, but the path field cannot be — a disabled input
    // loses what the user is typing — and its Enter handler calls `add()`
    // directly. `add()` only checked for an empty path, so Enter during any row
    // action created a workspace concurrently, overwrote the first action's busy
    // key, and the first action's `finally` then unlocked the page while the
    // create was still running. The button's `disabled` was a visual convention
    // the handler did not share.
    const test = await harness({ workspaces: [row()], holdSync: true })
    try {
      await test.toggleRow()
      await test.succeed()
      // Park the page with a sync that is deliberately still open.
      await test.click('settings.syncToLocal')
      await test.click('settings.syncToLocalProceed')
      assert.deepEqual(test.actions, ['sync:fixture-host'], 'one action is in flight')

      // Every field and button is still rendered; only the button is disabled.
      assert.equal(test.buttonByLabel('settings.addWorkspace')?.props.disabled, true,
        'the button is greyed while the page is busy')
      await test.addWorkspaceByEnter()
      assert.deepEqual(test.actions, ['sync:fixture-host'],
        'the keyboard route must be gated by the same busy slot the button is, '
          + 'otherwise a second create runs against a registration the first action is touching')
    } finally {
      await test.releaseSync()
      await test.succeed()
      await test.dispose()
    }
  })
})

/** One workspace row as `host/workspaces` now returns it. */
function row(overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: 'w1',
    path: '/srv/project',
    title: 'project',
    sessionIds: ['s1'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    mirror: 'active',
    localWorkspaceId: 'local-w1',
    ...overrides,
  }
}

describe('workspace rows in the real React panel', () => {
  it('renders the archived count beside the visible one and never claims it is included', async () => {
    const test = await harness({
      workspaces: [row({ sessionIds: ['s1'], archivedSessionCount: 2 })],
    })
    try {
      await test.toggleRow()
      await test.succeed()
      const rendered = test.rendered()
      assert.ok(rendered.includes('settings.sessionsSummary'),
        'the archive count is stated as an addition, never summed into the visible total')
      assert.ok(rendered.includes('/srv/project'))
    } finally { await test.dispose() }
  })

  it('shows a removed row as a grey dot and offers restore from its menu', async () => {
    const test = await harness({
      workspaces: [row({ mirror: 'removed', localWorkspaceId: undefined })],
    })
    try {
      await test.toggleRow()
      await test.succeed()
      const body = test.rendered()
      // A removed row keeps the same shape as every other row — a dot — because the
      // dimmed path already says it is not in the sidebar. The sentence survives as
      // the dot's accessible name, where a screen reader still needs it.
      assert.ok(
        body.includes('dshwp-workspace-state dshwp-workspace-state-removed dshwp-workspace-state-dot'),
        'the removed row carries the dot styling, not a chip',
      )
      assert.ok(body.includes('dshwp-workspace-dot-removed'), 'the dot is the grey one')
      assert.ok(body.includes('settings.workspaceStateRemoved'), 'the state is still named for assistive tech')
      // Restore is the one thing a removed row is for, and it sits with the row's
      // other actions instead of repeating the menu beside itself.
      await test.openWorkspaceMenu()
      assert.equal(test.rendered().includes('settings.workspaceDelete'), false, 'a removed row has no registration action')
      await test.click('settings.workspaceRestore')
      assert.deepEqual(test.actions, ['restore:fixture-host:w1'])
    } finally { await test.dispose() }
  })

  it('confirms host removal with a second click on the same menu entry', async () => {
    const test = await harness()
    try {
      await test.openHostActions()
      await test.click('settings.remove')
      assert.deepEqual(test.actions, [], 'the first click only arms the confirmation')
      assert.ok(test.rendered().includes('settings.removeConfirm'), 'the entry turns into the confirmation')
      assert.equal(test.rendered().includes('dshwp-confirm'), false, 'no second prompt appears elsewhere')
      await test.click('settings.removeConfirm')
      assert.deepEqual(test.actions, ['remove:fixture-host'])
    } finally { await test.dispose() }
  })

  it('offers restore mirror for an active row and confirms before discarding local shadows', async () => {
    const test = await harness({
      workspaces: [row({ mirror: 'active', localWorkspaceId: 'local-w1' })],
    })
    try {
      await test.toggleRow()
      await test.succeed()
      await test.openWorkspaceMenu()
      await test.click('settings.workspaceRestore')
      assert.deepEqual(test.actions, [], 'an active row asks before rebuilding')
      assert.ok(test.rendered().includes('settings.confirmWorkspaceRestore'))
      await test.click('settings.workspaceRestore')
      assert.deepEqual(test.actions, ['restore:fixture-host:w1'])
    } finally { await test.dispose() }
  })

  it('states every other workspace condition with a dot too, not a chip', async () => {
    // Three states, three dots: synced is green, waiting for the first mirror is
    // amber, removed-here is grey (covered above). A chip on one row and a dot on
    // the next made the odd one out look like the only thing that had gone wrong.
    for (const [mirror, dot] of [
      ['active', 'dshwp-workspace-dot-active'],
      ['unmirrored', 'dshwp-workspace-dot-unmirrored'],
    ] as const) {
      const test = await harness({
        workspaces: [row({ mirror, localWorkspaceId: mirror === 'unmirrored' ? undefined : 'local-w1' })],
      })
      try {
        await test.toggleRow()
        await test.succeed()
        const body = test.rendered()
        assert.ok(body.includes('dshwp-workspace-state-dot'), `${mirror} uses the dot shape`)
        assert.ok(body.includes(dot), `${mirror} has its own dot colour`)
        assert.ok(body.includes('settings.workspaceState'), `${mirror} still names its state for assistive tech`)
      } finally { await test.dispose() }
    }
  })

  it('confirms before the manual sync rebuilds every kept workspace', async () => {
    const test = await harness({ workspaces: [row()] })
    try {
      await test.toggleRow()
      await test.succeed()
      await test.click('settings.syncToLocal')
      assert.deepEqual(test.actions, [], 'the first click only arms the confirmation')
      assert.ok(test.rendered().includes('settings.confirmSyncToLocal'))
      await test.click('settings.syncToLocalProceed')
      assert.deepEqual(test.actions, ['sync:fixture-host'])
    } finally { await test.dispose() }
  })

  it('cancels the manual sync confirmation without touching the host', async () => {
    const test = await harness({ workspaces: [row()] })
    try {
      await test.toggleRow()
      await test.succeed()
      await test.click('settings.syncToLocal')
      await test.click('settings.cancel')
      assert.deepEqual(test.actions, [])
      assert.equal(test.rendered().includes('settings.confirmSyncToLocal'), false)
    } finally { await test.dispose() }
  })

  it('mirrors only the target workspace before starting a session in an unmirrored row', async () => {
    const test = await harness({
      workspaces: [row({ mirror: 'unmirrored', localWorkspaceId: undefined })],
    })
    try {
      await test.toggleRow()
      await test.succeed()
      await test.openWorkspaceMenu()
      await test.click('settings.workspaceNewSession')
      await test.succeed([row({ mirror: 'active', localWorkspaceId: 'local-w1' })])
      await test.succeed([row({ mirror: 'active', localWorkspaceId: 'local-w1' })])
      assert.deepEqual(test.actions, [
        'restore:fixture-host:w1',
        'session:fixture-host:w1',
        'open:session-new',
      ])
    } finally { await test.dispose() }
  })

  it('renders a top-level Workspaces card and lazily loads all sessions when a workspace expands', async () => {
    const sessions = {
      workspaceId: 'w1', path: '/srv/project', title: 'project',
      sessions: [
        { sessionId: 's1', title: 'Active conversation', cwd: '/srv/project', archived: false },
        { sessionId: 's2', title: 'Archived conversation', cwd: '/srv/project', archived: true },
        { sessionId: 's3', cwd: null, origin: 'subagent', archived: true },
      ],
    }
    const test = await harness({
      workspaces: [row()],
      capabilities: ['session.workspace-sessions', 'session.archive', 'session.unarchive'],
      sessions: { w1: sessions },
    })
    try {
      await test.succeed()
      assert.ok(test.rendered().includes('settings.workspacesHint'))
      assert.equal(test.actions.some(action => action.startsWith('sessions:')), false,
        'sessions are not read until the workspace is expanded')
      await test.toggleWorkspace(0)
      const rendered = test.rendered()
      assert.ok(test.actions.includes('sessions:fixture-host:w1'))
      assert.ok(rendered.includes('Active conversation'))
      assert.ok(rendered.includes('Archived conversation'))
      assert.ok(rendered.includes('dshwp-workspace-session-archived'))
      assert.ok(rendered.includes('settings.workspaceSessionArchived'))
      assert.ok(rendered.includes('settings.workspaceSessionArchive'))
      assert.ok(rendered.includes('settings.workspaceSessionUnarchive'))
      assert.ok(rendered.includes('settings.workspaceSessionsUntitled'))
      assert.ok(rendered.includes('settings.workspaceSessionsSubagent'))
      assert.ok(rendered.includes('settings.workspaceSessionsSummary'))
    } finally { await test.dispose() }
  })

  it('archives an active session from the expanded list and reloads the workspace sessions', async () => {
    const active = {
      workspaceId: 'w1', path: '/srv/project', title: 'project',
      sessions: [{ sessionId: 's1', title: 'Active conversation', cwd: '/srv/project', archived: false }],
    }
    const archived = {
      workspaceId: 'w1', path: '/srv/project', title: 'project',
      sessions: [{ sessionId: 's1', title: 'Active conversation', cwd: '/srv/project', archived: true }],
    }
    const test = await harness({
      workspaces: [row()],
      capabilities: ['session.workspace-sessions', 'session.archive', 'session.unarchive'],
      sessions: { w1: [active, archived] },
    })
    try {
      await test.succeed()
      await test.toggleWorkspace(0)
      await test.click('settings.workspaceSessionArchive')
      await test.flush()
      await test.succeed([row()])
      await test.flush()
      assert.ok(test.actions.includes('archive:fixture-host:s1'))
      assert.equal(test.actions.filter(action => action === 'sessions:fixture-host:w1').length, 2,
        'archiving reloads the expanded workspace sessions')
      assert.ok(test.actions.includes('sync:fixture-host') === false, 'a row action does not trigger a full sync')
      const rendered = test.rendered()
      assert.ok(rendered.includes('dshwp-workspace-session-archived'))
      assert.ok(rendered.includes('settings.workspaceSessionUnarchive'))
    } finally { await test.dispose() }
  })

  it('keeps one workspace expanded per host section and does not toggle when the action menu is used', async () => {
    const test = await harness({
      workspaces: [
        row(),
        row({ workspaceId: 'w2', path: '/srv/other', title: 'other', sessionIds: [] }),
      ],
      capabilities: ['session.workspace-sessions', 'session.archive', 'session.unarchive'],
      sessions: {
        w1: { workspaceId: 'w1', path: '/srv/project', title: 'project', sessions: [] },
        w2: { workspaceId: 'w2', path: '/srv/other', title: 'other', sessions: [] },
      },
    })
    try {
      await test.succeed()
      await test.toggleWorkspace(0)
      assert.equal(test.toggleExpanded(0), true)
      await test.toggleWorkspace(1)
      assert.equal(test.toggleExpanded(0), false)
      assert.equal(test.toggleExpanded(1), true)
      await test.openWorkspaceMenu()
      assert.equal(test.toggleExpanded(0), false)
      assert.equal(test.toggleExpanded(1), true)
      await test.toggleWorkspace(1)
      assert.equal(test.toggleExpanded(1), false)
    } finally { await test.dispose() }
  })

  it('unarchives an archived session and keeps the row with a localized error when the remote refuses', async () => {
    const archived = {
      workspaceId: 'w1', path: '/srv/project', title: 'project',
      sessions: [{ sessionId: 's1', title: 'Archived conversation', cwd: '/srv/project', archived: true }],
    }
    const active = {
      workspaceId: 'w1', path: '/srv/project', title: 'project',
      sessions: [{ sessionId: 's1', title: 'Archived conversation', cwd: '/srv/project', archived: false }],
    }
    const success = await harness({
      workspaces: [row()],
      capabilities: ['session.workspace-sessions', 'session.archive', 'session.unarchive'],
      sessions: { w1: [archived, active] },
    })
    try {
      await success.succeed()
      await success.toggleWorkspace(0)
      await success.click('settings.workspaceSessionUnarchive')
      await success.flush()
      await success.succeed([row()])
      await success.flush()
      assert.ok(success.actions.includes('unarchive:fixture-host:s1'))
      assert.equal(success.actions.filter(action => action === 'sessions:fixture-host:w1').length, 2)
      assert.equal(success.rendered().includes('dshwp-workspace-session-archived'), false)
    } finally { await success.dispose() }

    const failure = await harness({
      workspaces: [row()],
      capabilities: ['session.workspace-sessions', 'session.archive', 'session.unarchive'],
      sessions: { w1: archived },
      failUnarchive: new Error('remote refused'),
    })
    try {
      await failure.succeed()
      await failure.toggleWorkspace(0)
      await failure.click('settings.workspaceSessionUnarchive')
      assert.ok(failure.rendered().includes('settings.workspaceSessionUnarchiveFailed'))
      assert.ok(failure.rendered().includes('dshwp-workspace-session-archived'),
        'the row stays archived for retry')
    } finally { await failure.dispose() }
  })

  it('shows the outdated hint instead of requesting sessions when the agent lacks the capability', async () => {
    const test = await harness({
      workspaces: [row()],
      capabilities: ['session.archive', 'session.unarchive'],
    })
    try {
      await test.succeed()
      await test.toggleWorkspace(0)
      assert.equal(test.actions.some(action => action.startsWith('sessions:')), false)
      assert.ok(test.rendered().includes('settings.workspaceSessionsOutdated'))
    } finally { await test.dispose() }
  })

  it('starts a session in the row and opens its mirror', async () => {
    const test = await harness({ workspaces: [row()] })
    try {
      await test.toggleRow()
      await test.succeed()
      await test.openWorkspaceMenu()
      await test.click('settings.workspaceNewSession')
      assert.deepEqual(test.actions, ['session:fixture-host:w1', 'open:session-new'])
    } finally { await test.dispose() }
  })

  it('confirms before removing the host registration, then asks the host', async () => {
    const test = await harness({
      workspaces: [row()],
      capabilities: ['workspace.rename', 'workspace.delete'],
    })
    try {
      await test.toggleRow()
      await test.succeed()
      await test.openWorkspaceMenu()
      await test.click('settings.workspaceDelete')
      // The click arms the confirmation; nothing has reached the host yet, which
      // is the whole point of the inline step.
      assert.deepEqual(test.actions, [])
      // One key with a `{path}` placeholder rather than a prefix and a suffix, so
      // the rendered line is the key plus the substituted path.
      assert.ok(test.rendered().includes('settings.confirmWorkspaceDelete'))
      await test.click('settings.workspaceDelete')
      assert.deepEqual(test.actions, ['delete:fixture-host:w1'])
    } finally { await test.dispose() }
  })

  it('disables the mutations on an agent that cannot serve them', async () => {
    const test = await harness({ workspaces: [row()], capabilities: [] })
    try {
      await test.toggleRow()
      await test.succeed()
      assert.ok(test.rendered().includes('settings.agentOutdatedWorkspace'),
        'the page says why the actions are unavailable')
      await test.openWorkspaceMenu()
      // The entries are rendered but disabled: offering a click that can only fail
      // is worse than saying the host cannot do it.
      assert.equal(test.buttonByLabel('settings.workspaceRename')?.props.disabled, true)
      assert.equal(test.buttonByLabel('settings.workspaceDelete')?.props.disabled, true)
      assert.equal(test.buttonByLabel('settings.workspaceCopyPath')?.props.disabled, false, 'copying needs no host write')
    } finally { await test.dispose() }
  })

  it('arms the key-source switch instead of restarting the remote on the first click', async () => {
    const test = await harness({ workspaces: [row()] })
    try {
      await test.toggleRow()
      await test.succeed()
      await test.click('settings.modelSourceDirect')
      assert.deepEqual(test.actions, [],
        'applying a source restarts the remote DSH, so the first click only arms the change')
      assert.ok(test.rendered().includes('settings.modelSourceSwitchConfirm'),
        'the inline step says what applying it costs')
      await test.click('settings.modelSourceSwitchAction')
      assert.deepEqual(test.actions, ['source:fixture-host:direct'])
    } finally { await test.dispose() }
  })

  it('folds the long model catalogue behind a count and reveals it as chips', async () => {
    const models = Array.from({ length: 20 }, (_, index) => ({ id: `model-${String(index)}` }))
    const test = await harness({
      workspaces: [row()],
      catalog: { groups: [{ id: 'gateway', name: 'Gateway', models }], failures: [] },
    })
    try {
      await test.toggleRow()
      await test.succeed()
      assert.ok(test.rendered().includes('settings.remoteModelsSummary'), 'the folded row says how much is hidden')
      assert.equal(test.rendered().includes('model-0'), false, 'a folded catalogue renders no ids')
      await test.toggleModels()
      const open = test.rendered()
      assert.ok(open.includes('model-0'), 'the first ids are chips')
      assert.equal(open.includes('model-12'), false, 'the tail waits behind the expander')
      await test.click('settings.showAllModels')
      assert.ok(test.rendered().includes('model-19'), 'expanding reveals the ids the cap hid')
    } finally { await test.dispose() }
  })
  it('does not refetch a folded-and-reopened card\'s model catalogue', async () => {
    // The catalogue is a reference list: nothing can change it while the page is
    // open, so the section reads the page-lifetime cache instead of fetching again
    // every time a card is folded and reopened.
    const test = await harness({
      workspaces: [row()],
      catalog: { groups: [{ id: 'gateway', name: 'Gateway', models: [{ id: 'model-0' }] }], failures: [] },
    })
    try {
      await test.toggleRow()
      await test.succeed()
      assert.equal(test.catalogCalls(), 1, 'the first expansion loads the catalogue once')
      await test.toggleRow()
      await test.toggleRow()
      await test.succeed()
      assert.equal(test.catalogCalls(), 1, 'reopening a card reuses the cached list')
    } finally { await test.dispose() }
  })
  it('refreshes the workspace list from the top-level Workspaces card', async () => {
    // The list lives outside the host card now, so the card's own refresh button is
    // the explicit read; collapsing the host row no longer controls its lifetime.
    const test = await harness({ workspaces: [row()] })
    try {
      await test.succeed()
      assert.equal(test.calls(), 1)
      await test.click('settings.workspacesRefresh')
      assert.equal(test.calls(), 2, 'the card refresh asks the host again')
      await test.succeed()
    } finally { await test.dispose() }
  })
  it('renders the card body — tunnel direction and credential badge — from the card component', async () => {
    // The card moved out of the page into `panel-host-card.tsx`. The row and the
    // expanded body are still driven through the same bundle, so this case proves the
    // extraction kept the body wired: the tunnel line names both sides (the bare
    // "9464 -> 37229" it replaced read as an arrow between two unknown numbers).
    const test = await harness({ workspaces: [row()] })
    try {
      await test.toggleRow()
      await test.succeed()
      const body = test.rendered()
      assert.ok(body.includes('settings.localTunnel'), 'the tunnel row survived the extraction')
      assert.ok(body.includes('settings.tunnelMap'), 'the direction is spelled out, not an arrow between ports')
      assert.ok(body.includes('settings.tokenMissing'), 'the badge belongs to the credential')
    } finally { await test.dispose() }
  })
})
