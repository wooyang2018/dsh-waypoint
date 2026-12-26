import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, mock } from 'node:test'

import { RemoteProtocolError } from '@dsh-waypoint/protocol'
import type { RemoteTerminalFrame } from '@dsh-waypoint/protocol'
import {
  RemoteTerminalManager,
  isShellAllowed,
  isWithin,
  isWithinReal,
  resolveLoginShell,
  resolveRequestedShell,
  snapshotBaseline,
} from '../src/terminal.ts'
import { spawnPty } from '../src/pty.ts'
import type { PtyProcess } from '../src/pty.ts'

const info = {
  id: 't',
  title: 'T',
  shell: { path: '/bin/bash', args: [], name: 'bash' },
  cwd: '/tmp',
  cols: 80,
  rows: 24,
  state: 'running' as const,
  exitCode: null,
}
const state: RemoteTerminalFrame = { type: 'state', info: { ...info, state: 'exited', exitCode: 0 }, writable: false }

describe('terminal attachment baseline', () => {
  it('starts one below the oldest replayed chunk', () => {
    assert.equal(snapshotBaseline([
      { type: 'output', sequence: 1, data: 'a' },
      { type: 'output', sequence: 2, data: 'b' },
    ], 2), 0)
    // A history trimmed at the byte cap begins mid-stream; the snapshot still
    // has to hand the client the exact predecessor of that chunk.
    assert.equal(snapshotBaseline([
      { type: 'output', sequence: 10, data: 'a' },
      { type: 'output', sequence: 11, data: 'b' },
    ], 11), 9)
  })

  it('keeps the current sequence when nothing is replayed', () => {
    assert.equal(snapshotBaseline([], 0), 0)
    assert.equal(snapshotBaseline([state], 0), 0)
  })
})

describe('remote login shell', () => {
  it('prefers the passwd shell, then $SHELL, then bash', () => {
    const executable = (path: string): boolean => path !== '/missing' && path !== '/missing-shell'
    assert.equal(resolveLoginShell({ SHELL: '/bin/bash' } as NodeJS.ProcessEnv, '/bin/zsh', executable), '/bin/zsh')
    assert.equal(resolveLoginShell({ SHELL: '/bin/zsh' } as NodeJS.ProcessEnv, '/missing', executable), '/bin/zsh')
    assert.equal(resolveLoginShell({ SHELL: '/missing-shell' } as NodeJS.ProcessEnv, '/missing', executable), '/bin/bash')
    assert.equal(resolveLoginShell({ SHELL: 'zsh' } as NodeJS.ProcessEnv, '', executable), '/bin/bash')
    assert.equal(resolveLoginShell({} as NodeJS.ProcessEnv, '', executable), '/bin/bash')
  })
})

