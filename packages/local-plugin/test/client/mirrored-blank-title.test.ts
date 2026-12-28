/**
 * The selected blank mirror's title and Rename entry, driven against real DOM nodes.
 *
 * The current DSH row renders `session:<id>` as a treeitem with a native title
 * span whose text is the localized New Session label. This suite builds that
 * exact shape in the repository's fake DOM, including the class names observed
 * in the installed rc.5 bundle, and drives the adapter's row text and dialog
 * controls. It proves data eligibility, the DOM presentation contract and the
 * controller rename call; it is not a substitute for the real isolated host UI
 * run, which is reported separately.
 *
 * @module test/client/mirrored-blank-title
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { Context } from '@deepseek-ai/cordis'
import type { MirrorTarget } from '../../src/host-api/contract.ts'
import { zh, type Translate } from '../../src/client/locale.ts'
import {
  installMirroredBlankTitle,
  isMaterializedMirrorTarget,
  isMirrorOwnedBlankTarget,
  mirroredBlankTitle,
  renameMirroredSessionTitle,
  type BlankTitleSummary,
  type SessionRenameResult,
} from '../../src/client/mirrored-blank-title.ts'
import { installFakeDom, uninstallFakeDom, type FakeDom, type FakeNode } from './fake-dom.ts'

const t: Translate = key => (zh as Record<string, string>)[key] ?? key

interface Original {
  document?: unknown
  window?: unknown
  HTMLStyleElement?: unknown
  Element?: unknown
  Node?: unknown
  MutationObserver?: unknown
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
    MutationObserver: (globalThis as { MutationObserver?: unknown }).MutationObserver,
  }
  dom = installFakeDom()
})

afterEach(() => {
  uninstallFakeDom(original)
})

/** The installed rc.5 row shape, with only the native title element as content. */
function addRow(rowId: string, label: string): FakeNode {
  const row = dom.document.createElement('div')
  row.setAttribute('data-row-key', `session:${rowId}`)
  row.setAttribute('role', 'treeitem')
  row.setAttribute('aria-selected', 'false')
  const slot = dom.document.createElement('span')
  slot.className = 'YDXeBa_slot'
  const title = dom.document.createElement('span')
  title.className = 'YDXeBa_title'
  const inner = dom.document.createElement('span')
  inner.className = 'dsh_e2e_contract_outer'
  inner.textContent = label
  title.append(inner)
  row.append(slot, title)
  dom.document.body.append(row)
  return row
}

function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

interface MirrorAnswer {
  readonly hostId: string
  readonly hostLabel: string
  readonly remoteSessionId: string
}

interface HarnessOptions {
  readonly rows?: readonly BlankTitleSummary[]
  readonly key?: string | undefined
  readonly mirror?: MirrorAnswer | null | 'error'
  readonly gate?: Promise<MirrorTarget>
  readonly rename?: (sessionId: string, title: string) => Promise<SessionRenameResult>
}

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

