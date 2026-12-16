/**
 * The mirror record is not conversation history: it is a build-specific routing
 * table. These cases cover two opposite outcomes for an unusable record:
 *
 * - a readable document of another version is archived and replaced by the
 *   current format, with mappings rebuilt from the remote catalogue;
 * - damaged JSON, an unreadable file, or a current-version document of the
 *   wrong shape is named, left untouched, and keeps mirroring refused.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

type Fixture = ReturnType<typeof harness>
const HOST_ID = 'host-test'

/** The record as it sits on disk, including the version this fixture's `state()` omits. */
interface StoredRecord {
  version: number
  sessions: Record<string, { remoteSessionId: string; localSessionId: string; remoteWorkspaceId?: unknown; lastSeq?: number }>
  workspaces: Record<string, { anchor: string }>
}

async function readRecord(test: Fixture): Promise<StoredRecord> {
  return JSON.parse(await readFile(join(test.stateDir, 'mirrors.json'), 'utf8')) as StoredRecord
}

/** Mount one mirror normally, so a record exists on disk. */
async function mounted(): Promise<Fixture> {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  return test
}

/** What `mirrors.json` holds, so a case can damage exactly one field. */
async function recordBytes(test: Fixture): Promise<string> {
  return readFile(join(test.stateDir, 'mirrors.json'), 'utf8')
}

/**
 * Start a second service over the same state directory.
 *
 * `harness()` makes its own directory, so this is the one seam a case needs: the
 * fixture's state directory is reused by writing the damaged file there and letting
 * a fresh service read it.
 */
async function restartWith(test: Fixture, damage: (raw: string) => string): Promise<Fixture> {
  const raw = await recordBytes(test)
  await test.service.dispose()
  await writeFile(join(test.stateDir, 'mirrors.json'), damage(raw))
  return test
}

describe('a mirror record of another version is discarded', () => {
  it('archives the record and sidecar, then seeds fresh local identities in the current format', async () => {
    const test = await mounted()
    try {
      const before = await readRecord(test)
      const oldEntry = Object.entries(before.sessions)[0]
      assert.ok(oldEntry !== undefined)
      const [oldKey, oldRecord] = oldEntry
      const oldId = oldRecord.localSessionId
      await test.service.dispose()
      const oldBytes = (await recordBytes(test)).replace(/"version":\s*2/u, '"version": 1')
      await writeFile(join(test.stateDir, 'mirrors.json'), oldBytes)
      await writeFile(join(test.stateDir, 'mirror-windows.json'), '{"version":1,"windows":{"old":[[0,1]]}}\n')
      await mkdir(join(test.dshHome, 'sessions', 'bucket', oldId), { recursive: true })

      const second = test.newService()
      await second.start()
      try {
        const discardedRoot = join(test.stateDir, 'discarded')
        const archives = await readdir(discardedRoot)
        assert.equal(archives.length, 1)
        const archive = join(discardedRoot, archives[0]!)
        assert.equal(await readFile(join(archive, 'mirrors.json'), 'utf8'), oldBytes)
        assert.equal(await readFile(join(archive, 'mirror-windows.json'), 'utf8'), '{"version":1,"windows":{"old":[[0,1]]}}\n')
        assert.ok(await recordBytes(test))
        assert.ok(
          test.warnings.some(line => line.includes('moved the mirror record of version') && line.includes(' 1 ') && line.includes(archive)),
          `the archive is named: ${test.warnings.join(' | ')}`,
        )
        const after = await readRecord(test)
        assert.equal(after.version, 2)
        const fresh = after.sessions[oldKey]
        assert.ok(fresh !== undefined)
        assert.notEqual(fresh.localSessionId, oldId, 'a fresh local identity is generated for the new mapping')
        assert.equal('remoteWorkspaceId' in fresh, false, 'the record is written in the current shape')
        assert.equal(second.localSessionId(HOST_ID, parent.sessionId), fresh.localSessionId)
        assert.equal(test.archivedSessionIds.includes(oldId), true, 'the old projection is hidden locally, not offered as a native Session')
        await second.sync()
        const again = await readRecord(test)
        assert.equal(again.version, 2)
        assert.equal(again.sessions[oldKey]?.localSessionId, fresh.localSessionId)
        assert.equal((await readdir(discardedRoot)).length, 1, 'a matching record is never archived or discarded again')
      } finally {
        await second.dispose()
      }
    } finally { await test.ctx.fiber.dispose() }
  })

  it('discards a record newer than this build without reading its structure', async () => {
    const test = await mounted()
    try {
      await test.service.dispose()
      const future = '{"version":99,"sessions":{"future":{"unknown":true}},"workspaces":[],"extra":"kept"}\n'
      await writeFile(join(test.stateDir, 'mirrors.json'), future)
      await mkdir(join(test.dshHome, 'sessions', 'bucket', 'session-old'), { recursive: true })
      const second = test.newService()
      await second.start()
      try {
        const archives = await readdir(join(test.stateDir, 'discarded'))
        assert.equal(archives.length, 1)
        assert.equal(await readFile(join(test.stateDir, 'discarded', archives[0]!, 'mirrors.json'), 'utf8'), future)
        const after = await readRecord(test)
        assert.equal(after.version, 2)
        assert.ok(Object.values(after.sessions).every(record => record.localSessionId !== 'session-old'))
        assert.ok(test.sessions.get('session-old' as never) === undefined)
      } finally {
        await second.dispose()
      }
    } finally { await test.ctx.fiber.dispose() }
  })

  it('keeps refusing when an old-version record cannot be moved', async () => {
    const test = await mounted()
    try {
      await test.service.dispose()
      const old = (await recordBytes(test)).replace(/"version":\s*2/u, '"version": 1')
      await writeFile(join(test.stateDir, 'mirrors.json'), old)
      // A file where the archive directory belongs makes the move fail before
      // anything is renamed, on every platform.
      const blocked = join(test.stateDir, 'discarded')
      await rm(blocked, { recursive: true, force: true })
      await writeFile(blocked, 'occupied')
      const second = test.newService()
      await second.start()
      try {
        assert.ok(
          test.warnings.some(line => line.includes('could not move the record of version') && line.includes(' 1 ')),
          `the failed archive is named: ${test.warnings.join(' | ')}`,
        )
        assert.equal(second.localSessionId(HOST_ID, parent.sessionId), undefined, 'nothing may be seeded over an unarchived record')
        await assert.rejects(second.syncHostNow(HOST_ID))
      } finally {
        await second.dispose()
      }
    } finally { await test.ctx.fiber.dispose() }
  })
})