describe('terminal admission', () => {
  it('accepts the login shell and well-known shells only', () => {
    const executable = (): boolean => true
    assert.equal(isShellAllowed('/bin/zsh', '/bin/bash', executable), true)
    assert.equal(isShellAllowed('/usr/bin/fish', '/bin/bash', executable), true)
    // The login shell can live outside the well-known list.
    assert.equal(isShellAllowed('/opt/login/zsh', '/opt/login/zsh', executable), true)
    assert.equal(isShellAllowed('/opt/login/zsh', '/bin/bash', executable), false)
    assert.equal(isShellAllowed('/bin/bash', '/bin/bash', () => false), false)
  })

  it('requires an absolute, executable, well-known shell when one is named', () => {
    const executable = (): boolean => true
    assert.throws(
      () => resolveRequestedShell('bash', {}, executable),
      (error: unknown) => error instanceof RemoteProtocolError && error.code === 'request/invalid',
    )
    assert.throws(
      () => resolveRequestedShell('/opt/not-a-shell', {}, executable),
      (error: unknown) => error instanceof RemoteProtocolError && error.code === 'request/invalid',
    )
    // No shell named: the login shell, exactly as discovery would report it.
    assert.equal(
      resolveRequestedShell(undefined, {} as NodeJS.ProcessEnv, executable),
      resolveLoginShell({} as NodeJS.ProcessEnv, undefined, executable),
    )
    if (process.platform !== 'win32') {
      assert.equal(resolveRequestedShell('/bin/zsh', {} as NodeJS.ProcessEnv, executable), '/bin/zsh')
    }
  })

  it('does not treat a sibling of a root as inside it', () => {
    assert.equal(isWithin('/srv/app', '/srv/app'), true)
    assert.equal(isWithin('/srv/app', '/srv/app/sub'), true)
    assert.equal(isWithin('/srv/app', '/srv/app-other'), false)
    assert.equal(isWithin('/srv/app', '/srv'), false)
  })

  it('refuses a link that points out of the root', async (context) => {
    // `isWithin` answers about spelling, and a link inside a workspace has an
    // inside-the-workspace spelling while resolving anywhere. `node_modules` is
    // full of exactly that, so the admission check has to canonicalise.
    const root = await mkdtemp(join(tmpdir(), 'dsh-waypoint-terminal-root-'))
    const outside = await mkdtemp(join(tmpdir(), 'dsh-waypoint-terminal-outside-'))
    try {
      const link = join(root, 'escape')
      // A junction is the same escape a symlink performs and Windows grants it
      // without elevation, so the case runs on every platform that can make one
      // of the two. Only a host that can make neither skips.
      let made = false
      try {
        await symlink(outside, link)
        made = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
        try {
          await symlink(outside, link, 'junction')
          made = true
        } catch (junctionError) {
          if ((junctionError as NodeJS.ErrnoException).code !== 'EPERM') throw junctionError
        }
      }
      if (!made) {
        context.skip('this host can create neither a symlink nor a junction')
        return
      }
      // The spelling passes the old test — which is the defect.
      assert.equal(isWithin(root, link), true, 'the string test cannot see the escape')
      assert.equal(await isWithinReal(root, link), false, 'the resolved test must refuse it')
      assert.equal(await isWithinReal(root, join(root, 'sub')), false, 'a missing child is not admissible')
      assert.equal(await isWithinReal(root, root), true, 'the root itself is admissible')
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })
})

interface FakePty {
  readonly pty: PtyProcess
  readonly writes: string[]
  readonly resizes: Array<[number, number]>
  emit(data: string): void
  exitEvent(code: number): void
  killed(): boolean
}

function fakePty(pid = 4_242): FakePty {
  const writes: string[] = []
  const resizes: Array<[number, number]> = []
  const dataListeners: Array<(data: string) => void> = []
  const exitListeners: Array<(event: { exitCode: number; signal?: number }) => void> = []
  let killed = false
  return {
    pty: {
      pid,
      write(data: string) {
        writes.push(data)
      },
      resize(cols: number, rows: number) {
        resizes.push([cols, rows])
      },
      kill() {
        killed = true
        for (const listener of exitListeners) listener({ exitCode: 0 })
      },
      onData(listener) {
        dataListeners.push(listener)
        return { dispose() {} }
      },
      onExit(listener) {
        exitListeners.push(listener)
        return { dispose() {} }
      },
    },
    writes,
    resizes,
    emit(data: string) {
      for (const listener of dataListeners) listener(data)
    },
    exitEvent(code: number) {
      for (const listener of exitListeners) listener({ exitCode: code })
    },
    killed: () => killed,
  }
}

describe('terminal manager', () => {
  it('streams output and forwards input through the injected pty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-term-'))
    const spawned: FakePty[] = []
    const logs: string[] = []
    const manager = new RemoteTerminalManager({
      spawnPty: () => {
        const fake = fakePty()
        spawned.push(fake)
        return fake.pty
      },
      roots: async () => [dir],
      log: line => logs.push(line),
    })
    const controller = new AbortController()
    try {
      const created = await manager.create({ id: 't1', cwd: dir, cols: 80, rows: 24 })
      assert.equal(created.state, 'running')
      assert.equal(spawned.length, 1)
      const frames = manager.attach('t1', controller.signal)
      const snapshot = await frames.next()
      assert.equal(snapshot.value?.type, 'snapshot')
      spawned[0]!.emit('hello')
      const output = await frames.next()
      assert.deepEqual(output.value, { type: 'output', sequence: 1, data: 'hello' })
      manager.input('t1', { type: 'write', data: 'ls\r' })
      manager.input('t1', { type: 'resize', cols: 100, rows: 30 })
      assert.deepEqual(spawned[0]!.writes, ['ls\r'])
      assert.deepEqual(spawned[0]!.resizes, [[100, 30]])
      assert.equal(manager.list()[0]?.cols, 100)
      await manager.close('t1')
      assert.deepEqual(manager.list(), [])
      assert.equal(spawned[0]!.killed(), true)
      assert.match(logs.join('\n'), /terminal t1 opened user=\S+ pid=4242 cwd=/)
      assert.match(logs.join('\n'), /terminal t1 closed reason=client/)
    } finally {
      controller.abort()
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('replays history from the sequence the snapshot announces', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-term-'))
    const fake = fakePty()
    const manager = new RemoteTerminalManager({
      spawnPty: () => fake.pty,
      roots: async () => [dir],
    })
    const first = new AbortController()
    const second = new AbortController()
    try {
      await manager.create({ id: 't1', cwd: dir, cols: 80, rows: 24 })
      const frames = manager.attach('t1', first.signal)
      const snapshot = await frames.next()
      assert.equal(snapshot.value?.type, 'snapshot')
      fake.emit('a')
      fake.emit('b')
      // Drain the two live chunks so the history is fully populated.
      assert.equal((await frames.next()).value?.type, 'output')
      assert.equal((await frames.next()).value?.type, 'output')
      first.abort()

      const reattached = manager.attach('t1', second.signal)
      const resumed = await reattached.next()
      assert.equal(resumed.value?.type, 'snapshot')
      const baseline = resumed.value?.type === 'snapshot' ? resumed.value.sequence : -1
      assert.equal(baseline, 0)
      const replayed = [await reattached.next(), await reattached.next()]
      assert.deepEqual(replayed.map(frame => frame.value), [
        { type: 'output', sequence: 1, data: 'a' },
        { type: 'output', sequence: 2, data: 'b' },
      ])
    } finally {
      first.abort()
      second.abort()
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses a cwd outside the roots without allocating a pty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-term-'))
    const outside = await mkdtemp(join(tmpdir(), 'dsh-waypoint-outside-'))
    const spawned: FakePty[] = []
    const logs: string[] = []
    const manager = new RemoteTerminalManager({
      spawnPty: () => {
        const fake = fakePty()
        spawned.push(fake)
        return fake.pty
      },
      roots: async () => [dir],
      log: line => logs.push(line),
    })
    try {
      await assert.rejects(
        manager.create({ id: 'denied', cwd: outside, cols: 80, rows: 24 }),
        (error: unknown) => error instanceof RemoteProtocolError && error.code === 'request/invalid',
      )
      assert.equal(spawned.length, 0)
      assert.match(logs.join('\n'), /terminal refused cwd=.*reason=outside-roots/)
    } finally {
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('refuses a shell that is not allowlisted', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-term-'))
    const spawned: FakePty[] = []
    const logs: string[] = []
    const manager = new RemoteTerminalManager({
      spawnPty: () => {
        const fake = fakePty()
        spawned.push(fake)
        return fake.pty
      },
      roots: async () => [dir],
      log: line => logs.push(line),
    })
    try {
      await assert.rejects(
        manager.create({ id: 'denied', cwd: dir, shellPath: '/opt/not-a-shell', cols: 80, rows: 24 }),
        (error: unknown) => error instanceof RemoteProtocolError && error.code === 'request/invalid',
      )
      assert.equal(spawned.length, 0)
      assert.match(logs.join('\n'), /terminal refused shell=.*reason=not-allowlisted/)
    } finally {
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('closes a terminal after the idle period, and input postpones it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-term-'))
    const spawned: FakePty[] = []
    const logs: string[] = []
    const manager = new RemoteTerminalManager({
      spawnPty: () => {
        const fake = fakePty()
        spawned.push(fake)
        return fake.pty
      },
      roots: async () => [dir],
      log: line => logs.push(line),
      idleTimeoutMs: 400,
    })
    try {
      await manager.create({ id: 'idle', cwd: dir, cols: 80, rows: 24 })
      const controller = new AbortController()
      const frames = manager.attach('idle', controller.signal)
      await frames.next()
      await sleep(150)
      manager.input('idle', { type: 'write', data: 'x' })
      await sleep(150)
      assert.equal(manager.list().length, 1, 'input must postpone the idle close')
      const end = await Promise.race([
        frames.next(),
        sleep(5_000).then(() => {
          throw new Error('the idle close did not reach the attachment')
        }),
      ])
      assert.equal(end.value?.type, 'state')
      assert.equal(end.value?.type === 'state' ? end.value.writable : true, false)
      assert.equal(end.value?.type === 'state' ? end.value.info.reason : undefined, 'idle',
        'the sweep names itself, so the frame is distinguishable from a natural exit')
      assert.equal(manager.list().length, 0)
      controller.abort()
      assert.equal(spawned[0]!.killed(), true)
      assert.match(logs.join('\n'), /terminal idle closed reason=idle/)
    } finally {
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports a client close as an exit that names the close', async () => {
    // `state: 'exited', exitCode: null` is what a process that exited without a
    // code looks like, so another observer of this terminal could not tell a
    // user's close from a shell that ended by itself. `state` cannot gain a
    // fourth value — it mirrors the Host's own `TerminalFrame` — so the frame
    // carries an optional `reason` instead.
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-term-'))
    const manager = new RemoteTerminalManager({ spawnPty: () => fakePty().pty, roots: async () => [dir] })
    const controller = new AbortController()
    try {
      await manager.create({ id: 't1', cwd: dir, cols: 80, rows: 24 })
      const frames = manager.attach('t1', controller.signal)
      assert.equal((await frames.next()).value?.type, 'snapshot')
      const pending = frames.next()
      await manager.close('t1')
      const end = await pending
      assert.equal(end.value?.type, 'state')
      const info = end.value?.type === 'state' ? end.value.info : undefined
      assert.equal(info?.state, 'exited')
      assert.equal(info?.exitCode, null)
      assert.equal(info?.reason, 'closed')
    } finally {
      controller.abort()
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps a finished terminal long enough for a refresh, then drops it', async () => {
    // A shell that ends on its own used to stay in the roster forever: its
    // record (with up to 512 KiB of history) was never reclaimed, so the agent's
    // terminal table and every later roster read grew without bound.
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-term-'))
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 })
    const spawned: FakePty[] = []
    const manager = new RemoteTerminalManager({
      spawnPty: () => {
        const fake = fakePty()
        spawned.push(fake)
        return fake.pty
      },
      roots: async () => [dir],
    })
    const controller = new AbortController()
    try {
      await manager.create({ id: 'gone', cwd: dir, cols: 80, rows: 24 })
      spawned[0]!.exitEvent(0)
      // Inside the window a reload can still list the shell and read its screen.
      assert.deepEqual(manager.list().map(info => [info.id, info.state]), [['gone', 'exited']])
      const frames = manager.attach('gone', controller.signal)
      assert.equal((await frames.next()).value?.type, 'snapshot')
      const last = await frames.next()
      assert.equal(last.value?.type, 'state')
      assert.equal(last.value?.type === 'state' ? last.value.info.state : undefined, 'exited')

      mock.timers.tick(60_000)
      assert.deepEqual(manager.list(), [])
    } finally {
      controller.abort()
      await manager.dispose()
      mock.timers.reset()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('starts a new shell when an id is reused after the old one ended', async () => {
    // `create` is idempotent while the shell is alive. Handing back a dead
    // record instead made every later `input` fail with "terminal is not
    // running", while the caller believed it had a terminal.
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-term-'))
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 })
    const spawned: FakePty[] = []
    const logs: string[] = []
    const manager = new RemoteTerminalManager({
      spawnPty: () => {
        const fake = fakePty()
        spawned.push(fake)
        return fake.pty
      },
      roots: async () => [dir],
      log: line => logs.push(line),
    })
    try {
      const first = await manager.create({ id: 'reused', cwd: dir, cols: 80, rows: 24 })
      assert.equal(first.state, 'running')
      // Same id while the shell is alive stays a repeat, not a restart.
      assert.equal((await manager.create({ id: 'reused', cwd: dir, cols: 80, rows: 24 })).state, 'running')
      assert.equal(spawned.length, 1)
      spawned[0]!.exitEvent(0)
      const second = await manager.create({ id: 'reused', cwd: dir, cols: 80, rows: 24 })
      assert.equal(second.state, 'running')
      assert.equal(spawned.length, 2)
      assert.deepEqual(manager.list().map(info => [info.id, info.state]), [['reused', 'running']])
      assert.match(logs.join('\n'), /terminal reused replaced after exit/)
    } finally {
      await manager.dispose()
      mock.timers.reset()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('arms the idle sweep with the first terminal and disarms it once the table is empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-term-'))
    const originalSetInterval = globalThis.setInterval
    const originalClearInterval = globalThis.clearInterval
    const armed: unknown[] = []
    const cleared: unknown[] = []
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const handle = originalSetInterval(...args)
      armed.push(handle)
      return handle
    }) as typeof setInterval
    globalThis.clearInterval = ((handle: unknown) => {
      cleared.push(handle)
      originalClearInterval(handle as never)
    }) as typeof clearInterval
    const manager = new RemoteTerminalManager({
      spawnPty: () => fakePty().pty,
      roots: async () => [dir],
    })
    try {
      assert.equal(armed.length, 0, 'constructing the manager with no terminals creates no timer')
      await manager.create({ id: 'timed', cwd: dir, cols: 80, rows: 24 })
      assert.equal(armed.length, 1, 'the first terminal starts the sweep')
      await manager.create({ id: 'timed', cwd: dir, cols: 80, rows: 24 })
      assert.equal(armed.length, 1, 'an idempotent create does not add a second timer')
      await manager.close('timed')
      assert.equal(cleared.includes(armed[0]), true, 'closing the last terminal clears the sweep')
      assert.equal(manager.list().length, 0)
      await manager.create({ id: 'again', cwd: dir, cols: 80, rows: 24 })
      assert.equal(armed.length, 2, 'a later terminal starts a fresh sweep')
    } finally {
      globalThis.setInterval = originalSetInterval
      globalThis.clearInterval = originalClearInterval
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('runs a login shell through the native binding', { skip: process.platform === 'win32' && 'requires a POSIX pty' }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-term-'))
    const manager = new RemoteTerminalManager({ spawnPty, roots: async () => [dir] })
    const controller = new AbortController()
    try {
      const created = await manager.create({ id: 'real', cwd: dir, cols: 80, rows: 24 })
      assert.equal(created.state, 'running')
      const frames = manager.attach('real', controller.signal)
      const snapshot = await frames.next()
      assert.equal(snapshot.value?.type, 'snapshot')
      manager.input('real', { type: 'write', data: 'printf "dsh-terminal-ok\\n"\n' })
      let seen = ''
      for (let attempt = 0; attempt < 200 && !seen.includes('dsh-terminal-ok'); attempt += 1) {
        const next = await frames.next()
        assert.equal(next.done, false, 'the stream must stay open while the shell runs')
        if (next.value.type === 'output') seen += next.value.data
      }
      assert.match(seen, /dsh-terminal-ok/u)
      manager.input('real', { type: 'resize', cols: 100, rows: 30 })
      await manager.close('real')
      controller.abort()
    } finally {
      controller.abort()
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
