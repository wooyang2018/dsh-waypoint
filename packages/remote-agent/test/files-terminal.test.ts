import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { listDirectories, listFile, readBytes, readText, statFile, watchFile } from '../src/files.ts'
import { RemoteTerminalManager } from '../src/terminal.ts'
import { spawnPty } from '../src/pty.ts'

describe('remote files', () => {
  it('stats, reads, lists, and watches a file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-files-'))
    try {
      const file = join(dir, 'sample.txt')
      await writeFile(file, 'one\ntwo\nthree\n')
      assert.equal((await statFile(file)).bytes, 14)
      assert.equal((await readText(file, 2, 1)).text, 'two')
      assert.equal(Buffer.from((await readBytes(file, 0, 4)).data, 'base64').toString(), 'one\n')
      assert.deepEqual((await listFile(dir)).entries[0]?.name, 'sample.txt')
      assert.equal((await listDirectories(dir)).entries.length, 0)
      const controller = new AbortController()
      const iterator = watchFile(file, controller.signal)[Symbol.asyncIterator]()
      try {
        const ready = await iterator.next()
        assert.equal(ready.value?.kind, 'ready')
        const pending = iterator.next()
        const quiet = await Promise.race([
          pending.then(() => 'frame'),
          new Promise<string>(resolve => setTimeout(() => resolve('quiet'), 150)),
        ])
        assert.equal(quiet, 'quiet', 'an unchanged target does not synthesize a change after ready')
        await writeFile(file, 'one\ntwo\nthree\nfour\n')
        const changed = await Promise.race([
          pending,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('watch did not report the edit')), 2_000)),
        ])
        assert.equal(changed.value?.kind, 'change')
      } finally {
        controller.abort()
        await iterator.return?.(undefined)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('lists a directory larger than the cap without failing or over-reporting', async () => {
    // 2 001 entries is one past `MAX_ENTRIES`. This case pins what the answer
    // must be; the cost that made the fix worth writing — one `stat` per entry
    // before the `slice` — is not observable from here, because the module reads
    // `stat` through a named import this test cannot instrument. What is pinned
    // is the boundary itself: exactly one entry over the cap still yields 2 000
    // rows and `truncated: true`, and a directory with no entries yields an empty
    // page rather than an error.
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-files-cap-'))
    try {
      for (let index = 0; index < 2_000; index += 1) {
        await writeFile(join(dir, `a${String(index).padStart(4, '0')}.txt`), '')
      }
      assert.equal((await listFile(dir)).truncated, false, 'exactly at the cap is not truncated')
      await writeFile(join(dir, 'zzz-dropped.txt'), 'x')
      const listing = await listFile(dir)
      assert.equal(listing.entries.length, 2_000)
      assert.equal(listing.truncated, true)
      assert.equal(listing.entries.some(entry => entry.name === 'zzz-dropped.txt'), false,
        'the cap drops the last entry by name')
      // The kept rows still carry the facts the panel renders.
      assert.equal(listing.entries.every(entry => entry.type === 'file' && entry.size === 0), true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports what it stat-ed instead of refusing a directory', async () => {    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-stat-'))
    try {
      const file = join(dir, 'sample.txt')
      await writeFile(file, 'abc')
      const directory = await statFile(dir)
      assert.equal(directory.type, 'directory')
      // The version has to survive: the change adapter keys invalidation on it.
      assert.equal(typeof directory.version, 'string')
      assert.ok(directory.version.length > 0)
      // No size is defined for a directory here, so none is claimed.
      assert.equal(directory.bytes, undefined)

      const regular = await statFile(file)
      assert.equal(regular.type, 'file')
      assert.equal(regular.bytes, 3)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports a denied directory as unreadable, not missing', {
    // The mode bits have to be enforced, which a Windows filesystem does not do
    // and a root process bypasses.
    skip: process.platform === 'win32'
      ? 'needs POSIX mode bits'
      : typeof process.getuid === 'function' && process.getuid() === 0 ? 'root ignores the mode bits' : false,
  }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-denied-'))
    const locked = join(dir, 'locked')
    try {
      await mkdir(locked)
      await chmod(locked, 0o000)
      // The listing used to report *every* failure as "not found", so a denied
      // directory looked deleted — to the file watch too, which polls this listing.
      await assert.rejects(
        () => listFile(locked),
        (error: any) => error.code === 'directory/unreadable',
      )
    } finally {
      await chmod(locked, 0o700).catch(() => {})
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('classifies a non-regular file as other', { skip: process.platform === 'win32' && 'needs a POSIX socket path' }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-other-'))
    const { createServer } = await import('node:net')
    // A unix socket is the cheapest non-file, non-directory path Node can make
    // without privileges (a fifo would need `mkfifo`).
    const socketPath = join(dir, 'sock')
    const server = createServer()
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, resolve)
      })
      const info = await statFile(socketPath)
      assert.equal(info.type, 'other')
      assert.equal(info.bytes, undefined)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('still refuses to read a directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-nodir-'))
    try {
      // The refusal moved out of `fileStat` and into the reads. Without it the
      // line reader treats the unreadable stream as empty and answers "0 lines",
      // which reads exactly like an empty file.
      await assert.rejects(
        () => readText(dir),
        (error: any) => error.code === 'workspace-file/not-regular-file',
      )
      await assert.rejects(
        () => readBytes(dir),
        (error: any) => error.code === 'workspace-file/not-regular-file',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('remote terminal', () => {
  // The remote terminal forks a POSIX login shell, so it cannot allocate a
  // session on Windows. Skip rather than weaken the assertions: what the test
  // proves is only meaningful on POSIX.
  const posix = process.platform !== 'win32'

  it('allocates a PTY, sends input, and streams output', { skip: !posix && 'requires a POSIX pty' }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-term-'))
    const manager = new RemoteTerminalManager({ spawnPty, roots: async () => [dir] })
    const controller = new AbortController()
    try {
      const info = await manager.create({ id: 't1', cwd: dir, cols: 80, rows: 24 })
      assert.equal(info.state, 'running')
      const output: string[] = []
      const reader = (async () => {
        for await (const frame of manager.attach('t1', controller.signal)) {
          if (frame.type === 'output') output.push(frame.data)
        }
      })()
      await new Promise(resolve => setTimeout(resolve, 250))
      manager.input('t1', { type: 'write', data: 'printf "dsh-terminal-ok\\n"\n' })
      await new Promise(resolve => setTimeout(resolve, 700))
      assert.ok(output.join('').includes('dsh-terminal-ok'))
      manager.input('t1', { type: 'resize', cols: 100, rows: 30 })
      await manager.close('t1')
      controller.abort()
      await reader
    } finally {
      // `close` and `dispose` wait for the children, so the directory can be
      // removed without racing a stream error from a process nobody watches.
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('waits for the child when a terminal is closed', { skip: !posix && 'requires a POSIX pty' }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-drain-'))
    const manager = new RemoteTerminalManager({ spawnPty, roots: async () => [dir] })
    try {
      await manager.create({ id: 'drain', cwd: dir, cols: 80, rows: 24 })
      const started = Date.now()
      await manager.close('drain')
      // The reply means the child is gone, not merely asked to go.
      assert.ok(Date.now() - started < 2_000, 'close must not fall through to the backstop')
      // A closed terminal stops being offered, so nothing above can reach it.
      assert.deepEqual(manager.list(), [])
    } finally {
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
