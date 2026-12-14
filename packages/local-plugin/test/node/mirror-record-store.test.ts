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
  it('strips the replay table from the per-event file while keeping the rest of the snapshot', async () => {
    const dir = await stateDir()
    const store = new MirrorRecordStore({ stateDir: dir })
    await store.write({
      version: 1,
      sessions: {
        one: {
          lastSeq: 7,
          replayWindow: [[0, 1], [1, 2]],
        },
      },
    })
    const parsed = JSON.parse(await readFile(store.recordPath, 'utf8')) as {
      sessions: { one: Record<string, unknown> }
    }
    assert.equal(parsed.sessions.one.lastSeq, 7)
    assert.equal('replayWindow' in parsed.sessions.one, false)
    assert.equal(store.recordPath, join(dir, 'mirrors.json'))
  })

  it('serializes writes and lets the next save run after a failed one', async () => {
    const dir = await stateDir()
    const store = new MirrorRecordStore({ stateDir: dir })
    const first = store.write({ version: 1, sessions: { first: {} } })
    const second = store.write({ version: 1, sessions: { second: {} } })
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
    await assert.rejects(badStore.write({ version: 1, sessions: {} }))
    await rm(badDir, { force: true })
    await mkdir(badDir, { recursive: true })
    await badStore.write({ version: 1, sessions: { recovered: {} } })
    const recovered = JSON.parse(await readFile(badStore.recordPath, 'utf8')) as {
      sessions: Record<string, unknown>
    }
    assert.deepEqual(Object.keys(recovered.sessions), ['recovered'])
  })

  it('reports a missing record and a known version differently from damaged input', async () => {
    const dir = await stateDir()
    const store = new MirrorRecordStore({ stateDir: dir })
    const missing = await store.load(() => ({ ok: true }))
    assert.equal(missing.kind, undefined)
    assert.equal(missing.records, undefined)

    await writeFile(store.recordPath, '{"version":99,"sessions":{}}')
    const wrong = await store.load(raw => {
      const doc = raw as { version?: number }
      return doc.version === 1 ? {} : undefined
    })
    assert.equal(wrong.kind, 'version')
    assert.equal(wrong.version, 99)

    await writeFile(store.recordPath, '{')
    const damaged = await store.load(() => ({}))
    assert.equal(damaged.kind, 'damaged')
    assert.ok(damaged.failure instanceof Error)
  })
})

