/**
 * When a record of another version is discarded, its old local projections are
 * no longer mapped. This file pins the local-only retirement that follows:
 * only rows and Sessions below this plugin's own `anchors` root are
 * archived and removed; native local workspaces and the remote are untouched.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

type Fixture = ReturnType<typeof harness>

async function writeOldRecord(test: Fixture): Promise<void> {
  await mkdir(test.stateDir, { recursive: true })
  await writeFile(join(test.stateDir, 'mirrors.json'), JSON.stringify({
    version: 1,
    sessions: {
      'old-host:session-old': { hostId: 'old-host', remoteSessionId: 'session-old', localSessionId: 'session-old-ws', remoteWorkspaceId: 'old-ws', anchor: '/old', lastSeq: 1 },
    },
    workspaces: {
      'old-host:old-ws': { hostId: 'old-host', remoteWorkspaceId: 'old-ws', localWorkspaceId: 'old-row', anchor: '/old', title: 'old' },
    },
  }))
}

describe('retiring projections of a discarded record', () => {
  it('archives and removes only rows below the plugin anchors root', async () => {
    const test = harness()
    try {
      const anchors = join(test.stateDir, 'anchors')
      const owned = join(anchors, 'old-host', 'old-ws')
      const ownedNested = join(anchors, 'old-host', 'old-ws-nested')
      const sibling = `${anchors}-twin`
      const native = join(test.stateDir, 'native-project')
      await mkdir(owned, { recursive: true })
      await mkdir(ownedNested, { recursive: true })
      await mkdir(sibling, { recursive: true })
      await mkdir(native, { recursive: true })
      test.seedWorkspace('owned-row', owned, ['session-old-ws', 'session-old-from-list'])
      test.seedWorkspace('native-row', native, ['session-native'])
      test.seedWorkspace('twin-row', sibling, ['session-twin'])
      test.ctx.provide('sessionPersistence', {
        list: async () => [
          { header: { id: 'session-old-ungrouped', cwd: join(ownedNested, 'child') } },
          { header: { id: 'session-anchor-itself', cwd: anchors } },
          { header: { id: 'session-native', cwd: native } },
        ],
      } as never)
      await writeOldRecord(test)
      test.setRemote([parent])
      test.setSnapshot(parent.sessionId, parentSnapshot([]))

      await test.service.start()
      try {
        const state = JSON.parse(await readFile(join(test.stateDir, 'mirrors.json'), 'utf8')) as {
          version: number
          sessions: Record<string, { localSessionId: string }>
        }
        assert.equal(state.version, 2)
        const fresh = state.sessions[`host-test:${parent.sessionId}`]
        assert.ok(fresh !== undefined)
        assert.equal(test.service.mirrorFor('session-old-ws'), undefined)
        assert.ok(test.archivedSessionIds.includes('session-old-ws'))
        assert.ok(test.archivedSessionIds.includes('session-old-from-list'))
        assert.ok(test.archivedSessionIds.includes('session-old-ungrouped'))
        assert.equal(test.archivedSessionIds.includes('session-twin'), false, 'a sibling directory sharing the prefix is native')
        assert.equal(test.archivedSessionIds.includes('session-native'), false, 'a real local workspace is never archived')
        assert.equal(test.archivedSessionIds.includes('session-anchor-itself'), false, 'the anchors root itself is not a projection')
        assert.equal(test.registry.get('owned-row' as never), undefined, 'the old plugin workspace row is removed')
        assert.ok(test.registry.get('native-row' as never), 'the native local row stays')
        assert.ok(test.registry.get('twin-row' as never), 'the sibling row stays')
      } finally {
        await test.service.dispose()
      }
    } finally { await test.ctx.fiber.dispose() }
  })

  it('keeps seeding when the cleanup capabilities are unavailable', async () => {
    const test = harness()
    try {
      Reflect.deleteProperty(test.registry, 'list')
      await writeOldRecord(test)
      test.setRemote([parent])
      test.setSnapshot(parent.sessionId, parentSnapshot([]))
      await test.service.start()
      try {
        assert.ok(
          test.warnings.some(line => /workspace registry cannot be listed/u.test(line)),
          `missing listing is reported: ${test.warnings.join(' | ')}`,
        )
        const state = JSON.parse(await readFile(join(test.stateDir, 'mirrors.json'), 'utf8')) as {
          version: number
          sessions: Record<string, { localSessionId: string }>
        }
        assert.equal(state.version, 2)
        assert.ok(state.sessions[`host-test:${parent.sessionId}`] !== undefined, 'the new mapping is built regardless')
      } finally {
        await test.service.dispose()
      }
    } finally { await test.ctx.fiber.dispose() }
  })
})
