/**
 * The create-workspace dialog and its folder browser, driven for real.
 *
 * `workspace-add.ts` is the largest file in `src/client` and it had no test at
 * all: `openCreateDialog`, `installWorkspaceAddMenu`, `openDirectoryBrowser` and
 * `pickRemoteDirectory` appeared zero times under `test/`. That absence is why
 * three defects survived here — a cancelled submission that still opened a
 * Session (fixed in `workspace-add-cancel.test.ts`, which drives the claim and
 * not the dialog), a browse that switched destination mid-request, and an
 * Escape handler that could report two dismissals.
 *
 * There is no jsdom in this repository, and the bundle loader cannot reach this
 * file: `lib/client.js` exposes `apply`/`inject` only, and the dialog is a DOM
 * tree rather than a component. So this suite imports the source directly and
 * installs the small mutable fake in `fake-dom.ts`, which is the same
 * hand-written-double approach `client-workspace-loading.test.ts` uses, lifted
 * into a factory so a case can click, type, press Escape and inspect the result.
 *
 * What is asserted is the dialog's own contract, not the fake's: which controls
 * exist, when the commit control is enabled, what one dismissal does, what the
 * browser lists and what it hands back.
 *
 * @module test/client/workspace-add-dialog
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { Context } from '@deepseek-ai/cordis'
import { installFakeDom, uninstallFakeDom, type FakeDom, type FakeNode } from './fake-dom.ts'
import { zh } from '../../src/client/locale.ts'
import { openCreateDialog, pickRemoteDirectory } from '../../src/client/workspace-add.ts'
import type { Translate } from '../../src/client/locale.ts'
import type { HostsApi } from '../../src/client/api.ts'
import type { HostView } from '../../src/hosts/types.ts'

/** Copy lookups resolve through the real dictionary, so a missing key shows. */
const t: Translate = key => (zh as Record<string, string>)[key] ?? key

/** One connected host, as the destination menu reads it. */
const HOST = {
  id: 'host-1',
  label: 'lab-host',
  sshTarget: 'lab-host',
  phase: 'connected',
} as unknown as HostView

interface Original {
  document?: unknown
  window?: unknown
  HTMLStyleElement?: unknown
  Element?: unknown
  Node?: unknown
}

let original: Original = {}
let dom: FakeDom

beforeEach(() => {
  original = {
    document: (globalThis as { document?: unknown }).document,
    window: (globalThis as { window?: unknown }).window,
    HTMLStyleElement: (globalThis as { HTMLStyleElement?: unknown }).HTMLStyleElement,
    Element: (globalThis as { Element?: unknown }).Element,
    Node: (globalThis as { Node?: unknown }).Node,
  }
  dom = installFakeDom()
})

afterEach(() => {
  uninstallFakeDom(original)
})

/**
 * One flow context: a Cordis stand-in, the API and the translator.
 *
 * The API is narrowed to the calls the dialog and the browser make, then widened
 * once at the boundary: enumerating `HostsApi` here would mean the double breaks
 * every time an unrelated endpoint is added, and `test/support/mirror-fixture.ts`
 * already establishes that a fixture should assert the shape it depends on
 * rather than restate the whole service.
 */
