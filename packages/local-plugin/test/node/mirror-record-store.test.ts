/**
 * The record store's ownership boundary: it owns the file format, not mirror
 * decisions, and each write is serialized without allowing a failed write to
 * poison the next one.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { MirrorRecordStore } from '../../src/mirror/record-store.ts'

const dirs: string[] = []
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function stateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-record-store-'))
  dirs.push(dir)
  return dir
}

describe('mirror record store', () => {
  it('writes the snapshot as given; replay tables belong to the sidecar and are not its concern', async () => {
    const dir = await stateDir()
    const store = new MirrorRecordStore({ stateDir: dir })
    await store.write({
      version: 1,
      sessions: {
        one: {
          hostId: 'host-a',
          remoteSessionId: 'remote-one',
          localSessionId: 'local-one',
          anchor: '/anchor',
          lastSeq: 7,
          localSeqAtLastSeq: 3,
          updatedAt: '2026-12-24T00:00:00.000Z',
        },
      },
      workspaces: {},
      testHidden: [],
    })
    const parsed = JSON.parse(await readFile(store.recordPath, 'utf8')) as {
      sessions: { one: Record<string, unknown> }
    }
    assert.deepEqual(parsed.sessions.one, {
      hostId: 'host-a',
      remoteSessionId: 'remote-one',
      localSessionId: 'local-one',
      anchor: '/anchor',
      lastSeq: 7,
      localSeqAtLastSeq: 3,
      updatedAt: '2026-12-24T00:00:00.000Z',
    })
    assert.equal(store.recordPath, join(dir, 'mirrors.json'))
  })

  it('serializes writes and lets the next save run after a failed one', async () => {
    const dir = await stateDir()
    const store = new MirrorRecordStore({ stateDir: dir })
    const first = store.write({
      version: 1,
      sessions: { first: {
        hostId: 'host-a',
        remoteSessionId: 'remote-first',
        localSessionId: 'local-first',
        anchor: '/anchor',
        lastSeq: 0,
        localSeqAtLastSeq: 0,
        updatedAt: '2026-12-24T00:00:00.000Z',
      } },
      workspaces: {},
      testHidden: [],
    })
    const second = store.write({
      version: 1,
      sessions: { second: {
        hostId: 'host-a',
        remoteSessionId: 'remote-second',
        localSessionId: 'local-second',
        anchor: '/anchor',
        lastSeq: 0,
        localSeqAtLastSeq: 0,
        updatedAt: '2026-12-24T00:00:00.000Z',
      } },
      workspaces: {},
      testHidden: [],
    })
    await Promise.all([first, second])
    const parsed = JSON.parse(await readFile(store.recordPath, 'utf8')) as {
      sessions: Record<string, unknown>
    }
    assert.deepEqual(Object.keys(parsed.sessions), ['second'], 'the later write is the last one durable')

    // A bad destination makes the write fail; the store's chain must still
    // run the following write once the destination is usable again.
    const badDir = await stateDir()
    const badStore = new MirrorRecordStore({ stateDir: badDir })
    await rm(badDir, { recursive: true, force: true })
    await writeFile(badDir, 'occupied')
    await assert.rejects(badStore.write({ version: 1, sessions: {}, workspaces: {}, testHidden: [] }))
    await rm(badDir, { force: true })
    await mkdir(badDir, { recursive: true })
    await badStore.write({
      version: 1,
      sessions: { recovered: {
        hostId: 'host-a',
        remoteSessionId: 'remote-recovered',
        localSessionId: 'local-recovered',
        anchor: '/anchor',
        lastSeq: 0,
        localSeqAtLastSeq: 0,
        updatedAt: '2026-12-24T00:00:00.000Z',
      } },
      workspaces: {},
      testHidden: [],
    })
    const recovered = JSON.parse(await readFile(badStore.recordPath, 'utf8')) as {
      sessions: Record<string, unknown>
    }
    assert.deepEqual(Object.keys(recovered.sessions), ['recovered'])
  })

  it('reports a missing record and a known version differently from damaged input', async () => {
    const dir = await stateDir()
    const store = new MirrorRecordStore({ stateDir: dir })
    const parseCurrent = (raw: unknown): Readonly<Record<string, unknown>> | undefined => {
      const doc = raw as { version?: unknown }
      return doc.version === 1 ? {} : undefined
    }
    const missing = await store.load(parseCurrent, 1)
    assert.equal(missing.kind, undefined)
    assert.equal(missing.records, undefined)

    await writeFile(store.recordPath, '{"version":99,"sessions":{}}')
    const wrong = await store.load(parseCurrent, 1)
    assert.equal(wrong.kind, 'version')
    assert.equal(wrong.version, 99)

    await writeFile(store.recordPath, '{"version":1,"sessions":[]}')
    const current = await store.load(parseCurrent, 1)
    assert.equal(current.kind, undefined, 'an empty shape object still parses as the current version')

    await writeFile(store.recordPath, '{"version":1}')
    const currentBroken = await store.load(raw => (raw as { sessions?: unknown }).sessions === undefined ? undefined : {}, 1)
    assert.equal(currentBroken.kind, 'damaged', 'a current-version document with a broken shape is damage, not a version discard')

    await writeFile(store.recordPath, '{"version":"soon","sessions":{}}')
    const stringVersion = await store.load(parseCurrent, 1)
    assert.equal(stringVersion.kind, 'damaged')

    await writeFile(store.recordPath, '{')
    const damaged = await store.load(parseCurrent, 1)
    assert.equal(damaged.kind, 'damaged')
    assert.ok(damaged.failure instanceof Error)
  })

  it('archives the record and its companion bytes without deriving paths from their content', async () => {
    const dir = await stateDir()
    const store = new MirrorRecordStore({ stateDir: dir })
    const original = '{"version":"../../../escape","marker":1}\n'
    const companion = join(dir, 'mirror-windows.json')
    await writeFile(store.recordPath, original)
    await writeFile(companion, '{"version":1,"windows":{"old":[[0,1]]}}\n')

    const archiveDir = await store.discardRecord([companion])
    assert.ok(archiveDir.startsWith(join(dir, 'discarded')))
    assert.equal(await readFile(join(archiveDir, 'mirrors.json'), 'utf8'), original)
    assert.equal(await readFile(join(archiveDir, 'mirror-windows.json'), 'utf8'), '{"version":1,"windows":{"old":[[0,1]]}}\n')
    await assert.rejects(readFile(store.recordPath, 'utf8'))
    await assert.rejects(readFile(companion, 'utf8'))

    await writeFile(store.recordPath, original)
    const next = await store.discardRecord([companion])
    assert.notEqual(next, archiveDir, 'a second discard never overwrites the previous archive')
    assert.equal(await readFile(join(archiveDir, 'mirrors.json'), 'utf8'), original)
  })

  it('ignores a companion that does not exist', async () => {
    const dir = await stateDir()
    const store = new MirrorRecordStore({ stateDir: dir })
    await writeFile(store.recordPath, '{"version":0,"sessions":{}}\n')
    const archiveDir = await store.discardRecord([join(dir, 'missing-sidecar.json')])
    assert.equal(await readFile(join(archiveDir, 'mirrors.json'), 'utf8'), '{"version":0,"sessions":{}}\n')
  })
})