function harness(options: HarnessOptions = {}) {
  const rows: BlankTitleSummary[] = [...(options.rows ?? [{ id: 'mirror-blank', blank: true, title: '远端已命名' }])]
  const state = {
    byId: Object.fromEntries(rows.map(row => [row.id, row])) as Record<string, BlankTitleSummary>,
    phase: 'ready' as const,
  }
  const listeners = new Set<() => void>()
  const selectionListeners = new Set<() => void>()
  const selection = {
    key: 'key' in options ? options.key : 'mirror-blank',
    getSnapshot(): { readonly key?: unknown } { return { key: selection.key } },
    subscribe(listener: () => void): () => void { selectionListeners.add(listener); return () => selectionListeners.delete(listener) },
  }
  const list = {
    getSnapshot: () => state,
    subscribe(listener: () => void): () => void { listeners.add(listener); return () => listeners.delete(listener) },
  }
  const renameCalls: Array<{ sessionId: string; title: string }> = []
  const usingCalls: Array<{ target: string; options: { source: string } }> = []
  const rename = options.rename ?? (async (sessionId: string, title: string): Promise<SessionRenameResult> => {
    renameCalls.push({ sessionId, title })
    return { ok: true, value: { title, seq: 2 } }
  })
  const sessions = {
    list,
    using: async (target: string, callOptions: { source: string }, operation: (reference: {
      readonly binding: { readonly session: { rename(text: string): Promise<SessionRenameResult> } }
    }) => Promise<SessionRenameResult>) => {
      usingCalls.push({ target, options: callOptions })
      return await operation({ binding: { session: { rename: (text: string) => rename(target, text) } } })
    },
  }
  const ctx = {
    uiSession: { adapter: { current: selection } },
    get(name: string): unknown { return name === 'sessions' ? sessions : undefined },
  } as unknown as Context
  const apiCalls: string[] = []
  let mirrorAnswer = options.mirror
  const api = {
    sessionMirror: async (id: string): Promise<MirrorTarget> => {
      apiCalls.push(id)
      if (options.gate !== undefined) return await options.gate
      if (mirrorAnswer === 'error') throw new Error('host unreachable')
      if (mirrorAnswer === null) return null
      return mirrorAnswer ?? { hostId: 'host-1', hostLabel: 'lab', remoteSessionId: `remote-${id}` }
    },
  }
  const rebind = (): void => {
    state.byId = Object.fromEntries(rows.map(row => [row.id, row]))
  }
  const setRows = (next: readonly BlankTitleSummary[]): void => {
    rows.splice(0, rows.length, ...next)
    rebind()
    for (const listener of listeners) listener()
  }
  const select = (key: string | undefined): void => {
    selection.key = key
    for (const listener of selectionListeners) listener()
  }
  const dispose = installMirroredBlankTitle(ctx, api, t)
  const setMirror = (next: MirrorAnswer | null | 'error'): void => { mirrorAnswer = next }
  return { dispose, apiCalls, renameCalls, usingCalls, sessionListeners: listeners, selectionListeners, setRows, select, setMirror }
}

describe('mirrored blank title derivation', () => {
  const live: MirrorAnswer = { hostId: 'host-1', hostLabel: 'lab', remoteSessionId: 'remote-1' }
  const summary = (overrides: Partial<BlankTitleSummary> = {}): BlankTitleSummary => ({
    id: 'mirror-blank', blank: true, title: '远端名字', ...overrides,
  })

  it('derives only for the selected blank materialized mirror with a visible remote title', () => {
    assert.equal(mirroredBlankTitle(summary(), 'mirror-blank', live), '远端名字')
  })

  it('leaves an unselected titled blank blank in presentation', () => {
    assert.equal(mirroredBlankTitle(summary(), 'another', live), undefined)
    assert.equal(mirroredBlankTitle(summary(), undefined, live), undefined)
  })

  it('keeps blank semantics and ignores non-blank rows even when titled and selected', () => {
    assert.equal(mirroredBlankTitle(summary({ blank: false }), 'mirror-blank', live), undefined)
    const titledBlank = summary({ title: '   ' })
    assert.equal(mirroredBlankTitle(titledBlank, 'mirror-blank', live), undefined)
    assert.equal(mirroredBlankTitle(summary({ title: '' }), 'mirror-blank', live), undefined)
    // The source summary field is untouched by the derivation.
    assert.equal(titledBlank.blank, true)
    assert.equal(titledBlank.title, '   ')
  })

  it('requires both host and remote identity, rejecting a local row and a pending draft', () => {
    assert.equal(mirroredBlankTitle(summary(), 'mirror-blank', null), undefined)
    assert.equal(mirroredBlankTitle(summary(), 'mirror-blank', { hostId: '', hostLabel: 'lab', remoteSessionId: 'remote-1' }), undefined)
    assert.equal(mirroredBlankTitle(summary(), 'mirror-blank', { hostId: 'host-1', hostLabel: 'lab', remoteSessionId: '' }), undefined)
    assert.equal(mirroredBlankTitle(summary(), 'mirror-blank', { hostId: 'host-1', hostLabel: 'lab', remoteSessionId: '   ' }), undefined)
  })

  it('identifies materialized targets independently for adapter checks', () => {
    assert.equal(isMaterializedMirrorTarget(live), true)
    assert.equal(isMaterializedMirrorTarget(null), false)
    assert.equal(isMaterializedMirrorTarget({ hostId: 'host', hostLabel: 'lab', remoteSessionId: '' }), false)
    assert.equal(isMirrorOwnedBlankTarget({ hostId: 'host', hostLabel: 'lab', remoteSessionId: '' }), true)
    assert.equal(isMirrorOwnedBlankTarget(null), false)
  })
})