describe('a mirror record this build cannot use', () => {
  it('refuses to re-map every Session over unparseable JSON and never overwrites it on disposal', async () => {
    const test = await mounted()
    try {
      await restartWith(test, () => '{"version": 1, "sessions": ')
      const before = await recordBytes(test)
      const second = test.newService()
      await second.start()
      try {
        assert.ok(
          test.warnings.some(line => /could not read/u.test(line) && /Unexpected end of JSON input/u.test(line)),
          `the damage is named rather than swallowed: ${test.warnings.join(' | ')}`,
        )
        assert.equal(await recordBytes(test), before, 'the damaged file is left as it was so it can still be inspected')
      } finally {
        await second.dispose()
      }
      assert.equal(await recordBytes(test), before, 'disposing a refused service leaves the damaged file untouched')
    } finally { await test.ctx.fiber.dispose() }
  })

  it('treats a current-version record with a broken shape as damage, not as an old cache', async () => {
    const test = await mounted()
    try {
      await restartWith(test, raw => { const parsed = JSON.parse(raw) as Record<string, unknown>; parsed.sessions = []; return JSON.stringify(parsed) })
      const before = await recordBytes(test)
      const windowsBefore = await readFile(join(test.stateDir, 'mirror-windows.json'), 'utf8').catch(() => undefined)
      assert.deepEqual((JSON.parse(before) as { sessions: unknown }).sessions, [], 'the fixture replaced the session table with an invalid shape')
      const second = test.newService()
      await second.start()
      try {
        assert.ok(
          test.warnings.some(line => /could not read/u.test(line) && /not a valid document/u.test(line)),
          `broken current-version shape is named: ${test.warnings.join(' | ')}`,
        )
        assert.equal(second.localSessionId(HOST_ID, parent.sessionId), undefined, 'a shape failure is not discarded and rebuilt over')
        assert.equal(await recordBytes(test), before)
      } finally {
        await second.dispose()
      }
      assert.equal(await recordBytes(test), before)
      assert.equal(
        await readFile(join(test.stateDir, 'mirror-windows.json'), 'utf8').catch(() => undefined),
        windowsBefore,
        'the sidecar is not rewritten either',
      )
    } finally { await test.ctx.fiber.dispose() }
  })

  it('still rebuilds when there is simply no record yet', async () => {
    const test = await mounted()
    try {
      test.setSnapshot(parent.sessionId, { ...parentSnapshot([]), cursor: 1 })
      await test.service.sync()
      assert.deepEqual(
        test.warnings.filter(line => /could not read|not valid JSON|refusing to re-map/u.test(line)),
        [],
               'a missing record is not a fault',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