function flow(options: {
  readonly hosts?: readonly HostView[]
  readonly directories?: (path: string) => Promise<{ path: string; parent: string; entries: { name: string; path: string }[]; truncated: boolean }>
  readonly createWorkspace?: (hostId: string, input: { path: string; title: string }) => Promise<{ workspaceId: string }>
  readonly createLocalWorkspace?: (input: { path: string; title: string }) => Promise<{ workspaceId: string }>
  readonly workspaces?: () => Promise<{ workspaces: { workspaceId: string; localWorkspaceId?: string }[] }>
  readonly started?: string[]
} = {}): { ctx: Context; api: HostsApi; t: Translate; calls: string[] } {
  const calls: string[] = []
  const api = {
    state: async () => ({
      hosts: options.hosts ?? [HOST],
      mirroredWorkspaceIds: [],
      mirroredWorkspaces: [],
    }),
    listDirectories: async (hostId: string, path: string) => {
      calls.push(`list:${hostId}:${path}`)
      return options.directories === undefined
        ? { path, parent: '/', entries: [], truncated: false }
        : options.directories(path)
    },
    listLocalDirectories: async (path: string) => {
      calls.push(`listLocal:${path}`)
      return { path, parent: '/', entries: [], truncated: false }
    },
    createWorkspace: async (hostId: string, input: { path: string; title: string }) => {
      calls.push(`create:${hostId}:${input.path}:${input.title}`)
      if (options.createWorkspace !== undefined) return options.createWorkspace(hostId, input)
      return { workspaceId: 'remote-1' }
    },
    createLocalWorkspace: async (input: { path: string; title: string }) => {
      calls.push(`createLocal:${input.path}:${input.title}`)
      if (options.createLocalWorkspace !== undefined) return options.createLocalWorkspace(input)
      return { workspaceId: 'local-1' }
    },
    workspaces: async () => {
      if (options.workspaces !== undefined) return options.workspaces()
      return { workspaces: [{ workspaceId: 'remote-1', localWorkspaceId: 'local-remote-1' }] }
    },
    startBlankSession: async () => ({ localSessionId: 'session-1' }),
    openSession: (sessionId: string) => { calls.push(`open:${sessionId}`) },
  }
  const ctx = {
    uiWorkspace: {
      startSession: (workspaceId: string) => {
        calls.push(`start:${workspaceId}`)
        options.started?.push(workspaceId)
      },
    },
    logger: { warn() {}, debug() {}, info() {} },
  } as unknown as Context
  return { ctx, api: api as unknown as HostsApi, t, calls }
}

/** The dialog currently attached to the body. */
function dialog(dom: FakeDom): FakeNode {
  // Matched by role, not by class name: the overlay's class is
  // `<DIALOG_CLASS>-overlay`, so a substring test finds the mask first and every
  // assertion below would be about the wrong node.
  const found = dom.document.body.findAll(node => node.getAttribute('role') === 'dialog')[0]
  assert.ok(found !== undefined, 'the dialog must be attached to the body')
  return found
}

/** Every button in the dialog whose text is this copy. */
function buttonNamed(root: FakeNode, label: string): FakeNode | undefined {
  return root.findAll(node => node.tagName === 'BUTTON' && node.textContent === label)[0]
}

/** Every button in the dialog whose subtree reads as this copy. */
function buttonReading(root: FakeNode, label: string): FakeNode | undefined {
  return root.findAll(node => node.tagName === 'BUTTON' && node.fullText === label)[0]
}

/** The path field of the dialog. */
function pathField(root: FakeNode): FakeNode {
  const input = root.findAll(node =>
    node.tagName === 'INPUT' && node.placeholder === zh['dialog.pathPlaceholder'])[0]
  assert.ok(input !== undefined, 'the dialog must offer the source-folder field')
  return input
}

/** The optional name field. */
function nameField(root: FakeNode): FakeNode {
  const input = root.findAll(node =>
    node.tagName === 'INPUT' && node.placeholder === zh['dialog.namePlaceholder'])[0]
  assert.ok(input !== undefined, 'the dialog must offer the optional name field')
  return input
}

/** Type into a field the way the browser does: set the value, then fire `input`. */
function type(input: FakeNode, value: string): void {
  input.value = value
  input.dispatch({ type: 'input' })
}

/** Press the browser's own cancel action. */
function cancelBrowser(dom: FakeDom): void {
  const root = dialog(dom)
  buttonNamed(root, zh['dialog.cancel'])!.dispatch({ type: 'click' })
}

/** Let the microtask queue drain so the destination list lands. */
async function settleQueue(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve()
}