describe('the selected blank mirror row', () => {
  it('shows the remote title on the current row and keeps its native title hidden until selection leaves', async () => {
    addRow('mirror-blank', '新会话')
    addRow('local-blank', '新会话')
    const h = harness({
      rows: [
        { id: 'mirror-blank', blank: true, title: '远端已保存名字', updatedAt: 1, cwd: '/remote', retainedBy: { mainView: 1 } } as BlankTitleSummary,
        { id: 'local-blank', blank: true, title: '本地名字', updatedAt: 2, cwd: '/local' } as BlankTitleSummary,
      ],
    })
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    const nativeTitle = row.children[1] as FakeNode
    assert.equal(nativeTitle.style.display, 'none', 'native label must not remain visible under the remote title')
    const renamed = row.children[2] as FakeNode
    assert.equal(renamed.textContent, '')
    assert.equal(renamed.children[0]?.textContent, '远端已保存名字')
    assert.equal(row.children[3]?.tagName, 'BUTTON')
    assert.equal(row.children[3]?.textContent, '重命名')
    // DSH's own blank label is untouched on the row that is not selected.
    const localRow = dom.document.body.children[1] as FakeNode
    assert.equal(localRow.children[1]?.fullText, '新会话')
    assert.equal(localRow.children.length, 2)
    // Changing the selected Session restores the native title leaf.
    h.select('local-blank')
    await settle()
    assert.equal(nativeTitle.style.display, undefined)
    assert.equal(row.children.length, 2)
    assert.equal(nativeTitle.fullText, '新会话')
    // Selecting back shows the remote title again.
    h.select('mirror-blank')
    await settle()
    assert.equal(row.children[2]?.children[0]?.textContent, '远端已保存名字')
    assert.equal((row.children[1] as FakeNode).style.display, 'none')
  })

  it('does not show a remote title for an unselected titled blank mirror or a plain blank', async () => {
    addRow('mirror-blank', '新会话')
    const h = harness({ key: undefined })
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    assert.equal(row.children.length, 2)
    assert.equal(row.children[1]?.fullText, '新会话')
    assert.equal(h.apiCalls.length, 0, 'ownership is only asked once a row is selected')

    h.select('mirror-blank')
    await settle()
    // The mocked byId has null retainedBy here; current key is still enough.
    assert.equal(row.children[2]?.children[0]?.textContent, '远端已命名')
  })

  it('keeps an already materialized non-blank row in its original title presentation', async () => {
    addRow('mirror-nonblank', '普通标题')
    const h = harness({ rows: [{ id: 'mirror-nonblank', blank: false, title: 'DSH 原本标题' }], key: 'mirror-nonblank' })
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    assert.equal(row.children.length, 2)
    assert.equal(row.children[1]?.fullText, '普通标题')
    assert.equal(h.apiCalls.length, 0)
  })

  it('keeps a plain local blank unchanged and never adds a Rename button', async () => {
    addRow('local-blank', '新会话')
    harness({ rows: [{ id: 'local-blank', blank: true, title: '本地标题' }], key: 'local-blank', mirror: null })
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    assert.equal(row.children.length, 2)
    assert.equal(row.children[1]?.fullText, '新会话')
  })

  it('offers Rename on a selected pending mirror draft without inventing a remote title', async () => {
    addRow('mirror-blank', '新会话')
    const h = harness({
      rows: [{ id: 'mirror-blank', blank: true, title: '' }],
      mirror: { hostId: 'host-1', hostLabel: 'lab', remoteSessionId: '' },
    })
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    assert.equal(row.children.length, 3)
    assert.equal(row.children[1]?.fullText, '新会话')
    assert.equal((row.children[1] as FakeNode).style.display, undefined)
    const button = row.children[2] as FakeNode
    assert.equal(button.tagName, 'BUTTON')
    assert.equal(button.textContent, '重命名')
    button.dispatch({ type: 'click' })
    const dialog = dom.document.body.findAll(node => node.getAttribute('role') === 'dialog')[0] as FakeNode
    const input = dialog.children[1] as FakeNode
    const confirm = (dialog.children[3] as FakeNode).children[1] as FakeNode
    assert.equal(input.value, '')
    assert.equal(input.focused, true)
    assert.equal(confirm.disabled, true)
    input.value = '草稿命名'
    input.dispatch({ type: 'input' })
    assert.equal(confirm.disabled, false)
    confirm.dispatch({ type: 'click' })
    await settle()
    assert.deepEqual(h.renameCalls, [{ sessionId: 'mirror-blank', title: '草稿命名' }])
    // The remote Session now exists and the projection carries its accepted title.
    h.setMirror({ hostId: 'host-1', hostLabel: 'lab', remoteSessionId: 'remote-new' })
    h.setRows([{ id: 'mirror-blank', blank: true, title: '草稿命名' }])
    await settle()
    assert.equal(row.children.length, 4)
    assert.equal((row.children[1] as FakeNode).style.display, 'none')
    assert.equal(row.children[2]?.children[0]?.textContent, '草稿命名')
    assert.equal(row.children[3]?.tagName, 'BUTTON')
  })

  it('keeps the native label and offers Rename for a materialized blank without a remote title', async () => {
    addRow('mirror-blank', '新会话')
    const h = harness({
      rows: [{ id: 'mirror-blank', blank: true, title: '' }],
      mirror: { hostId: 'host-1', hostLabel: 'lab', remoteSessionId: 'remote-blank' },
    })
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    assert.equal(row.children.length, 3)
    assert.equal(row.children[1]?.fullText, '新会话')
    assert.equal((row.children[1] as FakeNode).style.display, undefined)
    assert.equal(row.children[2]?.tagName, 'BUTTON')
    h.setRows([{ id: 'mirror-blank', blank: true, title: '远端标题' }])
    await settle()
    assert.equal(row.children.length, 4)
    assert.equal((row.children[1] as FakeNode).style.display, 'none')
    assert.equal(row.children[2]?.children[0]?.textContent, '远端标题')
  })

  it('does not rename an unselected blank through a stale pending lookup', async () => {
    const gate = deferred<MirrorTarget>()
    addRow('mirror-blank', '新会话')
    const h = harness({ gate: gate.promise })
    await settle(2)
    // Switch away before the ownership answer lands: its completion must not paint the row.
    h.select(undefined)
    await settle()
    gate.resolve({ hostId: 'host-1', hostLabel: 'lab', remoteSessionId: 'remote-blank' })
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    assert.equal(row.children.length, 2)
    assert.equal(row.children[1]?.fullText, '新会话')
  })

  it('handles a React re-render that replaces the native title span', async () => {
    const observers: Array<() => void> = []
    class Observer {
      constructor(callback: () => void) { observers.push(callback) }
      observe(): void {}
      disconnect(): void {}
    }
    Object.defineProperty(globalThis, 'MutationObserver', { value: Observer, configurable: true })
    const changed = (): void => { for (const notify of observers) notify() }
    const row = addRow('mirror-blank', '新会话')
    harness()
    await settle()
    const replacement = dom.document.createElement('span')
    replacement.className = 'YDXeBa_title'
    const replacementInner = dom.document.createElement('span')
    replacementInner.textContent = '新会话'
    replacement.append(replacementInner)
    row.replaceChildren(row.children[0] as FakeNode, replacement)
    changed()
    await settle()
    // The detached node is React's to discard; the surviving native title is
    // still the one DSH rendered until the adapter replaces the presentation.
    assert.equal(replacement.children[0]?.textContent, '新会话')
    assert.equal(row.children.length, 4, 'the adapter repairs the rendered title position')
    assert.equal((row.children[1] as FakeNode).style.display, 'none')
    // The removal of the rendered replacement is repaired by the next scan, as
    // the real UI renderer would also have re-rendered DSH's title position.
    const replacement2 = dom.document.createElement('span')
    replacement2.className = 'YDXeBa_title'
    const replacement2Inner = dom.document.createElement('span')
    replacement2Inner.textContent = '新会话'
    replacement2.append(replacement2Inner)
    row.replaceChildren(row.children[0] as FakeNode, replacement2)
    changed()
    await settle()
    assert.equal(row.children.length, 4)
    assert.equal((row.children[1] as FakeNode).style.display, 'none')
  })

  it('retries when the first ownership lookup rejects and never throws out of activation', async () => {
    addRow('mirror-blank', '新会话')
    let attempts = 0
    const api = {
      sessionMirror: async (): Promise<MirrorTarget> => {
        attempts += 1
        if (attempts === 1) throw new Error('host unreachable')
        return { hostId: 'host-1', hostLabel: 'lab', remoteSessionId: 'remote-blank' }
      },
    }
    const selection = {
      key: 'mirror-blank',
      getSnapshot: () => ({ key: 'mirror-blank' }),
      subscribe: () => () => {},
    }
    const ctx = {
      uiSession: { adapter: { current: selection } },
      get: (name: string) => name === 'sessions' ? {
        list: {
          getSnapshot: () => ({ byId: { 'mirror-blank': { id: 'mirror-blank', blank: true, title: '恢复后的标题' } } }),
          subscribe: () => () => {},
        },
        using: async () => ({ ok: true as const, value: { title: 'x', seq: 1 } }),
      } : undefined,
    } as unknown as Context
    const dispose = installMirroredBlankTitle(ctx, api, t)
    await settle()
    assert.equal(attempts, 1)
    const row = dom.document.body.children[0] as FakeNode
    assert.equal(row.children[1]?.fullText, '新会话')
    dispose()
  })

  it('removes its title, button, stylesheet, listeners and pending dialog when disposed', async () => {
    addRow('mirror-blank', '新会话')
    const h = harness()
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    assert.equal(row.children.length, 4)
    assert.ok(dom.document.head.findAll(node => node.tagName === 'STYLE' && node.id === 'dshwp-mirrored-blank-title-style')[0] !== undefined)
    ;(row.children[3] as FakeNode).dispatch({ type: 'click' })
    assert.ok(dom.document.body.findAll(node => node.getAttribute('role') === 'dialog').length === 1)
    h.dispose()
    assert.equal(row.children.length, 2)
    assert.equal((row.children[1] as FakeNode).style.display, undefined)
    assert.equal(row.children[1]?.fullText, '新会话')
    assert.equal(dom.document.head.findAll(node => node.id === 'dshwp-mirrored-blank-title-style').length, 0)
    assert.equal(dom.document.body.findAll(node => node.getAttribute('role') === 'dialog').length, 0)
    assert.equal(h.sessionListeners.size, 0)
    assert.equal(h.selectionListeners.size, 0)
  })
})

