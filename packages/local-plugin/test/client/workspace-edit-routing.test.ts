/**
 * `uiWorkspace.editProject` routes mirrored workspaces to the plugin dialog and
 * leaves local workspaces on the native method.
 *
 * Both native edit entry points (the workspace context menu and the Session
 * panel's environment row) go through `editProject`, so covering this one
 * method covers both. The stock method must be called for a local workspace with
 * its call-time receiver and the original argument, exactly as if the adapter
 * were absent.
 *
 * @module test/client/workspace-edit-routing
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { installFakeDom, uninstallFakeDom } from './fake-dom.ts'
import { installWorkspaceEditRouting } from '../../src/client/workspace-edit.ts'

async function settle(): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) await new Promise(resolve => setTimeout(resolve, 0))
}

describe('mirrored Edit workspace routing', () => {
  it('opens the plugin dialog for a mirrored workspace and the native dialog for a local one', async () => {
    const native: Array<{ receiver: unknown; workspaceId: unknown }> = []
    // The dialog module is replaced by testing the seam: `openMirrorWorkspaceEdit`
    // is imported directly by the installer, so a mirrored id is observed through
    // the dialog's Host read instead — a doubled API whose read records the id.
    const reads: string[] = []
    const api = {
      state: async () => ({
        mirroredWorkspaces: [{ id: 'mirror-ws', hostId: 'host-1', title: 'Remote' }],
        hosts: [{ id: 'host-1', phase: 'connected' }],
      }),
      mirrorWorkspaceEnvironment: async (localId: string) => {
        reads.push(localId)
        return { title: 'Remote', environment: { environmentId: 'e1', resources: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } }
      },
      mirrorWorkspaceCheckResources: async () => ({ unavailable: [] }),
      listDirectories: async () => ({ path: '/', parent: '/', entries: [], truncated: false }),
    }
    const saved = {
      document: (globalThis as { document?: unknown }).document,
      window: (globalThis as { window?: unknown }).window,
      HTMLStyleElement: (globalThis as { HTMLStyleElement?: unknown }).HTMLStyleElement,
      Element: (globalThis as { Element?: unknown }).Element,
      Node: (globalThis as { Node?: unknown }).Node,
    }
    installFakeDom()
    try {
      const service = {
        editProject(this: unknown, workspaceId: unknown) {
          native.push({ receiver: this, workspaceId })
        },
      }
      const ctx = { uiWorkspace: service }
      installWorkspaceEditRouting(ctx as never, api as never, (key: string) => key)
      await settle()
      service.editProject('mirror-ws')
      service.editProject('local-ws')
      await settle()
      assert.deepEqual(native, [{ receiver: service, workspaceId: 'local-ws' }])
      assert.deepEqual(reads, ['mirror-ws'])
    } finally {
      uninstallFakeDom(saved)
    }
  })

  it('does nothing when the client service lacks editProject', () => {
    const ctx = { uiWorkspace: {} }
    assert.doesNotThrow(() => { installWorkspaceEditRouting(ctx as never, {} as never, (key: string) => key) })
  })
})