describe('the create-workspace dialog', () => {
  it('opens a modal with the three controls and one commit action', async () => {
    const run = flow()
    const handle = openCreateDialog(run)
    try {
      const root = dialog(dom)
      assert.equal(root.getAttribute('role'), 'dialog')
      assert.equal(root.getAttribute('aria-modal'), 'true')
      assert.equal(root.getAttribute('aria-label'), zh['dialog.title'])
      assert.ok(nameField(root), 'the optional name field')
      assert.ok(pathField(root), 'the source-folder field')
      assert.equal(buttonNamed(root, zh['dialog.cancel']) !== undefined, true, 'a cancel action')
      assert.equal(buttonNamed(root, zh['dialog.create']) !== undefined, true, 'a commit action')
      // The folder browser is reachable from the dialog from the first frame.
      assert.equal(buttonNamed(root, zh['dialog.browse']) !== undefined, true)
    } finally { handle.close() }
  })

  it('parks the commit action until a folder is chosen', async () => {
    // The dialog's own guard: `create.disabled` is recomputed on every keystroke
    // and on every busy change. An empty commit told the host to create a
    // workspace at "", which the host refuses after a round trip.
    const run = flow()
    const handle = openCreateDialog(run)
    try {
      const root = dialog(dom)
      const commit = buttonNamed(root, zh['dialog.create'])
      assert.ok(commit !== undefined)
      assert.equal(commit.disabled, true, 'an empty path cannot be committed')
      type(pathField(root), '/srv/project')
      assert.equal(commit.disabled, false, 'a path enables it')
      type(pathField(root), '   ')
      assert.equal(commit.disabled, true, 'whitespace is still empty')
    } finally { handle.close() }
  })

  it('keeps the commit action parked while the flow owner is busy', async () => {
    // `setBusy` mirrors the owner's flag onto the commit control: while a pick is
    // being adopted, a second create would race the first.
    const run = flow()
    const handle = openCreateDialog(run)
    try {
      type(pathField(dialog(dom)), '/srv/project')
      const root = dialog(dom)
      const commit = buttonNamed(root, zh['dialog.create'])
      assert.equal(commit?.disabled, false)
      handle.setBusy(true)
      assert.equal(buttonNamed(dialog(dom), zh['dialog.create'])?.disabled, true,
        'the owner\'s busy flag must park the commit control')
      handle.setBusy(false)
      assert.equal(buttonNamed(dialog(dom), zh['dialog.create'])?.disabled, false)
    } finally { handle.close() }
  })

  it('reports one dismissal for Escape, the close button and a cancel click', async () => {
    // The dialog's stated invariant is "exactly one outcome per open": the flow
    // owner's state machine cannot tell a second `onDismiss` from a first one,
    // and the dialog's own `settle()` claim is what makes this true. Each of the
    // three dismissal surfaces is driven here because they reach `dismiss()`
    // through three different listeners.
    for (const dismiss of [
      (_root: FakeNode) => { dom.window.dispatch({ type: 'keydown', key: 'Escape' }) },
      (root: FakeNode) => { buttonReading(root, '×')!.dispatch({ type: 'click' }) },
      (root: FakeNode) => { buttonNamed(root, zh['dialog.cancel'])!.dispatch({ type: 'click' }) },
    ]) {
      let dismissals = 0
      const run = flow()
      const handle = openCreateDialog(run, { onDismiss: () => { dismissals += 1 } })
      const root = dialog(dom)
      dismiss(root)
      assert.equal(dismissals, 1, 'one dismissal, not two')
      assert.equal(dom.overlays().length, 0, 'and the dialog is detached as well as reported')
      // A second dismissal of the same open reports nothing further.
      handle.close()
      assert.equal(dismissals, 1)
    }
  })

  it('closes on Escape even when focus sits inside the dialog', async () => {
    // The keydown listener is registered on `window` with capture, so it fires
    // wherever focus is. A per-node listener would miss the common case: the name
    // field holds focus from the moment the dialog opens.
    let dismissals = 0
    const handle = openCreateDialog(flow(), { onDismiss: () => { dismissals += 1 } })
    try {
      const input = nameField(dialog(dom))
      assert.equal(input.focused, true, 'the name field takes focus when the dialog opens')
      dom.window.dispatch({ type: 'keydown', key: 'Escape', target: input })
      assert.equal(dismissals, 1)
    } finally { handle.close() }
  })

  it('closes the dialog when the overlay itself is pressed', async () => {
    let dismissals = 0
    const handle = openCreateDialog(flow(), { onDismiss: () => { dismissals += 1 } })
    try {
      const overlay = dom.overlays()[0]
      assert.ok(overlay, 'the modal sits on an overlay')
      overlay.dispatch({ type: 'pointerdown', target: overlay })
      assert.equal(dismissals, 1, 'a press on the mask leaves the interaction')
      assert.equal(dom.overlays().length, 0)
    } finally { handle.close() }
  })

  it('does not treat a press inside the dialog as leaving it', async () => {
    // The overlay listener compares `event.target` with the overlay itself, so a
    // press on any child must leave the dialog open. Without that comparison a
    // click anywhere in the form closed the modal mid-edit.
    let dismissals = 0
    const handle = openCreateDialog(flow(), { onDismiss: () => { dismissals += 1 } })
    try {
      const inside = nameField(dialog(dom))
      inside.dispatch({ type: 'pointerdown', target: inside })
      assert.equal(dismissals, 0, 'a press inside the dialog is not a dismissal')
      assert.equal(dom.overlays().length, 1, 'and the dialog is still on screen')
    } finally { handle.close() }
  })

  it('offers a destination list and clears a path that belonged to the old one', async () => {
    // A path typed for one machine means nothing on another. Carrying it over is
    // how a local path got submitted as a remote one, which fails after the round
    // trip with a sentence about a directory the user never chose.
    const run = flow()
    const handle = openCreateDialog(run)
    try {
      await settleQueue()
      type(pathField(dialog(dom)), '/srv/project')
      const location = dialog(dom).findAll(node =>
        node.tagName === 'BUTTON' && node.getAttribute('aria-haspopup') === 'listbox')[0]
      assert.ok(location, 'the location control opens a destination list')
      location.dispatch({ type: 'click' })
      const entries = dom.document.body.children
        .filter(node => node.className.includes('destination-menu'))
      assert.equal(entries.length, 1, 'one destination menu is open')
      const remote = entries[0]!.findAll(node =>
        node.tagName === 'BUTTON' && node.fullText === HOST.label)[0]
      assert.ok(remote, 'the connected host is offered as a destination')
      remote.dispatch({ type: 'click' })
      assert.equal(pathField(dialog(dom)).value, '',
        'switching destination clears a path that described the previous one')
    } finally { handle.close() }
  })

  it('creates the workspace on the host and reports the promoted Session', async () => {
    // The ownerless path (no slot owner) opens the Session itself, which is the one
    // behaviour the cancel suite cannot reach: it stubs `submitWorkspace`.
    const run = flow()
    const handle = openCreateDialog(run)
    try {
      await settleQueue()
      type(pathField(dialog(dom)), '/srv/project')
      type(nameField(dialog(dom)), 'project')
      buttonNamed(dialog(dom), zh['dialog.create'])!.dispatch({ type: 'click' })
      for (let index = 0; index < 24; index += 1) await Promise.resolve()
      // The default destination is this computer, so the local call is the one
      // that runs; the title comes from the field, not from the path.
      assert.deepEqual(run.calls.filter(call => call.startsWith('create')), ['createLocal:/srv/project:project'])
      assert.deepEqual(run.calls.filter(call => call.startsWith('start:')), ['start:local-1'])
    } finally { handle.close() }
  })

  it('names an unnamed workspace after its folder, not the whole path', async () => {
    const run = flow()
    const handle = openCreateDialog(run)
    try {
      await settleQueue()
      type(pathField(dialog(dom)), '/srv/project/nested/')
      buttonNamed(dialog(dom), zh['dialog.create'])!.dispatch({ type: 'click' })
      for (let index = 0; index < 24; index += 1) await Promise.resolve()
      assert.deepEqual(run.calls.filter(call => call.startsWith('create')),
        ['createLocal:/srv/project/nested/:nested'],
        'the trailing separator must not become part of the name')
    } finally { handle.close() }
  })

  it('leaves exactly one dialog on screen when a second open is requested', async () => {
    // `closeTransient()` runs first: two modals stacked would both listen for
    // Escape and both report, so a single key press would end two interactions.
    const first = openCreateDialog(flow())
    assert.equal(dom.overlays().length, 1, 'the first dialog is on screen')
    const second = openCreateDialog(flow())
    try {
      assert.equal(dom.overlays().length, 1, 'the older dialog is detached, not stacked under the newer one')
      assert.equal(dom.window.listeners.filter(entry => entry.type === 'keydown').length, 1,
        'one Escape listener, so one key press ends one interaction')
    } finally { second.close() }
    // Closing the newer one leaves nothing behind either.
    assert.equal(dom.overlays().length, 0)
    assert.equal(dom.window.listeners.filter(entry => entry.type === 'keydown').length, 0)
    first.close()
  })

  it('installs its stylesheet once, however many browsers open', async () => {
    // `ensureStyles` reads its own tag back by id, so a second call must reuse
    // the sheet rather than append a duplicate. Both entry points call it — the
    // sidebar menu and this browser — which is exactly the shape that produces
    // two copies when the lookup is wrong.
    const run = flow()
    const first = pickRemoteDirectory({ api: run.api, t, host: HOST, initialPath: '/srv' }, () => {})
    for (let index = 0; index < 12; index += 1) await Promise.resolve()
    cancelBrowser(dom)
    await first
    const second = pickRemoteDirectory({ api: run.api, t, host: HOST, initialPath: '/srv' }, () => {})
    for (let index = 0; index < 12; index += 1) await Promise.resolve()
    try {
      const style = dom.findStyle()
      assert.ok(style, 'the browser brings its stylesheet')
      assert.ok(style.textContent.length > 0, 'and the sheet has the rules in it')
      assert.equal(dom.document.head.findAll(node => node.tagName === 'STYLE').length, 1,
        'a second browser must reuse the sheet, not append another')
    } finally {
      cancelBrowser(dom)
      await second
    }
  })
})