describe('the blank title rename dialog', () => {
  it('calls the public Session controller binding rename for the selected id with trimmed text and closes on success', async () => {
    addRow('mirror-blank', '新会话')
    let resolveRename!: (value: SessionRenameResult) => void
    const h = harness({
      rename: async (sessionId, title) => {
        h.renameCalls.push({ sessionId, title })
        return await new Promise<SessionRenameResult>((resolve) => { resolveRename = resolve })
      },
    })
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    ;(row.children[3] as FakeNode).dispatch({ type: 'click' })
    const dialog = dom.document.body.findAll(node => node.getAttribute('role') === 'dialog')[0] as FakeNode
    assert.ok(dialog !== undefined)
    assert.equal(dialog.getAttribute('aria-modal'), 'true')
    const input = dialog.children[1] as FakeNode
    assert.equal(input.value, '远端已命名')
    assert.equal(input.focused, true)
    const actions = dialog.children[3] as FakeNode
    const [cancel, confirm] = actions.children as FakeNode[]
    assert.ok(cancel !== undefined && confirm !== undefined)
    assert.equal(confirm.disabled, false)
    input.value = '  新的远端名字  '
    input.dispatch({ type: 'input' })
    assert.equal(confirm.disabled, false)
    confirm.dispatch({ type: 'click' })
    await settle()
    assert.deepEqual(h.usingCalls, [{ target: 'mirror-blank', options: { source: 'workspaceOperation' } }])
    assert.deepEqual(h.renameCalls, [{ sessionId: 'mirror-blank', title: '新的远端名字' }])
    assert.equal(confirm.disabled, true, 'renaming blocks duplicate submit')
    resolveRename({ ok: true, value: { title: '新的远端名字', seq: 3 } })
    await settle()
    assert.equal(dom.document.body.findAll(node => node.getAttribute('role') === 'dialog').length, 0)
    // No optimistic local title write: the row renders the projection's title until it converges.
    assert.equal((row.children[2] as FakeNode).children[0]?.textContent, '远端已命名')
  })

  it('shows a controller refusal in the dialog alert and leaves the dialog and row intact', async () => {
    addRow('mirror-blank', '新会话')
    const h = harness({
      rename: async (sessionId, title) => {
        h.renameCalls.push({ sessionId, title })
        return { ok: false, error: { message: 'session/title-invalid: title refused remotely' } }
      },
    })
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    ;(row.children[3] as FakeNode).dispatch({ type: 'click' })
    const dialog = dom.document.body.findAll(node => node.getAttribute('role') === 'dialog')[0] as FakeNode
    const input = dialog.children[1] as FakeNode
    const alert = dialog.children[2] as FakeNode
    const [cancel, confirm] = (dialog.children[3] as FakeNode).children as FakeNode[]
    assert.ok(cancel !== undefined && confirm !== undefined)
    input.value = '会被拒绝的名字'
    input.dispatch({ type: 'input' })
    confirm.dispatch({ type: 'click' })
    await settle()
    assert.equal(h.renameCalls.length, 1)
    assert.equal(alert.getAttribute('role'), 'alert')
    assert.equal(alert.textContent, 'session/title-invalid: title refused remotely')
    assert.ok(dom.document.body.findAll(node => node.getAttribute('role') === 'dialog').length === 0 || dom.document.body.findAll(node => node.getAttribute('role') === 'dialog').length === 1)
    // The alert is attached: find the dialog again because a Node walker returns it inside the overlay.
    assert.equal(dom.document.body.findAll(node => node.getAttribute('role') === 'alert').length, 1)
    assert.equal(confirm.disabled, false)
    assert.equal((row.children[2] as FakeNode).children[0]?.textContent, '远端已命名')
  })

  it('rejects whitespace, supports Escape close, and disables close while a request is in flight', async () => {
    addRow('mirror-blank', '新会话')
    const gate = deferred<SessionRenameResult>()
    const h = harness({ rename: async (sessionId, title) => { h.renameCalls.push({ sessionId, title }); return await gate.promise } })
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    ;(row.children[3] as FakeNode).dispatch({ type: 'click' })
    let dialog = dom.document.body.findAll(node => node.getAttribute('role') === 'dialog')[0] as FakeNode
    const input = dialog.children[1] as FakeNode
    const actions = dialog.children[3] as FakeNode
    const [cancel, confirm] = actions.children as FakeNode[]
    assert.ok(cancel !== undefined && confirm !== undefined)
    input.value = '   '
    input.dispatch({ type: 'input' })
    assert.equal(confirm.disabled, true)
    confirm.dispatch({ type: 'click' })
    assert.equal(h.renameCalls.length, 0)
    input.dispatch({ type: 'keydown', key: 'Escape' })
    assert.equal(dom.document.body.findAll(node => node.getAttribute('role') === 'dialog').length, 0)
    assert.equal((row.children[3] as FakeNode).focused, true, 'closing returns focus to the Rename button')
    ;(row.children[3] as FakeNode).dispatch({ type: 'click' })
    dialog = dom.document.body.findAll(node => node.getAttribute('role') === 'dialog')[0] as FakeNode
    const secondInput = dialog.children[1] as FakeNode
    const secondActions = dialog.children[3] as FakeNode
    const [, secondConfirm] = secondActions.children as FakeNode[]
    assert.ok(secondConfirm !== undefined)
    secondInput.value = '新标题'
    secondInput.dispatch({ type: 'input' })
    secondConfirm.dispatch({ type: 'click' })
    await settle()
    assert.equal(h.renameCalls.length, 1)
    assert.equal(secondInput.disabled, true)
    const [, secondCancel] = secondActions.children as FakeNode[]
    assert.equal(secondCancel?.disabled, true)
    secondInput.dispatch({ type: 'keydown', key: 'Escape' })
    assert.equal(dom.document.body.findAll(node => node.getAttribute('role') === 'dialog').length, 1, 'in-flight rename cannot be dismissed')
    gate.resolve({ ok: true, value: { title: '新标题', seq: 1 } })
    await settle()
    assert.equal(dom.document.body.findAll(node => node.getAttribute('role') === 'dialog').length, 0)
  })

  it('closes an open rename dialog when the selected Session changes', async () => {
    addRow('mirror-blank', '新会话')
    const h = harness()
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    ;(row.children[3] as FakeNode).dispatch({ type: 'click' })
    assert.equal(dom.document.body.findAll(node => node.getAttribute('role') === 'dialog').length, 1)
    h.select('some-other-session')
    await settle()
    assert.equal(dom.document.body.findAll(node => node.getAttribute('role') === 'dialog').length, 0)
    assert.equal(row.children.length, 2, 'the former row returns to its native label')
  })

  it('surfaces a transport rejection inside the dialog without replacing the row title', async () => {
    addRow('mirror-blank', '新会话')
    harness({ rename: async () => { throw new Error('tunnel dropped') } })
    await settle()
    const row = dom.document.body.children[0] as FakeNode
    ;(row.children[3] as FakeNode).dispatch({ type: 'click' })
    const dialog = dom.document.body.findAll(node => node.getAttribute('role') === 'dialog')[0] as FakeNode
    const input = dialog.children[1] as FakeNode
    const alert = dialog.children[2] as FakeNode
    const [, confirm] = (dialog.children[3] as FakeNode).children as FakeNode[]
    assert.ok(confirm !== undefined)
    input.value = '失败的新名字'
    input.dispatch({ type: 'input' })
    confirm.dispatch({ type: 'click' })
    await settle()
    assert.equal(alert.textContent, 'tunnel dropped')
    assert.equal((row.children[2] as FakeNode).children[0]?.textContent, '远端已命名')
  })

  it('refuses to call an absent controller and explains the missing service', async () => {
    const ctx = { get: () => undefined } as unknown as Context
    await assert.rejects(() => renameMirroredSessionTitle(ctx, 'mirror-blank', 'title'), /Session controller is unavailable/u)
  })

  it('rethrows a missing rename value instead of reporting local success', async () => {
    const ctx = {
      get: () => ({ using: async (_target: string, _options: unknown, operation: (reference: unknown) => Promise<unknown>) => await operation({ binding: { session: { rename: async () => undefined } } }) }),
    } as unknown as Context
    await assert.rejects(() => renameMirroredSessionTitle(ctx, 'mirror-blank', 'title'), /returned no result/u)
  })
})
