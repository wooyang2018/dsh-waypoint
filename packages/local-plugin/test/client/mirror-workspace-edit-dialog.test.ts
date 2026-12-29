/**
 * The Edit workspace dialog for mirrored workspaces, driven through the fake DOM.
 *
 * The dialog is a DOM tree rather than a component: it reads the live title and
 * default environment from the Host through the mirror workspace Host API and
 * forwards every check, rename and folder write to the owning Host. It never
 * touches the local environment row. These cases pin the dialog's own contract
 * (which controls exist, when save is disabled, the rename-then-update order,
 * error mapping by code, the unavailable-folder marking and removal, adding a
 * remote folder through the picker) against a doubled HostsApi.
 *
 * Whether the real browser renders it identically to DSH's native dialog is a
 * visual acceptance question, not something this suite can prove.
 *
 * @module test/client/mirror-workspace-edit
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { Context } from '@deepseek-ai/cordis'
import { installFakeDom, uninstallFakeDom, type FakeDom, type FakeNode } from './fake-dom.ts'
import { zh } from '../../src/client/locale.ts'
import { openMirrorWorkspaceEdit } from '../../src/client/mirror-workspace-edit.tsx'
import { RemoteUiError } from '../../src/client/api.ts'
import type { HostsApi } from '../../src/client/api.ts'
import type { Translate } from '../../src/client/locale.ts'
import type { HostView } from '../../src/hosts/types.ts'

const t: Translate = key => (zh as Record<string, string>)[key] ?? key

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

class UiFailure extends RemoteUiError {
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details)
  }
}

interface Harness {
  readonly api: { [key: string]: unknown; mirrorWorkspaceEnvironment?: unknown }
  readonly calls: {
    reads: number
    updates: Array<{ resources: readonly { kind: 'dir'; path: string }[] }>
    renames: Array<{ title: string }>
    checks: Array<readonly { kind: 'dir'; path: string }[]>
  }
}

function harness(options: {
  title?: string
  resources?: readonly { kind: 'dir'; path: string }[]
  unavailable?: readonly { kind: 'dir'; path: string }[]
  readFailure?: Error
  updateFailure?: Error
  renameFailure?: Error
  hosts?: ReadonlyArray<{ id: string; phase: string }>
  pick?: string | null
} = {}): Harness {
  const current = {
    title: options.title ?? 'remote project',
    resources: [...(options.resources ?? [{ kind: 'dir' as const, path: '/srv/project' }])],
  }
  const calls: Harness['calls'] = { reads: 0, updates: [], renames: [], checks: [] }
  const api: Partial<HostsApi> = {
    state: async () => ({
      mirroredWorkspaces: [{ id: 'local-ws', hostId: 'host-1', title: current.title }],
      hosts: (options.hosts ?? [{ id: 'host-1', phase: 'connected' }]) as unknown as HostView[],
    } as unknown as Awaited<ReturnType<HostsApi['state']>>),
    mirrorWorkspaceEnvironment: async () => {
      calls.reads += 1
      if (options.readFailure !== undefined) throw options.readFailure
      return {
        title: current.title,
        environment: {
          environmentId: 'env-1',
          resources: [...current.resources],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      }
    },
    mirrorWorkspaceUpdateEnvironment: async (_localWorkspaceId, resources) => {
      calls.updates.push({ resources })
      if (options.updateFailure !== undefined) throw options.updateFailure
      current.resources = [...resources]
      return {
        environment: {
          environmentId: 'env-1',
          resources: [...current.resources],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      }
    },
    mirrorWorkspaceRename: async (_localWorkspaceId, title) => {
      calls.renames.push({ title })
      if (options.renameFailure !== undefined) throw options.renameFailure
      current.title = title
      return { workspaceId: 'remote-ws', title }
    },
    mirrorWorkspaceCheckResources: async (_localWorkspaceId, resources) => {
      calls.checks.push(resources)
      return { unavailable: [...(options.unavailable ?? [])] }
    },
    listDirectories: async (_hostId: string, path?: string) => ({ path: path ?? '~', parent: '/', entries: [], truncated: false }),
  }
  return { api, calls }
}

async function settle(): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) await new Promise(resolve => setTimeout(resolve, 0))
}

function dialogRoot(): FakeNode {
  const last = dom.overlays().at(-1)
  assert.ok(last !== undefined, 'the dialog overlay is on the page')
  return last
}

function textNodes(node: FakeNode): FakeNode[] {
  const out: FakeNode[] = []
  const walk = (current: FakeNode): void => {
    if (current.textContent !== '') out.push(current)
    for (const child of current.children) walk(child)
  }
  walk(node)
  return out
}

function buttonsByText(root: FakeNode, text: string): FakeNode[] {
  return root.querySelectorAll('button').filter(button => button.textContent.trim() === text)
}

async function open(h: Harness): Promise<FakeNode> {
  openMirrorWorkspaceEdit({ ctx: {} as Context, api: h.api as unknown as HostsApi, t }, 'local-ws')
  await settle()
  return dialogRoot()
}

describe('mirrored Edit workspace dialog', () => {
  it('shows the live title and folder list with the first folder as main', async () => {
    const h = harness({
      title: 'remote project',
      resources: [{ kind: 'dir', path: '/srv/project' }, { kind: 'dir', path: '/srv/docs' }],
    })
    const root = await open(h)
    assert.equal(h.calls.reads, 1)
    const input = root.querySelector('input')!
    assert.equal(input.value, 'remote project', 'the title comes from the Host read')
    const rows = root.querySelectorAll('li')
    assert.equal(rows.length, 2)
    assert.match(rows[0]!.fullText, /project/)
    assert.ok(textNodes(root).some(node => node.textContent === '主目录'), 'the first row is tagged main')
    assert.deepEqual(textNodes(root).filter(node => node.textContent === '设为主目录').length, 1)
  })

  it('renames first and then updates folders, keeping the applied rename when the folder write fails', async () => {
    const order: string[] = []
    const h = harness({
      resources: [{ kind: 'dir', path: '/srv/project' }, { kind: 'dir', path: '/srv/docs' }],
      renameFailure: undefined,
      updateFailure: new UiFailure('agent/error', 'denied', { remoteCode: 'workspace/environment-resources-invalid' }),
    })
    const state = h.api as { mirrorWorkspaceRename: (id: string, title: string) => Promise<{ workspaceId: string; title: string }>; mirrorWorkspaceUpdateEnvironment: (id: string, resources: readonly { kind: 'dir'; path: string }[]) => Promise<unknown> }
    const originalRename = state.mirrorWorkspaceRename
    const originalUpdate = state.mirrorWorkspaceUpdateEnvironment
    state.mirrorWorkspaceRename = async (id, title) => { order.push('rename'); return await originalRename(id, title) }
    state.mirrorWorkspaceUpdateEnvironment = async (id, resources) => { order.push('update'); return await originalUpdate(id, resources) }
    const root = await open(h)
    const input = root.querySelector('input')!
    input.value = 'renamed project'
    input.dispatch({ type: 'input' })
    const rows = root.querySelectorAll('li')
    rows[1]!.querySelectorAll('button').find(button => button.textContent === '×')!.dispatch({ type: 'click' })
    buttonsByText(root, '保存')[0]!.dispatch({ type: 'click' })
    await settle()
    assert.deepEqual(order, ['rename', 'update'])
    assert.deepEqual(h.calls.renames, [{ title: 'renamed project' }])
    assert.deepEqual(h.calls.updates, [{ resources: [{ kind: 'dir', path: '/srv/project' }] }])
    // The rename stays applied: the dialog stays open, still holding the new title.
    assert.equal(root.querySelector('input')!.value, 'renamed project')
    const error = root.querySelectorAll('div').find(node => node.attributes.get('role') === 'alert')
    assert.ok(error !== undefined)
    assert.notEqual(error.textContent, '')
  })

  it('updates folders without rename when only folders changed', async () => {
    const h = harness({
      resources: [{ kind: 'dir', path: '/srv/project' }, { kind: 'dir', path: '/srv/docs' }],
      unavailable: [{ kind: 'dir', path: '/srv/docs' }],
    })
    const root = await open(h)
    assert.ok(h.calls.checks.length >= 1, 'opening checks the folders on the Host')
    const rows = root.querySelectorAll('li')
    // Removing the second folder is enabled; removing the sole first folder is not.
    const removeButtons = rows[1]!.querySelectorAll('button').filter(button => button.textContent === '×')
    assert.equal(removeButtons.length, 1)
    removeButtons[0]!.dispatch({ type: 'click' })
    const save = buttonsByText(root, '保存')[0]!
    save.dispatch({ type: 'click' })
    await settle()
    assert.deepEqual(h.calls.updates, [{ resources: [{ kind: 'dir', path: '/srv/project' }] }])
    assert.deepEqual(h.calls.renames, [])
  })

  it('keeps the save button disabled until the Host read completes and while the title is blank', async () => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const h = harness({ title: 'remote project' })
    const originalRead = h.api.mirrorWorkspaceEnvironment as (localId: string) => Promise<unknown>
    h.api.mirrorWorkspaceEnvironment = async (localId: string) => {
      await pending
      return await originalRead(localId)
    }
    openMirrorWorkspaceEdit({ ctx: {} as Context, api: h.api as unknown as HostsApi, t }, 'local-ws')
    await settle()
    let root = dialogRoot()
    assert.equal(buttonsByText(root, '保存')[0]!.disabled, true, 'not enabled before the Host read')
    release()
    await settle()
    root = dialogRoot()
    assert.equal(buttonsByText(root, '保存')[0]!.disabled, false)
    const input = root.querySelector('input')!
    input.value = '   '
    input.dispatch({ type: 'input' })
    assert.equal(buttonsByText(root, '保存')[0]!.disabled, true, 'blank title cannot be saved')
  })

  it('maps workspace/environment-resources-invalid to the unavailable-folder copy and rechecks', async () => {
    const h = harness({
      updateFailure: new UiFailure('agent/error', 'invalid', { remoteCode: 'workspace/environment-resources-invalid' }),
      unavailable: [{ kind: 'dir', path: '/srv/project' }],
      resources: [{ kind: 'dir', path: '/srv/project' }, { kind: 'dir', path: '/srv/docs' }],
    })
    const root = await open(h)
    const rows = root.querySelectorAll('li')
    rows[1]!.querySelectorAll('button').find(button => button.textContent === '×')!.dispatch({ type: 'click' })
    buttonsByText(root, '保存')[0]!.dispatch({ type: 'click' })
    await settle()
    assert.ok(h.calls.updates.length === 1)
    const error = root.querySelectorAll('div').find(node => node.attributes.get('role') === 'alert')
    assert.ok(error !== undefined)
    assert.match(error.textContent, /标记为「不可用」的文件夹/)
    // Recheck ran after the failure and re-marked the unavailable path.
    await settle()
    assert.ok(h.calls.checks.length >= 2)
    assert.ok(root.querySelectorAll('li')[0]!.fullText.includes('不可用'))
  })

  it('shows the gone copy for workspace/not-found and keeps the dialog open', async () => {
    const h = harness({
      renameFailure: new UiFailure('agent/error', 'gone', { remoteCode: 'workspace/not-found' }),
    })
    const root = await open(h)
    const input = root.querySelector('input')!
    input.value = 'new name'
    input.dispatch({ type: 'input' })
    buttonsByText(root, '保存')[0]!.dispatch({ type: 'click' })
    await settle()
    const error = root.querySelectorAll('div').find(node => node.attributes.get('role') === 'alert')
    assert.ok(error !== undefined)
    assert.match(error.textContent, /此工作区已不存在/)
    assert.ok(buttonsByText(root, '保存').length > 0, 'the dialog stays on screen')
  })

  it('adds a remote folder picked through the plugin picker', async () => {
    const h = harness({ hosts: [{ id: 'host-1', phase: 'connected' }] })
    const root = await open(h)
    buttonsByText(root, '+ 添加文件夹')[0]!.dispatch({ type: 'click' })
    await settle()
    // The remote directory browser is its own overlay; drive its path field to a folder and pick it.
    const browser = dom.overlays().at(-1)!
    assert.notEqual(browser, root.parent, 'the folder browser is on top')
    const pathInput = browser.querySelectorAll('input').at(-1)!
    pathInput.value = '/srv/new-folder/'
    pathInput.dispatch({ type: 'keydown', key: 'Enter' })
    await settle()
    const use = dialogRoot().querySelectorAll('button').find(button => button.textContent.trim() === '使用此目录')
    assert.ok(use !== undefined, 'the picker has a use-this-folder button')
    use.dispatch({ type: 'click' })
    await settle()
    const rows = root.querySelectorAll('li')
    assert.equal(rows.some(row => row.fullText.includes('new-folder')), true)
  })

  it('reports a disconnected host instead of opening the picker', async () => {
    const h = harness({ hosts: [{ id: 'host-1', phase: 'disconnected' }] })
    const root = await open(h)
    buttonsByText(root, '+ 添加文件夹')[0]!.dispatch({ type: 'click' })
    await settle()
    const error = root.querySelectorAll('div').find(node => node.attributes.get('role') === 'alert')
    assert.ok(error !== undefined)
    assert.match(error.textContent, /未连接/)
  })
})