describe('the folder browser', () => {
  it('lists the remote host directories and hands back the chosen path', async () => {
    const run = flow({
      directories: () => Promise.resolve({
        path: '/srv',
        parent: '/',
        entries: [
          { name: 'alpha', path: '/srv/alpha' },
          { name: 'beta', path: '/srv/beta' },
        ],
        truncated: false,
      }),
    })
    const picked: string[] = []
    const browsing = pickRemoteDirectory(
      { api: run.api, t, host: HOST, initialPath: '/srv' },
      path => { picked.push(path) },
    )
    for (let index = 0; index < 24; index += 1) await Promise.resolve()
    try {
      assert.deepEqual(run.calls, ['list:host-1:/srv'], 'the browser asks the host for the initial path')
      const browser = dialog(dom)
      const entries = browser.findAll(node => node.className.includes('browser-entry'))
      assert.deepEqual(entries.map(entry => entry.fullText), ['📁 alpha', '📁 beta'],
        'every declared entry is offered, with its icon')
      const use = buttonNamed(browser, zh['dialog.useFolder'])
      assert.ok(use, 'the browser offers "use this folder"')
      use.dispatch({ type: 'click' })
      assert.deepEqual(picked, ['/srv'], 'the current path is what the field receives')
      // Using a folder closes the browser; nothing is left listening for Escape.
      assert.equal(dom.overlays().length, 0, 'the browser detaches once a folder is used')
      assert.deepEqual(run.calls.filter(call => call.startsWith('list:')).length, 1,
        'and it does not ask the host again on the way out')
    } finally { await browsing }
  })

  it('names an unreadable directory instead of showing it as empty', async () => {
    // The two states read completely differently: "no subfolders here" invites
    // the user to pick the parent, while "we could not read it" explains the list.
    const run = flow({
      directories: () => Promise.reject(new Error('permission denied')),
    })
    const browsing = pickRemoteDirectory(
      { api: run.api, t, host: HOST, initialPath: '/root/private' },
      () => {},
    )
    for (let index = 0; index < 24; index += 1) await Promise.resolve()
    try {
      const status = dialog(dom).findAll(node => node.className.includes('browser-status'))[0]
      assert.ok(status, 'the browser states what it is doing')
      assert.equal(status.textContent, zh['dialog.readFailed'],
        'a failed listing says so rather than rendering as an empty folder')
      assert.equal(status.classList.contains('dshwp-workspace-add-dialog-error-text'), true,
        'the failure is styled as an error')
    } finally { await browsing }
  })

  it('says a genuinely empty folder is empty', async () => {
    const run = flow({
      directories: () => Promise.resolve({ path: '/srv/empty', parent: '/srv', entries: [], truncated: false }),
    })
    const browsing = pickRemoteDirectory(
      { api: run.api, t, host: HOST, initialPath: '/srv/empty' },
      () => {},
    )
    for (let index = 0; index < 24; index += 1) await Promise.resolve()
    try {
      const empty = dialog(dom).findAll(node => node.className.includes('browser-empty'))[0]
      assert.ok(empty, 'an empty folder gets its own sentence')
      assert.equal(empty.textContent, zh['dialog.emptyFolder'])
    } finally { await browsing }
  })

  it('walks up to the parent folder', async () => {
    const run = flow({
      directories: (path: string) => Promise.resolve(
        path === '/srv/alpha'
          ? { path: '/srv/alpha', parent: '/srv', entries: [], truncated: false }
          : { path: '/srv', parent: '/', entries: [{ name: 'alpha', path: '/srv/alpha' }], truncated: false },
      ),
    })
    const browsing = pickRemoteDirectory(
      { api: run.api, t, host: HOST, initialPath: '/srv/alpha' },
      () => {},
    )
    for (let index = 0; index < 24; index += 1) await Promise.resolve()
    try {
      const up = dialog(dom).findAll(node =>
        node.tagName === 'BUTTON' && node.getAttribute('aria-label') === zh['dialog.up'])[0]
      assert.ok(up, 'the browser offers a way up')
      up.dispatch({ type: 'click' })
      for (let index = 0; index < 24; index += 1) await Promise.resolve()
      assert.deepEqual(run.calls, ['list:host-1:/srv/alpha', 'list:host-1:/srv'])
      const entries = dialog(dom).findAll(node => node.className.includes('browser-entry'))
      assert.equal(entries.length, 1, 'the parent listing replaced the child one')
    } finally { await browsing }
  })

  it('cancels without handing a path back', async () => {
    const run = flow()
    const picked: string[] = []
    const browsing = pickRemoteDirectory(
      { api: run.api, t, host: HOST, initialPath: '/srv' },
      path => { picked.push(path) },
    )
    for (let index = 0; index < 24; index += 1) await Promise.resolve()
    const cancel = buttonNamed(dialog(dom), zh['dialog.cancel'])
    assert.ok(cancel)
    cancel.dispatch({ type: 'click' })
    await browsing
    assert.deepEqual(picked, [], 'a cancelled browse leaves the field alone')
    assert.equal(dom.overlays().length, 0)
  })
})

