/**
 * The replay-window sidecar on its own.
 *
 * The mirror treats this file as advisory: whatever it cannot parse is reported
 * as "no tables" rather than repaired or thrown, because a missing or stale
 * table only narrows the range a re-attach can prove. These cases pin that
 * contract, plus the file shape and permissions the mirror writes.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import {
  WINDOWS_VERSION,
  loadWindows,
  saveWindows,
  windowsFile,
} from '../../src/mirror/windows-store.ts'

const dirs: string[] = []

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** A fresh state directory the case owns, and the sidecar path inside it. */
function state(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-waypoint-windows-store-'))
  dirs.push(dir)
  return { dir, file: windowsFile(dir) }
}

describe('mirror windows store', () => {
  it('round-trips the tables and writes the documented shape', async () => {
    const { dir, file } = state()
    assert.equal(file, join(dir, 'mirror-windows.json'))
    const tables = {
      'host-test:session-parent': [[0, 0], [1, 2], [2, 3]] as Array<[number, number]>,
      'host-test:child-1': [[5, 9]] as Array<[number, number]>,
    }

    await saveWindows(file, tables)

    assert.deepEqual(await loadWindows(file), tables)
    const document = JSON.parse(await readFile(file, 'utf8')) as {
      version: number
      windows: Record<string, unknown>
    }
    assert.equal(document.version, WINDOWS_VERSION, 'the file names a version the loader accepts')
    assert.deepEqual(Object.keys(document.windows), Object.keys(tables), 'keys are the mirror keys')
    assert.deepEqual(
      document.windows['host-test:session-parent'],
      tables['host-test:session-parent'],
    )
  })

  it('reports a missing file as no tables', async () => {
    const { file } = state()
    assert.equal(await loadWindows(file), undefined, 'a first run has nothing to read')
  })

  it('treats unparseable JSON as no tables', async () => {
    const { file } = state()
    writeFileSync(file, '{"version": 1, "windows": {')
    assert.equal(await loadWindows(file), undefined)
    writeFileSync(file, '')
    assert.equal(await loadWindows(file), undefined)
  })

  it('refuses a file from another format version', async () => {
    const { file } = state()
    writeFileSync(file, JSON.stringify({ version: WINDOWS_VERSION + 1, windows: { a: [[0, 0]] } }))
    assert.equal(await loadWindows(file), undefined)
    writeFileSync(file, JSON.stringify({ windows: { a: [[0, 0]] } }))
    assert.equal(
      await loadWindows(file),
      undefined,
      'a version-less document is not assumed to be v1',
    )
  })

  it('drops malformed entries and the keys left with none', async () => {
    const { file } = state()
    writeFileSync(file, JSON.stringify({
      version: WINDOWS_VERSION,
      windows: {
        'host-test:session-parent': [[0, 0], [1], ['2', 3], [4, null], { remote: 5 }, [6, 7]],
        'host-test:empty': [],
        'host-test:not-a-table': 'nope',
      },
    }))

    assert.deepEqual(await loadWindows(file), {
      'host-test:session-parent': [[0, 0], [6, 7]],
    })
  })

  // Windows has no POSIX mode bits: `writeFile` accepts `mode` and the file's
  // ACL comes from the parent directory instead, so the assertion would compare
  // the platform's default access with a value it never stores.
  it('writes the file owner-read-write only', {
    skip: process.platform === 'win32' ? 'POSIX mode bits are not modelled on Windows' : false,
  }, async () => {
    const { file } = state()
    await saveWindows(file, { 'host-test:session-parent': [[0, 0]] })
    assert.equal(
      statSync(file).mode & 0o777,
      0o600,
      'the tables name hosts, like the mirrors.json beside them',
    )
  })
})
