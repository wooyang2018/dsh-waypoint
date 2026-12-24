/**
 * The replay-window owner holds both durable-record stores and the tables between
 * them. These cases pin the tail derivation, mounted-only refresh, pruning,
 * adoption, archive cleanup, and the write order that keeps the sidecar
 * fail-soft while `mirrors.json` owns the awaited outcome.
 *
 * @module test/mirror-replay-windows
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import {
  MIRROR_REPLAY_WINDOW,
  MirrorReplayWindows,
  replayWindowPairs,
  type MirrorReplayWindowsOptions,
} from '../../src/mirror/replay-windows.ts'
import { loadWindows, saveWindows, windowsFile, type StoredWindows } from '../../src/mirror/windows-store.ts'
import type { MirrorRecord, MirrorState } from '../../src/mirror/types.ts'

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function stateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-replay-windows-'))
  dirs.push(dir)
  return dir
}

function record(lastSeq: number): MirrorRecord {
  return {
    hostId: 'host-a',
    remoteSessionId: `remote-${lastSeq}`,
    localSessionId: `local-${lastSeq}`,
    anchor: '/anchor',
    lastSeq,
    localSeqAtLastSeq: 0,
    updatedAt: '2026-12-24T00:00:00.000Z',
  }
}

function snapshot(sessions: Record<string, MirrorRecord> = { a: record(1) }): MirrorState {
  return { version: 2, sessions, workspaces: {}, testHidden: [] }
}

function owner(
  dir: string,
  sessionKeys: () => readonly string[] = () => ['a', 'b'],
  warnings: string[] = [],
): MirrorReplayWindows {
  const options: MirrorReplayWindowsOptions = {
    stateDir: dir,
    log: {
      warn(format, ...args) {
        let next = 1
        warnings.push(String(format).replace(/%s/gu, () => String(args[next++])))
      },
    },
    sessionKeys,
  }
  return new MirrorReplayWindows(options)
}

function mapping(entries: readonly (readonly [number, number])[]): ReadonlyMap<number, number> {
  return new Map(entries)
}

describe('replay window tail derivation', () => {
  it('keeps only the newest contiguous remote run and requires increasing local seqs', () => {
    assert.deepEqual(
      replayWindowPairs(mapping([[0, 100], [1, 101], [3, 103], [4, 104]]), 512),
      [[3, 103], [4, 104]],
      'a gap before the newest run drops the earlier run',
    )
    assert.deepEqual(
      replayWindowPairs(mapping([[0, 10], [1, 11], [2, 5]]), 512),
      [[2, 5]],
      'a newest pair with a lower local seq refuses the earlier pair',
    )
    assert.deepEqual(
      replayWindowPairs(mapping([[2, 12], [0, 10], [1, 11]]), 512),
      [[0, 10], [1, 11], [2, 12]],
      'unsorted input is ordered by remote seq before taking the tail',
    )
  })

  it('returns no window for an empty mapping and caps a long tail', () => {
    assert.equal(replayWindowPairs(new Map(), 512), undefined)
    const long = mapping(Array.from({ length: 600 }, (_, seq) => [seq, seq + 1] as const))
    const pairs = replayWindowPairs(long, MIRROR_REPLAY_WINDOW)
    assert.ok(pairs !== undefined)
    assert.equal(MIRROR_REPLAY_WINDOW, 512)
    assert.equal(pairs.length, 512, 'the stored tail uses the declared per-session bound')
    assert.deepEqual(pairs[0], [88, 89])
    assert.deepEqual(pairs.at(-1), [599, 600])
  })
})

describe('mirror replay-window owner', () => {
  it('loads the record through the store without adopting its replay sidecar', async () => {
    const dir = await stateDir()
    const ownerInstance = owner(dir)
    assert.equal(ownerInstance.recordPath, join(dir, 'mirrors.json'))
    const parse = (raw: unknown): Readonly<Record<string, unknown>> | undefined =>
      (raw as { version?: unknown }).version === 1
        ? (raw as { sessions: Record<string, unknown> }).sessions
        : undefined

    const missing = await ownerInstance.loadRecord(parse, 1)
    assert.equal(missing.records, undefined)
    assert.equal(missing.kind, undefined)

    await writeFile(join(dir, 'mirrors.json'), JSON.stringify({ version: 1, sessions: { a: { lastSeq: 4 } } }))
    await saveWindows(windowsFile(dir), { a: [[0, 10]] } as StoredWindows)
    const loaded = await ownerInstance.loadRecord(parse, 1)
    assert.deepEqual(loaded.records, { a: { lastSeq: 4 } })
    assert.equal(ownerInstance.windowFor('a'), undefined, 'reading the record does not load the sidecar by itself')
  })

  it('adopts only tables of existing records and treats a missing or unusable sidecar as no tables', async () => {
    const dir = await stateDir()
    const ownerInstance = owner(dir)
    await ownerInstance.adoptWindows(['a'])
    assert.equal(ownerInstance.windowFor('a'), undefined)

    const file = windowsFile(dir)
    await saveWindows(file, {
      a: [[0, 10], [1, 11]],
      extra: [[0, 20]],
      empty: [],
    } as StoredWindows)
    await ownerInstance.adoptWindows(['a', 'empty'])
    assert.deepEqual(ownerInstance.windowFor('a'), [[0, 10], [1, 11]])
    assert.equal(ownerInstance.windowFor('extra'), undefined, 'a table without a record is ignored')
    assert.equal(ownerInstance.windowFor('empty'), undefined)

    await ownerInstance.adoptWindows(['extra'])
    assert.equal(ownerInstance.windowFor('a'), undefined, 'adoption starts from the record keys, not prior tables')
    assert.deepEqual(ownerInstance.windowFor('extra'), [[0, 20]])

    await writeFile(file, '{"version":1,"windows":{"a":[[0,10]]}')
    await ownerInstance.adoptWindows(['a'])
    assert.equal(ownerInstance.windowFor('a'), undefined)

    await saveWindows(file, { a: [[0, 10]] } as StoredWindows)
    await ownerInstance.adoptWindows(['a'])
    assert.deepEqual(ownerInstance.windowFor('a'), [[0, 10]])
    await writeFile(file, JSON.stringify({ version: 999, windows: { a: [[0, 10]] } }))
    await ownerInstance.adoptWindows(['a'])
    assert.equal(ownerInstance.windowFor('a'), undefined)

    await saveWindows(file, { a: [[0, 10]] } as StoredWindows)
    await ownerInstance.adoptWindows(['a'])
    await rm(file)
    await ownerInstance.adoptWindows(['a'])
    assert.equal(ownerInstance.windowFor('a'), undefined)
  })

  it('refreshes only mounted mappings and snapshots only current records to the sidecar', async () => {
    const dir = await stateDir()
    let refs: string[] = ['a', 'b']
    const ownerInstance = owner(dir, () => refs)
    const first = snapshot({ a: record(1), b: record(1) })
    await ownerInstance.write(first, new Map([
      ['a', mapping([[0, 10], [1, 11]])],
      ['b', mapping([[0, 20]])],
    ]))
    await ownerInstance.flush()
    assert.deepEqual(ownerInstance.windowFor('a'), [[0, 10], [1, 11]])
    assert.deepEqual(ownerInstance.windowFor('b'), [[0, 20]])
    assert.deepEqual(await loadWindows(windowsFile(dir)), {
      a: [[0, 10], [1, 11]],
      b: [[0, 20]],
    })
    const written = JSON.parse(await readFile(ownerInstance.recordPath, 'utf8')) as Record<string, unknown>
    assert.deepEqual(written.sessions, first.sessions)
    assert.equal('windows' in written, false, 'the sidecar is not embedded in the record')

    const second = snapshot({ a: record(2), b: record(1) })
    await ownerInstance.write(second, new Map([
      ['a', mapping([[1, 11], [2, 12]])],
    ]))
    await ownerInstance.flush()
    assert.deepEqual(ownerInstance.windowFor('a'), [[1, 11], [2, 12]], 'a mounted table is replaced')
    assert.deepEqual(ownerInstance.windowFor('b'), [[0, 20]], 'an unmounted record keeps its loaded table')
    assert.deepEqual(await loadWindows(windowsFile(dir)), {
      a: [[1, 11], [2, 12]],
      b: [[0, 20]],
    })

    await ownerInstance.write(second, new Map([['a', new Map()]]))
    await ownerInstance.flush()
    assert.equal(ownerInstance.windowFor('a'), undefined, 'an empty live mapping clears that table')
    assert.deepEqual(await loadWindows(windowsFile(dir)), { b: [[0, 20]] })

    refs = ['a']
    await ownerInstance.write(second, new Map())
    await ownerInstance.flush()
    assert.deepEqual(await loadWindows(windowsFile(dir)), {}, 'a key no longer recorded is not written')
    assert.deepEqual(ownerInstance.windowFor('b'), [[0, 20]], 'snapshot filtering does not prune the in-memory table')
  })

  it('prunes in-memory tables with retain and forget', async () => {
    const dir = await stateDir()
    const refs = ['a', 'b', 'c']
    const ownerInstance = owner(dir, () => refs)
    await ownerInstance.write(snapshot({ a: record(1), b: record(1), c: record(1) }), new Map([
      ['a', mapping([[0, 10]])],
      ['b', mapping([[0, 20]])],
      ['c', mapping([[0, 30]])],
    ]))
    await ownerInstance.flush()

    ownerInstance.retain(['a', 'c'])
    assert.equal(ownerInstance.windowFor('b'), undefined)
    assert.deepEqual(ownerInstance.windowFor('a'), [[0, 10]])
    ownerInstance.forget('a')
    assert.equal(ownerInstance.windowFor('a'), undefined)
    assert.deepEqual(ownerInstance.windowFor('c'), [[0, 30]])

    await ownerInstance.write(snapshot({ a: record(1), c: record(1) }), new Map())
    await ownerInstance.flush()
    assert.deepEqual(await loadWindows(windowsFile(dir)), { c: [[0, 30]] })
  })

  it('moves both files into the archive and drops tables only after the move succeeds', async () => {
    const dir = await stateDir()
    const ownerInstance = owner(dir, () => ['a'])
    const doc = snapshot()
    await ownerInstance.write(doc, new Map([['a', mapping([[0, 10]])]]))
    await ownerInstance.flush()

    const archive = await ownerInstance.discardRecord()
    assert.ok(archive.startsWith(join(dir, 'discarded')))
    const archivedRecord = JSON.parse(await readFile(join(archive, 'mirrors.json'), 'utf8')) as Record<string, unknown>
    assert.deepEqual(archivedRecord.sessions, doc.sessions)
    assert.deepEqual(await loadWindows(join(archive, 'mirror-windows.json')), { a: [[0, 10]] })
    await assert.rejects(readFile(ownerInstance.recordPath))
    assert.equal(ownerInstance.windowFor('a'), undefined)

    const failingDir = await stateDir()
    const failing = owner(failingDir, () => ['a'])
    await failing.write(snapshot(), new Map([['a', mapping([[0, 10]])]]))
    await failing.flush()
    await writeFile(join(failingDir, 'discarded'), 'occupied')
    await assert.rejects(failing.discardRecord())
    assert.deepEqual(failing.windowFor('a'), [[0, 10]], 'a failed archive keeps the loaded table')
    assert.deepEqual(await loadWindows(windowsFile(failingDir)), { a: [[0, 10]] })
  })

  it('issues the sidecar request before awaiting the record write and keeps sidecar failures fail-soft', async () => {
    const dir = await stateDir()
    await mkdir(join(dir, 'mirrors.json'))
    const failingRecord = owner(dir, () => ['a'])
    await assert.rejects(
      failingRecord.write(snapshot(), new Map([['a', mapping([[0, 10]])]])),
      'the record destination is blocked so its write fails',
    )
    await failingRecord.flush()
    assert.deepEqual(failingRecord.windowFor('a'), [[0, 10]], 'tables refresh before the record write is awaited')
    assert.deepEqual(
      await loadWindows(windowsFile(dir)),
      { a: [[0, 10]] },
      'the sidecar request is still issued when the record write rejects',
    )

    const sidecarDir = await stateDir()
    const warnings: string[] = []
    const brokenSidecar = owner(sidecarDir, () => ['a'], warnings)
    await mkdir(windowsFile(sidecarDir))
    await brokenSidecar.write(snapshot(), new Map([['a', mapping([[0, 10]])]]))
    await brokenSidecar.flush()
    assert.equal(JSON.parse(await readFile(join(sidecarDir, 'mirrors.json'), 'utf8')).version, 2)
    assert.deepEqual(brokenSidecar.windowFor('a'), [[0, 10]])
    assert.equal(warnings.length, 1, 'a failing sidecar is logged once through its owner, not thrown')
  })
})