/**
 * Where a local folder pick comes from, which is not one path but three.
 *
 * `pickLocalDirectory` tries the desktop shell's bridge, then DSH's
 * `uiWorkspace.pickDirectory`, then the Host-side `remote.directoryPicker`. Only
 * the middle one was reachable from this suite, so the desktop bridge — the one
 * a desktop user actually hits — had no assertion at all: deleting it from the
 * chain would have left every case green.
 *
 * The bridge is a `globalThis` product API installed by the shell's preload
 * before the client mounts (`lib/preload-app.cjs`), which is why it is a global
 * here and not a context service.
 */
describe('choosing a local folder', () => {
  const original = { picker: (globalThis as { __DSH_DIRECTORY_PICKER__?: unknown }).__DSH_DIRECTORY_PICKER__ }

  afterEach(() => {
    if (original.picker === undefined) delete (globalThis as { __DSH_DIRECTORY_PICKER__?: unknown }).__DSH_DIRECTORY_PICKER__
    else Object.defineProperty(globalThis, '__DSH_DIRECTORY_PICKER__', { value: original.picker, configurable: true })
  })

  /** Click the dialog's browse action and let its promise chain settle. */
  async function browseLocal(): Promise<void> {
    buttonNamed(dialog(dom), zh['dialog.browse'])!.dispatch({ type: 'click' })
    await settleQueue()
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
  }

  it('uses the desktop bridge when the shell installed one', async () => {
    const calls: string[] = []
    Object.defineProperty(globalThis, '__DSH_DIRECTORY_PICKER__', {
      value: { pick: async () => { calls.push('desktop'); return '/home/me/project' } },
      configurable: true,
    })
    const run = flow()
    const handle = openCreateDialog(run)
    try {
      await settleQueue()
      await browseLocal()
      assert.deepEqual(calls, ['desktop'], 'the shell bridge is asked first, because it is the native dialog')
      assert.equal(pathField(dialog(dom)).value, '/home/me/project', 'the field takes the chosen path')
    } finally { handle.close() }
  })

  it('falls through to the context when the shell installed no bridge', async () => {
    // A Web profile has no preload, so `__DSH_DIRECTORY_PICKER__` is absent and
    // the DSH service answers instead. Asserted as the control for the case
    // above: without it, a bridge that never ran would look like a working pick.
    delete (globalThis as { __DSH_DIRECTORY_PICKER__?: unknown }).__DSH_DIRECTORY_PICKER__
    const picked: string[] = []
    const run = flow()
    const ctx = run.ctx as unknown as { uiWorkspace?: Record<string, unknown> }
    ctx.uiWorkspace = {
      ...ctx.uiWorkspace,
      pickDirectory: async () => { picked.push('context'); return '/tmp/elsewhere' },
    }
    const handle = openCreateDialog(run)
    try {
      await settleQueue()
      await browseLocal()
      assert.deepEqual(picked, ['context'], 'the context service answers when no bridge exists')
      assert.equal(pathField(dialog(dom)).value, '/tmp/elsewhere')
    } finally { handle.close() }
  })

  it('leaves the field alone when the picker is cancelled', async () => {
    Object.defineProperty(globalThis, '__DSH_DIRECTORY_PICKER__', {
      value: { pick: async () => null },
      configurable: true,
    })
    const run = flow()
    const handle = openCreateDialog(run)
    try {
      await settleQueue()
      const field = pathField(dialog(dom))
      type(field, '/already/typed')
      await browseLocal()
      assert.equal(field.value, '/already/typed', 'a cancelled native dialog is not an empty selection')
    } finally { handle.close() }
  })

  it('reports a failing picker on the dialog instead of swallowing it', async () => {
    // A bridge that throws is not the same as one that cancels: the user asked
    // for a folder and nothing happened, so the dialog has to say why.
    Object.defineProperty(globalThis, '__DSH_DIRECTORY_PICKER__', {
      value: { pick: async () => { throw new Error('dialog unavailable') } },
      configurable: true,
    })
    const run = flow()
    const handle = openCreateDialog(run)
    try {
      await settleQueue()
      await browseLocal()
      const text = JSON.stringify(dialog(dom).fullText ?? '')
      assert.equal(
        dialog(dom).findAll(node => node.tagName === 'P').some(node => node.textContent !== ''),
        true,
        `the failure must reach the dialog, got: ${text.slice(0, 200)}`,
      )
    } finally { handle.close() }
  })

  /**
   * Install only the third picker: no desktop bridge and no `uiWorkspace.pickDirectory`,
   * so the dialog must fall back to `ctx.get('remote').directoryPicker.pick()`.
   * The fake `get` returns a `remote` service with a `pick` the case scripts.
   *
   * @param pick - the host picker's answer or failure.
   */
  function remoteOnly(pick: () => Promise<unknown>) {
    delete (globalThis as { __DSH_DIRECTORY_PICKER__?: unknown }).__DSH_DIRECTORY_PICKER__
    const run = flow()
    const ctx = run.ctx as unknown as {
      uiWorkspace?: Record<string, unknown>
      get?: (name: string) => unknown
    }
    delete ctx.uiWorkspace?.pickDirectory
    let asked = 0
    ctx.get = (name: string) => {
      if (name !== 'remote') return undefined
      asked += 1
      return { directoryPicker: { pick } }
    }
    return { run, asked: () => asked }
  }

  it('uses remote.directoryPicker.pick when neither the bridge nor uiWorkspace.pickDirectory exists', async () => {
    const picked: string[] = []
    const { run, asked } = remoteOnly(async () => {
      picked.push('remote')
      return { ok: true, value: '/srv/picked' }
    })
    const handle = openCreateDialog(run)
    try {
      await settleQueue()
      await browseLocal()
      assert.deepEqual(picked, ['remote'], 'the third picker is asked after the first two are absent')
      assert.equal(asked(), 1, 'only one remote lookup, not one per click')
      assert.equal(pathField(dialog(dom)).value, '/srv/picked', 'the ok:true answer fills the field')
    } finally { handle.close() }
  })

  it('leaves the field alone when the remote directoryPicker is cancelled', async () => {
    const { run } = remoteOnly(async () => ({ ok: true, value: null }))
    const handle = openCreateDialog(run)
    try {
      await settleQueue()
      const field = pathField(dialog(dom))
      type(field, '/already/typed')
      await browseLocal()
      assert.equal(field.value, '/already/typed', 'a cancelled remote picker keeps the typed path')
    } finally { handle.close() }
  })

  it('shows the remote directoryPicker error message on the dialog', async () => {
    const { run } = remoteOnly(async () => ({ ok: false, error: { message: 'the remote picker refused' } }))
    const handle = openCreateDialog(run)
    try {
      await settleQueue()
      await browseLocal()
      const text = dialog(dom).fullText ?? ''
      // The picker failure is explained through the dialog's localized copy, which
      // is what a person sees; the raw remote text is not rendered in its place.
      assert.match(text, new RegExp(zh['dialog.nativePickerFailed'].replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'),
        `the native-picker-failed copy must reach the dialog, got: ${text.slice(0, 200)}`)
    } finally { handle.close() }
  })
})
